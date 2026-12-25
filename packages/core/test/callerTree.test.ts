// The caller tree on every driver call (restact-js #301, ADR 0023 amendment): the core hands the runner who the call is
// for, so the scheduler can share places between callers. The runner here only records; what it does with the tree is
// the runner's own suite.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it, mock } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { composeStub, prog, type Step } from "./compose.helpers.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { flush, until } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { BASE, keepStrict, outErr, outOk } from "./helpers.ts";
import { put, putPublic, putRaw, who } from "./invoke.helpers.ts";
import { deployWasm, fakeWasm, steerStore } from "./wasm.helpers.ts";
import { dep, KEY, PATH, putRef, whRig } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const BODY = new Uint8Array([0x7b, 0x7d]);

type Tree = { token: string; tenant: string; nested?: boolean };
type OpenTree = { token: string; tenant?: string; nested?: boolean };
const openTreeOf = (opts: unknown) => (opts as { tree?: OpenTree }).tree;
const treeOf = (opts: unknown) => (opts as { tree?: Tree }).tree;
const sub = (s: string) => JSON.stringify({ sub: s });
const TENANT = /^[0-9a-f]{32}$/;

// A runner that advertises composition and carries a validate and a wasm driver, each recording what it was given.
function treeRig(
  o: {
    admission?: unknown;
    configured?: boolean;
    mcp?: true;
    runsAsOwner?: true;
    verbs?: (inner: VerbStore) => VerbStore;
  } = {},
) {
  const w = fakeWasm();
  const validated: { opts: unknown }[] = [];
  const store = steerStore();
  const runner = Object.assign(composeStub(), {
    preempts: true,
    httpFrames: true,
    heapCap: true,
    wasmVerbs: w,
    validate(_src: string, opts?: unknown) {
      validated.push({ opts });
      return Promise.resolve({ ok: true as const });
    },
  });
  const r = rig({
    httpVerbs: {},
    runner,
    artifacts: store.wrap,
    ...(o.admission === undefined ? {} : { admission: o.admission }),
    ...(o.configured === undefined ? {} : { configured: o.configured }),
    ...(o.mcp ? { mcp: true as const } : {}),
    ...(o.runsAsOwner ? { runsAsOwner: true as const } : {}),
    ...(o.verbs ? { verbs: o.verbs } : {}),
  });
  return Object.assign(r, { w, validated, store, runner, stub: runner });
}
type TRig = ReturnType<typeof treeRig>;

const post = (
  r: Rig,
  route: string,
  as: string | null = "alice",
  headers: Record<string, string> = {},
) => r.call("POST", `/${route}`, { ...(as === null ? {} : { as }), body: "x", headers });
const ok = (r: Rig, route = "k:v") => putPublic(r, route, { src: prog(["out", "ok"]) });
// The tree of the nth runner call, which the test insists exists so a missing call cannot pass as a missing tree.
const nth = (r: TRig, n: number) => {
  const c = r.stub.calls[n];
  assert.ok(c, `the runner took call ${n}`);
  return treeOf(c.opts);
};
// The first n runner calls' trees, in the order the runner took them.
function take(r: TRig, n: 2): [Tree, Tree];
function take(r: TRig, n: 3): [Tree, Tree, Tree];
function take(r: TRig, n: 4): [Tree, Tree, Tree, Tree];
function take(r: TRig, n: number): Tree[] {
  return Array.from({ length: n }, (_, i) => needTree(nth(r, i), `call ${i}`));
}
const needTree = (t: Tree | undefined, what: string): Tree => {
  assert.ok(t, `${what} carries a tree`);
  return t;
};

