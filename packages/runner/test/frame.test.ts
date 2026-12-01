// Frame encoder (`src/frame.ts`): `encodeFrame(mode, script, input?)` builds `RA`, mode, u32le script
// length, script, input; FRAME_RUN 0x01, FRAME_VALIDATE 0x02; a source over MAX_SOURCE_BYTES (256 KiB)
// or an input over MAX_INPUT_BYTES (12 MiB) throws an error with `.code === "payload-too-large"`.
//
// Golden vectors are copied from stackumi/restactd at 58c2d805bbeb16e470cacda174ca5a66a8857b4b:
//   host/src/wasm_exec/frame.rs, test `frame_pins_wire_format_and_roundtrips`
//   examples/js-runner/src/lib.rs, tests `parse_frame_roundtrips_run_and_validate`
//   and `parse_frame_fails_closed_on_bad_input` (the 7-byte header floor).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeFrame,
  FRAME_HTTP,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  MAX_SOURCE_BYTES,
} from "../src/frame.ts";
import * as root from "../src/index.ts";
import { enc } from "./helpers.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("mode bytes and caps are the pinned numbers", () => {
  assert.equal(FRAME_RUN, 0x01);
  assert.equal(FRAME_VALIDATE, 0x02);
  assert.equal(MAX_SOURCE_BYTES, 262_144);
  assert.equal(MAX_INPUT_BYTES, 12 * 1024 * 1024);
});

test("run frame matches restactd's bytes (frame_pins_wire_format_and_roundtrips)", () => {
  const script = enc("export function invoke(i){return i}"); // 35 bytes = 0x23
  const f = encodeFrame(FRAME_RUN, script, enc("hello"));
  assert.equal(
    hex(f),
    // "RA", mode 01, u32le 0x23, script, input
    `52410123000000${hex(script)}${hex(enc("hello"))}`,
  );
});

test("validate frame carries no input and mode 0x02", () => {
  const script = enc("export function invoke(i){return i}");
  const v = encodeFrame(FRAME_VALIDATE, script);
  assert.equal(v[2], 0x02);
  assert.equal(hex(v), `52410223000000${hex(script)}`);
  assert.equal(hex(encodeFrame(FRAME_VALIDATE, script, new Uint8Array())), hex(v));
});

test("lib.rs vectors: code/in, empty script and input", () => {
  assert.equal(hex(encodeFrame(FRAME_RUN, enc("code"), enc("in"))), "52410104000000636f6465696e");
  assert.equal(
    hex(encodeFrame(FRAME_VALIDATE, enc("code"), new Uint8Array())),
    "52410204000000636f6465",
  );
  assert.equal(hex(encodeFrame(FRAME_RUN, new Uint8Array(), new Uint8Array())), "52410100000000");
});

test("script length is u32 little-endian, not a single byte", () => {
  const f = encodeFrame(FRAME_RUN, new Uint8Array(0x0102), new Uint8Array());
  assert.deepEqual([...f.subarray(3, 7)], [0x02, 0x01, 0x00, 0x00]);
  assert.equal(f.length, 7 + 0x0102);
});

test("source over 256 KiB is refused with payload-too-large; exactly 256 KiB is framed", () => {
  assert.throws(
    () => encodeFrame(FRAME_RUN, new Uint8Array(MAX_SOURCE_BYTES + 1), new Uint8Array()),
    (e: { code?: string }) => e.code === "payload-too-large",
  );
  assert.equal(
    encodeFrame(FRAME_RUN, new Uint8Array(MAX_SOURCE_BYTES), new Uint8Array()).length,
    7 + MAX_SOURCE_BYTES,
  );
});

test("input over 12 MiB is refused with payload-too-large; exactly 12 MiB is framed", () => {
  assert.throws(
    () => encodeFrame(FRAME_RUN, enc("x"), new Uint8Array(MAX_INPUT_BYTES + 1)),
    (e: { code?: string }) => e.code === "payload-too-large",
  );
  assert.equal(
    encodeFrame(FRAME_RUN, enc("x"), new Uint8Array(MAX_INPUT_BYTES)).length,
    8 + MAX_INPUT_BYTES,
  );
});

test("PayloadTooLargeError is exported from the package root and the oversize error is one", () => {
  const Err = (root as unknown as { PayloadTooLargeError?: new (m: string) => Error })
    .PayloadTooLargeError;
  assert.equal(typeof Err, "function");
  assert.equal(new (Err as new (m: string) => Error)("x").name, "PayloadTooLargeError");
  for (const call of [
    () => encodeFrame(FRAME_RUN, new Uint8Array(MAX_SOURCE_BYTES + 1)),
    () => encodeFrame(FRAME_RUN, enc("x"), new Uint8Array(MAX_INPUT_BYTES + 1)),
  ]) {
    assert.throws(
      call,
      (e) => e instanceof (Err as never) && (e as Error).name === "PayloadTooLargeError",
    );
  }
});

test("a mode other than FRAME_RUN, FRAME_VALIDATE or FRAME_HTTP is a TypeError", () => {
  // 0x101 would silently wrap to FRAME_RUN in the byte array.
  for (const mode of [0, 4, 0xff, 0x101, -1, 1.5, Number.NaN]) {
    assert.throws(() => encodeFrame(mode, enc("x")), TypeError, String(mode));
  }
});

// ADR-0171: bit 0x80 of the mode byte, then a u32le heap cap, then the usual length. Vectors follow the runner's
// own `capped` test helper (examples/js-runner/src/lib.rs at c2bf9b5).
const MiB = 1024 * 1024;
test("a flagged run frame carries the cap before the script length", () => {
  const f = encodeFrame(FRAME_RUN, enc("code"), enc("in"), 4 * MiB);
  assert.equal(hex(f), "524181" + "00004000" + "04000000" + "636f6465" + "696e");
});

test("a flagged HTTP frame is 0x83", () => {
  const f = encodeFrame(FRAME_HTTP, enc("code"), enc("in"), 2 * MiB);
  assert.equal(hex(f), "524183" + "00002000" + "04000000" + "636f6465" + "696e");
});

test("the floor is accepted, the cap is little-endian", () => {
  const f = encodeFrame(FRAME_RUN, enc("c"), new Uint8Array(), MiB);
  assert.deepEqual([...f.subarray(2, 11)], [0x81, 0x00, 0x00, 0x10, 0x00, 0x01, 0x00, 0x00, 0x00]);
});

test("a validate frame is never flagged", () => {
  const v = encodeFrame(FRAME_VALIDATE, enc("code"), new Uint8Array(), 4 * MiB);
  assert.equal(hex(v), hex(encodeFrame(FRAME_VALIDATE, enc("code"))));
});

test("omitted, at or above the built-in 24 MiB heap: no flag, the unflagged bytes", () => {
  const plain = hex(encodeFrame(FRAME_RUN, enc("code"), enc("in")));
  for (const cap of [undefined, 24 * MiB, 24 * MiB + 1, 64 * MiB, 2 ** 40])
    assert.equal(hex(encodeFrame(FRAME_RUN, enc("code"), enc("in"), cap)), plain, String(cap));
});

test("a cap under 1 MiB or not an integer is a RangeError before anything is allocated", () => {
  for (const cap of [
    0,
    -1,
    MiB - 1,
    1.5,
    4 * MiB + 0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "4194304",
    null,
  ]) {
    for (const mode of [FRAME_RUN, FRAME_HTTP, FRAME_VALIDATE])
      assert.throws(
        () => encodeFrame(mode, enc("code"), new Uint8Array(), cap as never),
        RangeError,
        `${String(cap)} mode ${mode}`,
      );
  }
});
