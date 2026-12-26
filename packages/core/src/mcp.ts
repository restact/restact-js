import { chargedRead, enter, openCell, refusalResponse, type Slot } from "./admit.ts";
import { encodePath } from "./http.ts";
import {
  contentTypeOf,
  facetInvoke,
  handOver,
  type Input,
  outputHeaders,
  tagged,
  verbTag,
} from "./invoke.ts";
import { parseJson } from "./json.ts";
import { type CallToolResult, httpVerbResult, toToolResult } from "./mcpResult.ts";
import { notFound, readBytes, serveObject } from "./objects.ts";
import { grammarRefusal, splitObjectPath } from "./path.ts";
import { problem } from "./problem.ts";
import type { Json, Principal } from "./types.ts";
import { serveModules, type VerbsCtx, verbEntries } from "./verbs.ts";
import { fromBase64 } from "./webhook.ts";
import { type ParsedScope, readWriteScope, SCOPE_DETAIL } from "./writeScope.ts";

export type McpCtx = {
  verbs: VerbsCtx;
  maxRequestBytes: number;
  // The request URL's origin, for the facet's own internal Request.
  origin: string;
  // The origin written into emitted URIs: the configured publicOrigin, else `origin`.
  publicOrigin: string;
  // The Restact-Write-Scope field as received, or null. Only a tools/call of a tool in CALL_KIND reads it.
  scopeField: string | null;
  // Set to the echo once a valid scope is applied, so every later answer carries the field.
  applied: { text: string | null };
};

const VERSIONS = ["2025-06-18", "2025-11-25", "2026-07-28"] as const;
// The @restact/core package version, reported as serverInfo.version.
const CORE_VERSION = "0.0.0";
// The newest revision with an `initialize` handshake.
const NEWEST_HANDSHAKE = "2025-11-25";
// The revision with no handshake: each request names its revision and capabilities in `_meta`, and repeats its revision,
// method and target in header fields.
const MODERN = "2026-07-28";
const REVISION_FIELD = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_FIELD = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = { name: "restact-js", version: CORE_VERSION };
const CAPABILITIES = { tools: {} };
// The cache hints of `server/discover` and `tools/list` (ADR 0017 section 3). "public" lets a shared cache serve the
// answer to another caller, so it belongs only on an answer built from constants, never on one that read the principal.
const FIXED_ANSWER = { ttlMs: 300_000, cacheScope: "public" };
// The params member that Mcp-Name repeats, for the methods that require the field.
const NAMED_BY = new Map([
  ["tools/call", "name"],
  ["prompts/get", "name"],
  ["resources/read", "uri"],
]);
const supported = (v: unknown) => VERSIONS.some((s) => s === v);

// The revision `initialize` settles on (ADR 0017 section 3): a client that settled on MODERN would go on without the
// `_meta` members and header fields that MODERN requires.
export function negotiate(requested: unknown): string {
  return VERSIONS.find((v) => v === requested && v !== MODERN) ?? NEWEST_HANDSHAKE;
}