describe("an invocation's tree: the root caller", () => {
  it("a rejected tenant digest ends the call as host-error, not a throw, and nothing runs", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    const real = crypto.subtle.digest.bind(crypto.subtle);
    const spy = mock.method(
      crypto.subtle,
      "digest",
      (alg: AlgorithmIdentifier, data: BufferSource) => {
        const b = new Uint8Array(data as ArrayBuffer);
        const domain = new TextDecoder().decode(b.slice(4, 29));
        return domain === "restact-js/tree-tenant/v1"
          ? Promise.reject(new Error("digest failed"))
          : real(alg, data);
      },
    );
    try {
      const res = await post(r, "k:v", "digest-fails");
      assert.equal(res.status, 503, await res.clone().text()); // the host-error answer
      assert.equal(r.stub.calls.length, 0, "the runner was reached");
    } finally {
      spy.mock.restore();
    }
  });

  it("an anonymous caller on a host with a provider is tenant anon, with a token and no nested", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    assert.equal((await post(r, "k:v", null)).status, 200);
    assert.equal(r.stub.calls.length, 1);
    const t = needTree(nth(r, 0), "the root call");
    assert.equal(t.tenant, "anon");
    assert.equal(typeof t.token, "string");
    assert.ok(t.token.length >= 1 && t.token.length <= 128, "a token of 1 to 128 characters");
    assert.equal(t.nested, undefined, "a root is not nested");
  });

  it("a verified caller's tenant is 32 lowercase hex characters, and a root is not nested", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    assert.equal((await post(r, "k:v", "alice")).status, 200);
    const t = needTree(nth(r, 0), "the root call");
    assert.match(t.tenant, TENANT);
    assert.equal(t.nested, undefined);
    // Known vectors, computed outside the core: the first 32 hex of SHA-256 over the 4-byte-length-framed parts
    // ["restact-js/tree-tenant/v1", callerKey] and an empty body.
    assert.equal(t.tenant, "162065d17afe788fb73ff8708c74ae22");
    await post(r, "k:v", "bob");
    assert.equal(needTree(nth(r, 1), "bob's call").tenant, "525da08421ef4ea703e2c32e52c8c7d5");
  });

  it("the tenant is domain-separated: it is not the bare hash of the caller key", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    await post(r, "k:v", "alice");
    const bare = createHash("sha256").update("s:alice").digest("hex").slice(0, 32);
    assert.notEqual(needTree(nth(r, 0), "the root call").tenant, bare);
  });

  it("one subject keeps one tenant and gets a new token per request; two subjects get different tenants", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    for (const who of ["alice", "alice", "bob"]) await post(r, "k:v", who);
    const [a1, a2, b1] = take(r, 3);
    assert.equal(a1.tenant, a2.tenant, "the same subject, the same tenant");
    assert.notEqual(a1.token, a2.token, "a new token per request");
    assert.notEqual(a1.tenant, b1.tenant, "two subjects, two tenants");
  });

  it("the subject string appears nowhere in the tree, and a subject named anon does not get the anonymous tenant", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    await post(r, "k:v", sub("mallory@example.com"));
    await post(r, "k:v", sub("anon"));
    await post(r, "k:v", null);
    const [mail, named, anonymous] = take(r, 3);
    assert.doesNotMatch(JSON.stringify(mail), /mallory|example/i, "no subject text in the tree");
    assert.equal(anonymous.tenant, "anon");
    assert.notEqual(named.tenant, "anon", "a verified subject never shares the anonymous tenant");
    assert.match(named.tenant, TENANT);
  });

  it("no principal provider (an open host): a tree with the server's token and no tenant", async () => {
    const r = treeRig({ configured: false });
    await ok(r);
    r.stub.calls.length = 0;
    assert.equal((await post(r, "k:v", null)).status, 200);
    assert.equal(r.stub.calls.length, 1, "the runner was reached");
    const t = openTreeOf(r.stub.calls[0]?.opts);
    assert.ok(t, "the call carries a tree");
    assert.equal(typeof t.token, "string");
    assert.ok(t.token.length >= 1 && t.token.length <= 128);
    assert.equal(
      Object.hasOwn(t, "tenant"),
      false,
      "no tenant: there are no callers to tell apart",
    );
    assert.equal(t.nested, undefined);
    await post(r, "k:v", null);
    assert.notEqual(openTreeOf(r.stub.calls[1]?.opts)?.token, t.token, "a new token per request");
  });

  it("an open host's composed children carry the root's token, nested, and still no tenant", async () => {
    const r = treeRig({ configured: false });
    await putPublic(r, "a:v", { src: prog(["call", "c:v"]), query: "calls=c%3Av" });
    await ok(r, "c:v");
    r.stub.calls.length = 0;
    assert.equal((await post(r, "a:v", null)).status, 200);
    assert.equal(r.stub.calls.length, 2, "both frames reached the runner");
    const root = openTreeOf(r.stub.calls[0]?.opts);
    const child = openTreeOf(r.stub.calls[1]?.opts);
    assert.ok(root && child, "both frames carry a tree");
    assert.equal(root.nested, undefined);
    assert.deepEqual(child, { token: root.token, nested: true });
  });

  it("an open host's deploy driver calls carry a token and no tenant", async () => {
    const r = treeRig({ configured: false });
    r.validated.length = 0;
    const res = await deploy(r, "k:v", { as: "alice", src: prog(["out", "ok"]) });
    assert.equal(res.status, 201, await res.clone().text());
    const t = openTreeOf(r.validated[0]?.opts);
    assert.ok(t, "validate carries a tree");
    assert.equal(typeof t.token, "string");
    assert.equal(Object.hasOwn(t, "tenant"), false);
  });

  it("admission: false with a provider still passes the tree", async () => {
    const r = treeRig({ admission: false });
    await ok(r);
    r.stub.calls.length = 0;
    await post(r, "k:v", "alice");
    await post(r, "k:v", null);
    assert.match(needTree(nth(r, 0), "alice's call").tenant, TENANT);
    assert.equal(needTree(nth(r, 1), "the anonymous call").tenant, "anon");
  });
});

