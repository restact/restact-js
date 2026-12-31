import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Imports, LogEntry, Outcome, Runner } from "./contract.ts";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

// The runner runs promise jobs inside the call: an async entry point answers its resolved value, a rejection fails
// the call as a throw does (a plain Error is script-error), and continuations (after an await, .then,
// queueMicrotask) run before the answer is read.
const D = 30_000;
type Call = (
  src: string,
  o?: { http?: boolean; imports?: Imports; deadlineMs?: number },
) => Promise<{ out: Outcome<Uint8Array>; logs: string[] }>;
type Made = { call: Call; close(): Promise<void> };
const drivers: { name: string; make: () => Promise<Made> }[] = [
  {
    name: "in process",
    make: async () => {
      const r: Runner = await makeRunner();
      return { call: sink((s, o) => r.invoke(s, bytes("in"), o)), close: () => r.close() };
    },
  },
  {
    name: "pool",
    make: async () => {
      const p = await makePool();
      return { call: sink((s, o) => p.invoke(s, bytes("in"), o)), close: () => p.close() };
    },
  },
];
function sink(
  go: (
    s: string,
    o: { deadlineMs: number; http?: boolean; imports?: Imports; onLog: (e: LogEntry) => void },
  ) => Promise<Outcome<Uint8Array>>,
): Call {
  return async (src, o) => {
    const logs: string[] = [];
    const out = await go(src, {
      deadlineMs: D,
      ...o,
      onLog: (e) => e.stream === "log" && logs.push(JSON.parse(e.line)),
    });
    return { out, logs };
  };
}

for (const d of drivers) {
  describe(d.name, () => {
    // One runner per driver: a pool is slow to start cold, and each case is independent of the others.
    let m: Made;
    before(async () => {
      m = await d.make();
    });
    after(() => m.close());
    const T = (name: string, f: (c: Call) => Promise<void>) => it(name, () => f(m.call));
    const body = (r: { out: Outcome<Uint8Array> }) => text(ok(r.out));
    const scriptError = (r: { out: Outcome<Uint8Array> }, re: RegExp) => {
      const e = fail(r.out);
      assert.equal(e.code, "script-error");
      assert.match(e.message, re);
    };

    T("a synchronous invoke answers its value (control)", async (call) => {
      assert.equal(body(await call("function invoke(input) { return { a: 1 }; }")), '{"a":1}');
    });

    T("an async invoke answers its resolved value", async (call) => {
      assert.equal(
        body(await call("async function invoke(input) { return { a: 1 }; }")),
        '{"a":1}',
      );
    });

    T("a returned Promise.resolve answers its value", async (call) => {
      assert.equal(
        body(await call("function invoke(input) { return Promise.resolve({ a: 1 }); }")),
        '{"a":1}',
      );
    });

    T("an async invoke that throws is script-error with its message", async (call) => {
      scriptError(await call("async function invoke(input) { throw new Error('boom'); }"), /boom/);
    });

    T("a returned rejected promise is script-error with its message", async (call) => {
      scriptError(
        await call("function invoke(input) { return Promise.reject(new Error('boom')); }"),
        /boom/,
      );
    });

    T("a rejection after an await is script-error", async (call) => {
      scriptError(
        await call("async function invoke(input) { await null; throw new Error('late'); }"),
        /late/,
      );
    });

    // The stray rejection is a separate promise from the entry's; the entry itself answers a value.
    T("an unhandled rejection fails the call even when invoke returns a value", async (call) => {
      scriptError(
        await call("function invoke(input) { Promise.reject(new Error('stray')); return 'fine'; }"),
        /stray/,
      );
    });

    T("a handled rejection does not fail the call", async (call) => {
      const r = await call(
        "function invoke(input) { Promise.reject(new Error('caught')).catch(() => log('handled')); return 'fine'; }",
      );
      assert.equal(body(r), "fine");
      assert.deepEqual(r.logs, ["handled"]);
    });

    // script-error with this message, not timeout, shows the runner gave up on its own before the deadline.
    T("an entry promise that never settles is script-error, not a timeout", async (call) => {
      const r = await call("function invoke(input) { return new Promise(() => {}); }", {
        deadlineMs: 2000,
      });
      scriptError(r, /never settled/);
    });

    T("code after an await, a then and a queueMicrotask all run, in order", async (call) => {
      const r = await call(
        "async function invoke(input) { log('before'); await null; log('after-await');" +
          " Promise.resolve().then(() => log('then')); queueMicrotask(() => log('microtask')); return 1; }",
      );
      assert.equal(body(r), "1");
      assert.deepEqual(r.logs, ["before", "after-await", "then", "microtask"]);
    });

    T(
      "a then and a queueMicrotask scheduled in a sync invoke run before the answer",
      async (call) => {
        const r = await call(
          "function invoke(input) { Promise.resolve().then(() => log('then')); queueMicrotask(() => log('microtask')); log('sync'); return 'x'; }",
        );
        assert.equal(body(r), "x");
        assert.deepEqual(r.logs, ["sync", "then", "microtask"]);
      },
    );

    T("a job queued at top level runs before invoke", async (call) => {
      const r = await call(
        "Promise.resolve().then(() => log('top-job')); function invoke(input) { log('invoke'); return 1; }",
      );
      assert.equal(body(r), "1");
      assert.deepEqual(r.logs, ["top-job", "invoke"]);
    });

    // A spinning continuation holds the host; the deadline still ends it, bounded and structured.
    T("an awaited infinite loop ends timeout at its deadline", async (call) => {
      const t0 = performance.now();
      const r = await call("async function invoke(input) { await null; for (;;) {} }", {
        deadlineMs: 1000,
      });
      assert.equal(fail(r.out).code, "timeout");
      assert.ok(performance.now() - t0 < 5000, "ended near the deadline");
    });

    // Upstream rule: a throw ends the call without draining the job queue.
    T("a job queued before a synchronous throw does not run", async (call) => {
      const r = await call(
        "function invoke(input) { Promise.resolve().then(() => log('job')); throw new Error('boom'); }",
      );
      scriptError(r, /boom/);
      assert.deepEqual(r.logs, []);
    });

    const imports = (seen: unknown[][]) => ({
      response: {
        setStatus: (s: number) => void seen.push(["status", s]),
        setHeader: (n: string, v: string) => void seen.push(["header", n, v]),
      },
    });
    const H = "{ status: 201, headers: { 'x-a': '1' }, body: 'ok' }";
    const applied = [
      ["status", 201],
      ["header", "x-a", "1"],
    ];

    T("an async handle in http mode applies its status, header and body", async (call) => {
      const seen: unknown[][] = [];
      const r = await call(`async function handle(i) { return ${H}; }`, {
        http: true,
        imports: imports(seen),
      });
      assert.equal(body(r), "ok");
      assert.deepEqual(seen, applied);
    });

    T("a sync handle in http mode applies its status and header (control)", async (call) => {
      const seen: unknown[][] = [];
      const r = await call(`function handle(i) { return ${H}; }`, {
        http: true,
        imports: imports(seen),
      });
      assert.equal(body(r), "ok");
      assert.deepEqual(seen, applied);
    });

    T(
      "an async handle that rejects in http mode is script-error and applies nothing",
      async (call) => {
        const seen: unknown[][] = [];
        const r = await call("async function handle(i) { throw new Error('boom'); }", {
          http: true,
          imports: imports(seen),
        });
        scriptError(r, /boom/);
        assert.deepEqual(seen, []);
      },
    );
  });
}

