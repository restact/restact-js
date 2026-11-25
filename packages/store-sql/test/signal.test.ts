// The request deadline's signal at the SQL store (ADR 0022 section 6, choice 9): every method takes a trailing
// `{ signal }` and checks it before each statement it sends. The Driver gets no signal. The signal is driven by
// hand, and a statement is held with a promise, so no test reads a clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Driver, sqliteDialect, sqlStore } from "../src/index.ts";
import { driverFor, enc, freshDb, obj, verb } from "./helpers.ts";

type Opts = { signal?: AbortSignal };
// The store types do not have the trailing parameter yet; one cast here keeps the call sites plain.
type Loose = Record<string, (...a: unknown[]) => unknown>;
const loose = (s: object) => s as unknown as Loose;

const reason = () => new DOMException("the request deadline passed", "TimeoutError");
const isMeta = (sql: string) => sql.includes("restact_meta");

// A driver that counts what reaches it and can hold one statement until the test lets it go.
function tapped(kind: "sync" | "async", hold?: (sql: string, n: number) => boolean) {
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
        }
      : {
          all: async (s, p) => {
            await run(s);
            return real.all(s, p);
          },
          run: async (s, p) => {
            await run(s);
            return real.run(s, p);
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
      ["verbs", "list", [undefined, undefined]],
      ["verbs", "candidates", ["animals/dogs", undefined]],
      ["verbs", "get", ["animals/dogs", "noise"]],
      ["verbs", "put", [verb(), null]],
      ["verbs", "delete", ["animals/dogs", "noise", "v"]],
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
        const sent = t.calls.slice(before).filter((s) => !isMeta(s));
        assert.deepEqual(
          sent,
          [],
          "the schema probe is the only statement an aborted call may send",
        );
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
