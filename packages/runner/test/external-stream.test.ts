// ADR 0042 slice X1b: the message stream (src/external/stream.ts). Frames travel as binary WebSocket messages of at most
// 1 MiB; a hostile peer chooses the bytes, so the classifier never throws and each phase accepts only its own tags.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  capFor,
  createStreamReader,
  cutMessages,
  MAX_MESSAGE_BYTES,
  messageBytes,
  type Phase,
  type StreamRead,
} from "../src/external/stream.ts";
import {
  CAP,
  type ExecutorHello,
  encodeExternalJob,
  encodeServerHello,
} from "../src/external/wire.ts";
import { encodeCall, encodeDone, encodeLog, encodeResult } from "../src/process/frames.ts";
import { cat, hex, toHex, u32h, unframe } from "./process-helpers.ts";

const MiB = 1_048_576;
const okBytes = (e: { ok: boolean; bytes?: Uint8Array }): Uint8Array => {
  assert.ok(e.ok, "the encoder must accept this record");
  return e.bytes as Uint8Array;
};
// A frame of the given type and whole size; the body is filler because the reader does not decode.
const header = (type: number, total: number): Uint8Array =>
  hex(u32h(total - 4) + type.toString(16).padStart(2, "0") + u32h(0));
const frameOf = (type: number, total: number): Uint8Array =>
  cat(header(type, total), new Uint8Array(total - 9));
// Pushes bytes the way the transport does, in messages of at most 1 MiB, then reads one result.
function readOne(phase: Phase, bytes: Uint8Array): StreamRead {
  const s = createStreamReader(phase);
  for (const m of cutMessages(bytes)) s.push(m);
  return s.next();
}
const HELLO: ExecutorHello = {
  wire: 1,
  runnerVersion: "0.0.0",
  auth: "none",
  transport: "unix",
  pin: "p".repeat(64),
  integrityDigest: "d".repeat(64),
  memoryLimitBytes: 1_073_741_824,
  maxMemoryBytes: 536_870_912,
  maxComponentBytes: 2_097_152,
  maxOutputBytes: 67_108_850,
  containment: {
    preset: "bubblewrap",
    presetVersion: "0.11.0",
    reach: "test",
    uncontained: false,
    notContained: [],
  },
};

test("X1b.03 messageBytes takes an ArrayBuffer up to 1 MiB and refuses the rest", () => {
  assert.equal(MAX_MESSAGE_BYTES, MiB);
  for (const n of [0, 1, MiB]) {
    const buf = new ArrayBuffer(n);
    new Uint8Array(buf).fill(7);
    const got = messageBytes(buf);
    assert.equal(got.k, "bytes");
    assert.deepEqual(Array.from((got as { bytes: Uint8Array }).bytes), Array(n).fill(7));
  }
  assert.deepEqual(messageBytes(new ArrayBuffer(MiB + 1)), {
    k: "breach",
    why: "message-too-large",
  });
  assert.deepEqual(messageBytes("x"), { k: "breach", why: "text-message" });
});

test("X1b.04 messageBytes classifies every non-ArrayBuffer as not-binary and never throws", () => {
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  const throwing = new Proxy(
    {},
    new Proxy(
      {},
      {
        get: () => () => {
          throw new Error("trap");
        },
      },
    ),
  );
  const cases: [string, unknown][] = [
    ["Blob", new Blob(["x"])],
    ["Uint8Array", new Uint8Array(4)],
    ["DataView", new DataView(new ArrayBuffer(4))],
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["plain object", {}],
    ["throwing proxy", throwing],
    ["revoked proxy", revocable.proxy],
  ];
  for (const [name, v] of cases)
    assert.deepEqual(messageBytes(v), { k: "breach", why: "not-binary" }, name);
});

// A Proxy passes instanceof, so a size read through it can be forged; only a real ArrayBuffer is binary.
test("X1b.04b a Proxy around an ArrayBuffer is refused, not copied", () => {
  const real = new ArrayBuffer(10);
  let sliced = false;
  const forged = new Proxy(real, {
    get(t, p) {
      if (p === "byteLength") return 10;
      if (p === "slice")
        return () => {
          sliced = true;
          return new ArrayBuffer(64 * MiB);
        };
      return Reflect.get(t, p, t);
    },
  });
  assert.ok(
    forged instanceof ArrayBuffer,
    "the forgery must pass instanceof for this test to bite",
  );
  // Compared by field so a failure does not try to print a 64 MiB buffer.
  const got = messageBytes(forged);
  assert.equal(got.k, "breach", "the proxy was copied");
  assert.equal((got as { why: string }).why, "not-binary");
  assert.equal(sliced, false, "the proxy's slice must never run");
});

