// A verb's own object read held to the request deadline is the deadline's 504 with its fixed detail, whether the host
// serves the full object interface or the read tier; a read that fails before the deadline stays the 503 (ADR 0022
// section 4, ADR 0025 "The read tier"). Time is the mocked clock; the read is a held promise the test releases.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { type Obj, objectRig, refusal, seed } from "./object.helpers.ts";

const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};

const TIERS = [
  { name: "the full interface", wrap: (i: ObjectStore) => i },
  { name: "the read tier", wrap: readOnly },
] as const;
const READS: [string, (o: Obj) => unknown][] = [
  ["get", (o) => o.get?.("n")],
  ["getAt", (o) => o.getAt?.("a/b", "n")],
];

async function rigged(t: TestContext, wrap: (i: ObjectStore) => ObjectStore) {
  const c = clock(t);
  const slow = slowStore(t);
  const r = objectRig({
    objects: (i) => slow.objects(wrap(i)),
    requestTimeoutMs: MS,
  } as Parameters<typeof objectRig>[0]);
  await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
  const d = await deploy(r, "a/b:v", { as: "alice" });
  assert.equal(d.status, 201, "deploying the verb");
  slow.calls.length = 0;
  return { c, slow, r };
}

for (const tier of TIERS) {
  for (const [read, call] of READS) {
    describe(`${tier.name}, ${read}`, () => {
      it("held past the request deadline is 504 timeout with the fixed detail, even when the verb catches the refusal", async (t) => {
        const { c, slow, r } = await rigged(t, tier.wrap);
        let seen = "";
        r.use(async (o) => {
          seen = (await refusal(() => call(o))).code;
          return "done";
        });
        slow.hold("objects.getObject");
        const p = r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        await slow.reached("objects.getObject");
        await c.advance(MS);
        const body = await assertProblem(await answeredAfter(p), 504, "timeout");
        assert.equal(body.detail, DETAIL);
        assert.equal(seen, "timeout", "the verb was refused as a timeout");
      });

      it("failing before the deadline is still 503 unavailable", async (t) => {
        const { slow, r } = await rigged(t, tier.wrap);
        r.use(async (o) => {
          await refusal(() => call(o));
          return "done";
        });
        const h = slow.hold("objects.getObject");
        const p = r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        await slow.reached("objects.getObject");
        await h.fail(new Error("store down"));
        await assertProblem(await answeredAfter(p), 503, "unavailable");
      });
    });
  }
}
