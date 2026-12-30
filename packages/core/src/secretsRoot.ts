// Secrets management at `<base>/secrets` (ADR 0030). A secret is stored as an object under an internal key that no object
// path can name, and is written, read and deleted by the object code, so one decision admits both. A value goes to the
// host's backend and nowhere else: nothing here logs it, echoes it or records it.
import { isFullAuthority } from "./binding.ts";
import { parseObject } from "./json.ts";
import {
  decide,
  del,
  FAIL,
  get,
  guard,
  isJsonType,
  methodNotAllowed,
  type ObjectsCtx,
  put,
  readBytes,
  refuseAnon,
  retrying,
  unavailable,
  utf8,
} from "./objects.ts";
import { isSecretName, splitObjectPath, storable } from "./path.ts";
import { parseWritten } from "./policy.ts";
import { badParam, problem } from "./problem.ts";
import type { Props } from "./props.ts";
import { formDecode, isUtf8Param, rawPairs, refuseReserved } from "./queryParams.ts";
import { KEY_ROOT, shownSecret } from "./secrets.ts";
import type { Json, ObjectPolicy, Principal, Stored } from "./types.ts";
import { SCOPE_DETAIL, WRITE_SCOPE_HEADER } from "./writeScope.ts";

const ONE = "GET, HEAD, PUT, DELETE, OPTIONS";
const LIST = "GET, HEAD, OPTIONS";
const PAGE_MAX = 1000;
const SCAN_PAGE = 256;

type Listing = { prefix: string; size: number; token: string };
export type SecretsRoute = { name: string } | { list: Listing };

const invalid = (detail: string) => problem(400, "invalid-input", {}, { detail });

export const underSecrets = (pathname: string, base: string) =>
  pathname === `${base}/secrets` || pathname.startsWith(`${base}/secrets/`);

// Every refusal the URL and the header fields decide, alike for every credential and every stored state.
export function secretsRoute(
  request: Request,
  url: URL,
  base: string,
  maxPathBytes: number,
): SecretsRoute | Response {
  const rest = url.pathname.slice(`${base}/secrets`.length);
  // A CORS preflight asks what a script may send, not about the name, so a malformed one is no refusal.
  if (
    request.method === "OPTIONS" &&
    request.headers.has("origin") &&
    request.headers.has("access-control-request-method")
  ) {
    return rest === "" ? { list: { prefix: "", size: PAGE_MAX, token: "" } } : { name: "" };
  }
  let name: string | undefined;
  if (rest !== "") {
    try {
      name = decodeURIComponent(rest.slice(1));
    } catch {
      return invalid(NAME_DETAIL);
    }
    if (!isSecretName(name, maxPathBytes)) return invalid(NAME_DETAIL);
  }
  const reads = request.method === "GET" || request.method === "HEAD";
  const list: Listing = { prefix: "", size: PAGE_MAX, token: "" };
  // As on an object path, OPTIONS reads no parameter.
  if (request.method !== "OPTIONS") {
    const refused = refuseReserved(url) ?? listing(url, name === undefined && reads, list);
    if (refused) return refused;
  }
  if (request.headers.has(WRITE_SCOPE_HEADER)) return invalid(SCOPE_DETAIL.route);
  return name === undefined ? { list } : { name };
}
const NAME_DETAIL =
  "a secret's name is an object path of printable ASCII, with no pattern, no verb and no segment that begins with @";