const obj = (properties: Record<string, unknown>, required?: string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

// The tools that run a verb, and the kind each one runs. These alone take the write scope.
const CALL_KIND = { call_function: "function", call_action: "action" } as const;
const isCall = (name: string): name is keyof typeof CALL_KIND => Object.hasOwn(CALL_KIND, name);

const CALL_INPUT = obj({ route: { type: "string" }, input: { type: "object" } }, ["route"]);
const READ_ONLY = { readOnlyHint: true };

export const TOOLS = [
  {
    name: "call_function",
    description:
      'Call a function, a verb that only reads: one whose list_verbs entry has kind "function". Takes its concrete route and an optional JSON object as input.',
    inputSchema: CALL_INPUT,
    annotations: READ_ONLY,
  },
  {
    name: "call_action",
    description:
      'Call an action, a verb that may write: one whose list_verbs entry has kind "action". Takes its concrete route and an optional JSON object as input.',
    inputSchema: CALL_INPUT,
  },
  {
    name: "get_operation",
    description: "Read an asynchronous operation by its name, operations/<id>.",
    inputSchema: obj({ name: { type: "string" } }, ["name"]),
    annotations: READ_ONLY,
  },
  {
    name: "list_verbs",
    description: "List the verbs the caller may invoke.",
    inputSchema: obj({}),
    annotations: READ_ONLY,
  },
  {
    name: "list_objects",
    description: "List the objects the caller may read, optionally under a path prefix.",
    inputSchema: obj({
      prefix: { type: "string" },
      pageSize: { type: "integer", minimum: 1 },
      pageToken: { type: "string" },
    }),
    annotations: READ_ONLY,
  },
  {
    name: "get_object",
    description: "Read one object by its path.",
    inputSchema: obj({ path: { type: "string" } }, ["path"]),
    annotations: READ_ONLY,
  },
];

// The arguments against the tool's inputSchema (ADR 0017 section 4): only its members, the required ones, their types.
function schemaOk(schema: ReturnType<typeof obj>, args: Record<string, Json>): boolean {
  const props = schema.properties as Record<string, { type: string; minimum?: number }>;
  if (schema.required?.some((k) => !(k in args))) return false;
  return Object.entries(args).every(([k, v]) => {
    const t = Object.hasOwn(props, k) ? props[k] : undefined;
    if (!t) return false;
    if (t.type === "string") return typeof v === "string";
    if (t.type === "object") return v !== null && typeof v === "object" && !Array.isArray(v);
    return Number.isInteger(v) && (v as number) >= (t.minimum ?? 0);
  });
}

// An emitted reference, so it carries the public base a client uses, not the routing base.
const pathUri = (ctx: McpCtx, path: string) =>
  `${ctx.publicOrigin}${ctx.verbs.publicBase}/act/${encodePath(path.replace(/^\//, ""))}`;

const refused = (res: Response, version: string) => toToolResult(res, version, "");
const JSON_TYPE = { headers: { "content-type": "application/json" } };

// What a tool call keeps of its message. Its strings are copies, not views of the body's text.
type ToolCall = {
  name: string;
  // The route, path or operation name the tool was given.
  target: string | undefined;
  // Set for the tools that run a verb.
  input: Input | undefined;
};

// Neither `route` nor `path` is decoded; the HTTP grammar's refusals apply in HTTP's order, before authentication.
async function callTool(
  ctx: McpCtx,
  { name, target, input }: ToolCall,
  version: string,
  p: Principal,
  scope: ParsedScope | undefined,
  slot: Slot | undefined,
): Promise<CallToolResult> {
  if (name === "get_operation") {
    const op = target as string;
    // One segment of any characters: the name is raw, never percent-decoded or read as a URL (ADR 0017 M6).
    if (!/^operations\/[^/]+$/.test(op)) {
      return refused(problem(400, "invalid-input"), version);
    }
    // As `GET <base>/operations/<id>` answers: no operation is ever started here, so no caller owns one (ADR 0047).
    return refused(problem(404, "not-found"), version);
  }
  // One scope for this call, as one HTTP request has one; the shared context is not mutated.
  const v = { ...ctx.verbs, writeScope: scope && { ...scope, by: p.sub } };
  const raw = target;
  const rest = raw === undefined ? "" : raw.startsWith("/") ? raw : `/${raw}`;
  // `<base>/act/` names no object: HTTP answers it after authentication, so the tool does too.
  const none = raw !== undefined && rest === "/";
  const r = raw === undefined || none ? undefined : splitObjectPath(rest, v.maxPathBytes);
  const refusal = grammarRefusal(r ?? null);
  if (refusal) return refused(refusal, version);
  if (name === "list_objects") return refused(problem(501, "unsupported-feature"), version);
  if (name === "list_verbs") {
    const verbs = await verbEntries(v, p);
    if (verbs instanceof Response) return refused(verbs, version);
    return toToolResult(new Response(JSON.stringify({ verbs }), JSON_TYPE), version, "", true);
  }
  if (name === "get_object") {
    if (none) return refused(problem(404, "not-found"), version);
    // The grammar also names a verb path; an object read runs no verb (draft), so it is refused.
    if (r?.kind !== "object") return refused(problem(400, "invalid-input"), version);
    const req = new Request(`${ctx.origin}${v.base}/act/`);
    const res =
      r.path === "/modules" ? await serveModules(v, req, p) : await serveObject(v, req, p, r.path);
    return toToolResult(res, version, pathUri(ctx, rest));
  }
  // A call tool (ADR 0017 section 5): a route that names no invocable verb is a 404, tagged as HTTP's refusal on a
  // verb path is.
  if (r?.kind !== "verb") return refused(problem(404, "not-found"), version);
  if (r.prop !== undefined || r.extra) {
    return refused(await tagged(notFound(v), verbTag(r)), version);
  }
  // No wait loop: no call here starts an operation, so the run's own answer is the final one (ADR 0047 section 4).
  const d = await facetInvoke(
    v,
    r,
    CALL_KIND[name as keyof typeof CALL_KIND],
    input as Input,
    p,
    slot,
  );
  if (d instanceof Response) return refused(d, version);
  // The type the HTTP answer carries: the verb's own, else its `produces` (H§http-content-type).
  if (d.http) {
    // Through outputHeaders so an illegal stored type reads as the HTTP answer's (octet-stream), not raw.
    const http = {
      ...d.http,
      contentType: outputHeaders(d.http.contentType ?? contentTypeOf(d.rec))["content-type"],
    };
    return httpVerbResult(http, d.output, pathUri(ctx, rest));
  }
  const res = new Response(new Uint8Array(d.output), {
    headers: outputHeaders(contentTypeOf(d.rec)),
  });
  return toToolResult(res, version, pathUri(ctx, rest));
}

// An undefined id leaves the member out.
const reply = (id: Json | undefined, body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), {
    status,
    headers: { "content-type": "application/json" },
  });
