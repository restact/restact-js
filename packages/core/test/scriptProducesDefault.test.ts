// ADR 0046: a verb without a declared `produces` answers the default of its current code, application/json for a script
// and application/octet-stream for a component, and every reader of the type works it out the same way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { producesOf, servedType } from "../src/verbRecord.ts";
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
import { act, enc } from "./native.helpers.ts";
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
    it(`stores no produces for ${ct} source and shows application/json`, async () => {
      const r = rig();
      await deployed(r, { ct });
      assert.equal((await declarations(r))?.produces, undefined);
      assert.equal(member(await meta(r), "produces"), JSON_TYPE);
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

  it("a redeploy without produces answers application/json over an explicit type", async () => {
    const r = rig();
    await deployed(r, { query: "produces=text/plain" });
    await deployed(r, { src: SRC2 }, 200);
    assert.equal((await declarations(r))?.produces, undefined);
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
    assert.equal((await call(r)).headers.get("content-type"), JSON_TYPE);
  });
});

describe("a code replacement in the other language", () => {
  // Every place that names the type, as one list, so none can work it out differently.
  async function shown(r: Rig) {
    const list = await mcpTool(r, "list_verbs", {});
    const verbs = list.structuredContent?.verbs as Record<string, unknown>[] | undefined;
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok, JSON.stringify(out));
    return {
      declared: [
        member(await entryFor(r, ROUTE, "alice"), "produces"),
        member(await meta(r), "produces"),
        member(verbs?.[0], "produces"),
      ],
      sent: [(await call(r)).headers.get("content-type"), out.contentType],
    };
  }
  const none = { declared: [undefined, undefined, undefined], sent: [OCTETS, OCTETS] };
  const all = (t: string) => ({ declared: [t, t, t], sent: [t, t] });

  it("a component over a script answers octet-stream everywhere", async () => {
    const r = wasmRig({ mcp: true });
    await deployed(r);
    assert.deepEqual(await shown(r), all(JSON_TYPE));
    const res = await putWasm(r, VERB);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(member((await res.json()) as Record<string, unknown>, "produces"), undefined);
    assert.equal((await declarations(r))?.produces, undefined);
    assert.deepEqual(await shown(r), none);
  });

  it("a script over a component answers application/json everywhere", async () => {
    const r = wasmRig({ mcp: true });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.deepEqual(await shown(r), none);
    const res = await putCode(r, VERB, { as: "alice", src: SRC });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(member((await res.json()) as Record<string, unknown>, "produces"), JSON_TYPE);
    assert.equal((await declarations(r))?.produces, undefined);
    assert.deepEqual(await shown(r), all(JSON_TYPE));
  });

  it("an override in the other language answers its own default, and stores none", async () => {
    for (const q of ["", "http=true"]) {
      const over = wasmRig({ mcp: true });
      const parent = await deploy(over, "animals:noise", { as: "alice", query: q });
      assert.equal(parent.status, 201, await parent.clone().text());
      assert.equal((await putWasm(over, VERB)).status, 201);
      const back = wasmRig({ mcp: true });
      assert.equal((await deployWasm(back, "animals:noise", { query: q })).status, 201);
      const res = await putCode(back, VERB, { as: "alice", src: SRC });
      assert.equal(res.status, 201, await res.clone().text());
      for (const [r, type] of [
        [over, undefined],
        [back, JSON_TYPE],
      ] as const) {
        const own = await r.innerVerbs.get("animals/dogs/fido", "noise");
        assert.ok(own, "the override is stored");
        assert.equal((own.declarations as Record<string, unknown>).produces, undefined);
        assert.equal(member(await meta(r), "produces"), type);
        assert.equal((await call(r)).headers.get("content-type"), type ?? OCTETS);
        if (q === "") continue;
        const http = member(await meta(r), "httpVerb") as { produces: string[] };
        assert.deepEqual(http.produces, [type ?? OCTETS]);
      }
    }
  });

  it("a type is named right after the kind, declared or not", async () => {
    for (const query of ["", "produces=text/plain"]) {
      const r = rig();
      await deployed(r, { query });
      const entry = (await entryFor(r, ROUTE, "alice")) as { verb: object };
      const keys = Object.keys(entry.verb);
      assert.equal(keys[keys.indexOf("kind") + 1], "produces", query);
    }
  });

  it("a declared produces stays, application/json included", async () => {
    for (const type of ["text/plain", JSON_TYPE]) {
      const r = wasmRig({ mcp: true });
      await deployed(r, { query: `produces=${type}` });
      assert.equal((await putWasm(r, VERB)).status, 200);
      assert.deepEqual(await shown(r), all(type));
    }
  });

  it("the first type of httpVerb.produces follows the code, and the http_produces types stay", async () => {
    const r = wasmRig();
    const q = "http=true&http_produces=text/plain";
    assert.equal((await deployWasm(r, ROUTE, { query: q })).status, 201);
    const listed = async () =>
      (member(await meta(r), "httpVerb") as { produces: string[] }).produces;
    assert.deepEqual(await listed(), [OCTETS, "text/plain"]);
    const res = await putCode(r, VERB, { as: "alice", src: SRC });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await listed(), [JSON_TYPE, "text/plain"]);
    assert.equal((await putWasm(r, VERB)).status, 200);
    assert.deepEqual(await listed(), [OCTETS, "text/plain"]);
  });
});

