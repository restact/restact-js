// ADR 0040 section 5: a native frame is answered at its limit, the context is revoked, and the handler's late outcome goes
// nowhere. Real timers with short walls, as the ADR says: the handler is host code the core cannot stop, so the
// race with the clock is the behaviour. Every wait is bounded.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm } from "./admission.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { DETAIL, MS } from "./deadline.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import {
  act,
  type Ctx,
  enc,
  fixed,
  flush,
  fn,
  gate,
  getv,
  MAY_HAVE_WRITTEN,
  modal,
  noUnhandled,
  nrig,
  post,
  until,
  verbProblem,
} from "./native.helpers.ts";
import { OPEN, PAIR } from "./setSubject.helpers.ts";

const WALL = 200;
// A timer may fire a millisecond early; the ADR's bound is "no earlier than the wall", read to the millisecond.
const EARLY = 1;

describe("a handler past its wall", () => {
  it("that never settles is answered 504 timeout within the wall's tolerance, and its caller's admission slot is free", async () => {
    const m = modal();
    const r = nrig([act("a:v", m.handler, { wallMs: WALL })], { admission: adm({ calls: 1 }) });
    const t0 = performance.now();
    const res = await post(r, "a:v", { body: "hang" });
    const took = performance.now() - t0;
    const b = await verbProblem(res, 504, "timeout", ":v");
    assert.ok(took >= WALL - EARLY, `no earlier than the wall: ${took} ms`);
    assert.ok(took <= WALL + 250, `within the 250 ms tolerance: ${took} ms`);
    assert.ok(
      String(b.detail).includes(MAY_HAVE_WRITTEN),
      "a root labels it may have written: the handler was called",
    );
    assert.equal(m.entered, 1);
    // At a per-caller limit of one, a second call is admitted only if the first one's slot was released at its 504.
    const again = await post(r, "a:v", { body: "ok" });
    assert.equal(again.status, 200, "the slot is free: not 429");
    m.gate.open();
  });

  it("that resolves after its wall: 504, and the late bytes reach no response and no idempotency record", async () => {
    const m = modal();
    const ledger = recordingLedger();
    const r = nrig([act("a:v", m.handler, { wallMs: WALL })], {
      idempotency: { ledger: ledger.ledger },
    });
    const res = await post(r, "a:v", { body: "hang", headers: { "idempotency-key": "late-1" } });
    await verbProblem(res, 504, "timeout", ":v");
    m.gate.open();
    await until(() => m.settled === 1, "the handler settled");
    await flush();
    assert.equal(ledger.claims.length, 1, "the claim was made: the interception fired");
    assert.equal(ledger.accepts.length, 0, "the late value was recorded as no answer");
    assert.equal(ledger.releases.length, 1, "a 504 releases the claim");
  });

  it("that rejects after its wall: 504, and no unhandled rejection", async (t) => {
    const un = noUnhandled(t);
    const m = modal();
    const r = nrig([act("a:v", m.handler, { wallMs: WALL })]);
    await verbProblem(await post(r, "a:v", { body: "hang-throw" }), 504, "timeout", ":v");
    m.gate.open();
    await until(() => m.settled === 1, "the handler settled");
    await un.check();
  });

  it("a function at its wall is 504 over GET as well", async () => {
    const g = gate();
    const r = nrig([fn("a:f", () => g.p.then(() => enc("x")), { wallMs: WALL })]);
    await verbProblem(await getv(r, "a:f"), 504, "timeout", ":f");
    g.open();
  });
});

describe("ctx.signal", () => {
  it("aborts at the wall with a TimeoutError reason", async () => {
    const m = modal();
    const r = nrig([act("a:v", m.handler, { wallMs: WALL })]);
    const res = await post(r, "a:v", { body: "sig" });
    assert.equal(res.status, 504);
    assert.equal(m.signals.length, 1);
    await until(() => m.settled === 1, "the handler saw the abort");
    const sig = m.signals[0] as AbortSignal;
    assert.equal(sig.aborted, true);
    assert.equal((sig.reason as { name?: string }).name, "TimeoutError");
  });

  it("aborts when the request deadline passes, and the 504 carries the request deadline's fixed detail", async () => {
    const m = modal();
    const r = nrig([act("a:v", m.handler)], { requestTimeoutMs: WALL });
    const res = await post(r, "a:v", { body: "sig" });
    const b = await verbProblem(res, 504, "timeout", ":v");
    assert.equal(b.detail, DETAIL);
    await until(() => m.settled === 1, "the handler saw the abort");
    assert.equal((m.signals[0] as AbortSignal).aborted, true);
  });

  it("a request deadline longer than the wall leaves the wall's own detail", async () => {
    const m = modal();
    const r = nrig([act("a:v", m.handler, { wallMs: WALL })], { requestTimeoutMs: MS });
    const b = await verbProblem(await post(r, "a:v", { body: "sig" }), 504, "timeout", ":v");
    assert.notEqual(b.detail, DETAIL);
  });
});

