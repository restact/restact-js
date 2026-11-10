import { etagOf, parseObject } from "./json.ts";
import { admits, parseStored, parseWritten, type Rules } from "./policy.ts";
import { problem } from "./problem.ts";
import type {
  Access,
  Json,
  ObjectPolicy,
  ObjectStore,
  Principal,
  PrincipalProvider,
  Stored,
} from "./types.ts";

export type ObjectsCtx = {
  store: ObjectStore;
  provider: PrincipalProvider;
  maxBytes: number;
  writable: boolean;
  vary: string;
};

const FAIL = Symbol("store failure");
const ATTEMPTS = 3;
const DEFAULT_RULES = parseStored(undefined) as Rules;
const PRIVATE = (ctx: ObjectsCtx) => ({ "cache-control": "private", vary: ctx.vary });
const unavailable = () => problem(503, "unavailable");

export function allowFor(ctx: ObjectsCtx): string {
  return ctx.writable ? "GET, HEAD, PUT, DELETE, OPTIONS" : "GET, HEAD, OPTIONS";
}

export async function serveObject(
  ctx: ObjectsCtx,
  request: Request,
  principal: Principal,
  path: string,
): Promise<Response> {
  const m = request.method;
  if (m === "GET" || m === "HEAD") return get(ctx, request, principal, path);
  if (m === "OPTIONS")
    return new Response(null, { status: 204, headers: { allow: allowFor(ctx) } });
  if ((m === "PUT" || m === "DELETE") && ctx.writable) {
    // Every refusal that depends on nothing stored comes before any store call (ADR 0005 step 1).
    if (ctx.provider.configured && principal.sub === null) {
      return problem(401, "unauthorized", { "www-authenticate": ctx.provider.challenge });
    }
    if (m === "DELETE") return retrying(() => del(ctx, request, principal, path));
    const body = await readPut(request, ctx.maxBytes);
    if (body instanceof Response) return body;
    return retrying(() => put(ctx, request, principal, path, body));
  }
  return problem(405, "method-not-allowed", { allow: allowFor(ctx) });
}

// A lost compare-and-swap re-decides from the read, authority first (ADR 0005 step 5).
async function retrying(attempt: () => Promise<Response | null>): Promise<Response> {
  for (let n = 0; n < ATTEMPTS; n++) {
    const r = await attempt();
    if (r) return r;
  }
  return problem(409, "conflict");
}

async function readAccess(
  ctx: ObjectsCtx,
  path: string,
): Promise<Access | Stored | undefined | typeof FAIL> {
  try {
    return await (ctx.store.getAccess ?? ctx.store.getObject).call(ctx.store, path);
  } catch {
    return FAIL; // never allow, never the non-reader answer
  }
}

const notFound = (ctx: ObjectsCtx) => problem(404, "not-found", PRIVATE(ctx));

const tagsOf = (h: string | null) => (h === null ? null : h.split(",").map((s) => s.trim()));
const weak = (t: string) => t.replace(/^W\//, "");

// RFC 9110 13.1.1 and 13.1.2 against the current ETag, or null when nothing is stored.
function preconditionFails(req: Request, current: string | null): boolean {
  const im = tagsOf(req.headers.get("if-match"));
  if (im && (current === null || !(im.includes("*") || im.includes(current)))) return true;
  const inm = tagsOf(req.headers.get("if-none-match"));
  return !!inm && current !== null && (inm.includes("*") || inm.some((t) => weak(t) === current));
}
const hasPrecondition = (r: Request) => r.headers.has("if-match") || r.headers.has("if-none-match");

async function get(ctx: ObjectsCtx, req: Request, p: Principal, path: string): Promise<Response> {
  let o: Stored | undefined;
  try {
    o = await ctx.store.getObject(path);
  } catch {
    return unavailable();
  }
  if (!o) return notFound(ctx);
  const rules = parseStored(o.policy);
  if (!rules) return unavailable();
  if (!admits(rules.read, p, o.owner)) return notFound(ctx);
  const etag = await etagOf(o.members);
  // An answer only some principals get must not be replayed to another from a shared cache.
  const extra = rules.publicRead ? {} : PRIVATE(ctx);
  const inm = tagsOf(req.headers.get("if-none-match"));
  if (inm && (inm.includes("*") || inm.some((t) => weak(t) === etag))) {
    return new Response(null, { status: 304, headers: { etag, ...extra } });
  }
  return new Response(JSON.stringify(o.members), {
    headers: { "content-type": "application/json", etag, ...extra },
  });
}

type PutBody =
  | { tooLarge: true }
  | { tooLarge: false; members: Record<string, Json>; policy?: ObjectPolicy; owners: string[] };

async function readPut(req: Request, cap: number): Promise<Response | PutBody> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    // Oversize is answered after authority and preconditions, so stop reading rather than hold it all.
    if (size > cap) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  const bad = problem(400, "invalid-input");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bad;
  }
  const obj = parseObject(text);
  if (!obj) return bad;
  const members: Record<string, Json> = {};
  const owners: string[] = [];
  let policy: ObjectPolicy | undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "$policy") {
      const w = parseWritten(v);
      if (!w) return bad;
      policy = w.policy;
      if (w.owner !== undefined) owners.push(w.owner);
    } else if (k === "$owner") {
      if (typeof v !== "string") return bad; // null or any other form, whoever sends it
      owners.push(v);
    } else if (k.startsWith("$") || k.startsWith("@") || v === null) return bad;
    else
      Object.defineProperty(members, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
  return { tooLarge: false, members, ...(policy ? { policy } : {}), owners };
}

