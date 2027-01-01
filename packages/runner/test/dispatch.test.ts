// ADR 0023 section 3, the import bridge and the host's re-checks of what an executor sends (slice 2, unit B2). The
// scheduler runs on a fake executor and fake time, so no thread starts. See dispatch-helpers.ts for the assumed
// surface of src/dispatch.ts and the raw message shapes.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { GCProfiler } from "node:v8";
import { createDispatch } from "../src/dispatch.ts";
import { RUNNER_CODES } from "../src/runner.ts";
import { escapeAndCut } from "../src/stubs.ts";
import { WASM_CODES } from "../src/wasm.ts";
import { timeLeft } from "./bridge-serve-cases.ts";
import {
  assertBreach,
  bridgeMsg,
  code,
  doneMsg,
  type Entry,
  errOut,
  hold,
  loadDispatch,
  logMsg,
  makeRig,
  okOut,
  pv,
  type Rig,
  type Sig,
  spy,
  witSignatures,
} from "./dispatch-helpers.ts";
import { flush } from "./scheduler-helpers.ts";

const outcomeOf = (w: { value?: unknown }) =>
  w.value as { ok: boolean; error?: Record<string, unknown> } | undefined;

// 0. The module exists and its table matches jco's typings.
test("dispatch: src/dispatch.ts exports an argument table that matches jco's typings", async () => {
  const { WIT_ARG_TYPES } = await loadDispatch();
  const sigs = witSignatures();
  const want: Record<string, Record<string, readonly string[]>> = {};
  for (const s of sigs) {
    want[s.iface] ??= {};
    (want[s.iface] as Record<string, readonly string[]>)[s.fn] = s.params;
  }
  assert.deepEqual(WIT_ARG_TYPES, want, "the table drifted from gen/ typings");
  const { pluginFunctions } = await import("../src/load.ts");
  const names = Object.fromEntries(
    Object.entries(pluginFunctions).map(([i, fns]) => [i, [...fns].sort()]),
  );
  const have = Object.fromEntries(
    Object.entries(WIT_ARG_TYPES).map(([i, fns]) => [i, Object.keys(fns).sort()]),
  );
  assert.deepEqual(have, names, "the table and pluginFunctions name different functions");
});

// 1. Ids and the one-call-at-a-time rule.
test("dispatch: ids count up by one across jobs on one executor, and a repeated id is a wrong-id breach", async () => {
  const r = await makeRig();
  const h = { object: { get: () => pv() } };
  const a = await r.call({ correlationId: "a", imports: h });
  a.exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
  assert.equal(a.exec.replies.length, 1, "the first request was not answered");
  a.exec.post(doneMsg(okOut()));
  await flush();
  const b = await r.call({ correlationId: "b", imports: h });
  assert.equal(b.exec, a.exec, "the executor was not reused: the test proved nothing");
  b.exec.post(bridgeMsg(2, "object", "get", ["k"]));
  await flush();
  assert.equal(b.exec.replies.length, 2, "id 2 on the same executor was refused");
  assert.equal(b.exec.replies[1]?.id, 2);
  b.exec.post(doneMsg(okOut()));
  await flush();
  assert.equal(code(b.w.value), "ok");
  assert.deepEqual(r.breaches(), []);
  const c = await r.call({ correlationId: "c", imports: h });
  c.exec.post(bridgeMsg(2, "object", "get", ["k"])); // the id was used already
  await flush();
  assert.equal(code(c.w.value), "host-error");
  assert.equal(c.exec.replies.length, 2, "a repeated id was answered");
  assertBreach(r, "wrong-id", c.exec, "c");
  await r.finish();
});

for (const id of [2, 0, -1, 1.5, "1", undefined, null, Number.NaN]) {
  test(
    "dispatch: a first request with id " + String(id) + " destroys the executor (wrong-id)",
    async () => {
      const r = await makeRig();
      const s = spy();
      const { w, exec } = await r.call({ correlationId: "w1", imports: { object: { get: s.fn } } });
      exec.post(bridgeMsg(id, "object", "get", ["k"]));
      await flush();
      assert.equal(s.calls.length, 0, "the import ran for a wrong id");
      assert.equal(code(w.value), "host-error");
      assertBreach(r, "wrong-id", exec, "w1");
      await r.finish();
    },
  );
}

const second: [string, unknown][] = [
  ["a second bridge request", bridgeMsg(2, "object", "get", ["k"])],
  ["a log line", logMsg("log", "info", "late")],
  ["the outcome itself", doneMsg(okOut())],
];
for (const [what, msg] of second) {
  test("dispatch: " + what + " over an outstanding request destroys the executor", async () => {
    const r = await makeRig();
    const h = hold();
    const { w, exec } = await r.call({ correlationId: "o1", imports: h.imports });
    exec.post(bridgeMsg(1, "object", "get", ["k"]));
    await flush();
    exec.post(msg);
    await flush();
    assert.equal(code(w.value), "host-error", "the call finished instead of failing closed");
    assertBreach(r, "message-while-outstanding", exec, "o1");
    h.release(); // the import settles after the kill: there is no executor to reply to
    await flush();
    assert.equal(exec.replies.length, 0, "a reply went to a destroyed executor");
    assert.equal(r.logs.length, 0, "the log line of a destroyed executor reached the sink");
    await r.finish();
  });
}

