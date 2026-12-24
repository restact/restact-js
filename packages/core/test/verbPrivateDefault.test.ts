// Feature `verb-private-default`: a verb belongs to its owner alone until the owner opens it (draft "Creating a verb",
// "Overriding an inherited verb by saving code").
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, composeRig, prog } from "./compose.helpers.ts";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  entryFor,
  policyOf,
  putCode,
  putPolicy,
  SRC2,
} from "./deploy.helpers.ts";
import { assertProblem, BASE, keepStrict } from "./helpers.ts";
import { fn } from "./native.helpers.ts";
import { raRig, dep as runsAsDep, WARN } from "./runsAs.helpers.ts";
import { putRef, refused, dep as whDep, whRig } from "./webhook.helpers.ts";

const open = (over: Parameters<typeof rig>[0] = {}) =>
  rig({ noAnchors: true, objectBinding: "implicit", ...over });
const ROUTE = "shelf:played";
const AT = "/shelf:played";
const OWNER_ONLY = { read: "owner", execute: "owner", write: "owner" };

async function made(r: Rig, route: string, o: Parameters<typeof deploy>[2], status = 201) {
  const res = await deploy(r, route, o);
  assert.equal(res.status, status, await res.clone().text());
}
const recordOf = (r: Rig, pattern = "shelf", name = "played") => r.innerVerbs.get(pattern, name);
const statusOf = async (r: Rig, path: string, as: CallInit["as"]) =>
  (await r.call("GET", path, { as })).status;
// The stored record as another host, or a version with another default, might have left it.
async function storePolicy(r: Rig, policy: unknown, pattern = "shelf") {
  const cur = await recordOf(r, pattern);
  assert.ok(cur);
  const { version, policy: _policy, ...rec } = cur;
  const next = { ...rec, ...(policy === undefined ? {} : { policy }) };
  assert.ok(await r.innerVerbs.put?.(next as never, version));
}

async function mcp(r: Rig, name: string, args: unknown, as: string) {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": as },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {},
    null,
  );
  type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };
  return ((await res.json()) as { result: Result }).result;
}

describe("a new verb is its owner's alone", () => {
  it("stores and shows owner for read, execute and write", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    assert.deepEqual((await recordOf(r))?.policy, OWNER_ONLY);
    const shown = await r.call("GET", `${AT}/policy`, { as: "alice" });
    assert.deepEqual(await shown.json(), { owner: "alice", ...OWNER_ONLY });
  });

  for (const as of ["bob", null]) {
    it(`refuses ${as ?? "an anonymous caller"} the run, the properties and the listing until the owner opens it`, async () => {
      const r = open();
      await made(r, ROUTE, { as: "alice", kind: "function" });
      const no = as === null ? 401 : 403;
      for (const p of ["", "/code", "/meta", "/policy"]) {
        assert.equal(await statusOf(r, AT + p, as), no, p || "run");
        assert.equal(await statusOf(r, AT + p, "alice"), 200, `the owner's ${p || "run"}`);
      }
      assert.equal(r.stub.calls.length, 1, "only the owner's call ran");
      assert.equal(await entryFor(r, ROUTE, as), undefined);
      assert.ok(await entryFor(r, ROUTE, "alice"));

      assert.equal((await putPolicy(r, AT, { execute: "public" })).status, 200);
      assert.equal(await statusOf(r, AT, as), 200);
      assert.ok(await entryFor(r, ROUTE, as), "whoever may run it sees it");
      assert.equal(await statusOf(r, `${AT}/code`, as), no, "the source stays closed");

      assert.equal((await putPolicy(r, AT, { read: "public" })).status, 200);
      assert.equal(await statusOf(r, `${AT}/code`, as), 200);
    });
  }

  it("exec=public opens execute alone, and exec=owner says what the default is", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function", query: "exec=public" });
    assert.deepEqual((await recordOf(r))?.policy, { ...OWNER_ONLY, execute: "public" });
    assert.equal(await statusOf(r, AT, "bob"), 200);
    for (const p of ["/code", "/meta", "/policy"]) {
      assert.equal(await statusOf(r, AT + p, "bob"), 403, p);
    }
    await assertProblem(await putCode(r, AT, { as: "bob" }), 403, "forbidden");
    await made(r, "shelf:mine", { as: "alice", query: "exec=owner" });
    assert.deepEqual((await recordOf(r, "shelf", "mine"))?.policy, OWNER_ONLY);
  });

  it("refuses any other exec, an empty one included, and stores nothing", async () => {
    const r = open();
    for (const v of ["", "Public", "sub:bob", "public,owner"]) {
      const res = await deploy(r, ROUTE, { as: "alice", query: `exec=${encodeURIComponent(v)}` });
      await assertProblem(res, 400, "invalid-input");
    }
    assert.equal(await recordOf(r), undefined);
  });

  type Listed = { verbs: { route: string }[] };
  it("the MCP facet lists it to and runs it for its owner alone", async () => {
    const r = open({ mcp: true });
    await made(r, ROUTE, { as: "alice", kind: "function" });
    const routes = async (as: string) =>
      ((await mcp(r, "list_verbs", {}, as)).structuredContent as Listed).verbs.map((v) => v.route);
    assert.deepEqual(await routes("alice"), [ROUTE]);
    assert.deepEqual(await routes("bob"), []);
    const no = await mcp(r, "call_function", { route: ROUTE }, "bob");
    assert.equal(no.isError, true);
    assert.equal(no.structuredContent?.status, 403);
    assert.notEqual((await mcp(r, "call_function", { route: ROUTE }, "alice")).isError, true);
  });

  it("a verb that anyone may run cannot lend a caller one that only its owner may", async () => {
    const r = composeRig({ noAnchors: true, objectBinding: "implicit" });
    const fnOf = (src: string, query = "") => ({ as: "alice", kind: "function", src, query });
    await made(r, "shelf:inner", fnOf(prog(["out", "inner"])));
    const src = prog(["call", "shelf:inner"]);
    await made(r, "shelf:outer", fnOf(src, `exec=public&${calls("shelf:inner")}`));
    assert.equal(await statusOf(r, "/shelf:outer", "alice"), 200);
    assert.equal(await statusOf(r, "/shelf:outer", "bob"), 403);
    assert.equal((await putPolicy(r, "/shelf:inner", { execute: "public" })).status, 200);
    assert.equal(await statusOf(r, "/shelf:outer", "bob"), 200);
  });
});

