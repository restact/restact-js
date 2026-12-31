// The incremental frame reader in src/process/reader.ts (ADR 0024 section 3, the interface note's section 3): framing
// across chunk boundaries, the cap and length checks, and what the reader retains. The child's bytes are hostile, so the
// cap and the length checks use declared lengths and a few bytes, and the memory tests use small fixed counts.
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
  prng,
  splitRandom,
  toHex,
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
  // The cap check runs on the length alone, so nothing is held after the result.
  assert.ok(owned(r) <= HDR, "owned " + owned(r));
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
  // 11 body bytes arrived, so a body buffer of up to 4 KiB is allowed.
  assert.ok(owned(r) <= HDR + 4 * KiB, "owned " + owned(r));
  assert.ok(grew < MiB, "arrayBuffers grew by " + grew);
  // With only the 9 header bytes in, no body byte has arrived and nothing is allocated for the declared length.
  const headerOnly = createFrameReader();
  headerOnly.push(lengthAnd(67_108_860, 5));
  assert.deepEqual(res(headerOnly.next()), { k: "more" });
  assert.equal(headerOnly.buffered, 9);
  assert.ok(
    owned(headerOnly) <= HDR,
    "after the header alone the reader owns " + owned(headerOnly),
  );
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

// 5.64 to 5.67 pin what the interface note's section 3 says of memory: the reader keeps what has arrived, copies a
// frame's body once into a buffer of its own length, and keeps nothing of a frame it has returned.
const KiB = 1024;
const HDR = 9; // the reader's fixed header buffer

test("5.64 a frame completed by a chunk that also carries one byte of the next leaves one byte held and no buffer sized to the frame", () => {
  // A 200 KiB frame under a 256 KiB cap, in 4 KiB chunks. The total is 4096 * 50 + 2 bytes, so the last chunk is the
  // frame's final byte and the first byte of the next frame. Readings are the reader's own counters, not the process's.
  const bodyLength = 204_792;
  const frame = new Uint8Array(9 + bodyLength);
  new DataView(frame.buffer).setUint32(0, 5 + bodyLength, true);
  frame[4] = 0x05;
  for (let i = 9; i < frame.length; i++) frame[i] = i & 0xff;
  const stream = cat(frame, new Uint8Array([0x07]));
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < stream.length; at += 4096) chunks.push(stream.slice(at, at + 4096));
  assert.equal(chunks.at(-1)?.length, 2, "the fixture's last chunk is two bytes");

  const r = createFrameReader({ maxFrameBytes: 256 * KiB });
  let result: unknown;
  for (const [i, c] of chunks.entries()) {
    r.push(c);
    const x = res(r.next());
    if (i < chunks.length - 1) assert.deepEqual(x, { k: "more" }, "chunk " + i);
    else result = x;
  }
  const got = res(result);
  assert.equal(got.k, "frame");
  const f = got.frame as { type: number; id: number; body: Uint8Array };
  assert.equal(f.body.length, bodyLength);
  // A body owns a buffer of exactly its length (5.20), not a slab or a grown buffer.
  assert.equal(f.body.buffer.byteLength, f.body.byteLength);
  assert.equal(r.buffered, 1, "the next frame's first byte is the only byte held");
  assert.ok(
    owned(r) <= HDR + 4 * KiB,
    "the reader owns " +
      owned(r) +
      " bytes after the frame was returned: a buffer sized to the frame is still held",
  );
});

