import { problem } from "./problem.ts";
import type { VerbHeader } from "./types.ts";

export type ObjectRoute =
  | { kind: "object"; path: string }
  // `pattern` has no leading slash; `prop` is the one /name after the verb, `extra` any segment after that.
  | { kind: "verb"; pattern: string; name: string; prop?: string; extra: boolean }
  | { kind: "second-verb" }
  | { kind: "invalid" }
  // `detail` names the cap, never the path.
  | { kind: "too-long"; detail: string };

// The grammar's refusals in their order (§grammar): invalid, too-long, then a second verb. Both the HTTP path and
// the MCP tools use it, so the order cannot drift.
export function grammarRefusal(r: ObjectRoute | null): Response | undefined {
  if (r?.kind === "invalid") return problem(400, "invalid-input");
  if (r?.kind === "too-long") return problem(400, "invalid-input", {}, { detail: r.detail });
  if (r?.kind === "second-verb") return problem(501, "unsupported-feature");
  return undefined;
}

// The verb name cap is fixed: a verb's index entry holds its name and pattern together.
export const MAX_NAME_BYTES = 256;

// A string over `max` code units is over it in bytes (a unit is at least one byte), and one of at most max/3
// units is under it (at most three), so only the span between needs the encoder and a hostile path costs no copy.
export const overBytes = (s: string, max: number) =>
  s.length > max || (s.length * 3 > max && new TextEncoder().encode(s).length > max);

// isWellFormed is ES2024; the target lib is ES2023, so the method is typed here.
export const wellFormed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed();

// Text a store can hold as a key: no U+0000 (Postgres text refuses it) and no lone surrogate (drivers replace it,
// so two keys could share a row). Every path, route and principal subject passes it before any store call.
export const storable = (s: string) => !s.includes("\0") && wellFormed(s);

const CHARACTER_RULE =
  "may hold no control, format or blank character, and no segment may start or end with a space";
export const NEW_PATH_DETAIL = `a new object's path ${CHARACTER_RULE}`;
export const NEW_ROUTE_DETAIL = `a verb's object path ${CHARACTER_RULE}`;

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/u;
const SELECTOR = /\p{Variation_Selector}/u;

// §Grammar, "Characters of a new path". Check the decoded object part only at creation or deployment:
// a stored name must still resolve. Iterate by code point, including supplementary selectors.
export function validNewPath(path: string): boolean {
  if (!HIDDEN.test(path)) return true;
  if (/(?:^|\/) | (?:\/|$)/.test(path)) return false;
  let previous = "";
  let offset = 0;
  for (const ch of path) {
    offset += ch.length;
    if (ch !== " " && HIDDEN.test(ch)) {
      const visible = previous.charCodeAt(0) > 0x7f && !HIDDEN.test(previous);
      if (ch === "\u200c" || ch === "\u200d") {
        // A preceding selector has already passed its own check.
        if (!visible && !SELECTOR.test(previous)) return false;
      } else if (SELECTOR.test(ch)) {
        const keycap = ch === "\ufe0f" && /[0-9#*]/.test(previous) && path[offset] === "\u20e3";
        if (!visible && !keycap) return false;
      } else return false;
    }
    previous = ch;
  }
  return true;
}

const pathDetail = (max: number) => `path is longer than ${max} bytes`;
const nameDetail = `verb name is longer than ${MAX_NAME_BYTES} bytes`;

// `rest` is the URL pathname after `<base>/act`, still percent-encoded. §grammar lets a server decode first
// and then split, which is what catches `a%2F..%2Fb`, `%40x` and `..:verb`, all verbatim in the raw target.
export function parseObjectPath(rest: string, max: number): ObjectRoute {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return { kind: "invalid" };
  }
  return splitObjectPath(decoded, max);
}

