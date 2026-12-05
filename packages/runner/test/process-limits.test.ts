// The channel limits of the process executor (ADR 0023: no internal seam weakens the proof). A limit may only lower
// what an entry point defaults to; a value raised above it, NaN, Infinity, a fraction or a negative is a programming
// error and throws a RangeError naming the field, before any reader exists. Zero is allowed: it only refuses more.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createChildChannel,
  createHostChannel,
  createProofChannel,
} from "../src/process/channel.ts";
import {
  decodeFromChild,
  decodeFromHost,
  decodeReport,
  encodeCall,
  encodeDone,
  encodeJob,
  encodeLog,
  encodeProbe,
  encodeReport,
  encodeResult,
  type Limits,
  MAX_FRAME_BYTES,
  MAX_LIST_ITEMS,
  PROOF_MAX_FRAME_BYTES,
} from "../src/process/frames.ts";
import { createFrameReader, type RawFrame } from "../src/process/reader.ts";
import { DIGEST, helloFrame, PIN } from "./process-helpers.ts";

type Field = "maxFrameBytes" | "maxItems";
type Entry = {
  name: string;
  // The call under test; it must not throw for a good Limits.
  run: (l: Limits) => unknown;
  // Each field the entry point takes, with its cap (undefined: no cap, only integer and sign checks).
  caps: Partial<Record<Field, number | undefined>>;
};

const raw: RawFrame = { type: 0x04, id: 0, body: new Uint8Array(0) };
const job = { kind: "run", source: "", http: false, log: false, ms: 1 } as const;
const id = { pin: PIN, integrity: DIGEST };

