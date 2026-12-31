// restact/restact#344: a PUT of a verb's code edits the definition at its path, overrides an inherited one with a local
// definition the caller owns, or is 404 where the verb is neither.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeRig, composeStub } from "./compose.helpers.ts";
import {
  deploy,
  entryFor,
  JS,
  member,
  policyOf,
  putCode,
  putPolicy,
  rig,
  SRC,
  SRC2,
} from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { deployWasm, putWasm, wasmRig } from "./wasm.helpers.ts";
import { dep, GATED, putRef, whRig } from "./webhook.helpers.ts";

type R = ReturnType<typeof rig>;
// Implicit binding, so only the verbs' own rules decide unless a test sets up anchors itself.
const open = (over: Parameters<typeof rig>[0] = {}) =>
  rig({ noAnchors: true, objectBinding: "implicit", ...over });
const httpOpen = () =>
  open({ httpVerbs: {}, runner: Object.assign(composeStub(), { httpFrames: true }) });
// A deployment the test rests on, so a refused one fails here and not later.
async function made(r: R, route: string, o: Parameters<typeof deploy>[2]) {
  const res = await deploy(r, route, o);
  assert.equal(res.status, 201, await res.clone().text());
}
// The same, with its code opened for everyone to read, which an override by someone else needs.
async function madeReadable(r: R, route: string, o: Parameters<typeof deploy>[2]) {
  await made(r, route, o);
  await readable(r, route);
}
async function readable(r: R, route: string) {
  const path = `/${route.replace("{id}", "%7Bid%7D")}`;
  const res = await putPolicy(r, path, { read: ["public"] });
  assert.equal(res.status, 200, await res.clone().text());
}
const TOP = "offices:holidays";
const AT = "/offices/paris:holidays";
const recordOf = (r: R, pattern = "offices/paris", name = "holidays") =>
  r.innerVerbs.get(pattern, name);
const declOf = async (r: R, pattern?: string, name?: string) =>
  ((await recordOf(r, pattern, name))?.declarations ?? {}) as Record<string, unknown>;
const textOf = async (r: R, pattern?: string) => {
  const rec = await recordOf(r, pattern);
  return rec && new TextDecoder().decode(rec.code);
};
// Rewrites the stored inherited record as another host might have left it.
async function rewrite(
  r: R,
  f: (d: Record<string, unknown>) => Record<string, unknown>,
  name?: string,
) {
  const cur = await recordOf(r, "offices", name);
  assert.ok(cur);
  const { version, ...rec } = cur;
  const next = { ...rec, declarations: f(rec.declarations as Record<string, unknown>) };
  assert.ok(await r.innerVerbs.put?.(next as never, version));
}
async function refused(res: Response, status: number, code: string, detail?: RegExp) {
  if (detail) assert.match(String((await res.clone().json()).detail), detail);
  await assertProblem(res, status, code);
}
async function conflict(r: R, res: Response, detail: RegExp) {
  const body = (await res.clone().json()) as { detail?: string };
  assert.match(String(body.detail), detail);
  assert.match(String(body.detail), /POST \/act\/modules/);
  await assertProblem(res, 409, "conflict");
  assert.equal(await recordOf(r), undefined, "nothing is created");
}