// The grammar over a path that is already in its final form: a facet tool names its path undecoded (ADR 0017
// section 5), so it enters here with no decoding step. `path` starts with `/`.
export function splitObjectPath(path: string, max: number): ObjectRoute {
  if (!storable(path)) return { kind: "invalid" };
  const segs = path.split("/").slice(1);
  let at = -1;
  let second = false;
  for (const [i, seg] of segs.entries()) {
    const name = seg.split(":", 1)[0] as string;
    if (seg === "" || seg.startsWith("@") || name === "." || name === "..") {
      return { kind: "invalid" };
    }
    if (seg.includes(":")) {
      if (at < 0) at = i;
      else second = true;
    }
  }
  if (at < 0) {
    const path = segs.join("/");
    return overBytes(path, max)
      ? { kind: "too-long", detail: pathDetail(max) }
      : { kind: "object", path: `/${path}` };
  }
  const seg = segs[at] as string;
  const c = seg.indexOf(":");
  const own = seg.slice(0, c);
  // An empty name binds the verb to the preceding object (l.526-528).
  const pattern = own === "" ? segs.slice(0, at) : [...segs.slice(0, at), own];
  const prop = segs[at + 1];
  const joined = pattern.join("/");
  const name = seg.slice(c + 1);
  if (overBytes(joined, max)) return { kind: "too-long", detail: pathDetail(max) };
  if (overBytes(name, MAX_NAME_BYTES)) return { kind: "too-long", detail: nameDetail };
  // The part after the verb is a path of its own, so it is capped before a second verb is answered.
  if (overBytes(segs.slice(at + 1).join("/"), max))
    return { kind: "too-long", detail: pathDetail(max) };
  if (second) return { kind: "second-verb" };
  return {
    kind: "verb",
    pattern: joined,
    name,
    ...(prop === undefined ? {} : { prop }),
    extra: segs.length > at + 2,
  };
}

