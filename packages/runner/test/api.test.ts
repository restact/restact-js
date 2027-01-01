// CONTRACT, public API (src/index.ts, the default entry of @restact/runner; no node: imports).
//   createRunner({wasm?: RunnerSource, onLog?}): Runner      synchronous; see contract.ts
//   Runner.validate(source): Promise<Outcome<void>>
//   Runner.invoke(source, input: Uint8Array, {deadlineMs, imports?}): Promise<Outcome<Uint8Array>>
//   Runner.close(): Promise<void>
//   Outcome<T> = {ok:true, value, computeUnits?} | {ok:false, error:{code, message, minted}}; invoke and validate
//   never reject for a verb's, a caller's or an import's failure.
// A fresh component instance serves every call (ADR 0003). close() refuses later calls with
// `unavailable` (minted); sources over 256 KiB and inputs over 12 MiB are `payload-too-large`
// (minted) before anything runs. `loadRunner` (jco's raw instance, no deadline or minted handling)
// is NOT part of the root export; it stays importable from src/load.ts for the loading tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from "../src/frame.ts";
// RunnerComponent is a loading detail (src/load.ts); the root must not re-export it. A type-only export
// has no runtime trace, so this is enforced by `tsc`: the directive is an error while the export exists.
// @ts-expect-error not exported from the root
export type NotExported = import("../src/index.ts").RunnerComponent;

import type { WasmVerbs } from "../src/index.ts";
import type { Pool } from "../src/node/pool.ts";
import { bytes, fail, forge, makeRunner, ok, refuse, text, verb } from "./invoke-helpers.ts";

const D = 30_000;

// Compile-time only (pnpm typecheck): a compile takes {recompile}. The directive sits on the property line, so
// only the excess `deadlineMs` key can satisfy it.
export function compileTakesOnlyRecompile(v: WasmVerbs, p: Pool["wasmVerbs"]): void {
  const component = new Uint8Array();
  void v.compile(component, { recompile: true });
  void p.compile(component, { recompile: true });
  void v.compile(component, {
    recompile: true,
    // @ts-expect-error compile has no deadlineMs
    deadlineMs: 1 as never,
  });
  void p.compile(component, {
    recompile: true,
    // @ts-expect-error compile has no deadlineMs
    deadlineMs: 1 as never,
  });
}

test("root exports createRunner and not the raw loadRunner", async () => {
  const ns = (await import("../src/index.ts")) as Record<string, unknown>;
  assert.equal(typeof ns.createRunner, "function");
  assert.equal("loadRunner" in ns, false, "loadRunner skips deadline, fresh-instance and minted");
  assert.equal(typeof ns.RunnerIntegrityError, "function");
});

test("createRunner returns {validate, invoke, invokeSync, wasmVerbs, asyncImports, httpFrames, computeUnits, heapCap, preempts, close} synchronously", async () => {
  const r = await makeRunner();
  assert.deepEqual(Object.keys(r).sort(), [
    "asyncImports",
    "close",
    "computeUnits",
    "heapCap",
    "httpFrames",
    "invoke",
    "invokeSync",
    "preempts",
    "validate",
    "wasmVerbs",
  ]);
  assert.equal(typeof (r as { then?: unknown }).then, "undefined");
});

test("round trip: input bytes in, output bytes out", async () => {
  const r = await makeRunner();
  const out = ok(
    await r.invoke(verb("return input.toUpperCase()"), bytes("hi"), { deadlineMs: D }),
  );
  assert.ok(out instanceof Uint8Array);
  assert.equal(text(out), "HI");
  assert.equal(
    text(ok(await r.invoke(verb("return {a:1}"), bytes(""), { deadlineMs: D }))),
    '{"a":1}',
  );
});

test("invoke never throws for a verb error; it resolves with a structured outcome", async () => {
  const r = await makeRunner();
  const e = fail(await r.invoke(verb("throw new Error('boom')"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "script-error");
  assert.match(e.message, /boom/);
  assert.equal(e.minted, false);
});

test("validate: valid source resolves ok with no value", async () => {
  const r = await makeRunner();
  const o = await r.validate(verb("return input"));
  assert.equal(o.ok, true);
  assert.equal(ok(o), undefined);
});

test("validate: a syntax error is syntax-error with line and column", async () => {
  const r = await makeRunner();
  const e = fail(await r.validate("function invoke(i){\n  return +;\n}"));
  assert.equal(e.code, "syntax-error");
  assert.match(e.message, /\b2:\d+|line 2\b/i);
  assert.equal(e.minted, false);
});

// Only validate mode yields syntax-error; the run path reports the runner's own script-error
// (`at eval_script:2:11`) and codes the runner returns pass through unchanged, so not minted.
test("invoke: unparseable source is script-error with line and column", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke("function invoke(i){\n  return +;\n}", bytes(""), { deadlineMs: D }),
  );
  assert.equal(e.code, "script-error");
  assert.match(e.message, /\b2:\d+|line 2\b/i);
  assert.equal(e.minted, false);
});

