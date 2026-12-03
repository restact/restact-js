// ADR 0028 sections 4 to 6: what a frame's `identity` import answers, over HTTP and through core.invoke, on a runner
// that reports the view. The real runner's drivers are in identityReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls } from "./compose.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  expectedPairwise,
  type IdRig,
  identityRig,
  KEY,
  PAIRWISE_RE,
  principal,
  type Seen,
  store,
  VECTORS,
  viaHttp,
  viaInvoke,
} from "./identity.helpers.ts";

const REAL = "carol-real-subject-7f3a";
const CLAIMS = { tenant: "t1", email: "carol@example.test", sub: "carol-claim-sub" };
const caller = {
  sub: REAL,
  roles: ["editor"],
  scopes: ["read:x"],
  groups: ["staff"],
  claims: CLAIMS,
};
const asPrincipal = principal(REAL, {
  roles: ["editor"],
  scopes: ["read:x"],
  groups: ["staff"],
  claims: new Map(Object.entries(CLAIMS)),
});

// Each scenario runs over HTTP and through core.invoke: both reach the same frame.
const surfaces: [string, (r: IdRig, route: string) => Promise<Seen>][] = [
  ["HTTP", (r, route) => viaHttp(r, route, caller)],
  ["core.invoke", (r, route) => viaInvoke(r, route, asPrincipal)],
];

describe("identity import: pairwise mode", () => {
  for (const [name, view] of surfaces) {
    it(`${name}: subject is the pairwise value for the verb's owner, kind pairwise`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.ok(r.runner.calls.length > 0, "the runner was reached");
      assert.equal(s.subject, expectedPairwise("alice", REAL));
      assert.equal(s.kind, "pairwise");
      assert.match(s.subject ?? "", PAIRWISE_RE);
      assert.equal(s.anonymous, false);
    });

    it(`${name}: the real subject appears nowhere in what a verb can read`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.ok(r.runner.calls.length > 0, "the runner was reached");
      const all = JSON.stringify(s);
      assert.ok(!all.includes(REAL), "the real subject");
      assert.ok(!all.includes(CLAIMS.sub), "the sub claim");
    });

    it(`${name}: roles, scopes and groups are the caller's, fresh arrays on each call`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.deepEqual([s.roles, s.scopes, s.groups], [["editor"], ["read:x"], ["staff"]]);
      assert.equal(s.fresh, true, "a verb's change to a returned array reaches no later call");
    });

    it(`${name}: every answer is synchronous, and invoker and actor are not supplied`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.equal(s.sync, true);
      assert.equal(s.noInvokerNoActor, true);
    });

    it(`${name}: claim() is none for every name when no claim is listed, sub and prototype names included`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.ok(r.runner.calls.length > 0, "the runner was reached");
      for (const [n, v] of Object.entries(s.claims)) assert.equal(v, null, n);
    });

    it(`${name}: claim() answers listed names only, and never sub or act`, async () => {
      const r = identityRig({ pairwiseKey: KEY, claims: ["tenant"] });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.equal(s.claims.tenant, "t1");
      for (const n of [
        "email",
        "sub",
        "act",
        "__proto__",
        "constructor",
        "toString",
        "<non-string>",
      ])
        assert.equal(s.claims[n], null, n);
    });

    it(`${name}: a listed claim the caller lacks is none`, async () => {
      const r = identityRig({ pairwiseKey: KEY, claims: ["department"] });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.ok(r.runner.calls.length > 0, "the runner was reached");
      assert.equal(s.claims.department, null, "listed, not carried");
      assert.equal(s.claims.tenant, null);
    });
  }

  for (const v of VECTORS) {
    it(`the draft's value for owner ${JSON.stringify(v.owner)} and caller ${v.caller}, over HTTP and core.invoke`, async () => {
      const r = identityRig({ pairwiseKey: KEY });
      await store(r, "a:v", v.owner);
      const h = await viaHttp(r, "a:v", { sub: v.caller });
      const i = await viaInvoke(r, "a:v", principal(v.caller));
      assert.ok(r.runner.calls.length >= 2, "the runner was reached twice");
      assert.equal(h.subject, v.result);
      assert.equal(i.subject, v.result);
    });
  }

  it("is the same across requests and across cores that share the key, and differs for another key", async () => {
    const a = identityRig({ pairwiseKey: KEY });
    const b = identityRig({ pairwiseKey: new Uint8Array(KEY) });
    const c = identityRig({ pairwiseKey: new Uint8Array(32).fill(5) });
    for (const r of [a, b, c]) await store(r, "a:v", "alice");
    const [a1, a2, b1, c1] = [
      await viaHttp(a, "a:v", { sub: "bob" }),
      await viaHttp(a, "a:v", { sub: "bob" }),
      await viaHttp(b, "a:v", { sub: "bob" }),
      await viaHttp(c, "a:v", { sub: "bob" }),
    ];
    assert.equal(a1.subject, a2.subject);
    assert.equal(a1.subject, b1.subject);
    assert.notEqual(a1.subject, c1.subject);
  });

  it("differs between two verb owners and between two callers", async () => {
    const r = identityRig({ pairwiseKey: KEY });
    await store(r, "a:v", "alice");
    await store(r, "b:v", "bob");
    const [ab, bb, ac] = [
      await viaHttp(r, "a:v", { sub: "bob" }),
      await viaHttp(r, "b:v", { sub: "bob" }),
      await viaHttp(r, "a:v", { sub: "carol" }),
    ];
    assert.equal(new Set([ab.subject, bb.subject, ac.subject]).size, 3);
  });

  it("is not changed by a later change to the host's key buffer", async () => {
    const key = new Uint8Array(KEY);
    const r = identityRig({ pairwiseKey: key });
    await store(r, "a:v", "alice");
    key.fill(0);
    assert.equal((await viaHttp(r, "a:v", { sub: "bob" })).subject, VECTORS[0]?.result);
  });

  it("anonymous caller: no subject, anonymous true, kind pairwise, no claims", async () => {
    const r = identityRig({ pairwiseKey: KEY });
    await store(r, "a:v", "alice");
    for (const s of [await viaHttp(r, "a:v", null), await viaInvoke(r, "a:v", principal(null))]) {
      assert.equal(s.subject, null);
      assert.equal(s.anonymous, true);
      assert.equal(s.kind, "pairwise");
      assert.deepEqual([s.roles, s.scopes, s.groups], [[], [], []]);
    }
    assert.ok(r.runner.calls.length >= 2, "the runner was reached");
  });
});