// A secret's name, without a leading slash: a concrete object path of printable ASCII, so it means the same on every
// server and never needs decoding.
export function isSecretName(name: string, max: number): boolean {
  if (!/^[\x21-\x7e]+$/.test(name) || /[:?#%\\{}]/.test(name) || overBytes(name, max)) return false;
  return name.split("/").every((s) => s !== "" && s !== "." && s !== ".." && !s.startsWith("@"));
}

const NAME = /^[a-z][A-Za-z0-9]*$/;
// Accessor and lifecycle-hook names (§grammar). Hook names are never a verb name; the accessor names are one only
// with the `accessors` option on (see parseRoute).
const ACCESSOR_NAMES = "get|list|set|create|update|delete";
export const ACCESSOR = new RegExp(`^(?:${ACCESSOR_NAMES})$`);
// The kind each accessor name must be deployed as (ADR 0039 section 2).
export const ACCESSOR_KIND = {
  get: "function",
  list: "function",
  set: "action",
  create: "action",
  update: "action",
  delete: "action",
} as const;
export const RESERVED = new RegExp(`^(?:${ACCESSOR_NAMES}|on[A-Z].*)$`);
const HOOKS = /^on[A-Z].*$/;

// `tooLong` is the 400 detail for a pattern or name over its cap; the cap is checked before the grammar. With
// `accessors` the six accessor names are routes (ADR 0039); hook names stay refused either way.
export function parseRoute(
  raw: string,
  max: number,
  accessors = false,
): { pattern: string; name: string } | { tooLong: string } | undefined {
  if (!storable(raw)) return undefined;
  const route = raw.replace(/^\//, "");
  const i = route.lastIndexOf(":");
  if (i < 0) return undefined;
  let pattern = route.slice(0, i);
  // `a/:x` is `a:x` (ADR 0009 section 7); `a//:x` keeps its empty segment and fails below.
  if (pattern.length > 1 && pattern.endsWith("/") && !pattern.endsWith("//")) {
    pattern = pattern.slice(0, -1);
  }
  const name = route.slice(i + 1);
  if (overBytes(pattern, max)) return { tooLong: pathDetail(max) };
  if (overBytes(name, MAX_NAME_BYTES)) return { tooLong: nameDetail };
  if (!NAME.test(name) || (accessors ? HOOKS : RESERVED).test(name)) return undefined;
  for (const seg of pattern === "" ? [] : pattern.split("/")) {
    // Only the literal {id} is a wildcard.
    if (seg === "{id}") continue;
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith("@") || /[:{}]/.test(seg)) {
      return undefined;
    }
  }
  return { pattern, name };
}

// A route as a call names it: a concrete object path, so never the literal `{id}` (draft l.542-543).
export function concreteRoute(
  raw: string,
  max: number,
  accessors = false,
): { pattern: string; name: string } | undefined {
  const r = parseRoute(raw, max, accessors);
  return r && "pattern" in r && !r.pattern.split("/").includes("{id}") ? r : undefined;
}

// One spelling of a route as text, shared by deploy edges, run-time edge checks and the cycle check.
export const routeKey = (r: { pattern: string; name: string }) => `${r.pattern}:${r.name}`;

// A candidates answer from a store, copied and checked before any of it is used. Every entry must be an object with a
// string name and a string pattern, whatever its name: a dropped entry could hide the definition that wins and let a
// less specific one run. The header fields are read once each by property access, so a getter or a class instance
// (an ORM row) works and a getter cannot answer differently later. Throws on anything else; the callers turn that
// into their fail-closed answer.
export function checkedHeaders(heads: unknown): VerbHeader[] {
  if (!Array.isArray(heads)) throw new TypeError("candidates is not an array");
  const out: VerbHeader[] = [];
  for (const h of heads as unknown[]) {
    if (typeof h !== "object" || h === null)
      throw new TypeError("candidates entry is not an object");
    const o = h as Partial<VerbHeader>;
    const { pattern, name, declarations, owner, policy, codeBy, codeFullAuthority, version } = o;
    if (typeof name !== "string" || typeof pattern !== "string") {
      throw new TypeError("candidates entry has no string name and pattern");
    }
    out.push({
      pattern,
      name,
      declarations,
      owner,
      ...(policy === undefined ? {} : { policy }),
      // Who wrote the code: `shape` asks it as the call does (ADR 0052).
      ...(codeBy === undefined ? {} : { codeBy }),
      ...(codeFullAuthority === undefined ? {} : { codeFullAuthority }),
      version,
    } as VerbHeader);
  }
  return out;
}

// Definitions with their patterns split, in list order. No pattern is deeper than `deepest`, so a path that is looked up
// among them is split no further than that.
export type Split<T> = {
  readonly heads: readonly (readonly [T, readonly string[]])[];
  readonly deepest: number;
};
export function splitHeads<T extends { pattern: string }>(list: readonly T[]): Split<T> {
  let deepest = 0;
  const heads = list.map((h) => {
    const c = segsOf(h.pattern);
    if (c.length > deepest) deepest = c.length;
    return [h, c] as const;
  });
  return { heads, deepest };
}
export const segsOf = (pattern: string, max?: number): string[] =>
  pattern === "" ? [] : pattern.split("/", max);
// Whether a split pattern matches a path or a prefix of it.
export const matches = (c: readonly string[], segs: readonly string[]): boolean =>
  c.length <= segs.length && c.every((s, i) => s === "{id}" || s === segs[i]);

// The definition for a verb on a concrete path: the deepest pattern that matches, the more literal one on a tie
// (draft l.758-787). It reads no object and ignores policy, so the caller never steers which code runs.
export function bestOf<T>({ heads }: Split<T>, segs: readonly string[]): T | undefined {
  let best: T | undefined;
  let bs: readonly string[] = [];
  for (const [h, c] of heads) {
    if ((best && c.length < bs.length) || !matches(c, segs)) continue;
    // Both match the same path, so where they differ one is the literal and the other `{id}`.
    const i = best && c.length === bs.length ? c.findIndex((s, j) => s !== bs[j]) : -1;
    if (!best || c.length > bs.length || (i >= 0 && c[i] !== "{id}")) {
      best = h;
      bs = c;
    }
  }
  return best;
}
const bestAt = <T>(s: Split<T>, pattern: string): T | undefined =>
  s.heads.length === 0 ? undefined : bestOf(s, segsOf(pattern, s.deepest));

// One pass: each same-name pattern is split once and the path once, so the cost is linear in their total size.
export function bestHead<T extends { pattern: string; name: string }>(
  heads: readonly T[],
  pattern: string,
  name: string,
): T | undefined {
  const named: T[] = [];
  for (const h of heads) if (h.name === name) named.push(h);
  return bestAt(splitHeads(named), pattern);
}

function grouped<T extends { name: string }>(heads: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const h of heads) {
    const { name } = h;
    const l = out.get(name);
    if (l) l.push(h);
    else out.set(name, [h]);
  }
  return out;
}

// `bestHead` for several lookups in one list. The names are read once, at the first lookup, and the patterns of a name are
// split at the first lookup of that name.
export function headFinder<T extends { pattern: string; name: string }>(
  heads: readonly T[],
): (pattern: string, name: string) => T | undefined {
  let byName: Map<string, T[]> | undefined;
  const split = new Map<string, Split<T>>();
  return (pattern, name) => {
    let s = split.get(name);
    if (!s) {
      byName ??= grouped(heads);
      s = splitHeads(byName.get(name) ?? []);
      split.set(name, s);
    }
    return bestAt(s, pattern);
  };
}

// A route comes from a caller or a store, so a log line must not carry its control or non-ASCII bytes: each byte
// outside 0x21-0x7E, and `%`, is percent-encoded. TextEncoder turns a lone surrogate into U+FFFD, so this never throws.
export const logSafe = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) =>
    b > 0x20 && b < 0x7f && b !== 0x25
      ? String.fromCharCode(b)
      : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