describe("a code PUT where the verb is inherited creates a local definition", () => {
  it("keeps the kind, the media type and who may run it, and the caller owns it", async () => {
    const r = open();
    const q = "produces=text/plain&description=days&wall_ms=900";
    await madeReadable(r, TOP, { as: "alice", kind: "function", query: q });
    assert.equal((await putCode(r, AT, { as: "bob", src: SRC2 })).status, 201);
    const rec = await recordOf(r);
    assert.equal(rec?.owner, "bob");
    assert.equal(rec?.codeBy, "bob");
    assert.equal(rec?.declBy, "bob");
    assert.deepEqual(await declOf(r), await declOf(r, "offices"));
    assert.equal(await textOf(r), SRC2);
    assert.equal(await textOf(r, "offices"), SRC, "the inherited verb is unchanged");
    assert.equal((await recordOf(r, "offices"))?.owner, "alice");
    const mine = await entryFor(r, "offices/paris:holidays", "bob");
    assert.equal(member(mine, "kind"), "function");
    assert.equal(member(mine, "ownedByCaller"), true);
  });

  it("copies the read and execute rules, and leaves write to the new owner alone", async () => {
    const r = open();
    await made(r, TOP, { as: "alice", kind: "function" });
    const p = { read: ["sub:bob"], execute: ["sub:bob", "owner"], write: ["sub:carol"] };
    assert.equal((await putPolicy(r, "/offices:holidays", p)).status, 200);
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
    const got = await policyOf(r, AT, "bob");
    assert.deepEqual(got.read, ["sub:bob"]);
    assert.deepEqual(got.execute, ["sub:bob", "owner"]);
    assert.deepEqual(got.write, ["owner"]);
    assert.equal(got.owner, "bob");
    await assertProblem(await putCode(r, AT, { as: "carol" }), 403, "forbidden");
  });

  it("a caller who may not read the inherited code is refused as a GET of it is", async () => {
    const r = open();
    await made(r, TOP, { as: "alice", kind: "function" });
    assert.equal((await putPolicy(r, "/offices:holidays", { read: "owner" })).status, 200);
    assert.equal((await r.call("GET", `${AT}/code`, { as: "bob" })).status, 403);
    await assertProblem(await putCode(r, AT, { as: "bob" }), 403, "forbidden");
    assert.equal(await recordOf(r), undefined);
    // Its owner may read it, whatever the rule names.
    assert.equal((await putPolicy(r, "/offices:holidays", { read: "sub:bob" })).status, 200);
    assert.equal((await putCode(r, AT, { as: "alice" })).status, 201);
  });

  it("write on the inherited verb is not asked for, and does not carry", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice", kind: "function" });
    await assertProblem(await putCode(r, "/offices:holidays", { as: "bob" }), 403, "forbidden");
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
    await assertProblem(await putCode(r, AT, { as: "alice" }), 403, "forbidden");
  });

  it("a withheld grant stays withheld", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice", kind: "function", query: "compose=deny" });
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
    assert.deepEqual((await declOf(r)).grants, { compose: "deny" });
  });

  it("the nearest definition is the one inherited, and a second PUT edits the local one", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice", kind: "function" });
    await madeReadable(r, "offices/{id}:holidays", { as: "alice", kind: "action" });
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
    assert.equal((await declOf(r)).kind, "action");
    assert.equal((await putCode(r, AT, { as: "bob", src: SRC2 })).status, 200);
    assert.equal(await textOf(r), SRC2);
  });

  it("an accessor keeps its function kind", async () => {
    const r = open({ accessors: { implicitBinding: "allow" } });
    await madeReadable(r, "offices:get", { as: "alice", kind: "function" });
    assert.equal((await putCode(r, "/offices/paris:get", { as: "bob" })).status, 201);
    assert.equal((await declOf(r, "offices/paris", "get")).kind, "function");
  });

  it("strict binding decides it as a creation, before anything of the inherited verb", async () => {
    const r = open({ objectBinding: "strict" });
    await r.call("PUT", "/offices", { as: "alice", body: { a: 1 } });
    await madeReadable(r, TOP, { as: "alice", kind: "function" });
    await assertProblem(await putCode(r, AT, { as: "bob" }), 409, "object-binding");
    await r.call("PUT", "/offices/paris", {
      as: "bob",
      body: { a: 1, $policy: { read: ["public"] } },
    });
    await assertProblem(await putCode(r, AT, { as: "alice" }), 403, "forbidden");
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
  });

  it("the new definition counts against its owner's quota", async () => {
    const r = open({ ownerQuota: { verbs: 1 } });
    await madeReadable(r, TOP, { as: "alice", kind: "function" });
    await made(r, "mine:own", { as: "bob" });
    const res = await putCode(r, AT, { as: "bob" });
    await assertProblem(res, 429, "quota");
    assert.equal(await recordOf(r), undefined);
  });
});

