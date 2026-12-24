// ADR 0011 section 6: the pure response rules of the HTTP Verbs draft. Every input here comes from a verb (or a
// caller through it), so each rule fails closed, and no detail repeats a value, only the rule and the field name.

import { MEDIA_TYPE } from "./objects.ts";
import { ACCESSOR } from "./path.ts";
import type { CoreOptions } from "./types.ts";

export type Kind = "function" | "action";
export const GRANTS = ["none", "same-origin", "listed-origins"] as const;
export type Grant = (typeof GRANTS)[number];
export type Checked<T> = { ok: true; value: T } | { ok: false; detail: string };
// What a rule needs to know of the verb: its kind, its redirect grant and the operator's listed origins.
export type Ctx = { kind: Kind; grant: Grant; origins: readonly string[] };

const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const no = (detail: string): Checked<never> => ({ ok: false, detail });
const bytes = (s: string) => new TextEncoder().encode(s).length;

const FN_STATUS = [200, 204, 400, 403, 404, 409, 410, 415, 422];
const ACT_STATUS = [200, 201, 202, 204, 400, 403, 404, 409, 410, 415, 422];

// H§http-status: why each group of statuses is refused.
const REFUSED: [RegExp, string][] = [
  [/^1\d\d$/, "a 1xx may switch the connection to a tunnel, past every later check"],
  [/^40[17]$/, "a 401 or 407 is a challenge the server did not issue"],
  [/^(408|421|425)$/, "clients repeat the request on their own, which repeats an action"],
  [/^(429|5\d\d)$/, "a 429 or 5xx claims the server's own quota or failure"],
  [/^(304|412)$/, "a 304 or 412 answers a precondition the server evaluates"],
  [
    /^(301|307|308)$/,
    "a 301, 307 or 308 is cached beyond the verb's life or repeats the method and body",
  ],
  [/^(206|416)$/, "a range response the server did not evaluate"],
];

// H§http-status: the status a verb may set, per kind and grant.
// An accessor name narrows it (H l.450-452): no 3xx, 201 only from create, 204 only from create, update, set and delete.
export function checkStatus(
  kind: Kind,
  grant: Grant,
  status: number,
  name?: string,
): Checked<number> {
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return no("status: not an integer from 100 to 599");
  }
  if (name !== undefined && ACCESSOR.test(name)) {
    if (status >= 300 && status < 400) return no(`status: an accessor never answers a 3xx`);
    if (status === 201 && name !== "create") return no("status: only create may answer 201");
    if (status === 204 && !["create", "update", "set", "delete"].includes(name)) {
      return no(`status: ${name} may not answer 204`);
    }
  }
  const own = kind === "function" ? 302 : 303;
  const other = kind === "function" ? 303 : 302;
  if (status === other)
    return no(`status: ${other} is not allowed from a ${kind}, which uses ${own}`);
  if (status === own) {
    return grant === "none" ? no(`status: ${own} needs a redirect grant`) : ok(status);
  }
  if ((kind === "function" ? FN_STATUS : ACT_STATUS).includes(status)) return ok(status);
  return no(
    `status: ${REFUSED.find(([re]) => re.test(String(status)))?.[1] ?? "not one a verb may set"}`,
  );
}

const ALLOWED = ["content-disposition", "cache-control", "content-language", "location"];
const CANON: Record<string, string> = {
  "content-disposition": "Content-Disposition",
  "cache-control": "Cache-Control",
  "content-language": "Content-Language",
  location: "Location",
};
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// A field name is shown as given when it is a short token; a verb's other names are not echoed.
export const label = (name: string) =>
  name.length <= 64 && TOKEN.test(name) ? name : "(invalid name)";
// Visible ASCII, space and tab: no CR, LF, NUL, DEL or byte over 0x7E, so no folding or injection.
export const VALUE = /^[\t\x20-\x7e]*$/;

// H§http-headers: one response field a verb sets; the value is what the server sends, rebuilt where the draft says.
// Location is only byte-checked here: its rules need the status, so the caller runs checkLocation on it.
export function checkHeader(
  ctx: Ctx,
  name: string,
  value: string,
): Checked<{ name: string; value: string }> {
  const key = String(name).toLowerCase();
  if (!ALLOWED.includes(key)) return no(`header ${label(String(name))}: field not allowed`);
  const f = label(CANON[key] ?? key);
  if (typeof value !== "string" || !VALUE.test(value)) {
    return no(
      `response field ${f}: a value byte is outside visible ASCII, space and tab (rule http-headers)`,
    );
  }
  const r =
    key === "content-disposition"
      ? contentDisposition(value, f)
      : key === "cache-control"
        ? cacheControl(ctx.kind, value, f)
        : key === "content-language"
          ? language(value, f)
          : ok(value);
  return r.ok ? ok({ name: CANON[key] as string, value: r.value }) : r;
}

