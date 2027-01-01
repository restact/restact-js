// The CORS side of a mounted core (ADR 0048). Only the decision is here: `fetch` sends no CORS field.
import { COMPUTE_HEADER, COMPUTE_TOKEN } from "./computeUnits.ts";
import type { CoreCors } from "./types.ts";

// The CORS Header Fields registry, in its order and case. The token is the feature that binds the row, null every server.
type Rows = readonly (readonly [field: string, token: string | null])[];

export const REQUEST_ROWS: Rows = [
  ["Authorization", null],
  ["Content-Type", null],
  ["If-Match", null],
  ["If-None-Match", null],
  ["Idempotency-Key", null],
  ["Prefer", null],
  ["Restact-Write-Scope", "invocation-write-scope"],
  ["Last-Event-ID", "event-subscriptions"],
  ["MCP-Protocol-Version", "mcp-facet"],
  ["Mcp-Method", "mcp-facet"],
  ["Mcp-Name", "mcp-facet"],
];

export const RESPONSE_ROWS: Rows = [
  ["ETag", null],
  ["Location", null],
  ["Retry-After", null],
  ["Link", null],
  ["Allow", null],
  ["WWW-Authenticate", null],
  ["Restact-Write-Scope", "invocation-write-scope"],
  ["Restact-Read-Set", "targeted-invalidation"],
  ["Restact-Read-Set-Coarse", "targeted-invalidation"],
  ["Content-Disposition", "verb-http-handler"],
  ["Restact-Webhook-Replay", "webhook-verification"],
  [COMPUTE_HEADER, COMPUTE_TOKEN],
];

export const selectFields = (rows: Rows, features: readonly string[]): string[] =>
  rows.filter(([, token]) => token === null || features.includes(token)).map(([field]) => field);

// A method the core does not serve may be named: the page then reads the 405 instead of a network error.
const METHODS = Object.freeze(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

// `accept` is the core's own Host check, so a preflight never passes for a name `fetch` refuses.
export function coreCors(
  allowed: ReadonlySet<string>,
  features: readonly string[],
  accept: (request: Request) => URL | Response,
): CoreCors {
  const allowHeaders = Object.freeze(selectFields(REQUEST_ROWS, features));
  const exposeHeaders = Object.freeze(selectFields(RESPONSE_ROWS, features));
  return Object.freeze({
    origins: Object.freeze([...allowed]),
    allowMethods: METHODS,
    allowHeaders,
    exposeHeaders,
    preflight: (request: Request) => {
      if (request.method !== "OPTIONS") return null;
      if (!request.headers.has("access-control-request-method")) return null;
      const origin = request.headers.get("origin");
      if (origin === null || !allowed.has(origin)) return null;
      // A refused Host goes on to the core, which answers with its own refusal.
      if (accept(request) instanceof Response) return null;
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": METHODS.join(", "),
          "access-control-allow-headers": allowHeaders.join(", "),
          "access-control-expose-headers": exposeHeaders.join(", "),
          vary: "Origin",
        },
      });
    },
  });
}
