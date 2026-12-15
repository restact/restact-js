// ADR 0042 slice X1b: seeded, bounded fuzzing of the message stream with the wire selectors behind it. Seeds 1 to 8,
// 500 cases a seed a direction, inputs at most 64 KiB; a failure replays from its seed and case number.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WIT_ARG_TYPES } from "../src/dispatch.ts";
import { createStreamReader, cutMessages, type StreamRead } from "../src/external/stream.ts";
import {
  type ExecutorHello,
  type ExternalJob,
  encodeExternalJob,
  encodeRefused,
  encodeServerHello,
  MAX_JOB_MS,
  REFUSED_REASONS,
  selectFromFront,
  selectFromServer,
} from "../src/external/wire.ts";
import { encodeCall, encodeDone, encodeLog, encodeResult } from "../src/process/frames.ts";
import type { RawFrame } from "../src/process/reader.ts";
import { WIT_RESULT_TYPES, WIT_TYPES } from "../src/wit.ts";
import {
  cat,
  genBytes,
  genString,
  genValue,
  plain,
  prng,
  type Rng,
  type Shape,
  splitRandom,
  unframe,
} from "./process-helpers.ts";

const types = WIT_TYPES as { [t: string]: Shape };
const okBytes = (e: { ok: boolean; bytes?: Uint8Array }): Uint8Array => {
  assert.ok(e.ok, "the encoder must accept this record");
  return e.bytes as Uint8Array;
};
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const CASES = 500;
const KINDS = ["frame", "more", "breach"];

const hexOf = (r: Rng, n: number) =>
  Array.from({ length: n }, () => r.pick([..."0123456789abcdef"])).join("");
function helloOf(r: Rng): ExecutorHello {
  return {
    wire: 1,
    runnerVersion: "0." + r.int(100) + "." + r.int(100),
    auth: "none",
    transport: r.pick(["unix", "loopback"] as const),
    pin: hexOf(r, 64),
    integrityDigest: hexOf(r, 64),
    memoryLimitBytes: 1 + r.int(2 ** 31),
    maxMemoryBytes: 1 + r.int(2 ** 31),
    maxComponentBytes: 1 + r.int(2 ** 24),
    maxOutputBytes: 67_108_850,
    containment: {
      preset: "bubblewrap",
      presetVersion: "0." + r.int(100) + ".0",
      reach: "test",
      uncontained: false,
      notContained: Array.from({ length: r.int(4) }, () => "n" + r.int(1000)),
    },
  } as ExecutorHello;
}
function jobOf(r: Rng): ExternalJob {
  return {
    http: r.bool(),
    log: r.bool(),
    ...(r.bool() ? { correlationId: "c" + hexOf(r, r.int(64)) } : {}),
    op: {
      k: "invoke",
      source: "s" + hexOf(r, r.int(200)),
      input: genBytes(r),
      ms: 1 + r.int(MAX_JOB_MS),
    },
  } as ExternalJob;
}
const fns = Object.entries(WIT_ARG_TYPES).flatMap(([i, f]) =>
  Object.keys(f).map((n) => [i, n] as const),
);

// One of the frames the server sends after its hello: a call, a log line or a done.
function childFrame(r: Rng): Uint8Array {
  const kind = r.int(3);
  if (kind === 0) {
    const [iface, fn] = r.pick(fns);
    const args = (
      (WIT_ARG_TYPES as Record<string, Record<string, readonly string[]>>)[iface] as Record<
        string,
        readonly string[]
      >
    )[fn] as readonly string[];
    return okBytes(
      encodeCall(
        1 + r.int(5),
        iface,
        fn,
        args.map((t) => genValue(types[t] as Shape, r)),
      ),
    );
  }
  if (kind === 1)
    return okBytes(encodeLog({ stream: r.pick(["log", "stderr"] as const), line: genString(r) }));
  return okBytes(encodeDone({ ok: true, value: genBytes(r) }, "bytes"));
}

