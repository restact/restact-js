// The server-provided `seal` verb of a secrets mount. Its input is a secret: it goes to the backend and nowhere else,
// so nothing here logs it, echoes it, records it or hands it to a verb.
import { isFullAuthority } from "./binding.ts";
import { parseObject } from "./json.ts";
import { methodNotAllowed, readBytes, refuseAnon, sealValue, utf8 } from "./objects.ts";
import { logSafe } from "./path.ts";
import { badParam, problem } from "./problem.ts";
import { SEAL, type Secrets } from "./secrets.ts";
import type { Principal, VerbHeader } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";
import { inScope, SCOPE_DETAIL } from "./writeScope.ts";

const invalid = (detail: string, headers: Record<string, string> = {}) =>
  problem(400, "invalid-input", headers, { detail });

// Every step up to the body reads the request and the configuration alone, so none depends on anything stored.
// A query parameter is refused last, by the write itself: a caller it would not admit gets the answer it would get
// without the parameter (core draft, query parameters).
export async function serveSeal(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  r: { pattern: string },
): Promise<Response> {
  const m = req.method;
  // Every answer to a GET or HEAD on a verb path is private to the caller.
  const own: Record<string, string> =
    m === "GET" || m === "HEAD" ? { "cache-control": "private", vary: ctx.vary } : {};
  const path = `/${r.pattern}`;
  // The data plane never serves /modules, so nothing sealed there could be read or deleted.
  if (!ctx.secrets?.isMount(path) || path === "/modules") return problem(404, "not-found", own);
  const allow = ctx.writable ? "POST, OPTIONS" : "OPTIONS";
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  if (m !== "POST" || !ctx.writable) {
    const res = methodNotAllowed(allow);
    for (const [k, v] of Object.entries(own)) res.headers.set(k, v);
    return res;
  }
  const h = req.headers;
  if (h.has("if-match") || h.has("if-none-match")) {
    return invalid(
      'seal does not accept If-Match or If-None-Match; for a conditional write, send "ifVersion" in the body',
    );
  }
  if (h.has("idempotency-key")) {
    return invalid(
      'seal does not accept Idempotency-Key; resend without it, with "ifVersion" if needed',
    );
  }
  if (h.get("prefer")?.toLowerCase().includes("respond-async")) {
    return invalid("seal does not run as an operation; resend without Prefer: respond-async");
  }
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;
  if (p.sub !== null && !isFullAuthority(p)) {
    return problem(
      403,
      "delegation-bound",
      {},
      { detail: "a delegated token may not write a secret value" },
    );
  }
  if (!inScope(ctx.writeScope, path)) {
    return problem(403, "forbidden", {}, { detail: SCOPE_DETAIL.outside });
  }
  const unreadable = () => invalid("the body must be one JSON object with no member name repeated");
  let bytes: Awaited<ReturnType<typeof readBytes>>;
  try {
    bytes = await readBytes(req, ctx.maxBytes, ctx.dl);
  } catch {
    // A body that fails part-way: its error text never leaves here, as it may quote the input.
    return unreadable();
  }
  if (bytes === null) return problem(413, "payload-too-large");
  if (bytes instanceof Response) return bytes;
  const text = utf8(bytes);
  const obj = text === undefined ? undefined : parseObject(text);
  if (!obj) return unreadable();
  const value = Object.hasOwn(obj, "value") ? obj.value : undefined;
  if (typeof value !== "string") return invalid('"value" is required and must be a string');
  const ifVersion = Object.hasOwn(obj, "ifVersion") ? obj.ifVersion : undefined;
  if (ifVersion !== undefined && typeof ifVersion !== "string") {
    return invalid('"ifVersion" must be a string');
  }
  if (Object.keys(obj).some((k) => k !== "value" && k !== "ifVersion")) {
    return invalid('the body takes only "value" and "ifVersion"');
  }
  // An ignored `?ifVersion=` would turn a conditional write into an overwrite. The name only: a value may be a secret.
  const [param] = new URL(req.url).searchParams.keys();
  const refusal =
    param === undefined
      ? undefined
      : badParam(param, `seal takes no query parameter ${JSON.stringify(param.slice(0, 64))}`);
  return sealValue(ctx, req, p, path, value, ifVersion, refusal);
}

// One discovery entry per mount pattern, to a caller who could call it: never the anonymous or a delegated one.
export function sealEntries(ctx: VerbsCtx, p: Principal): unknown[] {
  if (!ctx.secrets || !ctx.writable || p.sub === null || !isFullAuthority(p)) return [];
  return ctx.secrets.mounts.map((pattern) => ({
    route: `${pattern}:${SEAL}`,
    verb: {
      name: SEAL,
      kind: "action",
      produces: "application/json",
      capabilities: { maxInputBytes: ctx.maxBytes, interfaces: [] },
    },
    ...(ctx.features.includes("verb-owned-by-caller") ? { ownedByCaller: false } : {}),
  }));
}

// Keyed by the configuration, of which each core has its own.
const warned = new WeakSet<Secrets>();

// A verb stored under the name before the mount existed is never resolved, so it is not listed. Said once per core,
// at discovery: construction is synchronous and a store may not be read there.
export function withoutStoredSeals(ctx: VerbsCtx, all: VerbHeader[]): VerbHeader[] {
  const secrets = ctx.secrets;
  if (!secrets) return all;
  const rest: VerbHeader[] = [];
  const held: string[] = [];
  for (const h of all) {
    if (h.name === SEAL) held.push(JSON.stringify(logSafe(`${h.pattern}:${SEAL}`)));
    else rest.push(h);
  }
  if (held.length > 0 && !warned.has(secrets)) {
    warned.add(secrets);
    try {
      console.warn(
        `restact: ${held.length} stored verbs named "seal" cannot be called while secrets is set; each owner can remove one with DELETE <route>/code: ${held.slice(0, 5).join(", ")}`,
      );
    } catch {
      // A console that throws must not fail discovery.
    }
  }
  return rest;
}