for (const [what, msg] of [
  ["a bridge request", bridgeMsg(2, "object", "get", ["k"])],
  ["a log line", logMsg("log", "info", "x")],
  ["an outcome", doneMsg(okOut())],
] as [string, unknown][]) {
  test(
    "dispatch: " + what + " from an idle executor destroys it, and the next call gets a fresh one",
    async () => {
      const r = await makeRig();
      const s = spy();
      const a = await r.call({ correlationId: "i1", imports: { object: { get: s.fn } } });
      a.exec.post(doneMsg(okOut()));
      await flush();
      assert.equal(code(a.w.value), "ok");
      a.exec.post(msg);
      await flush();
      const b = r.breaches();
      assert.equal(b.length, 1, "expected one protocol-breach, got " + JSON.stringify(r.events));
      assert.equal(b[0]?.classification, "idle-message");
      assert.equal(b[0]?.security, true);
      assert.equal(a.exec.endCalls, 1, "the idle executor was not destroyed");
      assert.equal(s.calls.length, 0);
      assert.equal(r.logs.length, 0);
      const n = await r.call({ correlationId: "i2" });
      assert.notEqual(n.exec, a.exec);
      n.exec.post(doneMsg(okOut()));
      await flush();
      assert.equal(code(n.w.value), "ok");
      await r.finish();
    },
  );
}

// A ready is accepted once, as the executor's first message. Later it is a message like any other.
test("dispatch: a ready as the executor's first message is accepted", async () => {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "r0" });
  exec.post({ t: "ready" });
  await flush();
  assert.deepEqual(r.breaches(), [], "the first ready was refused");
  exec.post(doneMsg(okOut()));
  await flush();
  assert.equal(code(w.value), "ok");
  await r.finish();
});

test("dispatch: a ready over an outstanding request destroys the executor", async () => {
  const r = await makeRig();
  const h = hold();
  const { w, exec } = await r.call({ correlationId: "r1", imports: h.imports });
  exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
  exec.post({ t: "ready" });
  await flush();
  assert.equal(code(w.value), "host-error", "the call finished instead of failing closed");
  assertBreach(r, "message-while-outstanding", exec, "r1");
  h.release();
  await flush();
  assert.equal(exec.replies.length, 0, "a reply went to a destroyed executor");
  await r.finish();
});

test("dispatch: a ready from an idle executor destroys it", async () => {
  const r = await makeRig();
  const a = await r.call({ correlationId: "r2" });
  a.exec.post(doneMsg(okOut()));
  await flush();
  assert.equal(code(a.w.value), "ok");
  a.exec.post({ t: "ready" });
  await flush();
  const b = r.breaches();
  assert.equal(b.length, 1, "expected one protocol-breach, got " + JSON.stringify(r.events));
  assert.equal(b[0]?.classification, "idle-message");
  assert.equal(a.exec.endCalls, 1, "the idle executor was not destroyed");
  await r.finish();
});

test("dispatch: a reply left unread when a job ends destroys the executor; the finished call keeps its outcome", async () => {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "u1" });
  exec.post(doneMsg(okOut("kept"), true));
  await flush();
  assert.equal(code(w.value), "ok", "a finished call lost its outcome");
  assertBreach(r, "unread-reply", exec, "u1");
  await r.finish();
});

test("dispatch: a failed outcome with a reply left unread is kept as well", async () => {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "u2" });
  exec.post(doneMsg(errOut("trap", "boom"), true));
  await flush();
  assert.equal(code(w.value), "trap");
  assertBreach(r, "unread-reply", exec, "u2");
  await r.finish();
});

// The default sink prints a security event even when a subscriber is set (ADR 0023 section 5).
for (const subscribed of [true, false]) {
  test(
    "dispatch: a protocol-breach is printed by the default sink " +
      (subscribed ? "with" : "without") +
      " a subscriber",
    async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        const r = await makeRig({ onEvent: subscribed ? () => {} : null });
        const { exec } = await r.call({ correlationId: "p1" });
        exec.post(bridgeMsg(5, "object", "get", []));
        await flush();
        const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
        assert.ok(
          lines.includes("restact: protocol-breach slot=0 correlation=p1 classification=wrong-id"),
          "no default-sink line for the breach, got " + JSON.stringify(lines),
        );
        await r.finish();
      } finally {
        warn.mock.restore();
      }
    },
  );
}

// 2. Lookup, arguments and what is dispatched.
const lookups: [string, string][] = [
  ["object", "toString"],
  ["object", "constructor"],
  ["object", "__proto__"],
  ["object", "hasOwnProperty"],
  ["object", "extra"],
  ["constructor", "name"],
  ["__proto__", "get"],
  ["toString", "call"],
  ["host", "log"],
];
for (const [iface, fn] of lookups) {
  test(
    "dispatch: " + iface + "." + fn + " is never looked up on the embedder's object",
    async () => {
      const r = await makeRig();
      const s = spy();
      const o = { get: s.fn, extra: s.fn, toString: s.fn, hasOwnProperty: s.fn, log: s.fn };
      const { exec } = await r.call({
        imports: { object: o, constructor: o, toString: o, host: o } as never,
      });
      exec.post(bridgeMsg(1, iface, fn, []));
      await flush();
      assert.equal(s.calls.length, 0, "a name outside the WIT was dispatched");
      assert.ok(
        exec.replies.every((x) => (x.r as { k?: string }).k !== "ok"),
        "the executor was given a value for a name outside the WIT",
      );
      await r.finish();
    },
  );
}

