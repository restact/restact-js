// Seeded, bounded fuzzing of the codec, the reader and the channels (ADR 0024 section 3).
// Each test states its seed and iteration count, so a failure replays. Generated frames stay under 4 KiB.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { createDispatch, WIT_ARG_TYPES } from "../src/dispatch.ts";
import { createChildChannel, createHostChannel } from "../src/process/channel.ts";
import {
  decodeFromChild,
  decodeFromHost,
  encodeCall,
  encodeDone,
  encodeHello,
  encodeJob,
  encodeLog,
  encodeResult,
  encodeStartError,
  type WireJob,
} from "../src/process/frames.ts";
import { createFrameReader } from "../src/process/reader.ts";
import { WIT_RESULT_TYPES, WIT_TYPES } from "../src/wit.ts";
import {
  cat,
  DIGEST,
  frameBytes,
  genBytes,
  genString,
  genValue,
  helloFrame,
  PIN,
  plain,
  prng,
  type Rng,
  raw,
  type Shape,
  splitRandom,
  strh,
  toHex,
  unframe,
} from "./process-helpers.ts";

type Res = Record<string, unknown>;
const types = WIT_TYPES as { [t: string]: Shape };
const out = (x: unknown) => x as Res;
const ok = (e: { ok: boolean; bytes?: Uint8Array; why?: string }): Uint8Array => {
  assert.equal(e.ok, true, "the encoder refused: " + e.why);
  return e.bytes as Uint8Array;
};
const fnsOf = (t: { [i: string]: { [f: string]: unknown } }) =>
  Object.entries(t).flatMap(([iface, fns]) => Object.keys(fns).map((fn) => [iface, fn] as const));
const argTypes = (iface: string, fn: string) =>
  (WIT_ARG_TYPES[iface] as { [f: string]: readonly string[] })[fn] as readonly string[];

// The result kinds each layer may return. A kind outside these sets is a codec bug.
const CODEC_BREACH = [
  "bad-frame",
  "bad-frame-type",
  "bad-utf8",
  "malformed",
  "bad-log-field",
  "bad-outcome",
];
const NOT_STARTED = [
  "protocol-version",
  "runner-pin",
  "integrity-digest",
  "gen-hash",
  "child-setup",
  "over-cap",
  ...CODEC_BREACH,
];
const VERDICTS = ["ignore", "breach", "log", "bridge", "done"];
const oneOf = (set: readonly string[], v: unknown, what: string) =>
  assert.ok(
    set.includes(v as string),
    what + ": " + JSON.stringify(v) + " is outside " + set.join(","),
  );

// Every object under a decoded value has a null prototype and the keys the generator wrote, in order.
function checkTree(actual: unknown, expected: unknown, path: string): void {
  if (expected instanceof Uint8Array || typeof expected !== "object" || expected === null) return;
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path + " is not an array");
    for (const [i, e] of (expected as unknown[]).entries())
      checkTree((actual as unknown[])[i], e, path + "[" + i + "]");
    return;
  }
  assert.equal(Object.getPrototypeOf(actual), null, path + " has a prototype");
  const defined = (o: object) => Object.keys(o).filter((k) => (o as Res)[k] !== undefined);
  assert.deepEqual(defined(actual as object), defined(expected), path + " keys");
  for (const k of defined(expected))
    checkTree((actual as Res)[k], (expected as Res)[k], path + "." + k);
}

// What to feed a channel: the bytes in random chunks, draining after each push.
function drainHost(ch: ReturnType<typeof createHostChannel>): Res[] {
  const got: Res[] = [];
  for (let i = 0; i < 16; i++) {
    const r = out(ch.next());
    got.push(r);
    if (r.k === "more" || r.k === "breach" || r.k === "not-started") break;
  }
  return got;
}

