// ADR 0017 section 6 for HTTP verbs: call_function and call_action return the verb's own response in the server-written shape of
// H§http-entries "The Model Context Protocol facet" (draft-byrd-restact-http-verbs-00.md l.695-718, l.393-403).
// restactd's http_verb_result is the reference; where it differs the draft wins.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeStub, prog, type Step } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { BASE, outOk } from "./helpers.ts";
import { type HRig, hput, send } from "./http.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { mirrored, revisionMeta } from "./mcpHeaders.suite.ts";
import { callToolResult } from "./mcpSchema.helpers.ts";

const MCP = `${BASE}/mcp`;

type Item = {
  type: string;
  text?: string;
  resource?: { uri: string; mimeType?: string; blob?: string };
};
type ToolResult = {
  isError?: boolean;
  content: Item[];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

// The core with the HTTP frames and the facet on; r.runner is the stub the verbs run in.
function mk(): HRig {
  const runner = Object.assign(composeStub(), { httpFrames: true });
  return Object.assign(rig({ runner, httpVerbs: { requestHeaders: ["x-test"] }, mcp: true }), {
    runner,
  });
}

async function invoke(
  r: HRig,
  route: string,
  headers: Record<string, string> = {},
  name = "call_action",
  _meta?: Record<string, unknown>,
): Promise<ToolResult> {
  const res = await r.core.fetch(
    new Request(`http://localhost${MCP}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { route }, _meta },
      }),
    }),
    {},
    null,
  );
  const out = (await res.json()) as { result?: ToolResult; error?: unknown };
  assert.equal(out.error, undefined, `${name} answered ${JSON.stringify(out.error)}`);
  assert.ok(out.result, "a result");
  return out.result;
}

const first = (o: ToolResult) => o.content[0]?.text ?? "";
const metaOf = (o: ToolResult) =>
  o._meta?.["restact/http-response"] as Record<string, unknown> | undefined;

describe("mcp call_function and call_action of an HTTP verb: the synthetic request (H§http-request l.393-403)", () => {
  // Guard: must keep passing.
  it("sees no declared header, GET for a function and POST for an action", async () => {
    const r = mk();
    const steps: Step[] = [
      ["req", "header", "x-test"],
      ["req", "method"],
    ];
    await hput(r, "f:v", steps, "request_headers=x-test", "function");
    await hput(r, "a:v", steps, "request_headers=x-test");
    await invoke(r, "f:v", { "x-test": "1" }, "call_function");
    await invoke(r, "a:v", { "x-test": "1" });
    assert.deepEqual(
      r.runner.seen.map((s) => s.value),
      [undefined, "GET", undefined, "POST"],
    );
  });
});

describe("mcp call_action of an HTTP verb: the result (H§http-entries l.695-718)", () => {
  it("2xx: structuredContent is {status, body}, never the bare body; text and _meta follow l.711-718", async () => {
    const r = mk();
    const steps: Step[] = [
      ["res", "status", 201],
      ["res", "type", "application/json"],
      ["out", '{"made":true}'],
    ];
    await hput(r, "a:v", steps, "http_produces=application/json");
    const out = await invoke(r, "a:v");
    assert.deepEqual(out.structuredContent, { status: 201, body: { made: true } });
    assert.match(first(out), /^the verb answered 201/);
    assert.notEqual(out.isError, true);
    // l.717-718: status always, contentType when the response carries one.
    assert.equal(metaOf(out)?.status, 201);
    assert.match(String(metaOf(out)?.contentType), /^application\/json/);
  });

  it("under 2026-07-28 the result is that of the older revisions with resultType, in the schema's shape", async () => {
    const r = mk();
    const forms: Record<string, Step[]> = {
      "a:made": [
        ["res", "status", 201],
        ["res", "type", "application/json"],
        ["out", '{"made":true}'],
      ],
      "a:gone": [
        ["res", "status", 410],
        ["out", "gone"],
      ],
    };
    for (const [route, steps] of Object.entries(forms)) {
      await hput(r, route, steps, "http_produces=application/json,text/plain");
      const fields = mirrored("tools/call", "call_action");
      const now = await invoke(r, route, fields, "call_action", revisionMeta("2026-07-28"));
      callToolResult(now);
      assert.deepEqual(now, { resultType: "complete", ...(await invoke(r, route)) }, route);
    }
  });

  it("a text body is structuredContent.body as text, status 200 by default (l.703-705)", async () => {
    const r = mk();
    await hput(r, "a:v", [["out", "plain"]]);
    const out = await invoke(r, "a:v");
    assert.deepEqual(out.structuredContent, { status: 200, body: "plain" });
  });

  it("3xx: location in structuredContent, _meta and the first text (l.704, 712-713, 717; an action redirects with 303)", async () => {
    const r = mk();
    await hput(
      r,
      "a:v",
      [
        ["res", "status", 303],
        ["res", "field", "Location", "/x"],
      ],
      "redirects=same-origin",
    );
    const out = await invoke(r, "a:v");
    assert.equal(out.structuredContent?.status, 303);
    assert.equal(out.structuredContent?.location, "/x");
    assert.notEqual(out.isError, true, "a status below 400 is a successful result (l.710)");
    assert.match(first(out), /^the verb answered 303; Location: \/x/);
    assert.equal(metaOf(out)?.location, "/x");
    assert.equal("body" in (out.structuredContent ?? {}), false, "no body, none reported");
    assert.equal(out.content.length, 1);
  });

  it("4xx: a tool error saying the content is the verb's own, not a refusal (l.710-716)", async () => {
    const r = mk();
    await hput(r, "a:v", [
      ["res", "status", 404],
      ["out", "gone"],
    ]);
    const out = await invoke(r, "a:v");
    assert.equal(out.isError, true);
    assert.match(
      first(out),
      /^the verb answered 404; its content follows \(the verb's own, not a refusal of the server\)/,
    );
    assert.equal(out.structuredContent?.status, 404);
    assert.equal(out.structuredContent?.body, "gone");
    // l.715-716: a verb's error never takes the shape of a refusal.
    assert.equal(out.structuredContent?.restact_code, undefined);
    assert.equal(out.content[1]?.text, "gone", "a UTF-8 body follows as text");
  });

  it("non-UTF-8 body: base64 in a second content item, body absent from structuredContent (l.706-709)", async () => {
    const r = mk();
    await hput(r, "a:v", [["out", "x"]], "produces=application/octet-stream");
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    let reached = false;
    r.runner.handler = async (c) => {
      const res = (
        c.opts.imports as { response?: { setContentType?: (t: string) => void } } | undefined
      )?.response;
      res?.setContentType?.("application/octet-stream");
      reached = true;
      return outOk(bytes);
    };
    const out = await invoke(r, "a:v");
    assert.ok(reached, "the replaced handler ran");
    assert.equal(out.structuredContent?.status, 200);
    assert.equal("body" in (out.structuredContent ?? {}), false, "never turned into text");
    assert.match(first(out), /^the verb answered 200/);
    const item = out.content[1];
    assert.equal(item?.type, "resource");
    assert.equal(item?.resource?.uri, "http://localhost/restact/act/a:v");
    assert.equal(item?.resource?.mimeType, "application/octet-stream");
    assert.equal(item?.resource?.blob, btoa(String.fromCharCode(...bytes)));
  });
});

describe("mcp call_action of an HTTP verb: the produces type is the verb's type (H§http-content-type l.591)", () => {
  const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
  // A verb whose handler answers `bytes` and sets a type only when `set` is given.
  async function binary(decl: string, set?: string) {
    const r = mk();
    await hput(r, "a:v", [["out", "x"]], decl);
    r.runner.handler = async (c) => {
      const res = (
        c.opts.imports as { response?: { setContentType?: (t: string) => void } } | undefined
      )?.response;
      if (set) res?.setContentType?.(set);
      return outOk(bytes);
    };
    return invoke(r, "a:v");
  }

  it("produces=application/json without set-content-type: body parsed, _meta contentType", async () => {
    const r = mk();
    await hput(r, "a:v", [["out", '{"a":1}']], "produces=application/json");
    const out = await invoke(r, "a:v");
    assert.deepEqual(out.structuredContent, { status: 200, body: { a: 1 } });
    assert.equal(metaOf(out)?.contentType, "application/json");
  });

  it("produces=image/png, non-UTF-8 body, no set-content-type: an image item", async () => {
    const out = await binary("produces=image/png");
    assert.equal(out.content[1]?.type, "image");
    assert.equal((out.content[1] as { mimeType?: string }).mimeType, "image/png");
  });

  it("no produces: _meta contentType is application/json", async () => {
    const r = mk();
    await hput(r, "a:v", [["out", "plain"]]);
    const out = await invoke(r, "a:v");
    assert.equal(metaOf(out)?.contentType, "application/json");
  });

  it("a resource mimeType keeps the media type's parameters (l.708)", async () => {
    const out = await binary(
      "produces=text/x-thing&http_produces=text/x-thing",
      "text/x-thing; charset=latin1",
    );
    assert.equal(out.content[1]?.resource?.mimeType, "text/x-thing; charset=latin1");
  });
});

describe("mcp call_action of an HTTP verb: a stored produces that outputHeaders would replace", () => {
  it("_meta contentType is the content-type the HTTP call answers, not the raw stored value", async () => {
    const r = mk();
    // A control character is illegal in a field value, so the HTTP path sends application/octet-stream instead.
    const bad = "text/plain\u0001x";
    await putRaw(r, "a:v", {
      declarations: {
        kind: "action",
        produces: bad,
        httpVerb: { requestHeaders: [], produces: [bad], redirects: "none" },
      },
      src: prog(["out", "x"]),
    });
    const http = await send(r, "POST", "/a:v");
    assert.equal(http.status, 200);
    const actual = http.headers.get("content-type");
    assert.notEqual(actual, bad, "the HTTP path replaced the stored value");
    const out = await invoke(r, "a:v");
    assert.equal(metaOf(out)?.contentType, actual);
  });
});

describe("mcp call tools and an HTTP verb of the other kind", () => {
  for (const [kind, call, other, method] of [
    ["action", "call_function", "call_action", "GET"],
    ["function", "call_action", "call_function", "POST"],
  ] as const) {
    it(`${call} of an HTTP ${kind} is HTTP's 405, names ${other}, and runs nothing`, async () => {
      const r = mk();
      await hput(r, "a:v", [["out", "x"]], "", kind);
      const http = await send(r, method, "/a:v");
      assert.equal(http.status, 405);
      const want = (await http.json()) as Record<string, unknown>;
      const out = await invoke(r, "a:v", {}, call);
      assert.equal(out.isError, true, JSON.stringify(out));
      assert.equal(out.structuredContent?.status, 405);
      assert.equal(out.structuredContent?.restact_code, want.restact_code);
      assert.equal(out.structuredContent?.restact_verb, want.restact_verb);
      assert.match(String(out.structuredContent?.detail), new RegExp(other));
      assert.equal(r.runner.seen.length, 0, "the verb did not run");
    });
  }
});

describe("mcp call_action of an HTTP verb: the base of a relative Location (H§http-location)", () => {
  it("is the URL a request to the route would have, percent-encoded, with no query", async () => {
    const r = mk();
    await hput(r, "café/50%:v", [
      ["res", "status", 201],
      ["res", "field", "Location", "#y"],
      ["out", "x"],
    ]);
    const out = await invoke(r, "café/50%:v");
    assert.equal(r.runner.seen.length, 2, "the verb ran");
    assert.equal(
      out.structuredContent?.location,
      `${BASE}/act/caf%C3%A9/50%25:v#y`,
      JSON.stringify(out),
    );
  });
});
