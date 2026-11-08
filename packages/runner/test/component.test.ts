// The component instantiates in process with OUR wasi stubs (not preview2-shim), `validate` works,
// and the 24 MiB QuickJS heap cap holds. Drives the raw jco export with frames; the public invoke is T2b.
// Script convention (restactd examples/js-runner/src/lib.rs): a global `function invoke(input)`; a
// returned string is the raw output bytes. ASSUMPTION to verify: run input is passed as a string.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { encodeFrame, FRAME_RUN, FRAME_VALIDATE } from "../src/frame.ts";
import { loadRunner } from "../src/load.ts";
import { codeOf, enc, ensureGen } from "./helpers.ts";

async function instance() {
  const gen = ensureGen();
  const runner = await loadRunner({
    bytes: async (name) => new Uint8Array(readFileSync(join(gen, name))),
  });
  return runner.instantiate();
}

test("run frame round-trips through the instantiated component", async () => {
  const inst = await instance();
  const out = inst.invoke(
    encodeFrame(FRAME_RUN, enc("function invoke(i){return i+'!'}"), enc("hi")),
  );
  assert.equal(new TextDecoder().decode(out), "hi!");
});

test("validate: a valid source gives ok (empty payload)", async () => {
  const inst = await instance();
  const out = inst.invoke(encodeFrame(FRAME_VALIDATE, enc("function invoke(i){return i}")));
  assert.equal(out.length, 0);
});

test("validate: a syntax error gives syntax-error with line and column in the message", async () => {
  const inst = await instance();
  let caught: unknown;
  try {
    inst.invoke(encodeFrame(FRAME_VALIDATE, enc("function invoke(i){\n  return +;\n}")));
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, "validate must reject a syntax error");
  const { code, message } = codeOf(caught);
  assert.equal(code, "syntax-error");
  // The line is 2; the exact message shape is unmeasured, so accept "2:N" or "line 2".
  assert.match(message, /\b2:\d+|line 2\b/i);
});

// Regression test for the 24 MiB heap cap (plan, T2a "Heap guard"). Measured: the throw comes at
// 23 MiB (restact-js#2). The cap counts every QuickJS allocation, typed arrays included, so the band
// is 20..24. Below 20 means something other than the cap stopped the bomb: investigate. PAST 24 MIB IS
// A STOP TO REPORT TO CHRIS, NOT A TEST TO RELAX: restact-js has no clean mitigation of its own
// (worker resourceLimits cap V8, not wasm memory; rewriting the memory max breaks the provenance pin).
// The bomb stops at 64 MiB, so a missing cap costs this test 64 MiB, not the CI host.
test("heap guard: retained 1 MiB Uint8Arrays throw out of memory between 20 and 24 MiB", async () => {
  const inst = await instance();
  const bomb = `function invoke(){
    var keep = [], n = 0;
    try { for (; n < 64; n++) keep.push(new Uint8Array(1 << 20)); } catch (e) {}
    return String(n);
  }`;
  const n = Number(new TextDecoder().decode(inst.invoke(encodeFrame(FRAME_RUN, enc(bomb)))));
  assert.ok(
    n >= 20 && n <= 24,
    `heap cap tripped after ${n} MiB retained; expected 20..24 (measured 23)`,
  );
});