// Reads the listing's parameters into `out`; anywhere else every parameter is refused. A refusal gives the name alone: a
// value may be a secret sent the wrong way.
function listing(url: URL, takes: boolean, out: Listing): Response | undefined {
  const seen = new Set<string>();
  for (const [key, raw] of rawPairs(url)) {
    const k = formDecode(key);
    if (!takes || (k !== "prefix" && k !== "pageSize" && k !== "pageToken")) {
      const shown = [...k].slice(0, 64).join("");
      return badParam(shown, `unrecognized query parameter ${shown}`);
    }
    if (seen.has(k)) return badParam(k, `query parameter ${k} is repeated`);
    seen.add(k);
    if (!isUtf8Param(raw)) return badParam(k, `query parameter ${k} is not valid UTF-8`);
    const v = formDecode(raw);
    if (k === "pageToken") out.token = v;
    else if (k === "pageSize") {
      if (!/^0*[1-9][0-9]*$/.test(v)) return badParam(k, "pageSize must be a positive integer");
      out.size = Math.min(PAGE_MAX, Number(v));
    } else {
      const p = v.replace(/^\//, "");
      if (p !== "" && (!p.endsWith("/") || /^\/|\/\/|(?:^|\/)@/.test(p) || !storable(p))) {
        return badParam(
          k,
          "prefix must be empty or end in /, and be one a secret's name can begin with",
        );
      }
      out.prefix = p;
    }
  }
  return undefined;
}

// A secret has no declared property, no site check and no verb bound to it. The ancestor guard stays, since a create
// answers to it as an object there would.
const NO_PROPS: Props = { at: () => new Map() };
function secretCtx(ctx: ObjectsCtx, name: string): ObjectsCtx {
  const { site: _site, ...rest } = ctx;
  return { ...rest, props: NO_PROPS, binding: { ...ctx.binding, mode: "implicit" }, secret: name };
}

export async function serveSecrets(
  ctx: ObjectsCtx,
  request: Request,
  p: Principal,
  route: SecretsRoute,
): Promise<Response> {
  const res = await answer(ctx, request, p, route);
  if (request.method !== "OPTIONS") {
    res.headers.set("cache-control", "no-store");
    res.headers.set("vary", ctx.vary);
  }
  return res;
}

async function answer(
  ctx: ObjectsCtx,
  request: Request,
  p: Principal,
  route: SecretsRoute,
): Promise<Response> {
  const m = request.method;
  const allow = "name" in route ? ONE : LIST;
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  const reads = m === "GET" || m === "HEAD";
  if ("list" in route) return reads ? page(ctx, p, route.list) : methodNotAllowed(allow);
  const sctx = secretCtx(ctx, route.name);
  const key = `${KEY_ROOT}${route.name}`;
  if (reads) return get(sctx, request, p, key);
  if (m !== "PUT" && m !== "DELETE") return methodNotAllowed(allow);
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;
  if (m === "DELETE") return retrying(() => del(sctx, request, p, key, false));
  const body = await readBody(ctx, request);
  if (body instanceof Response) return body;
  if (body.value !== undefined && p.sub !== null && !isFullAuthority(p)) {
    return problem(
      403,
      "delegation-bound",
      {},
      { detail: "a delegated token may not write a secret value" },
    );
  }
  return retrying(() => put(sctx, request, p, key, body));
}

type Body = Exclude<Parameters<typeof put>[4], { tooLarge: true }>;

// No refusal quotes the body, a member name included: a client may have put the secret in either.
async function readBody(ctx: ObjectsCtx, req: Request): Promise<Body | Response> {
  const json = isJsonType(req.headers.get("content-type"));
  let bytes: Awaited<ReturnType<typeof readBytes>>;
  try {
    bytes = await readBytes(req, ctx.maxBytes, ctx.dl, (c) =>
      !json && c.byteLength > 0 ? problem(415, "invalid-input") : undefined,
    );
  } catch {
    // The error text of a body that fails part-way may quote it.
    return invalid(UNREADABLE);
  }
  if (bytes === null) return problem(413, "payload-too-large");
  if (bytes instanceof Response) return bytes;
  const text = utf8(bytes);
  const obj = text === undefined ? undefined : parseObject(text);
  if (!obj) return invalid(UNREADABLE);
  const members: Record<string, Json> = {};
  const owners: unknown[] = [];
  let policy: ObjectPolicy | undefined;
  let value: string | undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "value") {
      if (typeof v !== "string") return invalid('"value" must be a string');
      value = v;
    } else if (k === "connectors") {
      const paths = Array.isArray(v) ? v.map((e) => (typeof e === "string" ? bare(e) : "")) : [""];
      // "" is no object path, so an entry of another type is refused with the malformed ones.
      if (paths.some((x) => splitObjectPath(`/${x}`, ctx.maxPathBytes).kind !== "object")) {
        return invalid('"connectors" must be an array of object paths');
      }
      members.connectors = paths;
    } else if (k === "verifiers") {
      const list = verifiers(v);
      if (!list) return invalid('"verifiers" must be an array of {"route", "owner"} objects');
      members.verifiers = list;
    } else if (k === "$policy") {
      const written = parseWritten(v);
      // Its own text names the member at fault, which may hold the secret.
      if (typeof written === "string") {
        return invalid(
          '"$policy" needs read and takes write, delete and inherit: false; no list is empty',
        );
      }
      policy = written;
    } else if (k === "$owner") {
      if (typeof v !== "string") return invalid('"$owner" must be a string');
      owners.push(v);
    } else if (k === "version") return invalid('"version" is set by the server');
    else return invalid("the body takes only value, connectors, verifiers, $policy and $owner");
  }
  return {
    tooLarge: false,
    members,
    removes: [],
    removePolicy: false,
    owners,
    ...(policy ? { policy } : {}),
    ...(value === undefined ? {} : { value }),
  };
}
const UNREADABLE = "the body must be one JSON object with no member name repeated";
const bare = (path: string) => path.replace(/^\//, "");

function verifiers(v: Json): Json[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Json[] = [];
  for (const e of v) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) return undefined;
    const { route, owner, ...rest } = e as Record<string, Json>;
    if (typeof route !== "string" || typeof owner !== "string" || Object.keys(rest).length > 0) {
      return undefined;
    }
    out.push({ route: bare(route), owner });
  }
  return out;
}