// A byte flipped, a tail cut or a byte appended; or the frame whole.
function mutate(b: Uint8Array, r: Rng): Uint8Array {
  const m = r.int(3);
  if (m === 0) {
    const c = b.slice();
    c[r.int(c.length)] = r.int(256);
    return c;
  }
  if (m === 1) return b.slice(0, r.int(b.length));
  return cat(b, Uint8Array.of(r.int(256)));
}

for (const seed of SEEDS) {
  test(`X1b.10 server to front frames survive the stream and selectFromServer (seed ${seed}, ${CASES} cases)`, {
    timeout: 60_000,
  }, () => {
    const r = prng(seed);
    for (let n = 0; n < CASES; n++) {
      const label = `seed ${seed} case ${n}`;
      const hello = r.int(8) !== 0;
      const first = hello
        ? okBytes(encodeServerHello(helloOf(r)))
        : encodeRefused(r.pick(REFUSED_REASONS));
      const frames = [
        first,
        ...(hello ? Array.from({ length: r.int(5) }, () => childFrame(r)) : []),
      ];
      // At most one frame is damaged and nothing follows it, so every earlier frame must decode as built.
      const bad = r.bool() ? r.int(frames.length) : -1;
      const sent = (bad < 0 ? frames : frames.slice(0, bad + 1)).map((f, i) =>
        i === bad ? mutate(f, r) : f,
      );
      const stream = cat(...sent);
      assert.ok(stream.length <= 65_536, label + ": input over 64 KiB");
      const s = createStreamReader("front-hello");
      let at = 0;
      let stopped = false;
      const take = (k: StreamRead) => {
        assert.ok(KINDS.includes(k.k), label + ": unexpected kind " + k.k);
        if (k.k === "breach") stopped = true;
        if (k.k !== "frame") return;
        const want = frames[at];
        if (at !== bad) {
          assert.deepEqual(
            plain(selectFromServer(k.frame)),
            plain(selectFromServer(unframe(want as Uint8Array))),
            label + " frame " + at,
          );
        } else selectFromServer(k.frame); // a damaged frame may decode or breach, never throw
        if (at === 0 && hello) s.setPhase("front-call");
        at++;
      };
      for (const m of splitRandom(stream, r, 4096).flatMap((c) => cutMessages(c))) {
        if (stopped) break;
        s.push(m);
        for (let k = s.next(); !stopped; k = s.next()) {
          take(k);
          if (k.k !== "frame") break;
        }
      }
      if (!stopped) take(s.end());
      if (bad < 0) assert.equal(at, frames.length, label + ": an undamaged stream lost frames");
    }
  });

  test(`X1b.11 front to server frames survive the stream and selectFromFront (seed ${seed}, ${CASES} cases)`, {
    timeout: 60_000,
  }, () => {
    const r = prng(0x1000 + seed);
    const resultFns = Object.entries(
      WIT_RESULT_TYPES as Record<string, Record<string, string>>,
    ).flatMap(([i, f]) => Object.keys(f).map((n) => [i, n] as const));
    for (let n = 0; n < CASES; n++) {
      const label = `seed ${seed} case ${n}`;
      const job = jobOf(r);
      const results = Array.from({ length: r.int(4) }, (_, i) => {
        const [iface, fn] = r.pick(resultFns);
        const text = (WIT_RESULT_TYPES as Record<string, Record<string, string>>)[iface]?.[
          fn
        ] as string;
        const v = text === "void" ? undefined : genValue(types[text] as Shape, r);
        return {
          id: 1 + i,
          iface,
          fn,
          bytes: encodeResult(1 + i, { k: "ok", v }, iface, fn).bytes,
          v,
        };
      });
      const frames = [okBytes(encodeExternalJob(job)), ...results.map((x) => x.bytes)];
      const bad = r.bool() ? r.int(frames.length) : -1;
      const sent = (bad < 0 ? frames : frames.slice(0, bad + 1)).map((f, i) =>
        i === bad ? mutate(f, r) : f,
      );
      const stream = cat(...sent);
      if (stream.length > 65_536) continue; // a rare large generated value; the cap is on the input
      const s = createStreamReader("server-job");
      let at = 0;
      let stopped = false;
      const take = (k: StreamRead) => {
        assert.ok(KINDS.includes(k.k), label + ": unexpected kind " + k.k);
        if (k.k === "breach") stopped = true;
        if (k.k !== "frame") return;
        const expect =
          at === 0
            ? ({ k: "job" } as const)
            : {
                k: "result" as const,
                ...(results[at - 1] as { id: number; iface: string; fn: string }),
              };
        const got = selectFromFront(k.frame, expect);
        if (at !== bad) {
          assert.equal(got.k, at === 0 ? "job" : "result", label + " frame " + at);
          if (at === 0)
            assert.deepEqual(plain((got as { job: unknown }).job), plain(job), label + " job");
          else
            assert.deepEqual(
              plain((got as { reply: unknown }).reply),
              plain({ k: "ok", v: (results[at - 1] as { v: unknown }).v }),
              label + " result value",
            );
        }
        if (at === 0) s.setPhase("server-result");
        at++;
      };
      for (const m of splitRandom(stream, r, 4096).flatMap((c) => cutMessages(c))) {
        if (stopped) break;
        s.push(m);
        for (let k = s.next(); !stopped; k = s.next()) {
          take(k);
          if (k.k !== "frame") break;
        }
      }
      if (!stopped) take(s.end());
      if (bad < 0) assert.equal(at, frames.length, label + ": an undamaged stream lost frames");
    }
  });
}

