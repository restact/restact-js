// #691: a script verb deployed without `produces` declares application/json (restactd#2201, restactd PR #2216).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeStub, prog } from "./compose.helpers.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import {
  deploy,
  entryFor,
  member,
  putCode,
  ROUTE,
  SRC,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { assertProblem, BASE, outOk } from "./helpers.ts";
import { hput, httpRig, send } from "./http.helpers.ts";
import { putRaw, text, who } from "./invoke.helpers.ts";
import { deployWasm, putWasm, wasmRig } from "./wasm.helpers.ts";

const JSON_TYPE = "application/json";
const OCTETS = "application/octet-stream";

const call = (r: Rig) => r.call("POST", VERB, { as: "alice", body: "x" });
const declarations = async (r: Rig) => (await stored(r))[0]?.declarations;

async function deployed(r: Rig, o: Parameters<typeof deploy>[2] = {}, status = 201) {
  const res = await deploy(r, ROUTE, { as: "alice", ...o });
  assert.equal(res.status, status, await res.clone().text());
  return (await res.json()) as Record<string, unknown>;
}

async function meta(r: Rig) {
  const res = await r.call("GET", `${VERB}/meta`, { as: "alice" });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as Record<string, unknown>;
}

async function mcpTool(r: Rig, name: string, args: Record<string, unknown>) {
  const path = `${BASE}/mcp`;
  const res = await r.core.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": JSON_TYPE, "x-as": "alice" },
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
  const out = (await res.json()) as {
    result?: {
      content: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
      _meta?: Record<string, Record<string, unknown> | undefined>;
    };
    error?: unknown;
  };
  assert.equal(out.error, undefined, JSON.stringify(out.error));
  assert.ok(out.result, "a result");
  return out.result;
}

describe("a script verb deployed without produces", () => {
  // Both source media types are stored as text/javascript.
  for (const ct of ["text/javascript", "application/javascript"]) {
    it(`stores produces application/json for ${ct} source`, async () => {
      const r = rig();
      await deployed(r, { ct });
      assert.equal((await declarations(r))?.produces, JSON_TYPE);
    });
  }

  it("names application/json in the deploy answer", async () => {
    assert.equal(member(await deployed(rig()), "produces"), JSON_TYPE);
  });

  it("names application/json in the discovery entry", async () => {
    const r = rig();
    await deployed(r);
    assert.equal(member(await entryFor(r, ROUTE, "alice"), "produces"), JSON_TYPE);
  });

  it("names application/json in :verb/meta", async () => {
    const r = rig();
    await deployed(r);
    assert.equal(member(await meta(r), "produces"), JSON_TYPE);
  });

  it("names application/json in the MCP list_verbs result", async () => {
    const r = rig({ mcp: true });
    await deployed(r);
    const out = await mcpTool(r, "list_verbs", {});
    const verbs = out.structuredContent?.verbs as Record<string, unknown>[] | undefined;
    assert.equal(verbs?.length, 1, "the deployed verb is listed");
    assert.equal(member(verbs?.[0], "produces"), JSON_TYPE);
  });

  it("answers its bytes unchanged under Content-Type application/json", async () => {
    const r = rig();
    await deployed(r);
    r.stub.handler = () => outOk("woof");
    const res = await call(r);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "woof");
    assert.equal(res.headers.get("content-type"), JSON_TYPE);
  });

  it("gives core.invoke contentType application/json", async () => {
    const r = rig();
    await deployed(r);
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(out.contentType, JSON_TYPE);
  });

  it("keeps the raw text in the MCP call_action text item", async () => {
    for (const raw of ["woof", '{ "a" : 1 }']) {
      const r = rig({ mcp: true });
      await deployed(r);
      r.stub.handler = () => outOk(raw);
      const out = await mcpTool(r, "call_action", { route: ROUTE });
      assert.equal(out.content[0]?.text, raw);
      if (raw === "woof") assert.equal("structuredContent" in out, false, "not JSON");
    }
  });

  it("parses JSON text into the MCP call_action structuredContent", async () => {
    const r = rig({ mcp: true });
    await deployed(r);
    r.stub.handler = () => outOk('{"a":1}');
    const out = await mcpTool(r, "call_action", { route: ROUTE });
    assert.deepEqual(out.structuredContent, { a: 1 });
  });
});

