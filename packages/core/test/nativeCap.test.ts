// ADR 0040 section 5: each native verb has maxConcurrent places, taken when a handler is called and given back exactly
// once when it settles, a late one included. Every release path ends with the cap check, which refuses at exactly
// maxConcurrent: a place not given back fails its first part, a place given back twice its second.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm } from "./admission.helpers.ts";
import { streamRequest, trickleBody } from "./deadline.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import {
  act,
  assertFull,
  type Ctx,
  capCheck,
  enc,
  flush,
  fn,
  full,
  gate,
  getv,
  invoke,
  modal,
  noUnhandled,
  nrig,
  post,
  text,
  until,
  verbProblem,
} from "./native.helpers.ts";

const WALL = 150;

describe("a handler cannot reach the cap's bookkeeping", () => {
  it("a non-arrow handler has no this, and the cap still refuses at exactly maxConcurrent", async () => {
    const m = modal();
    let thisSeen: unknown = "unset";
    // A handler that tries to undo the cap through this, were this the registry's entry.
    const handler = function (this: unknown, c: Ctx) {
      thisSeen = this;
      const e = this as { active?: number; maxConcurrent?: number } | undefined;
      if (e !== null && typeof e === "object") {
        e.active = 0;
        e.maxConcurrent = 99;
      }
      return m.handler(c);
    };
    const r = nrig([act("k:v", handler, { maxConcurrent: 2 })]);
    assert.equal((await post(r, "k:v", { body: "ok" })).status, 200);
    assert.equal(thisSeen, undefined, "the handler is called with no this");
    await until(() => m.settled === 1, "settled");
    await capCheck(r, m, "k:v", 2);
  });
});

describe("every release path gives the place back exactly once", () => {
  const sync: [string, string, number][] = [
    ["a handler that returns a Uint8Array synchronously", "sync", 200],
    ["one that throws synchronously", "sync-throw", 500],
    ["one that resolves while its frame runs", "ok", 200],
    ["one that rejects while its frame runs", "throw", 500],
  ];
  for (const [name, mode, status] of sync) {
    it(`${name}`, async () => {
      const m = modal();
      const r = nrig([act("k:v", m.handler, { maxConcurrent: 2 })]);
      const res = await post(r, "k:v", { body: mode });
      assert.equal(res.status, status);
      await until(() => m.settled === 1, "settled");
      await capCheck(r, m, "k:v", 2);
    });
  }

  it("one that resolves after its frame's 504", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 2, wallMs: WALL })]);
    const g = m.gate;
    assert.equal((await post(r, "k:v", { body: "hang" })).status, 504);
    g.open();
    await until(() => m.settled === 1, "the late handler settled");
    await capCheck(r, m, "k:v", 2);
  });

  it("one that rejects after its frame's 504, checked after the rejection", async (t) => {
    const un = noUnhandled(t);
    const m = modal();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 2, wallMs: WALL })]);
    const g = m.gate;
    assert.equal((await post(r, "k:v", { body: "hang-throw" })).status, 504);
    g.open();
    await until(() => m.settled === 1, "the late handler rejected");
    await capCheck(r, m, "k:v", 2);
    await un.check();
  });
});

