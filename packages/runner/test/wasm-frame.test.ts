// Wasm-runner frames (`src/wasmFrame.ts`): `encodeValidate`, `encodeRun`, `decodeEnvelope` and the constants.
// Layouts come from restactd docs/reference/wasm-runner.md ("The frame", VALIDATE, RUN); vectors are written
// out by hand here, never produced by the code under test. Constants are checked against the vendored manifest.
//
// Errors expected: encoders throw RangeError (bad hash/fuel/memory) or PayloadTooLargeError
// (`.code === "payload-too-large"`, from ../src/frame.ts); decodeEnvelope throws WasmFrameError.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FRAME_RUN, FRAME_VALIDATE, MAX_INPUT_BYTES, PayloadTooLargeError } from "../src/frame.ts";
import {
  decodeEnvelope,
  ENVELOPE_VERSION,
  encodeRun,
  encodeValidate,
  HEADER_LEN,
  HEADER_VERSION,
  MAX_COMPONENT_BYTES,
  MAX_FUEL,
  MAX_MEMORY,
  MIN_FUEL,
  MIN_MEMORY,
  VALIDATE_TRAP,
  WasmFrameError,
} from "../src/wasmFrame.ts";

const manifest = JSON.parse(
  readFileSync(new URL("../vendor/wasm-runner/wasm-runner.json", import.meta.url), "utf8"),
);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
// Distinct bytes, so a byte-order or position bug in the hex parse or render fails.
const HASH = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");

test("constants equal the vendored manifest", () => {
  assert.equal(FRAME_RUN, manifest.frame.mode_run);
  assert.equal(FRAME_VALIDATE, manifest.frame.mode_validate);
  assert.equal(HEADER_VERSION, 1);
  assert.equal(ENVELOPE_VERSION, 1);
  assert.equal(HEADER_VERSION, manifest.frame.header_version);
  assert.equal(ENVELOPE_VERSION, manifest.frame.envelope_version);
  assert.equal(HEADER_LEN, 52);
  assert.equal(HEADER_LEN, manifest.frame.header_len);
  assert.equal(MIN_FUEL, 1);
  assert.equal(MAX_FUEL, manifest.limits.max_inner_fuel);
  assert.equal(MIN_MEMORY, 65536);
  assert.equal(MIN_MEMORY, manifest.limits.min_inner_memory);
  assert.equal(MAX_MEMORY, 536870912);
  assert.equal(MAX_MEMORY, manifest.limits.max_inner_memory);
  assert.equal(MAX_COMPONENT_BYTES, manifest.limits.max_component_bytes);
  const t = manifest.validate_trap;
  assert.deepEqual(VALIDATE_TRAP.markers, t.markers);
  assert.equal(VALIDATE_TRAP.captureBytes, t.stderr_capture_bytes);
  assert.deepEqual(VALIDATE_TRAP.outOfMemory, t.out_of_memory);
  assert.deepEqual(VALIDATE_TRAP.other, t.other);
  assert.deepEqual(VALIDATE_TRAP.recompile, t.recompile);
});

test("frames start with the manifest magic", () => {
  assert.deepEqual([...encodeValidate(new Uint8Array(), 0).subarray(0, 2)], manifest.frame.magic);
});

test("encodeValidate is RA 02, u32le length, the component, no input", () => {
  const f = encodeValidate(Uint8Array.of(1, 2, 3), MAX_COMPONENT_BYTES);
  assert.equal(hex(f), `524102${"03000000"}${"010203"}`);
});

test("encodeRun lays out the 52-byte header at the documented offsets", () => {
  const artifact = Uint8Array.of(0xaa, 0xbb);
  const input = Uint8Array.of(0x11, 0x22, 0x33);
  const f = encodeRun({ hash: HASH, fuel: 1000, memory: 65536, artifact, input });
  // script = 52-byte header + 2-byte artifact = 54 = 0x36
  const expected = [
    "524101",
    "36000000",
    "01", // header version
    "000000", // reserved
    HASH, // expected sha256
    "e803000000000000", // fuel 1000 u64 LE
    "0000010000000000", // memory 65536 u64 LE
    "aabb",
    "112233",
  ].join("");
  assert.equal(hex(f), expected);
});

test("encodeRun carries fuel and memory at the range ends", () => {
  const f = encodeRun({
    hash: HASH,
    fuel: 100_000_000_000,
    memory: 536_870_912,
    artifact: Uint8Array.of(1),
  });
  const dv = new DataView(f.buffer, f.byteOffset);
  // 7 frame bytes + 4 (version, reserved) + 32 hash = 43
  assert.equal(dv.getBigUint64(43, true), 100_000_000_000n);
  assert.equal(dv.getBigUint64(51, true), 536_870_912n);
  assert.equal(f.length, 7 + 52 + 1);
});