describe("a replacement keeps the policy", () => {
  const p = { read: ["sub:bob"], execute: ["owner", "sub:bob"], write: ["owner", "sub:carol"] };

  it("the owner's upload and code write keep every rule, and exec changes execute alone", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice" });
    assert.equal((await putPolicy(r, AT, p)).status, 200);
    await made(r, ROUTE, { as: "alice", src: SRC2 }, 200);
    assert.deepEqual((await recordOf(r))?.policy, p);
    assert.equal((await putCode(r, AT, { as: "alice" })).status, 200);
    assert.deepEqual((await recordOf(r))?.policy, p);
    await made(r, ROUTE, { as: "alice", query: "exec=public" }, 200);
    assert.deepEqual((await recordOf(r))?.policy, { ...p, execute: "public" });
    await made(r, ROUTE, { as: "alice" }, 200);
    assert.deepEqual((await recordOf(r))?.policy, { ...p, execute: "public" });
  });

  it("a write grantee keeps it too, and may not send exec", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice" });
    assert.equal((await putPolicy(r, AT, p)).status, 200);
    await made(r, ROUTE, { as: "carol", src: SRC2 }, 200);
    assert.deepEqual((await recordOf(r))?.policy, p);
    const res = await deploy(r, ROUTE, { as: "carol", query: "exec=public" });
    await assertProblem(res, 400, "invalid-input");
  });

  it("a verb removed and created again starts closed", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", query: "exec=public" });
    assert.equal((await r.call("DELETE", `${AT}/code`, { as: "alice" })).status, 204);
    await made(r, ROUTE, { as: "alice" });
    assert.deepEqual((await recordOf(r))?.policy, OWNER_ONLY);
  });
});

describe("an override through PUT of the code keeps the inherited rules", () => {
  const LOCAL = "/shelf/top:played";
  const local = (r: Rig) => recordOf(r, "shelf/top");

  it("read and execute carry over, and write is the new owner's", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    const p = { read: "public", execute: ["owner", "sub:carol"], write: ["owner", "sub:carol"] };
    assert.equal((await putPolicy(r, AT, p)).status, 200);
    assert.equal((await putCode(r, LOCAL, { as: "bob" })).status, 201);
    assert.deepEqual((await local(r))?.policy, { ...p, write: "owner" });
    assert.equal(await statusOf(r, LOCAL, "bob"), 200, "owner names the new owner");
    assert.equal(await statusOf(r, LOCAL, "carol"), 200);
    assert.equal(await statusOf(r, LOCAL, "alice"), 403);
  });

  it("a private verb is overridden by its owner alone, and the override is private too", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    await assertProblem(await putCode(r, LOCAL, { as: "bob" }), 403, "forbidden");
    assert.equal(await local(r), undefined);
    assert.equal((await putCode(r, LOCAL, { as: "alice" })).status, 201);
    assert.deepEqual((await local(r))?.policy, OWNER_ONLY);
  });

  it("a rule the inherited record lacks is written out, not left to a default", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    await storePolicy(r, { read: "public" });
    assert.equal((await putCode(r, LOCAL, { as: "bob" })).status, 201);
    assert.deepEqual((await local(r))?.policy, { ...OWNER_ONLY, read: "public" });
  });
});