// #939: host is in the table for apiRoot alone, so the host.log refusal above is about the function, not the interface.
test("dispatch: host.apiRoot is served with no argument, one argument is malformed, and request.apiRoot is outside the WIT", async () => {
  const sig: Sig = { iface: "host", fn: "apiRoot", params: [] };
  const served = await tryCall(sig, []);
  assert.deepEqual(served.s.calls, [[]]);
  assert.equal(served.r.breaches().length, 0);
  assert.equal(served.exec.replies[0]?.id, 1);
  await served.r.finish();
  for (const [bad, args] of [
    [sig, ["x"]],
    [{ ...sig, iface: "request" }, []],
  ] as [Sig, unknown[]][]) {
    const { r, s, exec } = await tryCall(bad, args);
    assert.equal(s.calls.length, 0, `${bad.iface}.apiRoot(${args}) was dispatched`);
    assert.ok(exec.replies.every((x) => (x.r as { k?: string }).k !== "ok"));
    await r.finish();
  }
});

test("dispatch: a call is served from its own imports object, never another call's", async () => {
  const r = await makeRig();
  const mine = spy();
  const a = await r.call({ imports: { object: { get: mine.fn } } });
  a.exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
  assert.equal(
    mine.calls.length,
    1,
    "the first call's import did not run: the test proved nothing",
  );
  a.exec.post(doneMsg(okOut()));
  await flush();
  const b = await r.call({ imports: {} });
  assert.equal(b.exec, a.exec);
  b.exec.post(bridgeMsg(2, "object", "get", ["k"]));
  await flush();
  assert.equal(mine.calls.length, 1, "a later call reached the earlier call's import");
  assert.ok(b.exec.replies.every((x) => x.id !== 2 || (x.r as { k?: string }).k !== "ok"));
  await r.finish();
});

const sampleOf = (t: string): unknown => {
  switch (t) {
    case "string":
    case "string | undefined":
      return "s";
    case "number":
      return 3;
    case "boolean":
      return true;
    case "Uint8Array":
      return new Uint8Array([1, 2, 3]);
    case "PropertyValue":
    case "PropertyValue | undefined":
      return pv();
    case "[string, string] | undefined":
      return ["a", "b"];
    case "QueryCursor | undefined":
      return { orderValue: "o", path: "p" };
    case "CallLimits":
      return { fuel: 5n, wallMs: 100 };
    case "Array<string>":
      return ["a"];
    case "CompletionRequest":
      return { connector: "c", messages: [{ role: "user", content: "hi" }] };
  }
  throw new Error("no sample for the WIT type " + t + ": extend sampleOf");
};
const wrongOf = (t: string): unknown => {
  if (t.startsWith("string")) return 123;
  if (t === "number") return "3";
  if (t === "boolean") return "true";
  if (t === "Uint8Array") return "bytes";
  if (t.startsWith("[string")) return "ab";
  if (t.startsWith("QueryCursor")) return 5;
  return "nope";
};
const show = (v: unknown) =>
  JSON.stringify(v, (_k, x) =>
    x instanceof Uint8Array
      ? { u8: [...x] }
      : typeof x === "bigint"
        ? `${x}n`
        : x === undefined
          ? null
          : x,
  );

async function tryCall(sig: Sig, args: unknown[]) {
  const r = await makeRig();
  const s = spy();
  const { w, exec } = await r.call({
    correlationId: "t1",
    imports: { [sig.iface]: { [sig.fn]: s.fn } },
  });
  exec.post(bridgeMsg(1, sig.iface, sig.fn, args));
  await flush();
  return { r, s, w, exec };
}

test("dispatch: every WIT function is served with well-typed arguments", async () => {
  const bad: string[] = [];
  for (const sig of witSignatures()) {
    const args = sig.params.map(sampleOf);
    const { r, s, exec } = await tryCall(sig, args);
    const got = s.calls[0];
    // compose's last argument is the host's remainingMs, compared in its own test.
    const gotShown = got && sig.iface === "compose" ? show(got.slice(0, args.length)) : show(got);
    if (!got || gotShown !== show(args) || r.breaches().length !== 0 || exec.replies[0]?.id !== 1)
      bad.push(sig.iface + "." + sig.fn);
    await r.finish();
  }
  assert.deepEqual(bad, [], "served wrongly or refused");
});

test("dispatch: a wrong argument type or count is a malformed breach and the import is not called", async () => {
  const bad: string[] = [];
  for (const sig of witSignatures()) {
    const good = sig.params.map(sampleOf);
    const variants: [string, unknown[]][] = [];
    sig.params.forEach((t, i) => {
      variants.push([
        "arg " + i + " of the wrong type",
        good.map((v, j) => (j === i ? wrongOf(t) : v)),
      ]);
    });
    // compose may be sent a third argument by an executor: see the remainingMs test.
    if (sig.iface !== "compose") variants.push(["one argument too many", [...good, 0]]);
    const last = sig.params[sig.params.length - 1];
    if (last !== undefined && !last.includes("undefined"))
      variants.push(["one argument short", good.slice(0, -1)]);
    for (const [what, args] of variants) {
      const { r, s, w, exec } = await tryCall(sig, args);
      const b = r.breaches();
      const okShape =
        s.calls.length === 0 &&
        b.length === 1 &&
        b[0]?.classification === "malformed" &&
        b[0]?.security === true &&
        b[0]?.correlationId === "t1" &&
        exec.endCalls === 1 &&
        code(w.value) === "host-error";
      if (!okShape) bad.push(sig.iface + "." + sig.fn + ": " + what);
      await r.finish();
    }
  }
  assert.deepEqual(bad.slice(0, 8), [], bad.length + " cases were not refused as malformed");
});

