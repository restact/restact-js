import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PATH, type Rig, rig, type Spec, seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// Black-box: the evaluator is observable as who gets 200 and who gets the not-found answer on a GET.
// Policies are stored directly so the matcher is tested apart from `$policy` handling on PUT.
type P = Record<string, unknown>;

async function readAs(policy: P, who: string | Spec | null, owner: string | null = "alice") {
  const r = rig();
  await seed(r.inner, PATH, { owner, policy });
  return r.call("GET", PATH, { as: who });
}

describe("policy matchers on read", () => {
  const admin: Spec = { sub: "dave", roles: ["admin"], groups: ["staff"], scopes: ["s1", "s2"] };
  const cases: [string, P, string | Spec | null, number][] = [
    ["public admits anonymous", { read: ["public"] }, null, 200],
    ["public admits anyone", { read: ["public"] }, "bob", 200],
    ["owner admits the owner", { read: ["owner"] }, "alice", 200],
    ["owner refuses another subject", { read: ["owner"] }, "bob", 404],
    ["owner refuses anonymous", { read: ["owner"] }, null, 404],
    ["sub: admits that subject", { read: ["sub:bob"] }, "bob", 200],
    ["sub: refuses another", { read: ["sub:bob"] }, "carol", 404],
    ["sub: is exact, not a prefix", { read: ["sub:bo"] }, "bob", 404],
    ["role: admits a member", { read: ["role:admin"] }, admin, 200],
    ["role: refuses a non-member", { read: ["role:admin"] }, "bob", 404],
    ["group: admits a member", { read: ["group:staff"] }, admin, 200],
    ["scope: admits a held scope", { read: ["scope:s2"] }, admin, 200],
    ["scope: is a whole-token match, not a prefix", { read: ["scope:s"] }, admin, 404],
    [
      "claim: admits an equal claim",
      { read: ["claim:tier=gold"] },
      { sub: "d", claims: { tier: "gold" } },
      200,
    ],
    [
      "claim: refuses another value",
      { read: ["claim:tier=gold"] },
      { sub: "d", claims: { tier: "tin" } },
      404,
    ],
    // RFC 8785 text of a number or boolean claim is what the provider puts in the Map (ADR 0006).
    [
      "claim: matches number text",
      { read: ["claim:n=42"] },
      { sub: "d", claims: { n: "42" } },
      200,
    ],
    [
      "claim: matches boolean text",
      { read: ["claim:ok=true"] },
      { sub: "d", claims: { ok: "true" } },
      200,
    ],
    [
      "claim: compares text, no number normalising",
      { read: ["claim:n=4.2e1"] },
      { sub: "d", claims: { n: "42" } },
      404,
    ],
    ["claim: __proto__ finds no inherited claim", { read: ["claim:__proto__=x"] }, "bob", 404],
    [
      "claim: constructor finds no inherited claim",
      { read: ["claim:constructor=Object"] },
      "bob",
      404,
    ],
    ["an OR-list admits on any one matcher", { read: ["sub:zed", "role:admin"] }, admin, 200],
    ["a bare token is a one-item list", { read: "public" }, "bob", 200],
    ["an empty list admits nobody, the owner included", { read: [] }, "alice", 404],
    ["an omitted read takes the default (public)", { write: ["owner"] }, "bob", 200],
    // §authz: readers: is never consulted in object policy, whatever got stored.
    ["readers: in object policy is a non-match", { read: ["readers:pets/other"] }, "alice", 404],
  ];
  for (const [name, policy, who, status] of cases) {
    it(name, async () => {
      const res = await readAs(policy, who);
      assert.equal(res.status, status);
      if (status === 404) await assertProblem(res, 404, "not-found");
    });
  }

  it("an anonymous principal matches owner only for an object owned by the anonymous identity", async () => {
    assert.equal((await readAs({ read: ["owner"] }, null, null)).status, 200);
    assert.equal((await readAs({ read: ["owner"] }, "alice", null)).status, 404);
  });
});