const entries: Entry[] = [
  {
    name: "createHostChannel",
    run: (l) => createHostChannel({ ...id, ...l }),
    caps: { maxFrameBytes: MAX_FRAME_BYTES, maxItems: MAX_LIST_ITEMS },
  },
  {
    name: "createProofChannel",
    run: (l) => createProofChannel({ ...id, ...l }),
    caps: { maxFrameBytes: PROOF_MAX_FRAME_BYTES, maxItems: MAX_LIST_ITEMS },
  },
  {
    name: "createChildChannel",
    run: (l) => createChildChannel(l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES, maxItems: undefined },
  },
  {
    name: "createFrameReader",
    run: (l) => createFrameReader(l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeLog",
    run: (l) => encodeLog({ stream: "log", line: "x" }, l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeDone",
    run: (l) => encodeDone({ ok: true, value: undefined }, "none", l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeProbe",
    run: (l) => encodeProbe({ k: "ping" }, l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeReport",
    run: (l) => encodeReport({ k: "pong", heldBytes: 0 }, l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeCall",
    run: (l) => encodeCall(1, "x", "y", [], l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  {
    name: "encodeResult",
    run: (l) => encodeResult(1, { k: "host" }, "", "", l),
    caps: { maxFrameBytes: MAX_FRAME_BYTES },
  },
  { name: "encodeJob", run: (l) => encodeJob(job, l), caps: { maxFrameBytes: MAX_FRAME_BYTES } },
  {
    name: "decodeFromChild",
    run: (l) => decodeFromChild(raw, l),
    caps: { maxItems: MAX_LIST_ITEMS },
  },
  {
    name: "decodeFromHost",
    run: (l) => decodeFromHost(raw, { k: "first" }, l),
    caps: { maxItems: undefined },
  },
  {
    name: "decodeReport",
    run: (l) => decodeReport(raw, "pong", l),
    caps: { maxItems: MAX_LIST_ITEMS },
  },
];

const rangeError = (field: string) => ({ name: "RangeError", message: new RegExp(field) });

for (const e of entries) {
  for (const [field, cap] of Object.entries(e.caps) as [Field, number | undefined][]) {
    const bad: [string, number][] = [
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a fraction", 1.5],
      ["a negative", -1],
      ["an unsafe integer", 2 ** 53],
    ];
    if (cap !== undefined) bad.push(["the default plus one", cap + 1]);
    for (const [label, v] of bad)
      test(`${e.name} throws a RangeError naming ${field} for ${label}`, () => {
        assert.throws(() => e.run({ [field]: v }), rangeError(field));
      });

    test(`${e.name} accepts ${field} at its default, lowered and zero`, () => {
      if (cap !== undefined) e.run({ [field]: cap });
      e.run({ [field]: 1024 });
      e.run({ [field]: 0 });
      e.run({});
    });
  }
}

test("createProofChannel refuses a maxFrameBytes of PROOF_MAX_FRAME_BYTES + 1", () => {
  assert.throws(
    () => createProofChannel({ ...id, maxFrameBytes: PROOF_MAX_FRAME_BYTES + 1 }),
    rangeError("maxFrameBytes"),
  );
});

test("a channel's bad limit throws at construction, before any push", () => {
  assert.throws(() => createHostChannel({ ...id, maxFrameBytes: Number.NaN }), RangeError);
  assert.throws(() => createChildChannel({ maxItems: -1 }), RangeError);
});

test("a lowered maxFrameBytes still caps the host channel: a hello over 16 bytes is over-cap", () => {
  const ch = createHostChannel({ ...id, maxFrameBytes: 16 });
  ch.push(helloFrame());
  assert.deepEqual({ ...(ch.next() as object) }, { k: "not-started", why: "over-cap" });
});

test("a lowered maxFrameBytes still caps the reader: a declared length of 100 is over-cap", () => {
  const r = createFrameReader({ maxFrameBytes: 16 });
  r.push(new Uint8Array([100, 0, 0, 0]));
  assert.equal(r.next().k, "over-cap");
});

test("a zero maxFrameBytes refuses every frame on the reader", () => {
  const r = createFrameReader({ maxFrameBytes: 0 });
  r.push(new Uint8Array([5, 0, 0, 0]));
  assert.equal(r.next().k, "over-cap");
});
test("a lowered maxFrameBytes still caps the host channel: a hello over 16 bytes is over-cap", () => {
  const ch = createHostChannel({ ...id, maxFrameBytes: 16 });
  ch.push(helloFrame());
  assert.deepEqual({ ...(ch.next() as object) }, { k: "not-started", why: "over-cap" });
});

test("a lowered maxFrameBytes still caps the reader: a declared length of 100 is over-cap", () => {
  const r = createFrameReader({ maxFrameBytes: 16 });
  r.push(new Uint8Array([100, 0, 0, 0]));
  assert.equal(r.next().k, "over-cap");
});

test("a zero maxFrameBytes refuses every frame on the reader", () => {
  const r = createFrameReader({ maxFrameBytes: 0 });
  r.push(new Uint8Array([5, 0, 0, 0]));
  assert.equal(r.next().k, "over-cap");
});

test("a child channel reads its limits once: later changes to the caller's object do nothing", () => {
  const l: Limits = { maxFrameBytes: 1024, maxItems: 8 };
  const ch = createChildChannel(l);
  l.maxFrameBytes = Number.NaN;
  l.maxItems = Number.POSITIVE_INFINITY;
  assert.doesNotThrow(() => {
    ch.next({ k: "first" });
  });
  ch.push(new Uint8Array([0xd0, 0x07, 0, 0]));
  assert.deepEqual({ ...(ch.next({ k: "first" }) as object) }, { k: "fail", why: "over-cap" });
});

test("a child channel decodes a frame under the original caps after its limits object is changed", () => {
  const l: Limits = { maxFrameBytes: 1024, maxItems: 8 };
  const ch = createChildChannel(l);
  const enc = encodeJob(job);
  assert.ok(enc.ok);
  l.maxItems = Number.NaN;
  ch.push(enc.bytes);
  assert.equal(ch.next({ k: "first" }).k, "job");
});

test("a host channel reads its limits once: later changes to the caller's object do nothing", () => {
  const o = { ...id, maxFrameBytes: 1024, maxItems: 8 };
  const ch = createHostChannel(o);
  o.maxFrameBytes = Number.NaN;
  o.maxItems = Number.NaN;
  ch.push(helloFrame());
  assert.doesNotThrow(() => ch.next());
  ch.push(new Uint8Array([0xd0, 0x07, 0, 0]));
  assert.equal((ch.next() as { k: string }).k, "message");
});
