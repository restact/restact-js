// The component instantiates in process with our own WASI stubs, `validate` works, and the QuickJS heap
// cap holds. Drives the raw jco export with frames. A script defines a global `function invoke(input)`;
// a returned string is the output bytes.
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

// The cap counts every QuickJS allocation, typed arrays included; measured: the refusal comes at 23 MiB. A refused
// allocation is not a catchable exception: the call ends memory-limit, so the band is probed with two fixed loops.
// Below 20 means something other than the cap stopped the bomb. Past 24 MiB the cap no longer bounds
// memory under jco, so report it rather than widen the band.
const retain = (mib: number) => `function invoke(){
    var keep = [];
    try { for (var n = 0; n < ${mib}; n++) keep.push(new Uint8Array(1 << 20)); } catch (e) { return "caught:" + n; }
    return "held:" + n;
  }`;

test("heap guard: 20 MiB of retained Uint8Arrays fit under the cap", async () => {
  const inst = await instance();
  const out = new TextDecoder().decode(inst.invoke(encodeFrame(FRAME_RUN, enc(retain(20)))));
  assert.equal(out, "held:20");
});

test("heap guard: 25 MiB of retained Uint8Arrays end memory-limit, and a guest try/catch never sees it", async () => {
  const inst = await instance();
  let caught: unknown;
  let out = "";
  try {
    out = new TextDecoder().decode(inst.invoke(encodeFrame(FRAME_RUN, enc(retain(25)))));
  } catch (e) {
    caught = e;
  }
  assert.equal(out, "", `the guest's catch handled the refusal: ${out}`);
  assert.ok(caught, "the call must end in an error");
  const { code, message } = codeOf(caught);
  assert.equal(code, "memory-limit");
  assert.match(message, /heap limit/i);
});

// restactd#1812: a stack overflow is not catchable either; the guest cannot swallow it and keep running.
test("stack guard: runaway recursion ends memory-limit, and a guest try/catch never sees it", async () => {
  const inst = await instance();
  const src = `function invoke(){ function f(n){ return f(n + 1) + 1 } try { return String(f(0)) } catch (e) { return "caught" } }`;
  let caught: unknown;
  let out = "";
  try {
    out = new TextDecoder().decode(inst.invoke(encodeFrame(FRAME_RUN, enc(src))));
  } catch (e) {
    caught = e;
  }
  assert.equal(out, "", `the guest's catch handled the overflow: ${out}`);
  assert.ok(caught, "the call must end in an error");
  const { code, message } = codeOf(caught);
  assert.equal(code, "memory-limit");
  assert.equal(message, "script stack limit exceeded");
});
