// The request deadline's end (#657): once the root has answered, done() aborts the request's signal with an
// AbortError (not the TimeoutError of the deadline), so a store call an orphaned host import still has in flight is told
// to stop and its gate rejects at once, instead of waiting on the store's own timeouts.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { RequestTimeout, startDeadline } from "../src/deadline.ts";
import {
  answeredAfter,
  clock,
  flush,
  isPending,
  MS,
  slowStore,
  until,
} from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { who } from "./invoke.helpers.ts";
import { objectRig, seed } from "./object.helpers.ts";

describe("startDeadline: done() ends the request", () => {
  it("aborts the signal with an AbortError, not the deadline's TimeoutError", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    assert.equal(dl.signal.aborted, false);
    done();
    assert.equal(dl.signal.aborted, true, "the signal is aborted");
    assert.equal((dl.signal.reason as Error).name, "AbortError");
  });

  it("rejects a gate still pending with RequestTimeout, and the call saw the signal", async (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    let seen: AbortSignal | undefined;
    const p = Promise.resolve(
      dl.gate<string>((o) => {
        seen = o.signal;
        return new Promise<string>(() => {});
      }),
    );
    const out = p.then(
      () => "resolved",
      (e: unknown) => e,
    );
    await flush();
    assert.equal(await isPending(out), true, "the gate waits while the request runs");
    done();
    await flush(2);
    assert.equal(seen?.aborted, true, "the call's signal is aborted");
    assert.ok((await out) instanceof RequestTimeout, "the gate rejected with RequestTimeout");
  });

  it("a gate started after done() throws at once and never calls its function", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    done();
    let called = false;
    assert.throws(
      () =>
        dl.gate(() => {
          called = true;
          return 1;
        }),
      RequestTimeout,
    );
    assert.equal(called, false);
  });

  // An abort lands once, so the reason alone cannot show the timer went: a timer left behind would hold the request's
  // controller, and keep a process alive, until the deadline.
  it("done() clears the deadline's timer", (t) => {
    const set = t.mock.method(globalThis, "setTimeout");
    const clear = t.mock.method(globalThis, "clearTimeout");
    const { done } = startDeadline(MS);
    assert.equal(set.mock.callCount(), 1, "the deadline set one timer");
    const handle = set.mock.calls[0]?.result;
    done();
    assert.ok(
      clear.mock.calls.some((c) => c.arguments[0] === handle),
      "done() cleared the deadline's own timer",
    );
  });
});

// A verb starts an object read and returns without awaiting it; the store holds the read. The read was a
// request's store call, so it must end with the request.
async function orphaned(t: TestContext) {
  const c = clock(t);
  const slow = slowStore(t);
  const r = objectRig({
    objects: (i) => slow.objects(i),
    requestTimeoutMs: MS,
  });
  await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
  const d = await deploy(r, "a/b:v", { as: "alice" });
  assert.equal(d.status, 201, "deploying the verb");
  slow.calls.length = 0;
  let orphanSettled = false;
  let before = -1;
  r.use(async (o) => {
    slow.hold("objects.getObject");
    before = slow.calls.length;
    // Not awaited: the verb returns while the read is held.
    void Promise.resolve(o.get?.("n")).then(
      () => {
        orphanSettled = true;
      },
      () => {
        orphanSettled = true;
      },
    );
    await slow.reached("objects.getObject", 1);
    return "done";
  });
  // The calls the verb's own read made, after the handler began.
  const read = () => slow.calls.slice(before).filter((x) => x.method === "getObject");
  return { c, slow, r, read, orphanSettled: () => orphanSettled };
}

describe("an orphaned host import's store call", () => {
  it("is told to stop once the request has answered (fetch)", async (t) => {
    const { r, read, orphanSettled } = await orphaned(t);
    const res = await answeredAfter(r.call("POST", "/a/b:v", { as: "alice", body: "x" }));
    assert.equal(res.status, 200);
    const calls = read();
    assert.ok(calls.length >= 1, "the verb's read reached the store (the hold fired)");
    assert.ok(
      calls.every((x) => x.signal instanceof AbortSignal),
      "the read carried the request's signal",
    );
    assert.ok(
      calls.every((x) => x.signal?.aborted === true),
      "the held read's signal is aborted after the answer",
    );
    await until(orphanSettled, "the orphaned import settled without a release");
  });

  it("is told to stop once core.invoke has returned", async (t) => {
    const { r, read, orphanSettled } = await orphaned(t);
    const out = await r.core.invoke("a/b:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true, "the call succeeded");
    const calls = read();
    assert.ok(calls.length >= 1, "the verb's read reached the store (the hold fired)");
    assert.ok(
      calls.every((x) => x.signal?.aborted === true),
      "the held read's signal is aborted after invoke returned",
    );
    await until(orphanSettled, "the orphaned import settled without a release");
  });
});
