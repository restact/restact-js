import {
  HEAP,
  MAX_SOURCE,
  MAX_WALL_MS,
  outputHeaders,
  resolve,
  serveInvoke,
  tagged,
} from "./invoke.ts";
import { parseObject } from "./json.ts";
import {
  isJsonType,
  MEDIA_TYPE,
  notFound,
  type ObjectsCtx,
  PRIVATE,
  readBytes,
  refuseAnon,
  retrying,
  unavailable,
  utf8,
  utf8Only,
} from "./objects.ts";
import type { ObjectRoute } from "./path.ts";
import { admits, parseVerbStored, parseVerbWritten } from "./policy.ts";
import { problem } from "./problem.ts";
import type {
  Json,
  ObjectPolicy,
  Principal,
  VerbHeader,
  VerbLog,
  VerbLogEntry,
  VerbRecord,
  VerbStore,
} from "./types.ts";

export type Runner = {
  invoke(
    source: string,
    input: Uint8Array,
    opts: {
      deadlineMs: number;
      imports?: unknown;
      onLog?: (e: VerbLogEntry) => void;
    },
  ): Promise<
    | { ok: true; value: Uint8Array }
    | { ok: false; error: { code: string; message: string; minted: boolean } }
  >;
};

export type VerbsCtx = ObjectsCtx & {
  verbs: VerbStore;
  verbsWritable: boolean;
  // The feature tokens the core advertises; a deployed verb may require only these.
  features: readonly string[];
  base: string;
  runner: Runner;
  log?: VerbLog;
};

type Rec = Omit<VerbRecord, "version">;
type Route = Extract<ObjectRoute, { kind: "verb" }>;
type Decision = Response | { write: Rec | "delete"; status: number; body?: unknown };

const NAME = /^[a-z][A-Za-z0-9]*$/;
// Accessor and lifecycle-hook names (§grammar). The core serves neither, so no verb may take one.
const RESERVED = /^(?:get|list|set|create|update|delete|on[A-Z].*)$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Only declarations this core implements; anything else, `calls` among them, is refused (§deployment).
const PARAMS = new Set([
  "verb",
  "kind",
  "wall_ms",
  "mem_mb",
  "exec",
  "produces",
  "requires",
  "lang",
  "description",
]);
const MAX_DESCRIPTION = 4096;
const MiB = 1024 * 1024;
const PROPS = {
  code: ["GET", "HEAD", "PUT", "DELETE"],
  policy: ["GET", "HEAD", "PUT"],
  meta: ["GET", "HEAD"],
} as const;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const forbidden = (ctx: ObjectsCtx) => problem(403, "forbidden", PRIVATE(ctx));
const bad = (param: string, detail: string, status = 400, code = "invalid-input") =>
  problem(status, code, {}, { detail, errors: [{ detail, source: { parameter: param } }] });

type Head = Omit<VerbHeader, "version">;
const entryOf = (h: Head) => ({
  route: `${h.pattern}:${h.name}`,
  verb: { name: h.name, ...h.declarations },
});
const metaOf = (h: Head) => ({ ...entryOf(h), ...(h.owner === null ? {} : { owner: h.owner }) });
const policyOf = (h: Head) => ({
  ...(h.owner === null ? {} : { owner: h.owner }),
  read: h.policy?.read ?? "public",
  execute: h.policy?.execute ?? "public",
  write: h.policy?.write ?? "owner",
});

// The caller's discovery listing: a verb is listed to whoever may read or execute it, and to its owner.
export async function verbEntries(ctx: VerbsCtx, p: Principal): Promise<unknown[] | Response> {
  let all: VerbHeader[];
  try {
    all = await ctx.verbs.list();
  } catch {
    return unavailable();
  }
  return all
    .filter((h) => {
      const r = parseVerbStored(h.policy);
      return (
        !!r && (h.owner === p.sub || admits(r.read, p, h.owner) || admits(r.execute, p, h.owner))
      );
    })
    .map(entryOf);
}

export function parseRoute(raw: string): { pattern: string; name: string } | undefined {
  const route = raw.replace(/^\//, "");
  const i = route.lastIndexOf(":");
  if (i < 0) return undefined;
  let pattern = route.slice(0, i);
  // `a/:x` is `a:x` (ADR 0009 section 7); `a//:x` keeps its empty segment and fails below.
  if (pattern.length > 1 && pattern.endsWith("/") && !pattern.endsWith("//")) {
    pattern = pattern.slice(0, -1);
  }
  const name = route.slice(i + 1);
  if (!NAME.test(name) || RESERVED.test(name)) return undefined;
  for (const seg of pattern === "" ? [] : pattern.split("/")) {
    // Only the literal {id} is a wildcard.
    if (seg === "{id}") continue;
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith("@") || /[:{}]/.test(seg)) {
      return undefined;
    }
  }
  return { pattern, name };
}