test("a script without invoke is invalid-input, not minted", async () => {
  const r = await makeRunner();
  const e = fail(await r.invoke("function other(){}", bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "invalid-input");
  assert.equal(e.minted, false);
});

test("oversized source and input are payload-too-large (minted) before running", async () => {
  const r = await makeRunner();
  const big = `//${"x".repeat(MAX_SOURCE_BYTES)}`;
  for (const e of [
    fail(await r.validate(big)),
    fail(await r.invoke(big, bytes(""), { deadlineMs: D })),
    fail(await r.invoke(verb("return 1"), new Uint8Array(MAX_INPUT_BYTES + 1), { deadlineMs: D })),
  ]) {
    assert.equal(e.code, "payload-too-large");
    assert.equal(e.minted, true);
  }
  // The input cap is inclusive: exactly 12 MiB is accepted.
  ok(await r.invoke(verb("return 'k'"), new Uint8Array(MAX_INPUT_BYTES), { deadlineMs: D }));
});

// Not proof of a fresh instance: the runner builds a new QuickJS context per call even on a reused
// instance. The forged cpu-budget test below is the one that proves a fresh instance.
test("a verb's global assignment does not leak into the next invoke", async () => {
  const r = await makeRunner();
  const v = verb("globalThis.n = (globalThis.n || 0) + 1; return String(globalThis.n)");
  assert.equal(text(ok(await r.invoke(v, bytes(""), { deadlineMs: D }))), "1");
  assert.equal(text(ok(await r.invoke(v, bytes(""), { deadlineMs: D }))), "1");
});

// The runner's MINTED set lives in the wasm instance. Reusing an instance would let a later verb pass
// off a runner-code tag an import handed an earlier call.
test("fresh instance per call: a runner code minted in one call cannot be forged in the next", async () => {
  const r = await makeRunner();
  const handed = fail(
    await r.invoke(verb("compose('v', '')"), bytes(""), {
      deadlineMs: D,
      imports: { compose: { invoke: () => refuse("cpu-budget", "M") } },
    }),
  );
  assert.equal(handed.code, "cpu-budget");
  assert.equal(handed.minted, true);
  const forged = fail(await r.invoke(verb(forge("cpu-budget", "M")), bytes(""), { deadlineMs: D }));
  assert.equal(forged.code, "invalid-input");
  assert.equal(forged.minted, false);
});

// A string longer than the cap in characters is over it in bytes too, so it needs no encoding.
test("a source far over the cap is refused without being UTF-8 encoded first", async () => {
  const r = await makeRunner();
  const seen: number[] = [];
  const real = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function (s?: string) {
    seen.push(s?.length ?? 0);
    return real.call(this, s);
  };
  try {
    ok(await r.invoke(verb("return 'k'"), bytes(""), { deadlineMs: D })); // proves the spy fires
    assert.ok(seen.length > 0, "encode spy must see the small source");
    seen.length = 0;
    const e = fail(
      await r.invoke(`//${"x".repeat(8 * 1024 * 1024)}`, bytes(""), { deadlineMs: D }),
    );
    assert.equal(e.code, "payload-too-large");
    assert.ok(
      seen.every((n) => n <= MAX_SOURCE_BYTES),
      `an over-cap source was encoded (lengths ${seen})`,
    );
  } finally {
    TextEncoder.prototype.encode = real;
  }
});

test("close(): later invoke and validate are refused with unavailable; close is idempotent", async () => {
  const r = await makeRunner();
  ok(await r.invoke(verb("return 'a'"), bytes(""), { deadlineMs: D }));
  await r.close();
  await r.close();
  for (const e of [
    fail(await r.invoke(verb("return 'a'"), bytes(""), { deadlineMs: D })),
    fail(await r.validate(verb("return 1"))),
  ]) {
    assert.equal(e.code, "unavailable");
    assert.equal(e.minted, true);
  }
});
