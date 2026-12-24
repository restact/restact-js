// The request deadline's signal at the SQL store (#240): every method takes a trailing
// `{ signal }` and checks it before each statement it sends. The Driver gets no signal. The signal is driven by
// hand, and a statement is held with a promise, so no test reads a clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Driver, sqliteDialect, sqlStore } from "../src/index.ts";
import { driverFor, enc, freshDb, obj, verb } from "./helpers.ts";

type Opts = { signal?: AbortSignal };
// The table-driven cells below call each method by name, so they go through one loose cast.
type Loose = Record<string, (...a: unknown[]) => unknown>;
const loose = (s: object) => s as unknown as Loose;

const reason = () => new DOMException("the request deadline passed", "TimeoutError");
const isMeta = (sql: string) => sql.includes("restact_meta");

// A driver that counts what reaches it and can hold one statement until the test lets it go.
function tapped(kind: "sync" | "async", hold?: (sql: string, n: number) => boolean, per?: number) {
  const db = freshDb();
  const real = driverFor(db, kind);
  const calls: string[] = [];
  let held: { started: Promise<void>; release(): void } | undefined;
  const run = async (sql: string) => {
    calls.push(sql);
    if (hold?.(sql, calls.length) && !held) {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      held = { started: new Promise<void>((r) => (started = r)), release };
      started();
      await gate;
    }
  };
  const driver: Driver =
    kind === "sync"
      ? {
          sync: true,
          all: (s, p) => {
            calls.push(s);
            return real.all(s, p) as Record<string, unknown>[];
          },
          run: (s, p) => {
            calls.push(s);
            return real.run(s, p) as number;
          },
          batch: (stmts) => {
            for (const s of stmts) calls.push(s.sql);
            return real.batch?.(stmts) as number[];
          },
        }
      : {
          ...(per === undefined ? {} : { chunksPerRead: per }),
          all: async (s, p) => {
            await run(s);
            return real.all(s, p);
          },
          run: async (s, p) => {
            await run(s);
            return real.run(s, p);
          },
          batch: async (stmts) => {
            for (const s of stmts) await run(s.sql);
            return (await real.batch?.(stmts)) as number[];
          },
        };
  return { db, driver, calls, held: () => held, store: sqlStore(driver, sqliteDialect) };
}

const attempt = async (f: () => unknown) => {
  try {
    await f(); // a sync store throws; an async one rejects
  } catch (e) {
    return e;
  }
  return undefined;
};

for (const kind of ["sync", "async"] as const) {
  describe(`store-sql signal (${kind} driver)`, () => {
    const key = "k";
    // [store, method, args without the trailing opts]
    const calls: ["objects" | "verbs" | "artifacts", string, unknown[]][] = [
      ["objects", "getObject", ["/a"]],
      ["objects", "getAccess", ["/a"]],
      ["objects", "putObject", ["/a", obj(), null]],
      ["objects", "deleteObject", ["/a", "v"]],
      ["objects", "children", ["/a", undefined]],
      ["objects", "scan", ["/a/", undefined, 5]],
      ["verbs", "list", [undefined, undefined]],
      ["verbs", "candidates", ["animals/dogs", undefined]],
      ["verbs", "get", ["animals/dogs", "noise"]],
      ["verbs", "put", [verb(), null]],
      ["verbs", "delete", ["animals/dogs", "noise", "v"]],
      ["verbs", "putBound", [verb(), null, { path: "/a", version: "v" }]],
      ["verbs", "deleteBound", [{ path: "/a", version: "v" }]],
      ["artifacts", "get", [key]],
      ["artifacts", "put", [key, enc("x")]],
    ];
    for (const [member, method, args] of calls) {
      it(`${member}.${method} with an aborted signal rejects with signal.reason and sends no statement`, async () => {
        const t = tapped(kind);
        const before = t.calls.length;
        const ctl = new AbortController();
        const why = reason();
        ctl.abort(why);
        const err = await attempt(() =>
          loose(t.store[member])[method]?.(...args, { signal: ctl.signal } satisfies Opts),
        );
        assert.equal(err, why);
        assert.deepEqual(t.calls.slice(before), [], "an aborted call sends no statement at all");
      });
    }
  });
}

