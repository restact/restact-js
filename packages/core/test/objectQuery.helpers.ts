// Shared rig for the verb object query tests (ADR 0031 sections 3 to 6): a stub runner whose handler calls
// `opts.imports.object.query` as the real runner's bridge does, over a real core and `memoryStore()`, on the pool
// and in process, under `full` and under `read`.
import assert from "node:assert/strict";
import type { ObjectStore, Stored } from "../src/index.ts";
import { IN_PROCESS } from "./compose.helpers.ts";
import { jcs } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putFnPublic, putPublic } from "./invoke.helpers.ts";
import {
  type Fn,
  json,
  type Obj,
  type ORig,
  objectRig,
  readOnly,
  run,
  seed,
  text,
} from "./object.helpers.ts";

export { json, seed, text };

export type PV = { tag: "text" | "json"; val: string };
export type Cursor = { orderValue: string; path: string };
export type Row = { path: string; properties: [string, PV][]; orderValue: PV };
export type Page = { objects: Row[]; cursor: Cursor | null };
export type Args = {
  prefix?: string;
  orderBy?: string;
  descending?: boolean;
  predicate?: [string, string];
  limit?: number;
  cursor?: Cursor;
};

export const PUB = { read: ["public"] };
export const OWN = { read: ["owner"] };
export const REFUSAL = "the query examines more objects than this server orders in one call";
export const PREFIX_REFUSAL =
  "the query prefix must be empty or end in /, and be a prefix an object path can begin with";
export const EMPTY: Page = { objects: [], cursor: null };

// The property-value get-at gives for a stored value: a string as text, anything else as its RFC 8785 json.
export const pv = (v: unknown): PV => (typeof v === "string" ? text(v) : json(jcs(v))) as PV;

// One call of the object import's query, with the arguments the runner's bridge hands it (an absent option is
// undefined, a predicate is a [key, literal] pair), the answer normalised so an absent cursor is null.
export async function ask(o: Obj, a: Args = {}): Promise<Page> {
  let q: (...x: unknown[]) => unknown;
  try {
    q = o.query as (...x: unknown[]) => unknown;
  } catch {
    throw new Error("the object import supplies no query");
  }
  const p = (await q(
    a.prefix ?? "",
    a.orderBy,
    a.descending ?? false,
    a.predicate,
    a.limit ?? 100,
    a.cursor,
  )) as { objects: Row[]; cursor?: Cursor | null };
  return { objects: p.objects, cursor: p.cursor ?? null };
}

// Pages off the cursor until the host gives none, so a test sees every row once or sees a duplicate.
export async function walk(o: Obj, a: Args = {}, max = 400) {
  const pages: Page[] = [];
  let cursor = a.cursor;
  for (let i = 0; i < max; i++) {
    const p = await ask(o, { ...a, ...(cursor ? { cursor } : {}) });
    pages.push(p);
    if (p.cursor === null) return { rows: pages.flatMap((x) => x.objects), pages };
    cursor = p.cursor;
  }
  throw new Error("the cursor never ended");
}

export const paths = (p: { objects: Row[] } | Row[]) =>
  (Array.isArray(p) ? p : p.objects).map((r) => r.path);

export type RigOpts = NonNullable<Parameters<typeof objectRig>[0]> & {
  queryExaminedLimit?: number;
};
export type Host = { name: string; tier: "full" | "read"; pool: boolean };
export const HOSTS: Host[] = [
  { name: "the pool, full", tier: "full", pool: true },
  { name: "in process, full", tier: "full", pool: false },
  { name: "the pool, read", tier: "read", pool: true },
  { name: "in process, read", tier: "read", pool: false },
];
export const FULL = HOSTS.filter((h) => h.tier === "full");
export const POOL = HOSTS.filter((h) => h.pool);

// A host with the root verbs :v (an action) and :f (a function) deployed, so a query names its prefix itself. Everyone
// may run them, since what a caller sees of the objects is the point here.
export async function mk(h: Host, o: RigOpts = {}): Promise<ORig> {
  const wrap = h.tier === "read" ? readOnly : (i: ObjectStore) => i;
  const extra = o.objects ?? ((i: ObjectStore) => i);
  const r = objectRig({
    ...(h.pool ? {} : { flags: IN_PROCESS }),
    ...o,
    objects: (i: ObjectStore) => extra(wrap(i)),
  } as never);
  await putPublic(r, ":v");
  await putFnPublic(r, ":f");
  return r;
}

// Runs `fn` as the verb for `who` and returns what it returned; the answer must be a 200 from a verb that ran.
export async function as<T>(
  r: ORig,
  who: string | null,
  fn: Fn,
  route = ":v",
  method = "POST",
): Promise<T> {
  r.use(fn);
  const before = r.imports().length;
  const res = await run(r, route, who, method);
  const supplied = Object.keys(r.imports().at(-1) ?? {});
  assert.equal(
    res.status,
    200,
    `${JSON.stringify(res.out)}; the object import supplied: ${supplied.join(",") || "nothing"}`,
  );
  assert.equal(r.imports().length, before + 1, "the verb ran (the intercept fired)");
  return res.out as T;
}

// The verb's answer whatever its status: for the tests of a refusal or a store failure.
export async function answer(r: ORig, who: string | null, fn: Fn, route = ":v", method = "POST") {
  r.use(fn);
  const before = r.imports().length;
  const res = await run(r, route, who, method);
  assert.equal(r.imports().length, before + 1, "the verb ran (the intercept fired)");
  return res.res;
}