test("encodeRun refuses fuel and memory outside the ranges", () => {
  const ok = { hash: HASH, fuel: 1, memory: 65536, artifact: Uint8Array.of(1) };
  for (const fuel of [0, -1, 100_000_000_001, 1.5, Number.NaN])
    assert.throws(() => encodeRun({ ...ok, fuel }), RangeError, `fuel ${fuel}`);
  for (const memory of [0, 65535, 536_870_913, 1.5, Number.NaN])
    assert.throws(() => encodeRun({ ...ok, memory }), RangeError, `memory ${memory}`);
});

test("encodeRun refuses a hash that is not 64 lowercase hex digits", () => {
  const ok = { fuel: 1, memory: 65536, artifact: Uint8Array.of(1) };
  for (const hash of [
    "",
    "ab".repeat(31),
    "ab".repeat(33),
    "AB".repeat(32),
    "zz".repeat(32),
    `${HASH}\n`,
  ])
    assert.throws(() => encodeRun({ ...ok, hash }), RangeError, JSON.stringify(hash));
});

test("encodeRun refuses an input over 12 MiB with payload-too-large", () => {
  assert.throws(
    () =>
      encodeRun({
        hash: HASH,
        fuel: 1,
        memory: 65536,
        artifact: Uint8Array.of(1),
        input: new Uint8Array(MAX_INPUT_BYTES + 1),
      }),
    PayloadTooLargeError,
  );
});

test("encodeValidate refuses a component over the cap passed in", () => {
  assert.throws(() => encodeValidate(new Uint8Array(11), 10), PayloadTooLargeError);
  assert.doesNotThrow(() => encodeValidate(new Uint8Array(10), 10));
});

// Envelope: 01 | sha256 | u32le import count | per import u16le len + utf8 | artifact (the rest).
const env = (...parts: (number[] | Uint8Array | string)[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === "string" ? [...Buffer.from(p, "hex")] : [...p])),
  );
const u32 = (n: number) => [n & 255, (n >> 8) & 255, 0, 0];
const u16 = (n: number) => [n & 255, n >> 8];
const name = (s: string) => [...u16(Buffer.byteLength(s)), ...Buffer.from(s)];

test("decodeEnvelope reads hash, imports in order (duplicates kept) and artifact", () => {
  const a = "wasi:random/random@0.2.12";
  const b = "rest-act:plugin/host@0.1.0";
  const e = decodeEnvelope(env([1], HASH, u32(3), name(a), name(b), name(a), [9, 8, 7]));
  assert.equal(e.hash, HASH);
  assert.deepEqual(e.imports, [a, b, a]);
  assert.deepEqual([...e.artifact], [9, 8, 7]);
});

test("decodeEnvelope keeps a leading BOM in a name and reads from a subarray view", () => {
  const n = "\ufeffa:b/c@1";
  const e = env([1], HASH, u32(1), name(n), [5]);
  assert.deepEqual(decodeEnvelope(e).imports, [n]);
  const padded = new Uint8Array(e.length + 3);
  padded.set(e, 3);
  const d = decodeEnvelope(padded.subarray(3));
  assert.equal(d.hash, HASH);
  assert.deepEqual(d.imports, [n]);
  assert.deepEqual([...d.artifact], [5]);
});

test("decodeEnvelope reads a zero-import envelope and a multibyte name", () => {
  assert.deepEqual(decodeEnvelope(env([1], HASH, u32(0), [5])).imports, []);
  const n = "wasi:é/x@1";
  assert.deepEqual(decodeEnvelope(env([1], HASH, u32(1), name(n), [5])).imports, [n]);
});

test("decodeEnvelope refuses malformed envelopes with WasmFrameError", () => {
  const good = env([1], HASH, u32(1), name("a:b/c@1"), [5]);
  const bad: [string, Uint8Array][] = [
    ["empty", new Uint8Array()],
    ["short: version + partial hash", env([1], "ab".repeat(10))],
    ["short: no count", env([1], HASH)],
    ["short: half a count", env([1], HASH, [1, 0])],
    ["version 2", env([2], HASH, u32(0), [5])],
    ["version 0", env([0], HASH, u32(0), [5])],
    ["count past the end", env([1], HASH, u32(2), name("a:b/c@1"), [])],
    ["huge count", env([1], HASH, [0xff, 0xff, 0xff, 0xff], [5])],
    ["name length past the end", env([1], HASH, u32(1), u16(50), [0x61, 0x62])],
    ["truncated name length", env([1], HASH, u32(1), [3])],
    ["name not utf-8", env([1], HASH, u32(1), u16(2), [0xc3, 0x28], [5])],
    ["empty artifact", env([1], HASH, u32(1), name("a:b/c@1"))],
    ["empty artifact, no imports", env([1], HASH, u32(0))],
  ];
  assert.doesNotThrow(() => decodeEnvelope(good));
  for (const [why, v] of bad) assert.throws(() => decodeEnvelope(v), WasmFrameError, why);
});