describe("the cap", () => {
  it("at maxConcurrent 2 a third call is 503 NATIVE_FULL, while the handlers run and after their frames answered 504", async () => {
    const m = modal();
    const r = nrig(
      [act("k:v", m.handler, { maxConcurrent: 2, wallMs: WALL }), act("o:v", () => enc("other"))],
      { admission: adm({ calls: 1 }) },
    );
    const held = [
      post(r, "k:v", { as: "alice", body: "hang" }),
      post(r, "k:v", { as: "bob", body: "hang" }),
    ];
    await until(() => m.entered === 2, "both handlers called");
    // while they run: carol is refused, her handler is not called, and her one admission slot is free again
    await assertFull(await post(r, "k:v", { as: "carol", body: "ok" }), ":v");
    await assertFull(await post(r, "k:v", { as: "carol", body: "ok" }), ":v");
    assert.equal(m.entered, 2, "no refused call reached a handler");
    assert.equal(
      (await post(r, "o:v", { as: "carol" })).status,
      200,
      "another native verb is unaffected",
    );
    // after their frames answered 504 the handlers still hold their places
    assert.deepEqual(
      (await Promise.all(held)).map((x) => x.status),
      [504, 504],
    );
    await assertFull(await post(r, "k:v", { as: "carol", body: "ok" }), ":v");
    assert.equal(m.entered, 2);
    m.gate.open();
  });

  it("a call refused at the cap gives nothing back", async () => {
    const gates: ReturnType<typeof gate>[] = [];
    let entered = 0;
    const r = nrig([
      act(
        "k:v",
        async () => {
          entered++;
          const g = gate();
          gates.push(g);
          await g.p;
          return enc("done");
        },
        { maxConcurrent: 2 },
      ),
    ]);
    const held = [post(r, "k:v"), post(r, "k:v")];
    await until(() => entered === 2, "two handlers called");
    await assertFull(await post(r, "k:v"), ":v");
    await assertFull(await post(r, "k:v"), ":v");
    gates[0]?.open();
    assert.equal((await held[0])?.status, 200);
    await flush(2);
    // exactly one place is free now: one call is called, the next is refused
    const next = post(r, "k:v");
    await until(() => entered === 3, "the freed place was taken");
    await assertFull(await post(r, "k:v"), ":v");
    assert.equal(entered, 3);
    for (const g of gates) g.open();
    gates[2]?.open();
    await Promise.all([...held, next]);
  });

  it("five calls started in one tick through core.invoke: two handlers run and three calls are refused", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 2 })]);
    const calls = Array.from({ length: 5 }, () => invoke(r, "k:v", "hang"));
    await until(() => m.entered === 2, "two handlers called");
    await flush(2);
    assert.equal(m.entered, 2, "a counter the handlers raise on entry reads 2");
    m.gate.open();
    const all = await Promise.all(calls);
    const refused = all.filter((x) => !x.ok) as { status: number; code: string; detail?: string }[];
    assert.equal(refused.length, 3);
    for (const x of refused) {
      assert.deepEqual([x.status, x.code], [503, "unavailable"]);
      assert.equal(x.detail, full());
    }
    assert.equal(all.filter((x) => x.ok).length, 2);
  });

  it("the count is per entry: calls on users/alice:rank and users/bob:rank fill users/{id}:rank for carol", async () => {
    const m = modal();
    const r = nrig([act("users/{id}:rank", m.handler, { maxConcurrent: 2 })]);
    const held = [
      post(r, "users/alice:rank", { body: "hang" }),
      post(r, "users/bob:rank", { body: "hang" }),
    ];
    await until(() => m.entered === 2, "both handlers called");
    await assertFull(await post(r, "users/carol:rank", { body: "ok" }), ":rank");
    m.gate.open();
    await Promise.all(held);
  });

  it("a handler that settles when its signal aborts: 20 calls in sequence at maxConcurrent 1 are each 504 and none is refused", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 1, wallMs: 30 })]);
    for (let i = 0; i < 20; i++) {
      const res = await post(r, "k:v", { body: "sig" });
      assert.equal(res.status, 504, `call ${i}`);
      // The place comes back moments after the 504; a macrotask is that moment, not a pause for a race to settle.
      await flush(2);
    }
    assert.equal(m.entered, 20);
  });

  it("with admission off and no maxConcurrent, 64 hanging calls are all called and the 65th is refused", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler)], { admission: false });
    const held = Array.from({ length: 64 }, () => post(r, "k:v", { body: "hang" }));
    await until(() => m.entered === 64, "64 handlers called");
    await assertFull(await post(r, "k:v", { body: "ok" }), ":v");
    assert.equal(m.entered, 64);
    m.gate.open();
    await Promise.all(held.map((p) => p.then((x) => x.arrayBuffer())));
  });

  it("64 POSTs whose chunked bodies stalled hold no place: 64 hanging calls are still all called, and the 65th refused", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler)], { admission: false });
    const stalled = Array.from({ length: 64 }, () => trickleBody("ok"));
    const target = "/restact/act/k:v";
    const stuck = stalled.map((s) =>
      r.core.fetch(streamRequest("POST", target, s.body), {}, target),
    );
    try {
      await until(() => stalled.every((s) => s.waiting), "every body is being read");
      assert.equal(m.entered, 0, "none of the stalled calls' handlers has been called");
      const held = Array.from({ length: 64 }, () => post(r, "k:v", { body: "hang" }));
      await until(() => m.entered === 64, "64 handlers called beside 64 stalled bodies");
      await assertFull(await post(r, "k:v", { body: "ok" }), ":v");
      m.gate.open();
      await Promise.all(held.map((p) => p.then((x) => x.arrayBuffer())));
    } finally {
      for (const s of stalled) await s.finish();
      await Promise.race([Promise.all(stuck), new Promise((res) => setTimeout(res, 10_000))]);
    }
  });
});

