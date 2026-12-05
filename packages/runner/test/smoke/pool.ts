// The pool on Deno and Bun (ADR 0023 section 7). Shared by both smokes; the Deno one runs it with the permissions its
// package script lists, and nothing here needs more. In this order:
//   1. a loop and a memory bomb, which the runner ends itself, so no thread is left: each is followed by a check that
//      the pool serves the next call, then one of idle CPU and lost executors;
//   2. a hung import: a blocked thread uses no CPU, so it runs before the contract, where memory the contract freed
//      would hide its growth;
//   3. the contract suite over createPool;
//   4. every case that leaves a spinning thread, AFTER the contract so it cannot skew the contract's timing checks: a
//      JS verb that escapes the QuickJS interrupt, a wasm loop, then composition (a lost parent).
// On Deno and Bun terminate() does not stop a thread that never yields: plain JS on Deno, wasm on both, and the JS
// runner is wasm too. On Deno it also does not end a worker blocked in Atomics.wait, though its exit event still
// fires, so executors.lost stays 0. These are known failures (restact-js #487; the hung import's memory is #494).
// xfail runs the check and requires it to fail, so it goes red when a runtime or a fix makes the case clean. Its
// line does not start with FAIL. The idle checks of 4 compare with the CPU spent before the case, because the
// contract's own wasm loop leaves a thread spinning (Bun also logs a slot-lost event for it, a warning only).
import { readFile } from "node:fs/promises";
import { runContract } from "../../src/contract/index.ts";
import { createPool } from "../../src/node/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const gen = (name: string) => new URL(`../../gen/${name}`, import.meta.url);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const bun = "Bun" in globalThis;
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

export async function poolSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  // A known failure (issue): the check must fail. Where `leaks` is false the runtime is measured clean, so it is plain.
  const xfail = async (leaks: boolean, issue: number, name: string, fn: () => Promise<Result>) => {
    const [pass, detail] = await fn();
    if (!leaks) return check(name, pass, detail);
    log.push(
      pass
        ? `FAIL pool ${name} is now clean: drop the #${issue} exemption`
        : `xfail pool ${name} (#${issue})`,
    );
  };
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
  // By default 1.5 s after the kill the thread is gone: nothing counted lost (never fires on Deno for a blocked worker, so that
  // is not claimed there) and the process is idle, not spinning.
  const cpuOver = async (ms: number) => {
    const c0 = process.cpuUsage();
    await sleep(ms);
    const c1 = process.cpuUsage(c0);
    return Math.round((c1.user + c1.system) / 1000);
  };
  // Waits (up to 20 s) for threads leaked by earlier cases to end, then returns the CPU over one second: 0 where they
  // do, and where one never ends, what it costs.
  const quiesce = async () => {
    let cpu = await cpuOver(1_000);
    for (let i = 0; i < 20 && cpu >= 200; i++) cpu = await cpuOver(1_000);
    return cpu;
  };
  // `base` is the CPU over the same second before the case: after the contract's own wasm loop, a thread is already
  // spinning in this process, so the case must add no more than that.
  const idle = async (pool: Pool, lost: boolean, base = 0, settle = 1_500): Promise<Result> => {
    await sleep(settle);
    const cpuMs = await cpuOver(1_000);
    return [
      (!lost || pool.executors.lost === 0) && cpuMs < base + 200,
      { executors: pool.executors, cpuMs, base },
    ];
  };
  const warm = (p: Pool) => p.invoke(verb("return ''"), enc.encode(""), { deadlineMs: 30_000 });

  // 1. The runner's interrupt ends a plain loop, and the heap cap ends a memory bomb, so neither reaches terminate().
  const p = make(opts);
  await warm(p);
  await ends(p, "a loop", "for (;;) {}", "timeout");
  await ends(
    p,
    "a memory bomb",
    "var k = []; for (;;) k.push(new Uint8Array(1 << 20));",
    "memory-limit",
    { deadlineMs: 30_000, heapBytes: 4 << 20 },
  );
  {
    const [pass, detail] = await idle(p, true);
    check(
      "after a loop and a memory bomb: no executor is lost and no CPU is used while idle",
      pass,
      detail,
    );
  }
  await p.close();

  // A hung import: the worker is blocked in Atomics.wait. Bun and Node end it cleanly; Deno leaves the thread and
  // its memory behind (restact-js #494). A blocked thread uses no CPU, so this one runs before the contract: after it,
  // memory the contract freed would mask the growth.
  {
    const hp = make(opts);
    await warm(hp);
    const base = await quiesce();
    await ends(hp, "a hung import", "return compose('v', '');", "timeout", {
      imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } },
    });
    check("after a hung import: no CPU is in use while idle", (await idle(hp, false, base))[0], {
      base,
    });
    const kill = () =>
      hp.invoke(verb("return compose('v', '');"), enc.encode(""), {
        deadlineMs: 300,
        imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } },
      });
    await xfail(!bun, 494, "repeated hung imports do not grow memory", async () => {
      for (let i = 0; i < 5; i++) await kill(); // settle
      await sleep(1_500);
      const r0 = process.memoryUsage().rss;
      for (let i = 0; i < 5; i++) await kill();
      await sleep(1_500);
      const growth = Math.round((process.memoryUsage().rss - r0) / MiB);
      return [growth <= 50, { growthMiB: growth }];
    });
    await hp.close();
  }

  // 3. The contract suite.
  const report = await runContract(() => make(opts), { makeGated: gated });
  for (const r of report.results)
    if (r.status !== "pass") log.push(`FAIL pool contract ${r.message}`);
  check(
    "contract suite passes",
    report.ok && report.results.every((r) => r.status === "pass"),
    report.results.filter((r) => r.status !== "pass").map((r) => [r.id, r.status]),
  );
  log.push(
    `pool contract ${report.results.filter((r) => r.status === "pass").length}/${report.results.length}`,
  );

  // 4. Cases that leave a spinning thread, each on its own pool so one is not blamed for another's thread.
  // A JS verb the QuickJS interrupt cannot end for seconds: reads through a 100,000-deep prototype chain. Only
  // terminate() ends it, and on Deno and Bun the thread keeps spinning.
  {
    const cp = make(opts);
    await warm(cp);
    const base = await quiesce();
    await ends(
      cp,
      "a prototype-chain loop",
      "var o = {}; for (var i = 0; i < 100000; i++) o = Object.create(o); for (;;) { if (o.missing !== undefined) return 'x'; }",
      "timeout",
    );
    await xfail(
      true,
      487,
      "after a prototype-chain loop: no executor is lost and no CPU is used while idle",
      () => idle(cp, true, base, 0),
    );
    await cp.close();
  }

  // A wasm verb that spins is ended by the deadline too, with fuel far past what it can burn first.
  {
    const wp = make(opts);
    const base = await quiesce();
    const probe = new Uint8Array(
      await readFile(new URL("../fixtures/wasm/probe.wasm", import.meta.url)),
    );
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
      await xfail(
        true,
        487,
        "after a wasm loop: no executor is lost and no CPU is used while idle",
        () => idle(wp, true, base),
      );
    }
    await wp.close();
  }

  // Composition under the default maxWorkers; the small pool above cannot hold a tree of depth 8.
  {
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