// An artifact put is the one multi-statement method: it re-checks the signal between its statements, so an abort
// during one statement stops the next. The held statement itself was already issued and finishes.
describe("store-sql signal: an artifact put aborted part-way", () => {
  const CHUNK = 1_048_576;
  const bytes = new Uint8Array(CHUNK * 2 + 5).fill(7); // three chunks
  const isHead = (s: string) => /^\s*SELECT gen FROM restact_artifacts/.test(s);
  const isChunk = (s: string) => /^\s*INSERT INTO restact_artifact_chunks/.test(s);
  const isSwap = (s: string) => /^\s*(UPDATE|INSERT INTO) restact_artifacts\b/.test(s);
  const isDrop = (s: string) => /^\s*DELETE FROM restact_artifact_chunks/.test(s);

  // Holds the nth statement matching `m` of the new put (the old put runs first, unarmed), aborts while it is held,
  // lets it go, and returns what the put sent after that.
  async function cut(m: (s: string) => boolean, n: number) {
    let armed = false;
    let seen = 0;
    const t = tapped("async", (s) => armed && m(s) && ++seen === n);
    const a = t.store.artifacts;
    await loose(a).put?.("k", enc("old"));
    const base = t.calls.length;
    armed = true;
    const ctl = new AbortController();
    const why = reason();
    const put = attempt(() => loose(a).put?.("k", bytes, { signal: ctl.signal }));
    for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(t.held(), "the put reached the statement to hold");
    ctl.abort(why);
    t.held()?.release();
    assert.equal(await put, why);
    const old = async () => new TextDecoder().decode((await a.get("k")) as Uint8Array);
    return { db: t.db, a, sent: t.calls.slice(base), old };
  }

  it("aborted while the head read is held: no chunk is inserted", async () => {
    const { sent, old } = await cut(isHead, 1);
    assert.equal(sent.filter(isChunk).length, 0);
    assert.equal(await old(), "old");
  });

  it("aborted while the second chunk insert is held: it lands, the third never starts, no head swap", async () => {
    const { sent, db, old } = await cut(isChunk, 2);
    assert.equal(sent.filter(isChunk).length, 2);
    assert.equal(sent.filter(isSwap).length, 0, "no head swap");
    assert.equal(sent.filter(isDrop).length, 0);
    assert.equal(await old(), "old", "the old head is unchanged");
    const orphans = db
      .prepare(
        "SELECT COUNT(*) AS n FROM restact_artifact_chunks WHERE gen NOT IN (SELECT gen FROM restact_artifacts)",
      )
      .get() as { n: number };
    assert.equal(Number(orphans.n), 2, "the chunks that landed stay as orphans");
  });

  it("aborted while the last chunk insert is held: still no head swap", async () => {
    const { sent, old } = await cut(isChunk, 3);
    assert.equal(sent.filter(isChunk).length, 3);
    assert.equal(sent.filter(isSwap).length, 0);
    assert.equal(await old(), "old");
  });

  it("aborted while the head swap is held: the swap lands, the old generation is not dropped", async () => {
    const { sent, a } = await cut(isSwap, 1);
    assert.equal(sent.filter(isSwap).length, 1);
    assert.equal(sent.filter(isDrop).length, 0, "the old generation's drop is skipped");
    assert.equal(
      ((await a.get("k")) as Uint8Array).length,
      bytes.length,
      "the swapped head is live",
    );
  });
});

// The first put of a key has no generation to drop, so an abort that lands once the head swap is in does not leave
// anything undone: the write is complete and the put resolves (#240). A replacing put, which still has the old
// generation to drop, rejects (the cell above).
describe("store-sql signal: the first put of a key aborted after its head swap", () => {
  const isSwap = (s: string) => /^\s*(UPDATE|INSERT INTO) restact_artifacts\b/.test(s);
  const isDrop = (s: string) => /^\s*DELETE FROM restact_artifact_chunks/.test(s);

  it("resolves, and the value reads back", async () => {
    const t = tapped("async", (s) => isSwap(s));
    const a = t.store.artifacts;
    const ctl = new AbortController();
    const put = attempt(() => a.put("fresh", enc("first"), { signal: ctl.signal }));
    for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(t.held(), "the put reached its head swap");
    ctl.abort(reason());
    t.held()?.release();
    assert.equal(await put, undefined, "the write landed, so the put resolves");
    assert.equal(t.calls.filter(isDrop).length, 0, "there was nothing to drop");
    assert.equal(new TextDecoder().decode((await a.get("fresh")) as Uint8Array), "first");
  });
});

