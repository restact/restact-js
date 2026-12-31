// W5c (ADR 0026 sections 2 and 8; W5 decisions sections 1 and 6, #314): how the front admits a tree to a slot, over a fake
// namespace. Every value crosses structuredClone, as RPC does. The executor's text never reaches the caller.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FRAME_RUN, FRAME_VALIDATE } from "../src/frame.ts";
import {
  type AdmitArg,
  BUSY,
  deferred,
  errOf,
  GRANT,
  IN,
  isErr,
  isSettled,
  mk,
  type Op,
  okRun,
  SRC,
  TENANT,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

const SECRET = "EXECUTOR-SECRET-TEXT";
const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 5000, ...o });
const argOf = (o: Op) => o.arg as AdmitArg;

// This file runs on the real clock, which advances, so the anonymous bucket is at L2 here; the frozen clock is in
// workerd-front-anon-level-frozen.test.ts.
test("every start slot of the anonymous bucket is reachable, at level L2", async () => {
  const { driver, fake } = await mk();
  const first = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const before = fake.log.length;
    const o = await driver.invoke(SRC, IN, opts());
    assert.equal(o.ok, true, JSON.stringify(o));
    const t = fake.log.slice(before).find((x) => x.op === "tryAdmit");
    assert.ok(t, "no tryAdmit for a free slot");
    first.add(t.slot);
  }
  assert.deepEqual([...first].sort(), ["anon:L2:0", "anon:L2:1", "anon:L2:2", "anon:L2:3"]);
});

test("slot object names carry tenant, level and index (section 6)", async () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>, string[], string][] = [
    // anonymous: L2 on an advancing clock whatever freshIsolatePerCall says
    ["anonymous", {}, {}, ["anon:L2:0", "anon:L2:1", "anon:L2:2", "anon:L2:3"], "L2"],
    ["anonymous, slots", { slots: { anonymous: 2 } }, {}, ["anon:L2:0", "anon:L2:1"], "L2"],
    [
      "anonymous, fresh",
      { freshIsolatePerCall: true },
      {},
      ["anon:L2:0", "anon:L2:1", "anon:L2:2", "anon:L2:3"],
      "L2",
    ],
    ["identified", {}, { tenant: TENANT }, [TENANT + ":L2:0", TENANT + ":L2:1"], "L2"],
    [
      "identified, 3 slots",
      { slots: { identified: 3 } },
      { tenant: TENANT },
      [TENANT + ":L2:0", TENANT + ":L2:1", TENANT + ":L2:2"],
      "L2",
    ],
    [
      "identified, fresh (L1 only on a frozen clock)",
      { freshIsolatePerCall: true },
      { tenant: TENANT },
      [TENANT + ":L2:0", TENANT + ":L2:1"],
      "L2",
    ],
  ];
  for (const [label, extra, tree, names, level] of cases) {
    const { driver, fake } = await mk({}, extra);
    const seen = new Set<string>();
    const levels = new Set<unknown>();
    const slotFields = new Map<string, unknown>();
    for (let i = 0; i < 120; i++) {
      const o = await driver.invoke(
        SRC,
        IN,
        opts("tenant" in tree ? { tree: { token: "t" + i, tenant: tree.tenant } } : {}),
      );
      assert.equal(o.ok, true, label);
    }
    for (const t of fake.ops("tryAdmit")) {
      seen.add(t.slot);
      levels.add(argOf(t).level);
      slotFields.set(t.slot, argOf(t).slot);
    }
    assert.deepEqual([...seen].sort(), names, label);
    assert.deepEqual([...levels], [level], label + ": the level sent to the executor");
    // The executor builds its Executor from the slot field, so two slot objects must not share one.
    assert.equal(new Set(slotFields.values()).size, names.length, label + ": slot fields collide");
    assert.ok(
      [...slotFields.values()].every((v) => v !== undefined),
      label,
    );
  }
});

