// ADR 0027 sections 3, 4, 10 and 12: under strict binding a definition needs an anchor object the caller owns and may
// write. Two principals: alice and bob, with carol as a third party.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { bindingDecision, isOperator, markFullAuthority } from "../src/binding.ts";
import {
  anchor,
  ENTRIES,
  implicitRig,
  inherited,
  problem,
  putRaw,
  stored,
  strictRig,
  verbState,
} from "./binding.helpers.ts";
import { post } from "./compose.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { deploy, putCode, putPolicy } from "./deploy.helpers.ts";

describe("strict: a missing anchor is 409 object-binding naming the anchor (section 4)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: bob gets 409, the detail names /animals/dogs/fido, and nothing is stored`, async () => {
      const r = strictRig();
      const b = await problem(
        await enter(r, "animals/dogs/fido:noise", "bob"),
        409,
        "object-binding",
      );
      assert.match(String(b.detail), /\/animals\/dogs\/fido/);
      assert.match(
        String(b.detail),
        /create it first with PUT \/restact\/act\/animals\/dogs\/fido$/,
      );
      assert.deepEqual(await stored(r), []);
    });
  }
  // The fix is a request the client can send, so it carries the prefix clients use, not the routing base.
  it("the detail names the request with publicBasePath, not the routing base", async () => {
    const r = strictRig({ publicBasePath: "/pub" });
    const b = await problem(
      await deploy(r, "animals/dogs/fido:noise", { as: "bob" }),
      409,
      "object-binding",
    );
    assert.match(String(b.detail), /create it first with PUT \/pub\/act\/animals\/dogs\/fido$/);
  });
  it("a parent object does not stand in for the anchor", async () => {
    const r = strictRig();
    await anchor(r, "/animals/dogs", "bob");
    await problem(await deploy(r, "animals/dogs/fido:noise", { as: "bob" }), 409, "object-binding");
  });
});

describe("strict: the owner of the anchor is admitted (section 4)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: bob creates, then replaces, a verb on his own object`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", "bob");
      const above = await inherited(kind, r, "pets:feed");
      assert.equal((await enter(r, "pets:feed", "bob")).status, 201);
      const res = await enter(r, "pets:feed", "bob", "export default () => 'again'");
      assert.ok(res.status === 200 || res.status === 201, String(res.status));
      assert.equal((await stored(r)).length, above + 1);
    });
  }
});

describe("strict: a caller who may read a foreign anchor gets 403 (section 4 step 6)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: alice's readable object, bob deploys`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", "alice", { read: ["public"] });
      await problem(await enter(r, "pets:feed", "bob"), 403, "forbidden");
      assert.deepEqual(await stored(r), []);
    });
    it(`${kind}: a write grant on the object does not make the grantee the owner`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", "alice", { read: ["public"], write: ["sub:bob"] });
      await problem(await enter(r, "pets:feed", "bob"), 403, "forbidden");
      assert.deepEqual(await stored(r), []);
    });
  }
});

// An object with no stored policy gets the default object policy, whose read is public (policy.ts DEFAULTS), so
// the caller may read it and step 6 answers 403; it is not a hidden anchor.
describe("strict: a foreign anchor with no stored policy is readable by default, so 403 (section 4 step 6)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: bob is refused 403, not the absent 409`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", "alice", undefined);
      await problem(await enter(r, "pets:feed", "bob"), 403, "forbidden");
      assert.deepEqual(await stored(r), []);
    });
  }
});

describe("strict: a foreign anchor the caller may not read answers as an absent one (section 10)", () => {
  const hidden: [string, Record<string, unknown>][] = [
    ["read limited to the owner", { read: ["owner"] }],
    ["read granted to carol alone", { read: ["sub:carol"] }],
  ];
  for (const [kind, enter] of ENTRIES) {
    for (const [why, policy] of hidden) {
      it(`${kind}: ${why}: status, body and headers equal the missing answer`, async () => {
        const absent = strictRig();
        const want = await snapshot(await enter(absent, "pets:feed", "bob"));
        assert.equal(want.status, 409);
        const r = strictRig();
        await anchor(r, "/pets", "alice", policy);
        assert.deepEqual(await snapshot(await enter(r, "pets:feed", "bob")), want);
        assert.deepEqual(await stored(r), []);
      });
    }
  }

  it("a policy write and a code delete get the same equal answers", async () => {
    const acts: [string, (r: ReturnType<typeof strictRig>) => Promise<Response>][] = [
      ["policy", (r) => putPolicy(r, "/pets:feed", { execute: ["public"] }, "bob")],
      ["delete", (r) => r.call("DELETE", "/pets:feed/code", { as: "bob" })],
    ];
    for (const [name, act] of acts) {
      const absent = strictRig();
      await putRaw(absent, "pets:feed", { owner: "bob" });
      const want = await snapshot(await act(absent));
      assert.equal(want.status, 409, name);
      const r = strictRig();
      await putRaw(r, "pets:feed", { owner: "bob" });
      await anchor(r, "/pets", "alice", { read: ["owner"] });
      assert.deepEqual(await snapshot(await act(r)), want, name);
      assert.equal((await stored(r)).length, 1, `${name}: the verb stays`);
    }
  });
});