// The 500-case tests above stay under 64 KiB, so cutMessages never cuts there. These few cases carry frames over 1 MiB,
// pushed in chunks that themselves exceed 1 MiB, and keep the run short by being few.
test("X1b.12 frames over 1 MiB come out of chunks over 1 MiB byte for byte (seed 12, 3 cases)", {
  timeout: 60_000,
}, () => {
  const r = prng(12);
  for (let n = 0; n < 3; n++) {
    const size = 1_500_000 + r.int(2_000_000);
    const body = new Uint8Array(size);
    for (let i = 0; i < size; i += 7) body[i] = r.int(256);
    const done = okBytes(encodeDone({ ok: true, value: body }, "bytes"));
    const hello = okBytes(encodeServerHello(helloOf(r)));
    const stream = cat(hello, done);
    const chunks = splitRandom(stream, r, 3_000_000);
    const messages = chunks.flatMap((c) => cutMessages(c));
    assert.ok(messages.length > chunks.length, "case " + n + ": cutMessages must have cut a chunk");
    const s = createStreamReader("front-hello");
    const got: StreamRead[] = [];
    for (const m of messages) {
      s.push(m);
      for (let k = s.next(); k.k === "frame"; k = s.next()) {
        got.push(k);
        if (got.length === 1) s.setPhase("front-call");
      }
    }
    assert.equal(got.length, 2, "case " + n);
    const frames = got.map((k) => (k as { frame: { body: Uint8Array } }).frame);
    assert.deepEqual(
      plain(selectFromServer(frames[1] as never)),
      plain(selectFromServer(unframe(done))),
      "case " + n,
    );
    assert.deepEqual(
      Buffer.from((frames[1] as { body: Uint8Array }).body),
      Buffer.from(unframe(done).body),
      "case " + n + " bytes",
    );
  }

  // The front's direction: a job with a large input, split the same way.
  for (let n = 0; n < 2; n++) {
    const job = jobOf(r);
    (job.op as { input: Uint8Array }).input = new Uint8Array(1_200_000 + r.int(1_000_000)).fill(
      n + 1,
    );
    const bytes = okBytes(encodeExternalJob(job));
    const chunks = splitRandom(bytes, r, 3_000_000);
    const messages = chunks.flatMap((c) => cutMessages(c));
    assert.ok(messages.length > chunks.length, "job " + n + ": cutMessages must have cut a chunk");
    const s = createStreamReader("server-job");
    for (const m of messages) s.push(m);
    const k = s.next();
    assert.equal(k.k, "frame", "job " + n);
    const got = selectFromFront((k as unknown as { frame: RawFrame }).frame, { k: "job" });
    assert.deepEqual(plain((got as { job: unknown }).job), plain(job), "job " + n);
  }
});
