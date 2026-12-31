import { jcs, tooDeep } from "./json.ts";
import { FAIL, isThenable } from "./objects.ts";
import { overBytes, storable } from "./path.ts";
import type { Json, MaybePromise, Stored } from "./types.ts";

// The verb object query's order, selection and paging (ADR 0031 sections 3 to 6). Pure over its `Env`: the gate and the
// store arrive as functions, so a `sync` store gives a synchronous answer. It reads committed state only.

export const QUERY_REFUSAL = "the query examines more objects than this server orders in one call";
// Fixed text: the prefix is verb input, so no part of it is echoed.
export const QUERY_PREFIX_REFUSAL =
  "the query prefix must be empty or end in /, and be a prefix an object path can begin with";
const PAGE_MAX = 100;
const SCAN_PAGE = 256;
// The guest heap is 24 MiB; a page of rows stays well under it.
const PAGE_BYTES = 4 * 1024 * 1024;

// Code-point order on well-formed text, which is UTF-8 byte order; `<` and the default sort compare UTF-16 units. A lone
// surrogate, which a stored value may hold, sorts above U+E000 here and below it in memory.ts's, so the two stay apart.
export function byCodePoint(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x !== y) {
      // Surrogates sort above the BMP units that follow them, so shifting both makes unit order code-point order.
      if (x >= 0xd800 && y >= 0xd800) {
        x += x >= 0xe000 ? -0x800 : 0x2000;
        y += y >= 0xe000 ? -0x800 : 0x2000;
      }
      return x - y;
    }
  }
  return a.length - b.length;
}

// One value of an order: its type rank (string and absent first), then its value within the rank.
export type Key = { rank: 0 | 1 | 2 | 3 | 4; v: string | number | boolean | Json };
const pathKey = (path: string): Key => ({ rank: 0, v: path });
export function keyOf(v: Json | undefined): Key {
  if (typeof v === "string") return { rank: 0, v };
  if (typeof v === "number") return { rank: 1, v };
  if (typeof v === "boolean") return { rank: 2, v };
  if (Array.isArray(v)) return { rank: 3, v };
  if (v !== null && v !== undefined && typeof v === "object") return { rank: 4, v };
  return { rank: 0, v: "" };
}
function cmpKey(a: Key, b: Key): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === 0) return byCodePoint(a.v as string, b.v as string);
  if (a.rank === 1) return (a.v as number) - (b.v as number);
  return a.rank === 2 ? Number(a.v) - Number(b.v) : 0;
}
const TAGS = ["s:", "n:", "b:", "a:", "o:"] as const;
const encodeKey = (k: Key) => TAGS[k.rank] + (k.rank === 0 ? (k.v as string) : jcs(k.v as Json));
export type Wire = { tag: "text" | "json"; val: string };
const keyWire = (k: Key): Wire =>
  k.rank === 0 ? { tag: "text", val: k.v as string } : { tag: "json", val: jcs(k.v as Json) };

// JSON.parse with the nesting bound parseJson applies; none for text that is not JSON. Numbers are not narrowed, so
// 1e21 is the number a stored 1e21 is.
function parseLiteral(t: string): { v: Json } | undefined {
  if (tooDeep(t)) return undefined;
  try {
    return { v: JSON.parse(t) as Json };
  } catch {
    return undefined;
  }
}

function decodeKey(t: string): Key | undefined {
  const rest = t.slice(2);
  switch (t.slice(0, 2)) {
    case "s:":
      return { rank: 0, v: rest };
    case "n:": {
      const p = parseLiteral(rest);
      return typeof p?.v === "number" && Number.isFinite(p.v) ? { rank: 1, v: p.v } : undefined;
    }
    case "b:":
      return rest === "true" || rest === "false" ? { rank: 2, v: rest === "true" } : undefined;
    case "a:": {
      const p = parseLiteral(rest);
      return Array.isArray(p?.v) ? { rank: 3, v: p.v } : undefined;
    }
    case "o:": {
      const p = parseLiteral(rest);
      return p && p.v !== null && typeof p.v === "object" && !Array.isArray(p.v)
        ? { rank: 4, v: p.v }
        : undefined;
    }
    default:
      return undefined;
  }
}

// A prefix is empty or ends in "/", with no empty segment, none beginning with "@" and none holding ":" (ADR 0031
// section 3); a segment may hold braces, as a stored path may. One leading "/" is read as absent, so "/" alone is the
// empty prefix. The store's key form is "/" and then the prefix. Length is not judged here, so the form is tested in
// one pass with no split: a verb may hand in megabytes of "a/".
const BAD_SEGMENT = /:|(?:^|\/)(?:@|\.{0,2}(?:\/|$))/;
export function prefixKey(given: unknown): string | undefined {
  if (typeof given !== "string") return undefined;
  const raw = given.startsWith("/") ? given.slice(1) : given;
  if (raw === "") return "/";
  if (!raw.endsWith("/") || !storable(raw) || BAD_SEGMENT.test(raw.slice(0, -1))) return undefined;
  return `/${raw}`;
}