function mcpHttpRig() {
  const runner = Object.assign(composeStub(), { httpFrames: true });
  return Object.assign(rig({ runner, httpVerbs: {}, mcp: true }), { runner });
}

describe("an HTTP script verb deployed without produces", () => {
  const httpProduces = async (query: string) => {
    const r = httpRig();
    await hput(r, "a:v", [["out", "x"]], query);
    const verb = member(await entryFor(r, "a:v", "alice"), "httpVerb") as { produces: string[] };
    return verb.produces;
  };

  it("leads httpVerb.produces with application/json", async () => {
    assert.deepEqual(await httpProduces(""), [JSON_TYPE]);
  });

  it("follows the default with the http_produces types", async () => {
    assert.deepEqual(await httpProduces("http_produces=text/plain"), [JSON_TYPE, "text/plain"]);
  });

  it("lists application/json once when http_produces names it too", async () => {
    assert.deepEqual(await httpProduces("http_produces=text/plain,application/json"), [
      JSON_TYPE,
      "text/plain",
    ]);
  });

  async function setting(type: string, query = "") {
    const r = httpRig();
    await hput(
      r,
      "a:v",
      [
        ["res", "type", type],
        ["out", "{}"],
      ],
      query,
    );
    return send(r, "POST", "/a:v");
  }

  it("may set application/json", async () => {
    const res = await setting(JSON_TYPE);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), JSON_TYPE);
  });

  it("may not set application/octet-stream, which it did not declare", async () => {
    await assertProblem(await setting(OCTETS), 500, "invalid-verb-response");
  });

  it("may set application/octet-stream when http_produces lists it", async () => {
    const res = await setting(OCTETS, `http_produces=${OCTETS}`);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), OCTETS);
  });

  it("gives MCP call_action _meta contentType application/json", async () => {
    const r = mcpHttpRig();
    await hput(r, "a:v", [["out", "plain"]]);
    const out = await mcpTool(r, "call_action", { route: "a:v" });
    assert.equal(out._meta?.["restact/http-response"]?.contentType, JSON_TYPE);
    assert.equal(out.content[1]?.text, "plain");
  });

  it("parses JSON text into the MCP call_action structuredContent.body", async () => {
    const r = mcpHttpRig();
    await hput(r, "a:v", [["out", '{"a":1}']]);
    const out = await mcpTool(r, "call_action", { route: "a:v" });
    assert.deepEqual(out.structuredContent, { status: 200, body: { a: 1 } });
  });
});

