import { parseJson, tooDeep } from "./json.ts";
import type { Json } from "./types.ts";

export const MAX_SCHEMA_BYTES = 8192;
export const MAX_SCHEMA_DEPTH = 60;

export type SchemaRead = { ok: true; value: Json } | { ok: false; at: string; reason: string };

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

// Keyword tables are Maps and Sets so a member named constructor or __proto__ is an unknown keyword.
const ONE = new Set([
  "items",
  "contains",
  "additionalProperties",
  "propertyNames",
  "if",
  "then",
  "else",
  "not",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
]);
const MAP = new Set(["$defs", "properties", "patternProperties", "dependentSchemas"]);
const ARRAY = new Set(["prefixItems", "allOf", "anyOf", "oneOf"]);
const BANNED = new Set([
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef",
  "$vocabulary",
  // Keywords of earlier drafts: a draft 2020-12 consumer ignores them, so they would not do what they say.
  "definitions",
  "dependencies",
  "additionalItems",
  "id",
  "$recursiveAnchor",
  "$recursiveRef",
]);
const IDENTIFIERS = new Set(["$id", "$anchor", "$dynamicAnchor"]);
const DATA = new Set(["const", "default", "enum", "examples"]);

const TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);
const isObject = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isSchema = (v: Json): v is Record<string, Json> | boolean =>
  typeof v === "boolean" || isObject(v);
const isCount = (v: Json) => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isNumber = (v: Json) => typeof v === "number";
const isString = (v: Json) => typeof v === "string";
const isBool = (v: Json) => typeof v === "boolean";
const isArray = (v: Json) => Array.isArray(v);
const distinctStrings = (v: Json) =>
  Array.isArray(v) && v.every(isString) && new Set(v).size === v.length;

const SCALARS = new Map<string, (v: Json) => boolean>([
  [
    "type",
    (v) =>
      typeof v === "string"
        ? TYPES.has(v)
        : Array.isArray(v) &&
          v.length > 0 &&
          v.every((n) => typeof n === "string" && TYPES.has(n)) &&
          new Set(v).size === v.length,
  ],
  ...["maxLength", "minLength", "maxItems", "minItems", "maxContains", "minContains"].map(
    (k) => [k, isCount] as const,
  ),
  ...["maxProperties", "minProperties"].map((k) => [k, isCount] as const),
  ...["maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum"].map(
    (k) => [k, isNumber] as const,
  ),
  ["multipleOf", (v) => typeof v === "number" && v > 0],
  ...["pattern", "format", "title", "description", "contentEncoding", "contentMediaType"].map(
    (k) => [k, isString] as const,
  ),
  ["$comment", isString],
  ...["uniqueItems", "deprecated", "readOnly", "writeOnly"].map((k) => [k, isBool] as const),
  ["enum", isArray],
  ["examples", isArray],
  ["required", distinctStrings],
  ["dependentRequired", (v) => isObject(v) && Object.values(v).every(distinctStrings)],
]);

// The pointer to the first identifier member under `root` (objects and arrays, any depth), or undefined. Iterative
// and visits each value once; `up` links let the pointer be built only when one is found.
function findIdentifier(root: Json): string[] | undefined {
  type Item = { v: Json; token: string; up: Item | null };
  const stack: Item[] = [{ v: root, token: "", up: null }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { v } = item;
    if (v === null || typeof v !== "object") continue;
    const entries: [string, Json][] = Array.isArray(v)
      ? v.map((x, i) => [String(i), x])
      : Object.entries(v);
    for (const [k, x] of entries) {
      const child: Item = { v: x, token: k, up: item };
      if (!Array.isArray(v) && IDENTIFIERS.has(k)) {
        const tokens: string[] = [];
        for (let n: Item | null = child; n?.up; n = n.up) tokens.unshift(n.token);
        return tokens;
      }
      stack.push(child);
    }
  }
  return undefined;
}

// RFC 3986 fragment: unreserved, pct-encoded, sub-delims, ':', '@', '/' and '?'.
const FRAGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;

const esc = (t: string) => t.replaceAll("~", "~0").replaceAll("/", "~1");
const pointer = (tokens: readonly string[]) => tokens.map((t) => `/${esc(t)}`).join("");

class Refusal {
  at: string;
  reason: string;
  constructor(at: string, reason: string) {
    this.at = at;
    this.reason = reason;
  }
}

// Steps from the root along a JSON Pointer fragment through schema positions only. Own members only, and
// the reached schema's own $ref is never followed, so no reference expands into its target.
function resolve(root: Record<string, Json> | boolean, ref: string): Json | undefined {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  const fragment = ref.slice(1);
  // Checked on the raw text, before decoding, so a name is written percent-encoded. %2F is refused so no
  // reader can split the pointer differently before and after decoding.
  if (!FRAGMENT.test(fragment) || /%2f/i.test(fragment)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    return undefined;
  }
  const tokens = decoded === "" ? [] : decoded.split("/").slice(1);
  const names: string[] = [];
  for (const t of tokens) {
    if (/~(?![01])/.test(t)) return undefined;
    names.push(t.replaceAll("~1", "/").replaceAll("~0", "~"));
  }
  let node: Json = root;
  let i = 0;
  while (i < names.length) {
    if (!isObject(node)) return undefined;
    const kw = names[i++] as string;
    if (!Object.hasOwn(node, kw)) return undefined;
    const value = node[kw];
    if (ONE.has(kw)) {
      node = value;
    } else if (MAP.has(kw) || ARRAY.has(kw)) {
      if (i >= names.length) return undefined;
      const key = names[i++] as string;
      if (ARRAY.has(kw)) {
        if (
          !Array.isArray(value) ||
          !/^(0|[1-9][0-9]*)$/.test(key) ||
          Number(key) >= value.length
        ) {
          return undefined;
        }
        node = value[Number(key)];
      } else {
        if (!isObject(value) || !Object.hasOwn(value, key)) return undefined;
        node = value[key];
      }
    } else {
      return undefined;
    }
    if (!isSchema(node)) return undefined;
  }
  return node;
}