export type Q = {
  prefix: string;
  orderBy: string | undefined;
  descending: boolean;
  eff: number;
  match: (props: ReadonlyMap<string, Json>) => boolean;
  cursor: { key: Key; path: string } | undefined;
};

// The arguments as the runner's bridge hands them (an absent option is undefined). "bad-prefix" for a prefix outside
// the grammar, judged first: the call is refused. None for a prefix longer than any path under it can be, or for any
// other argument the call cannot read: it answers a page with no rows. Neither reads an object.
export function parseQuery(a: unknown[], maxPathBytes: number): Q | "bad-prefix" | undefined {
  const [prefix, orderBy, descending, predicate, limit, cursor] = a;
  const pk = prefixKey(prefix);
  if (pk === undefined) return "bad-prefix";
  // A path under the prefix is at least one byte longer, so none can be stored: no rows, and nothing to read.
  if (pk !== "/" && overBytes(pk.slice(1), maxPathBytes - 1)) return undefined;
  if (orderBy !== undefined && orderBy !== null && typeof orderBy !== "string") return undefined;
  let match: Q["match"] = () => true;
  if (predicate !== undefined && predicate !== null) {
    if (!Array.isArray(predicate) || typeof predicate[0] !== "string") return undefined;
    if (typeof predicate[1] !== "string") return undefined;
    const [name, lit] = predicate as [string, string];
    const parsed = parseLiteral(lit);
    const want = parsed && jcs(parsed.v);
    match = (m) => {
      const v = m.get(name);
      if (v === undefined) return false;
      if (typeof v === "string") return v === lit;
      return want !== undefined && jcs(v) === want;
    };
  }
  let cur: Q["cursor"];
  if (cursor !== undefined && cursor !== null) {
    const c = cursor as { orderValue?: unknown; path?: unknown };
    if (typeof c.orderValue !== "string" || typeof c.path !== "string") return undefined;
    const key = decodeKey(c.orderValue);
    if (!key) return undefined;
    cur = { key, path: c.path };
  }
  // 0 or no limit is the largest page, as the WIT's `limit` says (ADR 0031 section 5).
  const n = typeof limit === "number" ? Math.floor(limit) : 0;
  return {
    prefix: pk,
    orderBy: typeof orderBy === "string" ? orderBy : undefined,
    descending: descending === true,
    eff: n === 0 ? PAGE_MAX : Number.isNaN(n) ? 1 : Math.min(PAGE_MAX, Math.max(1, n)),
    match,
    cursor: cur,
  };
}

export type Row = { path: string; properties: [string, Wire][]; orderValue: Wire };
export type Page = { objects: Row[]; cursor?: { orderValue: string; path: string } };
export type Outcome = { kind: "page"; page: Page } | { kind: "fail" } | { kind: "bound" };
type ScanPage = { items: { path: string; object: Stored }[]; more: boolean };

export type Env = {
  // Records examined so far, candidates and ancestors; the row gate adds to it.
  st: { n: number };
  limit: number;
  maxPathBytes: number;
  // The store's scan walks descending when asked (its `scanDescending` flag); without it a descending path order is
  // answered by bounded selection, as every other order is.
  scanDescending: boolean;
  scan(
    after: string | undefined,
    limit: number,
    descending: boolean,
  ): MaybePromise<ScanPage | typeof FAIL>;
  // What the caller may read of the stored object at a key, under the authority decision get-at makes; none for no row.
  row(key: string, o: Stored): MaybePromise<Map<string, Json> | undefined | typeof FAIL>;
  wire(v: Json): Wire;
};

type Cand = { key: string; o: Stored };
type G<T> = Generator<unknown, T, unknown>;

function checked(
  p: ScanPage | typeof FAIL,
  want: number,
  prefix: string,
  prev: string | undefined,
  down: boolean,
) {
  if (p === FAIL || typeof p !== "object" || p === null) return false;
  if (!Array.isArray(p.items) || typeof p.more !== "boolean") return false;
  if (p.items.length > want || (p.more && p.items.length === 0)) return false;
  let last = prev;
  for (const it of p.items) {
    const m = (it as { object?: { members?: unknown } } | null)?.object?.members;
    if (typeof it?.path !== "string" || !it.path.startsWith(prefix)) return false;
    if (typeof m !== "object" || m === null) return false;
    // A store that ignores the direction answers ascending rows, which this refuses once a page shows two rows or one
    // that is not below the cursor.
    if (last !== undefined && (down ? -1 : 1) * byCodePoint(it.path, last) <= 0) return false;
    last = it.path;
  }
  return true;
}