// The secrets `p` may read, in name order. Records it may not read are passed over without a trace: the walk goes on to
// the next readable one, bounded by the request deadline, so a short page or a token never says that others exist.
async function page(ctx: ObjectsCtx, p: Principal, q: Listing): Promise<Response> {
  const root = `${KEY_ROOT}${q.prefix}`;
  let after: string | undefined;
  if (q.token !== "") {
    const last = await openToken(ctx, p, q);
    if (last === FAIL) return unavailable(ctx.dl);
    if (last === undefined) {
      return badParam(
        "pageToken",
        "pageToken is not one this server issued for this listing and caller",
      );
    }
    after = `${KEY_ROOT}${last}`;
  }
  const secrets: Record<string, Json>[] = [];
  for (;;) {
    const got = await guard(() => ctx.dl.gate((o) => ctx.store.scan?.(root, after, SCAN_PAGE, o)));
    if (got === FAIL || got === undefined) return unavailable(ctx.dl);
    for (const { path, object } of got.items) {
      const d = decide(object, p);
      if (!d) return unavailable(ctx.dl);
      after = path;
      if (!d.canRead) continue;
      if (secrets.length === q.size) {
        const token = await sealToken(ctx, p, q.prefix, secrets.at(-1)?.name as string);
        return token === FAIL ? unavailable(ctx.dl) : json({ secrets, nextPageToken: token });
      }
      secrets.push({
        name: path.slice(KEY_ROOT.length),
        ...shownSecret((object as Stored).members),
      });
    }
    if (!got.more) return json({ secrets });
    // A store that says more and returns nothing would loop.
    if (got.items.length === 0) return unavailable(ctx.dl);
  }
}
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

// A token is the last name of its page, which the caller could read, and a tag over it, the prefix and the caller. The
// tag's path is the bare root, which is no secret's key, so no entity tag is ever equal to one.
const tagFor = (ctx: ObjectsCtx, p: Principal, prefix: string, last: string) =>
  ctx.etag(KEY_ROOT, { prefix, last }, p.sub, null).then(
    (t) => t.slice(1, -1),
    () => FAIL,
  );
async function sealToken(ctx: ObjectsCtx, p: Principal, prefix: string, last: string) {
  const tag = await tagFor(ctx, p, prefix, last);
  // A secret's name is ASCII, so btoa takes it.
  return tag === FAIL
    ? FAIL
    : `${btoa(last).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.${tag as string}`;
}
async function openToken(ctx: ObjectsCtx, p: Principal, q: Listing) {
  const i = q.token.indexOf(".");
  let last: string;
  try {
    last = atob(q.token.slice(0, Math.max(0, i)).replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return undefined;
  }
  if (last === "" || !isSecretName(last, ctx.maxPathBytes)) return undefined;
  const tag = await tagFor(ctx, p, q.prefix, last);
  if (tag === FAIL) return FAIL;
  return tag === q.token.slice(i + 1) ? last : undefined;
}