// Splits on ";" outside quotes; a malformed quote or escape returns undefined.
function params(s: string): string[] | undefined {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (q && c === "\\") {
      cur += c + (s[++i] ?? "");
    } else {
      if (c === '"') q = !q;
      if (c === ";" && !q) {
        out.push(cur);
        cur = "";
      } else cur += c;
    }
  }
  if (q) return undefined;
  out.push(cur);
  return out;
}

function unquote(v: string): string | undefined {
  if (!v.startsWith('"')) return TOKEN.test(v) ? v : undefined;
  if (v.length < 2 || !v.endsWith('"')) return undefined;
  let out = "";
  for (let i = 1; i < v.length - 1; i++) {
    const c = v[i] as string;
    if (c === "\\") out += v[++i] ?? "";
    else if (c === '"') return undefined;
    else out += c;
  }
  return out;
}

function pctDecode(v: string): string | undefined {
  // RFC 8187: UTF-8, optional language, then attr-chars and %HH only.
  const m = /^utf-8'[A-Za-z0-9-]*'((?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-Fa-f]{2})*)$/i.exec(v);
  if (!m) return undefined;
  const hex = (m[1] as string).split(/(%[0-9A-Fa-f]{2})/);
  const b: number[] = [];
  for (const p of hex) {
    if (p.startsWith("%")) b.push(Number.parseInt(p.slice(1), 16));
    else for (const c of p) b.push(c.charCodeAt(0));
  }
  try {
    // ignoreBOM keeps a leading U+FEFF, so the file-name check sees it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(b));
  } catch {
    return undefined;
  }
}

