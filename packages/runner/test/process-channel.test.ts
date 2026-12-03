// The host and child channels in src/process/channel.ts (ADR 0024 section 3, the interface note's sections 3 and 5):
// hello and pin handling, messages through dispatch, and what a channel holds after a terminal result. Every byte is
// hand-built from the layout. Messages the host channel yields go through
// dispatch.accept, the way a message from a child reaches the scheduler.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDispatch, type Verdict } from "../src/dispatch.ts";
import { createChildChannel, createHostChannel } from "../src/process/channel.ts";
import { MAX_LIST_ITEMS, OVER_CAP_TEXT } from "../src/process/frames.ts";
import {
  cat,
  DIGEST,
  doneBytes,
  frameBytes,
  getCall,
  helloFrame,
  hex,
  hostResultHex,
  logFrame,
  PIN,
  plain,
  strh,
  toHex,
  u32h,
} from "./process-helpers.ts";

type Res = Record<string, unknown>;
const res = (x: unknown) => plain(x) as Res;
const host = () => createHostChannel({ pin: PIN, integrity: DIGEST });
const more = { k: "more" };
// A channel that has taken a valid hello.
function ready() {
  const ch = host();
  ch.push(helloFrame());
  assert.deepEqual(res(ch.next()), { k: "ready", pid: 1234 });
  return ch;
}
// A dispatch that has taken the child's ready and been handed a job.
function withJob() {
  const d = createDispatch();
  d.begin("bytes");
  assert.equal(d.accept({ t: "ready" }, false).k, "ignore");
  return d;
}
const messageOf = (r: unknown): Res => {
  const x = res(r);
  assert.equal(x.k, "message", "expected a message, got " + JSON.stringify(x));
  return (r as { m: Res }).m;
};
const kindOf = (v: Verdict) => ({ k: v.k, why: (v as { why?: string }).why });
const lengthOnly = (len: number) => hex(u32h(len));

test("5.49 a hello with the host's version, pin and digest is ready, and the call, log and done after it are messages dispatch accepts", () => {
  const ch = host();
  ch.push(helloFrame({ pid: 4321 }));
  assert.deepEqual(res(ch.next()), { k: "ready", pid: 4321 });
  assert.deepEqual(res(ch.next()), more);

  const d = withJob();
  ch.push(getCall("a", 1));
  const call = ch.next();
  const v1 = d.accept(messageOf(call), true);
  assert.equal(v1.k, "bridge", JSON.stringify(v1));
  if (v1.k === "bridge")
    assert.deepEqual([v1.id, v1.iface, v1.fn, v1.args], [1, "object", "get", ["a"]]);
  // The host answers, so the log and the outcome are legal next.
  const sent = ch.reply(1, { k: "ok", v: undefined });
  assert.equal(sent.fellBack, null);
  d.replied({ k: "ok", v: undefined }, "object", "get");

  ch.push(logFrame("hello log"));
  const v2 = d.accept(messageOf(ch.next()), true);
  assert.equal(v2.k, "log");
  // Dispatch escapes each line once, so the host sees it quoted.
  if (v2.k === "log") assert.equal(v2.entry.line, JSON.stringify("hello log"));

  ch.push(doneBytes([5, 6]));
  const v3 = d.accept(messageOf(ch.next()), true);
  assert.equal(v3.k, "done");
  if (v3.k === "done") {
    assert.equal(v3.stray, false);
    assert.deepEqual(plain(v3.outcome), { ok: true, value: new Uint8Array([5, 6]) });
  }
  assert.deepEqual(res(ch.next()), more);
});

test("5.50 a hello whose version, pin or digest differs is not-started with the matching reason", () => {
  const cases: [string, Uint8Array, string][] = [
    ["version", helloFrame({ version: 2 }), "protocol-version"],
    ["pin", helloFrame({ pin: "pin-2" }), "runner-pin"],
    ["digest", helloFrame({ integrity: "cd".repeat(32) }), "integrity-digest"],
    // The version decides first, so a host never reads a layout it may not know.
    [
      "version with an unknown layout",
      frameBytes(0x01, 0, u32h(9) + "ffffffff7f"),
      "protocol-version",
    ],
  ];
  for (const [name, bytes, why] of cases) {
    const ch = host();
    ch.push(bytes);
    assert.deepEqual(res(ch.next()), { k: "not-started", why }, name);
  }
});