describe("after the 504 the context is revoked", () => {
  it("objects and compose reject with REVOKED, no store is read, no child runs, and log drops the line", async () => {
    const seen = gate();
    const lines: string[] = [];
    const outcome: Record<string, unknown> = {};
    let mark = 0;
    const r = nrig(
      [
        act(
          "a/b:v",
          async (c: Ctx) => {
            c.log("before");
            await new Promise<void>((res) =>
              c.signal.addEventListener("abort", () => res(), { once: true }),
            );
            await flush(2);
            mark = r.spy.calls.length;
            const calls: Record<string, () => Promise<unknown>> = {
              set: () => c.objects.set("n", 1),
              get: () => c.objects.get("n"),
              setAt: () => c.objects.setAt("x/y", "n", 1),
              compose: () => c.compose("a/b:child", enc("x")),
            };
            for (const [k, f] of Object.entries(calls)) {
              outcome[k] = await f().then(
                () => "resolved",
                (e: { code?: string; message?: string }) => [e.code, e.message],
              );
            }
            c.log("after");
            seen.open();
            return enc("late");
          },
          { wallMs: WALL },
        ),
        act("a/b:child", () => enc("child")),
      ],
      { objectBinding: "implicit", noAnchors: true, log: (e) => lines.push(e.line) },
    );
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.equal(res.status, 504);
    await Promise.race([
      seen.p,
      new Promise((_, no) => setTimeout(() => no(new Error("the handler never finished")), 5000)),
    ]);
    for (const k of ["set", "get", "setAt", "compose"]) {
      assert.deepEqual(
        outcome[k],
        ["timeout", fixed("REVOKED")],
        `${k} rejects with timeout and REVOKED`,
      );
    }
    assert.equal(r.spy.calls.length, mark, "the store saw no call after the 504");
    assert.equal(r.stub.calls.length, 0, "no child ran");
    assert.ok(lines.includes("before"), "the sink works: the line sent before the end arrived");
    assert.ok(!lines.includes("after"), "the line sent after the end was dropped");
  });

  it("a set on the bound object by a handler that then hangs stores nothing", async () => {
    const g = gate();
    const r = nrig(
      [
        act(
          "a/b:v",
          async (c: Ctx) => {
            await c.objects.set("n", 1);
            await g.p;
            return enc("x");
          },
          { wallMs: WALL },
        ),
      ],
      { objectBinding: "implicit", noAnchors: true },
    );
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.equal(res.status, 504);
    g.open();
    await flush(4);
    assert.ok(
      !("n" in ((await r.inner.getObject("/a/b"))?.members ?? {})),
      "the buffered write was dropped",
    );
  });
});

describe("step 13: a request deadline that passed while the frame was being built", () => {
  // The identity step awaits crypto.subtle, which the request's signal does not gate. A timer that fires inside that
  // await aborts the signal while the clock has not yet read the deadline, so only an expired() check catches it.
  it("is answered with the request deadline's 504 and the handler is never called with an aborted signal", async (t) => {
    const calls: boolean[] = [];
    const r = nrig(
      [
        fn("a:f", (c: Ctx) => {
          calls.push(c.signal.aborted);
          return enc("x");
        }),
        fn("a:probe", () => enc("p")),
      ],
      { identity: PAIR, requestTimeoutMs: MS },
    );
    // Registered at all: without this a missing feature would read as "the window does not exist" and skip.
    assert.equal((await getv(r, "a:probe")).status, 200, "a native function is served");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let fired = 0;
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    t.mock.method(crypto.subtle, "sign", (...a: Parameters<typeof sign>) => {
      fired++;
      t.mock.timers.tick(MS); // the deadline's timer fires: the signal aborts, the clock does not move
      return sign(...a);
    });
    const res = await getv(r, "a:f");
    if (fired === 0) {
      t.skip("the identity view is not computed for a native frame, so the window does not exist");
      return;
    }
    assert.equal(calls.length, 0, `the handler was called with signal.aborted = ${calls[0]}`);
    const b = await verbProblem(res, 504, "timeout", ":f");
    assert.equal(b.detail, DETAIL);
  });
});
