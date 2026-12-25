// The published JSON schema of MCP revision 2026-07-28 (schema/2026-07-28/schema.json in modelcontextprotocol), written
// out by hand for the messages this facet sends: each function checks the definition it is named after.
import assert from "node:assert/strict";

type Obj = Record<string, unknown>;
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
function object(v: unknown, what: string): asserts v is Obj {
  assert.ok(isObject(v), `${what} is an object: ${JSON.stringify(v)}`);
}
function string(v: unknown, what: string): asserts v is string {
  assert.equal(typeof v, "string", `${what} is a string: ${JSON.stringify(v)}`);
}
const optional = (o: Obj, name: string, check: (v: unknown, what: string) => void) => {
  if (Object.hasOwn(o, name)) check(o[name], name);
};
const boolean = (v: unknown, what: string) => assert.equal(typeof v, "boolean", what);
const uri = (v: unknown, what: string) => {
  string(v, what);
  assert.ok(URL.canParse(v), `${what} is a URI: ${v}`);
};
const bytes = (v: unknown, what: string) => {
  string(v, what);
  assert.equal(Buffer.from(v, "base64").toString("base64"), v, `${what} is Base64`);
};

function requestId(v: unknown) {
  assert.ok(typeof v === "string" || Number.isInteger(v), `RequestId: ${JSON.stringify(v)}`);
}

function implementation(v: unknown) {
  object(v, "Implementation");
  string(v.name, "Implementation.name");
  string(v.version, "Implementation.version");
}

function result(v: unknown): asserts v is Obj {
  object(v, "Result");
  string(v.resultType, "Result.resultType");
  optional(v, "_meta", (m) => {
    object(m, "ResultMetaObject");
    optional(m, SERVER_INFO, implementation);
  });
}

function cacheableResult(v: unknown): asserts v is Obj {
  result(v);
  assert.ok(Number.isInteger(v.ttlMs) && (v.ttlMs as number) >= 0, `ttlMs: ${v.ttlMs}`);
  assert.ok(v.cacheScope === "public" || v.cacheScope === "private", `cacheScope: ${v.cacheScope}`);
}

function tool(v: unknown) {
  object(v, "Tool");
  string(v.name, "Tool.name");
  optional(v, "title", string);
  optional(v, "description", string);
  object(v.inputSchema, "Tool.inputSchema");
  assert.equal(v.inputSchema.type, "object");
  optional(v, "outputSchema", object);
  optional(v, "annotations", (a, what) => {
    object(a, what);
    optional(a, "title", string);
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      optional(a, k, boolean);
    }
  });
}

function contentBlock(v: unknown) {
  object(v, "ContentBlock");
  switch (v.type) {
    case "text":
      return string(v.text, "TextContent.text");
    case "image":
    case "audio":
      bytes(v.data, "data");
      return string(v.mimeType, "mimeType");
    case "resource": {
      const r = v.resource;
      object(r, "EmbeddedResource.resource");
      uri(r.uri, "resource.uri");
      optional(r, "mimeType", string);
      return Object.hasOwn(r, "blob") ? bytes(r.blob, "blob") : string(r.text, "text");
    }
    default:
      assert.fail(`no ContentBlock has the type ${JSON.stringify(v.type)}`);
  }
}

export function discoverResult(v: unknown): asserts v is Obj {
  cacheableResult(v);
  assert.ok(Array.isArray(v.supportedVersions), "supportedVersions is an array");
  for (const s of v.supportedVersions) string(s, "supportedVersions[]");
  object(v.capabilities, "ServerCapabilities");
  for (const c of Object.values(v.capabilities)) object(c, "a capability");
  optional(v, "instructions", string);
}

export function listToolsResult(v: unknown): asserts v is Obj {
  cacheableResult(v);
  assert.ok(Array.isArray(v.tools), "tools is an array");
  v.tools.forEach(tool);
  optional(v, "nextCursor", string);
}

export function callToolResult(v: unknown): asserts v is Obj {
  result(v);
  assert.ok(Array.isArray(v.content), "content is an array");
  v.content.forEach(contentBlock);
  optional(v, "isError", boolean);
}

export function jsonRpcResultResponse(v: unknown): asserts v is Obj {
  object(v, "JSONRPCResultResponse");
  assert.equal(v.jsonrpc, "2.0");
  requestId(v.id);
  result(v.result);
}

export function jsonRpcErrorResponse(v: unknown): asserts v is Obj {
  object(v, "JSONRPCErrorResponse");
  assert.equal(v.jsonrpc, "2.0");
  // Optional, and never null.
  if (Object.hasOwn(v, "id")) requestId(v.id);
  object(v.error, "Error");
  assert.ok(Number.isInteger(v.error.code), "Error.code is an integer");
  string(v.error.message, "Error.message");
  if (v.error.code === -32022) {
    const { data } = v.error;
    object(data, "UnsupportedProtocolVersionError.data");
    string(data.requested, "requested");
    assert.ok(Array.isArray(data.supported));
    for (const s of data.supported) string(s, "supported[]");
  }
}