test("5.51 an error frame first, with reason integrity or setup, is not-started gen-hash or child-setup", () => {
  for (const [reason, why] of [
    ["00", "gen-hash"],
    ["01", "child-setup"],
  ] as const) {
    const ch = host();
    ch.push(frameBytes(0x02, 0, reason));
    assert.deepEqual(res(ch.next()), { k: "not-started", why }, "reason " + reason);
  }
});

test("5.52 a log, call or done first is not-started bad-frame-type; a second hello or an error after the hello is a breach", () => {
  const firsts: [string, Uint8Array][] = [
    ["log", logFrame()],
    ["call", getCall()],
    ["done", doneBytes()],
    ["a frame of the host's direction", frameBytes(0x81, 0, "")],
  ];
  for (const [name, bytes] of firsts) {
    const ch = host();
    ch.push(bytes);
    assert.deepEqual(res(ch.next()), { k: "not-started", why: "bad-frame-type" }, name);
  }
  const later: [string, Uint8Array][] = [
    ["a second hello", helloFrame()],
    ["an error", frameBytes(0x02, 0, "01")],
  ];
  for (const [name, bytes] of later) {
    const ch = ready();
    ch.push(bytes);
    assert.deepEqual(res(ch.next()), { k: "breach", why: "bad-frame-type" }, name);
  }
});

test("5.53 a codec breach before the hello is not-started with its kind, and over-cap is not-started over-cap", () => {
  const cases: [string, Uint8Array, string][] = [
    ["a hello with a non-zero id", helloFrame({ id: 1 }), "bad-frame"],
    [
      "a hello whose pin is not UTF-8",
      frameBytes(0x01, 0, u32h(1) + u32h(1) + "02000000 c080" + strh(DIGEST)),
      "bad-utf8",
    ],
    ["a hello cut short", frameBytes(0x01, 0, u32h(1) + u32h(1) + strh(PIN)), "bad-frame"],
    [
      "a hello with a byte left over",
      frameBytes(0x01, 0, u32h(1) + u32h(1) + strh(PIN) + strh(DIGEST) + "00"),
      "bad-frame",
    ],
    ["an error frame with reason 5", frameBytes(0x02, 0, "05"), "bad-frame"],
    ["an error frame with a non-zero id", frameBytes(0x02, 3, "00"), "bad-frame"],
    ["a length below 5", cat(lengthOnly(3), new Uint8Array(16)), "bad-frame"],
    ["an unknown tag", frameBytes(0x00, 0, ""), "bad-frame-type"],
    ["a declared length over the cap", lengthOnly(67_108_861), "over-cap"],
    ["a declared length of 0xFFFFFFFF", lengthOnly(0xffffffff), "over-cap"],
  ];
  for (const [name, bytes, why] of cases) {
    const ch = host();
    ch.push(bytes);
    assert.deepEqual(res(ch.next()), { k: "not-started", why }, name);
  }
});

test("5.54 over-cap after the hello is one memory-limit done message and nothing after, and dispatch takes it by its state", () => {
  const overCap = lengthOnly(67_108_861);
  const want = {
    t: "done",
    outcome: { ok: false, error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true } },
    stray: false,
  };
  const fresh = () => {
    const ch = ready();
    ch.push(cat(overCap, new Uint8Array(16)));
    return ch;
  };
  const ch = fresh();
  assert.deepEqual(plain(messageOf(ch.next())), want);
  // Nothing follows it, however many times the caller asks or pushes.
  for (let i = 0; i < 3; i++) {
    ch.push(logFrame("after"));
    const again = res(ch.next());
    assert.notEqual(again.k, "message", "a second message after the over-cap done");
    assert.notEqual(again.k, "ready");
  }

  // With a job and no request outstanding: done, memory-limit, minted.
  const v = withJob().accept(messageOf(fresh().next()), true);
  assert.equal(v.k, "done", JSON.stringify(kindOf(v)));
  if (v.k === "done" && !v.outcome.ok) {
    assert.equal(v.outcome.error.code, "memory-limit");
    assert.equal(v.outcome.error.minted, true);
  } else assert.fail("expected a failed outcome, got " + JSON.stringify(kindOf(v)));

  // With a request outstanding: the message is a breach, and the executor is destroyed.
  const d = withJob();
  const c = ready();
  c.push(getCall());
  assert.equal(d.accept(messageOf(c.next()), true).k, "bridge");
  c.push(cat(overCap, new Uint8Array(16)));
  assert.deepEqual(kindOf(d.accept(messageOf(c.next()), true)), {
    k: "breach",
    why: "message-while-outstanding",
  });

  // Idle: no job.
  const idle = createDispatch();
  idle.accept({ t: "ready" }, false);
  assert.deepEqual(kindOf(idle.accept(messageOf(fresh().next()), false)), {
    k: "breach",
    why: "idle-message",
  });
});

