// restact#326 (#699): meta's shape, one body for every reader, and HEAD on the verb properties.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CRig, composeRig, IN_PROCESS, prog } from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import {
  allowOf,
  deploy,
  discovery,
  entryFor,
  listing,
  member,
  putPolicy,
  rig,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { BASE, keepStrict } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { fn } from "./native.helpers.ts";
import { crig } from "./nativeCompose.helpers.ts";
import { objectRig, readOnly } from "./object.helpers.ts";
import { deployWasm, envelope, fakeWasm, putWasm, wasmRig } from "./wasm.helpers.ts";

const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const SRC = prog(["out", "x"]);
const ROUTE = "r:v";

type Body = Record<string, unknown> & { route?: unknown; verb?: Record<string, unknown> };
const json = async (res: Response) => (await res.json()) as Body;
const metaOf = async (r: Rig, path = "/r:v") => {
  const res = await r.call("GET", `${path}/meta`, { as: "alice" });
  assert.equal(res.status, 200, await res.clone().text());
  return json(res);
};
const dep = (r: Rig, query = "", src = SRC) => deploy(r, ROUTE, { as: "alice", query, src });
const deployed = async (res: Response, status = 201) => {
  assert.equal(res.status, status, await res.clone().text());
  return json(res);
};

// Expected members, and that grants says the same as the interfaces and, where the verb was deployed, its answer.
async function assertGrants(r: Rig, answer: Body | undefined, want: string[], path = "/r:v") {
  const meta = await metaOf(r, path);
  assert.deepEqual(meta.grants, want, "meta.grants");
  const ifaces = (meta.verb as { capabilities: { interfaces: string[] } }).capabilities.interfaces;
  assert.deepEqual(
    [
      ["compose", COMPOSE],
      ["object", OBJECT],
    ].flatMap(([flag, iface]) => (ifaces.includes(iface as string) ? [flag] : [])),
    want,
    "grants agrees with verb.capabilities.interfaces",
  );
  if (!answer) return;
  assert.deepEqual(answer.grants, want, "the deploy answer's grants");
  assert.deepEqual(
    (answer.imports as string[]).map((i) => (i === COMPOSE ? "compose" : "object")),
    want,
    "grants agrees with the deploy answer's imports",
  );
}

describe("meta lists the verb's grants", () => {
  const cases: [string, Parameters<typeof composeRig>[0], string, string[]][] = [
    ["a default deploy on a host that grants both", {}, "", ["compose", "object"]],
    ["object=deny", {}, "object=deny", ["compose"]],
    ["compose=deny", {}, "compose=deny", ["object"]],
    ["both denied", {}, "compose=deny&object=deny", []],
    ["a host that denies object", { grants: { object: "deny" } }, "", ["compose"]],
    ["a host that denies compose", { grants: { compose: "deny" } }, "", ["object"]],
    ["a host that denies both", { grants: { compose: "deny", object: "deny" } }, "", []],
    ["an in-process host, which grants no compose", { flags: IN_PROCESS }, "", ["object"]],
  ];
  for (const [name, opts, query, want] of cases) {
    it(`${name}: ${JSON.stringify(want)}`, async () => {
      const r: CRig = composeRig(opts);
      await assertGrants(r, await deployed(await dep(r, query)), want);
    });
  }

  const HOSTONLY = ["rest-act:plugin/types@0.1.0", "rest-act:plugin/host@0.1.0"];
  const neither = () => envelope({ imports: HOSTONLY, functions: [`${HOSTONLY[1]}#log`] });

  it('a component that imports object: ["object"]', async () => {
    const r = wasmRig();
    await assertGrants(r, await deployed(await deployWasm(r, ROUTE)), ["object"]);
  });

  it("a component that imports neither: []", async () => {
    const r = wasmRig({ wasm: fakeWasm(neither) });
    await assertGrants(r, await deployed(await deployWasm(r, ROUTE)), []);
  });

  it("follows a redeploy that changes a flag", async () => {
    const r = composeRig();
    await assertGrants(r, await deployed(await dep(r)), ["compose", "object"]);
    await assertGrants(r, await deployed(await dep(r, "object=deny"), 200), ["compose"]);
    await assertGrants(r, await deployed(await dep(r, "object=allow"), 200), ["compose", "object"]);
  });

  it("follows a code replacement whose component imports less", async () => {
    let next = envelope();
    const r = wasmRig({ wasm: fakeWasm(() => next) });
    await assertGrants(r, await deployed(await deployWasm(r, ROUTE)), ["object"]);
    next = neither();
    await assertGrants(r, await deployed(await putWasm(r, "/r:v"), 200), []);
  });

  it('a native verb, which no deploy wrote: ["compose", "object"]', async () => {
    const r = crig([fn("r:v", () => new Uint8Array(), { owner: "alice" })]);
    await assertGrants(r, undefined, ["compose", "object"]);
  });

  const readTier: [string, string, string[]][] = [
    ["a default deploy", "", ["compose", "object"]],
    ["object=deny", "object=deny", ["compose"]],
  ];
  for (const [name, query, want] of readTier) {
    it(`a read-only object store, ${name}: ${JSON.stringify(want)}`, async () => {
      const r = objectRig({ objects: readOnly });
      await assertGrants(r, await deployed(await dep(r, query)), want);
    });
  }

  // A record written around the deploy: grants follows the interfaces, however the stored deny record reads.
  const malformed: [string, unknown, string[]][] = [
    ["a string", "x", []],
    ["an array", [], []],
    ['{ object: "allow" }', { object: "allow" }, ["compose"]],
    ['{ object: "deny" }', { object: "deny" }, ["compose"]],
  ];
  for (const [name, grants, want] of malformed) {
    it(`a stored grants that is ${name}: ${JSON.stringify(want)}`, async () => {
      const r = composeRig();
      await putRaw(r, ROUTE, { declarations: { kind: "action", grants } });
      await assertGrants(r, undefined, want);
    });
  }
});