const badRecords: [string, string, string, unknown[]][] = [
  ["a record without its val", "object", "set", ["n", { tag: "text" }]],
  ["a record with an unknown tag", "object", "set", ["n", { tag: "nope", val: "x" }]],
  ["a record with a non-string val", "object", "set", ["n", { tag: "json", val: 5 }]],
  ["an array where a record is expected", "object", "set", ["n", ["text", "v"]]],
  ["a null record", "object", "set", ["n", null]],
  ["a completion without its connector", "llm", "complete", [{ messages: [] }]],
  [
    "a completion whose messages are not an array",
    "llm",
    "complete",
    [{ connector: "c", messages: "m" }],
  ],
  [
    "a completion with a message missing its role",
    "llm",
    "complete",
    [{ connector: "c", messages: [{ content: "x" }] }],
  ],
  [
    "a query predicate of three strings",
    "object",
    "query",
    ["p", undefined, false, ["a", "b", "c"], 1, undefined],
  ],
  [
    "a query predicate that is array-like",
    "object",
    "query",
    ["p", undefined, false, { 0: "a", 1: "b", length: 2 }, 1, undefined],
  ],
  [
    "a query cursor without its path",
    "object",
    "query",
    ["p", undefined, false, undefined, 1, { orderValue: "o" }],
  ],
];
for (const [what, iface, fn, args] of badRecords) {
  test("dispatch: " + what + " is a malformed breach", async () => {
    const { r, s, w, exec } = await tryCall({ iface, fn, params: [] }, args);
    assert.equal(s.calls.length, 0);
    assertBreach(r, "malformed", exec, "t1");
    assert.equal(code(w.value), "host-error");
    await r.finish();
  });
}

test("dispatch: nothing is dispatched once the call's time is spent", async () => {
  const r = await makeRig();
  const s = spy();
  const { exec } = await r.call({ deadlineMs: 1000, imports: { object: { get: s.fn } } });
  r.clock.t = 1000; // the time is spent; the call's own timer has not run yet
  exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
  assert.equal(s.calls.length, 0, "an import ran past the limit");
  await r.finish();
});

test("dispatch: nothing is dispatched after a log failure, and the call ends host-error", async () => {
  const r = await makeRig({
    sink: () => {
      throw new Error("sink bug");
    },
  });
  const s = spy();
  const { w, exec } = await r.call({ imports: { object: { get: s.fn } } });
  exec.post(logMsg("log", "info", "x"));
  await flush();
  exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
  assert.equal(s.calls.length, 0, "an import ran after onLog failed");
  exec.post(doneMsg(okOut()));
  await flush();
  assert.equal(code(w.value), "host-error");
  await r.finish();
});

test("dispatch: compose gets remainingMs from the host's clock", async () => {
  const r = await makeRig();
  const s = spy(new Uint8Array(0));
  const { exec } = await r.call({ deadlineMs: 5000, imports: { compose: { invoke: s.fn } } });
  r.clock.t = 1200;
  exec.post(bridgeMsg(1, "compose", "invoke", ["child", new Uint8Array(1)]));
  await flush();
  assert.equal(s.calls.length, 1, "compose.invoke was not called");
  assert.deepEqual(timeLeft(s.calls[0]?.[2]), { remainingMs: 3800 });
  await r.finish();
});

test("dispatch: a remainingMs an executor sends is not the one the import sees", async () => {
  const r = await makeRig();
  const s = spy(new Uint8Array(0));
  const { exec } = await r.call({ deadlineMs: 5000, imports: { compose: { invoke: s.fn } } });
  exec.post(
    bridgeMsg(1, "compose", "invoke", ["child", new Uint8Array(1), { remainingMs: 999_999 }]),
  );
  await flush();
  // Either reading of the ADR holds: the extra argument is a malformed breach, or it is replaced by the host's.
  const seen = (s.calls[0]?.[2] as { remainingMs?: number } | undefined)?.remainingMs;
  assert.ok(
    seen === undefined || seen === 5000,
    "the executor's remainingMs reached the import: " + seen,
  );
  await r.finish();
});

// 3. Log lines from an executor.
const sink = async () => {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "l1" });
  return { r, w, exec };
};
// A raw control or format character; a loop, since the linter reads a control range in a regex as a typo.
const hasControl = (s: string) =>
  [...s].some((ch) => {
    const cp = ch.codePointAt(0) as number;
    return (
      cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || cp === 0x202e
    );
  });

test("dispatch: a raw log line is escaped once by the host", async () => {
  const { r, exec } = await sink();
  const raw = 'say "hi"\nnext\\path';
  exec.post(logMsg("log", "info", raw));
  await flush();
  assert.equal(r.logs.length, 1);
  assert.equal(r.logs[0]?.line, escapeAndCut(raw).line);
  assert.equal(r.logs[0]?.line, JSON.stringify(raw), "the line was escaped twice or not at all");
  assert.equal(r.logs[0]?.truncated, false);
  assert.equal(r.logs[0]?.stream, "log");
  assert.equal(r.logs[0]?.level, "info");
  await r.finish();
});

