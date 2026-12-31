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

export type Malformed = {
  what: string;
  edit: (d: Decl) => Decl | null;
  // ADR 0025 section 7: a getter that throws is a failed store read (503 unavailable); declarations that are not an
  // object are a malformed record (500 internal).
  status: 503 | 500;
  code: "unavailable" | "internal";
  // Whether a deploy whose calls= names the record must be refused with the same answer. Every row is held to it.
  deploy: boolean;
  // "record" rows break the declarations as a whole; "member" rows break one member of an otherwise readable object.
  level: "record" | "member";
};

// The ways a stored record is malformed or unreadable.
export const MALFORMED: Malformed[] = [
  {
    what: "a null declarations",
    edit: () => null,
    status: 500,
    code: "internal",
    deploy: true,
    level: "record",
  },
  {
    what: "a declarations that is not an object",
    edit: () => "kind=action" as unknown as Decl,
    status: 500,
    code: "internal",
    deploy: true,
    level: "record",
  },
  {
    what: "a declarations getter that throws",
    // A header whose `declarations` getter throws is built in `rewrite`; this marker is replaced there.
    edit: () => THROWING_DECLARATIONS as unknown as Decl,
    status: 503,
    code: "unavailable",
    deploy: true,
    level: "record",
  },
  {
    what: "a declarations member (kind) whose getter throws",
    edit: (d) => Object.defineProperty({ ...d }, "kind", { get: THROWS, enumerable: true }),
    status: 503,
    code: "unavailable",
    deploy: true,
    level: "member",
  },
  {
    what: "an httpVerb getter that throws",
    edit: (d) => Object.defineProperty({ ...d }, "httpVerb", { get: THROWS, enumerable: true }),
    status: 503,
    code: "unavailable",
    deploy: true,
    level: "member",
  },
  {
    what: "an imports getter that throws",
    edit: (d) => Object.defineProperty({ ...d }, "imports", { get: THROWS, enumerable: true }),
    status: 503,
    code: "unavailable",
    deploy: true,
    level: "member",
  },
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

// Stored owners that are neither a string nor null.
export const BAD_OWNERS: [string, unknown][] = [
  ["a number", 42],
  ["an object", { sub: "alice" }],
  ["an array holding the caller's name", ["alice"]],
  ["undefined", undefined],
];

// A store whose answers for the named verbs carry `edit`'s declarations.
export const malformedThrough = (
  names: string[],
  edit: (d: Decl) => Decl | null,
  hits: { n: number },
) => rewriting(names, (h) => rewrite(h, edit), hits);

// A store whose answers for the named verbs carry `owner`.
export const ownedThrough = (names: string[], owner: unknown, hits: { n: number }) =>
  rewriting(names, (h) => ({ ...h, owner }), hits);

// The memory store answers synchronously, and so does this wrapper.
function rewriting(names: string[], change: <T extends Named>(h: T) => T, hits: { n: number }) {
  const fix = <T extends Named>(h: T): T => {
    if (!names.includes(h.name)) return h;
    hits.n++;
    return change(h);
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