describe("strict: ownership and the object's own write decision together (choice 6)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: an owner the object's policy excludes from write is refused 403`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", "bob", { read: ["owner"], write: ["sub:carol"] });
      await problem(await enter(r, "pets:feed", "bob"), 403, "forbidden");
      assert.deepEqual(await stored(r), []);
    });
    it(`${kind}: an owner with a null-owned object is refused`, async () => {
      const r = strictRig();
      await anchor(r, "/pets", null, { read: ["public"], write: ["public"] });
      await problem(await enter(r, "pets:feed", "bob"), 403, "forbidden");
    });
  }
});

describe("strict: binding belongs to the definition's pattern (section 3)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: counters/{id}/x is anchored at /counters`, async () => {
      const r = strictRig();
      const b = await problem(await enter(r, "counters/{id}/x:go", "alice"), 409, "object-binding");
      assert.match(String(b.detail), /\/counters\b(?!\/)/);
      await anchor(r, "/counters", "alice");
      await inherited(kind, r, "counters:go");
      assert.equal((await enter(r, "counters/{id}/x:go", "alice")).status, 201);
    });
    it(`${kind}: ws/1/{id}/{id} is anchored at /ws/1`, async () => {
      const r = strictRig();
      const b = await problem(await enter(r, "ws/1/{id}/{id}:go", "alice"), 409, "object-binding");
      assert.match(String(b.detail), /\/ws\/1\b(?!\/)/);
      await anchor(r, "/ws/1", "alice");
      await inherited(kind, r, "ws:go");
      assert.equal((await enter(r, "ws/1/{id}/{id}:go", "alice")).status, 201);
    });
  }

  it("a definition on a, invoked at /a/b/c, was bound at /a and needs no object at /a/b/c", async () => {
    const r = strictRig();
    await anchor(r, "/a", "alice");
    assert.equal((await deploy(r, "a:v", { as: "alice" })).status, 201);
    assert.equal((await post(r as never, "a/b/c:v", "alice")).status, 200);
  });

  it("invocation never reads the anchor: it works once the object is gone", async () => {
    const r = strictRig();
    const v = await anchor(r, "/a", "alice");
    assert.equal((await deploy(r, "a:v", { as: "alice" })).status, 201);
    const now = (await r.inner.getAccess?.("/a"))?.version ?? v;
    assert.equal(await r.inner.deleteObject?.("/a", now), true);
    assert.equal((await post(r as never, "a/b/c:v", "alice")).status, 200);
  });

  it("PUT /a/b/c:v/code is anchored at /a/b/c, though a definition on a is inherited there", async () => {
    const r = strictRig();
    await anchor(r, "/a", "alice");
    assert.equal((await deploy(r, "a:v", { as: "alice" })).status, 201);
    const b = await problem(await putCode(r, "/a/b/c:v", { as: "alice" }), 409, "object-binding");
    assert.match(String(b.detail), /\/a\/b\/c/);
    await anchor(r, "/a/b/c", "alice");
    assert.equal((await putCode(r, "/a/b/c:v", { as: "alice" })).status, 201);
    assert.equal((await stored(r)).length, 2, "the inherited definition is shadowed, not replaced");
  });

  it("a caller who owns /a/b/c but not /a may shadow there, and may not define on a", async () => {
    const r = strictRig();
    await anchor(r, "/a", "alice", { read: ["public"] });
    await anchor(r, "/a/b/c", "bob");
    assert.equal((await deploy(r, "a:v", { as: "alice" })).status, 201);
    assert.equal((await putPolicy(r, "/a:v", { read: ["public"] })).status, 200);
    assert.equal((await putCode(r, "/a/b/c:v", { as: "bob" })).status, 201);
    await problem(await deploy(r, "a:v", { as: "bob" }), 403, "forbidden");
  });
});

