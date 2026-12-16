import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Imports, LogEntry, Outcome, Runner } from "./contract.ts";
import { bytes, fail, makeRunner, ok, text } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

// The runner runs promise jobs inside the call: an async entry point answers its resolved value, a rejection fails
// the call as script-error, and continuations (after an await, .then, queueMicrotask) run before the answer is read.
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

    T(
      "an entry promise that never settles is script-error, well before the deadline",
      async (call) => {
        const t0 = performance.now();
        const r = await call("function invoke(input) { return new Promise(() => {}); }", {
          deadlineMs: 2000,
        });
        scriptError(r, /never settled/);
        assert.ok(performance.now() - t0 < 1500, "answered before the deadline");
      },
    );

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