// A quoted parameter can hold a control character the media-type pattern lets through.
function legalHeader(v: string): boolean {
  try {
    new Headers().set("content-type", v);
    return true;
  } catch {
    return false;
  }
}

const badSource = () => problem(400, "invalid-input", {}, { detail: "source is not UTF-8" });

const essence = (t: string) => t.split(";", 1)[0]?.trim().toLowerCase() ?? "";

// JavaScript source only; no syntax check, as no runner is in the path of a deploy.
function languageOf(contentType: string | null): Response | string {
  const t = essence(contentType ?? "");
  // A component cannot be validated here yet, and a refused import must never be accepted unchecked.
  if (t === "application/wasm") {
    return problem(501, "unsupported-feature", {}, { detail: "application/wasm is not supported" });
  }
  if (t === "text/javascript" || t === "application/javascript") {
    // Stored as UTF-8, as the data plane's body is, so another charset is refused rather than misread.
    return utf8Only(contentType) ? "text/javascript" : problem(415, "invalid-input");
  }
  return problem(415, "unsupported-language");
}

const allowedMethods = (ctx: VerbsCtx, methods: readonly string[]) => [
  ...methods.filter((m) => ctx.verbsWritable || m === "GET" || m === "HEAD"),
  "OPTIONS",
];

// One registration, tied to the version its authority was decided on (ADR 0005). Only the verb's own policy
// decides it.
function register(
  ctx: VerbsCtx,
  pattern: string,
  name: string,
  decide: (cur: VerbRecord | undefined) => Decision,
): Promise<Response> {
  return retrying(async () => {
    // Under implicit binding a verb act does not depend on the object at its path (draft l.322-327, l.1944).
    let cur: VerbRecord | undefined;
    try {
      cur = await ctx.verbs.get(pattern, name);
    } catch {
      return unavailable();
    }
    const d = decide(cur);
    if (d instanceof Response) return d;
    let done: string | boolean | undefined;
    try {
      done =
        d.write === "delete"
          ? await ctx.verbs.delete?.(pattern, name, (cur as VerbRecord).version)
          : await ctx.verbs.put?.(d.write, cur ? cur.version : null);
    } catch {
      return unavailable();
    }
    if (done === false || done === undefined) return null;
    return d.body === undefined ? new Response(null, { status: d.status }) : json(d.body, d.status);
  });
}

// The record a replacement writes: the existing owner, policy and declarations, unless overridden.
const replaced = (cur: VerbRecord, over: Partial<Rec>): Rec => ({
  pattern: cur.pattern,
  name: cur.name,
  declarations: cur.declarations,
  owner: cur.owner,
  ...(cur.policy ? { policy: cur.policy } : {}),
  lang: cur.lang,
  code: cur.code,
  // The artifact belongs to the code it was built from, so it survives only when the code does.
  ...(over.code === undefined && cur.artifactSha256 !== undefined
    ? { artifactSha256: cur.artifactSha256 }
    : {}),
  ...(over.code === undefined && cur.runnerPin !== undefined ? { runnerPin: cur.runnerPin } : {}),
  ...over,
});

