// A store that ignores the signal stays correct (#240, the request deadline record, section 6): after the 504 its write
// still lands, once, and the next request sees a consistent state. Every store here is the memory store behind the
// slow wrapper, which records the signal each call carried and acts on none of it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PATH, rig, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { json, objectRig, seed as seedObject } from "./object.helpers.ts";

const timeout = async (p: Promise<Response>) => {
  const body = await assertProblem(await answeredAfter(p), 504, "timeout");
  assert.equal(body.detail, DETAIL, "the fixed detail");
};
type Opts = NonNullable<Parameters<typeof objectRig>[0]>;

describe("a store that ignores the signal", () => {
  it("a data-plane write lands once after the 504, and the next request sees it", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ objects: slow.objects, requestTimeoutMs: MS });
    const v0 = await seed(r.inner, PATH, { members: { n: 1 } });
    slow.calls.length = 0;
    const h = slow.hold("objects.putObject");
    const p = r.call("PUT", PATH, { as: "alice", body: { n: 2 } });
    await slow.reached("objects.putObject");
    await c.advance(MS);
    await timeout(p);
    const sig = slow.calls.find((x) => x.method === "putObject")?.signal;
    assert.ok(sig instanceof AbortSignal, "the write was given opts.signal");
    assert.equal(sig.aborted, true, "it was aborted by the deadline");
    await h.release();
    const after = await r.inner.getObject(PATH);
    assert.deepEqual(after?.members, { n: 2 }, "the write landed although its signal was aborted");
    assert.notEqual(after?.version, v0, "the version moved");
    const get = await r.call("GET", PATH, { as: "alice" });
    assert.deepEqual(await get.json(), { n: 2 });
    const next = await r.call("PUT", PATH, { as: "alice", body: { n: 3 } });
    assert.ok(next.status < 300, `the next write answers ${next.status}`);
    const last = await r.inner.getObject(PATH);
    assert.deepEqual(last?.members, { n: 3 });
    assert.notEqual(last?.version, after?.version, "one bump for each write");
    assert.equal(
      slow.methods("objects").filter((m) => m === "objects.putObject").length,
      2,
      "the stopped request made no second attempt",
    );
  });

  it("a verb's commit held across the deadline lands once, and the next call commits on top of it", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const opts = { objects: slow.objects, verbs: slow.verbs, requestTimeoutMs: MS } as Opts;
    const r = objectRig(opts);
    await seedObject(r.inner, "/a/b", { members: { n: 0 } });
    assert.equal((await deploy(r, "a/b:v", { as: "alice" })).status, 201);
    let runs = 0;
    r.use(async (o) => {
      runs++;
      await o.set?.("n", json(String(runs)));
      return "done";
    });
    slow.calls.length = 0;
    const h = slow.queue("objects.putObject");
    const p = r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    await slow.reached("objects.putObject");
    await c.advance(MS);
    await timeout(p);
    await h.release();
    assert.deepEqual(
      (await r.inner.getObject("/a/b"))?.members,
      { n: 1 },
      "the first commit landed",
    );
    const next = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.equal(next.status, 200);
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 2 });
    assert.equal(
      slow.methods("objects").filter((m) => m === "objects.putObject").length,
      2,
      "one write for each request",
    );
  });

  it("a deploy held across the deadline lands once, and a second deploy replaces it", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ verbs: slow.verbs, requestTimeoutMs: MS });
    // the first deploy is a strict create, written through putBound (ADR 0027); the second is a replace, also bound
    const h = slow.hold("verbs.putBound");
    const p = deploy(r, "n:w", { as: "alice" });
    await slow.reached("verbs.putBound");
    await c.advance(MS);
    await timeout(p);
    const sig = slow.calls.find((x) => x.method === "putBound")?.signal;
    assert.ok(sig instanceof AbortSignal && sig.aborted, "the put's signal was aborted");
    await h.release();
    const v1 = (await r.innerVerbs.get("n", "w"))?.version;
    assert.ok(v1, "the record landed");
    const again = await deploy(r, "n:w", { as: "alice", src: "export default () => 'again'" });
    assert.ok(again.status < 300, `the second deploy answers ${again.status}`);
    const v2 = (await r.innerVerbs.get("n", "w"))?.version;
    assert.notEqual(v2, v1, "one bump for each deploy");
  });
});