// Reads one input_schema or output_schema value (§deployment): bounds, JSON, then the profile walk.
// Pure: no I/O and no state between calls.
export function readVerbSchema(text: string): SchemaRead {
  const fail = (at: string, reason: string): SchemaRead => ({ ok: false, at, reason });
  // UTF-16 units never exceed UTF-8 bytes, so a longer string is over the bound without encoding it.
  if (text.length > MAX_SCHEMA_BYTES || new TextEncoder().encode(text).length > MAX_SCHEMA_BYTES) {
    return fail("", `the value is over ${MAX_SCHEMA_BYTES} bytes`);
  }
  if (tooDeep(text, MAX_SCHEMA_DEPTH)) {
    return fail("", `the value is nested deeper than ${MAX_SCHEMA_DEPTH} levels`);
  }
  // A schema is I-JSON: a number is its nearest binary64, so the data plane's integer bound does not apply.
  const value = parseJson(text, MAX_SCHEMA_DEPTH, { anyInteger: true });
  if (value === undefined) return fail("", "the value is not JSON this server reads");
  if (!isSchema(value)) return fail("", "the value is neither an object nor a boolean");

  // Every schema object holding a string $ref, with the target it resolves to and the $ref's location.
  const refs = new Map<object, { target: Json; path: string[] }>();
  const walk = (schema: Json, path: string[]): void => {
    if (!isObject(schema)) return;
    const here = (kw: string, ...rest: string[]) => pointer([...path, kw, ...rest]);
    for (const [kw, v] of Object.entries(schema)) {
      if (BANNED.has(kw)) throw new Refusal(here(kw), `${kw} is not accepted`);
      if (kw === "$schema") {
        if (path.length > 0) throw new Refusal(here(kw), "$schema is accepted only at the root");
        if (v !== DRAFT) throw new Refusal(here(kw), `$schema must be ${DRAFT}`);
      } else if (kw === "$ref") {
        const target = typeof v === "string" ? resolve(value, v) : undefined;
        if (target === undefined) {
          throw new Refusal(
            here(kw),
            "$ref must be # or a JSON Pointer to a subschema of this document",
          );
        }
        refs.set(schema, { target, path });
      } else if (ONE.has(kw)) {
        if (!isSchema(v)) throw new Refusal(here(kw), `${kw} must be an object or a boolean`);
        walk(v, [...path, kw]);
      } else if (MAP.has(kw)) {
        if (!isObject(v)) throw new Refusal(here(kw), `${kw} must be an object`);
        for (const [name, s] of Object.entries(v)) {
          if (!isSchema(s))
            throw new Refusal(here(kw, name), "the member must be an object or a boolean");
          walk(s, [...path, kw, name]);
        }
      } else if (ARRAY.has(kw)) {
        if (!Array.isArray(v) || v.length === 0) {
          throw new Refusal(here(kw), `${kw} must be a non-empty array`);
        }
        v.forEach((s, i) => {
          if (!isSchema(s))
            throw new Refusal(here(kw, String(i)), "the item must be an object or a boolean");
          walk(s, [...path, kw, String(i)]);
        });
      } else {
        const ok = SCALARS.get(kw);
        if (ok && !ok(v)) throw new Refusal(here(kw), `the value of ${kw} is not valid`);
        // The identifier rule: no member outside the keywords above may hold an identifier at any depth.
        // dependentRequired's member names are property names, like those under properties, so only its values are scanned.
        const hit = DATA.has(kw)
          ? undefined
          : findIdentifier(kw === "dependentRequired" && isObject(v) ? Object.values(v) : v);
        if (hit) throw new Refusal(here(kw, ...hit), `${hit[hit.length - 1]} is not accepted`);
      }
    }
  };

  try {
    walk(value, []);
    // Follow each reference once: 0 unvisited, 1 on the path, 2 done. Returning to a schema on the path is a
    // cycle that applies no other keyword.
    const state = new Map<object, 1 | 2>();
    for (const start of refs.keys()) {
      if (state.has(start)) continue;
      const path: object[] = [];
      let cur: object | undefined = start;
      while (cur !== undefined && refs.has(cur) && !state.has(cur)) {
        state.set(cur, 1);
        path.push(cur);
        const next: Json = refs.get(cur)?.target;
        if (isObject(next) && state.get(next) === 1) {
          throw new Refusal(
            pointer([...(refs.get(cur)?.path ?? []), "$ref"]),
            "$ref references form a cycle with no other keyword",
          );
        }
        cur = isObject(next) ? next : undefined;
      }
      for (const p of path) state.set(p, 2);
    }
  } catch (e) {
    if (e instanceof Refusal) return fail(e.at, e.reason);
    throw e;
  }
  return { ok: true, value };
}
