// The request deadline under contention (#240, the request deadline record, sections 3 and 6): a runner with one slot is held by one tree,
// and the deadline of a second tree ends its queued job. Time is the mocked clock; the slot is a held promise.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { calls } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import {
  answered,
  answeredAfter,
  clock,
  DETAIL,
  flush,
  isPending,
  MS,
  slowStore,
  until,
} from "./deadline.helpers.ts";
import { fifoRunner } from "./deadlineQueue.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";

// Tree A (a:v) holds the slot. Tree B (b:v, a root; or b:p, a parent calling the child b:c) enters first, but its
// lookup is held 4 s, so it reaches the runner after A took the slot and its deadline is 1 s before A's.
async function contended(t: TestContext) {
  const c = clock(t);
  const slow = slowStore(t);
  const runner = fifoRunner();
  const r = rig({
    runner,
    objects: slow.objects,
    verbs: slow.verbs,
    requestTimeoutMs: MS,
  });
  await put(r, "a:v", { src: "hold:a" });
  await put(r, "b:v", { src: "quick" });
  await put(r, "b:c", { src: "quick" });
  await put(r, "b:p", { src: "call:b:c", query: calls("b:c") });
  slow.calls.length = 0;
  r.spy.calls.length = 0;
  r.verbs.calls.length = 0;
  runner.calls.length = 0;
  const post = (route: string) => r.call("POST", `/${route}`, { as: "alice", body: "x" });
  // B starts at 0 and is held at its lookup; A starts at 1 s and takes the slot; B's lookup ends at 5 s.
  async function bQueuedBehindA(route: string) {
    const lookup = slow.queue("verbs.candidates");
    const b = post(route);
    await slow.reached("verbs.candidates");
    await c.advance(1_000);
    const a = post("a:v");
    await until(() => runner.started.length >= 1, "A took the slot");
    await c.advance(4_000);
    assert.deepEqual(runner.started, ["hold:a"], "A holds the slot");
    await lookup.release();
    await until(() => runner.queued().length >= 1, "B reached the queue");
    return { a, b };
  }
  return { c, slow, runner, r, bQueuedBehindA };
}

describe("a tree queued behind a busy slot ends at its own deadline", () => {
  it("B's root waits in the queue; at B's deadline it answers 504, its job never runs, and A finishes", async (t) => {
    const { c, slow, runner, r, bQueuedBehindA } = await contended(t);
    const { a, b } = await bQueuedBehindA("b:v");
    assert.deepEqual(runner.queued(), ["quick"], "B's root waits behind A");
    await c.advance(5_000); // 10 s after B began: its deadline, 1 s before A's
    const res = await answeredAfter(b);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.deepEqual(runner.queued(), [], "B's job left the queue");
    assert.deepEqual(runner.started, ["hold:a"], "B's job never ran");
    assert.equal(r.spy.calls.filter((x) => x === "putObject").length, 0);
    assert.equal(slow.methods("verbs").includes("verbs.put"), false);
    assert.equal(await isPending(a), true, "A has 1 s left");
    await runner.open("a");
    assert.equal((await answered(a)).status, 200, "A is untouched");
  });

  it("B's child waits in the queue; the child's timeout reaches the parent, which answers 504", async (t) => {
    const { c, runner, bQueuedBehindA } = await contended(t);
    const { a, b } = await bQueuedBehindA("b:p");
    assert.deepEqual(
      runner.queued(),
      ["quick"],
      "the child waits behind A, the parent holds no slot",
    );
    await c.advance(5_000);
    const res = await answeredAfter(b);
    assert.equal((await assertProblem(res, 504, "timeout")).restact_code, "timeout");
    assert.deepEqual(runner.childCodes, ["timeout"], "the child's 504 settled to the parent");
    assert.deepEqual(runner.queued(), [], "the child left the queue");
    assert.deepEqual(runner.started, ["hold:a", "call:b:c"], "the child never ran");
    await runner.open("a");
    assert.equal((await answered(a)).status, 200, "A is untouched");
    await flush();
  });
});