// The range of the internal keys at the root, which no object path can fall in.
const OWN = "/@";
const OWN_END = `${OWN}\u{10FFFF}`;

// The scan's candidates in key order (descending when `down`). A page holds at most 256 records, and one past the
// bound is asked for alone, so the call never reads further than it must. `start` is exclusive in either direction.
function source(env: Env, prefix: string, start: string | undefined, down: boolean) {
  let items: ScanPage["items"] = [];
  let idx = 0;
  let more = true;
  let prev = start;
  function* fill(): G<boolean> {
    const n = env.st.n;
    const want = n >= env.limit ? 1 : Math.min(SCAN_PAGE, env.limit - n);
    const page = (yield env.scan(prev, want, down)) as ScanPage | typeof FAIL;
    if (!checked(page, want, prefix, prev, down) || page === FAIL) return false;
    items = page.items;
    idx = 0;
    more = page.more;
    prev = items.at(-1)?.path ?? prev;
    // The server's own records are no candidates: they are passed over in one step and not counted, or a query of the
    // root would tell how many there are, and enough of them would refuse it.
    if (prefix === "/" && items.some((it) => it.path.startsWith(OWN))) {
      if (prev?.startsWith(OWN)) prev = down ? OWN : OWN_END;
      items = items.filter((it) => !it.path.startsWith(OWN));
    }
    return true;
  }
  return {
    // Nothing remains: every item is taken and the scan reported its end.
    ended: () => idx >= items.length && !more,
    *next(): G<Cand | undefined | typeof FAIL> {
      while (idx >= items.length && more) if (!(yield* fill())) return FAIL;
      const item = items[idx];
      if (item === undefined) return undefined;
      idx++;
      return { key: item.path, o: item.object };
    },
  };
}

const enc = new TextEncoder();
const bytes = (w: Wire) => enc.encode(w.val).length;
const sizeOf = (r: Row) =>
  32 +
  enc.encode(r.path).length +
  bytes(r.orderValue) +
  r.properties.reduce((s, [k, v]) => s + 16 + enc.encode(k).length + bytes(v), 0);

type Entry = { key: Key; path: string; props: Map<string, Json> };
const RESERVED = /\/@/;