const attr = (s: string) =>
  [...new TextEncoder().encode(s)]
    .map((b) =>
      /[A-Za-z0-9!#$&+\-.^_`|~]/.test(String.fromCharCode(b))
        ? String.fromCharCode(b)
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .join("");

// The decoded name in a `filename*` the server sends, read by the decoder that accepted the verb's.
export function encodedName(sent: string): string | undefined {
  const m = /^(?:inline|attachment); filename\*=(.*)$/.exec(sent);
  return m ? pctDecode(m[1] as string) : undefined;
}

function contentDisposition(value: string, f: string): Checked<string> {
  const bad = (why: string) => no(`response field ${f}: ${why} (rule http-headers)`);
  const parts = params(value);
  if (!parts) return bad("malformed quoted string");
  const type = (parts[0] as string).trim().toLowerCase();
  if (type !== "inline" && type !== "attachment") return bad("type is not inline or attachment");
  let plain: string | undefined;
  let star: string | undefined;
  for (const raw of parts.slice(1)) {
    const eq = raw.indexOf("=");
    if (eq < 0) return bad("a parameter has no value");
    const k = raw.slice(0, eq).trim().toLowerCase();
    const v = raw.slice(eq + 1).trim();
    if (k === "filename") {
      if (plain !== undefined) return bad("filename repeated");
      const u = unquote(v);
      if (u === undefined) return bad("filename is malformed");
      plain = u;
    } else if (k === "filename*") {
      if (star !== undefined) return bad("filename* repeated");
      const u = pctDecode(v);
      if (u === undefined) return bad("filename* is not RFC 8187 UTF-8");
      star = u;
    } else return bad("only filename and filename* are allowed");
  }
  // restact#134: Cc, Cf, Cn, Co, Zl, Zp, and every Zs but U+0020, so a name cannot hide or reorder what it shows.
  // Both names are checked, though only one is sent.
  const refused = (n: string | undefined) =>
    n !== undefined &&
    (bytes(n) > 255 || /[/\\"%\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zl}\p{Zp}]|[^\P{Zs} ]/u.test(n));
  if (refused(star) || refused(plain)) {
    return bad(
      'file name is over 255 bytes, or holds / \\ " %, ' +
        "a control or format character, or a space other than U+0020",
    );
  }
  // N13: an empty name is dropped, as restactd does, until restact/restact answers whether to refuse it.
  const name = star || plain || undefined;
  if (name === undefined) return ok(type);
  return ok(
    /^[\x20-\x7e]+$/.test(name)
      ? `${type}; filename="${name}"`
      : `${type}; filename*=UTF-8''${attr(name)}`,
  );
}

function cacheControl(kind: Kind, value: string, f: string): Checked<string> {
  const d = value.split(",").map((x) => x.trim().toLowerCase());
  if (kind !== "function" || !d.every((x) => x === "no-store" || x === "must-revalidate")) {
    return no(
      `response field ${f}: only a function may set it, and only no-store and must-revalidate (rule http-headers)`,
    );
  }
  return ok(d.join(", "));
}

function language(value: string, f: string): Checked<string> {
  const tags = value.split(",").map((x) => x.trim());
  if (!tags.every((t) => /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(t))) {
    return no(`response field ${f}: not a list of language tags (rule http-headers)`);
  }
  return ok(tags.join(", "));
}

// H§http-headers: the names and values set total at most 8192 bytes.
export function checkTotal(entries: readonly (readonly [string, string])[]): Checked<true> {
  const n = entries.reduce((a, [k, v]) => a + bytes(k) + bytes(v), 0);
  return n > 8192
    ? no("response fields: names and values total over 8192 bytes (rule http-headers)")
    : ok(true);
}

const ORIGIN = "https://origin.invalid";
const PCHAR = "A-Za-z0-9\\-._~!$&'()*+,;=:@";
const PATH = new RegExp(`^(?:/(?:[${PCHAR}]|%[0-9A-Fa-f]{2})*)+$`);
const TAIL = new RegExp(`^(?:[${PCHAR}/?]|%[0-9A-Fa-f]{2})*$`);

// A URL path with what it cannot carry percent-encoded; `:` and `/` stay, so it reads as the route does.
export const encodePath = (path: string) =>
  path.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@/]/gu, encodeURIComponent);

// Whether an accepted Location value is a relative reference, which is sent longer than the verb wrote it.
export const isRelative = (value: string) => !value.startsWith("/") && !/^https:\/\//i.test(value);

// The characters of a reference's path, as `path` judges them, then of its query and fragment.
function reference(value: string, path: (p: string) => boolean): boolean {
  const hash = value.indexOf("#");
  const front = hash < 0 ? value : value.slice(0, hash);
  const q = front.indexOf("?");
  return (
    path(q < 0 ? front : front.slice(0, q)) &&
    TAIL.test(q < 0 ? "" : front.slice(q + 1)) &&
    (hash < 0 || TAIL.test(value.slice(hash + 1)))
  );
}

// H§http-location: `status` decides which forms the grant admits (201, 302, 303), and a relative reference is resolved
// against `base`, the request's path and query under the public prefix.
export function checkLocation(
  value: string,
  o: { grant: Grant; origins: readonly string[]; status: number; base: string },
): Checked<string> {
  const bad = (why: string) => no(`Location: ${why} (rule http-location)`);
  if (![201, 302, 303].includes(o.status)) return bad("only a 201, 302 or 303 carries it");
  if (typeof value !== "string" || bytes(value) > 2048) return bad("over 2048 bytes");
  if (!/^[\x21-\x7e]+$/.test(value) || value.includes("\\") || /%(?:2f|5c)/i.test(value)) {
    return bad("holds a space, control or non-ASCII character, a backslash, %2F or %5C");
  }
  const redirect = o.status !== 201;
  const local = value.startsWith("/");
  // A ":" in the first segment is a scheme to a URL parser, so such a value is no relative reference.
  if (local || !/^[^/?#]*:/.test(value)) {
    if (local && value[1] === "/") return bad("begins with two slashes");
    if (redirect && o.grant === "none") return bad("a redirect needs a grant");
    if (!reference(value, (p) => (local ? PATH : TAIL).test(p))) return bad("not a path");
    let u: URL;
    try {
      // The base is appended, never resolved, so it cannot name another origin.
      u = new URL(value, local ? ORIGIN : ORIGIN + o.base);
    } catch {
      return bad("not a path");
    }
    const sent = u.pathname + u.search + u.hash;
    if (u.origin !== ORIGIN || sent.startsWith("//"))
      return bad("resolves off the server's origin");
    // A relative reference is bounded as written: the request's own path and query never refuse it.
    return local && bytes(sent) > 2048 ? bad("over 2048 bytes") : ok(sent);
  }
  if (o.grant !== "listed-origins" || !/^https:\/\//i.test(value)) {
    return bad(
      'an absolute URL is https:// and needs the listed-origins grant; a relative reference with ":" ' +
        'in its first segment begins with "./"',
    );
  }
  if (!/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value))
    return bad("not an https URL without userinfo");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return bad("not an https URL");
  }
  if (u.protocol !== "https:" || u.username || u.password)
    return bad("not an https URL without userinfo");
  if (!o.origins.includes(u.origin)) return bad("origin is not listed");
  // The authority is checked; the rest follows form 1's text rules, on the value as given.
  const rest = value.slice(value.indexOf("/", 8) < 0 ? value.length : value.indexOf("/", 8));
  if (!reference(rest, (p) => p === "" || PATH.test(p))) return bad("not a path");
  return bytes(u.href) > 2048 ? bad("over 2048 bytes") : ok(u.href);
}

const essence = (t: string) => (t.split(";", 1)[0] as string).trim().toLowerCase();

// H§http-content-type: one media type whose essence is the essence of a declared type.
export function checkContentType(value: string, declared: readonly string[]): Checked<string> {
  const bad = (why: string) => no(`Content-Type: ${why} (rule http-content-type)`);
  if (typeof value !== "string" || !VALUE.test(value)) return bad("not a legal header value");
  if (!MEDIA_TYPE.test(value)) return bad("not exactly one media type");
  const e = essence(value);
  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/.test(e))
    return bad("not a media type");
  return declared.some((d) => essence(d) === e) ? ok(value) : bad("not a declared type");
}