// Promise jobs are bounded like any other code: the deadline ends a spinning or endlessly re-queued job as timeout,
// and a small tick cap ends it as cpu-budget. The tick-capped cases run under the long deadline D so the cap never
// races the clock. After each, the same runner serves a normal call.
const SPIN = "for (;;) {}";
const jobs = [
  [
    "a job that queues a job forever",
    "function f() { Promise.resolve().then(f); } function invoke(i) { f(); return 1; }",
  ],
  [
    "a job that spins after a synchronous return",
    `function invoke(i) { Promise.resolve().then(() => { ${SPIN} }); return 1; }`,
  ],
  [
    "a spinning job queued from toJSON",
    `function invoke(i) { return { toJSON() { Promise.resolve().then(() => { ${SPIN} }); return 1; } }; }`,
  ],
] as const;
const makers: [string, (o: object) => Promise<Pick<Runner, "invoke" | "close">>][] = [
  ["in process", (o) => makeRunner(o as never)],
  ["pool", (o) => makePool(o as never) as never],
];
for (const [name, make] of makers) {
  describe(`${name}: job bounds`, () => {
    let plain: Awaited<ReturnType<typeof make>>;
    let capped: Awaited<ReturnType<typeof make>>;
    before(async () => {
      plain = await make({});
      capped = await make({ maxTicks: 100 });
    });
    after(async () => {
      await plain.close();
      await capped.close();
    });
    const go = (r: typeof plain, src: string, deadlineMs: number) =>
      r.invoke(src, bytes(""), { deadlineMs });
    const serves = async (r: typeof plain) =>
      assert.equal(text(ok(await go(r, verb("return 'up'"), D))), "up");

    for (const [what, src] of jobs) {
      it(`${what} ends timeout at the deadline`, async () => {
        assert.equal(fail(await go(plain, src, 1000)).code, "timeout");
        await serves(plain);
      });
      it(`${what} ends cpu-budget under a small tick cap`, async () => {
        const e = fail(await go(capped, src, D));
        assert.deepEqual([e.code, e.minted], ["cpu-budget", true], e.message);
        await serves(capped);
      });
    }

    it("a rejection handled before the queue empties does not fail the call", async () => {
      for (const src of [
        "async function invoke(i) { const p = Promise.reject(new Error('x')); await null; await null; p.catch(() => {}); return 'ok'; }",
        "function invoke(i) { const p = Promise.reject(new Error('x')); Promise.resolve().then(() => Promise.resolve()).then(() => p.catch(() => {})); return 'ok'; }",
      ])
        assert.equal(text(ok(await go(plain, src, 2000))), "ok");
    });

    // The message names the stack that tripped first: the host's in process, the runner's own on the pool.
    it("an over-nested source is memory-limit from invoke", async () => {
      const src = `function invoke(i) { return ${"(".repeat(100_000)}1${")".repeat(100_000)}; }`;
      const e = fail(await go(plain, src, 2000));
      assert.deepEqual([e.code, e.minted], ["memory-limit", true], e.message);
      assert.equal(
        e.message,
        name === "pool" ? "script stack limit exceeded" : "call stack exhausted",
      );
      await serves(plain);
    });
  });
}
