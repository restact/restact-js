import { parseJson } from "./json.ts";
import { readBytes } from "./objects.ts";
import { problem } from "./problem.ts";
import type { Json, Principal } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

export type McpCtx = { verbs: VerbsCtx; maxRequestBytes: number; origin: string };

const VERSIONS = ["2025-06-18", "2025-11-25", "2026-07-28"] as const;
// The @restact/core package version, reported as serverInfo.version.
const CORE_VERSION = "0.0.0";
const NEWEST = "2026-07-28";

// The requested revision when supported, else the newest (ADR 0017 section 3).
export function negotiate(requested: unknown): string {
  return VERSIONS.find((v) => v === requested) ?? NEWEST;
}

const obj = (properties: Record<string, unknown>, required?: string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export const TOOLS = [
  {
    name: "invoke_verb",
    description:
      "Invoke one REST:ACT verb by its concrete route, with an optional JSON object as input.",
    inputSchema: obj({ route: { type: "string" }, input: { type: "object" } }, ["route"]),
  },
  {
    name: "list_verbs",
    description: "List the verbs the caller may invoke.",
    inputSchema: obj({}),
  },
  {
    name: "list_objects",
    description: "List the objects the caller may read, optionally under a path prefix.",
    inputSchema: obj({
      prefix: { type: "string" },
      pageSize: { type: "integer", minimum: 1 },
      pageToken: { type: "string" },
    }),
  },
  {
    name: "get_object",
    description: "Read one object by its path.",
    inputSchema: obj({ path: { type: "string" } }, ["path"]),
  },
];

const reply = (id: Json, body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), {
    status,
    headers: { "content-type": "application/json" },
  });
const fail = (id: Json, code: number, message: string, status = 200) =>
  reply(id, { error: { code, message } }, status);

// Stateless JSON-RPC over POST (ADR 0017 section 2). Only tools/call authenticates.
export async function serveMcp(
  ctx: McpCtx,
  request: Request,
  _authenticate: () => Promise<Principal | Response>,
): Promise<Response> {
  if (request.method !== "POST") return problem(405, "method-not-allowed", { allow: "POST" });
  const header = request.headers.get("mcp-protocol-version");
  if (header !== null && !VERSIONS.some((v) => v === header)) return problem(400, "invalid-input");
  // Bounded before the caller is known, and refused before reading when the length is declared.
  const len = request.headers.get("content-length");
  if (len !== null && Number(len) > ctx.maxRequestBytes) return problem(413, "payload-too-large");
  const bytes = await readBytes(request, ctx.maxRequestBytes);
  if (!bytes) return problem(413, "payload-too-large");

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail(null, -32700, "Parse error", 400);
  }
  const parsed = parseJson(text); // refuses a repeated member name; own-property copy, so no __proto__ pollution
  if (parsed === undefined) return fail(null, -32700, "Parse error", 400);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(null, -32600, "Invalid Request", 400);
  }
  const msg = parsed as Record<string, Json>;
  if (msg.jsonrpc !== "2.0") return fail(null, -32600, "Invalid Request", 400);
  if (!("id" in msg)) return new Response(null, { status: 202 }); // a notification (a response carries an id and is refused below)
  const { id, method } = msg;
  if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) {
    return fail(null, -32600, "Invalid Request", 400);
  }
  const p = msg.params;
  const params: Record<string, Json> =
    p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, Json>) : {};
  switch (method) {
    case "initialize":
      return reply(id, {
        result: {
          protocolVersion: negotiate(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: "restact-js", version: CORE_VERSION },
        },
      });
    case "ping":
      return reply(id, { result: {} });
    case "tools/list":
      return reply(id, { result: { tools: TOOLS } });
    default:
      return fail(id, -32601, "Method not found");
  }
}
