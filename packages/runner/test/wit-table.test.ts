// Tests 5.01 to 5.08: the WIT tables in src/wit.ts (ADR 0023 section 3, ADR 0024 section 3). The tables are
// compared with jco's typings in gen/, so a drift in either is caught here and not by a child's first call.
// 5.07 needs no test of its own: dispatch.test.ts, pool-dispatch.test.ts and pool-bridge.test.ts pass unedited once
// DECODERS is derived from WIT_TYPES, and the repo's test command runs them.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { WIT_ARG_TYPES as DISPATCH_ARG_TYPES } from "../src/dispatch.ts";
import {
  WIT_ARG_TYPES,
  WIT_MAX_DEPTH,
  WIT_RESULT_TYPES,
  WIT_TYPES,
  type WitType,
} from "../src/wit.ts";
import { genFiles, witReturns } from "./process-helpers.ts";

const named = WIT_TYPES as { readonly [text: string]: WitType };

// The structure a jco type text names. Named types resolve through WIT_TYPES, and each is checked against its own
// declaration in 5.04, so a mistake in one named type is reported once.
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if ("<[({".includes(ch)) depth++;
    if (">])}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function parseType(text: string): WitType {
  const t = text.trim();
  if (t.endsWith(" | undefined"))
    return { k: "option", of: parseType(t.slice(0, -" | undefined".length)) };
  switch (t) {
    case "string":
      return { k: "string" };
    case "number":
      return { k: "f64" };
    case "bigint":
      return { k: "u64" };
    case "boolean":
      return { k: "bool" };
    case "Uint8Array":
      return { k: "bytes" };
    case "void":
      return { k: "void" };
  }
  if (t.startsWith("Array<") && t.endsWith(">"))
    return { k: "list", of: parseType(t.slice(6, -1)) };
  if (t.startsWith("[") && t.endsWith("]"))
    return { k: "tuple", of: splitTop(t.slice(1, -1)).map(parseType) };
  assert.ok(Object.hasOwn(named, t), "WIT_TYPES has no entry for the named type " + t);
  return named[t] as WitType;
}