test("admission carries one wire version, the leaf constant, on every call", async () => {
  const { driver, fake } = await mk({ tryAdmit: () => BUSY });
  await driver.invoke(SRC, IN, opts({ deadlineMs: 150 }));
  const calls = [...fake.ops("tryAdmit"), ...fake.ops("admit")];
  assert.ok(calls.length >= 2, "expected tryAdmit then admit");
  const wires = new Set(calls.map((c) => JSON.stringify(argOf(c).wire)));
  assert.equal(wires.size, 1, [...wires].join(", "));
  const wire = argOf(calls[0] as Op).wire;
  assert.ok(wire !== undefined && wire !== null, "no wire version was sent");
  const spec = "../src/workerd/wireVersion.ts";
  const leaf = (await import(spec).catch(() => undefined)) as Record<string, unknown> | undefined;
  assert.ok(leaf, "src/workerd/wireVersion.ts must exist as a leaf");
  assert.ok(Object.values(leaf).includes(wire), "the wire sent is not the leaf's constant");
});

test("tryAdmit and admit carry the kind of the call that opens the tree, on wire 2", async () => {
  const calls: [
    string,
    string,
    (d: Awaited<ReturnType<typeof mk>>["driver"]) => Promise<unknown>,
  ][] = [
    ["invoke", "js", (d) => d.invoke(SRC, IN, opts())],
    ["validate", "js", (d) => d.validate(SRC)],
    ["wasm invoke", "wr", (d) => d.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall())],
    ["compile", "cc", (d) => d.wasmVerbs.compile(new Uint8Array(8), { recompile: false })],
  ];
  for (const [label, kind, call] of calls) {
    const { driver, fake } = await mk({ tryAdmit: () => BUSY });
    await call(driver);
    const sent = [...fake.ops("tryAdmit"), ...fake.ops("admit")].map(argOf);
    assert.equal(fake.ops("admit").length, 1, label + ": no queued admit");
    assert.ok(sent.length >= 2, label);
    for (const a of sent) assert.deepEqual([a.kind, a.wire], [kind, 2], label);
  }
});

test("all slots busy: tryAdmit on each slot in turn, then one blocking admit at the start slot", async () => {
  const gate = deferred<unknown>();
  const { driver, fake } = await mk(
    { tryAdmit: () => BUSY, admit: () => gate.promise },
    { slots: { anonymous: 3 } },
  );
  const call = driver.invoke(SRC, IN, opts());
  await until(() => fake.ops("admit").length === 1, "the blocking admit");
  const tried = fake.ops("tryAdmit").map((o) => Number(o.slot.split(":")[2]));
  assert.equal(tried.length, 3, "one tryAdmit per slot");
  assert.deepEqual(
    tried,
    [0, 1, 2].map((_, i) => ((tried[0] as number) + i) % 3),
    "consecutive slots from the start slot",
  );
  const admit = fake.ops("admit")[0] as Op;
  assert.equal(admit.slot, "anon:L2:" + tried[0], "admit queues at the start slot");
  const ticket = argOf(admit).ticket;
  assert.ok(ticket !== undefined, "admit carries a ticket");
  assert.equal(fake.ops("tryAdmit").length + fake.ops("admit").length, 4, "S + 1 requests");
  assert.equal(await isSettled(call), false, "the call waits for the slot");
  gate.resolve(GRANT);
  const o = await call;
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(fake.sessions.length, 1);
  assert.equal(fake.sessions[0]?.slot, admit.slot, "the run went to the admitted slot");
  assert.equal(fake.sessions[0]?.runs.length, 1);
});

test("the first slot that admits wins: no further tryAdmit and no admit", async () => {
  const { driver, fake } = await mk({ tryAdmit: (_s, _a, n) => (n === 1 ? GRANT : BUSY) });
  const o = await driver.invoke(SRC, IN, opts());
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(fake.ops("tryAdmit").length, 2);
  assert.equal(fake.ops("admit").length, 0);
  assert.equal(fake.sessions.length, 1);
});