// The members when a precondition needs the current ETag; null when the object moved since the access read.
async function currentTag(
  ctx: ObjectsCtx,
  path: string,
  acc: Access | Stored,
): Promise<string | null | typeof FAIL> {
  let members = (acc as Partial<Stored>).members;
  if (!members) {
    let o: Stored | undefined;
    try {
      o = await ctx.store.getObject(path);
    } catch {
      return FAIL;
    }
    if (o?.version !== acc.version) return null;
    members = o.members;
  }
  return etagOf(members);
}

async function put(
  ctx: ObjectsCtx,
  req: Request,
  p: Principal,
  path: string,
  body: PutBody,
): Promise<Response | null> {
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return unavailable();
  const rules = acc ? parseStored(acc.policy) : DEFAULT_RULES;
  if (!rules) return unavailable();
  const owner = acc ? acc.owner : p.sub;
  const canRead = !acc || admits(rules.read, p, owner);
  const canWrite = !acc || admits(rules.write, p, owner);
  if (acc && canRead && !canWrite) return problem(403, "forbidden");
  // A non-reader gets what a free path gives, whatever authority it holds; where that is success, not-found.
  const asFree = !acc || !canRead;
  if (!body.tooLarge) {
    // Ownership is fixed: only the owner may restate it. At a free path the caller is the future owner.
    const ok = (o: string) => (asFree ? o === p.sub : p.sub === owner && o === owner);
    if (!body.owners.every(ok)) return problem(403, "forbidden");
  }
  let tag: string | null = null;
  if (!asFree && hasPrecondition(req)) {
    const t = await currentTag(ctx, path, acc as Access);
    if (t === FAIL) return unavailable();
    if (t === null) return null;
    tag = t;
  }
  if (preconditionFails(req, tag)) return problem(412, "precondition-failed");
  if (body.tooLarge) return problem(413, "object-too-large");
  if (!canRead) return notFound(ctx);
  const policy = body.policy ?? acc?.policy;
  const next = { owner, members: body.members, ...(policy ? { policy } : {}) };
  let v: string | false;
  try {
    v = (await ctx.store.putObject?.(path, next, acc ? acc.version : null)) ?? false;
  } catch {
    return unavailable();
  }
  if (v === false) return null;
  return new Response(JSON.stringify(body.members), {
    status: acc ? 200 : 201,
    headers: { "content-type": "application/json", etag: await etagOf(body.members) },
  });
}

async function del(
  ctx: ObjectsCtx,
  req: Request,
  p: Principal,
  path: string,
): Promise<Response | null> {
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return unavailable();
  const rules = acc ? parseStored(acc.policy) : DEFAULT_RULES;
  if (!rules) return unavailable();
  // A non-reader is answered as for an absent path whatever authority it holds, before anything else.
  if (!acc || !admits(rules.read, p, acc.owner)) {
    return preconditionFails(req, null) ? problem(412, "precondition-failed") : notFound(ctx);
  }
  if (!admits(rules.delete, p, acc.owner)) return problem(403, "forbidden");
  let tag: string | null = null;
  if (hasPrecondition(req)) {
    const t = await currentTag(ctx, path, acc);
    if (t === FAIL) return unavailable();
    if (t === null) return null;
    tag = t;
  }
  if (preconditionFails(req, tag)) return problem(412, "precondition-failed");
  let done: boolean;
  try {
    done = (await ctx.store.deleteObject?.(path, acc.version)) ?? false;
  } catch {
    return unavailable();
  }
  return done ? new Response(null, { status: 204 }) : null;
}