describe("strict: policy writes and code deletes go through binding (section 4, choice 11)", () => {
  it("a policy write needs the anchor: absent 409, foreign readable 403, own 200", async () => {
    const r = strictRig();
    await putRaw(r, "pets/fido:noise", { owner: "alice" });
    const before = await verbState(r);
    const b = await problem(
      await putPolicy(r, "/pets/fido:noise", { execute: ["public"] }),
      409,
      "object-binding",
    );
    assert.match(String(b.detail), /\/pets\/fido/);
    await anchor(r, "/pets/fido", "bob", { read: ["public"] });
    await problem(
      await putPolicy(r, "/pets/fido:noise", { execute: ["public"] }),
      403,
      "forbidden",
    );
    assert.equal(await verbState(r), before);
    const own = strictRig();
    await putRaw(own, "pets/fido:noise", { owner: "alice" });
    await anchor(own, "/pets/fido", "alice");
    assert.equal((await putPolicy(own, "/pets/fido:noise", { execute: ["public"] })).status, 200);
  });

  it("a code delete at an absent anchor is 409 object-binding, the verb staying (choice 11)", async () => {
    const r = strictRig();
    await putRaw(r, "pets/fido:noise", { owner: "alice" });
    await problem(
      await r.call("DELETE", "/pets/fido:noise/code", { as: "alice" }),
      409,
      "object-binding",
    );
    assert.equal((await stored(r)).length, 1);
  });

  it("a code delete on a foreign readable anchor is 403, on an owned one 204", async () => {
    const r = strictRig();
    await putRaw(r, "pets/fido:noise", { owner: "alice" });
    await anchor(r, "/pets/fido", "bob", { read: ["public"] });
    await problem(
      await r.call("DELETE", "/pets/fido:noise/code", { as: "alice" }),
      403,
      "forbidden",
    );
    assert.equal((await stored(r)).length, 1);
    const own = strictRig();
    await putRaw(own, "pets/fido:noise", { owner: "alice" });
    await anchor(own, "/pets/fido", "alice");
    assert.equal((await own.call("DELETE", "/pets/fido:noise/code", { as: "alice" })).status, 204);
  });

  it("a policy write on a missing verb is still 404 before any binding answer", async () => {
    const r = strictRig();
    await problem(
      await putPolicy(r, "/pets/fido:noise", { execute: ["public"] }),
      404,
      "not-found",
    );
  });
});

describe("implicit: the same acts need no anchor (the contrast)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: a deploy with no object, and over another principal's object, is created`, async () => {
      const r = implicitRig();
      await inherited(kind, r, "pets:feed");
      assert.equal((await enter(r, "pets:feed", "bob")).status, 201);
      await anchor(r, "/cats", "alice", { read: ["public"] });
      assert.equal((await enter(r, "cats:feed", "bob")).status, 201);
    });
  }
});

// A context with only what the decision reads: the access answer, the provider flag and a pass-through deadline.
const stubCtx = (acc: unknown, operator?: (p: never) => boolean, configured = true) =>
  ({
    store: { getAccess: () => acc },
    provider: { configured, challenge: "Bearer" },
    vary: "authorization",
    dl: { gate: (f: (o: object) => unknown) => f({}), expired: () => false },
    binding: { mode: "strict", operator, guard: true, verbs: {} },
  }) as never;
const principal = (sub: string | null) =>
  ({ sub, roles: [], groups: [], scopes: [], claims: new Map() }) as never;
// The principal the core produces for a full-authority request carries the mark.
const marked = (sub: string | null) => {
  const p = principal(sub);
  markFullAuthority(p);
  return p;
};

describe("bindingDecision: an anonymous caller never owns a null-owned anchor (M3)", () => {
  it("is refused on an object whose owner is null and whose write is public", async () => {
    const ctx = stubCtx({
      owner: null,
      version: "v1",
      policy: { read: ["public"], write: ["public"] },
    });
    const d = await bindingDecision(ctx, principal(null), "pets/fido");
    assert.equal(d.ok, false);
  });
  it("still admits the named owner, so the refusal above is the anonymous case", async () => {
    const ctx = stubCtx({ owner: "bob", version: "v1", policy: { write: ["public"] } });
    assert.equal((await bindingDecision(ctx, principal("bob"), "pets/fido")).ok, true);
  });
});

describe("isOperator: the answer belongs to one core (M4)", () => {
  it("one principal object is an operator for one core and not for another", () => {
    const p = marked("alice");
    const yes = mock.fn(() => true);
    const no = mock.fn(() => false);
    assert.equal(isOperator(stubCtx(undefined, yes), p), true);
    assert.equal(isOperator(stubCtx(undefined, no), p), false);
    assert.equal(yes.mock.callCount(), 1);
    assert.equal(
      no.mock.callCount(),
      1,
      "the second core's predicate was asked, not a cached answer",
    );
  });
  it("asks the predicate once per principal within one core", () => {
    const p = marked("alice");
    const op = mock.fn(() => true);
    const ctx = stubCtx(undefined, op);
    isOperator(ctx, p);
    isOperator(ctx, p);
    assert.equal(op.mock.callCount(), 1);
  });
});

// Unit level: verbs.ts does not call the decision yet, so the HTTP cases in strictStoreFailures cannot say whether a
// getter that throws is handled by the decision itself.
describe("bindingDecision: an access answer whose member throws on read is 503 (M8)", () => {
  const getters: [string, () => unknown][] = [
    [
      "owner",
      () => ({
        get owner(): string {
          throw new Error("owner");
        },
        version: "v1",
      }),
    ],
    [
      "version",
      () => ({
        owner: "bob",
        get version(): string {
          throw new Error("version");
        },
      }),
    ],
    [
      "policy",
      () => ({
        owner: "bob",
        version: "v1",
        get policy(): never {
          throw new Error("policy");
        },
      }),
    ],
  ];
  for (const [member, make] of getters) {
    it(`a throwing ${member} getter resolves to a 503 refusal, not a rejection`, async () => {
      const d = await bindingDecision(stubCtx(make()), principal("bob"), "pets/fido");
      assert.equal(d.ok, false);
      assert.equal(d.ok === false && d.response.status, 503);
    });
  }
});