const fail = (id: Json | undefined, code: number, message: string, status = 200, data?: unknown) =>
  reply(id, { error: { code, message, ...(data === undefined ? {} : { data }) } }, status);
// Every result under MODERN says that it is final; no tool here asks the client for more input.
const succeed = (id: string | number, version: string, result: Record<string, unknown>) =>
  reply(id, { result: version === MODERN ? { resultType: "complete", ...result } : result });

// The text an Mcp-Name field stands for, or undefined when the field is malformed. Decoding is strict and keeps a byte
// order mark, so a gateway and this server cannot read two names from one value.
function decodeName(field: string): string | undefined {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(field)?.[1];
  if (encoded === undefined) return /^[\t -~]*$/.test(field) ? field : undefined;
  const bytes = fromBase64(encoded);
  if (!bytes) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

// The revision a request runs under, or its refusal (ADR 0017 section 3). Under MODERN the header fields must repeat
// the body: a gateway may route or filter by them, so a call labelled as another one must not run.
function revisionOf(
  id: string | number,
  method: string,
  params: Record<string, Json>,
  headers: Headers,
): string | Response {
  const header = headers.get("mcp-protocol-version");
  const meta = params._meta as Record<string, Json> | null | undefined;
  const asked = meta?.[REVISION_FIELD];
  const invalid = (field = REVISION_FIELD) =>
    fail(id, -32602, `Invalid params: _meta["${field}"]`, 400);
  if (header === MODERN || asked === MODERN) {
    // Names the field and repeats no value: a value is the client's, of any length.
    const mismatch = (field: string) =>
      fail(id, -32020, `Header mismatch: ${field} is missing or differs from the body`, 400);
    if (header !== MODERN || (typeof asked === "string" && asked !== MODERN)) {
      return mismatch("MCP-Protocol-Version");
    }
    if (headers.get("mcp-method") !== method) return mismatch("Mcp-Method");
    const source = NAMED_BY.get(method);
    if (source !== undefined) {
      const field = headers.get("mcp-name");
      const name = field === null ? undefined : decodeName(field);
      if (name === undefined || name !== params[source]) return mismatch("Mcp-Name");
    }
    // The body lacks a member the revision requires, which it answers as invalid params and not as a mismatch.
    if (typeof asked !== "string") return invalid();
    const able = meta?.[CAPABILITIES_FIELD];
    return able !== null && typeof able === "object" && !Array.isArray(able)
      ? MODERN
      : invalid(CAPABILITIES_FIELD);
  }
  // The handshake belongs to the older revisions, and their clients read its answer, so it keeps the older refusal.
  if (method === "initialize") {
    return header !== null && !supported(header)
      ? problem(400, "invalid-input")
      : (header ?? "2025-06-18");
  }
  if (asked !== undefined && typeof asked !== "string") return invalid();
  const unknown = [asked, header].find((v) => typeof v === "string" && !supported(v));
  if (typeof unknown === "string") {
    const requested = unknown.length > 64 ? `${unknown.slice(0, 64)}…` : unknown;
    return fail(id, -32022, "Unsupported protocol version", 400, {
      supported: VERSIONS,
      requested,
    });
  }
  return asked ?? header ?? "2025-06-18";
}

// Stateless JSON-RPC over POST (ADR 0017 section 2). The request authenticates once, from its header fields, before
// its body is read; the body is then charged to that caller's share (ADR 0036 R10).
export async function serveMcp(
  ctx: McpCtx,
  request: Request,
  authenticate: () => Promise<Principal | Response>,
): Promise<Response> {
  // Before the 405 and before any body is read: only a POST tools/call can carry the field.
  if (ctx.scopeField !== null && request.method !== "POST") {
    return problem(400, "invalid-input", {}, { detail: SCOPE_DETAIL.route });
  }
  if (request.method !== "POST") return problem(405, "method-not-allowed", { allow: "POST" });
  // A failed credential is an HTTP 401 for every message, before any byte is read.
  const who = await authenticate();
  if (who instanceof Response) return who;
  // Refused before reading when the length is declared.
  const len = request.headers.get("content-length")?.trim();
  if (len !== undefined && Number(len) > ctx.maxRequestBytes)
    return problem(413, "payload-too-large");
  let slot: Slot | undefined;
  const cell = openCell(ctx.verbs.admission, who, ctx.verbs.dl.at);
  if (cell) {
    const s = enter(cell, len !== undefined && /^\d{1,15}$/.test(len) ? Number(len) : 0);
    if (typeof s === "string") return refusalResponse(s, true);
    slot = s;
  }
  // The frame is held until the message is answered, and its tree's other frames settle on their own.
  try {
    return await answerMessage(ctx, request, who, slot);
  } finally {
    slot?.release();
  }
}

async function answerMessage(
  ctx: McpCtx,
  request: Request,
  who: Principal,
  slot: Slot | undefined,
): Promise<Response> {
  // Only what `readMessage` returns is in scope while the call waits: not the body, its text or its tree (#829).
  const msg = await readMessage(ctx, request, slot);
  if (msg instanceof Response) return msg;
  const { id, version } = msg;
  if ("refusal" in msg) return succeed(id, version, await refused(msg.refusal, version));
  return succeed(id, version, await callTool(ctx, msg.call, version, who, msg.scope, slot));
}

// A response that is already the answer, or a tools/call still to be answered.
type Message =
  | Response
  | { id: string | number; version: string; refusal: Response }
  | { id: string | number; version: string; call: ToolCall; scope: ParsedScope | undefined };

async function readMessage(
  ctx: McpCtx,
  request: Request,
  slot: Slot | undefined,
): Promise<Message> {
  const bytes = await readBytes(request, ctx.maxRequestBytes, ctx.verbs.dl, chargedRead(slot));
  if (bytes instanceof Response) return bytes;
  if (!bytes) return problem(413, "payload-too-large");
  return parseMessage(ctx, bytes, request.headers);
}

// Synchronous, so the parsed tree is gone before anything else runs: one at most is alive at a time.
function parseMessage(ctx: McpCtx, bytes: Uint8Array, headers: Headers): Message {
  // The id of an error about a message whose own id was not read. MODERN's schema has no null id, so it is left out.
  const noId = headers.get("mcp-protocol-version") === MODERN ? undefined : null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail(noId, -32700, "Parse error", 400);
  }
  const parsed = parseJson(text); // refuses a repeated member name; own-property copy, so no __proto__ pollution
  if (parsed === undefined) return fail(noId, -32700, "Parse error", 400);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(noId, -32600, "Invalid Request", 400);
  }
  const msg = parsed as Record<string, Json>;
  if (msg.jsonrpc !== "2.0") return fail(noId, -32600, "Invalid Request", 400);
  const refuseMessage = () =>
    problem(400, "invalid-input", {}, { detail: SCOPE_DETAIL.mcpMessage });
  // A notification (a response carries an id and is refused below). 2026-07-28 sets no header rules for one.
  if (!("id" in msg)) {
    const header = headers.get("mcp-protocol-version");
    if (header !== null && !supported(header)) return problem(400, "invalid-input");
    return ctx.scopeField !== null ? refuseMessage() : new Response(null, { status: 202 });
  }
  const { id, method } = msg;
  if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) {
    return fail(noId, -32600, "Invalid Request", 400);
  }
  const p = msg.params;
  const params: Record<string, Json> =
    p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, Json>) : {};
  // Before the write scope and the tool: each of those answers about a method and a tool the headers must first agree on.
  const version = revisionOf(id, method, params, headers);
  if (version instanceof Response) return version;
  if (ctx.scopeField !== null && method !== "tools/call") return refuseMessage();
  const modern = version === MODERN;
  // MODERN has no `initialize` and no `ping`, and only MODERN has `server/discover`.
  switch (method) {
    case "initialize":
      if (modern) break;
      return succeed(id, version, {
        protocolVersion: negotiate(params.protocolVersion),
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      });
    case "ping":
      if (modern) break;
      return succeed(id, version, {});
    case "server/discover":
      if (!modern) break;
      return succeed(id, version, {
        supportedVersions: VERSIONS,
        capabilities: CAPABILITIES,
        _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
        ...FIXED_ANSWER,
      });
    case "tools/list":
      return succeed(id, version, { tools: TOOLS, ...(modern ? FIXED_ANSWER : {}) });
    case "tools/call": {
      if (ctx.scopeField !== null && typeof params.name !== "string") return refuseMessage();
      // The default is for an absent member only: MCP makes `arguments` optional, and a null is not an object.
      const { arguments: args = {} } = params;
      const { name } = params;
      if (
        typeof name !== "string" ||
        args === null ||
        typeof args !== "object" ||
        Array.isArray(args)
      ) {
        return fail(id, -32602, "Invalid params");
      }
      // Decided after authentication, which came before the body was read, and before the schema check.
      let scope: ParsedScope | undefined;
      if (ctx.scopeField !== null) {
        const read = isCall(name)
          ? readWriteScope(ctx.scopeField, ctx.verbs.maxPathBytes)
          : { detail: SCOPE_DETAIL.mcpTool };
        if ("detail" in read) {
          return {
            id,
            version,
            refusal: problem(400, "invalid-input", {}, { detail: read.detail }),
          };
        }
        scope = read.scope;
        ctx.applied.text = scope.echo;
      }
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(id, -32602, "Unknown tool");
      const given = args as Record<string, Json>;
      if (!schemaOk(tool.inputSchema, given)) {
        return { id, version, refusal: problem(400, "invalid-input") };
      }
      const call: ToolCall = {
        name,
        target: (given.route ?? given.path ?? given.name) as string | undefined,
        input: isCall(name)
          ? handOver(
              new TextEncoder().encode(
                given.input === undefined ? "" : JSON.stringify(given.input),
              ),
            )
          : undefined,
      };
      return { id, version, call, scope };
    }
  }
  return fail(id, -32601, "Method not found", modern ? 404 : 200);
}