test("a call that settles while admit waits sends cancelAdmit and releases the late session", async () => {
  const gate = deferred<unknown>();
  const { driver, fake } = await mk({ tryAdmit: () => BUSY, admit: () => gate.promise });
  const ctl = new AbortController();
  const call = driver.invoke(SRC, IN, opts({ signal: ctl.signal }));
  await until(() => fake.ops("admit").length === 1, "the blocking admit");
  ctl.abort();
  const o = await call;
  assert.ok(isErr(o, "timeout"), JSON.stringify(o));
  await until(() => fake.ops("cancelAdmit").length === 1, "cancelAdmit");
  const admit = fake.ops("admit")[0] as Op;
  const cancel = fake.ops("cancelAdmit")[0] as Op;
  assert.equal(cancel.slot, admit.slot);
  assert.deepEqual(cancel.arg, argOf(admit).ticket, "cancelAdmit names the admit's ticket");
  // The executor admitted anyway before it saw the cancel: the front must not leave the slot held.
  gate.resolve(GRANT);
  await until(() => fake.sessions.length === 1, "the late session");
  const s = fake.sessions[0] as (typeof fake.sessions)[number];
  await until(
    () => s.released === 1 && s.disposed === 1,
    "release and dispose of the late session",
  );
  assert.equal(s.runs.length, 0, "nothing runs on a session admitted after the call settled");
});

test("an RPC throw, an unavailable answer or a malformed one is unavailable with nothing run and an event", async () => {
  const reject = () => Promise.reject(new Error(SECRET));
  const boom = () => {
    throw new Error(SECRET);
  };
  const cases: [string, Parameters<typeof mk>[0]][] = [
    ["tryAdmit throws", { tryAdmit: reject }],
    ["tryAdmit throws synchronously", { tryAdmit: boom }],
    ["admit throws", { tryAdmit: () => BUSY, admit: reject }],
    [
      "admit answers unavailable",
      { tryAdmit: () => BUSY, admit: () => ({ status: "unavailable", message: SECRET }) },
    ],
    [
      "wire mismatch refusal",
      {
        tryAdmit: () => ({
          status: "unavailable",
          message:
            SECRET + ": deploy the front and the executor script from one @restact/runner version",
        }),
        admit: () => ({ status: "unavailable", message: SECRET }),
      },
    ],
    ["admitted with no session", { tryAdmit: () => ({ status: "admitted" }) }],
    ["a null answer", { tryAdmit: () => null }],
    ["an unknown status", { tryAdmit: () => ({ status: SECRET }) }],
    ["a string answer", { tryAdmit: () => SECRET }],
    ["idFromName throws", { idFromName: boom }],
    ["get throws", { get: boom }],
  ];
  for (const [label, b] of cases) {
    const { driver, fake, events } = await mk(b);
    const o = await driver.invoke(SRC, IN, opts({ correlationId: "corr-7", deadlineMs: 2000 }));
    assert.ok(isErr(o, "unavailable"), label + ": " + JSON.stringify(o));
    assert.ok(!errOf(o).message.includes(SECRET), label + ": executor text reached the caller");
    assert.ok(
      fake.sessions.every((s) => s.runs.length === 0),
      label + ": a frame ran",
    );
    const ev = events.filter((e) => e.kind === "start-failed");
    assert.ok(ev.length >= 1, label + ": no start-failed event");
    assert.equal(ev[0]?.correlationId, "corr-7", label);
    // The executor's own text may reach a subscriber only as untrustedHead.
    for (const [k, v] of Object.entries(ev[0] ?? {}))
      if (k !== "untrustedHead")
        assert.ok(!String(v).includes(SECRET), label + ": " + k + " holds executor text");
  }
});

test("a token alone: each invoke is an anonymous root with its own session, released at its settle", async () => {
  const { driver, fake } = await mk();
  assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  assert.equal(fake.sessions.length, 2);
  for (const s of fake.sessions) {
    assert.ok(s.slot.startsWith("anon:L2:"), s.slot);
    assert.equal(s.runs.length, 1);
  }
  await until(
    () => fake.sessions.every((s) => s.released === 1 && s.disposed === 1),
    "release and dispose of both roots",
  );
});

