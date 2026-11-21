// Declared data properties (ADR 0018): validation of the host's list and which declaration governs a name.
import { norm, tooDeep } from "./json.ts";
import { bestHead, overBytes, parseRoute } from "./path.ts";
import { isPlain, type Matcher, parseAcl } from "./policy.ts";
import type { Json } from "./types.ts";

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

export type Props = {
  // The declaration in effect for each declared name on a concrete object path (`/a/b`).
  at(path: string): Map<string, Decl>;
};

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
): readonly Decl[] {
  if (raw === undefined) return [];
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
  return Object.freeze(out);
}

export function makeProps(decls: readonly Decl[]): Props {
  const byName = new Map<string, Decl[]>();
  for (const d of decls) byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
  return {
    at(path) {
      const pattern = path.slice(1);
      const out = new Map<string, Decl>();
      for (const [n, l] of byName) {
        const d = bestHead(l, pattern, n);
        if (d) out.set(n, d);
      }
      return out;
    },
  };
}