test("5.65 across random pushes and next calls, buffered never exceeds the bytes pushed and not yet returned (seed 0x5EED0565, 500 sequences)", () => {
  const rng = prng(0x5eed0565);
  for (let seq = 0; seq < 500; seq++) {
    const frames: Uint8Array[] = [];
    for (let n = 1 + rng.int(8); n > 0; n--) {
      const body = Array.from({ length: rng.int(41) }, () => rng.int(256));
      frames.push(frameBytes(1 + rng.int(5), rng.int(1000), toHex(Uint8Array.from(body))));
    }
    const stream = cat(...frames);
    const r = createFrameReader();
    let pushed = 0;
    let returned = 0;
    const check = (where: string) =>
      assert.ok(
        r.buffered <= pushed - returned,
        "sequence " + seq + " " + where + ": buffered " + r.buffered + " > " + (pushed - returned),
      );
    for (const chunk of splitRandom(stream, rng, 64)) {
      r.push(chunk);
      pushed += chunk.length;
      check("after push");
      // Sometimes the caller lets bytes pile up before it drains.
      if (rng.bool()) continue;
      for (let x = res(r.next()); x.k === "frame"; x = res(r.next())) {
        returned += 9 + (x.frame as { body: Uint8Array }).body.length;
        check("after a frame");
      }
      check("after next");
    }
    for (let x = res(r.next()); x.k === "frame"; x = res(r.next()))
      returned += 9 + (x.frame as { body: Uint8Array }).body.length;
    assert.equal(returned, stream.length, "sequence " + seq + ": every frame came back");
    assert.equal(r.buffered, 0, "sequence " + seq + ": nothing is held after the last frame");
  }
});

test("5.66 end() with a complete frame held returns that frame", () => {
  const whole = getCall("held");
  const r = createFrameReader();
  r.push(whole);
  // No next() first: end() takes what is held.
  const got = res(r.end());
  assert.deepEqual(shape(got), {
    k: "frame",
    type: 0x03,
    id: 1,
    body: Array.from(whole.slice(9)),
  });
  assert.deepEqual(res(r.end()), { k: "more" }, "the frame was taken once");
});

test("5.67 end() with a partial frame held is bad-frame, and that stays the result when the rest arrives", () => {
  const frame = getCall("partial");
  const r = createFrameReader();
  r.push(frame.slice(0, frame.length - 1));
  const want = { k: "breach", why: "bad-frame" };
  assert.deepEqual(res(r.end()), want);
  assert.deepEqual(res(r.end()), want, "end() repeats");
  // The stream ended mid-frame, so a late byte does not turn it into a frame.
  r.push(frame.slice(frame.length - 1));
  assert.deepEqual(res(r.next()), want, "next() after the late byte");
  assert.deepEqual(res(r.end()), want, "end() after the late byte");
});

// 5.76 to 5.81 pin the copy-on-push rule of the interface note's section 3 (amendment of 2026-12-02): the reader copies
// each chunk's bytes into memory it owns and keeps no reference to the chunk or its ArrayBuffer.
// The reader's `allocated`: the byteLength of every buffer it owns now. The counter is exact, so these tests read no
// process memory and run no collection.
const owned = (r: unknown): number => {
  const a = (r as { allocated?: number }).allocated;
  assert.equal(typeof a, "number", "the reader has no numeric allocated property");
  return a as number;
};
// The header of a frame whose body is n bytes (type 0x05, id 0).
const header = (n: number): Uint8Array => {
  const h = new Uint8Array(9);
  new DataView(h.buffer).setUint32(0, 5 + n, true);
  h[4] = 0x05;
  return h;
};
// The amendment's bound: 9 header bytes, at most twice the body bytes that arrived, and one initial buffer of slack.
const bound = (arrived: number) => HDR + 2 * arrived + 4 * KiB;

test("5.76 after 256 one-byte pushes the reader's allocated count is at most 9 + 2 * 256 + 4 KiB", () => {
  // allocated sums the byteLength of the reader's own buffers; a one-byte view has byteLength 1 even when it pins 64 KiB,
  // so this test checks the count only, and 5.79 and 5.81 pin the copy by behaviour.
  const r = createFrameReader();
  r.push(header(MiB));
  for (let i = 0; i < 256; i++) r.push(new Uint8Array(64 * KiB).subarray(0, 1));
  assert.equal(r.buffered, 9 + 256);
  assert.deepEqual(res(r.next()), { k: "more" });
  assert.ok(owned(r) <= bound(256), "the reader owns " + owned(r) + " bytes for 256 body bytes");
});

