// ADR 0036 section 17: a webhook delivery's body read is charged to the sender's key before its first byte, and its run
// to the verb owner's webhook account once the signature verifies, after step 6 and before the replay claim.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, eventually, MiB, refusedRoot, spyBody, until } from "./admission.helpers.ts";
import { MAY_HAVE_WRITTEN, WEBHOOK_FULL } from "./clientTexts.helpers.ts";
import { type Rig, seed } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { fail, text } from "./object.helpers.ts";
import { dep, putRef } from "./webhook.helpers.ts";
import { BODY, PATH, type PRig, PUBLIC, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const TARGET = `${BASE}/act${PATH}`;

// A delivery request with a body the test controls, sent as the anonymous sender (no x-as).
const raw = (
  r: PRig,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Promise<Response> =>
  r.core.fetch(
    new Request(`http://localhost${TARGET}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...headers },
      body,
      duplex: "half",
    } as RequestInit),
    {},
    TARGET,
  );

// A body that stays open until `end()`; `pulls` counts the core's own reads, so it says a read started.
function stalled() {
  let pulls = 0;
  let end: () => void = () => {};
  const gate = new Promise<void>((res) => {
    end = res;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        pulls++;
        await gate;
        c.close();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    end,
    get pulls() {
      return pulls;
    },
  };
}

// Makes the verb wait until `open()`, so a delivery's run is held while the test counts what the owner holds.
function holdRuns(r: PRig) {
  let open: () => void = () => {};
  const gate = new Promise<void>((res) => {
    open = res;
  });
  // A valve, so a held run that should have been refused fails its assertion instead of hanging the suite.
  setTimeout(() => open(), 3000).unref();
  r.run(async () => {
    await gate;
    return "ok";
  });
  return open;
}

const id = (n: number) => `msg_${n}`;
const msg = (n: number) => new Uint8Array([n, 0x7b, 0x7d]);

// The anonymous bucket is held by a read in flight: returns once the core has started reading its body.
async function fillAnonymous(r: PRig) {
  const s = stalled();
  const held = raw(r, s.body);
  await until(() => s.pulls > 0, "the stalled read has its slot");
  return { s, held };
}

describe("a delivery's read is charged to the sender (the anonymous bucket)", () => {
  it("is 429 quota, nothing ran, Retry-After 1 and its body unread when the bucket is full; the owner's share is untouched", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 1 }) });
    await ready(r);
    const { s, held } = await fillAnonymous(r);
    const spy = spyBody([BODY]);
    const res = await raw(r, spy.body);
    await refusedRoot(res, 429, "quota");
    assert.equal(spy.pulls, 0, "no byte of the refused delivery's body was read");
    assert.equal(r.runs.length, 0);
    s.end();
    await held;
    // The owner's one call was never spent: the next delivery runs.
    assert.equal((await send(r, { id: id(1), body: msg(1) })).status, 200);
  });

  it("a bad-signature delivery is 403, not 429, while a running delivery holds the owner's one call", async () => {
    const r = pipeRig({ admission: adm({ calls: 1 }) });
    await ready(r);
    const open = holdRuns(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the first delivery's run holds the owner's call");
    // Refused at step 6, it never reached the owner's share, which a 429 would show.
    await assertProblem(await send(r, { headers: {}, id: id(2) }), 403, "signature-invalid");
    open();
    assert.equal((await first).status, 200);
  });

  it("on an open host has no key, so a full bucket refuses nothing", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 1 }), configured: false });
    await ready(r);
    const { s, held } = await fillAnonymous(r);
    assert.equal((await send(r, { id: id(1), body: msg(1) })).status, 200);
    s.end();
    await held;
  });

  it("only maxBytes counts on an open host: a read that cannot fit it is 503", async () => {
    const r = pipeRig({
      admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }),
      configured: false,
    });
    await ready(r);
    // The read holds 9 MiB, the run's tree another 9 MiB while both are counted.
    await refusedRoot(
      await send(r, { id: id(1), body: new Uint8Array(9 * MiB).fill(7) }),
      503,
      "unavailable",
    );
  });

  it("a declared length over webhooks.maxBytes is step 1's 413, before admission, even with the bucket full", async () => {
    const r = pipeRig({ admission: adm({ anonCalls: 1 }), webhooks: { maxBytes: 1024 } });
    await ready(r);
    const { s, held } = await fillAnonymous(r);
    const spy = spyBody([new Uint8Array(2000)]);
    const res = await raw(r, spy.body, { "content-length": "2000" });
    await assertProblem(res, 413, "payload-too-large");
    assert.equal(spy.pulls, 0);
    s.end();
    await held;
  });
});

describe("a delivery refused at steps 2 to 6", () => {
  it("spends nothing of the owner's share and gives its read slot back on the answer", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 1 }) });
    await ready(r);
    for (let i = 0; i < 3; i++) {
      // One slot in each bucket: a slot kept after a 403 would refuse the next request 429.
      await assertProblem(await send(r, { headers: {}, id: id(i) }), 403, "signature-invalid");
    }
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0);
    assert.equal((await send(r, { id: id(9), body: msg(9) })).status, 200);
  });
});

describe("a verified delivery's run is charged to the verb owner's webhook account", () => {
  it("at the webhook account's call limit is 429 quota after step 6, with no claim and no account charge, and a resend later runs", async () => {
    // The anonymous bucket has room, so only the webhook account's single call can refuse.
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await ready(r);
    const open = holdRuns(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the first delivery's run holds the owner's call");
    const refused = await send(r, { id: id(2), body: msg(2) });
    await refusedRoot(refused, 429, "quota");
    assert.equal(r.runs.length, 1, "the refused delivery did not run");
    assert.equal(r.rec.claims.length, 1, "only the first delivery took a claim");
    assert.equal(r.rec.charges.length, 1, "only the first delivery was charged to the account");
    open();
    assert.equal((await first).status, 200);
    const again = await send(r, { id: id(2), body: msg(2) });
    assert.equal(again.status, 200);
    assert.equal(
      again.headers.get("restact-webhook-replay"),
      null,
      "the resend ran, it was no replay",
    );
    assert.equal(r.runs.length, 2);
  });

  it("is 503 unavailable when the server's total cannot hold the run's tree beside the read still counted", async () => {
    const r = pipeRig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    await ready(r);
    const res = await send(r, { id: id(1), body: new Uint8Array(9 * MiB).fill(7) });
    await refusedRoot(res, 503, "unavailable");
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0);
    assert.equal(r.rec.charges.length, 0);
  });

  it("releases the read's tree once the run's is entered: the sender's bucket has its slot back while the verb runs", async () => {
    const r = pipeRig({ admission: adm({ calls: 2, anonCalls: 1 }) });
    await ready(r);
    const open = holdRuns(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the run is on");
    // The bucket holds one call: a second delivery's read is admitted only if the first gave its read slot back.
    const second = send(r, { id: id(2), body: msg(2) });
    await until(() => r.runs.length === 2, "a second delivery was admitted while the first runs");
    open();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
  });

  it("keeps the anonymous principal's authority: its write on an authentication host is still 401", async () => {
    const r = pipeRig({ admission: adm() });
    await ready(r);
    r.run((o) => o.set?.("k", text("v")));
    await assertProblem(await send(r), 401, "unauthorized");
  });

  it("charges a composed child to the owner's webhook account, not her own key: at calls 1 the child is refused with the account's text while her own call is admitted, at calls 2 it runs", async () => {
    const deployPair = async (r: PRig) => {
      await putRef(r as unknown as Rig);
      const parent = await dep(r as unknown as Rig, {
        over: { verify: r.scheme, calls: "c/d:w" },
        src: "PARENT",
      });
      assert.equal(parent.status, 201, await parent.clone().text());
      await seed(r.inner, "/a/b", { owner: "alice", policy: PUBLIC, members: {} });
      const child = await deploy(r, "c/d:w", {
        as: "alice",
        kind: "function",
        query: "http=true&exec=public",
        src: "CHILD",
      });
      assert.equal(child.status, 201, await child.clone().text());
    };
    const composing = (r: PRig, gate?: Promise<void>) =>
      r.run(async (_o, c) => {
        if (c.source !== "PARENT") return "ok";
        await gate;
        const imp = (
          c.opts.imports as {
            compose: { invoke(r: string, i: Uint8Array, o: unknown): Promise<unknown> };
          }
        ).compose;
        return imp.invoke("c/d:w", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
      });
    const childRuns = (r: PRig) => r.runs.filter((x) => x.source === "CHILD").length;

    // The anonymous bucket has room, so only the owner's single call can refuse the child.
    const one = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await deployPair(one);
    const own = await deploy(one, "g/h:o", {
      as: "alice",
      kind: "action",
      query: "http=true&exec=public",
      src: "OWN",
    });
    assert.equal(own.status, 201, await own.clone().text());
    let open: () => void = () => {};
    const gate = new Promise<void>((res) => {
      open = res;
    });
    setTimeout(() => open(), 3000).unref();
    composing(one, gate);
    const first = send(one, { id: id(1), body: msg(1) });
    await until(() => one.runs.length === 1, "the parent holds the webhook account's one call");
    // Her own key is free: the parent is charged to the webhook account, so her own call runs.
    const ownCall = await one.call("POST", "/g/h:o", { as: "alice", body: "x" });
    assert.equal(ownCall.status, 200, "her own call is not refused by the delivery");
    open();
    const refused = await first;
    const b = await assertProblem(refused, 429, "quota");
    assert.ok(
      String(b.detail).includes(WEBHOOK_FULL),
      `detail names the webhook account: ${b.detail}`,
    );
    assert.ok(String(b.detail).includes(MAY_HAVE_WRITTEN), `the parent had begun: ${b.detail}`);
    assert.equal(childRuns(one), 0, "the child never ran");

    const two = pipeRig({ admission: adm({ calls: 2, anonCalls: 8 }) });
    await deployPair(two);
    composing(two);
    assert.equal((await send(two, { id: id(1), body: msg(1) })).status, 200);
    assert.equal(childRuns(two), 1);
  });
});

describe("no slot leaks on any way a delivery ends", () => {
  it("a verb error, a runner throw, a replay, an exhausted account and a bad signature each leave both buckets free", async () => {
    const r = pipeRig({
      admission: adm({ calls: 1, anonCalls: 1 }),
      webhooks: { deliveriesPerDay: 100 },
    });
    await ready(r);
    const good = async (n: number) =>
      assert.equal((await send(r, { id: id(n), body: msg(n) })).status, 200, `delivery ${n}`);

    r.run(() => fail("internal"));
    const failed = await send(r, { id: id(1), body: msg(1) });
    assert.ok(failed.status >= 400, "the verb's error answers");
    r.run(() => "ok");
    await good(2);

    r.run(() => {
      throw new Error("boom");
    });
    const threw = await send(r, { id: id(3), body: msg(3) });
    assert.ok(threw.status >= 500, "a runner throw is a server fault");
    r.run(() => "ok");
    await good(4);

    // The same delivery again is a replay, answered at step 7 after the owner's tree was entered.
    const t = Math.floor(Date.now() / 1000);
    assert.equal((await send(r, { id: id(5), body: msg(5), t })).status, 200);
    assert.equal(
      (await send(r, { id: id(5), body: msg(5), t })).headers.get("restact-webhook-replay"),
      "1",
    );
    await good(6);

    await assertProblem(await send(r, { headers: {}, id: id(7) }), 403, "signature-invalid");
    await good(8);
  });

  it("an exhausted webhook account leaves both buckets free", async () => {
    const r = pipeRig({
      admission: adm({ calls: 1, anonCalls: 1 }),
      webhooks: { deliveriesPerDay: 1 },
    });
    await ready(r);
    assert.equal((await send(r, { id: id(1), body: msg(1) })).status, 200);
    // The account's refusal carries no Retry-After; admission's does, so a leaked slot would show here.
    for (const n of [2, 3]) {
      const res = await send(r, { id: id(n), body: msg(n) });
      const b = await assertProblem(res, 429, "quota");
      assert.match(String(b.detail), /webhook account is exhausted/);
      assert.equal(res.headers.get("retry-after"), null, "the account's answer, not admission's");
    }
  });

  it("a verb that outlives the request deadline gives both slots back", async (t) => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 1 }), requestTimeoutMs: 300 });
    await ready(r);
    // The verb never settles until the test opens the gate after its assertions, so only the tree deadline and its
    // grace can free the slots.
    let open: () => void = () => {};
    const gate = new Promise<void>((res) => {
      open = res;
    });
    t.after(() => open());
    r.run(async () => {
      await gate;
      return "late";
    });
    // The stub runner does not answer the deadline, so this request settles only when the gate opens.
    const slow = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the verb is running");
    r.run(() => "ok");
    await refusedRoot(await send(r, { id: id(2), body: msg(2) }), 429, "quota");
    // The slots come back by the tree deadline and its grace at the latest, with the verb still running.
    const next = await eventually(() => send(r, { id: id(2), body: msg(2) }));
    assert.equal(next.status, 200);
    open();
    await slow;
  });

  it("a client that drops the connection mid-body gives the sender's slot back", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 1 }) });
    await ready(r);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulls++;
          if (pulls === 1) c.enqueue(new Uint8Array(4));
          else c.error(new Error("connection reset"));
        },
      },
      { highWaterMark: 0 },
    );
    await raw(r, body).catch(() => undefined);
    const next = await eventually(() => send(r, { id: id(1), body: msg(1) }));
    assert.equal(next.status, 200);
  });
});
