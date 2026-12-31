// The same calls through a thread and a real child. Only the child's startup proof is canned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPool, createPoolWith } from "../src/node/pool.ts";
import { createScheduler, type SchedulerJob } from "../src/scheduler.ts";
import { bytes, fail, ok, verb } from "./invoke-helpers.ts";
import { cannedDeps, cannedProof, NONE, newRec, startWith } from "./process-contract-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const tree = { token: "parent", tenant: "anon", nested: true };
const common = { correlationId: "req-1048", tree, signal: new AbortController().signal };
const wasm = { expectedSha256: "a".repeat(64), fuel: 100_000_000, memoryBytes: 32 * 1024 * 1024 };

for (const mode of ["thread", "process"]) {
  const skip = mode === "process" && process.platform !== "linux";
  test(`${mode} pool submits all four jobs with their call context and limits`, {
    skip,
  }, async () => {
    const jobs: SchedulerJob[] = [];
    // Keep real reservations but stop at submit, before any executor starts.
    const record: typeof createScheduler = (options) => ({
      ...createScheduler(options),
      warm() {},
      async submit(job) {
        jobs.push(job);
        job.reservation?.release();
        return { ok: true, value: new Uint8Array() };
      },
    });
    const pool =
      mode === "thread"
        ? createPoolWith({ size: 1 }, record)
        : await startWith(
            { ...NONE, size: 1, maxProcesses: 1 },
            {
              prove: async () => cannedProof(),
              createScheduler: record,
            },
          );
    const run = { ...common, deadlineMs: 20000, imports: {}, onLog: () => {}, http: true };
    const v = pool.wasmVerbs;
    try {
      await pool.validate("script", common);
      await pool.invoke("script", bytes("input"), { ...run, heapBytes: 1048576 });
      await v.compile(bytes("component"), { ...common, recompile: true });
      await v.invoke(bytes("artifact"), bytes("input"), { ...run, ...wasm });
      assert.deepEqual(
        jobs.map((j) => [j.kind, j.source, j.runMs]),
        [
          ["validate", "script", 10000],
          ["run", "script", undefined],
          ["validate", "", 10000],
          ["run", "", undefined],
        ],
      );
      for (const job of jobs) {
        assert.equal(job.signal, common.signal);
        assert.deepEqual({ ...job.tree }, tree);
        assert.equal(job.correlationId, common.correlationId);
        const limit = job.kind === "run" ? run.deadlineMs : 45000;
        if (mode === "process") assert.equal(job.deadlineMs, limit);
        else assert.ok(job.deadlineMs > 0 && job.deadlineMs <= limit);
        if (job.kind === "run") {
          assert.equal(job.imports, run.imports);
          assert.equal(job.onLog, run.onLog);
          assert.equal(job.http, true);
          assert.deepEqual(job.input, bytes("input"));
        }
      }
      assert.equal(jobs[1]?.heapBytes, 1048576);
      const compile = jobs[2]?.wasm;
      assert.equal(compile?.op, "compile");
      assert.equal(compile?.cap, v.maxComponentBytes);
      assert.equal(compile?.recompile, true);
      assert.deepEqual(compile?.bytes, bytes("component"));
      const invoke = jobs[3]?.wasm;
      assert.equal(invoke?.op, "run");
      assert.equal(invoke?.cap, v.maxComponentBytes);
      assert.deepEqual(invoke?.call, wasm);
      assert.deepEqual(invoke?.bytes, bytes("artifact"));
    } finally {
      await pool.close();
    }
  });

  test(`${mode} pool preserves call options, copies views and keeps refusal order`, {
    skip,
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

      // Untyped callers can pass falsy values. These must still reach the Wasm compiler.
      for (const value of ["", 0, false, new Uint8Array()]) {
        const result = await v.compile(value as Uint8Array, { recompile: false });
        assert.equal(fail(result).code, "invalid-component");
      }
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
