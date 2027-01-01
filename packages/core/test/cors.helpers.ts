// The CORS Header Fields registry, copied by hand (ADR 0048). No test reads the network.
export const REGISTRY_COMMIT = "ddf416bcce77047e844d66b17eb352b1d98151ac";

/** A row is [field, Binds]: "every", or the feature token that binds it. Order and case are the registry's. */
export type Row = readonly [field: string, binds: string];

export const REQUEST_FIELDS: readonly Row[] = [
  ["Authorization", "every"],
  ["Content-Type", "every"],
  ["If-Match", "every"],
  ["If-None-Match", "every"],
  ["Idempotency-Key", "every"],
  ["Prefer", "every"],
  ["Restact-Write-Scope", "invocation-write-scope"],
  ["Last-Event-ID", "event-subscriptions"],
  ["MCP-Protocol-Version", "mcp-facet"],
  ["Mcp-Method", "mcp-facet"],
  ["Mcp-Name", "mcp-facet"],
];

/** The request rows `mcp-facet` binds, written out so that a wrong Binds value above fails a test. */
export const MCP_REQUEST_FIELDS = ["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"];

export const RESPONSE_FIELDS: readonly Row[] = [
  ["ETag", "every"],
  ["Location", "every"],
  ["Retry-After", "every"],
  ["Link", "every"],
  ["Allow", "every"],
  ["WWW-Authenticate", "every"],
  ["Restact-Write-Scope", "invocation-write-scope"],
  ["Restact-Read-Set", "targeted-invalidation"],
  ["Restact-Read-Set-Coarse", "targeted-invalidation"],
  ["Content-Disposition", "verb-http-handler"],
  ["Restact-Webhook-Replay", "webhook-verification"],
  // Proposed addition in restact/restact#450, pending the registry update.
  ["Restact-Compute-Units", "invocation-compute-units"],
];

export const selected = (rows: readonly Row[], features: readonly string[]) =>
  rows.filter(([, b]) => b === "every" || features.includes(b)).map(([f]) => f);

export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