test("one token, one session: a second frame of the tree runs on the root's session and the root releases it", async () => {
  const hold = deferred<unknown>();
  const hold2 = deferred<unknown>();
  const { driver, fake } = await mk({
    run: (_r, s) => (s.runs.length === 1 ? hold.promise : hold2.promise),
  });
  const tree = { token: "tree-1", tenant: TENANT };
  const root = driver.invoke(SRC, IN, opts({ tree }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const child = driver.invoke(SRC, IN, opts({ tree: { ...tree, nested: true } }));
  await until(() => fake.sessions[0]?.runs.length === 2, "the second frame");
  assert.equal(fake.sessions.length, 1, "a second session for one tree");
  assert.equal(fake.ops("tryAdmit").length, 1, "a second admission for one tree");
  const tokens = fake.sessions[0]?.runs.map((r) => r.opts.token);
  assert.ok(
    tokens?.every((t) => typeof t === "string" && t.length > 0),
    "frame tokens",
  );
  assert.notEqual(tokens?.[0], tokens?.[1], "frame tokens must differ within a session");
  hold2.resolve(okRun());
  assert.equal((await child).ok, true);
  assert.equal(fake.sessions[0]?.released, 0, "the session outlives a child frame");
  hold.resolve(okRun());
  assert.equal((await root).ok, true);
  await until(
    () => fake.sessions[0]?.released === 1 && fake.sessions[0]?.disposed === 1,
    "release at the root's settle",
  );
});

test("different tokens are different trees with different sessions", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => hold.promise });
  const a = driver.invoke(SRC, IN, opts({ tree: { token: "a", tenant: TENANT } }));
  const b = driver.invoke(SRC, IN, opts({ tree: { token: "b", tenant: TENANT } }));
  await until(() => fake.sessions.length === 2, "two sessions");
  hold.resolve(okRun());
  await Promise.all([a, b]);
});

test("a bad tree or correlationId is host-error before any RPC: never 'nothing ran'", async () => {
  const badTrees: unknown[] = [
    "tree",
    [],
    null,
    {},
    { token: "", tenant: "anon" },
    { token: "x".repeat(129), tenant: "anon" },
    { token: "line\nbreak", tenant: "anon" },
    { token: "caf\xe9", tenant: "anon" },
    { token: 7, tenant: "anon" },
    { token: "ok", tenant: "ANON" },
    { token: "ok", tenant: "a".repeat(15) },
    { token: "ok", tenant: "a".repeat(65) },
    { token: "ok", tenant: "A".repeat(16) },
    { token: "ok", tenant: "g".repeat(16) },
    { token: "ok", tenant: "../etc" },
    { token: "ok", tenant: 5 },
  ];
  const badIds: unknown[] = ["", "x".repeat(129), "a\nb", "a b", "\x00", "caf\xe9", 7, {}];
  const { driver, fake, events } = await mk();
  for (const tree of badTrees) {
    const o = await driver.invoke(SRC, IN, opts({ tree }));
    assert.ok(isErr(o, "host-error"), "tree " + JSON.stringify(tree) + ": " + JSON.stringify(o));
  }
  for (const correlationId of badIds) {
    const id = JSON.stringify(correlationId);
    const o = await driver.invoke(SRC, IN, opts({ correlationId }));
    assert.ok(isErr(o, "host-error"), "invoke " + id);
    const v = await driver.validate(SRC, { correlationId } as never);
    assert.ok(isErr(v, "host-error"), "validate " + id);
    const w = await driver.wasmVerbs.invoke(
      new Uint8Array(8),
      IN,
      wasmCall({ correlationId } as never),
    );
    assert.ok(isErr(w, "host-error"), "wasm invoke " + id);
    const c = await driver.wasmVerbs.compile(new Uint8Array(8), {
      recompile: false,
      correlationId,
    } as never);
    assert.ok(isErr(c, "host-error"), "compile " + id);
  }
  assert.deepEqual(fake.log, [], "a bad request reached the namespace");
  assert.deepEqual(events, [], "a bad request is the caller's bug and raises no executor event");
});

