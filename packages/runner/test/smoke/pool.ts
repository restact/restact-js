// The pool on Deno and Bun (ADR 0023 section 7): each slot is a child process of the host's runtime, ended with SIGKILL
// at the deadline and replaced, so every runaway stops at the pool's boundary. Shared by both smokes; the Deno one runs
// it with the permissions its package script lists, and nothing here needs more. In this order:
//   0. the preempts report (true) and createCore taking the pool without trustedVerbs;
//   1. a loop and a memory bomb, which the runner ends itself, each followed by idle CPU in the host and the slots,
//      then a hung import;
//   2. the contract suite over createPool, as it stands (preempts: true);
//   3. a JS verb that escapes the QuickJS interrupt (a prototype-chain loop) and a wasm loop, which only a kill ends:
//      the call ends as timeout, the slot's process is gone, and the pool serves the next call;
//   4. composition, ending with a lost parent and four trees that each compose once on four slots;
//   5. what is particular to processes: the default size, close(), a killed host, Deno's --allow-run (pool-child.ts).
// Processes are counted with ps, so a leak is a pid that is still there, not a guess from CPU or memory.
import { readFile } from "node:fs/promises";
import { runContract } from "../../src/contract/index.ts";
import { createPool } from "../../src/node/index.ts";
import { unsuppliedCases } from "../unsupplied-import.ts";
import {
  alive,
  childCpu,
  childrenOf,
  cpuGain,
  sleep,
  survivors,
  waitChildren,
} from "./child-proc.ts";
import { childPoolSmoke } from "./pool-child.ts";
import { preemptsSmoke } from "./pool-preempts.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const gen = (name: string) => new URL(`../../gen/${name}`, import.meta.url);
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

