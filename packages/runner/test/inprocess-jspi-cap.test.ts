// The in-process JSPI cap and queue (ADR 0003, amendment of 2026-11-29, ruling D12): at most maxSuspended calls hold an
// instance, the rest wait in arrival order under their deadline and signal, and past maxQueue a call is unavailable.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  D,
  enc,
  err,
  gate,
  type JRunner,
  makeJ,
  okV,
  PENDING,
  settle,
  skipNoJspi,
  until,
  verb,
  within,
} from "./inprocess-jspi-helpers.ts";

type PV = { tag: "text"; val: string };
const skip = skipNoJspi;
const GET = verb("return String(obj.get('k'))");

// One call whose object.get is held until opened; `entered` is shared so tests can read the order imports were reached in.
function held(
  r: JRunner,
  id: string,
  entered: string[],
  o: { deadlineMs?: number; signal?: AbortSignal } = {},
) {
  const g = gate<PV>();
  const p = r.invoke(GET, enc(""), {
    deadlineMs: o.deadlineMs ?? D,
    signal: o.signal,
    imports: {
      object: {
        get: () => {
          entered.push(id);
          return g.wait;
        },
      },
    },
  });
  return { p, release: () => g.open({ tag: "text", val: id }) };
}

test("maxSuspended: a call over the cap does not start until a place frees, and arrival order is kept", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 2 });
  const entered: string[] = [];
  const c1 = held(r, "c1", entered);
  const c2 = held(r, "c2", entered);
  await until(() => entered.length === 2, "two calls to suspend");
  const c3 = held(r, "c3", entered);
  const c4 = held(r, "c4", entered);
  await settle(300);
  assert.deepEqual(entered, ["c1", "c2"], "a call over the cap started");
  c1.release();
  assert.equal(okV(await c1.p), "c1");
  await until(() => entered.length === 3, "the first queued call to start");
  await settle();
  assert.deepEqual(
    entered,
    ["c1", "c2", "c3"],
    "the queue is not in arrival order, or c4 started too",
  );
  c2.release();
  assert.equal(okV(await c2.p), "c2");
  await until(() => entered.length === 4, "the second queued call to start");
  c3.release();
  c4.release();
  assert.equal(okV(await c3.p), "c3");
  assert.equal(okV(await c4.p), "c4");
  await r.close();
});

test("a queued call whose deadline passes while it waits is timeout, unstarted", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1 });
  const entered: string[] = [];
  const c1 = held(r, "c1", entered);
  await until(() => entered.length === 1, "the first call to suspend");
  const t0 = performance.now();
  const c2 = held(r, "c2", entered, { deadlineMs: 300 });
  const e = err((await within(c2.p, 5_000)) as never);
  const took = performance.now() - t0;
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.ok(took >= 250 && took < 3_000, `answered after ${took} ms, not at the queued deadline`);
  c1.release();
  assert.equal(okV(await c1.p), "c1");
  await settle(300);
  assert.deepEqual(entered, ["c1"], "the timed-out queued call started anyway");
  await r.close();
});

test("a queued call whose signal aborts while it waits is timeout, unstarted", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1 });
  const entered: string[] = [];
  const c1 = held(r, "c1", entered);
  await until(() => entered.length === 1, "the first call to suspend");
  const ac = new AbortController();
  const c2 = held(r, "c2", entered, { signal: ac.signal });
  await settle();
  ac.abort();
  const e = err((await within(c2.p, 3_000)) as never);
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  c1.release();
  assert.equal(okV(await c1.p), "c1");
  await settle(300);
  assert.deepEqual(entered, ["c1"], "the aborted queued call started anyway");
  await r.close();
});

test("a call past maxQueue waiting calls is unavailable, immediately and without starting", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1, maxQueue: 2 });
  const entered: string[] = [];
  const c1 = held(r, "c1", entered);
  await until(() => entered.length === 1, "the first call to suspend");
  const c2 = held(r, "c2", entered);
  const c3 = held(r, "c3", entered);
  await settle();
  const c4 = held(r, "c4", entered);
  const e = err((await within(c4.p, 2_000)) as never);
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  assert.equal(await within(c2.p, 100), PENDING, "a queued call was refused");
  assert.equal(await within(c3.p, 100), PENDING, "a queued call was refused");
  c1.release();
  assert.equal(okV(await c1.p), "c1");
  await until(() => entered.length === 2, "c2 to start");
  c2.release();
  assert.equal(okV(await c2.p), "c2");
  await until(() => entered.length === 3, "c3 to start");
  c3.release();
  assert.equal(okV(await c3.p), "c3");
  assert.deepEqual(entered, ["c1", "c2", "c3"], "the refused call started");
  await r.close();
});

test("the defaults are 8 suspended calls and 64 waiting", { skip }, async () => {
  const r = await makeJ({ asyncImports: true });
  const entered: string[] = [];
  const first = Array.from({ length: 8 }, (_, i) => held(r, `s${i}`, entered));
  await until(() => entered.length === 8, "eight calls to suspend");
  const waiting = Array.from({ length: 64 }, (_, i) => held(r, `w${i}`, entered));
  await settle(300);
  assert.equal(entered.length, 8, "a ninth call started with the default cap");
  const over = held(r, "over", entered);
  const e = err((await within(over.p, 2_000)) as never);
  assert.equal(e.code, "unavailable", "the 65th waiting call was not refused");
  assert.equal(e.minted, true);
  assert.equal(await within(waiting[63]?.p as Promise<unknown>, 100), PENDING);
  // One finishing frees one place, and the first waiter takes it.
  const [s0, ...restFirst] = first;
  assert.ok(s0);
  s0.release();
  assert.equal(okV(await s0.p), "s0");
  await until(() => entered.length === 9, "the first waiter to start");
  assert.equal(entered[8], "w0");
  for (const c of [...restFirst, ...waiting]) c.release();
  const all = await Promise.all([...restFirst, ...waiting].map((c) => c.p));
  assert.ok(
    all.every((o) => o.ok),
    "a call did not finish ok",
  );
  await r.close();
});

test("a call that finishes frees its place without help, and unsuspended calls do not hold one", {
  skip,
}, async () => {
  const r = await makeJ({ asyncImports: true, maxSuspended: 1, maxQueue: 1 });
  for (let i = 0; i < 4; i++) {
    const o = await r.invoke(GET, enc(""), {
      deadlineMs: D,
      imports: { object: { get: async () => ({ tag: "text", val: `n${i}` }) } },
    });
    assert.equal(okV(o), `n${i}`);
  }
  await r.close();
});