for (const n of [4100, 10_000]) {
  test(
    "dispatch: a raw line of " + n + " characters is cut by the host and marked truncated",
    async () => {
      const { r, exec } = await sink();
      exec.post(logMsg("log", "warn", "a".repeat(n)));
      await flush();
      const e = r.logs[0] as Entry;
      assert.equal(e.truncated, true);
      assert.ok(new TextEncoder().encode(e.line).length <= 4096, "the line is over 4 KiB");
      assert.ok(e.line.startsWith('"') && e.line.endsWith('"'));
      await r.finish();
    },
  );
}

test("dispatch: raw control and format characters arrive escaped", async () => {
  const { r, exec } = await sink();
  const raw = "a\x1b[2J\x9b\u{2028}\u{202e}b\x7f";
  exec.post(logMsg("stderr", undefined, raw));
  await flush();
  const e = r.logs[0] as Entry;
  assert.equal(e.line, escapeAndCut(raw).line);
  assert.ok(!hasControl(e.line), "a raw control character reached the sink");
  assert.equal(e.stream, "stderr");
  await r.finish();
});

for (const level of ["trace", "debug", "info", "warn", "error"]) {
  test("dispatch: WIT level " + level + " is accepted", async () => {
    const { r, exec } = await sink();
    exec.post(logMsg("log", level, "x"));
    await flush();
    assert.equal(r.logs[0]?.level, level);
    assert.deepEqual(r.breaches(), []);
    await r.finish();
  });
}

test("dispatch: 64 lines a call are taken, and a 65th is a log-flood breach", async () => {
  const { r, w, exec } = await sink();
  for (let i = 0; i < 64; i++) exec.post(logMsg("log", "info", "line " + i));
  await flush();
  assert.equal(r.logs.length, 64);
  assert.deepEqual(r.breaches(), []);
  exec.post(logMsg("log", "info", "line 64"));
  await flush();
  assert.equal(r.logs.length, 64, "the 65th line reached the sink");
  assert.equal(code(w.value), "host-error");
  assertBreach(r, "log-flood", exec, "l1");
  await r.finish();
});

test("dispatch: the 64-line budget is per call", async () => {
  const r = await makeRig();
  for (const id of ["m1", "m2"]) {
    const { w, exec } = await r.call({ correlationId: id });
    for (let i = 0; i < 64; i++) exec.post(logMsg("log", "info", "x"));
    exec.post(doneMsg(okOut()));
    await flush();
    assert.equal(code(w.value), "ok");
  }
  assert.equal(r.logs.length, 128);
  assert.deepEqual(r.breaches(), []);
  await r.finish();
});

const badFields: [string, unknown, unknown][] = [
  ["stream stdout", "stdout", "info"],
  ["stream of the wrong type", 5, "info"],
  ["a missing stream", undefined, "info"],
  ["stream __proto__", "__proto__", "info"],
  ["level fatal", "log", "fatal"],
  ["level INFO", "log", "INFO"],
  ["an empty level", "log", ""],
  ["a level of the wrong type", "log", 5],
  ["level __proto__", "log", "__proto__"],
];
for (const [what, stream, level] of badFields) {
  test("dispatch: " + what + " is a bad-log-field breach", async () => {
    const { r, w, exec } = await sink();
    exec.post(logMsg(stream, level, "x"));
    await flush();
    assert.equal(r.logs.length, 0, "a line with a bad field reached the sink");
    assert.equal(code(w.value), "host-error");
    assertBreach(r, "bad-log-field", exec, "l1");
    await r.finish();
  });
}

for (const [what, e] of [
  ["a null entry", null],
  ["a string entry", "x"],
  ["a line that is not a string", { stream: "log", level: "info", line: 5 }],
] as [string, unknown][]) {
  test("dispatch: " + what + " is a breach", async () => {
    const { r, w, exec } = await sink();
    exec.post({ t: "log", e });
    await flush();
    assert.equal(r.logs.length, 0);
    assert.equal(code(w.value), "host-error");
    const b = r.breaches();
    assert.equal(b.length, 1);
    // The ADR names no class for a malformed entry; the note allows either.
    assert.ok(["malformed", "bad-log-field"].includes(b[0]?.classification ?? ""));
    assert.equal(exec.endCalls, 1);
    await r.finish();
  });
}

// 4. Decoded values.
test("dispatch: a record from an executor is rebuilt from the table's keys with a null prototype", async () => {
  const r = await makeRig();
  const s = spy();
  const { exec } = await r.call({ imports: { object: { set: s.fn } } });
  const hostile = JSON.parse('{"tag":"text","val":"v","extra":1,"__proto__":{"polluted":true}}');
  assert.ok(Object.hasOwn(hostile, "__proto__"), "the fixture did not make an own __proto__ key");
  exec.post(bridgeMsg(1, "object", "set", ["n", hostile]));
  await flush();
  const got = s.calls[0]?.[1] as Record<string, unknown> | undefined;
  assert.ok(got, "object.set was not called");
  assert.equal(Object.getPrototypeOf(got), null);
  assert.deepEqual(Object.keys(got).sort(), ["tag", "val"]);
  assert.equal(Object.hasOwn(got, "__proto__"), false);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  await r.finish();
});

