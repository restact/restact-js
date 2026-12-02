// Slice 5, tests 5.40 to 5.48: the incremental frame reader in src/process/reader.ts (ADR 0024 section 3, the interface
// note's section 3). The child's bytes are hostile, so the cap and the length checks are tested with declared lengths and
// a few bytes, never by filling memory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFromChild } from "../src/process/frames.ts";
import { createFrameReader } from "../src/process/reader.ts";
import {
  arrayBufferGrowth,
  bytesh,
  cat,
  doneBytes,
  frameBytes,
  getCall,
  hex,
  logFrame,
  u32h,
} from "./process-helpers.ts";

type Res = Record<string, unknown>;
const res = (x: unknown) => x as Res;
const MiB = 1024 * 1024;
// Raw frame facts that survive comparison: the body as hex-free numbers.
const shape = (r: Res) => {
  const f = r.frame as { type: number; id: number; body: Uint8Array };
  return { k: r.k, type: f.type, id: f.id, body: Array.from(f.body) };
};
// A length field alone, and with n body bytes after it.
const lengthOnly = (len: number) => hex(u32h(len));
const lengthAnd = (len: number, n: number) => cat(lengthOnly(len), new Uint8Array(n));

test("5.40 a frame split at every byte boundary gives more until its last byte, then the same frame", () => {
  const whole = getCall("split me");
  const want = { k: "frame", type: 0x03, id: 1, body: Array.from(whole.slice(9)) };

  // One byte at a time.
  const one = createFrameReader();
  for (let i = 0; i < whole.length - 1; i++) {
    one.push(whole.slice(i, i + 1));
    assert.deepEqual(res(one.next()), { k: "more" }, "after byte " + (i + 1));
  }
  one.push(whole.slice(whole.length - 1));
  assert.deepEqual(shape(res(one.next())), want);

  // Two chunks, split at each boundary in turn: the frame is the same wherever the cut falls.
  for (let cut = 1; cut < whole.length; cut++) {
    const r = createFrameReader();
    r.push(whole.slice(0, cut));
    assert.deepEqual(res(r.next()), { k: "more" }, "cut at " + cut + ", first chunk only");
    r.push(whole.slice(cut));
    assert.deepEqual(shape(res(r.next())), want, "cut at " + cut);
    assert.deepEqual(res(r.next()), { k: "more" }, "cut at " + cut + ", after the frame");
  }
});

test("5.41 three frames in one chunk give three frames, then more", () => {
  const frames = [getCall("a", 1), logFrame("two"), doneBytes([9, 8, 7])];
  const r = createFrameReader();
  r.push(cat(...frames));
  const got = [r.next(), r.next(), r.next()].map((x) => shape(res(x)));
  assert.deepEqual(
    got.map((g) => [g.type, g.id]),
    [
      [0x03, 1],
      [0x04, 0],
      [0x05, 0],
    ],
  );
  for (const [i, f] of frames.entries())
    assert.deepEqual(got[i]?.body, Array.from(f.slice(9)), "frame " + i);
  assert.deepEqual(res(r.next()), { k: "more" });
});

test("5.42 a declared length of 67,108,861 is over-cap once the 4 length bytes are in, before any body byte", () => {
  const declared = 67_108_861; // the cap less the length field, plus one
  // The length alone is enough.
  const alone = createFrameReader();
  alone.push(lengthOnly(declared));
  assert.deepEqual(res(alone.next()), { k: "over-cap", declared });

  // With 16 body bytes behind it, nothing is kept and nothing is allocated for the declared size.
  const r = createFrameReader();
  const chunk = lengthAnd(declared, 16);
  let result: unknown;
  const grew = arrayBufferGrowth(() => {
    r.push(chunk);
    result = r.next();
  });
  assert.deepEqual(res(result), { k: "over-cap", declared });
  assert.ok(r.buffered <= 20, "buffered " + r.buffered);
  assert.ok(grew < MiB, "arrayBuffers grew by " + grew);
});

test("5.43 a declared length of 0xFFFFFFFF is over-cap", () => {
  const r = createFrameReader();
  r.push(lengthOnly(0xffffffff));
  assert.deepEqual(res(r.next()), { k: "over-cap", declared: 0xffffffff });
});

