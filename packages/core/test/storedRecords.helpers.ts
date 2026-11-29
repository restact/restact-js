// Fixtures for records a host store can hold and a JSON store cannot (#291, #293): the memory store flattens every
// record on write, so a malformed one is made by rewriting the answers the core reads. `hits` counts the rewritten
// records, so a test can tell the interception fired and a rename breaks it loudly.
import assert from "node:assert/strict";
import type { VerbHeader, VerbRecord, VerbStore } from "../src/index.ts";

type Decl = Record<string, unknown>;
type Named = { name: string; declarations: unknown };

export const THROWS = () => {
  throw new Error("hostile getter");
};

const THROWING_DECLARATIONS = Symbol("throwing declarations");

// The ways a stored record is malformed in its declarations.
export const MALFORMED: [string, (d: Decl) => Decl | null][] = [
  ["a null declarations", () => null],
  [
    "a declarations whose members are unreadable",
    // A header whose `declarations` getter throws is built in `rewrite`; this marker is replaced there.
    () => THROWING_DECLARATIONS as unknown as Decl,
  ],
  [
    "an imports getter that throws",
    (d) => Object.defineProperty({ ...d }, "imports", { get: THROWS, enumerable: true }),
  ],
];

function rewrite<T extends Named>(h: T, edit: (d: Decl) => Decl | null): T {
  const out = { ...h } as Record<string, unknown>;
  const made = edit(h.declarations as Decl) as unknown;
  if (made === THROWING_DECLARATIONS) {
    Object.defineProperty(out, "declarations", { get: THROWS, enumerable: true });
  } else {
    out.declarations = made;
  }
  return out as T;
}

// A store whose answers for the named verbs carry `edit`'s declarations. The memory store answers synchronously, and so
// does this wrapper.
export function malformedThrough(
  names: string[],
  edit: (d: Decl) => Decl | null,
  hits: { n: number },
) {
  const fix = <T extends Named>(h: T): T => {
    if (!names.includes(h.name)) return h;
    hits.n++;
    return rewrite(h, edit);
  };
  return (v: VerbStore): VerbStore => ({
    ...v,
    list: (verb, cursor) => {
      const page = v.list(verb, cursor) as Awaited<ReturnType<VerbStore["list"]>>;
      return { ...page, items: page.items.map(fix) };
    },
    candidates: (p, n) => (v.candidates(p, n) as VerbHeader[]).map(fix),
    get: (p, n) => {
      const rec = v.get(p, n) as VerbRecord | undefined;
      return rec && fix(rec);
    },
  });
}

// The verb routes of a discovery or MCP listing, without the leading slash.
export const routesOf = (verbs: { route: string }[]) =>
  verbs.map((e) => e.route.replace(/^\//, ""));

export function assertFired(hits: { n: number }) {
  assert.ok(hits.n > 0, "the record was handed back through the interception");
}
