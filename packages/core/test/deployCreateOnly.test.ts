// Preconditions on POST /act/modules (draft Creating a verb; draft-byrd-restact-objects-00 Conditional verb management).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { createOnlyUploads } from "./createOnly.cases.ts";
import { deploy, discovery, putPolicy, ROUTE, rig, SRC2, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

createOnlyUploads("memoryStore", memoryStore);

const CREATE_ONLY = { "if-none-match": "*" };
const IMPLICIT = { objectBinding: "implicit", noAnchors: true } as const;
const exists = async (over: Parameters<typeof rig>[0] = {}, query?: string) => {
  const r = rig(over);
  const res = await deploy(r, ROUTE, { as: "alice", ...(query ? { query } : {}) });
  assert.equal(res.status, 201, await res.clone().text());
  return { r, before: await stored(r) };
};

describe("a create-only upload over an existing definition", () => {
  it("answers a caller who could not replace the verb with that refusal, not 412", async () => {
    const { r, before } = await exists(IMPLICIT);
    const up = (as?: string) =>
      deploy(r, ROUTE, { ...(as ? { as } : {}), src: SRC2, headers: CREATE_ONLY });
    await assertProblem(await up("bob"), 403, "forbidden");
    await assertProblem(await up(), 401, "unauthorized");
    assert.deepEqual(await stored(r), before);
  });

  it("answers a caller who does not own the anchor object with the binding refusal", async () => {
    const { r } = await exists();
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    const before = await stored(r);
    const plain = await deploy(r, ROUTE, { as: "bob", src: SRC2 });
    const only = await deploy(r, ROUTE, { as: "bob", src: SRC2, headers: CREATE_ONLY });
    assert.equal(only.status, 403);
    assert.deepEqual(await only.json(), await plain.json());
    assert.deepEqual(await stored(r), before);
  });

  it("answers a write-grantee who may not replace a verb that runs as its owner with 403", async () => {
    const { r } = await exists({ ...IMPLICIT, runsAsOwner: true }, "runs_as=owner");
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    const before = await stored(r);
    const res = await deploy(r, ROUTE, { as: "bob", src: SRC2, headers: CREATE_ONLY });
    assert.equal(res.status, 403);
    assert.deepEqual(await stored(r), before);
  });

  it("is 412 to a write-grantee, who could have replaced it", async () => {
    const { r } = await exists(IMPLICIT);
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    const before = await stored(r);
    const res = await deploy(r, ROUTE, { as: "bob", src: SRC2, headers: CREATE_ONLY });
    await assertProblem(res, 412, "precondition-failed");
    assert.deepEqual(await stored(r), before);
  });

  it("compares the pattern as a replacement does, so another spelling of it is 412", async () => {
    const r = rig();
    assert.equal((await deploy(r, "a:x", { as: "alice" })).status, 201);
    const res = await deploy(r, "a/:x", { as: "alice", headers: CREATE_ONLY });
    await assertProblem(res, 412, "precondition-failed");
  });

  it("does not count an inherited definition", async () => {
    const r = rig();
    assert.equal((await deploy(r, "a:x", { as: "alice" })).status, 201);
    assert.equal((await deploy(r, "a/b:x", { as: "alice", headers: CREATE_ONLY })).status, 201);
  });
});

// The upload with `headers` gets the refusal that the same upload without them gets.
const sameRefusal = async (
  r: Awaited<ReturnType<typeof exists>>["r"],
  who: { as?: string },
  headers: Record<string, string>,
  status: number,
) => {
  const plain = await deploy(r, ROUTE, { ...who, src: SRC2 });
  const sent = await deploy(r, ROUTE, { ...who, src: SRC2, headers });
  assert.equal(plain.status, status);
  assert.equal(sent.status, status);
  assert.deepEqual(await sent.json(), await plain.json());
};

describe("any other precondition on an upload", () => {
  const others: [string, Record<string, string>][] = [
    ['If-None-Match: "x"', { "if-none-match": '"x"' }],
    ['If-None-Match: *, "x"', { "if-none-match": '*, "x"' }],
    ["an empty If-None-Match", { "if-none-match": "" }],
    ["If-Match: *", { "if-match": "*" }],
    ['If-Match: "x"', { "if-match": '"x"' }],
    ["If-Match beside If-None-Match: *", { "if-match": "*", "if-none-match": "*" }],
  ];
  for (const [what, headers] of others) {
    it(`${what} is 400 for a new verb and for a replacement, and nothing changes`, async () => {
      const fresh = rig();
      const create = await deploy(fresh, ROUTE, { as: "alice", headers });
      const body = await assertProblem(create, 400, "invalid-input");
      assert.match(String(body.detail), /If-None-Match: \*/);
      assert.deepEqual(await stored(fresh), []);

      const { r, before } = await exists();
      const replace = await deploy(r, ROUTE, { as: "alice", src: SRC2, headers });
      await assertProblem(replace, 400, "invalid-input");
      assert.deepEqual(await stored(r), before);
    });

    it(`${what} on a new verb gives a caller who may not create it that refusal`, async () => {
      const r = rig();
      // alice owns the anchor object through another verb on the same path.
      const beside = await deploy(r, "animals/dogs/fido:other", { as: "alice" });
      assert.equal(beside.status, 201);
      const before = await stored(r);
      await sameRefusal(r, { as: "bob" }, headers, 403);
      await sameRefusal(r, {}, headers, 401);
      assert.deepEqual(await stored(r), before);

      const bare = rig({ noAnchors: true });
      await sameRefusal(bare, { as: "alice" }, headers, 409);
      assert.deepEqual(await stored(bare), []);
    });

    it(`${what} on a replacement gives a caller who may not write the verb that refusal`, async () => {
      const { r, before } = await exists(IMPLICIT);
      await sameRefusal(r, { as: "bob" }, headers, 403);
      await sameRefusal(r, {}, headers, 401);
      assert.deepEqual(await stored(r), before);

      // A write-grantee under strict binding who does not own the anchor object.
      const { r: bound } = await exists();
      await putPolicy(bound, VERB, { write: ["sub:bob"] });
      const kept = await stored(bound);
      await sameRefusal(bound, { as: "bob" }, headers, 403);
      assert.deepEqual(await stored(bound), kept);
    });
  }

  it("is 400 to a write-grantee, who could have replaced the verb", async () => {
    const { r } = await exists(IMPLICIT);
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    const before = await stored(r);
    const res = await deploy(r, ROUTE, { as: "bob", src: SRC2, headers: { "if-match": "*" } });
    await assertProblem(res, 400, "invalid-input");
    assert.deepEqual(await stored(r), before);
  });
});

it("verb-conditional-requests is not advertised: it also covers entity tags and If-Match on the verb properties", async () => {
  const doc = (await (await discovery(rig())).json()) as { service: { features: string[] } };
  assert.ok(doc.service.features.includes("verb-reference-deployment"));
  assert.ok(!doc.service.features.includes("verb-conditional-requests"));
});