// One query call. Path order streams and stops early, descending too when the store scans that way; every other order
// keeps the effective limit's first rows after the cursor, never a full sort, and refuses when the prefix holds more
// than the bound.
export function* queryPage(env: Env, q: Q): G<Outcome> {
  const pathKeyed = q.orderBy === undefined;
  const stream = pathKeyed && (!q.descending || env.scanDescending);
  const down = stream && !!q.descending;
  const dir = q.descending ? -1 : 1;
  const afterCursor = (k: Key, path: string) =>
    !q.cursor || dir * (cmpKey(k, q.cursor.key) || byCodePoint(path, q.cursor.path)) > 0;
  const keyIn = (props: Map<string, Json>, path: string) =>
    pathKeyed ? pathKey(path) : keyOf(props.get(q.orderBy as string));
  const rowOf = (e: Entry): Row => ({
    path: e.path.slice(1),
    properties: [...e.props]
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([k, v]) => [k, env.wire(v)] as [string, Wire]),
    orderValue: pathKeyed ? { tag: "text", val: e.path.slice(1) } : keyWire(e.key),
  });
  const posOf = (e: { key: Key; path: string }) => ({
    orderValue: pathKeyed ? `s:${e.path.slice(1)}` : encodeKey(e.key),
    path: e.path.slice(1),
  });

  let start: string | undefined;
  if (stream && !down && q.cursor) {
    // Every path row is a string key, so a cursor of another type is past them all.
    if (q.cursor.key.rank !== 0) return { kind: "page", page: { objects: [] } };
    const lo =
      byCodePoint(q.cursor.key.v as string, q.cursor.path) < 0 ? q.cursor.key.v : q.cursor.path;
    const k = `/${lo as string}`;
    if (!storable(k) || overBytes(k, env.maxPathBytes + 1))
      return { kind: "page", page: { objects: [] } };
    start = byCodePoint(k, q.prefix) > 0 ? k : undefined;
  }
  if (down && q.cursor && q.cursor.key.rank === 0) {
    // Rows strictly below the cursor; the larger of its two paths is a safe bound, afterCursor trims the rest.
    const hi =
      byCodePoint(q.cursor.key.v as string, q.cursor.path) > 0 ? q.cursor.key.v : q.cursor.path;
    const k = `/${hi as string}`;
    if (!storable(k) || overBytes(k, env.maxPathBytes + 1))
      return { kind: "page", page: { objects: [] } };
    // At or below the prefix's own key nothing under it sorts lower.
    if (byCodePoint(k, q.prefix) <= 0) return { kind: "page", page: { objects: [] } };
    start = k;
  }
  const src = source(env, q.prefix, start, down);

  if (stream) {
    const rows: Row[] = [];
    let size = 0;
    let last: Cand | undefined;
    let cut = false;
    for (;;) {
      const c = yield* src.next();
      if (c === FAIL) return { kind: "fail" };
      if (c === undefined) break;
      if (env.st.n >= env.limit) {
        // Past the bound: a short page at the last row's position, or nothing to advance to.
        if (!last) return { kind: "bound" };
        cut = true;
        break;
      }
      env.st.n++;
      if (RESERVED.test(c.key) || !afterCursor(pathKey(c.key.slice(1)), c.key.slice(1))) continue;
      const props = (yield env.row(c.key, c.o)) as Map<string, Json> | undefined | typeof FAIL;
      if (props === FAIL) return { kind: "fail" };
      // This candidate's ancestor reads took the call past the bound, so its row is not returned: a short page at
      // the last candidate examined, or nothing to advance to.
      if (env.st.n > env.limit) {
        if (!last) return { kind: "bound" };
        cut = true;
        break;
      }
      if (!props) continue;
      if (q.match(props)) {
        const row = rowOf({ key: pathKey(c.key), path: c.key, props });
        const sz = sizeOf(row);
        if (rows.length > 0 && size + sz > PAGE_BYTES) {
          cut = true;
          break;
        }
        rows.push(row);
        size += sz;
      }
      last = c;
      if (rows.length >= q.eff) {
        cut = !src.ended();
        break;
      }
    }
    const cursor = cut && last ? posOf({ key: pathKey(last.key), path: last.key }) : undefined;
    return { kind: "page", page: { objects: rows, ...(cursor ? { cursor } : {}) } };
  }

  const sel: Entry[] = [];
  let overflow = false;
  const before = (a: Entry, b: Entry) =>
    dir * (cmpKey(a.key, b.key) || byCodePoint(a.path, b.path));
  for (;;) {
    const c = yield* src.next();
    if (c === FAIL) return { kind: "fail" };
    if (c === undefined) break;
    if (env.st.n >= env.limit) return { kind: "bound" };
    env.st.n++;
    if (RESERVED.test(c.key)) continue;
    const props = (yield env.row(c.key, c.o)) as Map<string, Json> | undefined | typeof FAIL;
    if (props === FAIL) return { kind: "fail" };
    if (!props || !q.match(props)) continue;
    const e: Entry = { key: keyIn(props, c.key.slice(1)), path: c.key, props };
    if (!afterCursor(e.key, e.path.slice(1))) continue;
    if (sel.length >= q.eff) {
      overflow = true;
      if (before(e, sel[sel.length - 1] as Entry) >= 0) continue;
      sel.pop();
    }
    let lo = 0;
    let hi = sel.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (before(sel[mid] as Entry, e) < 0) lo = mid + 1;
      else hi = mid;
    }
    sel.splice(lo, 0, e);
  }
  // Ancestor reads past the bound are still reads past it.
  if (env.st.n > env.limit) return { kind: "bound" };
  const rows: Row[] = [];
  let size = 0;
  let more = overflow;
  for (const e of sel) {
    const row = rowOf(e);
    const sz = sizeOf(row);
    if (rows.length > 0 && size + sz > PAGE_BYTES) {
      more = true;
      break;
    }
    rows.push(row);
    size += sz;
  }
  const tail = sel[rows.length - 1];
  return {
    kind: "page",
    page: { objects: rows, ...(more && tail ? { cursor: posOf(tail) } : {}) },
  };
}

// Runs a generator that yields store answers: a value continues at once, a promise when it settles, so a `sync`
// store gives a synchronous result.
export function drive<T>(g: G<T>): MaybePromise<T> {
  const step = (r: IteratorResult<unknown, T>): MaybePromise<T> => {
    let cur = r;
    while (!cur.done) {
      const v = cur.value;
      if (isThenable(v)) {
        return Promise.resolve(v).then(
          (x) => step(g.next(x)),
          (e) => step(g.throw(e)),
        );
      }
      cur = g.next(v);
    }
    return cur.value;
  };
  return step(g.next());
}