type Decl = { expected: WitType };
// Records, enums and variants declared in gen/interfaces/rest-act-plugin-*.d.ts.
function declarations(): { [name: string]: Decl } {
  const out: { [name: string]: Decl } = {};
  const cases: { [name: string]: { tag: string; val: string } } = {};
  const records: { [name: string]: { name: string; optional: boolean; text: string }[] } = {};
  const aliases: { [name: string]: string } = {};
  for (const { text } of genFiles()) {
    for (const m of text.matchAll(/^export interface (\w+) \{\n([\s\S]*?)^\}/gm)) {
      const fields = [...(m[2] as string).matchAll(/^\s+(\w+)(\?)?: (.+),$/gm)].map((f) => ({
        name: f[1] as string,
        optional: f[2] === "?",
        text: f[3] as string,
      }));
      const tag = fields.find((f) => f.name === "tag");
      const val = fields.find((f) => f.name === "val");
      if (tag && val) cases[m[1] as string] = { tag: tag.text.replace(/'/g, ""), val: val.text };
      else records[m[1] as string] = fields;
    }
    for (const m of text.matchAll(/^export type (\w+) = (.+);$/gm))
      if (!(m[2] as string).includes("import(")) aliases[m[1] as string] = m[2] as string;
  }
  for (const [name, fields] of Object.entries(records)) {
    out[name] = {
      expected: {
        k: "record",
        fields: fields.map((f) => ({
          name: f.name,
          type: parseType(f.text),
          optional: f.optional,
        })),
      },
    };
  }
  for (const [name, rhs] of Object.entries(aliases)) {
    const parts = rhs.split(" | ").map((p) => p.trim());
    if (parts.every((p) => /^"[^"]*"$/.test(p)))
      out[name] = { expected: { k: "enum", cases: parts.map((p) => p.slice(1, -1)) } };
    else if (parts.every((p) => Object.hasOwn(cases, p)))
      out[name] = {
        expected: {
          k: "variant",
          cases: parts.map((p) => ({
            tag: (cases[p] as { tag: string }).tag,
            type: parseType((cases[p] as { val: string }).val),
          })),
        },
      };
  }
  return out;
}

// The two ways a record can say "optional": a field marked optional with the bare type, or with an option around it.
// The note does not fix which, so both compare equal.
function unwrapOptional(t: WitType): WitType {
  if (t.k !== "record") return t;
  return {
    k: "record",
    fields: t.fields.map((f) => ({
      ...f,
      type: f.optional && f.type.k === "option" ? f.type.of : f.type,
    })),
  };
}

test("5.01 WIT_ARG_TYPES from dispatch.ts is the same object src/wit.ts exports", () => {
  assert.equal(DISPATCH_ARG_TYPES, WIT_ARG_TYPES);
});

test("5.02 WIT_RESULT_TYPES has the same interfaces and functions as WIT_ARG_TYPES", () => {
  const keys = (t: { readonly [i: string]: object }) =>
    Object.fromEntries(Object.entries(t).map(([i, fns]) => [i, Object.keys(fns).sort()]));
  assert.deepEqual(Object.keys(WIT_RESULT_TYPES).sort(), Object.keys(WIT_ARG_TYPES).sort());
  assert.deepEqual(keys(WIT_RESULT_TYPES), keys(WIT_ARG_TYPES));
});

test("5.03 WIT_RESULT_TYPES equals the return types in the gen/ typings", () => {
  const want = witReturns();
  const drifted: string[] = [];
  for (const iface of new Set([...Object.keys(want), ...Object.keys(WIT_RESULT_TYPES)])) {
    const w = want[iface] ?? {};
    const h = (WIT_RESULT_TYPES as { [i: string]: { [f: string]: string } })[iface] ?? {};
    for (const fn of new Set([...Object.keys(w), ...Object.keys(h)]))
      if (w[fn] !== h[fn])
        drifted.push(iface + "." + fn + ": gen/ says " + w[fn] + ", the table says " + h[fn]);
  }
  assert.deepEqual(drifted, [], "WIT_RESULT_TYPES drifted from gen/ typings");
});

test("5.04 each named record, variant and enum in WIT_TYPES matches its gen/ declaration", () => {
  const decls = declarations();
  // The named types the function tables reach, so a table that leaves one out fails here and not silently.
  const required = [
    "CallLimits",
    "PropertyValue",
    "QueryCursor",
    "QueryObject",
    "QueryPage",
    "ObjectShape",
    "CompletionRequest",
    "Completion",
    "Message",
    "Usage",
    "LogLevel",
    "SubjectForm",
  ];
  for (const n of required) {
    assert.ok(
      Object.hasOwn(decls, n),
      "gen/ has no declaration of " + n + ": the test lost its source",
    );
    assert.ok(Object.hasOwn(named, n), "WIT_TYPES has no entry for " + n);
  }
  const drifted: string[] = [];
  for (const [name, d] of Object.entries(decls)) {
    if (!Object.hasOwn(named, name)) continue;
    const actual = unwrapOptional(named[name] as WitType);
    if (!isDeepStrictEqual(actual, d.expected))
      drifted.push(
        name +
          ": gen/ says " +
          JSON.stringify(d.expected) +
          ", the table says " +
          JSON.stringify(actual),
      );
  }
  assert.deepEqual(drifted, [], "WIT_TYPES drifted from gen/ declarations");
});

const tableTexts = (): string[] => {
  const texts = new Set<string>();
  for (const fns of Object.values(WIT_ARG_TYPES))
    for (const ts of Object.values(fns)) for (const t of ts) texts.add(t);
  for (const fns of Object.values(WIT_RESULT_TYPES))
    for (const t of Object.values(fns)) texts.add(t);
  return [...texts].sort();
};

test("5.05 every type text either function table uses has a WIT_TYPES entry", () => {
  const missing = tableTexts().filter((t) => !Object.hasOwn(named, t));
  assert.deepEqual(missing, [], "type texts with no WIT_TYPES entry");
  // Texts the note names, so a table that dropped a function fails here too.
  for (const t of [
    "string | undefined",
    "Array<string>",
    "[string, Uint8Array] | undefined",
    "QueryPage",
    "Completion",
    "SubjectForm",
    "void",
  ])
    assert.ok(Object.hasOwn(named, t), "WIT_TYPES has no entry for " + t);
});

// Beyond the numbered list: a composite text's entry must say what the text says, not only exist.
test("5.05a each composite type text's entry has the structure the text spells", () => {
  const wrong = tableTexts().filter(
    (t) => !isDeepStrictEqual(unwrapOptional(named[t] as WitType), parseType(t)),
  );
  assert.deepEqual(wrong, [], "WIT_TYPES entries that differ from their type text");
});

test("5.06 WIT_MAX_DEPTH is at most 8", () => {
  assert.equal(typeof WIT_MAX_DEPTH, "number");
  assert.ok(
    Number.isInteger(WIT_MAX_DEPTH) && WIT_MAX_DEPTH >= 1 && WIT_MAX_DEPTH <= 8,
    "depth " + WIT_MAX_DEPTH,
  );
});

// 5.08 The scan. These modules run in the child as well as the host, so they must load without node: and stay out of the
// public entries.
const root = fileURLToPath(new URL("../", import.meta.url));
const read = (rel: string) => readFileSync(root + rel, "utf8");
const IMPORT =
  /(?:^|\n)[ \t]*(?:import|export)(\s+type)?\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g;
const importsOf = (text: string) =>
  [...text.matchAll(IMPORT)].map((m) => ({
    typeOnly: m[1] !== undefined,
    spec: (m[2] ?? m[3] ?? m[4]) as string,
  }));
const resolveRel = (from: string, spec: string): string => {
  const parts = from.split("/").slice(0, -1);
  for (const s of spec.split("/")) {
    if (s === "..") parts.pop();
    else if (s !== ".") parts.push(s);
  }
  return parts.join("/");
};
function reachable(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
    if (seen.has(f) || !existsSync(root + f)) continue;
    seen.add(f);
    for (const i of importsOf(read(f)))
      if (i.spec.startsWith(".")) queue.push(resolveRel(f, i.spec));
  }
  return seen;
}

test("5.08 wit.ts and process/*.ts import no node: module, stay out of the entries, and the export keys are these", () => {
  const exportsMap = (JSON.parse(read("package.json")) as { exports: object }).exports;
  assert.deepEqual(Object.keys(exportsMap), [
    ".",
    "./node",
    "./process",
    "./process/server",
    "./contract",
    "./workerd",
    "./workerd/executor",
    "./workerd/js-child",
    "./workerd/wr-child",
    "./workerd/cc-child",
    "./workerd/external",
  ]);

  assert.ok(existsSync(root + "src/wit.ts"), "src/wit.ts must exist");
  assert.ok(existsSync(root + "src/process"), "src/process/ must exist");
  const processFiles = readdirSync(root + "src/process")
    .filter((f) => f.endsWith(".ts"))
    .map((f) => "src/process/" + f);
  assert.ok(processFiles.length >= 2, "src/process/ holds " + processFiles.join(", "));
  const mine = ["src/wit.ts", ...processFiles];

  const builtins = new Set(builtinModules);
  for (const f of mine) {
    const text = read(f);
    for (const i of importsOf(text)) {
      assert.ok(!i.spec.startsWith("node:") && !builtins.has(i.spec), f + " imports " + i.spec);
    }
    assert.ok(!/\brequire\s*\(/.test(text), f + " calls require");
  }
  // wit.ts is a leaf: the child and dispatch.ts both read it.
  assert.deepEqual(importsOf(read("src/wit.ts")), [], "src/wit.ts must import nothing");
  // The child loads none of the host's modules through these: dispatch.ts and runner.ts come in as types.
  for (const f of processFiles)
    for (const i of importsOf(read(f)))
      if (/(^|\/)(dispatch|runner)\.ts$/.test(i.spec))
        assert.ok(i.typeOnly, f + " must import " + i.spec + " with import type");

  // dispatch.ts reads wit.ts and the node entry reaches dispatch.ts, so wit.ts is reachable on that path; the frame
  // codec and channels are not.
  const seen = reachable(["src/index.ts", "src/node/index.ts", "src/contract/index.ts"]);
  assert.deepEqual(
    processFiles.filter((f) => seen.has(f)),
    [],
    "an entry reaches the process modules",
  );
  // The workerd entries load on any runtime, so they must not reach the process modules either.
  const workerdSeen = reachable(["src/workerd/index.ts", "src/workerd/executor-script.ts"]);
  assert.ok(workerdSeen.has("src/workerd/front.ts"), "fixture: the walk reached front.ts");
  assert.deepEqual(
    processFiles.filter((f) => workerdSeen.has(f)),
    [],
    "a workerd entry reaches the process modules",
  );
  for (const e of ["src/index.ts", "src/node/index.ts", "src/contract/index.ts"])
    assert.ok(
      !/process\/|WIT_RESULT_TYPES|WIT_TYPES|WIT_MAX_DEPTH/.test(read(e)),
      e + " re-exports an internal name",
    );
});