test("5.54b more list items than the channel carries is the same memory-limit done message", () => {
  // llm.complete(connector, no system, messages, no model, no max tokens, no temperature), with one more empty
  // message than the item limit. Each message is two empty strings, 8 bytes.
  const n = MAX_LIST_ITEMS + 1;
  const messages = new Uint8Array(4 + n * 8);
  new DataView(messages.buffer).setUint32(0, n, true);
  const body = cat(hex(strh("llm") + strh("complete") + strh("c") + "00"), messages, hex("000000"));
  const ch = ready();
  ch.push(cat(hex(u32h(5 + body.length) + "03" + u32h(1)), body));
  assert.deepEqual(plain(messageOf(ch.next())), {
    t: "done",
    outcome: { ok: false, error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true } },
    stray: false,
  });
});

test("5.55 reply encodes by the function of the last call decoded, and any other id writes the host frame", () => {
  const hostFrame = (id: number) => toHex(hex(hostResultHex(id)));
  const ch = ready();
  // Before any call there is nothing to answer.
  let r = ch.reply(1, { k: "ok", v: { tag: "text", val: "v" } });
  assert.equal(r.fellBack, "no-call");
  assert.equal(toHex(r.bytes), hostFrame(1));

  ch.push(getCall("a", 1));
  assert.equal(res(ch.next()).k, "message");
  r = ch.reply(1, { k: "ok", v: { tag: "text", val: "v" } });
  assert.equal(r.fellBack, null);
  assert.equal(
    toHex(r.bytes),
    toHex(frameBytes(0x82, 1, "00" + "01" + "00" + strh("v"))),
    "object.get result",
  );
  r = ch.reply(1, { k: "unsupported" });
  assert.equal(toHex(r.bytes), toHex(frameBytes(0x82, 1, "02")));

  // Another id is not the last call's.
  r = ch.reply(2, { k: "ok", v: { tag: "text", val: "v" } });
  assert.equal(r.fellBack, "no-call");
  assert.equal(toHex(r.bytes), hostFrame(2));

  // The last call decides the type: identity.roles is a list of strings, not object.get's option.
  ch.push(frameBytes(0x03, 2, strh("identity") + strh("roles")));
  assert.equal(res(ch.next()).k, "message");
  r = ch.reply(2, { k: "ok", v: ["a", "b"] });
  assert.equal(r.fellBack, null);
  assert.equal(
    toHex(r.bytes),
    toHex(frameBytes(0x82, 2, "00" + u32h(2) + strh("a") + strh("b"))),
    "identity.roles result",
  );
  // The earlier call's id no longer matches.
  r = ch.reply(1, { k: "ok", v: ["a"] });
  assert.equal(r.fellBack, "no-call");
  assert.equal(toHex(r.bytes), hostFrame(1));
});

test("5.56 the child channel returns the reply it waits for, and anything else is unexpected", () => {
  const iface = "object";
  const fn = "get";
  const result = (id: number) => frameBytes(0x82, id, "00" + "01" + "00" + strh("v"));
  const expect = { k: "result", id: 7, iface, fn } as const;

  const ok = createChildChannel();
  ok.push(result(7));
  assert.deepEqual(res(ok.next(expect)), {
    k: "result",
    reply: { k: "ok", v: { tag: "text", val: "v" } },
  });

  const nothing = createChildChannel();
  assert.deepEqual(res(nothing.next(expect)), more);

  const otherId = createChildChannel();
  otherId.push(result(8));
  assert.deepEqual(res(otherId.next(expect)), { k: "fail", why: "unexpected" });

  const job = frameBytes(
    0x81,
    0,
    "00" + strh("x") + "00" + "00" + "00" + "00" + "0000000000000000" + "00" + "00",
  );
  const wrongKind = createChildChannel();
  wrongKind.push(job);
  assert.deepEqual(res(wrongKind.next(expect)), { k: "fail", why: "unexpected" });

  const jobOk = createChildChannel();
  jobOk.push(job);
  assert.deepEqual(res(jobOk.next({ k: "job" })), {
    k: "job",
    job: { kind: "run", source: "x", http: false, log: false, ms: 0 },
  });

  const resultForJob = createChildChannel();
  resultForJob.push(result(7));
  assert.deepEqual(res(resultForJob.next({ k: "job" })), { k: "fail", why: "unexpected" });
});