test("X1b.06b cap tables do not inherit from Object.prototype", () => {
  const had = Object.getOwnPropertyDescriptor(Object.prototype, 3);
  (Object.prototype as unknown as Record<number, number>)[3] = 1_000_000;
  try {
    assert.equal(capFor("front-hello")(3), 0);
    assert.deepEqual(readOne("front-hello", frameOf(0x03, 9)), {
      k: "breach",
      why: "bad-frame-type",
      type: 3,
    });
  } finally {
    if (had) Object.defineProperty(Object.prototype, 3, had);
    else delete (Object.prototype as unknown as Record<number, number>)[3];
  }
});

test("X1b.05 cutMessages cuts at 1 MiB", () => {
  const input = new Uint8Array(2_621_440);
  for (let i = 0; i < input.length; i += 4099) input[i] = (i / 4099) & 255;
  const parts = cutMessages(input);
  assert.deepEqual(
    parts.map((p) => p.length),
    [MiB, MiB, 524_288],
  );
  assert.deepEqual(cat(...parts), input);
  assert.equal(cutMessages(new Uint8Array(MiB)).length, 1);
  assert.deepEqual(cutMessages(new Uint8Array(0)), []);
});

test("X1b.06 each phase accepts only its own tags", () => {
  const bad = (phase: Phase, type: number, total = 9): StreamRead =>
    readOne(phase, frameOf(type, total));
  assert.deepEqual(bad("front-hello", 0x03), { k: "breach", why: "bad-frame-type", type: 3 });
  assert.equal(readOne("front-hello", frameOf(0x42, 65)).k, "breach");
  assert.equal((readOne("front-hello", frameOf(0x42, 65)) as { why: string }).why, "over-cap");

  for (const t of [0x01, 0x02, 0x41, 0x81, 0x82, 0xc1, 0x20, 0xa0])
    assert.deepEqual(
      bad("front-call", t),
      { k: "breach", why: "bad-frame-type", type: t },
      "front-call " + t,
    );
  assert.equal((bad("front-call", 0x04, 4_117) as { why: string }).why, "over-cap");

  for (const t of [0x03, 0x04, 0x05, 0x41, 0x42, 0x82, 0x81, 0xc0, 0xc2])
    assert.deepEqual(
      bad("server-job", t),
      { k: "breach", why: "bad-frame-type", type: t },
      "server-job " + t,
    );
  assert.equal(bad("server-job", 0xc1).k, "frame");

  for (const t of [0x81, 0xa0, 0xa1, 0xa2, 0xa3, 0xc1, 0x03, 0x41])
    assert.deepEqual(
      bad("server-result", t),
      { k: "breach", why: "bad-frame-type", type: t },
      "server-result " + t,
    );
  assert.equal(bad("server-result", 0x82).k, "frame");

  // Between a job and its next call the server accepts no tag, so no body byte of any frame is kept.
  assert.doesNotThrow(() => capFor("server-idle")(0), "phase server-idle is missing");
  for (let t = 0; t < 256; t++) {
    const s = createStreamReader("server-idle");
    const h = header(t, CAP.job);
    s.push(h.subarray(0, 8));
    assert.equal(s.next().k, "more", "server-idle " + t + " at eight bytes");
    s.push(h.subarray(8));
    assert.deepEqual(s.next(), { k: "breach", why: "bad-frame-type", type: t }, "server-idle " + t);
    assert.ok(s.allocated <= 9, "server-idle " + t + " kept " + s.allocated + " bytes");
  }
});

// The spec's caps by phase and tag (ADR 0042 section 9).
const TABLE: [Phase, number, number][] = [
  ["front-hello", 0x41, 32_768],
  ["front-hello", 0x42, 64],
  ["front-call", 0x03, 67_108_864],
  ["front-call", 0x04, 4_116],
  ["front-call", 0x05, 67_108_864],
  ["front-call", 0x42, 64],
  ["server-job", 0xc1, 67_108_864],
  ["server-result", 0x82, 67_108_864],
];