describe("the token is the server's, never the request's", () => {
  // A caller who could repeat one token would hold the scheduler's per-key cap open for every call under it.
  const ids = ["x-request-id", "x-correlation-id", "request-id", "traceparent", "idempotency-key"];
  it("two concurrent requests from one caller that send the same id header get different tokens, and neither is the sent value", async () => {
    const r = treeRig();
    await ok(r);
    r.stub.calls.length = 0;
    const SAME = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const headers = Object.fromEntries(ids.map((h) => [h, SAME]));
    const res = await Promise.all([0, 1].map(() => post(r, "k:v", "alice", headers)));
    assert.deepEqual(
      res.map((x) => x.status),
      [200, 200],
    );
    assert.equal(r.stub.calls.length, 2);
    const [t1, t2] = take(r, 2);
    assert.notEqual(t1.token, t2.token);
    for (const t of [t1, t2]) {
      assert.ok(!t.token.includes(SAME) && !SAME.includes(t.token), "the token is not the sent id");
    }
  });

  it("two /mcp tools/call requests that use the same JSON-RPC id get different tokens", async () => {
    const r = treeRig({ mcp: true });
    await ok(r);
    r.stub.calls.length = 0;
    const call = () =>
      r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "k:v" } },
          }),
        }),
        {},
        null,
      );
    await Promise.all([call(), call()]);
    assert.equal(r.stub.calls.length, 2, "both tools/call requests ran");
    const [t1, t2] = take(r, 2);
    assert.match(t1.tenant, TENANT, "the facet passes the caller's tree");
    assert.equal(t1.tenant, t2.tenant);
    assert.notEqual(t1.token, t2.token);
  });
});

describe("a composed child's tree", () => {
  it("is the root's token and tenant with nested: true, at every depth; the root is not nested", async () => {
    const r = treeRig();
    const step = (to: string): Step[] => [["call", to]];
    await put(r, "a:v", { src: prog(...step("b:v")), query: "calls=b%3Av" });
    await put(r, "b:v", { src: prog(...step("c:v")), query: "calls=c%3Av" });
    await ok(r, "c:v");
    r.stub.calls.length = 0;
    assert.equal((await post(r, "a:v", "alice")).status, 200);
    assert.equal(r.stub.calls.length, 3, "three frames reached the runner");
    const [root, child, grandchild] = take(r, 3);
    assert.equal(root.nested, undefined);
    assert.match(root.tenant, TENANT);
    for (const t of [child, grandchild]) {
      assert.equal(t.token, root.token, "the root's token");
      assert.equal(t.tenant, root.tenant, "the root's tenant");
      assert.equal(t.nested, true);
    }
  });

  it("an anonymous root's children are tenant anon and nested", async () => {
    const r = treeRig();
    await putPublic(r, "a:v", { src: prog(["call", "c:v"]), query: "calls=c%3Av" });
    await ok(r, "c:v");
    r.stub.calls.length = 0;
    assert.equal((await post(r, "a:v", null)).status, 200);
    const [root, child] = take(r, 2);
    assert.equal(root.tenant, "anon");
    assert.deepEqual(child, { token: root.token, tenant: "anon", nested: true });
  });

  it("two requests are two trees: a second request's children never carry the first's token", async () => {
    const r = treeRig();
    await put(r, "a:v", { src: prog(["call", "c:v"]), query: "calls=c%3Av" });
    await ok(r, "c:v");
    r.stub.calls.length = 0;
    await post(r, "a:v", "alice");
    await post(r, "a:v", "alice");
    const t = [0, 1, 2, 3].map((i) => needTree(nth(r, i), `frame ${i}`));
    assert.notEqual(t[0]?.token, t[2]?.token);
    assert.equal(t[1]?.token, t[0]?.token);
    assert.equal(t[3]?.token, t[2]?.token);
  });
});

