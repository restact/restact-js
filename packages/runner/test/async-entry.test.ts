import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Imports, LogEntry, Outcome, Runner } from "./contract.ts";
import { bytes, makeRunner, ok, text } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

// Pins the vendored runner (restactd c2bf9b50): it does not run promise jobs, so an async entry point answers
// `{}` and no continuation after an await, in .then or in queueMicrotask ever runs. A re-pin that carries
// restactd#2136 changes these answers; update this file and docs/authoring-verbs.md in that PR (#677).
const D = 30_000;
type Call = (
  src: string,
  o?: { http?: boolean; imports?: Imports },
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

    T("a synchronous invoke answers its value (control)", async (call) => {
      assert.equal(body(await call("function invoke(input) { return { a: 1 }; }")), '{"a":1}');
    });

    T("an async invoke answers {} instead of its resolved value", async (call) => {
      assert.equal(body(await call("async function invoke(input) { return { a: 1 }; }")), "{}");
    });

    T("a returned Promise.resolve answers {}", async (call) => {
      assert.equal(
        body(await call("function invoke(input) { return Promise.resolve({ a: 1 }); }")),
        "{}",
      );
    });

    T("code before the first await runs; every continuation is dropped", async (call) => {
      const r = await call(
        "async function invoke(input) { log('before'); await null; log('after-await');" +
          " Promise.resolve().then(() => log('then')); queueMicrotask(() => log('microtask')); return 1; }",
      );
      assert.equal(body(r), "{}");
      assert.deepEqual(r.logs, ["before"]);
    });

    T("a then and a queueMicrotask scheduled in a sync invoke never run", async (call) => {
      const r = await call(
        "function invoke(input) { Promise.resolve().then(() => log('then')); queueMicrotask(() => log('microtask')); log('sync'); return 'x'; }",
      );
      assert.equal(body(r), "x");
      assert.deepEqual(r.logs, ["sync"]);
    });

    T("an async invoke that throws answers {} too; the rejection is lost", async (call) => {
      const r = await call("async function invoke(input) { throw new Error('boom'); }");
      assert.equal(body(r), "{}");
    });

    T("a returned rejected promise answers {} too", async (call) => {
      const r = await call("function invoke(input) { return Promise.reject(new Error('boom')); }");
      assert.equal(body(r), "{}");
    });

    const imports = (seen: unknown[][]) => ({
      response: {
        setStatus: (s: number) => void seen.push(["status", s]),
        setHeader: (n: string, v: string) => void seen.push(["header", n, v]),
      },
    });
    const H = "{ status: 201, headers: { 'x-a': '1' }, body: 'ok' }";

    T(
      "an async handle in http mode answers an empty body and applies no status or header",
      async (call) => {
        const seen: unknown[][] = [];
        const r = await call(`async function handle(i) { return ${H}; }`, {
          http: true,
          imports: imports(seen),
        });
        assert.equal(body(r), "");
        assert.deepEqual(seen, []);
      },
    );

    T("a sync handle in http mode applies its status and header (control)", async (call) => {
      const seen: unknown[][] = [];
      const r = await call(`function handle(i) { return ${H}; }`, {
        http: true,
        imports: imports(seen),
      });
      assert.equal(body(r), "ok");
      assert.deepEqual(seen, [
        ["status", 201],
        ["header", "x-a", "1"],
      ]);
    });
  });
}