describe("deny rules", () => {
  // shortcut: the stored shape of a deny rule is not fixed by ADR 0005/0006 or the draft (spec question);
  // this one constant is the only place the tests assume it, `deny` mirroring the allow members.
  const deny = (d: P) => ({ deny: d });

  it("deny beats an allow that also matches", async () => {
    const p = { read: ["public"], ...deny({ read: ["role:banned"] }) };
    assert.equal((await readAs(p, { sub: "x", roles: ["banned"] })).status, 404);
    assert.equal(
      (await readAs(p, "bob")).status,
      200,
      "a deny that does not match changes nothing",
    );
  });

  it("deny beats the owner allow", async () => {
    const p = { read: ["owner"], ...deny({ read: ["sub:alice"] }) };
    assert.equal((await readAs(p, "alice")).status, 404);
  });

  it("a deny on write leaves read alone: the denied caller gets 403, not the non-reader answer", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      policy: { read: ["public"], write: ["public"], ...deny({ write: ["sub:bob"] }) },
    });
    const res = await r.call("PUT", PATH, { as: "bob", body: { n: 2 } });
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("a deny on delete beats a public delete allow", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      policy: { read: ["public"], delete: ["public"], ...deny({ delete: ["sub:bob"] }) },
    });
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 403, "forbidden");
    assert.ok(await r.inner.getObject(PATH));
  });
});

describe("policy errors fail closed with 503", () => {
  // Stored directly, as a host fault would leave it: the core refuses to write these (see dataPlane tests).
  const bad: [string, P][] = [
    ["unknown matcher in an allow rule", { read: ["bogus:x"] }],
    ["unknown matcher beside a matching one", { read: ["public", "bogus:x"] }],
    ["unknown matcher in a deny rule", { read: ["public"], deny: { read: ["bogus:x"] } }],
    ["a non-string matcher", { read: [42] }],
    ["a matcher object", { read: [{ a: 1 }] }],
    ["a read that is not a list or token", { read: { a: 1 } }],
  ];
  for (const [name, policy] of bad) {
    for (const who of ["alice", "bob", null] as const) {
      it(`${name}: GET by ${who ?? "anonymous"} is 503 unavailable, never allow or not-found`, async () => {
        const res = await readAs(policy, who);
        await assertProblem(res, 503, "unavailable");
      });
    }
  }

  it("a policy that cannot be evaluated never admits a write", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: { read: ["public"], write: ["bogus:x"] } });
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: 2 } });
    await assertProblem(res, 503, "unavailable");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("an unparseable policy is 503 for a non-reader's write too, not the absent-path answer", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: { read: [42] } });
    for (const [m, init] of [
      ["PUT", { body: { n: 2 } }],
      ["DELETE", {}],
    ] as const) {
      await assertProblem(await r.call(m, PATH, { as: "bob", ...init }), 503, "unavailable");
    }
  });

  const failing =
    (how: "reject" | "throw", on: "getObject" | "getAccess") => (inner: Rig["inner"]) => ({
      ...inner,
      [on]: () => {
        if (how === "throw") throw new Error("db down");
        return Promise.reject(new Error("db down"));
      },
    });
  for (const how of ["reject", "throw"] as const) {
    it(`a store failure (${how}) on the access read is 503 for PUT and DELETE`, async () => {
      const r = rig({ objects: failing(how, "getAccess") });
      await seed(r.inner, PATH);
      for (const [m, init] of [
        ["PUT", { body: { n: 2 } }],
        ["DELETE", {}],
      ] as const) {
        await assertProblem(await r.call(m, PATH, { as: "bob", ...init }), 503, "unavailable");
      }
      assert.ok(r.spy.calls.includes("getAccess"), "the failing read was reached");
    });
    it(`a store failure (${how}) on GET's read is 503`, async () => {
      const r = rig({ objects: failing(how, "getObject") });
      await assertProblem(await r.call("GET", PATH, { as: "bob" }), 503, "unavailable");
      assert.ok(r.spy.calls.includes("getObject"));
    });
  }
  it("a store failure on getObject is 503 for a write on a store without getAccess", async () => {
    const r = rig({
      objects: (inner) => {
        const { getAccess: _g, ...rest } = inner;
        return { ...rest, getObject: () => Promise.reject(new Error("db down")) };
      },
    });
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { n: 2 } }),
      503,
      "unavailable",
    );
  });
});