test("dispatch: nested records and arrays are rebuilt too", async () => {
  const r = await makeRig();
  const s = spy({ text: "t", stopReason: "s", model: "m", usage: {} });
  const { exec } = await r.call({ imports: { llm: { complete: s.fn } } });
  const msg = JSON.parse('{"role":"user","content":"hi","extra":1,"__proto__":{"x":1}}');
  exec.post(
    bridgeMsg(1, "llm", "complete", [
      { connector: "c", messages: [msg], extra: true, system: "sys" },
    ]),
  );
  await flush();
  const req = s.calls[0]?.[0] as { messages?: unknown[] } & Record<string, unknown>;
  assert.ok(req, "llm.complete was not called");
  assert.equal(Object.getPrototypeOf(req), null);
  assert.ok(!("extra" in req));
  assert.equal(req.connector, "c");
  assert.equal(req.system, "sys");
  assert.ok(Array.isArray(req.messages));
  const m0 = req.messages[0] as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(m0), null);
  assert.deepEqual(Object.keys(m0).sort(), ["content", "role"]);
  await r.finish();
});

// 5. Outcomes.
type Prep = (r: Rig, exec: { post(m: unknown): void }) => Promise<void>;
async function outcome(
  claim: unknown,
  prep?: Prep,
  imports?: Record<string, Record<string, unknown>>,
) {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "q1", imports });
  await prep?.(r, exec);
  exec.post(doneMsg(claim));
  await flush();
  return { w, exec, r, o: outcomeOf(w) };
}

const malformed: [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["a number", 5],
  ["a string", "ok"],
  ["an empty object", {}],
  ["ok as a string", { ok: "yes", value: new Uint8Array(1) }],
  ["ok without a value", { ok: true }],
  ["a value that is not bytes", { ok: true, value: "text" }],
  ["a failure without an error", { ok: false }],
  ["a null error", { ok: false, error: null }],
  ["a code that is not a string", { ok: false, error: { code: 5, message: "m", minted: true } }],
  [
    "a message that is not a string",
    { ok: false, error: { code: "trap", message: 5, minted: true } },
  ],
  [
    "a minted that is not a boolean",
    { ok: false, error: { code: "trap", message: "m", minted: "yes" } },
  ],
];
for (const [what, claim] of malformed) {
  test(
    "dispatch: an outcome that is " + what + " is a bad-outcome breach and the call is host-error",
    async () => {
      const { r, exec, o } = await outcome(claim);
      assert.equal(o?.ok, false);
      assert.equal(o?.error?.code, "host-error");
      assertBreach(r, "bad-outcome", exec, "q1");
      await r.finish();
    },
  );
}

for (const c of ["trap", "invalid-verb-response"]) {
  test("dispatch: a minted " + c + " detail is cut just past 4 KiB and escaped", async () => {
    const long = await outcome(errOut(c, "x".repeat(10_000) + "\n\x1b[31m"));
    const m = String(long.o?.error?.message);
    const n = new TextEncoder().encode(m).length;
    assert.ok(n >= 4000 && n <= 4200, "the detail is " + n + " bytes");
    assert.ok(!hasControl(m), "a raw control character reached the outcome");
    const short = await outcome(errOut(c, "line1\nline2\x1b[0m\u{202e}"));
    const s = String(short.o?.error?.message);
    assert.ok(s.includes("line1") && s.includes("line2"));
    assert.ok(!hasControl(s), "a raw control character reached the outcome: " + JSON.stringify(s));
    assert.equal(short.o?.error?.code, c);
    assert.equal(short.o?.error?.minted, true);
    await long.r.finish();
    await short.r.finish();
  });
}

// What the build attests: RUNNER_CODES from src/runner.ts, and the wasm build's four.
const held = [...new Set(["trap", "memory-limit", "host-error", ...RUNNER_CODES, ...WASM_CODES])];
for (const c of held) {
  test("dispatch: a claimed minted " + c + " holds", async () => {
    const { o, r } = await outcome(errOut(c, "m", true));
    assert.equal(o?.error?.code, c);
    assert.equal(o?.error?.minted, true);
    assert.deepEqual(r.breaches(), []);
    await r.finish();
  });
}
for (const c of ["trap", "memory-limit", "host-error"]) {
  test("dispatch: a " + c + " claimed unminted stays unminted", async () => {
    const { o, r } = await outcome(errOut(c, "m", false));
    assert.equal(o?.error?.minted, false);
    await r.finish();
  });
}
for (const c of [
  "timeout",
  "quota-exceeded",
  "invalid-input",
  "unsupported-feature",
  "forbidden",
  "not-found",
]) {
  test("dispatch: a made-up minted " + c + " becomes unminted", async () => {
    const { o, r } = await outcome(errOut(c, "m", true));
    assert.equal(o?.error?.code, c);
    assert.equal(o?.error?.minted, false, "an executor forged a code only the host mints");
    assert.deepEqual(r.breaches(), [], "a made-up code is the verb's own, not a protocol breach");
    await r.finish();
  });
}

const refusal = { code: "quota-exceeded", message: "too many" };
const refusing = {
  object: {
    get: () => {
      throw refusal;
    },
  },
};
const asked: Prep = async (_r, exec) => {
  exec.post(bridgeMsg(1, "object", "get", ["k"]));
  await flush();
};