describe("an override of a foreign record", () => {
  it("is 503 when a declaration it copies throws", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice", kind: "function" });
    const get = r.innerVerbs.get.bind(r.innerVerbs);
    r.innerVerbs.get = async (p: string, v: string) => {
      const rec = await get(p, v);
      if (!rec || p !== "offices") return rec;
      const declarations = Object.defineProperty({ ...rec.declarations }, "world", {
        enumerable: true,
        get() {
          throw new Error("store");
        },
      });
      return { ...rec, declarations };
    };
    await assertProblem(await putCode(r, AT, { as: "bob" }), 503, "unavailable");
    assert.equal(await recordOf(r), undefined);
  });

  it("is 500 for an accessor of the wrong kind, and stores nothing", async () => {
    const r = open({ accessors: { implicitBinding: "allow" } });
    await madeReadable(r, "offices:get", { as: "alice", kind: "function" });
    await rewrite(r, (d) => ({ ...d, kind: "action" }), "get");
    await assertProblem(await putCode(r, "/offices/paris:get", { as: "bob" }), 500, "internal");
    assert.equal(await recordOf(r, "offices/paris", "get"), undefined);
  });
});

describe("an override records the calls again", () => {
  it("takes each callee's kind and owner as they are now", async () => {
    const r = composeRig({ noAnchors: true, objectBinding: "implicit" });
    await made(r, "tools:sum", { as: "alice", kind: "function" });
    await madeReadable(r, TOP, { as: "alice", query: "calls=tools:sum" });
    await r.call("DELETE", "/tools:sum/code", { as: "alice" });
    await made(r, "tools:sum", { as: "carol", kind: "action" });
    assert.equal((await putCode(r, AT, { as: "bob" })).status, 201);
    assert.deepEqual((await declOf(r)).callGraph, [{ verb: "tools:sum", kind: "action" }]);
    assert.deepEqual((await recordOf(r))?.callOwners, { "tools:sum": "carol" });
  });

  it("refuses a function whose callee became an action, as a deployment does", async () => {
    const r = composeRig({ noAnchors: true, objectBinding: "implicit" });
    await made(r, "tools:sum", { as: "alice", kind: "function" });
    await madeReadable(r, TOP, { as: "alice", kind: "function", query: "calls=tools:sum" });
    assert.equal((await deploy(r, "tools:sum", { as: "alice", kind: "action" })).status, 200);
    await assertProblem(await putCode(r, AT, { as: "bob" }), 400, "invalid-call-graph");
    assert.equal(await recordOf(r), undefined);
  });
});