test("5.58 calls from random arguments survive the encoder, the reader in random chunks and the host channel (seed 0x5EED0511, 200 iterations a function)", () => {
  const r = prng(0x5eed0511);
  let count = 0;
  for (const [iface, fn] of fnsOf(WIT_ARG_TYPES)) {
    for (let i = 0; i < 200; i++) {
      const label = iface + "." + fn + " iteration " + i;
      const args = argTypes(iface, fn).map((t) => genValue(types[t] as Shape, r));
      const wire = ok(encodeCall(1, iface, fn, args));
      assert.ok(wire.length < 4096 + 64, label + ": frame over the 4 KiB the generator promises");

      // The reader alone cuts the same frame out of any chunking.
      const rd = createFrameReader();
      let frames = 0;
      for (const chunk of splitRandom(wire, r, 64)) {
        rd.push(chunk);
        for (let k = rd.next(); k.k === "frame"; k = rd.next()) frames++;
      }
      assert.equal(frames, 1, label + ": the reader found " + frames + " frames");

      const ch = createHostChannel({ pin: PIN, integrity: DIGEST });
      ch.push(helloFrame());
      assert.equal(out(ch.next()).k, "ready");
      const messages: Res[] = [];
      for (const chunk of splitRandom(wire, r, 64)) {
        ch.push(chunk);
        for (const x of drainHost(ch)) if (x.k === "message") messages.push(x);
      }
      assert.equal(messages.length, 1, label + ": " + messages.length + " messages");
      const m = messages[0]?.m as Res;
      assert.equal(Object.getPrototypeOf(m), null, label + ": the message has a prototype");
      assert.deepEqual([m.t, m.id, m.iface, m.fn], ["bridge", 1, iface, fn], label);
      assert.deepEqual(plain(m.args), plain(args), label);
      checkTree(m.args, args, label + " args");

      const d = createDispatch();
      d.begin("bytes");
      const v = d.accept(m, true);
      assert.equal(v.k, "bridge", label + ": " + inspect(v));
      count++;
    }
  }
  assert.ok(count >= 200, "no function was exercised");
});

test("5.59 random results survive encodeResult and the child channel in random chunks (seed 0x5EED0512, 200 iterations a function)", () => {
  const r = prng(0x5eed0512);
  const id = 41;
  let count = 0;
  for (const [iface, fn] of fnsOf(WIT_RESULT_TYPES)) {
    const text = (WIT_RESULT_TYPES as { [i: string]: { [f: string]: string } })[iface]?.[
      fn
    ] as string;
    for (let i = 0; i < 200; i++) {
      const label = iface + "." + fn + " iteration " + i;
      const v = text === "void" ? undefined : genValue(types[text] as Shape, r);
      const e = encodeResult(id, { k: "ok", v }, iface, fn);
      assert.equal(e.fellBack, null, label);
      const ch = createChildChannel();
      const expect = { k: "result", id, iface, fn } as const;
      let last: Res = { k: "more" };
      const chunks = splitRandom(e.bytes, r, 64);
      chunks.forEach((chunk, n) => {
        ch.push(chunk);
        last = out(ch.next(expect));
        if (n < chunks.length - 1)
          assert.deepEqual(last, { k: "more" }, label + ": early at chunk " + n);
      });
      assert.equal(
        last.k,
        "result",
        label + ": " + JSON.stringify(last, (_k, x) => (typeof x === "bigint" ? String(x) : x)),
      );
      const reply = last.reply as Res;
      assert.equal(reply.k, "ok", label);
      if (text !== "void") {
        assert.deepEqual(plain(reply.v), plain(v), label);
        checkTree(reply.v, v, label);
      }
      count++;
    }
  }
  assert.ok(count >= 200, "no function was exercised");
});