test("dispatch: a pair the host handed over in this job stays minted, and only that pair", async () => {
  const same = await outcome(errOut("quota-exceeded", "too many", true), asked, refusing);
  assert.equal(same.o?.error?.minted, true);
  assert.equal(
    (same.exec.replies[0]?.r as { k?: string } | undefined)?.k,
    "refuse",
    "the refusal was not handed over",
  );
  const other = await outcome(errOut("quota-exceeded", "made up", true), asked, refusing);
  assert.equal(other.o?.error?.minted, false);
  await same.r.finish();
  await other.r.finish();
});

test("dispatch: a composed child's handed timeout stays minted, a made-up one does not", async () => {
  const child = {
    object: {
      get: () => {
        throw { code: "timeout", message: "deadline exceeded" };
      },
    },
  };
  const handed = await outcome(errOut("timeout", "deadline exceeded", true), asked, child);
  assert.equal(handed.o?.error?.code, "timeout");
  assert.equal(handed.o?.error?.minted, true);
  const forged = await outcome(errOut("timeout", "deadline exceeded", true));
  assert.equal(forged.o?.error?.minted, false);
  await handed.r.finish();
  await forged.r.finish();
});

test("dispatch: the unsupported-feature pair handed over for an unsupplied import stays minted", async () => {
  // The worker's own wording is "<iface>.<fn> is not supplied"; assumed from src/node/worker.ts.
  const pair = errOut("unsupported-feature", "object.get is not supplied", true);
  const handed = await outcome(pair, asked, {});
  assert.equal((handed.exec.replies[0]?.r as { k?: string } | undefined)?.k, "unsupported");
  assert.equal(handed.o?.error?.minted, true);
  const none = await outcome(pair);
  assert.equal(
    none.o?.error?.minted,
    false,
    "an unsupported-feature nobody handed over was minted",
  );
  const other = await outcome(
    errOut("unsupported-feature", "object.set is not supplied", true),
    asked,
    {},
  );
  assert.equal(other.o?.error?.minted, false);
  await handed.r.finish();
  await none.r.finish();
  await other.r.finish();
});

test("dispatch: a handed pair does not carry over to the next job on the executor", async () => {
  const r = await makeRig();
  const a = await r.call({ imports: refusing });
  await asked(r, a.exec);
  a.exec.post(doneMsg(errOut("quota-exceeded", "too many", true)));
  await flush();
  assert.equal(outcomeOf(a.w)?.error?.minted, true);
  const b = await r.call({ imports: refusing });
  assert.equal(b.exec, a.exec);
  b.exec.post(doneMsg(errOut("quota-exceeded", "too many", true)));
  await flush();
  assert.equal(
    outcomeOf(b.w)?.error?.minted,
    false,
    "the pair of an earlier job was still honoured",
  );
  await r.finish();
});

// An executor's own minted "unavailable" says its call may have written; it is never passed on as unavailable.
test("dispatch: an executor's minted unavailable becomes a minted host-error", async () => {
  const { o, r } = await outcome(errOut("unavailable", "overloaded", true));
  assert.equal(o?.error?.code, "host-error");
  assert.equal(o?.error?.minted, true);
  await r.finish();
});

// An unminted "unavailable" is a code the verb wrote itself; the host does not attest a runner failure for it.
test("dispatch: an unminted unavailable stays the verb's own, unminted, with its text", async () => {
  const { o, r } = await outcome(errOut("unavailable", "my own words", false));
  assert.equal(o?.error?.code, "unavailable");
  assert.equal(o?.error?.minted, false);
  assert.equal(o?.error?.message, "my own words");
  assert.deepEqual(r.breaches(), [], "a verb's own code is not a protocol breach");
  await r.finish();
});

// A minted host-error is the host's word about the worker; the executor picks none of its text, so it cannot choose
// the core's integrity text.
test("dispatch: an executor's minted host-error carries the fixed worker-failed text, not its own", async () => {
  const { o, r } = await outcome(errOut("host-error", "the operator must reinstall it", true));
  assert.equal(o?.error?.code, "host-error");
  assert.equal(o?.error?.minted, true);
  assert.equal(o?.error?.message, "the worker failed during the call");
  await r.finish();
});
test("dispatch: a verb's own unminted host-error keeps its text", async () => {
  const { o, r } = await outcome(errOut("host-error", "mine", false));
  assert.equal(o?.error?.minted, false);
  assert.equal(o?.error?.message, "mine");
  await r.finish();
});

// The retry field is set only on an outcome the driver minted; a verb's own error never carries it.
for (const [c, minted] of [
  ["trap", true],
  ["unavailable", true],
  ["quota-exceeded", true],
  ["timeout", false],
] as const) {
  test("dispatch: retryAfterMs on an executor's " + c + " is dropped", async () => {
    const { o, r } = await outcome({
      ok: false,
      error: { code: c, message: "m", minted, retryAfterMs: 5000 },
    });
    assert.ok(o?.error);
    assert.equal("retryAfterMs" in o.error, false, "an executor set a Retry-After");
    assert.deepEqual(Object.keys(o.error).sort(), ["code", "message", "minted"]);
    await r.finish();
  });
}
test("dispatch: retryAfterMs on a handed pair is dropped", async () => {
  const claim = {
    ok: false,
    error: { code: "quota-exceeded", message: "too many", minted: true, retryAfterMs: 5000 },
  };
  const { o, r } = await outcome(claim, asked, refusing);
  assert.equal(o?.error?.minted, true);
  assert.equal("retryAfterMs" in (o?.error ?? {}), false);
  await r.finish();
});