test("5.77 after 100,000 one-byte pushes the reader's allocated count is at most 9 + 2 * 100,000 + 4 KiB, checked every 10,000th push", () => {
  // 100,000 is a fixed count. The count is the reader's own sum of buffer lengths, not process heap.
  const r = createFrameReader();
  r.push(header(256 * KiB));
  for (let i = 1; i <= 100_000; i++) {
    r.push(Uint8Array.of(i & 0xff));
    if (i % 10_000 === 0)
      assert.ok(owned(r) <= bound(i), "after " + i + " bytes the reader owns " + owned(r));
  }
  assert.equal(r.buffered, 9 + 100_000);
  assert.ok(owned(r) <= HDR + 2 * 100_000 + 4 * KiB, "the reader owns " + owned(r));
});

test("5.78 while a 200 KiB body arrives in 4 KiB chunks the reader owns at most twice the bytes that arrived, then the body alone", () => {
  const body = 200 * KiB;
  const r = createFrameReader();
  r.push(header(body));
  assert.ok(owned(r) <= bound(0), "after the header the reader owns " + owned(r));
  // One chunk reused for every push: the reader copies, so the chunk is never the reader's memory.
  const chunk = new Uint8Array(4 * KiB);
  for (let i = 0; i < chunk.length; i++) chunk[i] = i & 0xff;
  let pushed = 0;
  for (let i = 0; i < body / chunk.length; i++) {
    r.push(chunk);
    pushed += chunk.length;
    const a = owned(r);
    assert.ok(a <= bound(pushed), "after " + pushed + " body bytes the reader owns " + a);
    // Growth is capped at the declared length, so no step owns more than the header and the body.
    assert.ok(
      a <= HDR + body,
      "after " + pushed + " body bytes the reader owns " + a + ", over the frame",
    );
    if (pushed < body) assert.deepEqual(res(r.next()), { k: "more" });
  }
  const got = res(r.next());
  assert.equal(got.k, "frame");
  const f = got.frame as { body: Uint8Array };
  assert.equal(f.body.length, body);
  assert.equal(
    f.body.buffer.byteLength,
    f.body.length,
    "the body owns a buffer of exactly its length",
  );
  assert.deepEqual(Array.from(f.body.subarray(0, 8)), [0, 1, 2, 3, 4, 5, 6, 7]);
  // No trailing bytes: nothing but the header buffer is left.
  assert.ok(owned(r) <= HDR, "after next() the reader owns " + owned(r));
  assert.equal(r.buffered, 0);
});

test("5.78b trailing bytes after a returned frame cost the reader only what they need", () => {
  const r = createFrameReader();
  r.push(cat(doneBytes([1, 2, 3]), new Uint8Array([0x07, 0, 0])));
  assert.equal(res(r.next()).k, "frame");
  assert.equal(r.buffered, 3);
  assert.ok(owned(r) <= HDR, "the reader owns " + owned(r) + " for 3 header bytes");
});

test("5.82 a declared length allocates nothing before a body byte: the reader owns at most 9 bytes after the length and after the full header, and at most 9 + 4 KiB once a body byte is in", () => {
  const declared = 67_108_860; // the largest length the cap allows
  const r = createFrameReader();
  r.push(lengthOnly(declared));
  assert.ok(owned(r) <= HDR, "after the length the reader owns " + owned(r));
  r.push(new Uint8Array(5)); // type and id complete the 9-byte header
  assert.deepEqual(res(r.next()), { k: "more" });
  assert.ok(owned(r) <= HDR, "after the whole header the reader owns " + owned(r));
  r.push(new Uint8Array(16));
  assert.deepEqual(res(r.next()), { k: "more" });
  assert.ok(owned(r) <= HDR + 4 * KiB, "after 16 body bytes the reader owns " + owned(r));
});

