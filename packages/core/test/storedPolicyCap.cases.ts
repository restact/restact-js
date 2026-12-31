// A verb's policy is measured as it is stored (#308): it is merged from up to three requests, each under the body cap. An
// object's policy is replaced whole, so only one stored by other means can be over it. Shared by the memory-store run
// (core) and the SQL-store run (store-sql), so the stored row is shown bounded on both.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { PATH, type Rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, ROUTE, SRC2, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

export const CAP = 4096;
export type Env = { rig: Rig; objects: ObjectStore; verbs: VerbStore };

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

const put = (e: Env, body: string, as = "alice") => e.rig.call("PUT", PATH, { as, body });
async function verbRec(e: Env) {
  const h = (await e.verbs.list()).items[0];
  assert.ok(h, "the verb is deployed");
  return (await e.verbs.get(h.pattern, h.name)) as { policy?: Record<string, unknown> } & Record<
    string,
    unknown
  >;
}
const tok = (n: number, ch = "a") => `sub:${ch.repeat(n)}`;
const put2 = async (e: Env, body: unknown) => (await putPolicy(e.rig, VERB, body)).status;

export function storedPolicyCap(label: string, make: () => Env) {
  describe(`${label}: an object's stored policy over the cap`, () => {
    // A policy kept from an earlier write is not measured again, and a removal is never refused for size.
    it("a members-only write keeps a stored policy over the cap and is not refused for it", async () => {
      const e = make();
      await seed(e.objects, PATH, {
        members: { n: 1 },
        policy: { inherit: "y".repeat(CAP + 500) },
      });
      const res = await put(e, '{"x":2}');
      assert.equal(res.status, 200);
      const now = await e.objects.getObject(PATH);
      assert.equal(now?.members.x, 2);
      assert.equal(bytes(now?.policy), bytes({ inherit: "y".repeat(CAP + 500) }));
    });

    it("removing a policy that is over the cap is not refused", async () => {
      const e = make();
      await seed(e.objects, PATH, {
        members: { n: 1 },
        policy: { inherit: "y".repeat(CAP + 500) },
      });
      const res = await put(e, '{"$policy":null}');
      assert.equal(res.status, 204); // a policy-only write has no body
      assert.equal((await e.objects.getObject(PATH))?.policy, undefined);
    });
  });

  describe(`${label}: a verb's policy is measured as stored`, () => {
    // Each request carries one rule and is far under the cap; the merge of all three is not.
    const three = async (e: Env, t3: string) => {
      assert.equal((await deploy(e.rig, ROUTE, { as: "alice" })).status, 201);
      assert.equal(await put2(e, { read: [tok(1500)] }), 200);
      assert.equal(await put2(e, { execute: [tok(1500, "b")] }), 200);
      const afterTwo = await verbRec(e); // the whole record, so an unchanged version is shown too
      const res = await putPolicy(e.rig, VERB, { write: [t3] });
      return { res, afterTwo };
    };
    const merged = (t3: string) =>
      bytes({ read: [tok(1500)], execute: [tok(1500, "b")], write: [t3] });

    it("the third one-rule PUT that makes the merge exceed the cap is 413 payload-too-large and the policy stays as it was", async () => {
      const e = make();
      const { res, afterTwo } = await three(e, tok(1500, "c"));
      await assertProblem(res, 413, "payload-too-large");
      assert.deepEqual(await verbRec(e), afterTwo);
    });

    it("a merge of exactly maxObjectBytes succeeds and one byte more is refused", async () => {
      const e = make();
      // merged("sub:") already counts the 4 bytes of the prefix, so the padding is the rest
      const ok = await three(e, `sub:${"c".repeat(CAP - merged("sub:"))}`);
      assert.equal(ok.res.status, 200);
      assert.equal(bytes((await verbRec(e)).policy), CAP);

      const f = make();
      const over = await three(f, `sub:${"c".repeat(CAP + 1 - merged("sub:"))}`);
      await assertProblem(over.res, 413, "payload-too-large");
      assert.deepEqual(await verbRec(f), over.afterTwo);
    });

    it("bytes are counted, not characters, in the merge", async () => {
      const e = make();
      const d = CAP + 1 - merged("sub:");
      const t3 = `sub:${"é".repeat(Math.floor(d / 2))}${"c".repeat(d % 2)}`;
      assert.equal(merged(t3), CAP + 1, "fixture: cap+1 bytes");
      const { res, afterTwo } = await three(e, t3);
      await assertProblem(res, 413, "payload-too-large");
      assert.deepEqual(await verbRec(e), afterTwo);
    });

    it("a stranger's policy PUT is 403, not 413", async () => {
      const e = make();
      await three(e, tok(10));
      const before = await verbRec(e);
      await assertProblem(
        await putPolicy(e.rig, VERB, { write: [tok(CAP - 100)] }, "bob"),
        403,
        "forbidden",
      );
      assert.deepEqual(await verbRec(e), before);
    });
  });

  describe(`${label}: a deploy's exec is measured as stored`, () => {
    // A stored policy of `size` bytes with `"execute":"owner"`, which `exec=public` makes one byte longer.
    const EXEC = 1;
    const withPolicy = async (e: Env, size: number) => {
      assert.equal((await deploy(e.rig, ROUTE, { as: "alice" })).status, 201);
      assert.equal(await put2(e, { read: [tok(1500)] }), 200);
      // "owner" stays in write so alice can still deploy over it
      const base = bytes({ read: [tok(1500)], execute: "owner", write: ["owner", "sub:"] });
      assert.equal(await put2(e, { write: ["owner", `sub:${"w".repeat(size - base)}`] }), 200);
      assert.equal(
        bytes((await verbRec(e)).policy),
        size,
        "fixture: the policy has the target size",
      );
    };

    it("exec that pushes the stored policy over the cap is 413 payload-too-large and nothing changes", async () => {
      const e = make();
      await withPolicy(e, CAP - EXEC + 1);
      const before = await verbRec(e);
      const res = await deploy(e.rig, ROUTE, { as: "alice", src: SRC2, query: "exec=public" });
      await assertProblem(res, 413, "payload-too-large");
      assert.deepEqual(await verbRec(e), before);
    });

    it("exec that brings the stored policy to exactly the cap is accepted", async () => {
      const e = make();
      await withPolicy(e, CAP - EXEC);
      const res = await deploy(e.rig, ROUTE, { as: "alice", src: SRC2, query: "exec=public" });
      assert.equal(res.status, 200);
      const rec = await verbRec(e);
      assert.equal(rec.policy?.execute, "public");
      assert.equal(bytes(rec.policy), CAP);
    });

    it("a deploy without exec keeps the policy and is not refused for its size", async () => {
      const e = make();
      assert.equal((await deploy(e.rig, ROUTE, { as: "alice" })).status, 201);
      // Written straight to the store: no route can make a policy this large, and a deploy must keep it as it is.
      const rec = await verbRec(e);
      const big = { read: [tok(CAP)], write: ["owner"] };
      assert.ok(await e.verbs.put?.({ ...rec, policy: big } as never, rec.version as string));
      const before = await verbRec(e);
      assert.ok(bytes(before.policy) > CAP, "fixture: the stored policy is over the cap");
      const res = await deploy(e.rig, ROUTE, { as: "alice", src: SRC2 });
      assert.equal(res.status, 200);
      const after = await verbRec(e);
      assert.deepEqual(after.policy, big);
      assert.notDeepEqual(after.code, before.code);
    });
  });
}
