// Which policies a write may store, and how a stored one that could not be written now is read (§simple-profile,
// §representations). A refusal stores nothing of its request and names the list or member at fault.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPrivate, PATH, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, ROUTE, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { NONE, objectRig, run } from "./object.helpers.ts";

type P = Record<string, unknown>;
// Stands for the claim or subject a matcher can hold: no refusal may repeat it.
const SECRET = "s3cret-holder";

async function refusal(res: Response, detail: RegExp): Promise<string> {
  const body = await assertProblem(res, 400, "invalid-input");
  assert.equal(typeof body.detail, "string", "the refusal carries a detail");
  assert.match(String(body.detail), detail);
  assert.ok(!JSON.stringify(body).includes(SECRET), "a matcher's value is not echoed");
  return String(body.detail);
}

// Sends the policy beside new members and alone, on an object that exists, and with members at a free path.
async function refusedObject(policy: unknown, detail: RegExp): Promise<string> {
  const r = rig();
  await seed(r.inner, PATH, { members: { n: 1 }, policy: { read: ["owner", "sub:bob"] } });
  const before = await r.inner.getObject(PATH);
  const put = (path: string, body: unknown) => r.call("PUT", path, { as: "alice", body });
  const said = await refusal(await put(PATH, { n: 2, added: true, $policy: policy }), detail);
  assert.deepEqual(await r.inner.getObject(PATH), before, "members, policy and version are kept");
  assert.equal(await refusal(await put(PATH, { $policy: policy }), detail), said);
  assert.deepEqual(await r.inner.getObject(PATH), before, "the same for the policy alone");
  assert.equal(await refusal(await put("/pets/new", { n: 2, $policy: policy }), detail), said);
  assert.equal(await r.inner.getObject("/pets/new"), undefined, "nothing is created");
  return said;
}

async function refusedVerb(policy: unknown, detail: RegExp): Promise<string> {
  const r = rig();
  assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
  const before = await stored(r);
  const said = await refusal(await putPolicy(r, VERB, policy), detail);
  assert.deepEqual(await stored(r), before, "the record and its version are kept");
  return said;
}

// [what, the policy's lists, a valid policy to put the fault beside, how the policy is sent]
const TARGETS: [string, string[], P, typeof refusedObject][] = [
  ["$policy", ["read", "write", "delete"], { read: ["public"] }, refusedObject],
  ["PUT :verb/policy", ["read", "execute", "write"], { execute: ["public"] }, refusedVerb],
];
const BAD_LISTS: [string, unknown][] = [
  ["an unknown matcher", [`bogus:${SECRET}`]],
  ["a bad matcher beside a good one", ["public", `prop:a=${SECRET}`]],
  ["a bare word", [SECRET]],
  ["a readers: matcher", [`readers:${SECRET}`]],
  ["a claim without a name", [`claim:=${SECRET}`]],
  ["a matcher that is an object", [{ sub: SECRET }]],
  ["a matcher without the name it needs", ["sub:"]],
  ["an empty entry", ["owner", ""]],
  ["null", null],
  ["an object", { sub: SECRET }],
];

for (const [what, lists, base, refused] of TARGETS) {
  describe(`${what}: the 400 names the fault and nothing is stored`, () => {
    for (const list of lists) {
      it(`an empty ${list} list`, async () => {
        await refused({ ...base, [list]: [] }, new RegExp(`\\b${list}\\b`));
      });
    }

    it("each empty list has a detail of its own", async () => {
      const said = new Set<string>();
      for (const list of lists) said.add(await refused({ ...base, [list]: [] }, /./));
      assert.equal(said.size, lists.length, [...said].join(" | "));
    });

    for (const [name, value] of BAD_LISTS) {
      it(`a list that is or holds ${name}`, async () => {
        for (const list of lists) {
          await refused({ ...base, [list]: value }, new RegExp(`\\b${list}\\b`));
        }
      });
    }

    it("an unknown member, as JSON and without its value", async () => {
      for (const name of ["deny", "Read", 'a"b\nc']) {
        const said = await refused({ ...base, [name]: { read: [`sub:${SECRET}`] } }, /./);
        assert.ok(said.includes(JSON.stringify(name)), said);
      }
    });

    it("an unknown member's name is cut to 64 characters", async () => {
      const said = await refused({ ...base, ["x".repeat(500)]: 1 }, /x{60}/);
      assert.doesNotMatch(said, /x{65}/);
    });
  });
}

describe("$policy: read is required", () => {
  const cases: [string, P][] = [
    ["{}", {}],
    ["write and delete alone", { write: ["owner"], delete: ["owner"] }],
    ["inherit: false alone", { inherit: false }],
  ];
  for (const [name, policy] of cases) {
    it(`${name} is refused`, async () => {
      await refusedObject(policy, /\bread\b/);
    });
  }

  it("a verb's policy is a patch, so {} is accepted there", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    assert.equal((await putPolicy(r, VERB, {})).status, 200);
  });
});