export async function serveModules(ctx: VerbsCtx, req: Request, p: Principal): Promise<Response> {
  const allow = ctx.verbsWritable ? "POST, OPTIONS" : "OPTIONS";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  if (req.method !== "POST" || !ctx.verbsWritable)
    return problem(405, "method-not-allowed", { allow });
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;

  const q = new URL(req.url).searchParams;
  const seen = new Set<string>();
  for (const k of q.keys()) {
    if (!PARAMS.has(k) && k !== "fuel") return bad(k, `unrecognized parameter ${k}`);
    if (seen.has(k)) return bad(k, `parameter ${k} is repeated`);
    seen.add(k);
  }
  const route = parseRoute(q.get("verb") ?? "");
  if (!route) return bad("verb", "parameter verb is missing or is not a route this server accepts");
  const kind = q.get("kind") ?? "action";
  if (kind !== "action" && kind !== "function")
    return bad("kind", "parameter kind must be action or function");
  const decl: Record<string, Json> = { kind };
  const caps: Record<string, Json> = {};
  for (const k of ["wall_ms", "mem_mb"] as const) {
    const v = q.get(k);
    if (v === null) continue;
    const n = Number(v);
    if (!/^[0-9]+$/.test(v) || !Number.isSafeInteger(k === "mem_mb" ? n * MiB : n) || n < 1) {
      return bad(k, `parameter ${k} must be a positive integer`);
    }
    if (k === "wall_ms") {
      caps.maxDurationSeconds = Math.min(n, MAX_WALL_MS) / 1000;
    } else if (n < HEAP / MiB) {
      // The runner's heap is fixed, so a smaller limit cannot hold (ADR 0009 section 4, N1).
      return bad(
        k,
        `parameter ${k} below ${HEAP / MiB} is not supported`,
        501,
        "unsupported-feature",
      );
    } else {
      caps.maxMemoryBytes = HEAP;
    }
  }
  if (Object.keys(caps).length) decl.capabilities = caps;
  const exec = q.get("exec");
  if (exec !== null && exec !== "public" && exec !== "owner") {
    return bad("exec", "parameter exec must be public or owner");
  }
  const produces = q.get("produces");
  if (produces !== null && !(MEDIA_TYPE.test(produces) && legalHeader(produces))) {
    return bad("produces", "parameter produces must be a media type");
  }
  if (produces) decl.produces = produces;
  const description = q.get("description");
  if (description && description.length > MAX_DESCRIPTION) {
    return bad("description", `parameter description is over ${MAX_DESCRIPTION} characters`);
  }
  if (description) decl.description = description;
  const requires = q.get("requires");
  const tokens = requires ? requires.split(",") : [];
  if (tokens.some((t) => !TOKEN.test(t))) {
    return bad("requires", "parameter requires must be a comma-separated list of feature tokens");
  }
  if (tokens.length) decl.requiresFeatures = tokens;
  const lang = languageOf(req.headers.get("content-type"));
  if (typeof lang !== "string") return lang;
  const asked = q.get("lang");
  if (asked !== null && essence(asked) !== lang && essence(asked) !== "application/javascript") {
    return bad("lang", "parameter lang does not match the Content-Type");
  }
  // The core sets no per-verb compute limit, so the 501 is for the draft's `fuel` alone (§deployment).
  if (q.has("fuel"))
    return bad("fuel", "parameter fuel is not supported", 501, "unsupported-feature");
  const missing = tokens.find((t) => !ctx.features.includes(t));
  if (missing) {
    return bad("requires", `feature ${missing} is not advertised`, 501, "unsupported-feature");
  }

  const code = await readBytes(req, Math.min(ctx.maxBytes, MAX_SOURCE));
  if (code !== null && utf8(code) === undefined) return badSource();
  return register(ctx, route.pattern, route.name, (cur) => {
    let policy: ObjectPolicy | undefined;
    if (!cur) {
      if (exec) policy = { execute: exec };
    } else {
      const rules = parseVerbStored(cur.policy);
      if (!rules) return unavailable();
      if (!admits(rules.write, p, cur.owner)) return forbidden(ctx);
      // Only the owner may change the policy, so a write-grantee's `exec` is refused (§deployment, §security).
      if (exec && p.sub !== cur.owner)
        return bad("exec", "parameter exec is changed by the verb's owner alone");
      policy = exec ? { ...cur.policy, execute: exec } : cur.policy;
    }
    if (code === null) return problem(413, "payload-too-large");
    const rec: Rec = {
      pattern: route.pattern,
      name: route.name,
      declarations: decl,
      owner: cur ? cur.owner : p.sub,
      ...(policy ? { policy } : {}),
      lang,
      code,
    };
    return { write: rec, status: cur ? 200 : 201, body: metaOf(rec) };
  });
}

export async function serveVerb(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  r: Route,
): Promise<Response> {
  return tagged(await verbPath(ctx, req, p, r), r.name);
}

