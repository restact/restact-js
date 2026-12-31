// Declared data properties (ADR 0018): validation of the host's list and which declarations apply to a name.
import { norm, tooDeep } from "./json.ts";
import { bestOf, matches, overBytes, parseRoute, segsOf, splitHeads } from "./path.ts";
import { admits, isPlain, type Matcher, parseAcl } from "./policy.ts";
import type { Json, Principal } from "./types.ts";

export type Decl = {
  pattern: string;
  name: string;
  scope: "instance" | "shared";
  final: boolean;
  inherit: boolean;
  default?: Json;
  read: Matcher[];
  write: Matcher[];
  // The principal that declared it, for a source other than host configuration (none yet); host ones have none.
  owner?: string;
};

// Every declaration of one name that applies to a path, as one rule: `read` and `write` hold one list for each, and all
// of them must admit the caller. The most specific declaration gives the rest, and any of them makes it `final`.
export type Rule = Omit<Decl, "read" | "write" | "owner"> & {
  read: Matcher[][];
  write: Matcher[][];
};

export type Props = {
  // The rule in effect for each declared name on a concrete object path (`/a/b`).
  at(path: string): Map<string, Rule>;
};

export const admitsAll = (lists: Matcher[][], p: Principal, owner: string | null) =>
  lists.every((l) => admits(l, p, owner));

const MEMBERS = new Set(["pattern", "name", "scope", "final", "inherit", "default", "type", "acl"]);

// A value JSON carries as it is: `JSON.stringify` drops a function, symbol or undefined member and throws on a bigint.
const jsonOnly = (v: unknown): boolean =>
  v === null ||
  typeof v === "string" ||
  typeof v === "number" ||
  typeof v === "boolean" ||
  (Array.isArray(v) ? v.every(jsonOnly) : isPlain(v) && Object.values(v).every(jsonOnly));

export function parseDecls(
  raw: unknown,
  maxPathBytes: number,
  maxNameBytes: number,
): { decls: readonly Decl[]; pairs: readonly Pair[] } {
  if (raw === undefined) return { decls: [], pairs: [] };
  if (!Array.isArray(raw)) throw new TypeError("createCore: dataProperties must be an array");
  const seen = new Set<string>();
  const out = raw.map((e: unknown, i): Decl => {
    const bad = (why: string): never => {
      throw new TypeError(`createCore: dataProperties[${i}] ${why}`);
    };
    if (!isPlain(e)) return bad("must be an object");
    if (Object.keys(e).some((k) => !MEMBERS.has(k)))
      return bad("has a member a declaration does not carry");
    const { pattern, name, scope = "instance", final = false, inherit = false, type } = e;
    if (
      typeof pattern !== "string" ||
      pattern.startsWith("/") ||
      pattern.endsWith("/") ||
      !("pattern" in (parseRoute(`${pattern}:x`, maxPathBytes) ?? {}))
    ) {
      return bad("has a pattern the verb grammar refuses");
    }
    if (
      typeof name !== "string" ||
      name === "" ||
      /^[$@]/.test(name) ||
      overBytes(name, maxNameBytes)
    ) {
      return bad("has an invalid name");
    }
    try {
      norm(name);
    } catch {
      return bad("has an invalid name");
    }
    if (scope !== "instance" && scope !== "shared") return bad("has an unknown scope");
    if (typeof final !== "boolean" || typeof inherit !== "boolean") {
      return bad("needs boolean final and inherit");
    }
    if (inherit && scope === "shared") return bad("cannot inherit on a shared declaration");
    if (type !== undefined && typeof type !== "string") {
      return bad("has a type that is not a string");
    }
    let dflt: Json;
    if (e.default !== undefined) {
      if (e.default === null || !inherit) return bad("has a default it can never serve");
      try {
        if (!jsonOnly(e.default)) throw new TypeError("not JSON");
        dflt = norm(e.default);
        if (tooDeep(JSON.stringify(dflt))) throw new RangeError("depth");
      } catch {
        return bad("has a default that is not a valid value");
      }
    }
    const acl = parseAcl(e.acl);
    if (!acl) return bad("has an acl the object-policy parser refuses");
    const key = JSON.stringify([pattern, name]);
    if (seen.has(key)) return bad("repeats an earlier pattern and name");
    seen.add(key);
    return Object.freeze({
      pattern,
      name,
      scope,
      final,
      inherit,
      ...(dflt === undefined ? {} : { default: dflt }),
      ...acl,
    });
  });
  const pairs = overlaps(out);
  for (const [i, j] of pairs) {
    if (out[i]?.scope === "shared" || out[j]?.scope === "shared") {
      throw new TypeError(
        `createCore: dataProperties[${j}] declares the name of entry ${i} for an object both match, and one of them is shared`,
      );
    }
  }
  return { decls: Object.freeze(out), pairs };
}

// The indexes of two entries that declare one name for the same object at one level, the lower one first.
export type Pair = readonly [number, number];

function overlaps(decls: readonly Decl[]): Pair[] {
  // Only entries with one name and one number of segments are compared; the root pattern has none.
  const levels = new Map<string, [number, string[]][]>();
  const out: Pair[] = [];
  for (const [j, d] of decls.entries()) {
    const segs = d.pattern === "" ? [] : d.pattern.split("/");
    const key = `${segs.length}:${d.name}`;
    const level = levels.get(key) ?? [];
    levels.set(key, level);
    for (const [i, o] of level) {
      if (o.every((s, k) => s === segs[k] || s === "{id}" || segs[k] === "{id}")) out.push([i, j]);
    }
    level.push([j, segs]);
  }
  return out;
}

const ruleOf = (d: Decl, all: readonly Decl[]): Rule => {
  const { owner: _, ...rest } = d;
  return {
    ...rest,
    final: all.some((o) => o.final),
    read: all.map((o) => o.read),
    write: all.map((o) => o.write),
  };
};

export function makeProps(decls: readonly Decl[], pairs: readonly Pair[]): Props {
  const byName = new Map<string, Decl[]>();
  for (const d of decls) {
    const l = byName.get(d.name);
    if (l) l.push(d);
    else byName.set(d.name, [d]);
  }
  // Built once: `at` runs for every object and query row, and most entries have nothing beside them. The declarations
  // never change, so their patterns are split here; nothing of a path is kept.
  const split = [...byName].map(([n, l]) => [n, splitHeads(l)] as const);
  const deepest = split.reduce((n, [, s]) => Math.max(n, s.deepest), 0);
  const alone = new Map(decls.map((d) => [d, ruleOf(d, [d])]));
  // An overlap shares the split pattern: many declarations of a name can overlap pairwise.
  const headOf = new Map(split.flatMap(([, s]) => s.heads.map((h) => [h[0], h] as const)));
  const beside = new Map<Decl, (readonly [Decl, readonly string[]])[]>();
  for (const [i, j] of pairs) {
    const [a, b] = [decls[i] as Decl, decls[j] as Decl];
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const l = beside.get(x);
      const other = headOf.get(y) as readonly [Decl, readonly string[]];
      if (l) l.push(other);
      else beside.set(x, [other]);
    }
  }
  return {
    at(path) {
      const segs = segsOf(path.slice(1), deepest);
      const out = new Map<string, Rule>();
      for (const [n, l] of split) {
        const d = bestOf(l, segs);
        if (!d) continue;
        const more = beside.get(d)?.filter(([, c]) => matches(c, segs));
        out.set(n, more?.length ? ruleOf(d, [d, ...more.map(([o]) => o)]) : (alone.get(d) as Rule));
      }
      return out;
    },
  };
}
