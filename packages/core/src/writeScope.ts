// The per-request write scope (Restact-Write-Scope): a strict subset of an RFC 9651 List of sf-strings, or the token
// `none`. The scan is linear and stops at the 17th member, so a hostile value costs a bounded amount of work.
import { splitObjectPath } from "./path.ts";

export const WRITE_SCOPE_HEADER = "restact-write-scope";
export const MAX_SCOPE_MEMBERS = 16;

// `paths` are decoded and start with `/`, the storage-key form both enforcement sites compare in. `echo` is the
// text the response carries: each member as received without a leading `/`, or `none`.
export type ParsedScope = { readonly paths: readonly string[]; readonly echo: string };
// `by` is the scoping caller's subject, null when anonymous; a verb that runs as another principal is refused under it.
export type WriteScope = ParsedScope & { readonly by: string | null };

// Fixed details name no member, so a refusal says nothing about any stored path.
export const SCOPE_DETAIL = {
  value: "Restact-Write-Scope is not a list of 1 to 16 object paths or the token none",
  many: "Restact-Write-Scope names more than 16 paths",
  member: "a Restact-Write-Scope member is not an object path a client can address",
  route: "this request does not take Restact-Write-Scope",
  outside: "the write is outside this request's write scope",
  mcpTool: "this tool does not take Restact-Write-Scope",
  mcpMessage: "only a tools/call of call_function or call_action takes Restact-Write-Scope",
} as const;

export type ScopeRead = { scope: ParsedScope } | { detail: string };

// A member as received: unreserved and sub-delim characters, `@`, `/`, and `%` only before two hex digits. That
// refuses a quote, a backslash, a space, a brace, a colon and a stray `%`.
const MEMBER_CHARS = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=@/]|%[0-9A-Fa-f]{2})*$/;

const sp = (c: string | undefined) => c === " " || c === "\t";

// `value` is non-null: the caller handles an absent field.
export function readWriteScope(value: string, maxPathBytes: number): ScopeRead {
  let i = 0;
  while (value[i] === " ") i++;
  if (i === value.length) return { detail: SCOPE_DETAIL.value };
  if (value[i] !== '"') {
    // Tokens are case-sensitive, and `none` takes no parameter and no company.
    let end = value.length;
    while (end > i && value[end - 1] === " ") end--;
    return value.slice(i, end) === "none"
      ? { scope: { paths: [], echo: "none" } }
      : { detail: SCOPE_DETAIL.value };
  }
  const raw: string[] = [];
  for (;;) {
    if (raw.length === MAX_SCOPE_MEMBERS) return { detail: SCOPE_DETAIL.many };
    // An sf-string: bytes 0x20 to 0x7E, the escapes \" and \\ only.
    let s = "";
    i++;
    for (;;) {
      const c = value[i];
      if (c === undefined) return { detail: SCOPE_DETAIL.value };
      const code = c.charCodeAt(0);
      if (code < 0x20 || code > 0x7e) return { detail: SCOPE_DETAIL.value };
      i++;
      if (c === '"') break;
      if (c === "\\") {
        const n = value[i];
        if (n !== '"' && n !== "\\") return { detail: SCOPE_DETAIL.value };
        s += n;
        i++;
      } else s += c;
    }
    // A member is a name, not a URL: one leading `/` is read as absent, before any check, and is never echoed.
    raw.push(s.startsWith("/") ? s.slice(1) : s);
    while (sp(value[i])) i++;
    if (i === value.length) break;
    if (value[i] !== ",") return { detail: SCOPE_DETAIL.value };
    i++;
    while (sp(value[i])) i++;
    if (value[i] !== '"') return { detail: SCOPE_DETAIL.value };
  }
  const paths: string[] = [];
  for (const m of raw) {
    const p = memberPath(m, maxPathBytes);
    if (p === undefined) return { detail: SCOPE_DETAIL.member };
    paths.push(p);
  }
  return { scope: { paths, echo: raw.map((m) => `"${m}"`).join(", ") } };
}

// Decode once, then split as the data plane does, so a member names exactly the object `<base>/act/<member>` names.
// `*` and braces never address an object: a verb target pattern uses them.
function memberPath(m: string, maxPathBytes: number): string | undefined {
  if (!MEMBER_CHARS.test(m)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(m);
  } catch {
    return undefined;
  }
  if (/[*{}]/.test(decoded)) return undefined;
  const r = splitObjectPath(`/${decoded}`, maxPathBytes);
  // `/modules` is the deploy endpoint, not an object a client can address.
  if (r.kind !== "object" || r.path === "/modules") return undefined;
  return r.path;
}

// Inside means equal to a member or below it; the no-writes scope holds nothing. Undefined is no scope.
export function inScope(scope: ParsedScope | undefined, path: string): boolean {
  if (scope === undefined) return true;
  return scope.paths.some((m) => path === m || path.startsWith(`${m}/`));
}

// The one place the field and its Vary entry are set or removed, so a scoped answer always carries both and an
// unscoped one carries neither, whatever route produced it. Headers change in place, since a rebuilt Response
// loses the adapter's fast path for a buffered body.
export function applyScope(res: Response, text: string | null): Response {
  if (text === null && !res.headers.has(WRITE_SCOPE_HEADER)) return res;
  const headers = res.headers;
  headers.delete(WRITE_SCOPE_HEADER);
  if (text === null) return res;
  headers.set(WRITE_SCOPE_HEADER, text);
  const vary = headers.get("vary");
  const listed = vary === null ? [] : vary.split(",").map((t) => t.trim().toLowerCase());
  if (!listed.includes("*") && !listed.includes(WRITE_SCOPE_HEADER)) {
    headers.set(
      "vary",
      vary === null || vary.trim() === "" ? "Restact-Write-Scope" : `${vary}, Restact-Write-Scope`,
    );
  }
  return res;
}
