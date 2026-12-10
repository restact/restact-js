// The pool on Deno and Bun (ADR 0023 section 7). Shared by both smokes; the Deno one runs it with the permissions its
// package script lists, and nothing here needs more. In this order:
//   0. the preempts report: false, and createCore refuses the pool unless trustedVerbs is true;
//   1. a loop and a memory bomb, which the runner ends itself, so no thread is left: each is followed by a check that
//      the pool serves the next call, then one of idle CPU and lost executors;
//   2. a hung import;
//   3. the contract suite over createPool, run as a preempting driver (preempts: true), since the pool reports false
//      here: the guest stop is tracked as #487;
//   4. a JS verb that escapes the QuickJS interrupt (a prototype-chain loop), then a wasm loop. Their threads spin, so
//      they run after the contract;
//   5. composition, ending with a lost parent.
// On Deno and Bun terminate() does not stop a thread that never yields: plain JS on Deno, wasm on both, and the JS
// runner is wasm too. Deno also does not end a worker blocked in Atomics.wait, so the pool wakes such a worker to
// exit before it terminates it (#494). The hung import of 2 is parked in that wait, and so is a parent lost while its
// child runs (5), so the wake ends both.
// The loops are known failures (restact-js #487). xfail runs the check and requires it to fail, so it goes red
// when a runtime or a fix makes the case clean; a wasm loop on Deno leaks only most of the time, so it is not held to
// that. Its line does not start with FAIL.
// How a leak shows. Deno denies a script the read of /proc/self (even with --allow-read=/proc/self/task), so the
// process's threads cannot be counted there; on Bun the count after close is the same as before. So a leak is read
// from CPU against the second before the case (base), where one loud idle second followed by two quiet ones is a
// burst, not a leak; from executors.lost (Bun); and for the hung import, which uses no CPU, from memory growth (2 MiB
// on Bun, 0 on Node and Deno). Two spinning threads fill a 2 vCPU runner, so on Deno the spinning cases of 4 run one
// per process (an argument names the case), where no earlier leak holds a core. On Bun the slot-lost log comes from
// the contract's own wasm loop and from the smoke's wasm loop and prototype-chain loop (a warning only).
import { readFile } from "node:fs/promises";
import { runContract } from "../../src/contract/index.ts";
import { createPool } from "../../src/node/index.ts";
import { preemptsSmoke } from "./pool-preempts.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const gen = (name: string) => new URL(`../../gen/${name}`, import.meta.url);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const deno = "Deno" in globalThis;
const MiB = 1 << 20;

type Pool = ReturnType<typeof createPool>;
const live = new Set<Pool>();
const make = (...a: Parameters<typeof createPool>): Pool => {
  const p = createPool(...a);
  live.add(p);
  return p;
};
// For a smoke that threw: leave no pool open.
export const closePools = () => Promise.all([...live].map((p) => p.close()));

type Result = [pass: boolean, detail: unknown];