test("5.44 a declared length of 67,108,860 with 16 bytes pushed waits for more and holds only those bytes", () => {
  // The largest length the cap allows; the body has not arrived, and no buffer is made for it.
  const r = createFrameReader();
  const chunk = lengthAnd(67_108_860, 16);
  let result: unknown;
  const grew = arrayBufferGrowth(() => {
    r.push(chunk);
    result = r.next();
  });
  assert.deepEqual(res(result), { k: "more" });
  assert.equal(r.buffered, 20);
  assert.ok(grew < MiB, "arrayBuffers grew by " + grew);
});

test("5.45 declared lengths 0 to 4 are bad-frame, and 5 is the smallest frame", () => {
  for (let len = 0; len <= 4; len++) {
    const alone = createFrameReader();
    alone.push(lengthOnly(len));
    assert.deepEqual(res(alone.next()), { k: "breach", why: "bad-frame" }, "length " + len);
    const more = createFrameReader();
    more.push(lengthAnd(len, 16));
    assert.deepEqual(
      res(more.next()),
      { k: "breach", why: "bad-frame" },
      "length " + len + " + 16",
    );
  }
  // The control: a length of 5 is a type and an id with an empty body.
  const ok = createFrameReader();
  ok.push(frameBytes(0x05, 0, ""));
  assert.deepEqual(shape(res(ok.next())), { k: "frame", type: 0x05, id: 0, body: [] });
});

test("5.46 after over-cap or a breach, push keeps nothing and next repeats the same result", () => {
  const cases: [string, Uint8Array, Res][] = [
    ["over-cap", lengthOnly(67_108_861), { k: "over-cap", declared: 67_108_861 }],
    ["a length below 5", lengthOnly(4), { k: "breach", why: "bad-frame" }],
  ];
  for (const [name, first, want] of cases) {
    const r = createFrameReader();
    r.push(first);
    assert.deepEqual(res(r.next()), want, name);
    const held = r.buffered;
    // A valid frame after the fault, then plain filler: neither is kept or read.
    r.push(getCall());
    r.push(new Uint8Array(1024));
    assert.equal(r.buffered, held, name + ": buffered grew after the fault");
    for (let i = 0; i < 3; i++) assert.deepEqual(res(r.next()), want, name + ", repeat " + i);
  }
});

test("5.47 end() with a partial frame held is bad-frame, and with nothing held is more", () => {
  const frame = getCall("end");
  const empty = createFrameReader();
  assert.deepEqual(res(empty.end()), { k: "more" }, "nothing pushed");

  for (const cut of [1, 3, 4, 8, frame.length - 1]) {
    const r = createFrameReader();
    r.push(frame.slice(0, cut));
    assert.deepEqual(res(r.next()), { k: "more" });
    assert.deepEqual(res(r.end()), { k: "breach", why: "bad-frame" }, "cut at " + cut);
  }

  const whole = createFrameReader();
  whole.push(frame);
  assert.equal(res(whole.next()).k, "frame");
  assert.deepEqual(res(whole.end()), { k: "more" }, "every pushed frame was taken");
});

test("5.48 a frame that arrived in one chunk is a copy: changing the chunk afterwards leaves the body alone", () => {
  const bytes = [1, 2, 3, 4];
  const wire = doneBytes(bytes);
  // The chunk is a window into a bigger buffer, as a Node stream's pooled chunk is.
  const slab = new Uint8Array(wire.length + 64);
  slab.fill(0x55);
  const chunk = slab.subarray(7, 7 + wire.length);
  chunk.set(wire);

  const r = createFrameReader();
  r.push(chunk);
  const got = res(r.next());
  assert.equal(got.k, "frame");
  const f = got.frame as { type: number; id: number; body: Uint8Array };
  assert.equal(
    f.body.buffer.byteLength,
    f.body.length,
    "the body owns a buffer of exactly its length",
  );
  assert.notEqual(f.body.buffer, slab.buffer, "the body is not a view on the pushed chunk");
  const before = Array.from(f.body);
  assert.deepEqual(before, Array.from(hex("01" + bytesh(bytes))));

  // The decoded bytes field is a copy of the chunk too (the chunk-overwrite half of 5.20).
  const m = decodeFromChild(f) as unknown as { k: string; m: { outcome: { value: Uint8Array } } };
  assert.equal(m.k, "message");
  const decoded = () => Array.from(m.m.outcome.value);
  assert.deepEqual(decoded(), bytes);

  chunk.fill(0xff);
  slab.fill(0xee);
  assert.deepEqual(Array.from(f.body), before, "the body changed with the chunk");
  assert.deepEqual(decoded(), bytes, "the decoded bytes changed with the chunk");
});
