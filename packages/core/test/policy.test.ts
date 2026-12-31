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
    ["a stored empty list admits the owner", { read: [] }, "alice", 200],
    ["a stored empty list admits nobody else", { read: [] }, "bob", 404],
    ["an omitted read is the owner's alone", { write: ["owner"] }, "bob", 404],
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

describe("deny rules are outside the simple profile", () => {
  // The core does not advertise policy-deny-rules (§authz): a $policy with one is refused, nothing stored.
  for (const [name, policy] of [
    ["a deny member", { read: ["public"], deny: { read: ["sub:bob"] } }],
    ["a deny member that is a list", { read: ["public"], deny: ["sub:bob"] }],
    ["any other member outside the profile", { read: ["public"], extra: 1 }],
  ] as [string, P][]) {
    it(`PUT with ${name} is 400 invalid-input and stores nothing`, async () => {
      const r = rig();
      const res = await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: policy } });
      await assertProblem(res, 400, "invalid-input");
      assert.deepEqual(r.spy.calls, []);
      assert.equal(await r.inner.getObject(PATH), undefined);
    });
  }

  it("a refused $policy on an existing object leaves the object and its policy as they were", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: { read: ["owner"] } });
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2, $policy: { read: ["public"], deny: { read: ["sub:bob"] } } },
    });
    await assertProblem(res, 400, "invalid-input");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 1 });
    assert.deepEqual(got?.policy, { read: ["owner"] });
  });
});

describe("policy errors fail closed with 503", () => {
  // Stored directly, as a host fault would leave it: the core refuses to write these (see dataPlane tests).
  const bad: [string, P][] = [
    ["unknown matcher in an allow rule", { read: ["bogus:x"] }],
    ["unknown matcher beside a matching one", { read: ["public", "bogus:x"] }],
    // The whole stored policy is parsed up front, so a bad field fails even an action that does not read it.
    ["unknown matcher in write, read by GET", { read: ["public"], write: ["bogus:x"] }],
    ["unknown matcher in delete, read by GET", { read: ["public"], delete: ["bogus:x"] }],
    // prop: is not a matcher of the simple profile
    ["prop: matcher", { read: ["prop:a=b"] }],
    ["a non-string matcher", { read: [42] }],
    ["a matcher object", { read: [{ a: 1 }] }],
    ["a read that is not a list or token", { read: { a: 1 } }],
    // Only an ABSENT action member takes the default: present with a non-profile value fails closed.
    ["a null read", { read: null }],
    ["a null write, read by GET", { read: ["public"], write: null }],
    ["a null delete, read by GET", { read: ["public"], delete: null }],
    ["a boolean read", { read: true }],
    // any member other than read, write, delete, inherit is outside the profile
    ["a read-data member", { "read-data": ["public"] }],
    ["a differently cased member", { Read: ["public"] }],
    ["an allow member", { read: ["public"], allow: ["public"] }],
    ["a stored deny", { read: ["public"], deny: { read: ["sub:bob"] } }],
    ["a stored deny list", { read: ["public"], deny: ["sub:bob"] }],
  ];
  for (const [name, policy] of bad) {
    for (const who of ["alice", "bob", null] as const) {
      it(`${name}: GET by ${who ?? "anonymous"} is 503 unavailable, never allow or not-found`, async () => {
        const res = await readAs(policy, who);
        await assertProblem(res, 503, "unavailable");
      });
    }
  }

  it("a stored deny never lets a request through, for any action", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      policy: { read: ["public"], write: ["public"], deny: ["sub:bob"] },
    });
    for (const [m, init] of [
      ["PUT", { body: { n: 2 } }],
      ["DELETE", {}],
    ] as const)
      await assertProblem(await r.call(m, PATH, { as: "alice", ...init }), 503, "unavailable");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("'inherit' is the one extra member a stored policy may carry: ignored, not a 503", async () => {
    for (const inherit of ["pets", { from: "x" }, null, 3]) {
      const res = await readAs({ read: ["role:x"], inherit } as P, "bob");
      assert.equal(res.status, 404, JSON.stringify(inherit));
    }
    assert.equal((await readAs({ read: ["public"], inherit: ["a"] }, "bob")).status, 200);
  });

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

// #246 (draft l.1501): claim:act=<v> is a valid matcher, but the act claim is never exposed, so it admits nobody.
describe("claim:act matches no principal", () => {
  const act = (v: unknown, extra: Spec = {}) =>
    ({ sub: "d", ...extra, claims: { ...extra.claims, act: v } }) as never;
  const holders: [string, unknown][] = [
    ["a scalar act", "x"],
    ["a structured act", { sub: "x" }],
  ];

  for (const [what, v] of holders) {
    it(`a stored claim:act=x policy refuses a principal with ${what}, 404 not 500 or 503`, async () => {
      const res = await readAs({ read: ["claim:act=x"] }, act(v));
      await assertProblem(res, 404, "not-found");
    });

    it(`other matchers in the same list still admit a principal with ${what}`, async () => {
      assert.equal(
        (await readAs({ read: ["claim:act=x", "role:admin"] }, act(v, { roles: ["admin"] })))
          .status,
        200,
      );
      assert.equal(
        (
          await readAs(
            { read: ["claim:act=x", "claim:tier=gold"] },
            act(v, { claims: { tier: "gold" } }),
          )
        ).status,
        200,
      );
      assert.equal((await readAs({ read: ["claim:act=x", "sub:d"] }, act(v))).status, 200);
    });

    it(`a write policy of claim:act=x refuses a principal with ${what} and changes nothing`, async () => {
      const r = rig();
      await seed(r.inner, PATH, { policy: { read: ["public"], write: ["claim:act=x"] } });
      const res = await r.call("PUT", PATH, { as: act(v), body: { n: 2 } });
      await assertProblem(res, 403, "forbidden");
      assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
    });
  }

  it("a stored claim:act=x policy still parses for a principal without act: 404, not 503", async () => {
    const res = await readAs({ read: ["claim:act=x"] }, "bob");
    await assertProblem(res, 404, "not-found");
  });

  it("claim:actor is an ordinary claim, unaffected by the act reservation", async () => {
    const res = await readAs({ read: ["claim:actor=x"] }, { sub: "d", claims: { actor: "x" } });
    assert.equal(res.status, 200);
  });

  it("a newly written claim:act=x policy is accepted, and then admits no act holder", async () => {
    const r = rig();
    const put = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 1, $policy: { read: ["owner", "claim:act=x"] } },
    });
    assert.equal(put.status, 201);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200, "the owner still reads");
    await assertProblem(await r.call("GET", PATH, { as: act("x") }), 404, "not-found");
    await assertProblem(await r.call("GET", PATH, { as: act({ sub: "x" }) }), 404, "not-found");
  });
});