test("a request that cannot be framed spends no slot", async () => {
  const { driver, fake } = await mk();
  const bad: [string, () => Promise<unknown>, string][] = [
    ["input not bytes", () => driver.invoke(SRC, "x" as never, opts()), "host-error"],
    ["negative deadline", () => driver.invoke(SRC, IN, opts({ deadlineMs: -1 })), "host-error"],
    ["NaN deadline", () => driver.invoke(SRC, IN, opts({ deadlineMs: Number.NaN })), "host-error"],
    ["bad onLog", () => driver.invoke(SRC, IN, opts({ onLog: 1 })), "host-error"],
    ["bad signal", () => driver.invoke(SRC, IN, opts({ signal: {} })), "host-error"],
    ["heap under 1 MiB", () => driver.invoke(SRC, IN, opts({ heapBytes: 100 })), "host-error"],
    [
      "source over the cap",
      () => driver.invoke("x".repeat(300 * 1024), IN, opts()),
      "payload-too-large",
    ],
    [
      "input over the cap",
      () => driver.invoke(SRC, new Uint8Array(13 * 1024 * 1024), opts()),
      "payload-too-large",
    ],
  ];
  for (const [label, f, code] of bad) {
    const o = (await f()) as Parameters<typeof isErr>[0];
    assert.ok(isErr(o, code), label + ": " + JSON.stringify(o));
  }
  assert.deepEqual(fake.log, [], "a bad request reached the namespace");
});

test("each call kind frames its own frame and sends its own kind and options to the session", async () => {
  const maxTicks = 5000;
  const { driver, fake } = await mk(
    {
      // A compile answers no envelope here; the outcome of these calls is not read.
      run: (r) => (r.kind === "cc" ? { kind: "error", code: "host-error", message: "x" } : okRun()),
    },
    { maxTicks },
  );
  const head = (f: Uint8Array | undefined) => [f?.[0], f?.[1], (f?.[2] ?? 0) & 0x7f];
  const last = () => fake.sessions.at(-1)?.runs[0];

  await driver.invoke(SRC, IN, opts({ heapBytes: 2 * 1024 * 1024 }));
  let r = last();
  assert.equal(r?.kind, "js");
  assert.deepEqual(head(r?.frame), [0x52, 0x41, FRAME_RUN]);
  assert.equal(r?.opts.maxTicks, maxTicks);
  assert.equal(r?.opts.heapBytes, 2 * 1024 * 1024);
  assert.equal(r?.opts.log, false, "no onLog: the child is told to send no lines");
  assert.equal(typeof r?.opts.token, "string");

  await driver.invoke(SRC, IN, opts({ onLog: () => {} }));
  r = last();
  assert.notEqual(r?.opts.log, false, "an onLog was given");

  await driver.validate("function invoke(i){return i}");
  r = last();
  assert.equal(r?.kind, "js");
  assert.deepEqual(head(r?.frame), [0x52, 0x41, FRAME_VALIDATE]);

  await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall());
  r = last();
  assert.equal(r?.kind, "wr");
  assert.deepEqual(head(r?.frame), [0x52, 0x41, FRAME_RUN]);

  await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: true });
  r = last();
  assert.equal(r?.kind, "cc");
  assert.deepEqual(head(r?.frame), [0x52, 0x41, FRAME_VALIDATE]);
  assert.equal(r?.opts.recompile, true);
  await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false });
  assert.equal(last()?.opts.recompile, false);
});

test("close refuses later calls as unavailable and lets a call in flight settle", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => hold.promise });
  const inflight = driver.invoke(SRC, IN, opts());
  await until(() => fake.sessions[0]?.runs.length === 1, "the frame in flight");
  await driver.close();
  const later = await driver.invoke(SRC, IN, opts());
  assert.ok(isErr(later, "unavailable"), JSON.stringify(later));
  assert.equal(fake.sessions.length, 1, "a call after close reached the namespace");
  hold.resolve(okRun(Uint8Array.of(9)));
  const o = await inflight;
  assert.equal(o.ok, true, JSON.stringify(o));
});

test("a forged timeout in the executor's answer is not minted by the front", async () => {
  const { driver } = await mk({
    run: () => ({
      kind: "result",
      value: { ok: false, error: { code: "timeout", message: "forged", minted: true } },
    }),
  });
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(!o.ok);
  // Only the front mints its own timeout (section 5); the executor's claim never carries the bit.
  assert.equal(o.error.code === "timeout" && o.error.message === "forged" && o.error.minted, false);
});