// H§http-status and H§http-headers: the rules that need more than one part. `fields` is keyed by lowercase name.
export function checkResponse(r: {
  status: number;
  fields: Readonly<Record<string, string>>;
  bodyLength: number;
}): Checked<true> {
  if (r.status === 204 && r.bodyLength > 0)
    return no("status: a 204 has an empty body (rule http-status)");
  const has = Object.hasOwn(r.fields, "location");
  const redirect = r.status === 302 || r.status === 303;
  if (has && !(r.status === 201 || redirect)) {
    return no("Location: only a 201, 302 or 303 carries it (rule http-location)");
  }
  if (redirect && !has) return no("Location: a 302 or 303 needs one (rule http-location)");
  return ok(true);
}

// H§http-reference-defaults: the request headers a verb may read unless the operator narrows or widens the list.
const DEFAULT_CEILING = [
  "accept",
  "accept-language",
  "content-type",
  "x-hub-signature-256",
  "x-github-event",
  "x-github-delivery",
  "x-github-hook-id",
  "stripe-signature",
  "x-slack-signature",
  "x-slack-request-timestamp",
  "x-slack-retry-num",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
];
// H§http-request: the protocol's categories (credentials, proxy-injected token fields, connection-specific fields of
// RFC 9110 7.6.1) plus idempotency-key and restact-write-scope, which restact-js adds itself (ADRs 0029, 0035).
const DENY = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "x-forwarded-access-token",
  "x-auth-request-access-token",
  "x-pomerium-jwt-assertion",
  "cf-access-jwt-assertion",
  "x-amzn-oidc-accesstoken",
  "x-amzn-oidc-data",
  "x-goog-iap-jwt-assertion",
  "x-ms-token-aad-access-token",
  "x-forwarded-client-cert",
  "x-client-cert",
  "connection",
  "proxy-connection",
  "keep-alive",
  "te",
  "transfer-encoding",
  "upgrade",
  "idempotency-key",
  "restact-write-scope",
]);

export type HttpVerbsOptions = NonNullable<CoreOptions["httpVerbs"]>;
// `denied` is the fixed deny and the provider's identity fields, so an entry can tell a name that left the ceiling from
// one that may never be read.
export type HttpConfig = {
  ceiling: readonly string[];
  origins: readonly string[];
  denied: ReadonlySet<string>;
};

// ADR 0011 section 2: the request-header ceiling and the redirect origins, or a TypeError so the server will not start.
export function checkHttpVerbs(o: HttpVerbsOptions, identityFields: readonly string[]): HttpConfig {
  if (typeof o !== "object" || o === null)
    throw new TypeError("createCore: httpVerbs must be an object");
  const list = (v: unknown, what: string): readonly unknown[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new TypeError(`createCore: httpVerbs.${what} must be an array`);
    return v;
  };
  const identity = new Set(identityFields.map((f) => f.toLowerCase()));
  const extra = list(o.requestHeaders, "requestHeaders").map((n) => {
    const k = typeof n === "string" && TOKEN.test(n) && !n.includes("*") ? n.toLowerCase() : "";
    if (!k)
      throw new TypeError(
        "createCore: httpVerbs.requestHeaders entries must be header field names",
      );
    if (DENY.has(k) || identity.has(k)) {
      throw new TypeError(
        "createCore: httpVerbs.requestHeaders names a field a verb may never read",
      );
    }
    return k;
  });
  // A default the provider reads identity from leaves the ceiling quietly (H§http-request).
  const base = DEFAULT_CEILING.filter((n) => !DENY.has(n) && !identity.has(n));
  const origins = list(o.redirectOrigins, "redirectOrigins").map((v) => {
    let canon: string | undefined;
    try {
      canon = new URL(v as string).origin;
    } catch {}
    if (typeof v !== "string" || !v.startsWith("https://") || v.includes("*") || canon !== v) {
      throw new TypeError("createCore: httpVerbs.redirectOrigins entries must be https origins");
    }
    return v;
  });
  return {
    ceiling: [...new Set([...base, ...extra])].sort(),
    origins,
    denied: new Set([...DENY, ...identity]),
  };
}

// A header field name or token in the RFC 9110 sense; exported for the deploy parameter checks.
export const isToken = (s: string) => TOKEN.test(s);