describe("a code PUT cannot override a verb that holds authority", () => {
  it("one that runs as its owner", async () => {
    const r = open({ runsAsOwner: true });
    await madeReadable(r, TOP, { as: "alice", query: "runs_as=owner" });
    await conflict(r, await putCode(r, AT, { as: "bob" }), /runs as its owner/);
    // Its own owner is refused too: the opt-in is stated in a deployment, never carried.
    await conflict(r, await putCode(r, AT, { as: "alice" }), /runs as its owner/);
  });

  it("one whose stored opt-in this server does not run", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice" });
    await rewrite(r, (d) => ({ ...d, runsAs: "other" }));
    await conflict(r, await putCode(r, AT, { as: "bob" }), /runs as its owner/);
  });

  it("one that verifies webhooks", async () => {
    const r = whRig({ noAnchors: true, objectBinding: "implicit" } as never);
    await putRef(r);
    const made = await dep(r, { over: GATED });
    assert.equal(made.status, 201, await made.clone().text());
    const res = await putCode(r, "/a/b/c:v", { as: "alice" });
    assert.match(String((await res.clone().json()).detail), /webhook.*POST \/act\/modules/);
    await assertProblem(res, 409, "conflict");
    assert.equal((await r.innerVerbs.list()).items.length, 1);
  });

  it("one with a stored verify where webhooks are off, malformed or not", async () => {
    for (const verify of [{ scheme: "x" }, null]) {
      const r = open();
      await madeReadable(r, TOP, { as: "alice" });
      await rewrite(r, (d) => ({ ...d, httpVerb: { produces: ["text/plain"], verify } }));
      await conflict(r, await putCode(r, AT, { as: "bob" }), /webhook/);
    }
  });

  it("one with a redirect grant, while a plain http declaration is kept", async () => {
    const q = "http=true&produces=text/plain";
    const r = httpOpen();
    await madeReadable(r, TOP, { as: "alice", query: `${q}&redirects=same-origin` });
    await conflict(r, await putCode(r, AT, { as: "bob" }), /redirect/);
    const r2 = httpOpen();
    await madeReadable(r2, TOP, { as: "alice", query: q });
    assert.equal((await putCode(r2, AT, { as: "bob" })).status, 201);
    assert.ok((await declOf(r2)).httpVerb);
    assert.deepEqual((await declOf(r2)).httpVerb, (await declOf(r2, "offices")).httpVerb);
  });

  it("answers 403, not the reason, to a caller who may not read it", async () => {
    const r = open({ runsAsOwner: true });
    await made(r, TOP, { as: "alice", query: "runs_as=owner" });
    await putPolicy(r, "/offices:holidays", { read: "owner" });
    await assertProblem(await putCode(r, AT, { as: "bob" }), 403, "forbidden");
  });
});

describe("a stored inherited record that cannot be read", () => {
  it("malformed declarations are refused as meta refuses them", async () => {
    const r = open();
    await madeReadable(r, TOP, { as: "alice" });
    await rewrite(r, () => [] as never);
    assert.equal((await r.call("GET", `${AT}/meta`, { as: "bob" })).status, 500);
    await refused(await putCode(r, AT, { as: "bob" }), 500, "internal");
    assert.equal(await recordOf(r), undefined);
  });
});

describe("a code PUT where no verb of that name is defined or inherited", () => {
  it("is 404 and creates nothing", async () => {
    const r = open();
    await made(r, "offices:other", { as: "alice" });
    await assertProblem(await putCode(r, AT, { as: "bob" }), 404, "not-found");
    // A sibling and a descendant are not inherited from.
    await made(r, "offices/paris/sales:holidays", { as: "alice" });
    await made(r, "offices/rome:holidays", { as: "alice" });
    await assertProblem(await putCode(r, AT, { as: "bob" }), 404, "not-found");
    assert.equal(await recordOf(r), undefined);
  });

  it("the anonymous caller's 401 and a missing binding still come first", async () => {
    const r = open({ objectBinding: "strict" });
    await assertProblem(await putCode(r, AT, {}), 401, "unauthorized");
    await assertProblem(await putCode(r, AT, { as: "bob" }), 409, "object-binding");
  });
});

describe("a component override", () => {
  it("over a script keeps the declarations and takes its own imports", async () => {
    const r = wasmRig({ noAnchors: true, objectBinding: "implicit" });
    await madeReadable(r, TOP, { as: "alice", kind: "function", query: "mem_mb=32" });
    const res = await putWasm(r, AT, { as: "bob" });
    assert.equal(res.status, 201, await res.clone().text());
    const rec = await r.innerVerbs.get("offices/paris", "holidays");
    const d = rec?.declarations as Record<string, unknown>;
    assert.equal(d.kind, "function");
    assert.deepEqual(d.capabilities ?? {}, {});
    assert.equal(rec?.artifactHashes?.length, 1);
  });

  it("a script over a component with a fuel limit is refused, as an edit is", async () => {
    const r = wasmRig({ noAnchors: true, objectBinding: "implicit" });
    const made = await deployWasm(r, TOP, { query: "fuel=1000000" });
    assert.equal(made.status, 201, await made.clone().text());
    await readable(r, TOP);
    const res = await putCode(r as never, AT, { as: "bob", ct: JS });
    await assertProblem(res, 501, "unsupported-feature");
  });
});