// The 422 a malformed prefix ends the invocation with, whatever the verb does after (ADR 0031 section 3). Returns the
// whole body's text, so a test can look for the prefix in it.
export async function refusedPrefix(res: Response, verb = ":v") {
  const text = await res.clone().text();
  const body = await assertProblem(res, 422, "invalid-input");
  assert.equal(body.detail, PREFIX_REFUSAL);
  assert.equal(body.restact_verb, verb);
  return text;
}

export type Seed = Partial<Omit<Stored, "version">>;

// `n` objects at `path(i)`, written straight to the store (an HTTP write per object would take minutes).
export async function bulk(
  s: ObjectStore,
  n: number,
  path: (i: number) => string,
  over: (i: number) => Seed = () => ({}),
) {
  for (let i = 0; i < n; i++) {
    const v = await s.putObject?.(
      path(i),
      { owner: "alice", policy: PUB, members: { n: 1 }, ...over(i) } as Omit<Stored, "version">,
      null,
    );
    if (typeof v !== "string") throw new Error(`seeding ${path(i)} was refused`);
  }
}
export const num = (i: number, width = 5) => String(i).padStart(width, "0");

// The store calls a verb makes beyond what an idle verb of the same route makes, so "reads no store" is not vacuous.
export async function storeCalls(r: ORig, fn: Fn, who = "bob") {
  r.use(() => "idle");
  r.spy.calls.length = 0;
  assert.equal((await run(r, ":v", who)).status, 200);
  const idle = [...r.spy.calls];
  r.spy.calls.length = 0;
  await as(r, who, fn);
  const all = [...r.spy.calls];
  r.spy.calls.length = 0;
  assert.deepEqual(all.slice(0, idle.length), idle, "the verb's calls start with the idle verb's");
  return all.slice(idle.length);
}

// The order dataset: one object under o/ per kind of value, listed in the order ascending v must give. A tie (the
// absent value and "", the two arrays, the two objects) is broken by path, and the paths are chosen so that neither
// path order nor insertion order is the value order.
type OrderItem = { path: string; members: Record<string, unknown>; key: string; ov: PV };
const it = (path: string, members: Record<string, unknown>, key: string, ov?: unknown) => ({
  path,
  members,
  key,
  ov: pv(ov === undefined ? members.v : ov),
});
const E000 = "\u{E000}"; // before U+1F600 by code point, after it by UTF-16 unit
const EMOJI = "\u{1F600}";
export const ORDER: OrderItem[] = [
  it("o/t5", { n: 1 }, "s:", ""), // absent: ordered as text("")
  it("o/t6", { v: "" }, "s:"),
  it("o/t3", { v: "a" }, "s:a"),
  it("o/t1", { v: "b" }, "s:b"),
  it("o/t9", { v: E000 }, `s:${E000}`),
  it("o/t0", { v: EMOJI }, `s:${EMOJI}`),
  it("o/u4", { v: -2 }, "n:-2"),
  it("o/u2", { v: 1.5 }, "n:1.5"),
  it("o/u8", { v: 3 }, "n:3"),
  it("o/u1", { v: 10 }, "n:10"), // numeric, not text, order: 10 after 3
  it("o/v9", { v: false }, "b:false"),
  it("o/v0", { v: true }, "b:true"),
  it("o/w3", { v: [1] }, "a:[1]"), // arrays compare equal, so the path decides
  it("o/w7", { v: [0] }, "a:[0]"),
  it("o/x2", { v: {} }, "o:{}"),
  it("o/x7", { v: { a: 1 } }, 'o:{"a":1}'),
];
export const ORDER_PATHS = ORDER.map((i) => i.path);
// Readable to their owner (carol) alone, with values that would sort first and last.
export const DECOYS = ["o/00", "o/zz"];
export const ORDER_DECLS = [{ pattern: "h", name: "hid", acl: { read: ["owner"] } }];
export const CP_PATHS = [`cp/${E000}`, `cp/${EMOJI}`];

export async function seedOrder(s: ObjectStore) {
  for (const i of ORDER) {
    await seed(s, `/${i.path}`, { owner: "carol", policy: PUB, members: i.members as never });
  }
  await seed(s, "/o/00", { owner: "carol", policy: OWN, members: { v: "!" } });
  await seed(s, "/o/zz", { owner: "carol", policy: OWN, members: { v: "~" } });
  // reserved keys are never rows
  await seed(s, "/o/@r", { owner: "carol", policy: PUB, members: { v: "a" } });
  await seed(s, "/o/t3/@x", { owner: "carol", policy: PUB, members: { v: "a" } });
  // a property alice may read and bob may not
  for (const [p, hid] of [
    ["a", "z"],
    ["b", "a"],
    ["c", "m"],
  ] as const) {
    await seed(s, `/h/${p}`, { owner: "alice", policy: PUB, members: { hid, n: 1 } });
  }
  // reserved property names: a leak of their values would reverse path order
  const reserved = (v: string) => ({ $k: v, "@x": v, n: 1 }) as never;
  await seed(s, "/r/a", { owner: "alice", policy: PUB, members: reserved("z") });
  await seed(s, "/r/b", { owner: "alice", policy: PUB, members: reserved("a") });
  // keys that differ between code point and UTF-16 order, with one value so the path breaks the tie
  for (const p of CP_PATHS)
    await seed(s, `/${p}`, { owner: "carol", policy: PUB, members: { v: "x" } });
}
