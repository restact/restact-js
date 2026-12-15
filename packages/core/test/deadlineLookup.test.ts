// The request deadline at the steps before a verb runs (#240, the request deadline record, sections 2 and 4): the principal provider, the
// route lookup and discovery. Time is the mocked clock; a store call is a held promise the test releases.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  answered,
  callVerb,
  clock,
  DETAIL,
  deployed,
  flush,
  gate,
  MS,
  noUnhandled,
  until,
  withDeadline,
} from "./deadline.helpers.ts";
import { ANON, assertProblem, BASE, DISCOVERY, fakeProvider, makeCore } from "./helpers.ts";

const timeout = async (p: Promise<Response>) => {
  const body = await assertProblem(await answered(p), 504, "timeout");
  assert.equal(body.detail, DETAIL, "the fixed detail");
};

describe("a slow lookup ends the request at the deadline", () => {
  it("candidates held past the deadline is 504 timeout (with the fixed detail)", async (t) => {
    const { c, slow, r } = await deployed(t);
    slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(MS - 1);
    await c.advance(1);
    await timeout(p);
  });

  it("get held past the deadline is 504 timeout", async (t) => {
    const { c, slow, r } = await deployed(t);
    slow.hold("verbs.get");
    const p = callVerb(r);
    await slow.reached("verbs.get");
    await c.advance(MS);
    await timeout(p);
  });

  it("discovery with list held past the deadline is 504 timeout", async (t) => {
    const { c, slow, r } = await deployed(t);
    slow.hold("verbs.list");
    const p = r.core.fetch(
      new Request(`http://localhost${DISCOVERY}`, { headers: { "x-as": "alice" } }),
      {},
      DISCOVERY,
    );
    await slow.reached("verbs.list");
    await c.advance(MS);
    await timeout(p);
  });

  it("a rejection seen after the deadline is 504, not the store's 503", async (t) => {
    const { c, slow, r } = await deployed(t);
    const h = slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    // The clock passes `at` while the timer has not fired: the clock decides.
    await c.skew(MS);
    await h.fail(new Error("db down"));
    await timeout(p);
  });

  it("a rejection before the deadline is still 503, and the store was given the request's live signal", async (t) => {
    const { c, slow, r } = await deployed(t);
    const h = slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(MS - 1);
    await h.fail(new Error("db down"));
    await assertProblem(await answered(p), 503, "unavailable");
    const sig = slow.calls.find((x) => x.method === "candidates")?.signal;
    assert.ok(sig instanceof AbortSignal, "the store call got opts.signal");
    // Ended by the answer, not by the deadline.
    assert.equal(
      (sig.reason as Error | undefined)?.name,
      "AbortError",
      "the signal was live until the answer",
    );
  });

  it("no store call is made once the deadline has passed", async (t) => {
    const { c, slow, r } = await deployed(t);
    const h = slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.skew(MS);
    await h.release();
    await timeout(p);
    assert.deepEqual(slow.methods("verbs"), ["verbs.candidates"], "get was never called");
  });

  it("a store promise that rejects after the 504 is not an unhandled rejection", async (t) => {
    const un = noUnhandled(t);
    const { c, slow, r } = await deployed(t);
    const h = slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(MS);
    await timeout(p);
    await h.fail(new Error("late"));
    await un.check();
  });
});

describe("the signal the stores get", () => {
  it("it is the request's, aborts at the deadline with a TimeoutError, and not before", async (t) => {
    const { c, slow, r } = await deployed(t);
    slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    const sig = slow.calls.find((x) => x.method === "candidates")?.signal;
    assert.ok(sig instanceof AbortSignal, "the store call got opts.signal");
    await c.advance(MS - 1);
    assert.equal(sig.aborted, false);
    await c.advance(1);
    assert.equal(sig.aborted, true);
    assert.equal((sig.reason as Error | undefined)?.name, "TimeoutError");
    await timeout(p);
  });

  it("a request that has finished ends its signal, and its timer never fires afterwards", async (t) => {
    const { c, slow, r } = await deployed(t, { keepSync: true });
    const res = await r.call("GET", "/k:v", { as: "alice" });
    assert.ok(res.status < 500);
    const sig = slow.calls.find((x) => x.method === "candidates")?.signal;
    assert.ok(sig instanceof AbortSignal, "a sync-path store call still got the signal");
    assert.equal((sig.reason as Error | undefined)?.name, "AbortError", "the answer ended it");
    await c.advance(MS * 2);
    assert.equal((sig.reason as Error | undefined)?.name, "AbortError", "the timer never fired");
  });
});

describe("the principal provider", () => {
  it("authenticate held past the deadline is 504 and was not handed the signal", async (t) => {
    const c = clock(t);
    const g = gate();
    const seen: unknown[][] = [];
    const core = makeCore(
      withDeadline(MS, {
        principal: fakeProvider(undefined, {
          authenticate(req: Request, ...rest: unknown[]) {
            seen.push([req, ...rest]);
            return g.p.then(() => ({ principal: ANON }));
          },
        }),
      }),
    );
    const target = `${BASE}/v1/k:v`;
    const p = core.fetch(
      new Request(`http://localhost${target}`, { method: "POST", body: "x" }),
      {},
      target,
    );
    await until(() => seen.length > 0, "authenticate called");
    await c.advance(MS);
    await timeout(p);
    // The provider keeps main's (request, host) and is handed no signal.
    assert.equal(seen[0]?.length, 2, "authenticate(request, host)");
    // The Request itself has a `signal` of the client's; only the arguments after it are the core's to add.
    for (const a of (seen[0] ?? []).slice(1)) {
      assert.equal(a instanceof AbortSignal, false);
      assert.equal(
        a !== null && typeof a === "object" && "signal" in a,
        false,
        "no argument carries a signal",
      );
    }
    g.open();
    await flush();
  });
});