// Valid frames of every type, in both directions, for the mutation test.
function validFrame(r: Rng, dir: "child" | "host"): Uint8Array {
  if (dir === "child") {
    switch (r.int(5)) {
      case 0:
        return encodeHello({ version: 1, pid: r.int(2 ** 32), pin: PIN, integrity: DIGEST });
      case 1:
        return encodeStartError(r.pick(["integrity", "setup"] as const));
      case 2: {
        const [iface, fn] = r.pick(fnsOf(WIT_ARG_TYPES));
        const args = argTypes(iface, fn).map((t) => genValue(types[t] as Shape, r));
        return ok(encodeCall(1 + r.int(3), iface, fn, args));
      }
      case 3:
        return ok(
          encodeLog({
            stream: r.pick(["log", "stderr"] as const),
            ...(r.bool() ? { level: r.pick(["trace", "debug", "info", "warn", "error"]) } : {}),
            line: genString(r),
          }),
        );
      default: {
        const kind = r.int(4);
        if (kind === 0) return ok(encodeDone({ ok: true, value: undefined as never }, "none"));
        if (kind === 1) return ok(encodeDone({ ok: true, value: genBytes(r) }, "bytes"));
        if (kind === 2)
          return ok(
            encodeDone(
              {
                ok: true,
                value: {
                  artifactSha256: genString(r),
                  imports: [genString(r)],
                  functions: [genString(r), genString(r)],
                  artifact: genBytes(r),
                } as never,
              },
              "envelope",
            ),
          );
        return ok(
          encodeDone(
            { ok: false, error: { code: genString(r), message: genString(r), minted: r.bool() } },
            "bytes",
          ),
        );
      }
    }
  }
  if (r.bool()) {
    const job: WireJob = {
      kind: r.pick(["run", "validate"] as const),
      source: genString(r),
      http: r.bool(),
      log: r.bool(),
      ms: r.int(100000),
      ...(r.bool() ? { input: genBytes(r) } : {}),
      ...(r.bool() ? { heapBytes: r.int(2 ** 32) } : {}),
      ...(r.bool() ? { maxTicks: r.int(2 ** 32) } : {}),
      ...(r.bool()
        ? {
            wasm: {
              op: r.pick(["compile", "run"] as const),
              cap: r.int(2 ** 32),
              memoryCeiling: r.int(2 ** 32),
              bytes: genBytes(r),
              recompile: r.bool(),
              ...(r.bool()
                ? {
                    call: {
                      expectedSha256: genString(r),
                      fuel: r.int(2 ** 32),
                      memoryBytes: r.int(2 ** 32),
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
    return ok(encodeJob(job));
  }
  const [iface, fn] = r.pick(fnsOf(WIT_RESULT_TYPES));
  const text = (WIT_RESULT_TYPES as { [i: string]: { [f: string]: string } })[iface]?.[
    fn
  ] as string;
  const v = text === "void" ? undefined : genValue(types[text] as Shape, r);
  return encodeResult(1 + r.int(3), { k: "ok", v }, iface, fn).bytes;
}

function mutate(b: Uint8Array, r: Rng): Uint8Array {
  let cur = Array.from(b);
  const n = 1 + r.int(4);
  for (let i = 0; i < n && cur.length > 0; i++) {
    const at = r.int(cur.length);
    switch (r.int(4)) {
      case 0:
        cur[at] = (cur[at] as number) ^ (1 << r.int(8)); // a bit flip
        break;
      case 1:
        cur.splice(at, 0, r.int(256)); // an insert
        break;
      case 2:
        cur.splice(at, 1); // a delete
        break;
      default:
        cur = cur.slice(0, at); // a truncation
    }
  }
  return Uint8Array.from(cur);
}

// The same bytes through the reader with the decoders, and through a channel. Nothing throws, every result is in its
// fixed set, every message goes through dispatch, and the reader never holds more than it was given.
// A counter below zero means the reader's bookkeeping drifted.
const sane = (c: { buffered: number; allocated: number }, label: string): void =>
  assert.ok(
    c.buffered >= 0 && c.allocated >= 0,
    label + ": buffered " + c.buffered + ", allocated " + c.allocated,
  );
function exercise(
  bytes: Uint8Array,
  r: Rng,
  dir: "child" | "host",
  primed: boolean,
  label: string,
): void {
  const chunks = splitRandom(bytes, r, 64);
  const hostKinds = ["job", "result", "breach", "over-cap", "unexpected"];
  const childKinds = ["hello", "start-error", "message", "breach", "over-cap"];

  const rd = createFrameReader();
  let pushed = 0;
  const take = (x: Res) => {
    oneOf(["frame", "more", "over-cap", "breach"], x.k, label + " reader");
    if (x.k === "breach") assert.equal(x.why, "bad-frame", label);
    if (x.k !== "frame") return;
    const f = x.frame as { type: number; id: number; body: Uint8Array };
    if (dir === "child") {
      const d = out(decodeFromChild(f));
      oneOf(childKinds, d.k, label + " decodeFromChild");
      if (d.k === "breach") oneOf(CODEC_BREACH, d.why, label);
      if (d.k === "message") {
        const v = createDispatch();
        v.begin("bytes");
        oneOf(VERDICTS, v.accept(d.m, true).k, label + " dispatch");
      }
    } else {
      const expect =
        f.id % 2 === 0
          ? ({ k: "job" } as const)
          : ({ k: "result", id: f.id, iface: "object", fn: "get" } as const);
      oneOf(hostKinds, out(decodeFromHost(f, expect)).k, label + " decodeFromHost");
    }
  };
  for (const c of chunks) {
    rd.push(c);
    pushed += c.length;
    sane(rd, label + " reader after push");
    for (let i = 0; i < 8; i++) {
      const x = out(rd.next());
      take(x);
      sane(rd, label + " reader after next");
      if (x.k !== "frame") break;
    }
    assert.ok(
      rd.buffered <= pushed,
      label + ": buffered " + rd.buffered + " of " + pushed + " pushed",
    );
  }
  const end = out(rd.end());
  oneOf(["more", "breach", "over-cap", "frame"], end.k, label + " end");

  if (dir === "child") {
    const ch = createHostChannel({ pin: PIN, integrity: DIGEST });
    if (primed) {
      ch.push(helloFrame());
      assert.equal(out(ch.next()).k, "ready", label);
    }
    const d = createDispatch();
    d.begin("bytes");
    d.accept({ t: "ready" }, false);
    for (const c of chunks) {
      ch.push(c);
      sane(ch, label + " host channel after push");
      for (const x of drainHost(ch)) {
        sane(ch, label + " host channel after next");
        oneOf(["more", "ready", "not-started", "message", "breach"], x.k, label + " channel");
        if (x.k === "not-started") oneOf(NOT_STARTED, x.why, label);
        if (x.k === "breach") oneOf(CODEC_BREACH, x.why, label);
        if (x.k === "message") {
          oneOf(VERDICTS, d.accept(x.m, true).k, label + " dispatch");
        }
      }
    }
  } else {
    const ch = createChildChannel();
    const expect = primed
      ? ({ k: "job" } as const)
      : ({ k: "result", id: 1, iface: "object", fn: "get" } as const);
    for (const c of chunks) {
      ch.push(c);
      sane(ch, label + " child channel after push");
      for (let i = 0; i < 4; i++) {
        const x = out(ch.next(expect));
        sane(ch, label + " child channel after next");
        oneOf(["more", "job", "result", "fail"], x.k, label + " child channel");
        if (x.k === "fail") oneOf([...CODEC_BREACH, "over-cap", "unexpected"], x.why, label);
        if (x.k !== "job" && x.k !== "result") break;
      }
    }
  }
}

test("5.60 a mutated valid frame in random chunks never throws and stays in the fixed result sets (seed 0x5EED0513, 5,000 iterations)", () => {
  const r = prng(0x5eed0513);
  for (let i = 0; i < 5000; i++) {
    const dir = r.bool() ? "child" : "host";
    const valid = validFrame(r, dir);
    // One in four is the unmutated frame, so the fuzz keeps a control that must get through.
    const bytes = r.int(4) === 0 ? valid : mutate(valid, r);
    exercise(
      bytes,
      r,
      dir,
      r.bool(),
      "iteration " + i + " (" + dir + ", " + toHex(bytes.slice(0, 24)) + ")",
    );
  }
});

test("5.61 random bytes before and after a valid hello never throw and stay in the fixed result sets (seed 0x5EED0514, 2,000 buffers)", () => {
  const r = prng(0x5eed0514);
  const tags = [0x01, 0x02, 0x03, 0x04, 0x05, 0x81, 0x82];
  for (let i = 0; i < 2000; i++) {
    const b = new Uint8Array(1 + r.int(512));
    for (let k = 0; k < b.length; k++) b[k] = r.int(256);
    // Every other buffer gets a true length and a known tag, so the body is what is random. The first four random
    // bytes alone would almost always be an over-cap length.
    if (i % 2 === 1 && b.length >= 9) {
      new DataView(b.buffer).setUint32(0, b.length - 4, true);
      if (r.int(10) < 7) b[4] = r.pick(tags);
    }
    for (const primed of [false, true])
      exercise(
        b,
        r,
        "child",
        primed,
        "buffer " + i + " primed " + primed + " " + toHex(b.slice(0, 24)),
      );
  }
});

test("5.62 only the table's own interface and function names decode; every other name is malformed and Object.prototype is unchanged (seed 0x5EED0515, 2,000 iterations)", () => {
  const r = prng(0x5eed0515);
  const protoNames = Object.getOwnPropertyNames(Object.prototype);
  const before = protoNames.join(",");
  const ifaces = Object.keys(WIT_ARG_TYPES);
  const allFns = [...new Set(ifaces.flatMap((i) => Object.keys(WIT_ARG_TYPES[i] as object)))];
  const nul = String.fromCharCode(0);
  const twist = (s: string): string => {
    switch (r.int(5)) {
      case 0:
        return s.toUpperCase();
      case 1:
        return s.charAt(0).toUpperCase() + s.slice(1);
      case 2:
        return s + " ";
      case 3:
        return " " + s;
      default:
        return s + nul;
    }
  };
  const name = (pool: string[]) => {
    switch (r.int(3)) {
      case 0:
        return r.pick(pool);
      case 1:
        return r.pick(protoNames);
      default:
        return twist(r.pick(pool));
    }
  };
  let valid = 0;
  for (let i = 0; i < 2000; i++) {
    // Bias the pairs toward the table so valid pairs are common.
    const iface = r.int(3) === 0 ? name(ifaces) : r.pick(ifaces);
    const fn =
      r.int(3) === 0
        ? name(allFns)
        : r.pick(Object.keys(WIT_ARG_TYPES[iface] ?? {}).concat(allFns));
    const inTable =
      Object.hasOwn(WIT_ARG_TYPES, iface) && Object.hasOwn(WIT_ARG_TYPES[iface] as object, fn);
    const label = "iteration " + i + " " + JSON.stringify([iface, fn]);
    if (inTable) {
      const args = argTypes(iface, fn).map((t) => genValue(types[t] as Shape, r));
      const d = out(decodeFromChild(unframe(ok(encodeCall(1, iface, fn, args)))));
      assert.equal(d.k, "message", label + ": " + inspect(d));
      assert.deepEqual([(d.m as Res).iface, (d.m as Res).fn], [iface, fn], label);
      valid++;
    } else {
      // No argument bytes follow: the names are refused before any argument could be read.
      const d = out(decodeFromChild(raw(0x03, 1, strh(iface) + strh(fn) + "00")));
      assert.deepEqual(plain(d), { k: "breach", why: "malformed" }, label);
    }
  }
  assert.ok(
    valid > 100,
    "too few table names were drawn (" + valid + ") for the control to mean anything",
  );
  assert.equal(Object.getOwnPropertyNames(Object.prototype).join(","), before);
  assert.equal(Object.keys(Object.prototype).length, 0);
  assert.equal(({} as Res).polluted, undefined);
});

test("5.63 splitting a stream at random boundaries gives the frame sequence pushing it whole gives (seed 0x5EED0516, 500 streams)", () => {
  const r = prng(0x5eed0516);
  const drain = (rd: ReturnType<typeof createFrameReader>) => {
    const got: string[] = [];
    for (let i = 0; i < 64; i++) {
      const x = out(rd.next());
      if (x.k !== "frame") {
        assert.equal(x.k, "more");
        break;
      }
      const f = x.frame as { type: number; id: number; body: Uint8Array };
      got.push(f.type + ":" + f.id + ":" + toHex(f.body));
    }
    return got;
  };
  for (let i = 0; i < 500; i++) {
    // Frames of any type and body: the reader cuts frames and decodes nothing.
    const frames = Array.from({ length: 1 + r.int(8) }, () => {
      const body = genBytes(r);
      return frameBytes(r.int(256), r.int(2 ** 32), toHex(body));
    });
    const stream = cat(...frames);
    const whole = createFrameReader();
    whole.push(stream);
    const want = drain(whole);
    assert.equal(want.length, frames.length, "stream " + i + ": the whole push lost frames");

    const split = createFrameReader();
    const got: string[] = [];
    const chunks = splitRandom(stream, r, 97);
    for (const c of chunks) {
      split.push(c);
      sane(split, "stream " + i + " after push");
      got.push(...drain(split));
      sane(split, "stream " + i + " after drain");
    }
    assert.deepEqual(got, want, "stream " + i);
    // A caller that pushes every chunk before it drains (streams here are far under the cap) gets the same frames.
    const late = createFrameReader();
    for (const c of chunks) late.push(c);
    assert.deepEqual(
      drain(late),
      want,
      "stream " + i + ", every chunk pushed before the first next()",
    );
    // Pushes with 0 to 2 next() calls between them reach the tail's compaction, which whole pushes and full drains
    // skip. The stream is 300 small frames, about 9 KiB, so the tail compacts and grows many times.
    const bigFrames = Array.from({ length: 300 }, () =>
      frameBytes(r.int(256), r.int(2 ** 32), toHex(genBytes(r).slice(0, r.int(40)))),
    );
    const big = cat(...bigFrames);
    const bigWhole = createFrameReader();
    bigWhole.push(big);
    const bigWant: string[] = [];
    for (let n = 0; n < bigFrames.length; n++) {
      const x = out(bigWhole.next());
      assert.equal(x.k, "frame", "stream " + i + ": the whole big push lost frame " + n);
      const f = x.frame as { type: number; id: number; body: Uint8Array };
      bigWant.push(f.type + ":" + f.id + ":" + toHex(f.body));
    }
    const mixed = createFrameReader();
    const seen: string[] = [];
    const take1 = () => {
      const x = out(mixed.next());
      sane(mixed, "stream " + i + " mixed after next");
      if (x.k !== "frame") return false;
      const f = x.frame as { type: number; id: number; body: Uint8Array };
      seen.push(f.type + ":" + f.id + ":" + toHex(f.body));
      return true;
    };
    for (const c of splitRandom(big, r, 97)) {
      mixed.push(c);
      sane(mixed, "stream " + i + " mixed after push");
      for (let n = r.int(3); n > 0 && take1(); n--);
    }
    while (take1());
    assert.deepEqual(seen, bigWant, "stream " + i + ", pushes mixed with 0 to 2 next() calls");
    assert.deepEqual(
      out(split.end()),
      { k: "more" },
      "stream " + i + ": a whole stream leaves nothing held",
    );
  }
});