test("dispatch: a good outcome passes through with its bytes", async () => {
  const { o, r, w } = await outcome(okOut("kept"));
  assert.equal(o?.ok, true);
  assert.equal(new TextDecoder().decode((w.value as { value: Uint8Array }).value), "kept");
  await r.finish();
});

// Bytes allocated while fn runs: heapUsed's growth plus what each collection inside the window freed, so a
// collection's timing neither hides an allocation nor adds one.
function allocated(fn: () => void): number {
  const profiler = new GCProfiler();
  profiler.start();
  const before = process.memoryUsage().heapUsed;
  fn();
  const after = process.memoryUsage().heapUsed;
  let freed = 0;
  for (const gc of profiler.stop().statistics)
    freed += gc.beforeGC.heapStatistics.usedHeapSize - gc.afterGC.heapStatistics.usedHeapSize;
  return after - before + freed;
}

// A done frame's error message is whatever the executor wrote, up to the frame cap. The host looks a message up against
// the pairs it handed over without serializing it: serializing 1 MiB of a three-byte character and control characters
// costs about 9 MB of heap. The handed-pair behaviour is covered by the tests above that name a handed pair (a pair the
// host handed over stays minted, a composed child's handed timeout, the unsupported-feature pair, and a handed pair not
// carrying over to the next job).
test("5.75 dispatch: a done error message of 1 MiB is checked under 4 MiB of heap", () => {
  const checkOf = (message: string) => () => {
    const d = createDispatch();
    d.begin("bytes");
    assert.equal(d.accept({ t: "ready" }, false).k, "ignore");
    const error = { code: "trap", message, minted: true };
    const v = d.accept({ t: "done", outcome: { ok: false, error }, stray: false }, true);
    if (v.k !== "done") assert.fail(JSON.stringify(v).slice(0, 200));
  };
  // structuredClone gives flat, on-heap strings, as a posted frame is; each big message is fresh (its last character
  // differs), so nothing a check keeps per message carries over. The short message has the same first 4 KiB of UTF-8,
  // so the cut does the same work.
  const big = (i: number) =>
    structuredClone("€".repeat(349_525) + "\x01".repeat(699_050) + String.fromCharCode(0x41 + i));
  const bigs = [0, 1, 2, 3].map((i) => checkOf(big(i)));
  assert.equal(big(0).length, 1_048_576); // 1 MiB of UTF-16 units
  const small = checkOf(structuredClone("€".repeat(8_192)));
  // What one check costs depends on whether V8 has optimized it yet (unoptimized, the cut alone is over 4 MiB), so each
  // big call is measured against a short one just before it and only the difference counts. A tier-up between the two
  // can only lower a difference, so the least of three never fails a correct check. A cost that scales with the
  // message, such as serializing it (about 9 MB), is in every big call; a tier-up inside a pair can hide up to about
  // 4 MB of it (#427).
  bigs[0]?.();
  small();
  let extra = Number.POSITIVE_INFINITY;
  for (const check of bigs.slice(1)) {
    const s = allocated(small);
    extra = Math.min(extra, allocated(check) - s);
  }
  assert.ok(
    extra < 4 * 1024 * 1024,
    "the 1 MiB message cost " + extra + " bytes more than a short one",
  );
});

// The executor's own word for a child that asks again with its last answer still unread. Only that word, and only as the
// message's own property, is taken; anything else stays what a hostile message always was.
test("9h.05 dispatch: a breach message's own why of unread-reply is unread-reply, any other is malformed", () => {
  const verdict = (raw: object) => {
    const d = createDispatch();
    d.begin("bytes");
    d.accept({ t: "ready" }, false);
    return d.accept(raw, true);
  };
  assert.deepEqual(verdict({ t: "breach", why: "unread-reply" }), {
    k: "breach",
    why: "unread-reply",
  });
  const inherited = Object.assign(Object.create({ why: "unread-reply" }) as { t?: string }, {
    t: "breach",
  });
  for (const [what, raw] of [
    ["another breach's word", { t: "breach", why: "wrong-id" }],
    ["a made-up word", { t: "breach", why: "unread-replies" }],
    ["a number", { t: "breach", why: 5 }],
    ["no why", { t: "breach" }],
    ["an inherited why", inherited],
  ] as const) {
    assert.deepEqual(verdict(raw), { k: "breach", why: "malformed" }, what);
  }
});

test("dispatch reads an own message tag by direct access on each check", () => {
  const accept = (raw: unknown) => createDispatch().accept(raw, true);
  let reads = 0;
  const message = {
    get t() {
      reads++;
      return "breach";
    },
    why: "unread-reply",
  };
  for (const raw of [null, {}, Object.create(message), Object.assign([], { t: "ready" })])
    assert.deepEqual(accept(raw), { k: "breach", why: "malformed" });
  assert.equal(reads, 0);
  assert.deepEqual(accept(message), { k: "breach", why: "unread-reply" });
  assert.equal(reads, 2); // First check for ready, then dispatch by tag.

  const failure = new Error("tag");
  const broken = new Proxy(
    { t: "ready" },
    {
      get() {
        throw failure;
      },
    },
  );
  assert.throws(
    () => accept(broken),
    (e) => e === failure,
  );
});
