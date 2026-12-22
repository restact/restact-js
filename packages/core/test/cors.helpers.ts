// The CORS Header Fields registry, copied by hand (ADR 0048). No test reads the network.
export const REGISTRY_COMMIT = "18e1fb738e7fbae488d07b73b51b3aa7edfd0e74";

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
];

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
];

export const selected = (rows: readonly Row[], features: readonly string[]) =>
  rows.filter(([, b]) => b === "every" || features.includes(b)).map(([f]) => f);

export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
