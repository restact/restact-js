// The same calls through a thread and a real child. Only the child's startup proof is canned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPool } from "../src/node/pool.ts";
import { compileJob, invokeJob, validateJob, wasmInvokeJob } from "../src/poolCalls.ts";
import { bytes, fail, ok, verb } from "./invoke-helpers.ts";
import { cannedDeps, NONE, newRec, startWith } from "./process-contract-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const tree = { token: "parent", tenant: "anon", nested: true };
const common = { correlationId: "req-1048", tree, signal: new AbortController().signal };
const wasm = { expectedSha256: "a".repeat(64), fuel: 100_000_000, memoryBytes: 32 * 1024 * 1024 };

test("all four jobs preserve the call context and use the right deadline and run limit", () => {
  const run = { ...common, ms: 1234, imports: {}, onLog: () => {}, http: true };
  const jobs = [
    validateJob("script", common),
    invokeJob("script", { ...run, heapBytes: 123456 }),
    compileJob({ ...common, recompile: true }, 999, 321),
    wasmInvokeJob({ ...run, ...wasm }, 999),
  ];
  for (const job of jobs) {
    assert.equal(job.signal, common.signal);
    assert.equal(job.tree, tree);
    assert.equal(job.correlationId, common.correlationId);
    if (job.kind === "run") {
      assert.equal(job.imports, run.imports);
      assert.equal(job.onLog, run.onLog);
      assert.equal(job.http, true);
    }
  }
  assert.deepEqual(
    jobs.map((j) => [j.kind, j.source, j.deadlineMs, j.runMs]),
    [
      ["validate", "script", 45000, 10000],
      ["run", "script", 1234, undefined],
      ["validate", "", 45000, 321],
      ["run", "", 1234, undefined],
    ],
  );
  assert.equal(jobs[1]?.heapBytes, 123456);
  assert.deepEqual(jobs[2]?.wasm, { op: "compile", cap: 999, recompile: true });
  assert.deepEqual(jobs[3]?.wasm, { op: "run", cap: 999, call: wasm });
});

for (const mode of ["thread", "process"]) {
  test(`${mode} pool preserves call options, copies views and keeps refusal order`, {
    skip: mode === "process" && process.platform !== "linux",
    timeout: 60_000,
  }, async () => {
    const rec = newRec();
    const pool =
      mode === "thread"
        ? createPool({ size: 1 })
        : await startWith({ ...NONE, size: 1, maxProcesses: 1 }, cannedDeps(rec));
    const v = pool.wasmVerbs;
    const opts = { ...common, deadlineMs: 20000 };
    const src = verb("return compose('child', input)");
    const input = bytes("payload");
    try {
      ok(await pool.validate(src, common));
      const imports = { compose: { invoke: async (_name: string, arg: Uint8Array) => arg } };
      const pending = pool.invoke(src, input, { ...opts, imports });
      input.fill(0);
      assert.deepEqual(ok(await pending), bytes("payload"));

      const component = fixture("probe").slice();
      const compiling = v.compile(component, { ...common, recompile: false });
      component.fill(0);
      const { artifact, artifactSha256 } = ok(await compiling);
      const call = { ...opts, ...wasm, expectedSha256: artifactSha256, imports };
      const invoking = v.invoke(artifact, bytes("\x05\x05childabc"), call);
      artifact.fill(0);
      assert.deepEqual(ok(await invoking), bytes("abc"));

      const cancelled = { ...opts, signal: AbortSignal.abort() };
      assert.equal(fail(await pool.invoke(src, input, cancelled)).code, "timeout");
      assert.equal(fail(await pool.validate(src, cancelled)).code, "timeout");
      assert.equal(
        fail(await v.compile(component, { ...cancelled, recompile: false })).code,
        "timeout",
      );
      assert.equal(
        fail(await v.invoke(artifact, input, { ...call, ...cancelled })).code,
        "timeout",
      );

      const detached = new Uint8Array(1);
      structuredClone(detached, { transfer: [detached.buffer] });
      assert.equal(fail(await pool.invoke(src, detached, opts)).code, "host-error");
      assert.equal(fail(await v.compile(detached, { recompile: false })).code, "host-error");
      assert.equal(fail(await v.invoke(detached, input, call)).code, "host-error");
      assert.equal(fail(await pool.invoke(src, input, { deadlineMs: 0 })).code, "timeout");
      assert.equal(fail(await pool.invoke(src, input, { deadlineMs: -1 })).code, "host-error");
    } finally {
      await pool.close();
      await reapAll(rec.spawned);
    }
    const bad = { ...opts, correlationId: "bad id" };
    assert.equal(fail(await pool.validate(src, bad)).code, "host-error");
    assert.equal(fail(await pool.invoke(src, input, bad)).code, "host-error");
    assert.equal(fail(await pool.invoke(src, input, opts)).code, "unavailable");
    assert.equal(fail(await v.compile(input, { ...bad, recompile: false })).code, "unavailable");
    assert.equal(fail(await v.invoke(input, input, { ...bad, ...wasm })).code, "unavailable");
  });
}