test("5.83 after close() and after a terminal result the reader owns at most its 9 header bytes, and later pushes add nothing", () => {
  // The amendment says close() releases everything and names the 9-byte header buffer as fixed, so 0 and 9 both pass.
  const mid = createFrameReader();
  mid.push(header(100 * KiB));
  mid.push(new Uint8Array(50 * KiB));
  assert.ok(owned(mid) > HDR, "the fixture holds a body buffer before close");
  mid.close();
  assert.ok(owned(mid) <= HDR, "after close the reader owns " + owned(mid));
  mid.push(new Uint8Array(50 * KiB));
  assert.ok(owned(mid) <= HDR, "a push after close left the reader owning " + owned(mid));

  const capped = createFrameReader();
  capped.push(lengthOnly(0xffffffff));
  assert.equal(res(capped.next()).k, "over-cap");
  capped.push(new Uint8Array(50 * KiB));
  assert.ok(owned(capped) <= HDR, "after over-cap the reader owns " + owned(capped));

  const bad = createFrameReader();
  bad.push(header(100 * KiB));
  bad.push(new Uint8Array(10 * KiB));
  bad.end();
  assert.equal(res(bad.next()).k, "breach");
  assert.ok(owned(bad) <= HDR, "after bad-frame the reader owns " + owned(bad));
});

test("5.79 a pushed chunk changed after push returns, before next(), leaves the frame alone", () => {
  const bytes = [1, 2, 3, 4];
  const wire = doneBytes(bytes);
  const r = createFrameReader();
  // The first chunk is part of the header, the second the rest; both are overwritten before next().
  const a = wire.slice(0, 6);
  const b = wire.slice(6);
  r.push(a);
  r.push(b);
  a.fill(0xff);
  b.fill(0xff);
  const got = res(r.next());
  assert.equal(got.k, "frame", "a changed chunk changed the length field the reader read");
  assert.deepEqual(shape(got), { k: "frame", type: 0x05, id: 0, body: Array.from(wire.slice(9)) });
});