export async function poolSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  log.push(...(await preemptsSmoke()));
  const opts = { size: 2, maxWorkers: 4 };
  // An import the host does not supply is named and minted, as on the in-process runner and the thread pool (#594).
  {
    const p = make(opts);
    for (const c of await unsuppliedCases(p)) check(c.name, c.pass, c.detail);
    await p.close();
  }
  // One slot, so the process that runs a call is the only child there is.
  const single = { size: 1, maxWorkers: 1 };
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
  // A runaway only a kill can end. The process that was running it is read while it spins, so "gone" is a pid that
  // was seen alive and is not any more, not a pid that was never there.
  const killed = async (
    p: Pool,
    name: string,
    run: () => Promise<{ ok: boolean; error?: { code: string } }>,
  ): Promise<void> => {
    const t0 = performance.now();
    const pending = run().then((o) => ({ o, ms: Math.round(performance.now() - t0) }));
    // The call is running in the pool's only slot, so the only child is the process running it.
    const spinning = (await waitChildren((c) => c.length >= 1, 10_000)) ?? [];
    await sleep(300);
    const { o, ms } = await pending;
    check(
      `${name} ends as timeout`,
      !o.ok && o.error?.code === "timeout" && ms >= 1_450 && ms < 6_000,
      { o, ms },
    );
    check(
      `${name}: the slot's process was running it and is gone`,
      spinning.length === 1 && (await survivors(spinning, 2_000)).length === 0,
      { spinning, alive: spinning.filter(alive) },
    );
    check(`${name}: the pool serves the next call`, await up(p), null);
    check(
      `${name}: no process is left but the replacement`,
      childrenOf().filter((c) => spinning.includes(c)).length === 0 && childrenOf().length <= 1,
      { children: childrenOf(), spinning },
    );
  };
  const cpuOver = async (ms: number) => {
    const c0 = process.cpuUsage();
    await sleep(ms);
    const c1 = process.cpuUsage(c0);
    return Math.round((c1.user + c1.system) / 1000);
  };
  // 1.5 s after the case nothing is counted lost and nothing is spinning, in the host or in a slot's process.
  // The host: `base` is its CPU over one second before the case. A spinner is loud in every second and a one-off burst is
  // not, so one loud second passes when the two after it are quiet.
  // The slots: ps counts whole seconds, so they are read over 3 s and may gain one in total (a spinner gains about 3);
  // a child that is new in the window counts what it has used, which is only its start.
  const idle = async (pool: Pool, base = 0, settle = 1_500): Promise<[boolean, unknown]> => {
    await sleep(settle);
    const k0 = childCpu();
    const quiet = (ms: number) => ms < base + 200;
    const first = await cpuOver(1_000);
    const host = quiet(first) ? [first] : [first, await cpuOver(1_000), await cpuOver(1_000)];
    if (host.length === 1) await sleep(2_000);
    const children = cpuGain(k0, childCpu());
    return [
      pool.executors.lost === 0 && (quiet(first) || host.slice(1).every(quiet)) && children <= 1,
      { executors: pool.executors, hostCpuMs: host, base, childCpuSeconds: children },
    ];
  };
  const warm = (p: Pool) => p.invoke(verb("return ''"), enc.encode(""), { deadlineMs: 30_000 });

  // 1. The runner's interrupt ends a plain loop, and the heap cap ends a memory bomb: nothing is lost, and the
  // process count stays at the pool's own.
  {
    const base = await cpuOver(1_000);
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
    const [pass, detail] = await idle(p, base);
    check(
      "after a loop and a memory bomb: no executor is lost, no more processes than maxWorkers, and no CPU is used while idle",
      pass && childrenOf().length <= opts.maxWorkers,
      { ...(detail as object), children: childrenOf() },
    );
    await p.close();
  }

  // 1, continued. A hung import: the slot's process is blocked on a reply that never comes. Every kill is a process
  // that ends, so the host's own memory and the count of processes stay flat across many.
  {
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
    // Two batches, and the larger growth counts: only a runtime where both stay flat is clean.
    const r0 = process.memoryUsage().rss;
    for (let i = 0; i < 5; i++) await kill();
    await sleep(1_500);
    const r1 = process.memoryUsage().rss;
    for (let i = 0; i < 5; i++) await kill();
    await sleep(1_500);
    const r2 = process.memoryUsage().rss;
    const growthMiB = Math.max(Math.round((r1 - r0) / MiB), Math.round((r2 - r1) / MiB));
    const n = childrenOf().length;
    check(
      "after a hung import: no executor is lost, processes stay at maxWorkers or fewer, memory does not grow",
      hp.executors.lost === 0 && n <= opts.maxWorkers && growthMiB <= 20,
      { executors: hp.executors, children: n, growthMiB },
    );
    await hp.close();
  }

  // 2. The contract suite, with nothing standing in for a preempting driver: the pool reports preempts: true itself.
  {
    const report = await runContract(() => make(opts), {
      makeGated: (g) => gated(g),
      queuedLimitMs: 45_000,
    });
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
  }

  // 3. A JS verb the QuickJS interrupt cannot end for seconds: reads through a 100,000-deep prototype chain.
  {
    const base = await cpuOver(1_000);
    const cp = make(single);
    await warm(cp);
    await killed(cp, "a prototype-chain loop", () =>
      cp.invoke(
        verb(
          "var o = {}; for (var i = 0; i < 100000; i++) o = Object.create(o); " +
            "for (;;) { if (o.missing !== undefined) return 'x'; }",
        ),
        enc.encode(""),
        { deadlineMs: 1_500 },
      ),
    );
    const [pass, detail] = await idle(cp, base);
    check("after a prototype-chain loop: no executor is lost and no CPU is used", pass, detail);
    await cp.close();
  }

  // 3, continued. A wasm verb that spins, with fuel far past what it can burn before the deadline.
  {
    const probe = new Uint8Array(
      await readFile(new URL("../fixtures/wasm/probe.wasm", import.meta.url)),
    );
    const base = await cpuOver(1_000);
    const wp = make(single);
    const compiled = await wp.wasmVerbs.compile(probe, { recompile: false });
    check("wasm probe compiles", compiled.ok, compiled);
    if (compiled.ok) {
      await killed(wp, "a wasm loop", () =>
        wp.wasmVerbs.invoke(compiled.value.artifact, Uint8Array.of(1), {
          expectedSha256: compiled.value.artifactSha256,
          fuel: 10_000_000_000,
          memoryBytes: 4 << 20,
          deadlineMs: 1_500,
        }),
      );
      const [pass, detail] = await idle(wp, base);
      check("after a wasm loop: no executor is lost and no CPU is used", pass, detail);
    }
    await wp.close();
    check(
      "after close: no process of the pool is left",
      (await waitChildren((c) => c.length === 0, 2_000)) !== undefined,
      childrenOf(),
    );
  }

  // 4. Composition at depth 8 needs nine slots at once (each parent holds its own while its child runs).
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

  // 4, continued. Four trees that each compose once on four slots (ADR 0023 amendment 2026-12-13): every executor then
  // waits on a queued child, so the scheduler refuses one child at once and the four calls settle well before their
  // 20 s deadline. Three end ok; the parent whose child was refused passes the refusal up.
  {
    const MESSAGE = "the pool is at capacity: every executor waits on a composed call";
    const sp = make({ size: 4, maxWorkers: 4 });
    type Out = { ok: boolean; error?: { code: string; message: string; minted?: boolean } };
    const seen: Out[] = [];
    const tree = (i: number, nested?: boolean) => ({
      token: `stall${i}`,
      tenant: i.toString(16).padStart(16, "0"),
      ...(nested ? { nested } : {}),
    });
    const imports = (i: number) => ({
      compose: {
        invoke: async (_v: string, _in: Uint8Array, call: { remainingMs: number }) => {
          const o = await sp.invoke(verb("return 'leaf'"), enc.encode(""), {
            deadlineMs: call.remainingMs,
            tree: tree(i, true),
          } as never);
          seen.push(o as Out);
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    });
    const t0 = performance.now();
    const outs = await Promise.race([
      Promise.all(
        [1, 2, 3, 4].map((i) =>
          sp.invoke(verb("return compose('v', '')"), enc.encode(""), {
            deadlineMs: 20_000,
            tree: tree(i),
            imports: imports(i),
          } as never),
        ),
      ),
      sleep(10_000).then(() => undefined),
    ]);
    const ms = Math.round(performance.now() - t0);
    check("four trees that each compose once on four slots settle by 10 s", outs !== undefined, {
      ms,
    });
    if (outs) {
      const bad = (outs as Out[]).filter((o) => !o.ok);
      check(
        "three of the four end ok and the parent that passed the refusal up ends unavailable",
        bad.length === 1 &&
          bad[0]?.error?.code === "unavailable" &&
          bad[0]?.error?.message === MESSAGE,
        outs,
      );
      check(
        "exactly one compose import is refused, minted, with the stall message",
        seen.filter(
          (o) =>
            !o.ok &&
            o.error?.code === "unavailable" &&
            o.error.message === MESSAGE &&
            o.error.minted === true,
        ).length === 1,
        seen,
      );
    }
    await sp.close();
  }

  // 5. Processes: the default size, close(), a killed host, Deno's permission.
  log.push(...(await childPoolSmoke()));
  return log;
}