test("5.57 the 65th log after a hello and a job is dispatch's log-flood: the channel adds no count of its own", () => {
  const ch = ready();
  const d = withJob();
  for (let i = 1; i <= 65; i++) {
    ch.push(logFrame("line " + i));
    const v = d.accept(messageOf(ch.next()), true);
    if (i <= 64) assert.equal(v.k, "log", "log " + i);
    else assert.deepEqual(kindOf(v), { k: "breach", why: "log-flood" });
  }
});

// 5.68 and 5.69: a session that has faulted or been capped holds nothing more. The bytes pushed afterwards are valid
// frames (a hostile child keeps writing well-formed log frames), so only a channel that closes its reader and drops
// later pushes reports 0 for both counts. Fixed count: 64 frames of about 8 KiB, built before the pushes.
const CHUNKS = 64;
const CHUNK = 8 * 1024;
const validFrames = () => Array.from({ length: CHUNKS }, () => logFrame("x".repeat(CHUNK - 16)));

test("5.68 the host channel holds nothing pushed after a pin mismatch, a bad-utf8 breach or an over-cap done, and next repeats its result", () => {
  const overItems = () => {
    const n = MAX_LIST_ITEMS + 1;
    const messages = new Uint8Array(4 + n * 8);
    new DataView(messages.buffer).setUint32(0, n, true);
    const body = cat(
      hex(strh("llm") + strh("complete") + strh("c") + "00"),
      messages,
      hex("000000"),
    );
    return cat(hex(u32h(5 + body.length) + "03" + u32h(1)), body);
  };
  const cases: [string, () => ReturnType<typeof host>, Uint8Array, Res][] = [
    [
      "a hello with the wrong pin",
      host,
      helloFrame({ pin: "pin-2" }),
      { k: "not-started", why: "runner-pin" },
    ],
    [
      "a log line that is not UTF-8, after the hello",
      ready,
      frameBytes(0x04, 0, "00" + "00" + "02000000 c080"),
      { k: "breach", why: "bad-utf8" },
    ],
    // After the done message nothing more is a message; the channel reports more.
    ["more list items than the channel carries", ready, overItems(), more],
  ];
  // Every case runs, so one failure does not hide the others.
  const problems: string[] = [];
  for (const [name, make, bytes, terminal] of cases) {
    const ch = make();
    ch.push(bytes);
    const first = ch.next();
    if (terminal.k !== "more") assert.deepEqual(res(first), terminal, name);
    else assert.equal(res(first).k, "message", name + ": the done message");
    for (const c of validFrames()) ch.push(c);
    if (ch.buffered !== 0) problems.push(name + ": buffered is " + ch.buffered);
    if (ch.allocated !== 0) problems.push(name + ": allocated is " + ch.allocated);
    for (let i = 0; i < 3; i++) assert.deepEqual(res(ch.next()), terminal, name + ", repeat " + i);
  }
  assert.deepEqual(
    problems,
    [],
    "valid frames pushed after the terminal result were kept (" + CHUNKS * CHUNK + " bytes each)",
  );
});

test("5.69 the child channel holds nothing pushed after an unexpected frame, and next repeats it", () => {
  const ch = createChildChannel();
  ch.push(frameBytes(0x82, 8, "00" + "01" + "00" + strh("v")));
  const want = { k: "fail", why: "unexpected" };
  assert.deepEqual(res(ch.next({ k: "result", id: 7, iface: "object", fn: "get" })), want);
  for (const c of validFrames()) ch.push(c);
  assert.equal(ch.buffered, 0, "the child channel holds nothing after the fault");
  assert.equal(ch.allocated, 0, "the child channel owns no buffer after the fault");
  for (let i = 0; i < 3; i++) assert.deepEqual(res(ch.next({ k: "job" })), want, "repeat " + i);
});