describe("produces on redeploy and PUT :verb/code", () => {
  it("an explicit produces wins, application/octet-stream included", async () => {
    for (const type of ["text/plain", OCTETS]) {
      const r = rig();
      const body = await deployed(r, { query: `produces=${type}` });
      assert.equal(member(body, "produces"), type);
      assert.equal((await call(r)).headers.get("content-type"), type);
    }
  });

  it("a redeploy without produces declares application/json over an explicit type", async () => {
    const r = rig();
    await deployed(r, { query: "produces=text/plain" });
    await deployed(r, { src: SRC2 }, 200);
    assert.equal((await declarations(r))?.produces, JSON_TYPE);
    assert.equal((await call(r)).headers.get("content-type"), JSON_TYPE);
  });

  it("PUT code that overrides a verb keeps the inherited application/json", async () => {
    const r = rig();
    await putRaw(r, "animals:noise", { declarations: { kind: "action", produces: JSON_TYPE } });
    const res = await putCode(r, VERB, { as: "alice", src: SRC });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(member((await res.json()) as Record<string, unknown>, "produces"), JSON_TYPE);
    assert.equal((await declarations(r))?.produces, JSON_TYPE);
    assert.equal((await call(r)).headers.get("content-type"), JSON_TYPE);
  });

  it("PUT code over a record keeps its explicit produces", async () => {
    const r = rig();
    await deployed(r, { query: "produces=text/plain" });
    const res = await putCode(r, VERB, { as: "alice", src: SRC2 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await declarations(r))?.produces, "text/plain");
    assert.equal((await call(r)).headers.get("content-type"), "text/plain");
  });

  it("PUT code over a record without produces adds none", async () => {
    const r = rig();
    await putRaw(r, ROUTE, { declarations: { kind: "action" } });
    const res = await putCode(r, VERB, { as: "alice", src: SRC2 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await declarations(r))?.produces, undefined);
    assert.equal((await call(r)).headers.get("content-type"), OCTETS);
  });

  it("script source replacing a component gains no produces", async () => {
    const r = wasmRig();
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    const res = await putCode(r, VERB, { as: "alice", src: SRC });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await stored(r))[0]?.lang, "text/javascript");
    assert.equal((await declarations(r))?.produces, undefined);
  });

  it("PUT code with a component over a script verb keeps its application/json", async () => {
    const r = wasmRig();
    await deployed(r);
    const res = await putWasm(r, VERB);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await stored(r))[0]?.lang, "application/wasm");
    assert.equal((await declarations(r))?.produces, JSON_TYPE);
    assert.equal((await call(r)).headers.get("content-type"), JSON_TYPE);
  });
});

describe("what the script default does not reach", () => {
  // An HTTP script record without `produces`, as another writer may store it.
  async function bareHttpRecord() {
    const r = mcpHttpRig();
    await putRaw(r, "a:v", {
      declarations: {
        kind: "action",
        httpVerb: { requestHeaders: [], produces: [OCTETS], redirects: "none" },
      },
      src: prog(["out", "x"]),
    });
    return r;
  }

  it("a stored HTTP record without produces answers octet-stream over HTTP", async () => {
    const res = await send(await bareHttpRecord(), "POST", "/a:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), OCTETS);
  });

  it("a stored HTTP record without produces gives MCP _meta contentType octet-stream", async () => {
    const out = await mcpTool(await bareHttpRecord(), "call_action", { route: "a:v" });
    assert.equal(out._meta?.["restact/http-response"]?.contentType, OCTETS);
  });

  it("a component deployed or created without produces stores none and answers octet-stream", async () => {
    for (const create of [(r: Rig) => deployWasm(r, ROUTE), (r: Rig) => putWasm(r, VERB)]) {
      const r = wasmRig();
      await putRaw(r, "animals:noise");
      const res = await create(r);
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal((await declarations(r))?.produces, undefined);
      assert.equal((await call(r)).headers.get("content-type"), OCTETS);
    }
  });

  it("an HTTP component without produces leads httpVerb.produces with octet-stream", async () => {
    const r = wasmRig();
    const res = await deployWasm(r, ROUTE, { query: "http=true" });
    assert.equal(res.status, 201, await res.clone().text());
    const d = await declarations(r);
    assert.deepEqual((d?.httpVerb as { produces: string[] } | undefined)?.produces, [OCTETS]);
    assert.equal(d?.produces, undefined);
  });

  it("a stored record without produces still answers octet-stream", async () => {
    const r = rig();
    await putRaw(r, ROUTE, { declarations: { kind: "action" } });
    r.stub.handler = () => outOk("woof");
    const res = await call(r);
    assert.equal(res.headers.get("content-type"), OCTETS);
    assert.equal(text(new Uint8Array(await res.arrayBuffer())), "woof");
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(out.contentType, OCTETS);
    assert.equal(member(await meta(r), "produces"), undefined);
  });
});