describe("identity import: disclosure mode", () => {
  for (const [name, view] of surfaces) {
    it(`${name}: subject is the real subject, kind real, every claim but act`, async () => {
      const r = identityRig({ discloseRealIdentity: true });
      await store(r, "a:v", "alice");
      const s = await view(r, "a:v");
      assert.ok(r.runner.calls.length > 0, "the runner was reached");
      assert.equal(s.subject, REAL);
      assert.equal(s.kind, "real");
      assert.equal(s.claims.tenant, "t1");
      assert.equal(s.claims.email, "carol@example.test");
      assert.equal(s.claims.act, null);
      assert.equal(s.sync, true);
    });
  }

  it("a key beside disclosure does not change what a verb reads", async () => {
    const r = identityRig({ discloseRealIdentity: true, pairwiseKey: KEY });
    await store(r, "a:v", "alice");
    const s = await viaHttp(r, "a:v", { sub: "bob" });
    assert.equal(s.subject, "bob");
    assert.equal(s.kind, "real");
  });

  it("anonymous caller: no subject, anonymous true, kind real", async () => {
    const r = identityRig({ discloseRealIdentity: true });
    await store(r, "a:v", "alice");
    const s = await viaHttp(r, "a:v", null);
    assert.equal(s.subject, null);
    assert.equal(s.anonymous, true);
    assert.equal(s.kind, "real");
  });
});

describe("identity import: not configured", () => {
  it("supplies no identity import and the verb still runs", async () => {
    const r = identityRig(undefined);
    await store(r, "a:v", "alice");
    const s = await viaHttp(r, "a:v", { sub: "bob" }, true);
    assert.equal(s.absent, true);
  });
});

// Each frame reads the identifier for its own verb's owner (l.1343-1348). Every frame runs as the caller.
describe("identity import: a composed tree with two verb owners", () => {
  async function tree(key: unknown) {
    const r = identityRig(key);
    const dep = async (route: string, as: string, src: string, edge?: string) => {
      const res = await deploy(r, route, { as, src, ...(edge ? { query: calls(edge) } : {}) });
      assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
      const pol = await putPolicy(r, `/${route}`, { execute: ["public"] }, as);
      assert.ok(pol.status < 300, `policy of ${route}: ${pol.status}`);
    };
    await dep("alice/d:v", "alice", "leaf");
    await dep("bob/c:v", "bob", "mid", "alice/d:v");
    await dep("alice/p:v", "alice", "root", "bob/c:v");
    return r;
  }

  it("alice's root, bob's child and alice's grandchild read P(alice), P(bob), P(alice) for caller carol", async () => {
    const r = await tree({ pairwiseKey: KEY });
    for (const s of [
      await viaHttp(r, "alice/p:v", "carol"),
      await viaInvoke(r, "alice/p:v", principal("carol")),
    ]) {
      const [root, child] = [s, s.child as Seen];
      const leaf = child?.child as Seen;
      assert.ok(child && leaf, "the tree ran three frames");
      assert.equal(root.subject, expectedPairwise("alice", "carol"));
      assert.equal(child.subject, expectedPairwise("bob", "carol"));
      assert.equal(leaf.subject, root.subject, "one owner reads one identifier across frames");
      assert.notEqual(root.subject, child.subject, "two owners read two identifiers");
      assert.equal(child.kind, "pairwise");
    }
  });

  it("in disclosure mode every frame reads the real subject", async () => {
    const r = await tree({ discloseRealIdentity: true });
    const s = await viaHttp(r, "alice/p:v", "carol");
    assert.equal(s.subject, "carol");
    assert.equal(s.child?.subject, "carol");
    assert.equal(s.child?.child?.subject, "carol");
  });
});

describe("identity import: a stored owner this core did not write", () => {
  it("a lone-surrogate owner answers 500 internal and runs nothing, in pairwise mode", async () => {
    const r = identityRig({ pairwiseKey: KEY });
    await store(r, "a:v", String.fromCharCode(0xd800));
    const res = await r.call("POST", "/a:v", { as: "bob", body: "x" });
    await assertProblem(res, 500, "internal");
    assert.equal(r.runner.calls.length, 0, "nothing ran");
  });
});
