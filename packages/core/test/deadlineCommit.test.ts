// The request deadline at the writes of a request (#240, ADR 0022 section 5): no new write once the deadline has passed,
// no rollback of one already issued (the contract of a refused commit). Time is the mocked clock; a write is a held
// promise the test releases, so "held across the deadline" is exact.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { PATH } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { json, losing, type ORig, objectRig, refusal, seed, text } from "./object.helpers.ts";

const SEEDED = { n: 1, keep: "k" };
const ADMIT = { read: ["public"], write: ["public"] };
const SHARED = "/@shared/a/{id}";

const timeout = async (p: Promise<Response>) => {
  const body = await assertProblem(await answeredAfter(p), 504, "timeout");
  assert.equal(body.detail, DETAIL, "choice 8: the fixed detail");
};
const puts = (r: ORig) => r.spy.calls.filter((c) => c === "putObject").length;
const members = async (r: ORig, path = "/a/b") => (await r.inner.getObject(path))?.members;

type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
// An object rig behind the slow wrapper with the clock mocked, /a/b seeded and the verb a/b:v (an HTTP verb a/b:h
// when `http`) deployed; the logs are cleared so a test counts only its own request.
async function rigged(
  t: TestContext,
  o: { http?: boolean; dataProperties?: unknown; lose?: Parameters<typeof losing>[0] } = {},
) {
  const c = clock(t);
  const slow = slowStore(t);
  const opts = {
    objects: (i) => slow.objects(o.lose ? losing(o.lose)(i) : i),
    verbs: slow.verbs,
    ...(o.http ? { http: true } : {}),
    ...(o.dataProperties === undefined ? {} : { dataProperties: o.dataProperties }),
    // requestTimeoutMs is not in the rig's options until the core takes it; objectRig passes the rest through to rig.
    requestTimeoutMs: MS,
  } as Opts;
  const r = objectRig(opts);
  await seed(r.inner, "/a/b", { members: SEEDED });
  await seed(r.inner, "/x/y", { members: { n: 1 } });
  const d = await deploy(r, o.http ? "a/b:h" : "a/b:v", {
    as: "alice",
    ...(o.http ? { query: "http=true" } : {}),
  });
  assert.equal(d.status, 201, "deploying the verb");
  slow.calls.length = 0;
  r.spy.calls.length = 0;
  r.verbs.calls.length = 0;
  return { c, slow, r };
}
const POST = (r: ORig, route = "a/b:v") => r.call("POST", `/${route}`, { as: "alice", body: "x" });

describe("a frame that returns at the deadline commits nothing", () => {
  it("a verb that sets its own object and returns at the deadline: 504, and no putObject", async (t) => {
    const { c, r } = await rigged(t);
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      await c.skew(MS);
      return "done";
    });
    // The handler moves the clock itself, so the answer is awaited whole rather than raced against a flush.
    const res = await POST(r);
    await timeout(Promise.resolve(res));
    assert.equal(puts(r), 0, "no write after the deadline");
    assert.deepEqual(await members(r), SEEDED);
  });
});

describe("a commit's writes: the first held across the deadline", () => {
  const shared = [{ pattern: "a/{id}", name: "count", scope: "shared", acl: ADMIT }];

  it("504; the issued write lands after release, the ones behind it are never made (R3)", async (t) => {
    const { c, slow, r } = await rigged(t, { http: true, dataProperties: shared });
    r.use(async (o) => {
      await o.set?.("count", json("5")); // the shared record: the commit's first write
      await o.set?.("n", json("2")); // the bound object
      await o.setAt?.("x/y", "v", json("1")); // a held path
      return "done";
    });
    const h = slow.queue("objects.putObject");
    const p = POST(r, "a/b:h");
    await slow.reached("objects.putObject");
    await c.advance(MS);
    await timeout(p);
    await h.release();
    assert.equal(puts(r), 1, "one putObject was issued");
    assert.deepEqual((await r.inner.getObject(SHARED))?.members, { count: 5 }, "it landed");
    assert.deepEqual(await members(r), SEEDED, "the bound object was never written");
    assert.deepEqual(await members(r, "/x/y"), { n: 1 }, "nor the held path");
  });
});

describe("the data plane and deploy: a write held across the deadline", () => {
  it("a PUT is 504 and its value lands after release (R3)", async (t) => {
    const { c, slow, r } = await rigged(t);
    const h = slow.hold("objects.putObject");
    const p = r.call("PUT", PATH, { as: "alice", body: { n: 7 } });
    await slow.reached("objects.putObject");
    await c.advance(MS);
    await timeout(p);
    assert.equal(await r.inner.getObject(PATH), undefined, "not yet");
    await h.release();
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 7 });
    assert.equal(puts(r), 1);
  });

  it("a deploy is 504 and its record lands after release (R3)", async (t) => {
    const { c, slow, r } = await rigged(t);
    const h = slow.hold("verbs.put");
    const p = deploy(r, "n:w", { as: "alice" });
    await slow.reached("verbs.put");
    await c.advance(MS);
    await timeout(p);
    assert.equal(await r.innerVerbs.get("n", "w"), undefined, "not yet");
    await h.release();
    assert.ok(await r.innerVerbs.get("n", "w"), "the record landed");
  });
});

describe("a write that lost its race is not tried again past the deadline", () => {
  // The first write is held; the clock passes the deadline with no timer fired; the store then answers it with a lost race.
  it("the bound object's commit makes no second attempt", async (t) => {
    const { c, slow, r } = await rigged(t, { lose: 1 });
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      return "done";
    });
    const h = slow.queue("objects.putObject");
    const p = POST(r);
    await slow.reached("objects.putObject");
    await c.skew(MS);
    await h.release();
    await timeout(p);
    assert.equal(puts(r), 1, "the decision is not made again");
    assert.deepEqual(await members(r), SEEDED);
  });

  it("a data-plane PUT makes no second attempt", async (t) => {
    const { c, slow, r } = await rigged(t, { lose: 1 });
    const h = slow.queue("objects.putObject");
    const p = r.call("PUT", "/a/b", { as: "alice", body: { n: 9 } });
    await slow.reached("objects.putObject");
    await c.skew(MS);
    await h.release();
    await timeout(p);
    assert.equal(puts(r), 1, "the retry is not made");
    assert.deepEqual(await members(r), SEEDED);
  });
});

describe("a write made at the call", () => {
  it("a setAtIf after the deadline is refused timeout inside the verb, and writes nothing", async (t) => {
    const { c, r } = await rigged(t);
    let seen: { code: string } | undefined;
    r.use(async (o) => {
      await c.skew(MS);
      seen = await refusal(() => o.setAtIf?.("x/y", "n", json("2"), json("1")));
      return "done";
    });
    await POST(r);
    assert.equal(seen?.code, "timeout");
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r, "/x/y"), { n: 1 });
  });

  it("a setAt of another path after the deadline is refused timeout too", async (t) => {
    const { c, r } = await rigged(t);
    let seen: { code: string } | undefined;
    r.use(async (o) => {
      await c.skew(MS);
      seen = await refusal(() => o.setAt?.("x/y", "n", text("late")));
      return "done";
    });
    await POST(r);
    assert.equal(seen?.code, "timeout");
    assert.equal(puts(r), 0);
  });
});