// `only` names one case to run alone ("proto-chain" or "wasm-loop"), for the Deno runs that need a quiet process.
export async function poolSmoke(only?: string): Promise<string[]> {
  const log: string[] = [];
  const alone = ["proto-chain", "wasm-loop"];
  if (only !== undefined && !alone.includes(only)) return [`FAIL pool smoke: unknown case ${only}`];
  // Deno runs the spinning cases of 4 one per process, so the main run leaves them out.
  const want = (id: string) => (only === undefined ? !(deno && alone.includes(id)) : only === id);
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  // A known failure (issue): the check must fail. Where `leaks` is false the runtime is measured clean, so it is plain;
  // "sometimes" is a leak that a run may miss (a wasm loop on Deno ends now and then), so either outcome passes.
  type Leaks = boolean | "sometimes";
  const xfail = async (leaks: Leaks, issue: number, name: string, fn: () => Promise<Result>) => {
    const [pass, detail] = await fn();
    if (!leaks) return check(name, pass, detail);
    if (leaks === "sometimes" && pass)
      return log.push(`ok pool ${name} (no #${issue} leak this run) ${JSON.stringify(detail)}`);
    log.push(
      pass
        ? `FAIL pool ${name} is now clean: drop the #${issue} exemption ${JSON.stringify(detail)}`
        : `xfail pool ${name} (#${issue})`,
    );
  };
  // The preempts report and the core's refusal are properties of the whole run, not of one spinning case.
  if (only === undefined) log.push(...(await preemptsSmoke()));
  const opts = { size: 2, maxWorkers: 4 };
  // The four cold signal checks need a pool whose loads wait for the gate.
  const gated = (gate: Promise<void>) =>
    make({
      ...opts,
      wasm: {
        bytes: async (name: string) => {
          await gate;
          return new Uint8Array(await readFile(gen(name)));
        },
      },
    });
  const up = async (p: Pool) => {
    const next = await p.invoke(verb("return 'up'"), enc.encode(""), { deadlineMs: 30_000 });
    return next.ok && dec.decode(next.value) === "up";
  };
  // The call ends at its deadline with the right code, then the pool answers the next call.
  const ends = async (
    p: Pool,
    name: string,
    body: string,
    code: string,
    extra: object = {},
  ): Promise<void> => {
    const t0 = performance.now();
    const o = await p.invoke(verb(body), enc.encode(""), { deadlineMs: 1_500, ...extra });
    const ms = Math.round(performance.now() - t0);
    // The floor catches a deadline that fires early; a limit that ends the call sooner has no floor.
    const floor = code === "timeout" ? 1_450 : 0;
    check(`${name} ends as ${code}`, !o.ok && o.error.code === code && ms >= floor && ms < 6_000, {
      o,
      ms,
    });
    check(`${name}: the pool serves the next call`, await up(p), null);
  };
  const cpuOver = async (ms: number) => {
    const c0 = process.cpuUsage();
    await sleep(ms);
    const c1 = process.cpuUsage(c0);
    return Math.round((c1.user + c1.system) / 1000);
  };
  // 1.5 s after the kill the runner's own limits have ended the call: nothing counted lost and the process is idle.
  // `base` is the CPU over one second before the case, so a thread an earlier case left spinning is not counted.
  // A spinning thread uses CPU in every second; work the runtime put off (a GC, a compile, page reclaim on a loaded
  // machine) lands in one. So a loud second is forgiven when the two after it are quiet.
  const idle = async (pool: Pool, base = 0, settle = 1_500): Promise<Result> => {
    await sleep(settle);
    const quiet = (ms: number) => ms < base + 200;
    const first = await cpuOver(1_000);
    const after = quiet(first) ? [] : [await cpuOver(1_000), await cpuOver(1_000)];
    return [
      pool.executors.lost === 0 && after.every(quiet),
      { executors: pool.executors, cpuMs: [first, ...after], base },
    ];
  };
  // Closes the pool, then expects the signals read before the close (`seen`) to show a leak (leaky) or none.
  const leaks = async (leaky: Leaks, issue: number, name: string, pool: Pool, seen: Result) => {
    await pool.close();
    await xfail(leaky, issue, name, async () => seen);
  };
  const warm = (p: Pool) => p.invoke(verb("return ''"), enc.encode(""), { deadlineMs: 30_000 });

  // 1. The runner's interrupt ends a plain loop, and the heap cap ends a memory bomb, so neither reaches terminate().
  if (want("basic")) {
    const p = make(opts);
    await warm(p);
    await ends(p, "a loop", "for (;;) {}", "timeout");
    await ends(
      p,
      "a memory bomb",
      "var k = []; for (;;) k.push(new Uint8Array(1 << 20));",
      "memory-limit",
      {
        deadlineMs: 30_000,
        heapBytes: 4 << 20,
      },
    );
    const [pass, detail] = await idle(p);
    check(
      "after a loop and a memory bomb: no executor is lost and no CPU is used while idle",
      pass,
      detail,
    );
    await p.close();
  }

  // 2. A hung import: the worker is blocked in Atomics.wait. Deno's terminate() alone does not end such a worker, so
  // the pool wakes it first, and every runtime must end it with no thread or memory left (#494). A blocked thread
  // uses no CPU, so it runs before the contract, where memory the contract freed would hide the growth.
  if (want("hung")) {
    const hp = make(opts);
    await warm(hp);
    const hang = { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } };
    await ends(hp, "a hung import", "return compose('v', '');", "timeout", { imports: hang });
    const kill = () =>
      hp.invoke(verb("return compose('v', '');"), enc.encode(""), {
        deadlineMs: 300,
        imports: hang,
      });
    for (let i = 0; i < 5; i++) await kill(); // settle
    await sleep(1_500);
    // Two batches, and the larger growth counts: pages swapped out under memory pressure can make one batch read
    // as shrinking, and only a runtime where both stay flat is clean.
    const r0 = process.memoryUsage().rss;
    for (let i = 0; i < 5; i++) await kill();
    await sleep(1_500);
    const r1 = process.memoryUsage().rss;
    for (let i = 0; i < 5; i++) await kill();
    await sleep(1_500);
    const r2 = process.memoryUsage().rss;
    const batches = [Math.round((r1 - r0) / MiB), Math.round((r2 - r1) / MiB)];
    const growthMiB = Math.max(...batches);
    const lostOk = hp.executors.lost === 0;
    await leaks(
      false,
      494,
      "after a hung import: no executor is lost and memory does not grow",
      hp,
      [lostOk && growthMiB <= 20, { executors: hp.executors, batches, growthMiB }],
    );
  }

  // 3. The contract suite.
  if (want("contract")) {
    // The contract's promises apply to a driver with preempts: true, which this pool is not here; it is run as one
    // so the pool's calls are still held to them (the loops that escape terminate() are the xfail cases below).
    const asPreempting = (p: Pool): Pool =>
      new Proxy(p, { get: (t, k) => (k === "preempts" ? true : Reflect.get(t, k)) });
    const report = await runContract(() => asPreempting(make(opts)), {
      makeGated: (g) => asPreempting(gated(g)),
    });
    for (const r of report.results)
      if (r.status !== "pass") log.push(`FAIL pool contract ${r.message}`);
    check(
      "contract suite passes (run as preempts: true; guest stop tracked as #487)",
      report.ok && report.results.every((r) => r.status === "pass"),
      report.results.filter((r) => r.status !== "pass").map((r) => [r.id, r.status]),
    );
    log.push(
      `pool contract ${report.results.filter((r) => r.status === "pass").length}/${report.results.length}`,
    );
  }

  // 4. Cases that leave a spinning thread, each on its own pool so one is not blamed for another's thread.
  // A JS verb the QuickJS interrupt cannot end for seconds: reads through a 100,000-deep prototype chain. Only
  // terminate() ends it, and on Deno and Bun the thread keeps spinning.
  if (want("proto-chain")) {
    const base = await cpuOver(1_000);
    const cp = make(opts);
    await warm(cp);
    await ends(
      cp,
      "a prototype-chain loop",
      "var o = {}; for (var i = 0; i < 100000; i++) o = Object.create(o); " +
        "for (;;) { if (o.missing !== undefined) return 'x'; }",
      "timeout",
    );
    const seen = await idle(cp, base, 0);
    await leaks(
      true,
      487,
      "after a prototype-chain loop: no executor is lost and no CPU is used",
      cp,
      seen,
    );
  }

  // 4, continued. A wasm verb that spins is ended by the deadline too, with fuel far past what it can burn first.
  if (want("wasm-loop")) {
    const probe = new Uint8Array(
      await readFile(new URL("../fixtures/wasm/probe.wasm", import.meta.url)),
    );
    const base = await cpuOver(1_000);
    const wp = make(opts);
    const compiled = await wp.wasmVerbs.compile(probe, { recompile: false });
    check("wasm probe compiles", compiled.ok, compiled);
    if (compiled.ok) {
      const t0 = performance.now();
      const o = await wp.wasmVerbs.invoke(compiled.value.artifact, Uint8Array.of(1), {
        expectedSha256: compiled.value.artifactSha256,
        fuel: 10_000_000_000,
        memoryBytes: 4 << 20,
        deadlineMs: 1_500,
      });
      const ms = Math.round(performance.now() - t0);
      check(
        "a wasm loop ends as timeout",
        !o.ok && o.error.code === "timeout" && ms >= 1_450 && ms < 6_000,
        { o, ms },
      );
    }
    const seen = await idle(wp, base);
    await leaks(
      deno ? "sometimes" : true,
      487,
      "after a wasm loop: no executor is lost and no CPU is used",
      wp,
      seen,
    );
  }

  // 5. Composition under the default maxWorkers; the small pool above cannot hold a tree of depth 8.
  if (want("compose")) {
    const kp = make({});
    const text = (o: { ok: boolean; value?: Uint8Array }) =>
      o.ok && o.value ? dec.decode(o.value) : o;
    const seen: number[] = [];
    const level = (n: number): { compose: { invoke: unknown } } => ({
      compose: {
        invoke: async (_v: string, _i: Uint8Array, call: { remainingMs: number }) => {
          seen.push(call.remainingMs);
          const o = await kp.invoke(
            verb(n < 8 ? "return compose('v', '')" : "return 'leaf'"),
            enc.encode(""),
            { deadlineMs: call.remainingMs, imports: level(n + 1) },
          );
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    });
    const tree = await kp.invoke(verb("return compose('v', '')"), enc.encode(""), {
      deadlineMs: 20_000,
      imports: level(1),
    });
    check(
      "compose nested to depth 8 returns the leaf and remainingMs shrinks",
      text(tree) === "leaf" &&
        seen.length === 8 &&
        seen.every((s, i) => i === 0 || s < (seen[i - 1] ?? 0)),
      { tree, seen },
    );

    const names: string[] = [];
    const two = await kp.invoke(
      verb("var a = compose('a', ''); var b = compose('b', ''); return a + b;"),
      enc.encode(""),
      {
        deadlineMs: 20_000,
        imports: {
          compose: {
            invoke: async (v: string) => {
              names.push(v);
              return enc.encode(`<${v}>`);
            },
          },
        },
      },
    );
    check(
      "two composes in a row both answer, in order",
      text(two) === "<a><b>" && names.join() === "a,b",
      { two, names },
    );

    // The parent's deadline passes while its child runs: the parent is lost at its own deadline, the child ends at
    // its own, and the pool serves the next call.
    let child: ReturnType<Pool["invoke"]> | undefined;
    const t0 = performance.now();
    const parent = await kp.invoke(verb("return compose('v', '')"), enc.encode(""), {
      deadlineMs: 800,
      imports: {
        compose: {
          invoke: async () => {
            child = kp.invoke(verb("for (;;) {}"), enc.encode(""), { deadlineMs: 2_500 });
            const o = await child;
            if (!o.ok) throw o.error;
            return o.value;
          },
        },
      },
    });
    const ms = Math.round(performance.now() - t0);
    check(
      "a parent lost while its child runs ends as timeout at its own deadline",
      !parent.ok && parent.error.code === "timeout" && ms >= 750 && ms < 2_000,
      { parent, ms },
    );
    const c = await child;
    check(
      "the child of a lost parent ends as timeout",
      !!c && !c.ok && c.error.code === "timeout",
      c,
    );
    check("the pool serves the next call after a lost parent", await up(kp), null);
    await kp.close();
  }
  return log;
}