describe("a deploy's driver calls carry the deployer, as a root", () => {
  it("validate gets the deployer's tenant and a token, not nested; the tenant is the one an invocation by the same subject gets", async () => {
    const r = treeRig();
    r.validated.length = 0;
    const res = await deploy(r, "k:v", { as: "alice", src: prog(["out", "ok"]) });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(r.validated.length, 1, "validate ran");
    const t = needTree(treeOf(r.validated[0]?.opts), "validate");
    assert.match(t.tenant, TENANT);
    assert.equal(t.nested, undefined);
    r.stub.calls.length = 0;
    await post(r, "k:v", "alice");
    assert.equal(needTree(nth(r, 0), "alice's run").tenant, t.tenant);
    await deploy(r, "j:v", { as: "bob", src: prog(["out", "ok"]) });
    assert.notEqual(needTree(treeOf(r.validated[1]?.opts), "bob's validate").tenant, t.tenant);
  });

  it("a component deploy's compile gets the deployer's tenant, a token, and no nested", async () => {
    const r = treeRig();
    const res = await deployWasm(r, "w:v");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(r.w.compileTrees.length, 1, "the deploy compiled");
    const t = needTree(r.w.compileTrees[0] as Tree | undefined, "the deploy's compile");
    assert.match(t.tenant, TENANT);
    assert.equal(t.nested, undefined);
    r.stub.calls.length = 0;
    const invoked = await post(r, "w:v", "alice");
    assert.equal(invoked.status, 200, await invoked.clone().text());
    const run = needTree(treeOf(r.w.invokes[0]?.opts), "the component's run");
    assert.equal(run.tenant, t.tenant, "the same subject, the same tenant");
    assert.equal(run.nested, undefined);
  });
});

describe("a cold build runs under the tree of the call that leads it", () => {
  it("led by a root call: the build carries that root's tree, nested, and the run the same tree, not nested", async () => {
    const r = treeRig();
    await deployWasm(r, "w:v", { query: "exec=public" });
    r.store.mode = "miss";
    const res = await post(r, "w:v", "bob");
    assert.equal(res.status, 200, await res.clone().text());
    const build = r.w.compiles.findIndex((c) => c.recompile);
    assert.ok(build >= 0, "the miss rebuilt the artifact");
    const t = needTree(r.w.compileTrees[build] as Tree | undefined, "the build");
    const run = needTree(treeOf(r.w.invokes[0]?.opts), "the run");
    // A build is counted and ordered under its leader's key but never capped, so it is always nested.
    assert.deepEqual(t, { ...run, nested: true }, "the build is the leader's tree, nested");
    assert.equal(run.nested, undefined, "the root's own run is not nested");
    assert.match(t.tenant, TENANT);
  });

  it("led by a composed call: the root's token and tenant, nested", async () => {
    const r = treeRig();
    await deployWasm(r, "w:v", { query: "exec=public" });
    await putPublic(r, "p:v", { src: prog(["call", "w:v"]), query: "calls=w%3Av" });
    r.store.mode = "miss";
    r.stub.calls.length = 0;
    const res = await post(r, "p:v", "bob");
    assert.equal(res.status, 200, await res.clone().text());
    const root = needTree(nth(r, 0), "the root frame");
    const build = r.w.compiles.findIndex((c) => c.recompile);
    assert.ok(build >= 0, "the miss rebuilt the artifact");
    assert.deepEqual(r.w.compileTrees[build], {
      token: root.token,
      tenant: root.tenant,
      nested: true,
    });
    assert.deepEqual(treeOf(r.w.invokes[0]?.opts), {
      token: root.token,
      tenant: root.tenant,
      nested: true,
    });
  });
});