describe("grants is a member of meta alone", () => {
  it("is in no discovery entry or list_verbs entry, and the stored deny record shows nowhere in verb", async () => {
    const r = composeRig({ mcp: true });
    await deployed(await dep(r, "object=deny"));
    assert.deepEqual((await stored(r))[0]?.declarations.grants, { object: "deny" });
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_verbs", arguments: {} },
        }),
      }),
      {},
      null,
    );
    const tool = (await res.json()) as { result: { structuredContent: { verbs: Body[] } } };
    const entries = [...(await listing(r, "alice")), ...tool.result.structuredContent.verbs];
    assert.equal(entries.length, 2, "one entry from each listing");
    for (const e of entries) {
      assert.ok(!("grants" in e), JSON.stringify(e));
      assert.ok(!("grants" in (e.verb as object)), JSON.stringify(e));
    }
    assert.ok(!("grants" in ((await metaOf(r)).verb as object)));
  });
});

describe("meta is one body for every reader", () => {
  it("is byte for byte the same to the owner, another subject and the anonymous, with discovery's route and verb", async () => {
    const r = composeRig();
    await deployed(await dep(r));
    assert.equal((await putPolicy(r, "/r:v", { read: ["public"] })).status, 200);
    const doc = (await (await discovery(r, "alice")).json()) as {
      service: { features: string[] };
    };
    assert.ok(doc.service.features.includes("verb-owned-by-caller"));
    const texts: string[] = [];
    for (const as of ["alice", "bob", null]) {
      const res = await r.call("GET", "/r:v/meta", { as });
      assert.equal(res.status, 200, String(as));
      texts.push(await res.text());
    }
    assert.equal(texts[1], texts[0], "another subject");
    assert.equal(texts[2], texts[0], "anonymous");
    assert.doesNotMatch(texts[0] as string, /ownedByCaller/);
    const body = JSON.parse(texts[0] as string) as Body;
    const entry = await entryFor(r, ROUTE, "alice");
    assert.equal(entry?.ownedByCaller, true, "discovery does mark this caller's verb");
    assert.equal(body.route, entry?.route);
    assert.deepEqual(body.verb, entry?.verb);
    assert.equal(member(body, "owner"), "alice");
  });
});

describe("HEAD on every verb property that serves GET", () => {
  const PROPS = ["code", "policy", "meta"] as const;
  const NOISE = "animals/dogs/fido:noise";
  const withVerb = async (r = rig()) => {
    assert.equal((await deploy(r, NOISE, { as: "alice" })).status, 201);
    return r;
  };
  const assertNamesHead = (res: Response, what: string) => {
    const allow = allowOf(res);
    assert.ok(allow.has("GET") && allow.has("HEAD"), `${what}: ${res.headers.get("allow")}`);
  };

  for (const [prop, refused] of [
    ["code", "POST"],
    ["policy", "DELETE"],
    ["meta", "PUT"],
  ] as const) {
    it(`${prop}: Allow on OPTIONS and on a 405 names HEAD beside GET`, async () => {
      const r = await withVerb();
      assertNamesHead(await r.call("OPTIONS", `${VERB}/${prop}`), "OPTIONS");
      const res = await r.call(refused, `${VERB}/${prop}`, { as: "alice", body: "{}" });
      assert.equal(res.status, 405);
      assertNamesHead(res, "405");
    });
  }

  it("Allow names HEAD on a read-only registry too", async () => {
    const ro = rig({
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
    for (const prop of PROPS) {
      assertNamesHead(await ro.call("OPTIONS", `${VERB}/${prop}`), prop);
    }
  });

  // HEAD must be GET's answer less the body, so a HEAD never tells a caller more or other than GET.
  async function assertHead(r: Rig, path: string, as: string | null, status: number) {
    const get = await r.call("GET", path, { as });
    const head = await r.call("HEAD", path, { as });
    assert.equal(get.status, status, `GET ${path}`);
    assert.equal(head.status, status, `HEAD ${path}`);
    assert.equal(await head.text(), "", `HEAD ${path} has no body`);
    for (const h of ["content-type", "etag", "www-authenticate"]) {
      assert.equal(head.headers.get(h), get.headers.get(h), `${path}: ${h}`);
    }
    if (status === 401) assert.ok(head.headers.get("www-authenticate"));
  }

  for (const prop of PROPS) {
    it(`${prop}: HEAD answers as GET does, with no body, for 200, 403, 401 and 404`, async () => {
      const r = await withVerb();
      const path = `${VERB}/${prop}`;
      await assertHead(r, path, "alice", 200);
      assert.equal((await putPolicy(r, VERB, { read: ["owner"] })).status, 200);
      await assertHead(r, path, "bob", 403);
      await assertHead(r, path, null, 401);
      await assertHead(r, `/nothing:here/${prop}`, "alice", 404);
    });
  }
});
