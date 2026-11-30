// ADR 0028 section 2: the feature tokens and the interfaces listing follow the identity option.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery, entryFor, member } from "./deploy.helpers.ts";
import { assertImplications, features } from "./grants.helpers.ts";
import { identityRig, KEY } from "./identity.helpers.ts";
import { put, putFn } from "./invoke.helpers.ts";

const IDENT = "rest-act:plugin/identity";
const CORE = ["caller-identity", "identity-subject-kind", "caller-groups"];
// The invoker and the actor are not implemented; sealed subjects are not offered (ADR 0028 section 2).
const NEVER = ["identity-invoker", "identity-actor", "sealed-subjects"];

describe("identity tokens", () => {
  it("advertises none while identity is not configured", async () => {
    const f = await features(identityRig(undefined));
    for (const t of [...CORE, "identity-real", ...NEVER]) assert.ok(!f.includes(t), t);
  });

  it("pairwise: caller-identity, identity-subject-kind and caller-groups, and not identity-real", async () => {
    const f = await features(identityRig({ pairwiseKey: KEY }));
    for (const t of CORE) assert.ok(f.includes(t), t);
    assert.ok(!f.includes("identity-real"), "identity-real only when disclosing");
    for (const t of NEVER) assert.ok(!f.includes(t), t);
  });

  it("pairwise with a claims allowlist still does not advertise identity-real", async () => {
    const f = await features(identityRig({ pairwiseKey: KEY, claims: ["tenant"] }));
    assert.ok(f.includes("caller-identity"));
    assert.ok(!f.includes("identity-real"));
  });

  it("disclosure adds identity-real", async () => {
    const f = await features(identityRig({ discloseRealIdentity: true }));
    for (const t of [...CORE, "identity-real"]) assert.ok(f.includes(t), t);
    for (const t of NEVER) assert.ok(!f.includes(t), t);
  });

  it("a key beside disclosure advertises identity-real too", async () => {
    const f = await features(identityRig({ discloseRealIdentity: true, pairwiseKey: KEY }));
    assert.ok(f.includes("identity-real"));
  });

  it("caller-identity always comes with identity-subject-kind (l.1271-1272)", async () => {
    for (const id of [{ pairwiseKey: KEY }, { discloseRealIdentity: true }]) {
      const f = await features(identityRig(id));
      assert.ok(f.includes("caller-identity") && f.includes("identity-subject-kind"));
      assertImplications(f, JSON.stringify(id));
    }
  });
});

const interfaces = (e: Record<string, unknown> | undefined) =>
  (member(e, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
async function listed(r: ReturnType<typeof identityRig>, route: string) {
  const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
    string,
    unknown
  >;
  const entry = await entryFor(r, route, "alice");
  assert.deepEqual(interfaces(meta), interfaces(entry), "discovery and meta list one thing");
  return interfaces(entry);
}

describe("identity in capabilities.interfaces", () => {
  const COMPOSE = "rest-act:plugin/compose";
  const HOST = "rest-act:plugin/host";
  const OBJECT = "rest-act:plugin/object";

  it("lists the identity interface for an action and a function while configured, in both modes", async () => {
    for (const id of [{ pairwiseKey: KEY }, { discloseRealIdentity: true }]) {
      const r = identityRig(id);
      await put(r, "a:act", { src: "x" });
      await putFn(r, "a:fn", { src: "x" });
      assert.deepEqual(
        await listed(r, "a:act"),
        [COMPOSE, HOST, IDENT, OBJECT],
        JSON.stringify(id),
      );
      assert.deepEqual(await listed(r, "a:fn"), [COMPOSE, HOST, IDENT, OBJECT], JSON.stringify(id));
    }
  });

  it("lists no identity interface when identity is not configured", async () => {
    const r = identityRig(undefined);
    await put(r, "a:act", { src: "x" });
    assert.ok(!(await listed(r, "a:act"))?.includes(IDENT));
  });

  it("the service document's default capabilities carry no interfaces member", async () => {
    const r = identityRig({ pairwiseKey: KEY });
    const doc = (await (await discovery(r)).json()) as {
      service: { defaultCapabilities: Record<string, unknown> };
    };
    assert.equal(doc.service.defaultCapabilities.interfaces, undefined);
  });
});