describe("a call refused before its handler is called takes no place (maxConcurrent 1)", () => {
  it("admission's 429, held by a call to another verb", async () => {
    const g = gate();
    const m = modal();
    let entered = false;
    const r = nrig(
      [
        act("k:v", m.handler, { maxConcurrent: 1 }),
        act("o:slow", async () => {
          entered = true;
          await g.p;
          return enc("o");
        }),
      ],
      { admission: adm({ calls: 1 }) },
    );
    const slow = post(r, "o:slow");
    await until(() => entered, "o:slow holds the admission slot");
    const refused = await post(r, "k:v", { body: "hang" });
    await verbProblem(refused, 429, "quota", ":v");
    assert.equal(m.entered, 0, "the refused call's handler was not called");
    g.open();
    assert.equal((await slow).status, 200);
    // alice's one admission slot is free again; each call is made by its own caller so admission cannot answer first
    await capCheck(r, m, "k:v", 1, ":v", true);
  });

  it("a chunked body over 12 MiB is 413", async () => {
    const m = modal();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 1 })]);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < 13) c.enqueue(chunk);
        else c.close();
      },
    });
    const target = "/restact/act/k:v";
    const res = await r.core.fetch(streamRequest("POST", target, body), {}, target);
    await verbProblem(res, 413, "payload-too-large", ":v");
    assert.equal(m.entered, 0);
    await capCheck(r, m, "k:v", 1);
  });

  it("an Idempotency-Key that the ledger answers in-flight is 409 request-in-flight", async () => {
    const m = modal();
    const ledger = recordingLedger({ claim: () => ({ state: "in-flight" }) });
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 1 })], {
      idempotency: { ledger: ledger.ledger },
    });
    const res = await post(r, "k:v", { body: "hang", headers: { "idempotency-key": "busy-1" } });
    await verbProblem(res, 409, "request-in-flight", ":v");
    assert.equal(res.headers.get("retry-after"), "1");
    assert.equal(ledger.claims.length, 1, "the ledger was asked: the interception fired");
    assert.equal(m.entered, 0);
    await capCheck(r, m, "k:v", 1);
  });
});

describe("the cap and the Idempotency-Key claim (ADR 0040 section 5)", () => {
  it("a refusal at the cap releases the claim before it is answered; the key is claimed afresh, and runs once a place is free", async () => {
    const m = modal();
    const ledger = recordingLedger();
    const r = nrig([act("k:v", m.handler, { maxConcurrent: 1 })], {
      idempotency: { ledger: ledger.ledger },
    });
    const key = { "idempotency-key": "cap-1" };
    const holder = post(r, "k:v", { body: "hang" });
    await until(() => m.entered === 1, "the place is taken");
    const first = await post(r, "k:v", { body: "ok", headers: key });
    await assertFull(first, ":v");
    assert.equal(
      ledger.claims.length,
      1,
      "the claim came before the cap check: the interception fired",
    );
    assert.equal(ledger.releases.length, 1, "released before the 503 was returned");
    // still full: the same key is claimed afresh and meets the cap again, not 409
    await assertFull(await post(r, "k:v", { body: "ok", headers: key }), ":v");
    assert.equal(ledger.claims.length, 2);
    m.gate.open();
    assert.equal((await holder).status, 200);
    await until(() => m.settled === 1, "the holder settled");
    const run = await post(r, "k:v", { body: "ok", headers: key });
    assert.equal(run.status, 200);
    assert.equal(text(new Uint8Array(await run.arrayBuffer())), "ok");
    assert.equal(m.entered, 2, "the handler ran for the key once a place was free");
  });
});

describe("the cap is per verb", () => {
  it("a function at its cap refuses a GET with the same shape", async () => {
    const g = gate();
    let entered = 0;
    const r = nrig([
      fn(
        "k:f",
        async () => {
          entered++;
          await g.p;
          return enc("x");
        },
        { maxConcurrent: 1 },
      ),
    ]);
    const held = getv(r, "k:f");
    await until(() => entered === 1, "the place is taken");
    await assertFull(await getv(r, "k:f"), ":f");
    g.open();
    await held;
  });
});