describe("a stored record without a policy, or without one of its rules", () => {
  // A store may hand back null for a policy it holds none of.
  for (const none of [undefined, null, {}]) {
    it(`is its owner's alone, everywhere it is read (${JSON.stringify(none)})`, async () => {
      const r = open();
      await made(r, ROUTE, { as: "alice", kind: "function" });
      await storePolicy(r, none);
      assert.deepEqual((await recordOf(r))?.policy, none);
      for (const p of ["", "/code", "/meta", "/policy"]) {
        assert.equal(await statusOf(r, AT + p, "bob"), 403, p || "run");
        assert.equal(await statusOf(r, AT + p, "alice"), 200, p || "run");
      }
      assert.equal(await entryFor(r, ROUTE, "bob"), undefined);
      assert.deepEqual(await policyOf(r, AT), {
        status: 200,
        owner: "alice",
        read: ["owner"],
        execute: ["owner"],
        write: ["owner"],
      });
      assert.equal((await putCode(r, "/shelf/top:played", { as: "alice" })).status, 201);
      assert.deepEqual((await recordOf(r, "shelf/top"))?.policy, OWNER_ONLY);
    });
  }

  it("a rule that is present holds, and only the absent ones are the owner's", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    await storePolicy(r, { execute: "public" });
    assert.equal(await statusOf(r, AT, "bob"), 200);
    assert.equal(await statusOf(r, `${AT}/code`, "bob"), 403);
  });

  it("its owner opens it with a policy write", async () => {
    const r = open();
    await made(r, ROUTE, { as: "alice", kind: "function" });
    await storePolicy(r, undefined);
    assert.equal((await putPolicy(r, AT, { execute: "public" })).status, 200);
    assert.equal(await statusOf(r, AT, "bob"), 200);
    assert.equal(await statusOf(r, `${AT}/code`, "bob"), 403);
  });

  it("a native verb states its own rules, so none of them closes", async () => {
    const run = () => new TextEncoder().encode("ran");
    const r = open({ nativeVerbs: [fn("site:hello", run)] });
    assert.equal(await statusOf(r, "/site:hello", "bob"), 200);
    assert.ok(await entryFor(r, "site:hello", "bob"));
    assert.deepEqual((await policyOf(r, "/site:hello", "bob")).read, ["public"]);
  });
});

describe("with no authentication configured", () => {
  // Every caller is the one anonymous principal, which owns what it creates.
  it("a verb uploaded without exec stays usable by everyone", async () => {
    const r = open({ configured: false });
    await made(r, ROUTE, { kind: "function" });
    const rec = await recordOf(r);
    assert.equal(rec?.owner, null);
    assert.deepEqual(rec?.policy, OWNER_ONLY);
    for (const p of ["", "/code", "/meta", "/policy"]) {
      assert.equal(await statusOf(r, AT + p, null), 200, p || "run");
    }
    assert.ok(await entryFor(r, ROUTE));
    assert.equal((await putCode(r, AT, { src: SRC2 })).status, 200);
    await made(r, ROUTE, { kind: "function" }, 200);
    assert.equal(await statusOf(r, AT, null), 200);
  });
});

describe("the options that need an audience ask for it", () => {
  it("a webhook verb needs exec=public, since its sender calls anonymously", async () => {
    const r = whRig();
    await putRef(r);
    const res = await whDep(r, { over: { exec: undefined } });
    const b = await refused(r, res, 400, "invalid-input");
    assert.match(String(b.detail), /exec=public/);
    assert.equal((await whDep(r)).status, 201);
  });

  it("a verb that runs as its owner warns only when exec=public opens it", async () => {
    const r = raRig();
    const warned = async (query: string, route: string) =>
      ((await (await runsAsDep(r, "alice", query, route)).json()) as { warnings?: string[] })
        .warnings;
    assert.equal(await warned("runs_as=owner", "shelf:quiet"), undefined);
    assert.deepEqual(await warned("runs_as=owner&exec=public", "shelf:loud"), [WARN]);
  });
});

describe("the feature token", () => {
  const featuresOf = async (r: Rig) =>
    ((await (await discovery(r)).json()) as { service: { features: string[] } }).service.features;

  it("is advertised while verbs can be uploaded, and a verb may require it", async () => {
    const r = open();
    assert.ok((await featuresOf(r)).includes("verb-private-default"));
    await made(r, ROUTE, { as: "alice", query: "requires=verb-private-default" });
    const ro = open({
      verbs: (v) =>
        keepStrict(
          {
            atomicConditional: true,
            list: v.list.bind(v),
            candidates: (...a) => v.candidates(...a),
            get: v.get.bind(v),
          },
          v,
        ),
    });
    assert.ok(!(await featuresOf(ro)).includes("verb-private-default"));
  });
});
