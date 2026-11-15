// ADR 0011 section 1: frame mode 0x03 (restactd T12, examples/js-runner/src/lib.rs FRAME_HTTP). The namespace import
// keeps a missing export a failing assertion here instead of a load error for the file.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as frame from "../src/frame.ts";
import { enc } from "./helpers.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("FRAME_HTTP is 0x03", () => {
  assert.equal((frame as Record<string, unknown>).FRAME_HTTP, 0x03);
});

test("encodeFrame frames mode 0x03 like the other modes", () => {
  assert.equal(hex(frame.encodeFrame(0x03, enc("code"), enc("in"))), "52410304000000636f6465696e");
});

test("a mode beyond 0x03 still throws", () => {
  assert.throws(() => frame.encodeFrame(0x04, enc("code")), TypeError);
});