describe("a webhook run's tree follows the principal it runs as: the anonymous bucket", () => {
  it("the run carries tenant anon, not the verb owner's, and is not nested", async () => {
    const r = whRig();
    await putRef(r);
    const gated = await dep(r, { over: { verify: "github" } });
    assert.equal(gated.status, 201, await gated.clone().text());
    const other = await deploy(r, "c/d:v", { as: "alice", src: prog(["out", "ok"]) });
    assert.equal(other.status, 201, await other.clone().text());
    r.runner.calls.length = 0;
    assert.equal((await r.call("POST", "/c/d:v", { as: "alice", body: "x" })).status, 200);
    const owner = needTree(treeOf(r.runner.calls[0]?.opts), "alice's own call");
    r.runner.calls.length = 0;
    const res = await r.call("POST", PATH, {
      as: null,
      body: BODY,
      headers: {
        "content-type": "application/octet-stream",
        ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: "msg_tree" }),
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.runner.calls.length, 1, "the verified delivery ran once");
    const t = needTree(treeOf(r.runner.calls[0]?.opts), "the webhook run");
    assert.equal(t.tenant, "anon", "the run executes as anonymous after verification");
    assert.notEqual(t.tenant, owner.tenant, "the verb owner's tenant never shelters a webhook run");
    assert.equal(t.nested, undefined);
  });
});

// An authenticated sender's delivery is verified by its signature and then runs as anonymous, or as the owner once an
// owner-run verb switches (ADR 0038 section 8). Either way the sender's tenant never carries the run.
describe("a webhook delivery from an authenticated sender to an owner-run verb", () => {
  it("the run carries tenant anon, neither the sender's nor the owner's", async () => {
    const r = whRig({ runsAsOwner: true });
    await putRef(r);
    const gated = await dep(r, { over: { verify: "github", runs_as: "owner" } });
    assert.equal(gated.status, 201, await gated.clone().text());
    // The verb is owner-run, so a later switch to the owner has something to switch.
    assert.equal((await r.innerVerbs.get("a/b", "v"))?.declarations.runsAs, "owner");
    const own = await deploy(r, "c/d:v", {
      as: "alice",
      src: prog(["out", "ok"]),
      query: "exec=public",
    });
    assert.equal(own.status, 201, await own.clone().text());
    r.runner.calls.length = 0;
    // The tenants the two named principals would have, read from their own calls.
    for (const who of ["alice", "bob"]) {
      assert.equal((await r.call("POST", "/c/d:v", { as: who, body: "x" })).status, 200);
    }
    const [alice, bob] = r.runner.calls.map((c) => needTree(treeOf(c.opts), "a named call"));
    r.runner.calls.length = 0;
    const res = await r.call("POST", PATH, {
      as: "bob",
      body: BODY,
      headers: {
        "content-type": "application/octet-stream",
        ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: "msg_tree_auth" }),
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.runner.calls.length, 1, "the verified delivery ran once");
    const t = needTree(treeOf(r.runner.calls[0]?.opts), "the webhook run");
    assert.equal(t.tenant, "anon");
    assert.notEqual(t.tenant, bob?.tenant, "the sender's tenant does not carry the run");
    assert.notEqual(t.tenant, alice?.tenant, "the owner's tenant does not carry the run");
    assert.equal(t.nested, undefined);
  });
});

describe("a run as the owner keeps the requester's tenant", () => {
  it("bob's call of alice's owner-run verb carries bob's tenant, as his own call does, never alice's", async () => {
    const r = treeRig({ runsAsOwner: true });
    const base = {
      owner: "alice",
      codeBy: "alice",
      policy: { execute: ["public"] },
      src: prog(["out", "ok"]),
    };
    await putRaw(r, "k:v", {
      ...base,
      declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" },
    });
    await putRaw(r, "k:w", { ...base, declarations: { kind: "action" } });
    for (const [route, as] of [
      ["k:w", "bob"],
      ["k:v", "bob"],
      ["k:w", "alice"],
    ] as const)
      assert.equal((await post(r, route, as)).status, 200);
    const [own, owned, alice] = take(r, 3);
    assert.equal(
      owned.tenant,
      own.tenant,
      "authority switches to the owner, cost stays with the requester",
    );
    assert.notEqual(owned.tenant, alice.tenant, "alice's tenant is not lent to bob's call");
    assert.equal(owned.nested, undefined);
  });
});

// The doors besides HTTP, and a child that outlives its root.
async function mcpInvoke(r: TRig, route: string, as: string) {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": as },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "call_action", arguments: { route } },
      }),
    }),
    {},
    null,
  );
  const out = (await res.json()) as { result?: { isError?: boolean }; error?: unknown };
  assert.equal(out.error, undefined, JSON.stringify(out));
  assert.notEqual(out.result?.isError, true, JSON.stringify(out));
}