async function verbPath(ctx: VerbsCtx, req: Request, p: Principal, r: Route): Promise<Response> {
  const m = req.method;
  const prop =
    r.prop !== undefined && Object.hasOwn(PROPS, r.prop) ? (r.prop as keyof typeof PROPS) : null;
  if (r.extra || (r.prop !== undefined && !prop)) {
    // An owner-gated mutation by the anonymous is 401 before an unknown property's or further segment's 404
    // (§grammar).
    const anon = m === "PUT" || m === "POST" || m === "DELETE" ? refuseAnon(ctx, p) : null;
    return anon ?? notFound(ctx);
  }
  if (!prop) return serveInvoke(ctx, req, p, r);
  const allowed = allowedMethods(ctx, PROPS[prop] as readonly string[]);
  const allow = allowed.join(", ");
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  if (!allowed.includes(m)) return problem(405, "method-not-allowed", { allow });
  // The route grammar's 400 comes before authentication's 401 (§grammar).
  if (prop === "code" && m === "PUT" && !parseRoute(`${r.pattern}:${r.name}`)) {
    return problem(400, "invalid-input");
  }
  if (m === "GET" || m === "HEAD") return read(ctx, p, r, prop);
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;

  if (prop === "code" && m === "DELETE") {
    return register(ctx, r.pattern, r.name, (cur) => {
      if (!cur) return notFound(ctx);
      if (!parseVerbStored(cur.policy)) return unavailable();
      // A write-grantee that could delete could re-create the route as its owner (§security, verb seizure).
      if (p.sub !== cur.owner) return forbidden(ctx);
      return { write: "delete", status: 204 };
    });
  }
  if (prop === "code") {
    const lang = languageOf(req.headers.get("content-type"));
    if (typeof lang !== "string") return lang;
    const code = await readBytes(req, Math.min(ctx.maxBytes, MAX_SOURCE));
    if (code !== null && utf8(code) === undefined) return badSource();
    return register(ctx, r.pattern, r.name, (cur) => {
      if (cur) {
        const rules = parseVerbStored(cur.policy);
        if (!rules) return unavailable();
        if (!admits(rules.write, p, cur.owner)) return forbidden(ctx);
      }
      if (code === null) return problem(413, "payload-too-large");
      const rec: Rec = cur
        ? replaced(cur, { lang, code })
        : {
            pattern: r.pattern,
            name: r.name,
            declarations: { kind: "action" },
            owner: p.sub,
            lang,
            code,
          };
      return { write: rec, status: cur ? 200 : 201, body: metaOf(rec) };
    });
  }

  // PUT policy
  if (!isJsonType(req.headers.get("content-type"))) return problem(415, "invalid-input");
  const raw = await readBytes(req, ctx.maxBytes);
  let owner: string | undefined;
  let patch: ObjectPolicy = {};
  if (raw) {
    const text = utf8(raw);
    let obj: Record<string, Json> | undefined;
    try {
      obj = text === undefined ? undefined : parseObject(text);
    } catch {}
    if (!obj) return problem(400, "invalid-input");
    const { owner: o, ...rest } = obj;
    if (Object.hasOwn(obj, "owner") && typeof o !== "string") return problem(400, "invalid-input");
    const written = parseVerbWritten(rest);
    if (!written) return problem(400, "invalid-input");
    owner = o as string | undefined;
    patch = written;
  }
  return register(ctx, r.pattern, r.name, (cur) => {
    if (!cur) return notFound(ctx);
    if (!parseVerbStored(cur.policy)) return unavailable();
    // Manage is the owner alone, and ownership is fixed: restating it is allowed, changing it is not.
    if (p.sub !== cur.owner || (owner !== undefined && owner !== cur.owner)) return forbidden(ctx);
    if (raw === null) return problem(413, "payload-too-large");
    const rec = replaced(cur, { policy: { ...cur.policy, ...patch } });
    return { write: rec, status: 200, body: policyOf(rec) };
  });
}

async function read(
  ctx: VerbsCtx,
  p: Principal,
  r: Route,
  prop: keyof typeof PROPS,
): Promise<Response> {
  // The effective definition, which may sit on an ancestor of the request's path (draft l.795-796).
  const cur = await resolve(ctx, r.pattern, r.name);
  if (cur instanceof Response) return cur;
  if (!cur) return notFound(ctx);
  const rules = parseVerbStored(cur.policy);
  if (!rules) return unavailable();
  if (cur.owner !== p.sub && !admits(rules.read, p, cur.owner)) return forbidden(ctx);
  const at =
    cur.pattern === "" ? "" : `/${cur.pattern.split("/").map(encodeURIComponent).join("/")}`;
  const h = {
    ...PRIVATE(ctx),
    ...(cur.pattern === r.pattern
      ? {}
      : { "content-location": `${ctx.base}/v1${at}:${cur.name}/${prop}` }),
  };
  if (prop === "code") {
    // Source is client-supplied content, so it gets the output rules too (l.2022-2023).
    return new Response(new Uint8Array(cur.code), {
      headers: { ...outputHeaders(cur.lang), ...h },
    });
  }
  return json(prop === "meta" ? metaOf(cur) : policyOf(cur), 200, h);
}
