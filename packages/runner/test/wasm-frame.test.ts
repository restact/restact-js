// Wasm-runner frames (`src/wasmFrame.ts`): `encodeValidate`, `encodeRun`, `decodeEnvelope` and the constants.
// Layouts come from restactd docs/reference/wasm-runner.md ("The frame", VALIDATE, RUN); vectors are written
// out by hand here, never produced by the code under test. Constants are checked against the vendored manifest.
//
// Errors expected: encoders throw RangeError (bad hash/fuel/memory) or PayloadTooLargeError
// (`.code === "payload-too-large"`, from ../src/frame.ts); decodeEnvelope throws WasmFrameError.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  FRAME_HTTP,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  PayloadTooLargeError,
} from "../src/frame.ts";
import {
  decodeEnvelope,
  ENVELOPE_VERSION,
  encodeRun,
  encodeValidate,
  FUEL_IMPORT,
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
  assert.equal(FRAME_HTTP, manifest.frame.mode_http);
  assert.equal(HEADER_VERSION, 1);
  assert.equal(ENVELOPE_VERSION, 2);
  assert.equal(HEADER_VERSION, manifest.frame.header_version);
  assert.equal(ENVELOPE_VERSION, manifest.frame.envelope_version);
  assert.equal(manifest.runner_wit_package, "restactd:wasm-runner@0.1.0");
  assert.equal(FUEL_IMPORT, "restactd:wasm-runner/fuel");
  assert.equal(FUEL_IMPORT, `${manifest.runner_wit_package.split("@")[0]}/fuel`);
  assert.equal(manifest.worlds.runner, "restactd:wasm-runner/runner");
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

// H17: mode 0x03 is the only difference from a plain RUN.
test("encodeRun frames mode 0x03 for http: true and is otherwise byte-identical to mode 0x01", () => {
  const base = {
    hash: HASH,
    fuel: 1000,
    memory: 65536,
    artifact: Uint8Array.of(0xaa, 0xbb),
    input: Uint8Array.of(0x11, 0x22, 0x33),
  };
  const withHttp = { ...base, http: true };
  const plain = encodeRun(base);
  const http = encodeRun(withHttp);
  assert.equal(plain[2], 0x01);
  assert.equal(http[2], 0x03);
  assert.equal(hex(http.subarray(3)), hex(plain.subarray(3)));
  assert.equal(http.length, plain.length);
});

test("encodeRun frames mode 0x01 for an http that is not exactly true", () => {
  const base = { hash: HASH, fuel: 1000, memory: 65536, artifact: Uint8Array.of(1) };
  for (const http of ["yes", 1, undefined, false]) {
    const o = { ...base, http } as unknown as Parameters<typeof encodeRun>[0];
    assert.equal(encodeRun(o)[2], 0x01, JSON.stringify(http));
  }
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

// Envelope v2: 02 | sha256 | u32le import count | per import u16le len + utf8 | u32le function count |
// per entry u16le len + utf8 "<import>#<function>" | artifact (the rest).
const env = (...parts: (number[] | Uint8Array | string)[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === "string" ? [...Buffer.from(p, "hex")] : [...p])),
  );
const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const u16 = (n: number) => [n & 255, n >> 8];
const name = (s: string) => [...u16(Buffer.byteLength(s)), ...Buffer.from(s)];
const IMP = "rest-act:plugin/object@0.1.0";
// Builds a v2 envelope from names, entries and artifact bytes.
const v2 = (imports: string[], fns: string[], artifact: number[], version = 2) =>
  env(
    [version],
    HASH,
    u32(imports.length),
    ...imports.map(name),
    u32(fns.length),
    ...fns.map(name),
    artifact,
  );

test("decodeEnvelope reads hash, imports and function entries in order (duplicates kept) and the artifact", () => {
  const names = ["wasi:random/random@0.2.12", IMP];
  const fns = [`${IMP}#get`, `${IMP}#get-bytes`];
  const e = decodeEnvelope(v2(names, fns, [1, 2, 3]));
  assert.equal(e.hash, HASH);
  assert.deepEqual(e.imports, names);
  assert.deepEqual(e.functions, fns);
  assert.deepEqual([...e.artifact], [1, 2, 3]);
  const dup = decodeEnvelope(v2(["a:b/c@1", "a:b/c@1"], ["a:b/c@1#f", "a:b/c@1#f"], [9]));
  assert.deepEqual(dup.imports, ["a:b/c@1", "a:b/c@1"]);
  assert.deepEqual(dup.functions, ["a:b/c@1#f", "a:b/c@1#f"]);
  assert.deepEqual(decodeEnvelope(v2([IMP], [], [1])).functions, []);
});

test("decodeEnvelope refuses malformed v2 envelopes with WasmFrameError", () => {
  const entry = `${IMP}#get`;
  const good = v2([IMP], [entry], [1, 2, 3]);
  // Sanity first: the base decodes, so each refusal is its own defect, not a stale base.
  assert.doesNotThrow(() => decodeEnvelope(good));
  const fnCount = 37 + 2 + Buffer.byteLength(IMP); // offset of the function count
  const good2 = v2([IMP], [entry, entry], [1]);
  const head = (nImports: number) => env([2], HASH, u32(nImports));
  const bad: Uint8Array[] = [
    v2([IMP], [entry], [1], 1),
    v2([IMP], [entry], [1], 3),
    ...[0, 1, 33, 36].map((n) => good.slice(0, n)), // 33 in the hash, 36 in the count (ends at 37)
    good.slice(0, 38), // inside the first import's length
    good.slice(0, fnCount + 2), // inside the function count
    good.slice(0, fnCount + 5), // inside the first entry's length
    v2([IMP, IMP], [], [1]).slice(0, 37 + 2 + Buffer.byteLength(IMP) + 1), // inside a second import's length
    good2.slice(0, fnCount + 4 + 2 + Buffer.byteLength(entry) + 1), // inside a second entry's length
    env(head(0x01000000), [1, 2]), // import count past the end
    env(head(0), u32(0x01000000), [1, 2]), // function count past the end
    env(head(1), [50, 0, 97, 98]), // import name past the end
    env(head(0), u32(1), [50, 0, 97, 98]), // entry past the end
    env(head(1), [1, 0, 0xff], u32(0), [1]), // invalid UTF-8 name
    env(head(0), u32(1), [3, 0, 0x61, 0x23, 0xff], [1]), // invalid UTF-8 entry that has a '#'
    v2([IMP], ["rest-act:plugin/object@0.1.0get"], [1]), // entry with no "#"
    v2([IMP], [entry], []), // empty artifact after a function list
  ];
  for (const [i, b] of bad.entries())
    assert.throws(() => decodeEnvelope(b), WasmFrameError, `case ${i}`);
});

test("decodeEnvelope keeps a leading BOM in names and entries and reads from a subarray view", () => {
  const n = `\ufeff${IMP}`;
  const f = `\ufeff${IMP}#get`;
  const e = v2([n], [f], [5]);
  const d0 = decodeEnvelope(e);
  assert.deepEqual(d0.imports, [n]);
  assert.deepEqual(d0.functions, [f]);
  const padded = new Uint8Array(e.length + 3);
  padded.set(e, 3);
  const d = decodeEnvelope(padded.subarray(3));
  assert.equal(d.hash, HASH);
  assert.deepEqual(d.functions, [f]);
  assert.deepEqual([...d.artifact], [5]);
});

test("decodeEnvelope reads a zero-import envelope and a multibyte name", () => {
  assert.deepEqual(decodeEnvelope(v2([], [], [5])).imports, []);
  const n = "wasi:é/x@1";
  assert.deepEqual(decodeEnvelope(v2([n], [`${n}#f`], [5])).imports, [n]);
});

// The encoder as it was before the frame was built in place: the header and the frame in two buffers.
function referenceRun(o: {
  hash: string;
  fuel: number;
  memory: number;
  artifact: Uint8Array;
  input: Uint8Array;
  mode: number;
}): Uint8Array {
  const script = new Uint8Array(52 + o.artifact.length);
  script[0] = 1;
  for (let i = 0; i < 32; i++) script[4 + i] = Number.parseInt(o.hash.slice(i * 2, i * 2 + 2), 16);
  const dv = new DataView(script.buffer);
  dv.setBigUint64(36, BigInt(o.fuel), true);
  dv.setBigUint64(44, BigInt(o.memory), true);
  script.set(o.artifact, 52);
  const f = new Uint8Array(7 + script.length + o.input.length);
  f.set([0x52, 0x41, o.mode]);
  new DataView(f.buffer).setUint32(3, script.length, true);
  f.set(script, 7);
  f.set(o.input, 7 + script.length);
  return f;
}

test("encodeRun is byte-identical to the two-buffer encoding for an empty, a small and a 12 MiB input", () => {
  for (const size of [0, 5, MAX_INPUT_BYTES]) {
    const input = new Uint8Array(size).map((_, i) => (i * 31 + 7) & 0xff);
    const artifact = Uint8Array.from({ length: 300 }, (_, i) => (i * 13) & 0xff);
    for (const [http, mode] of [
      [false, FRAME_RUN],
      [true, FRAME_HTTP],
    ] as const) {
      const got = encodeRun({
        hash: HASH,
        fuel: 123456789,
        memory: 1 << 24,
        artifact,
        input,
        http,
      });
      const want = referenceRun({
        hash: HASH,
        fuel: 123456789,
        memory: 1 << 24,
        artifact,
        input,
        mode,
      });
      assert.ok(Buffer.from(got).equals(want), `size ${size} http ${http}`);
    }
  }
});

test("encodeValidate keeps its frame layout", () => {
  const c = Uint8Array.of(1, 2, 3);
  assert.equal(
    hex(encodeValidate(c, 10)),
    "52410" + FRAME_VALIDATE.toString(16) + "03000000010203",
  );
});
