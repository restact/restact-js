import type { VerbHeader } from "./types.ts";

export type ObjectRoute =
  | { kind: "object"; path: string }
  // `pattern` has no leading slash; `prop` is the one /name after the verb, `extra` any segment after that.
  | { kind: "verb"; pattern: string; name: string; prop?: string; extra: boolean }
  | { kind: "second-verb" }
  | { kind: "invalid" };

// `rest` is the URL pathname after `<base>/v1`, still percent-encoded. §grammar lets a server decode first
// and then split, which is what catches `a%2F..%2Fb`, `%40x` and `..:verb`, all verbatim in the raw target.
export function parseObjectPath(rest: string): ObjectRoute {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return { kind: "invalid" };
  }
  const segs = decoded.split("/").slice(1);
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
  if (at < 0) return { kind: "object", path: `/${segs.join("/")}` };
  if (second) return { kind: "second-verb" };
  const seg = segs[at] as string;
  const c = seg.indexOf(":");
  const own = seg.slice(0, c);
  // An empty name binds the verb to the preceding object (l.526-528).
  const pattern = own === "" ? segs.slice(0, at) : [...segs.slice(0, at), own];
  const prop = segs[at + 1];
  return {
    kind: "verb",
    pattern: pattern.join("/"),
    name: seg.slice(c + 1),
    ...(prop === undefined ? {} : { prop }),
    extra: segs.length > at + 2,
  };
}

const NAME = /^[a-z][A-Za-z0-9]*$/;
// Accessor and lifecycle-hook names (§grammar). The core serves neither, so no verb may take one.
const RESERVED = /^(?:get|list|set|create|update|delete|on[A-Z].*)$/;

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

// A route as a call names it: a concrete object path, so never the literal `{id}` (draft l.542-543).
export function concreteRoute(raw: string): { pattern: string; name: string } | undefined {
  const r = parseRoute(raw);
  return r && !r.pattern.split("/").includes("{id}") ? r : undefined;
}

// One spelling of a route as text, shared by deploy edges, run-time edge checks and the cycle check.
export const routeKey = (r: { pattern: string; name: string }) => `${r.pattern}:${r.name}`;

// The definition for a verb on a concrete path: the deepest pattern that matches, the more literal one on a tie
// (draft l.758-787). It reads no object and ignores policy, so the caller never steers which code runs.
export function bestHead(
  heads: readonly VerbHeader[],
  pattern: string,
  name: string,
): VerbHeader | undefined {
  const segs = pattern === "" ? [] : pattern.split("/");
  let best: VerbHeader | undefined;
  let bs: string[] = [];
  // No pattern is deeper than the deepest one stored, so a long path costs no more than that depth.
  let deepest = 0;
  for (const h of heads) {
    if (h.name === name)
      deepest = Math.max(deepest, h.pattern === "" ? 0 : h.pattern.split("/").length);
  }
  for (let k = Math.min(segs.length, deepest); k >= 0 && !best; k--) {
    for (const h of heads) {
      if (h.name !== name) continue;
      const c = h.pattern === "" ? [] : h.pattern.split("/");
      if (c.length !== k || !c.every((s, i) => s === "{id}" || s === segs[i])) {
        continue;
      }
      // Both match the same path, so where they differ one is the literal and the other `{id}`.
      const i = best ? c.findIndex((s, j) => s !== bs[j]) : -1;
      if (!best || (i >= 0 && c[i] !== "{id}")) {
        best = h;
        bs = c;
      }
    }
  }
  return best;
}