describe("the other doors to a root carry the tree an HTTP root does", () => {
  // The tenant an HTTP root by alice gets, so the doors are compared with it and not with a second hash here.
  async function httpTree(r: TRig) {
    r.stub.calls.length = 0;
    assert.equal((await post(r, "k:v", "alice")).status, 200);
    return needTree(nth(r, 0), "the HTTP root");
  }

  it("core.invoke: a token that is the correlation id, alice's tenant, not nested", async () => {
    const r = treeRig();
    await ok(r);
    const http = await httpTree(r);
    r.stub.calls.length = 0;
    const out = await r.core.invoke("k:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(r.stub.calls.length, 1, "the runner was reached");
    const t = needTree(nth(r, 0), "core.invoke");
    const id = (r.stub.calls[0]?.opts as { correlationId?: string } | undefined)?.correlationId;
    assert.equal(t.token, id);
    assert.equal(t.tenant, http.tenant);
    assert.notEqual(t.token, http.token);
    assert.equal(Object.hasOwn(t, "nested"), false);
  });

  it("an MCP tools/call: alice's tenant, a token of its own, not nested", async () => {
    const r = treeRig({ mcp: true });
    await ok(r);
    const http = await httpTree(r);
    r.stub.calls.length = 0;
    await mcpInvoke(r, "k:v", "alice");
    assert.equal(r.stub.calls.length, 1, "the runner was reached");
    const t = needTree(nth(r, 0), "the MCP call");
    const id = (r.stub.calls[0]?.opts as { correlationId?: string } | undefined)?.correlationId;
    assert.equal(t.token, id);
    assert.equal(t.tenant, http.tenant);
    assert.notEqual(t.token, http.token);
    assert.equal(Object.hasOwn(t, "nested"), false);
  });
});

// A verb store whose reads of one route wait on a promise the test releases, once the test arms it.
function holdingVerbs(route: string) {
  const h = { armed: false, release: () => {}, reads: 0 };
  const open = new Promise<void>((f) => {
    h.release = f;
  });
  const waits = async (p: string) => {
    if (h.armed && p.replace(/^\//, "") === route) {
      h.reads++;
      await open;
    }
  };
  const wrap = (v: VerbStore): VerbStore =>
    keepStrict(
      {
        atomicConditional: v.atomicConditional,
        list: (...a) => v.list(...a),
        async candidates(p, ...a) {
          await waits(p);
          return v.candidates(p, ...a);
        },
        async get(p, ...a) {
          await waits(p);
          return v.get(p, ...a);
        },
        put: v.put?.bind(v) as VerbStore["put"],
        delete: v.delete?.bind(v) as VerbStore["delete"],
      },
      v,
    );
  return Object.assign(h, { wrap });
}

describe("a child that arrives after its root settled", () => {
  // The root's answer ends the request's signal, so the core refuses the child before its driver call; the runner's
  // own refusal of a late nested token is pinned by the runner's tests.
  it("never reaches the driver, and its compose call settles without its held read", async () => {
    const hold = holdingVerbs("c");
    const r = treeRig({ verbs: hold.wrap });
    await ok(r, "c:v");
    await put(r, "p:v", { src: prog(["call", "c:v"]), query: "calls=c%3Av" });
    const late: Promise<unknown>[] = [];
    let settled = false;
    r.stub.handler = (c) => {
      if (!c.source.includes('"call"')) return outOk("leaf");
      // The parent starts a compose call it does not wait for, then fails: the root settles while the child's
      // closure sits between the compose call and its driver call.
      hold.armed = true;
      const imports = c.opts.imports as {
        compose: { invoke(...a: unknown[]): Promise<unknown> };
      };
      late.push(
        imports.compose
          .invoke("c:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs })
          .catch(() => {})
          .finally(() => {
            settled = true;
          }),
      );
      return Promise.resolve(outErr("host-error", "lost", true));
    };
    r.stub.calls.length = 0;
    const res = await post(r, "p:v", "alice");
    assert.equal(res.status, 500, "the root settled host-error");
    assert.equal(late.length, 1, "the parent's compose call was made (the intercept fired)");
    await until(() => hold.reads > 0, "the child's verb read, held");
    await until(() => settled, "the late compose call settled while its read is still held");
    hold.release();
    await Promise.all(late);
    await flush();
    assert.equal(r.stub.calls.length, 1, "the late child never reached the driver");
  });
});