test("5.80 a zero-length chunk and a detached chunk pushed mid-frame are ignored and the frame still decodes", () => {
  const wire = getCall("mid-frame");
  const detached = new Uint8Array(8);
  (detached.buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer(); // transfer is ES2024; the lib target is older
  assert.equal(detached.length, 0, "a detached view has length 0");
  const r = createFrameReader();
  r.push(wire.slice(0, 6));
  assert.doesNotThrow(() => r.push(new Uint8Array(0)));
  assert.doesNotThrow(() => r.push(detached));
  assert.deepEqual(res(r.next()), { k: "more" });
  r.push(wire.slice(6));
  assert.deepEqual(shape(res(r.next())), {
    k: "frame",
    type: 0x03,
    id: 1,
    body: Array.from(wire.slice(9)),
  });
});

test("5.81 a chunk the host detaches after push does not change the frame or make next() throw", () => {
  const wire = getCall("detached");
  const r = createFrameReader();
  const first = wire.slice(0, 12);
  r.push(first);
  (first.buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer(); // transfer is ES2024; the lib target is older
  r.push(wire.slice(12));
  const got = res(r.next());
  assert.equal(got.k, "frame", "next() gave " + JSON.stringify(got));
  assert.deepEqual(shape(got), {
    k: "frame",
    type: 0x03,
    id: 1,
    body: Array.from(wire.slice(9)),
  });
});

// 5.84 to 5.87: frames queued by push are held as bytes in one tail, not as an object per frame (second amendment).
// A minimal frame is 9 bytes: length 5, a type, and an id. Ids count up so the order can be checked.
const minimal = (id: number): Uint8Array => {
  const h = header(0);
  new DataView(h.buffer).setUint32(5, id, true);
  return h;
};
const minimals = (from: number, n: number): Uint8Array => {
  const b = new Uint8Array(9 * n);
  for (let i = 0; i < n; i++) b.set(minimal(from + i), 9 * i);
  return b;
};
// The wire bytes held must show up in the owned bytes: all but one completed frame's 9 header fields are in buffers.
const holdsWhatItBuffers = (r: ReturnType<typeof createFrameReader>, what: string) =>
  assert.ok(
    owned(r) >= r.buffered - 9,
    what + ": buffered " + r.buffered + " but the reader owns only " + owned(r),
  );

test("5.84 one push of 1,000 minimal frames returns them in order and then more, and owns about one byte per wire byte before the first next()", () => {
  const r = createFrameReader();
  r.push(minimals(0, 1000));
  assert.equal(r.buffered, 9000);
  assert.ok(owned(r) <= HDR + 2 * 9000 + 4 * KiB, "the reader owns " + owned(r));
  // The 245 bytes of heap per queued frame are invisible to a sum over bodies, so the count must also cover the tail.
  holdsWhatItBuffers(r, "after one push");
  for (let i = 0; i < 1000; i++) {
    const got = res(r.next());
    assert.equal(got.k, "frame", "frame " + i);
    assert.equal((got.frame as { id: number }).id, i, "id at " + i);
  }
  assert.deepEqual(res(r.next()), { k: "more" });
  assert.equal(r.buffered, 0);
});

test("5.85 8 pushes of 9,000 bytes with no next() hold 72,000 bytes in at most 9 + 2 * 72,000 + 4 KiB, then 8,000 frames drain in order", () => {
  const r = createFrameReader();
  for (let p = 0; p < 8; p++) r.push(minimals(p * 1000, 1000));
  assert.equal(r.buffered, 72_000);
  assert.ok(owned(r) <= HDR + 2 * 72_000 + 4 * KiB, "the reader owns " + owned(r));
  holdsWhatItBuffers(r, "after 8 pushes");
  for (let i = 0; i < 8000; i++) {
    const got = res(r.next());
    assert.equal(got.k, "frame", "frame " + i);
    assert.equal((got.frame as { id: number }).id, i, "id at " + i);
  }
  assert.deepEqual(res(r.next()), { k: "more" });
});

test("5.86 pushes without next() past maxFrameBytes 4,096 make the result over-cap, final, and the reader releases what it holds", () => {
  const r = createFrameReader({ maxFrameBytes: 4096 });
  r.push(minimal(0)); // one completed frame, left undrained
  // 500 pushes of 9 bytes (a fixed count) are 4,500 bytes, over the cap.
  for (let i = 1; i <= 500; i++) r.push(minimal(i));
  assert.ok(owned(r) <= HDR, "after the cap the reader owns " + owned(r));
  assert.ok(r.buffered <= HDR, "after the cap the reader holds " + r.buffered);
  // The reader releases what it holds, the pending frame included, so over-cap is the first result and it repeats.
  const x = res(r.next());
  assert.equal(x.k, "over-cap", "the first result is over-cap, got " + JSON.stringify(x.k));
  assert.ok((x.declared as number) > 4096 - 4, "declared " + x.declared + " is the tail's size");
  assert.deepEqual(res(r.next()), x, "over-cap repeats");
  r.push(minimals(1000, 100));
  assert.ok(owned(r) <= HDR, "a later push left the reader owning " + owned(r));
  assert.deepEqual(res(r.next()), x, "over-cap stays after a later push");
});

test("5.87 a frame completed mid-chunk, a whole frame behind it and a third split across two pushes come out in order", () => {
  const A = frameBytes(0x05, 1, "aabbcc");
  const B = frameBytes(0x05, 2, "dd ee");
  const C = frameBytes(0x05, 3, "010203040506");
  const r = createFrameReader();
  r.push(cat(A, B, C.slice(0, 4)));
  const ids: unknown[] = [];
  const bodies: number[][] = [];
  for (let i = 0; i < 2; i++) {
    const got = res(r.next());
    assert.equal(got.k, "frame", "frame " + i);
    ids.push((got.frame as { id: number }).id);
    bodies.push(Array.from((got.frame as { body: Uint8Array }).body));
  }
  assert.deepEqual(ids, [1, 2]);
  assert.deepEqual(bodies, [
    [0xaa, 0xbb, 0xcc],
    [0xdd, 0xee],
  ]);
  assert.deepEqual(res(r.next()), { k: "more" });
  r.push(C.slice(4));
  assert.deepEqual(shape(res(r.next())), {
    k: "frame",
    type: 0x05,
    id: 3,
    body: [1, 2, 3, 4, 5, 6],
  });
  assert.deepEqual(res(r.next()), { k: "more" });
});

// 5.88 and 5.89: a fault found while next() parses the tail must leave the counters sane, and an empty body is its own
// object. Each case is one push, a valid frame then a fault, so the fault is found inside next().
const sane = (r: ReturnType<typeof createFrameReader>, where: string) => {
  assert.ok(r.buffered >= 0, where + ": buffered is " + r.buffered);
  assert.ok(owned(r) >= 0, where + ": allocated is " + owned(r));
};

test("5.88 a valid frame followed by a length of 3 or over the cap gives the frame, then the fault, with buffered and allocated never negative", () => {
  const cases: [string, number | undefined, Uint8Array, string][] = [
    ["length 3", undefined, lengthOnly(3), "breach"],
    ["length over the default cap", undefined, lengthOnly(0xffffffff), "over-cap"],
    ["length over a 4,096 cap", 4096, lengthOnly(5000), "over-cap"],
  ];
  for (const [name, cap, fault, kind] of cases) {
    const r = createFrameReader(cap === undefined ? {} : { maxFrameBytes: cap });
    r.push(cat(frameBytes(0x05, 1, "aabb"), fault));
    sane(r, name + " after push");
    const first = res(r.next());
    assert.equal(
      first.k,
      "frame",
      name + ": the valid frame comes first, got " + JSON.stringify(first.k),
    );
    sane(r, name + " after the frame");
    const f = res(r.next());
    assert.equal(f.k, kind, name + ": the fault follows");
    sane(r, name + " after the fault");
    assert.equal(r.buffered, 0, name + ": nothing is held after the fault, buffered " + r.buffered);
    assert.ok(owned(r) <= HDR, name + ": the reader owns " + owned(r) + " after the fault");
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(res(r.next()), f, name + ": the fault repeats " + i);
      sane(r, name + " repeat " + i);
    }
  }
});

test("5.89 two empty-body frames give two different body objects, and a transferred body does not break a new reader", () => {
  const empty = frameBytes(0x05, 1, "");
  const r = createFrameReader();
  r.push(cat(empty, empty));
  const a = res(r.next());
  const b = res(r.next());
  assert.equal(a.k, "frame");
  assert.equal(b.k, "frame");
  const ba = (a.frame as { body: Uint8Array }).body;
  const bb = (b.frame as { body: Uint8Array }).body;
  assert.notEqual(ba, bb, "two empty bodies are one object");
  assert.notEqual(ba.buffer, bb.buffer, "two empty bodies share one buffer");

  // A consumer that transfers its body's buffer detaches it; no other reader may hand that buffer out.
  (ba.buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer(); // transfer is ES2024; the lib target is older
  const fresh = createFrameReader();
  fresh.push(empty);
  const got = res(fresh.next());
  assert.equal(got.k, "frame");
  const body = (got.frame as { body: Uint8Array }).body;
  // A DataView over a detached buffer throws TypeError, which is how the decoders would fail.
  assert.doesNotThrow(() => new DataView(body.buffer, body.byteOffset, body.byteLength));
});

// 5.93 the tail stays within the cap: with a 256-byte cap, random chunk sizes and next() calls interleaved over 200 seeded
// streams, allocated never passes 2 * 256 (tail at the cap + one frame at the cap; the 9-byte header buffer and a body buffer
// of at most 55 bytes fit inside the second 256). Seed 0x5EED0593, 200 streams of 300 frames of 9 to 64 bytes.
test("5.93 with a 256-byte cap, allocated stays at most 2 * 256 across 200 seeded streams of interleaved pushes and next calls (seed 0x5EED0593)", () => {
  const CAP = 256;
  const rng = prng(0x5eed0593);
  for (let s = 0; s < 200; s++) {
    const want: { id: number; body: string }[] = [];
    const parts: Uint8Array[] = [];
    for (let i = 0; i < 300; i++) {
      const body = Uint8Array.from({ length: rng.int(56) }, () => rng.int(256));
      want.push({ id: i, body: toHex(body) });
      parts.push(frameBytes(0x05, i, toHex(body)));
    }
    const all = cat(...parts);
    const r = createFrameReader({ maxFrameBytes: CAP });
    const got: { id: number; body: string }[] = [];
    let over = false;
    const check = (where: string, result: ReturnType<typeof r.next>) => {
      assert.ok(owned(r) <= 2 * CAP, "stream " + s + " " + where + ": allocated " + owned(r));
      assert.ok(r.buffered >= 0, "stream " + s + " " + where + ": buffered " + r.buffered);
      if (result.k === "over-cap") over = true;
      else if (result.k === "frame") {
        const f = result.frame;
        got.push({ id: f.id, body: toHex(f.body) });
      } else assert.equal(result.k, "more", "stream " + s + " " + where);
    };
    for (let p = 0; p < all.length && !over; ) {
      const n = Math.min(1 + rng.int(48), all.length - p);
      r.push(all.subarray(p, p + n));
      p += n;
      check("after push", { k: "more" });
      for (let c = rng.int(3); c > 0 && !over; c--) check("after next", r.next());
    }
    for (let guard = 0; !over && got.length < 300 && guard < 400; guard++) {
      const before = got.length;
      check("while draining", r.next());
      if (got.length === before) break;
    }
    // A frame that came out is the next one in order, whether or not the stream ended in over-cap.
    assert.deepEqual(got, want.slice(0, got.length), "stream " + s + ": frames out of order");
    if (!over) assert.equal(got.length, 300, "stream " + s + ": every frame came out");
  }
});

// ADR 0042 slice X1b: a per-tag cap checked at the header. The ninth header byte carries the type, so the cap can be
// enforced before any body byte is read or allocated.
const wholeFrame = (type: number, total: number): Uint8Array =>
  cat(
    hex(u32h(total - 4) + type.toString(16).padStart(2, "0") + u32h(0)),
    new Uint8Array(total - 9),
  );
const helloOnly = (t: number) => (t === 0x41 ? 32_768 : 0);

test("X1b.01 capOf is checked at the header, before any body byte", () => {
  const at = createFrameReader({ capOf: helloOnly });
  at.push(wholeFrame(0x41, 32_768));
  assert.equal(res(at.next()).k, "frame");

  // Nine header bytes are enough to refuse; no body byte follows.
  const over = createFrameReader({ capOf: helloOnly });
  over.push(wholeFrame(0x41, 32_769).subarray(0, 9));
  assert.deepEqual(over.next(), { k: "over-cap", declared: 32_765, type: 0x41 });
  assert.equal(over.allocated, 0);

  const big = createFrameReader({ capOf: helloOnly });
  big.push(hex(u32h(67_108_860) + "41" + u32h(0)));
  assert.deepEqual(big.next(), { k: "over-cap", declared: 67_108_860, type: 0x41 });

  // A tag the callback gives 0 is over its cap even with an empty body.
  const zero = createFrameReader({ capOf: helloOnly });
  zero.push(wholeFrame(0x03, 9));
  assert.deepEqual(zero.next(), { k: "over-cap", declared: 5, type: 0x03 });
});

test("X1b.02 capOf is called once per frame with the type byte; without it behaviour is unchanged", () => {
  const seen: number[] = [];
  const r = createFrameReader({
    capOf: (t) => {
      seen.push(t);
      return 1024;
    },
  });
  r.push(cat(wholeFrame(0x41, 20), wholeFrame(0x42, 12), wholeFrame(0x03, 30)));
  for (let k = r.next(); k.k === "frame"; k = r.next());
  assert.deepEqual(seen, [0x41, 0x42, 0x03]);

  const plain = createFrameReader();
  plain.push(wholeFrame(0x99, 4096));
  assert.equal(res(plain.next()).k, "frame");
});