describe("a native verb without produces", () => {
  it("shows no type and answers octet-stream everywhere", async () => {
    const r = rig({
      mcp: true,
      nativeVerbs: [
        act(ROUTE, () => enc("woof"), { owner: "alice", policy: { execute: "public" } }),
      ],
    });
    const entry = await entryFor(r, ROUTE, "alice");
    assert.ok(entry, "discovery lists the native verb");
    assert.equal(member(entry, "produces"), undefined);
    assert.equal(member(await meta(r), "produces"), undefined);
    const list = await mcpTool(r, "list_verbs", {});
    const verbs = list.structuredContent?.verbs as Record<string, unknown>[] | undefined;
    assert.equal(verbs?.length, 1, "the native verb is listed");
    assert.equal(member(verbs?.[0], "produces"), undefined);
    assert.equal((await call(r)).headers.get("content-type"), OCTETS);
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(out.contentType, OCTETS);
  });
});

describe("a stored record without produces", () => {
  it("one whose imports cannot be read is judged a component", () => {
    const d = {
      kind: "action",
      get imports(): unknown {
        throw new Error("unreadable");
      },
    };
    assert.equal(producesOf(d), undefined);
    assert.equal(servedType(d), OCTETS);
  });

  // An HTTP script record without `produces`, as another writer may store it.
  async function bareHttpRecord() {
    const r = mcpHttpRig();
    await putRaw(r, "a:v", {
      declarations: {
        kind: "action",
        httpVerb: { requestHeaders: [], produces: [], redirects: "none" },
      },
      src: prog(["out", "x"]),
    });
    return r;
  }

  it("an HTTP script record answers application/json over HTTP", async () => {
    const res = await send(await bareHttpRecord(), "POST", "/a:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), JSON_TYPE);
  });

  it("an HTTP script record gives MCP _meta contentType application/json", async () => {
    const out = await mcpTool(await bareHttpRecord(), "call_action", { route: "a:v" });
    assert.equal(out._meta?.["restact/http-response"]?.contentType, JSON_TYPE);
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
    const shown = await meta(r);
    assert.deepEqual((member(shown, "httpVerb") as { produces: string[] }).produces, [OCTETS]);
    assert.equal(member(shown, "produces"), undefined);
  });

  it("a script record answers application/json", async () => {
    const r = rig();
    await putRaw(r, ROUTE, { declarations: { kind: "action" } });
    r.stub.handler = () => outOk("woof");
    const res = await call(r);
    assert.equal(res.headers.get("content-type"), JSON_TYPE);
    assert.equal(text(new Uint8Array(await res.arrayBuffer())), "woof");
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(out.contentType, JSON_TYPE);
    assert.equal(member(await meta(r), "produces"), JSON_TYPE);
  });
});