test("X1b.07 a frame at its cap passes and one byte over is over-cap, for every phase and tag", () => {
  assert.equal(CAP.hello, 32_768);
  const biggest = frameOf(0, 67_108_864); // built once; only the type byte changes
  for (const [phase, type, cap] of TABLE) {
    assert.equal(capFor(phase)(type), cap, phase + " " + type + " capFor");
    const at = cap === 67_108_864 ? biggest : frameOf(type, cap);
    at[4] = type;
    const got = readOne(phase, at);
    assert.equal(got.k, "frame", phase + " " + type + " at cap");
    // One over: the header alone is enough, so a 64 MiB body is never built.
    const s = createStreamReader(phase);
    s.push(header(type, cap + 1));
    const over = s.next();
    assert.equal(over.k, "breach", phase + " " + type + " over");
    assert.equal((over as { why: string }).why, "over-cap", phase + " " + type + " over why");
    assert.equal(s.allocated, 0);
  }
  assert.equal(capFor("front-hello")(0x03), 0);

  assert.doesNotThrow(() => capFor("server-idle")(0), "phase server-idle is missing");
  for (let t = 0; t < 256; t++) {
    assert.equal(capFor("server-idle")(t), 0, "server-idle " + t + " has a cap");
    // Even the smallest frame there can be is over it.
    assert.equal(readOne("server-idle", header(t, 9)).k, "breach", "server-idle " + t);
  }
});

test("X1b.08 a hello declaring 64 MiB is refused from the first message, with nothing allocated", () => {
  const s = createStreamReader("front-hello");
  const first = new Uint8Array(MiB);
  first.set(header(0x41, 67_108_864));
  s.push(first);
  const got = s.next();
  assert.equal(got.k, "breach");
  assert.equal((got as { why: string }).why, "over-cap");
  assert.equal(s.allocated, 0);
});

// A sequence cut at every offset must give the frames the whole push gives.
// Each frame as "type:id:body hex", so a test compares the bytes and not only the tags.
const describeFrame = (f: { type: number; id: number; body: Uint8Array }): string =>
  `${f.type}:${f.id}:${toHex(f.body)}`;
function drain(s: ReturnType<typeof createStreamReader>, onFrame: (t: number) => void): string[] {
  const types: string[] = [];
  for (let k = s.next(); k.k === "frame"; k = s.next()) {
    types.push(describeFrame(k.frame));
    onFrame(k.frame.type);
  }
  return types;
}

test("X1b.09 a frame sequence cut at every byte offset comes out unchanged", () => {
  const log = okBytes(encodeLog({ stream: "log", line: "hello" }));
  const call = okBytes(encodeCall(1, "identity", "roles", []));
  const done = okBytes(encodeDone({ ok: true, value: new Uint8Array([1]) }, "bytes"));
  const hello = okBytes(encodeServerHello(HELLO));
  const toFront = cat(hello, log, call, done);
  const wantFront = [hello, log, call, done].map((b) => describeFrame(unframe(b)));
  for (let cut = 1; cut < toFront.length; cut++) {
    const s = createStreamReader("front-hello");
    const got: string[] = [];
    for (const part of [toFront.subarray(0, cut), toFront.subarray(cut)]) {
      s.push(part.slice());
      got.push(...drain(s, (t) => t === 0x41 && s.setPhase("front-call")));
    }
    assert.deepEqual(got, wantFront, "cut at " + cut);
  }
  // Several frames in one push come out one per next().
  const one = createStreamReader("front-hello");
  one.push(toFront);
  const first = one.next();
  assert.equal(first.k === "frame" && first.frame.type, 0x41);
  one.setPhase("front-call");
  assert.deepEqual(
    drain(one, () => {}),
    wantFront.slice(1),
  );

  // The server's side: a job, then two results.
  const job = okBytes(
    encodeExternalJob({ http: false, log: false, op: { k: "validate", source: "src" } }),
  );
  const result = encodeResult(1, { k: "ok", v: [] }, "identity", "roles").bytes;
  const toServer = cat(job, result, result);
  for (let cut = 1; cut < toServer.length; cut++) {
    const s = createStreamReader("server-job");
    const got: string[] = [];
    for (const part of [toServer.subarray(0, cut), toServer.subarray(cut)]) {
      s.push(part.slice());
      got.push(...drain(s, (t) => t === 0xc1 && s.setPhase("server-result")));
    }
    assert.deepEqual(
      got,
      [job, result, result].map((b) => describeFrame(unframe(b))),
      "server cut at " + cut,
    );
  }
});