test("5.70 reply never throws: a throwing getter or a revoked proxy is the host frame, and an id that is not a u32 is written as 0", () => {
  const ch = ready();
  ch.push(getCall("a", 1));
  assert.equal(res(ch.next()).k, "message");
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const values: [string, unknown][] = [
    [
      "a getter that throws",
      {
        get tag(): string {
          throw new Error("boom");
        },
      },
    ],
    ["a revoked proxy", revoked.proxy],
  ];
  for (const [name, v] of values) {
    let r: ReturnType<typeof ch.reply> | undefined;
    assert.doesNotThrow(() => {
      r = ch.reply(1, { k: "ok", v });
    }, name);
    assert.equal(r?.fellBack, "type", name);
    assert.equal(toHex(r?.bytes as Uint8Array), toHex(hex(hostResultHex(1))), name);
  }
  // An id the channel has not seen is "no-call", and it is written as 0.
  for (const id of [-1, 2 ** 32]) {
    let r: ReturnType<typeof ch.reply> | undefined;
    assert.doesNotThrow(() => {
      r = ch.reply(id, { k: "ok", v: { tag: "text", val: "v" } });
    }, "id " + id);
    assert.equal(r?.fellBack, "no-call", "id " + id);
    assert.equal(toHex(r?.bytes as Uint8Array), toHex(hex(hostResultHex(0))), "id " + id);
  }
});

// 5.90 and 5.91: the channels report the reader's live counts. A 300-byte frame is pushed 100 bytes first, so the
// counts must show a partial frame, then fall back to the idle figure once the frame is out.
const KiB = 1024;
const liveBounds = (who: string, c: { buffered: number; allocated: number }, held: number) => {
  assert.equal(c.buffered, held, who + ": buffered");
  assert.ok(
    c.allocated >= held,
    who + ": allocated " + c.allocated + " is below the " + held + " bytes held",
  );
  assert.ok(
    c.allocated <= 9 + 4 * KiB + 200,
    who + ": allocated " + c.allocated + " is over its bound",
  );
};

test("5.90 the host channel's buffered and allocated count a partial frame, then return to idle", () => {
  const ch = ready();
  const frame = logFrame("x".repeat(285));
  assert.equal(frame.length, 300, "the fixture is 300 bytes");
  ch.push(frame.slice(0, 100));
  liveBounds("after 100 bytes", ch, 100);
  assert.deepEqual(res(ch.next()), more);
  liveBounds("after next with a partial frame", ch, 100);
  ch.push(frame.slice(100));
  assert.equal(res(ch.next()).k, "message");
  assert.deepEqual(res(ch.next()), more);
  assert.equal(ch.buffered, 0, "buffered after the frame");
  assert.ok(ch.allocated <= 9, "allocated " + ch.allocated + " after the frame");
});

test("5.91 the child channel's buffered and allocated count a partial result frame, then return to idle", () => {
  const ch = createChildChannel();
  const expect = { k: "result", id: 7, iface: "object", fn: "get" } as const;
  const frame = frameBytes(0x82, 7, "00" + "01" + "00" + strh("x".repeat(284)));
  assert.equal(frame.length, 300, "the fixture is 300 bytes");
  ch.push(frame.slice(0, 100));
  liveBounds("after 100 bytes", ch, 100);
  assert.deepEqual(res(ch.next(expect)), more);
  liveBounds("after next with a partial frame", ch, 100);
  ch.push(frame.slice(100));
  assert.equal(res(ch.next(expect)).k, "result");
  assert.equal(ch.buffered, 0, "buffered after the frame");
  assert.ok(ch.allocated <= 9, "allocated " + ch.allocated + " after the frame");
});

test("5.92 a log frame followed by a length of 3 in one push keeps buffered non-negative from ready to the breach", () => {
  const ch = ready();
  const sane = (where: string) => {
    assert.ok(ch.buffered >= 0, where + ": buffered is " + ch.buffered);
    assert.ok(ch.allocated >= 0, where + ": allocated is " + ch.allocated);
  };
  ch.push(cat(logFrame("one"), lengthOnly(3)));
  sane("after the push");
  assert.equal(res(ch.next()).k, "message");
  sane("after the message");
  assert.equal(res(ch.next()).k, "breach");
  sane("after the breach");
  assert.equal(ch.buffered, 0, "buffered after the breach");
  assert.ok(ch.allocated <= 9, "allocated " + ch.allocated + " after the breach");
});