describe("store-sql signal: an abort while a read-side statement is held", () => {
  const dataStatements = (calls: string[]) => calls.filter((c) => !isMeta(c));

  it("aborted while the schema probe is held: no data statement follows", async () => {
    const t = tapped("async", (s) => isMeta(s));
    const ctl = new AbortController();
    const why = reason();
    const call = attempt(() => t.store.objects.getObject("/a", { signal: ctl.signal }));
    for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(t.held(), "the call reached the schema probe");
    ctl.abort(why);
    t.held()?.release();
    assert.equal(await call, why);
    assert.deepEqual(dataStatements(t.calls), []);
  });

  const isHeadRead = (s: string) =>
    /^\s*SELECT gen, chunks, bytes_len FROM restact_artifacts/.test(s);
  const isChunkRead = (s: string) => /^\s*SELECT bytes FROM restact_artifact_chunks/.test(s);
  for (const per of [undefined, 1]) {
    it(`an artifact get aborted while the head read is held sends no chunk read${per ? " (chunksPerRead 1)" : ""}`, async () => {
      let armed = false;
      const t = tapped("async", (s) => armed && isHeadRead(s), per);
      const a = t.store.artifacts;
      await a.put("k", enc("abc"));
      armed = true;
      const base = t.calls.length;
      const ctl = new AbortController();
      const why = reason();
      const get = attempt(() => a.get("k", { signal: ctl.signal }));
      for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
      assert.ok(t.held(), "the get reached its head read");
      ctl.abort(why);
      t.held()?.release();
      assert.equal(await get, why);
      assert.equal(t.calls.slice(base).filter(isChunkRead).length, 0);
    });
  }

  it("a get aborted between two chunk groups reads no further group", async () => {
    let armed = false;
    let seen = 0;
    const t = tapped("async", (s) => armed && isChunkRead(s) && ++seen === 1, 1);
    const a = t.store.artifacts;
    await a.put("k", new Uint8Array(1_048_576 * 2 + 5).fill(1)); // three chunks, read one per statement
    armed = true;
    const base = t.calls.length;
    const ctl = new AbortController();
    const why = reason();
    const get = attempt(() => a.get("k", { signal: ctl.signal }));
    for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(t.held(), "the get reached its first chunk read");
    ctl.abort(why);
    t.held()?.release();
    assert.equal(await get, why);
    assert.equal(t.calls.slice(base).filter(isChunkRead).length, 1, "only the held group was read");
  });

  it("a torn read's retry sends no head read after the abort", async () => {
    let armed = false;
    const t = tapped("async", (s) => armed && isChunkRead(s));
    const a = t.store.artifacts;
    await a.put("k", enc("old"));
    armed = true;
    const base = t.calls.length;
    const ctl = new AbortController();
    const why = reason();
    const get = attempt(() => a.get("k", { signal: ctl.signal }));
    for (let i = 0; i < 1000 && !t.held(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(t.held(), "the get is holding its chunk read");
    armed = false;
    await a.put("k", enc("new")); // swaps the head and drops the generation the held read is about to read
    ctl.abort(why);
    t.held()?.release();
    assert.equal(await get, why);
    // After the abort the get may not start another read: the put's own head reads came earlier.
    const after = t.calls.slice(base);
    const lastHeadRead = after.map(isHeadRead).lastIndexOf(true);
    const putEnd = after.findIndex((c) => /^\s*DELETE FROM restact_artifact_chunks/.test(c));
    assert.ok(putEnd >= 0 && lastHeadRead < putEnd + 1, "no head read after the put finished");
  });
});