describe("$policy: inherit takes only false", () => {
  for (const inherit of [true, ["read"], [], "false", 0, null, {}]) {
    it(`${JSON.stringify(inherit)} is refused`, async () => {
      const said = await refusedObject({ read: ["owner"], inherit }, /\binherit\b/);
      assert.match(said, /\bfalse\b/);
    });
  }

  it("a verb's policy has no inherit member, false included", async () => {
    await refusedVerb({ execute: ["public"], inherit: false }, /"inherit"/);
  });
});

it("$policy: a matcher as a string and a list of 500 are accepted and kept as sent", async () => {
  const r = rig();
  const policy = {
    read: Array.from({ length: 500 }, (_, i) => `sub:u${i}`),
    write: "owner",
  };
  const res = await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: policy } });
  assert.equal(res.status, 201);
  assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
});

describe("a stored policy that no write may store now is still read", () => {
  // [name, the stored policy, whether bob reads the object, whether its owner alice does]
  const cases: [string, P | undefined, boolean, boolean][] = [
    ["{} is owner only", {}, false, true],
    ["one without read is owner only", { write: ["public"], delete: ["public"] }, false, true],
    ["an inherit alone is owner only", { inherit: true }, false, true],
    ["an empty read list is owner only", { read: [] }, false, true],
    ["three empty lists are owner only", { read: [], write: [], delete: [] }, false, true],
    ["an empty write list leaves read as it is", { read: ["public"], write: [] }, true, true],
    ["an inherit list is ignored", { read: ["public"], inherit: ["read"] }, true, true],
    ["no policy at all is the public default", undefined, true, true],
  ];
  const setup = async (policy: P | undefined) => {
    const r = objectRig();
    await seed(r.inner, PATH, policy ? { policy: policy as never } : {});
    return r;
  };
  for (const [name, policy, bob, alice] of cases) {
    it(`GET: ${name}`, async () => {
      const r = await setup(policy);
      for (const [who, reads] of [
        ["alice", alice],
        ["bob", bob],
        [null, bob],
      ] as const) {
        const res = await r.call("GET", PATH, { as: who });
        assert.equal(res.status, reads ? 200 : 404, String(who));
        // Only an answer everybody gets may sit in a shared cache.
        assert.equal(isPrivate(res), !bob, `${who}: cache-control`);
      }
    });

    it(`the object import: ${name}`, async () => {
      const r = await setup(policy);
      await putRaw(r, "a/b:v", { policy: { execute: ["public"] } });
      r.use((o) => o.getAt?.(PATH.slice(1), "n"));
      for (const [who, reads] of [
        ["alice", alice],
        ["bob", bob],
      ] as const) {
        const { status, out } = await run(r, "a/b:v", who);
        assert.equal(status, 200, who);
        assert.equal(out !== NONE, reads, who);
      }
    });
  }

  it("a write of members keeps such a policy, and null removes it", async () => {
    for (const policy of [
      { write: ["owner"], delete: [] },
      { read: ["owner"], inherit: true },
    ]) {
      const r: Rig = rig();
      await seed(r.inner, PATH, { policy });
      assert.equal((await r.call("PUT", PATH, { as: "alice", body: { n: 2 } })).status, 200);
      assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
      const res = await r.call("PUT", PATH, { as: "alice", body: { $policy: null } });
      assert.equal(res.status, 204);
      assert.equal((await r.inner.getObject(PATH))?.policy, undefined);
    }
  });

  it("an empty write or delete list admits the owner alone", async () => {
    const r = rig();
    const policy = { read: ["public"], write: [], delete: [] };
    await seed(r.inner, PATH, { policy });
    const before = await r.inner.getObject(PATH);
    const put = (as: string) => r.call("PUT", PATH, { as, body: { n: 2 } });
    await assertProblem(await put("bob"), 403, "forbidden");
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 403, "forbidden");
    assert.deepEqual(await r.inner.getObject(PATH), before);
    assert.equal((await put("alice")).status, 200);
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
    assert.equal((await r.call("DELETE", PATH, { as: "alice" })).status, 204);
    assert.equal(await r.inner.getObject(PATH), undefined);
  });

  it("a verb's empty execute list admits nobody, its owner included, and a patch of another list is accepted", async () => {
    const r = objectRig();
    await putRaw(r, "a/b:v", { policy: { execute: [] } });
    r.use(() => "ran");
    for (const who of ["alice", "bob"]) assert.equal((await run(r, "a/b:v", who)).status, 403, who);
    assert.equal((await putPolicy(r, "/a/b:v", { read: ["public"] })).status, 200);
    assert.deepEqual((await stored(r))[0]?.policy, { execute: [], read: ["public"] });
  });

  it("a verb's empty read list leaves its owner the only reader", async () => {
    const r = objectRig();
    await putRaw(r, "a/b:v", { policy: { read: [] } });
    const read = (as: string) => r.call("GET", "/a/b:v/policy", { as });
    assert.equal((await read("alice")).status, 200);
    await assertProblem(await read("bob"), 403, "forbidden");
  });
});
