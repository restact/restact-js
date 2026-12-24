// A policy is measured as it is stored (#308): the request body is capped, but the policy is stored re-serialized, so a
// number like 9e15 (4 bytes in) is 16 digits out, and a verb's policy is merged from three requests. Shared by the
// memory-store run (core) and the SQL-store run (store-sql), so the stored row is shown bounded on both.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { PATH, type Rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, ROUTE, SRC2, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

export const CAP = 4096;
export type Env = { rig: Rig; objects: ObjectStore; verbs: VerbStore };

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

// The raw JSON of a `$policy` whose stored form is exactly `target` bytes and whose request form is far smaller:
// `inherit` keeps any JSON value, and each 9e15 is 4 bytes in the request and 16 stored. `multibyte` ends the list
// with a string of 2-byte characters, so the stored byte count exceeds its character count.
function policyRaw(target: number, multibyte = false): string {
  let raw: string;
  if (multibyte) {
    const nums = "9e15,".repeat(200);
    const base = bytes(JSON.parse(`{"inherit":[${nums}""]}`));
    const d = target - base;
    raw = `{"inherit":[${nums}"${"é".repeat(Math.floor(d / 2))}${"x".repeat(d % 2)}"]}`;
  } else {
    // stored = 13 + 17a + 2b for a numbers of 9e15 and b of 1
    let a = Math.floor((target - 13) / 17);
    while ((target - 13 - 17 * a) % 2 !== 0) a--;
    const b = (target - 13 - 17 * a) / 2;
    raw = `{"inherit":[${[...Array(a).fill("9e15"), ...Array(b).fill("1")].join(",")}]}`;
  }
  assert.equal(bytes(JSON.parse(raw)), target, "fixture: the stored policy has the target size");
  if (multibyte)
    assert.ok(JSON.stringify(JSON.parse(raw)).length < CAP + 1, "fixture: chars under the cap");
  return raw;
}
// The member goes with the policy so a create also has members; the whole request stays under the cap.
function putBody(raw: string, member = 1): string {
  const body = `{"x":${member},"$policy":${raw}}`;
  assert.ok(Buffer.byteLength(body) < CAP, "fixture: the request is under the cap");
  return body;
}

const put = (e: Env, body: string, as = "alice") => e.rig.call("PUT", PATH, { as, body });
const policyBytes = async (e: Env) => bytes((await e.objects.getObject(PATH))?.policy);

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
  describe(`${label}: an object's policy is measured as stored`, () => {
    it("a policy that is under the cap as sent and over it as stored is 413 object-too-large; a create stores nothing", async () => {
      const e = make();
      const res = await put(e, putBody(policyRaw(CAP + 1)));
      await assertProblem(res, 413, "object-too-large");
      assert.equal(await e.objects.getObject(PATH), undefined);
    });

    it("the same on an update leaves the members, the policy and the version as they were", async () => {
      const e = make();
      await seed(e.objects, PATH, {
        members: { n: 1 },
        policy: { read: ["public"], write: ["owner"] },
      });
      const before = await e.objects.getObject(PATH);
      await assertProblem(await put(e, putBody(policyRaw(CAP + 1), 2)), 413, "object-too-large");
      assert.deepEqual(await e.objects.getObject(PATH), before);
    });

    it("a policy stored at exactly maxObjectBytes is accepted, and the stored policy is that size", async () => {
      const e = make();
      assert.equal((await put(e, putBody(policyRaw(CAP)))).status, 201);
      assert.equal(await policyBytes(e), CAP);
    });

    it("bytes are counted, not characters: 2-byte characters that reach cap+1 bytes are refused", async () => {
      const e = make();
      await assertProblem(await put(e, putBody(policyRaw(CAP + 1, true))), 413, "object-too-large");
      assert.equal(await e.objects.getObject(PATH), undefined);
      assert.equal((await put(e, putBody(policyRaw(CAP, true)))).status, 201);
      assert.equal(await policyBytes(e), CAP);
    });

    it("a stranger's over-size policy is 403, not 413: size is weighed after authority", async () => {
      const e = make();
      await seed(e.objects, PATH, { members: { n: 1 } });
      const before = await e.objects.getObject(PATH);
      await assertProblem(await put(e, putBody(policyRaw(CAP + 1)), "bob"), 403, "forbidden");
      assert.deepEqual(await e.objects.getObject(PATH), before);
    });

    it("a policy-only write over the cap is 413 object-too-large and the object is unchanged", async () => {
      const e = make();
      await seed(e.objects, PATH, { members: { n: 1 }, policy: { read: ["public"] } });
      const before = await e.objects.getObject(PATH);
      const body = `{"$policy":${policyRaw(CAP + 1)}}`;
      assert.ok(Buffer.byteLength(body) < CAP, "fixture: the request is under the cap");
      await assertProblem(await put(e, body), 413, "object-too-large");
      assert.deepEqual(await e.objects.getObject(PATH), before);
    });

    // The free path refuses this body with 413, so a non-reader gets 413 too: a 404 here would tell an existing object
    // from an absent one (#404, draft non-reader rule).
    it("a non-reader without write who sends an over-size policy gets the free path's 413: no size oracle", async () => {
      const e = make();
      await seed(e.objects, PATH, {
        members: { n: 1 },
        policy: { read: ["owner"], write: ["owner"] },
      });
      const before = await e.objects.getObject(PATH);
      const hidden = await put(e, putBody(policyRaw(CAP + 1)), "bob");
      await assertProblem(hidden, 413, "object-too-large");
      assert.deepEqual(await e.objects.getObject(PATH), before);
    });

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
