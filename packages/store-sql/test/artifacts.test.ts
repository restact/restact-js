// The chunked artifact store (ADR 0016 section 6) on real SQLite. Where a test orders the statements of two
// operations, it does so with a gated async driver: each statement waits until the test lets it run.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type Driver, type StoreOptions, sqliteDialect, sqlStore } from "../src/index.ts";
import { type SqliteLike, sqliteStore } from "../src/sqlite.ts";
import {
  type Call,
  driverFor,
  faulty,
  freshDb,
  NEWER,
  NOT_INSTALLED,
  recorder,
  same,
} from "./helpers.ts";

const CHUNK = 1048576;
const MiB = CHUNK;

// xorshift32 words: no two chunks are alike, so a repeated, swapped or truncated chunk changes the bytes.
function fill(seed: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < len; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    if (i + 4 <= len) dv.setUint32(i, x);
    else for (let j = i; j < len; j++) out[j] = (x >>> ((j - i) * 8)) & 255;
  }
  return out;
}

// The one place the member is read, so the missing member is one type error, not many.
const arts = (driver: Driver, opts: StoreOptions = {}) =>
  sqlStore(driver, sqliteDialect, opts).artifacts;
const fresh = (opts: StoreOptions = {}) => {
  const db = freshDb();
  return { db, a: arts(driverFor(db), opts) };
};

type HeadRow = { gen: string; chunks: number; bytes_len: number; put_at: number };
type ChunkRow = { gen: string; i: number; len: number; put_at: number };
const heads = (db: DatabaseSync, key = "k") =>
  db
    .prepare("SELECT gen, chunks, bytes_len, put_at FROM restact_artifacts WHERE key = ?")
    .all(key) as HeadRow[];
const chunkRows = (db: DatabaseSync, key = "k") =>
  db
    .prepare(
      "SELECT gen, i, length(bytes) AS len, put_at FROM restact_artifact_chunks WHERE key = ? ORDER BY gen, i",
    )
    .all(key) as ChunkRow[];

// What must hold after every put has resolved: one head, and chunk rows of its generation only, complete.
function assertConsistent(db: DatabaseSync, key = "k") {
  const hs = heads(db, key);
  assert.equal(hs.length, 1, "exactly one head");
  const h = hs[0] as HeadRow;
  const rows = chunkRows(db, key);
  assert.ok(
    rows.every((r) => r.gen === h.gen),
    "every chunk row belongs to the head's generation (none of g0 or a losing generation remain)",
  );
  assert.deepEqual(
    rows.map((r) => r.i),
    Array.from({ length: Number(h.chunks) }, (_, i) => i),
    "the head's chunks are all present",
  );
  assert.equal(
    rows.reduce((n, r) => n + Number(r.len), 0),
    Number(h.bytes_len),
  );
}

describe("chunking", () => {
  it("5 MiB is 5 chunk rows of 1 MiB, byte for byte", async () => {
    const { db, a } = fresh();
    const big = fill(1, 5 * MiB);
    await a.put("k", big);
    assert.deepEqual(
      chunkRows(db).map((r) => [r.i, Number(r.len)]),
      [0, 1, 2, 3, 4].map((i) => [i, CHUNK]),
    );
    assert.equal(Number(heads(db)[0]?.chunks), 5);
    assert.equal(Number(heads(db)[0]?.bytes_len), 5 * MiB);
    assert.ok(same(await a.get("k"), big));
  });

  it("5 MiB plus 1 byte is 6 chunk rows, the last holding 1 byte", async () => {
    const { db, a } = fresh();
    const big = fill(2, 5 * MiB + 1);
    await a.put("k", big);
    assert.deepEqual(
      chunkRows(db).map((r) => Number(r.len)),
      [CHUNK, CHUNK, CHUNK, CHUNK, CHUNK, 1],
    );
    assert.ok(same(await a.get("k"), big));
  });

  it("a zero-length artifact is a head with no chunk rows and reads back empty, not as a miss", async () => {
    const { db, a } = fresh();
    await a.put("k", new Uint8Array(0));
    assert.equal(heads(db).length, 1);
    assert.equal(Number(heads(db)[0]?.chunks), 0);
    assert.equal(chunkRows(db).length, 0);
    const got = await a.get("k");
    assert.ok(got instanceof Uint8Array, "a hit, not undefined");
    assert.equal(got.byteLength, 0);
  });

  it("replacing 3 chunks with 1 leaves one head and no row of the old generation", async () => {
    const { db, a } = fresh();
    await a.put("k", fill(3, 2 * MiB + 10));
    const old = heads(db)[0]?.gen;
    const small = fill(4, 100);
    await a.put("k", small);
    assertConsistent(db);
    assert.notEqual(heads(db)[0]?.gen, old, "a fresh generation");
    assert.equal(chunkRows(db).length, 1);
    assert.ok(same(await a.get("k"), small));
  });

  it("replacing with a zero-length artifact leaves no chunk rows", async () => {
    const { db, a } = fresh();
    await a.put("k", fill(5, MiB + 1));
    await a.put("k", new Uint8Array(0));
    assertConsistent(db);
    assert.equal(chunkRows(db).length, 0);
    assert.equal((await a.get("k"))?.byteLength, 0);
  });
});

describe("a torn artifact reads as a miss, never as partial bytes and never as an error", () => {
  const seed = async () => {
    const f = fresh();
    await f.a.put("k", fill(6, 2 * MiB + 5)); // 3 chunks
    return f;
  };
  it("a chunk row deleted by hand", async () => {
    const { db, a } = await seed();
    assert.equal(
      db.prepare("DELETE FROM restact_artifact_chunks WHERE key = 'k' AND i = 1").run().changes,
      1,
    );
    assert.ok((await a.get("k")) === undefined, "a miss");
  });
  for (const [label, sql] of [
    ["chunks too high", "UPDATE restact_artifacts SET chunks = chunks + 1"],
    ["chunks too low", "UPDATE restact_artifacts SET chunks = chunks - 1"],
    ["bytes_len too high", "UPDATE restact_artifacts SET bytes_len = bytes_len + 1"],
    ["bytes_len too low", "UPDATE restact_artifacts SET bytes_len = bytes_len - 1"],
  ] as const) {
    it(`the head's ${label}`, async () => {
      const { db, a } = await seed();
      assert.equal(db.prepare(sql).run().changes, 1);
      assert.ok((await a.get("k")) === undefined, "a miss");
    });
  }
  it("a put heals the key", async () => {
    const { db, a } = await seed();
    db.prepare("DELETE FROM restact_artifact_chunks WHERE key = 'k' AND i = 0").run();
    assert.ok((await a.get("k")) === undefined, "a miss");
    const fix = fill(7, 3 * MiB);
    await a.put("k", fix);
    assertConsistent(db);
    assert.ok(same(await a.get("k"), fix));
  });
});

// ---- ordering the statements of two operations ---------------------------------------------------------------

type Kind = "meta" | "head" | "chunkRead" | "chunkInsert" | "swap" | "cleanup" | "other";
const kindOf = (sql: string): Kind => {
  if (/restact_meta\b/.test(sql)) return "meta";
  const chunks = /restact_artifact_chunks\b/.test(sql);
  if (/^\s*DELETE/i.test(sql)) return "cleanup";
  if (/^\s*SELECT/i.test(sql)) return chunks ? "chunkRead" : "head";
  if (/^\s*INSERT/i.test(sql) && chunks) return "chunkInsert";
  if (/^\s*(INSERT|UPDATE)/i.test(sql)) return "swap"; // on the head table: the CAS or the insert-if-absent
  return "other";
};

// One store over a driver whose statements wait, once `gated`, until `step` lets them run against the database.
class Actor {
  gated = false;
  executed = 0;
  readonly store: ReturnType<typeof sqlStore>;
  private pending?: { sql: string; go(): void };
  private settled = false;
  private result?: { ok: true; value: unknown } | { ok: false; error: unknown };
  private wake?: () => void;

  constructor(db: DatabaseSync, opts: StoreOptions = {}) {
    const real = driverFor(db);
    const gate = (sql: string, exec: () => unknown) => {
      const run = () => {
        this.executed++;
        return exec();
      };
      if (!this.gated) return Promise.resolve().then(run);
      return new Promise((res, rej) => {
        this.pending = {
          sql,
          go: () => {
            this.pending = undefined;
            try {
              res(run());
            } catch (e) {
              rej(e);
            }
          },
        };
        this.notify();
      });
    };
    const driver: Driver = {
      all: (s, p) => gate(s, () => real.all(s, p)) as Promise<Record<string, unknown>[]>,
      run: (s, p) => gate(s, () => real.run(s, p)) as Promise<number>,
    };
    this.store = sqlStore(driver, sqliteDialect, opts);
  }
  private notify() {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }
  start(op: Promise<unknown>) {
    this.settled = false;
    this.result = undefined;
    op.then(
      (value) => {
        this.result = { ok: true, value };
        this.settled = true;
        this.notify();
      },
      (error) => {
        this.result = { ok: false, error };
        this.settled = true;
        this.notify();
      },
    );
  }
  async peek(): Promise<Kind | "done"> {
    for (;;) {
      if (this.pending) return kindOf(this.pending.sql);
      if (this.settled) return "done";
      await new Promise<void>((r) => {
        this.wake = r;
      });
    }
  }
  async step(): Promise<Kind> {
    const k = await this.peek();
    assert.notEqual(k, "done", "the operation ended before the step the test wanted");
    this.pending?.go();
    return k as Kind;
  }
  // Run statements up to and including the next one of this kind.
  async through(kind: Kind) {
    while ((await this.step()) !== kind);
  }
  // Run statements until the next one is of this kind, leaving it unrun.
  async until(kind: Kind) {
    while ((await this.peek()) !== kind) await this.step();
  }
  async finish(): Promise<unknown> {
    while ((await this.peek()) !== "done") await this.step();
    const r = this.result;
    if (!r?.ok) throw (r as { error: unknown }).error;
    return r.value;
  }
}

// A store that is warmed up (its one-time schema check done) and then gated.
async function actor(db: DatabaseSync, opts: StoreOptions = {}) {
  const a = new Actor(db, opts);
  await a.store.artifacts.get("warm-up");
  a.gated = true;
  return a;
}
const putOn = (a: Actor, key: string, bytes: Uint8Array) =>
  a.start(Promise.resolve(a.store.artifacts.put(key, bytes)));
const getOn = (a: Actor, key: string) => a.start(Promise.resolve(a.store.artifacts.get(key)));

describe("two puts of one key, statements interleaved", () => {
  const SEED = fill(10, 1000); // g0: one chunk
  const A = fill(11, MiB + 5); // two chunks
  const B = fill(12, 2 * MiB + 9); // three chunks
  type Step = `${"A" | "B"}.${"head" | "swap" | "chunks" | "end"}`;
  // head: run through the head read. swap: through the swap. chunks: through the last chunk insert, the swap unrun.
  // end: to the end. Why these: every point where the swap, the winner's cleanup and a rival's chunk inserts can
  // fall relative to each other, with the winner decided by compare-and-swap alone.
  const orderings: [string, Step[], "A" | "B"][] = [
    [
      "both read the same head, A swaps and cleans up before B swaps",
      ["A.head", "B.head", "A.end", "B.end"],
      "A",
    ],
    [
      "B writes its chunks between A's swap and A's cleanup, having read the head earlier",
      ["B.head", "A.swap", "B.chunks", "A.end", "B.end"],
      "A",
    ],
    [
      "A swaps, B reads A's head and wins before A's cleanup runs (A's cleanup must not touch B's chunks)",
      ["A.swap", "B.end", "A.end"],
      "B",
    ],
    [
      "A swaps, B reads A's head and writes its chunks, A cleans up, then B swaps",
      ["A.swap", "B.chunks", "A.end", "B.end"],
      "B",
    ],
    [
      "both read the head, B completes first (its swap wins), then A's chunks and swap lose and A deletes its own",
      ["A.head", "B.head", "B.end", "A.end"],
      "B",
    ],
    [
      "B writes its chunks before A swaps, then A wins and B loses",
      ["A.head", "B.head", "B.chunks", "A.end", "B.end"],
      "A",
    ],
  ];
  for (const seeded of [false, true]) {
    for (const [name, steps, winner] of orderings) {
      it(`${seeded ? "an existing head" : "no head"}: ${name}`, async () => {
        const db = freshDb();
        if (seeded) await arts(driverFor(db)).put("k", SEED);
        const acts = { A: await actor(db), B: await actor(db) };
        putOn(acts.A, "k", A);
        putOn(acts.B, "k", B);
        for (const s of steps) {
          const [who, what] = s.split(".") as ["A" | "B", string];
          const act = acts[who];
          if (what === "head") await act.through("head");
          else if (what === "swap") await act.through("swap");
          else if (what === "chunks") await act.until("swap");
          else await act.finish();
        }
        await acts.A.finish(); // a loser resolves as well
        await acts.B.finish();
        assertConsistent(db);
        const got = await arts(driverFor(db)).get("k");
        assert.ok(got !== undefined, "never a miss");
        assert.ok(same(got, A) || same(got, B), "one input, whole");
        assert.ok(
          same(got, winner === "A" ? A : B),
          `the compare-and-swap winner (${winner}) holds the key`,
        );
      });
    }
  }
});

describe("get while a put replaces the artifact", () => {
  const OLD = fill(20, 2 * MiB + 3);
  const X = fill(21, 500);
  const Y = fill(22, MiB + 77);

  it("between the head read and the chunk reads: the re-read returns the new bytes whole", async () => {
    const db = freshDb();
    const w = arts(driverFor(db, "async"));
    await w.put("k", OLD);
    const r = await actor(db);
    getOn(r, "k");
    await r.through("head");
    await w.put("k", X);
    assert.ok(same((await r.finish()) as Uint8Array, X), "the new bytes, not a miss, not a mix");
  });

  it("after the first chunk read: still whole, never a mix of two generations", async () => {
    const db = freshDb();
    const w = arts(driverFor(db, "async"));
    await w.put("k", OLD);
    const r = await actor(db);
    getOn(r, "k");
    await r.through("chunkRead"); // a store that reads one statement per chunk has read chunk 0 only
    await w.put("k", X);
    const got = (await r.finish()) as Uint8Array | undefined;
    assert.ok(same(got, X) || same(got, OLD), "one value whole");
  });

  it("the head moving twice during one get returns the newest bytes whole", async () => {
    const db = freshDb();
    const w = arts(driverFor(db, "async"));
    await w.put("k", OLD);
    const r = await actor(db);
    getOn(r, "k");
    await r.through("head");
    await w.put("k", X);
    await r.through("head"); // the re-read of the head
    await w.put("k", Y); // moves again before the reader's chunks are read
    assert.ok(
      same((await r.finish()) as Uint8Array, Y),
      "the generation changed, so the get reads again",
    );
  });
});

describe("the statements the store sends", () => {
  const ns = "tenant-é'; DROP TABLE restact_artifacts; --";
  const run = async () => {
    const db = freshDb();
    const rec = recorder(db);
    const a = arts(rec.driver, { namespace: ns });
    const big = fill(30, 2 * MiB + 1);
    rec.calls.length = 0;
    await a.put("k", big);
    await a.put("k", fill(31, 10));
    await a.get("k");
    await a.get("missing");
    return { db, rec };
  };
  it("every statement binds the namespace and none interpolates it", async () => {
    const { rec } = await run();
    assert.ok(rec.calls.length >= 8, `statements were recorded (${rec.calls.length})`);
    for (const c of rec.calls) {
      assert.ok(c.params.includes(ns), `binds the namespace: ${c.sql}`);
      assert.ok(!c.sql.includes("DROP"), `never interpolates it: ${c.sql}`);
    }
  });
  it("one INSERT per chunk: no statement holds more than one chunk's bytes", async () => {
    const { rec } = await run();
    const inserts = rec.calls.filter((c) => kindOf(c.sql) === "chunkInsert");
    assert.equal(inserts.length, 3 + 1, "3 chunks of the first put, 1 of the second");
    for (const c of rec.calls) {
      const blobs = c.params.filter((p) => ArrayBuffer.isView(p)) as Uint8Array[];
      assert.ok(blobs.length <= 1, `at most one blob: ${c.sql}`);
      assert.ok(
        blobs.every((b) => b.byteLength <= CHUNK),
        "a blob is at most one chunk",
      );
    }
    assert.deepEqual(
      inserts
        .slice(0, 3)
        .map((c) => (c.params.find((p) => ArrayBuffer.isView(p)) as Uint8Array).byteLength),
      [CHUNK, CHUNK, 1],
    );
  });
  it("no transaction statement and no RETURNING", async () => {
    const { rec } = await run();
    for (const c of rec.calls) {
      assert.ok(!/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|RETURNING)\b/i.test(c.sql), c.sql);
    }
  });
});

describe("the swap is judged by rows changed", () => {
  // The database runs every statement; only the swap's reported count (and, for a loss, its effect) is replaced.
  function judged(db: DatabaseSync, mode: "win-bigint" | "lose") {
    let armed = false;
    let hits = 0;
    const like: SqliteLike = {
      prepare(sql) {
        const st = db.prepare(sql);
        return {
          all: (...p) => st.all(...(p as never[])),
          run: (...p) => {
            if (!armed || kindOf(sql) !== "swap") return st.run(...(p as never[]));
            hits++;
            if (mode === "lose") return { changes: 0 }; // as if a rival moved the head first; nothing written
            st.run(...(p as never[]));
            return { changes: 1n };
          },
        };
      },
    };
    const store = sqliteStore(like);
    armed = true;
    return { a: store.artifacts, hits: () => hits };
  }
  it("{ changes: 1n } wins: the new bytes are the head and the old generation is deleted", async () => {
    const db = freshDb();
    await arts(driverFor(db)).put("k", fill(40, MiB + 1));
    const { a, hits } = judged(db, "win-bigint");
    const nu = fill(41, 2 * MiB + 1);
    await a.put("k", nu);
    assert.equal(hits(), 1, "the swap was intercepted exactly once");
    assertConsistent(db);
    assert.ok(same(await a.get("k"), nu));
  });
  it("{ changes: 0 } loses: the loser's chunks are deleted and the old head still reads", async () => {
    const db = freshDb();
    const old = fill(42, MiB + 1);
    await arts(driverFor(db)).put("k", old);
    const { a, hits } = judged(db, "lose");
    await a.put("k", fill(43, 2 * MiB + 1));
    assert.equal(hits(), 1, "the swap was intercepted exactly once");
    assertConsistent(db);
    assert.ok(same(await a.get("k"), old), "the loser did not delete the winner's chunks");
  });
  it("{ changes: 0 } on the first put (no head) loses too and leaves no chunk rows", async () => {
    const db = freshDb();
    const { a, hits } = judged(db, "lose");
    await a.put("k", fill(44, MiB + 1));
    assert.equal(hits(), 1);
    assert.equal(chunkRows(db).length, 0);
  });
});

describe("put_at", () => {
  it("the head's is the time of the swap and each chunk row's the time of its insert, in integer ms", async () => {
    const db = freshDb();
    const log: Call[] = [];
    // The clock moves with every statement run, so a time read earlier than the statement it dates is visible.
    const a = arts(driverFor(db, "sync", log), { now: () => 1_000_000 + log.length });
    await a.put("k", fill(50, 2 * MiB + 1));
    const rows = chunkRows(db);
    assert.equal(rows.length, 3);
    const puts = rows.map((r) => Number(r.put_at));
    assert.ok(puts.every(Number.isInteger));
    assert.ok(puts[0] !== undefined && puts[0] > 1_000_000);
    assert.ok(
      puts[1] !== undefined && puts[2] !== undefined && puts[0] < puts[1] && puts[1] < puts[2],
      puts.join(),
    );
    const head = Number(heads(db)[0]?.put_at);
    assert.ok(Number.isInteger(head));
    assert.ok(head > (puts[2] as number), "the swap came after the last chunk insert");
    // Exactly: the swap is the statement after the last chunk insert.
    const swapAt = log.findIndex((c) => kindOf(c.sql) === "swap");
    assert.equal(head, 1_000_000 + swapAt, "the clock at the swap statement");
  });
});

describe("namespaces", () => {
  it("one key under two namespaces reads back per namespace; a replace deletes only its own chunks", async () => {
    const db = freshDb();
    const a = arts(driverFor(db), { namespace: "a" });
    const b = arts(driverFor(db), { namespace: "b" });
    const none = arts(driverFor(db));
    const va = fill(60, 2 * MiB + 3);
    const vb = fill(61, 10);
    await a.put("k", va);
    await b.put("k", vb);
    assert.ok(same(await a.get("k"), va));
    assert.ok(same(await b.get("k"), vb));
    assert.ok((await none.get("k")) === undefined, "the default namespace is a third tenant");
    await b.put("k", fill(62, 20));
    assert.ok(same(await a.get("k"), va), "b's replace left a's chunks alone");
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM restact_artifact_chunks WHERE ns = 'a'").get()?.n,
      3,
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM restact_artifacts").get()?.n, 2);
  });
});

describe("a key the store cannot hold is refused before any statement", () => {
  for (const bad of ["a\u0000b", "a\ud800b", "\udc00", "a\ud800"]) {
    it(JSON.stringify(bad), async () => {
      const db = freshDb();
      const rec = recorder(db);
      const a = arts(rec.driver);
      assert.ok(a, "the store has artifacts");
      rec.calls.length = 0;
      for (const [what, op] of [
        ["put", () => a.put(bad, new Uint8Array([1]))],
        ["get", () => a.get(bad)],
      ] as const) {
        let refused = false;
        try {
          await op();
        } catch {
          refused = true;
        }
        assert.ok(refused, `${what} refuses`);
      }
      assert.equal(rec.calls.length, 0, "the driver was never called");
    });
  }
});

describe("bytes in and out", () => {
  it("come back as a plain Uint8Array, a fresh copy each time", async () => {
    const { a } = fresh();
    const input = new Uint8Array(new ArrayBuffer(64), 8, 20); // a view into a larger buffer
    input.set(fill(70, 20));
    const want = Uint8Array.from(input);
    await a.put("k", input);
    input.fill(0xaa); // the caller reuses its array
    const one = (await a.get("k")) as Uint8Array;
    assert.equal(Object.getPrototypeOf(one), Uint8Array.prototype, "not a Buffer");
    assert.ok(same(one, want), "put copied the input");
    one.fill(0xaa);
    const two = (await a.get("k")) as Uint8Array;
    assert.ok(same(two, want), "mutating a result changed nothing stored");
    assert.notEqual(one.buffer, two.buffer, "each get is its own copy");
  });
  it("a multi-chunk result is a plain Uint8Array of exactly its length", async () => {
    const { a } = fresh();
    const big = fill(71, 2 * MiB + 1);
    await a.put("k", big);
    const got = (await a.get("k")) as Uint8Array;
    assert.equal(Object.getPrototypeOf(got), Uint8Array.prototype);
    assert.equal(got.byteLength, big.byteLength);
    assert.ok(same(got, big));
  });
});

describe("the schema check covers artifacts", () => {
  const setMeta = (db: DatabaseSync, key: string, value: number) =>
    db.prepare("UPDATE restact_meta SET value = ? WHERE key = ?").run(value, key);
  it("compat 4: get and put reject with the schema error, not undefined, and write nothing", async () => {
    const db = freshDb();
    setMeta(db, "schema", 4);
    setMeta(db, "compat", 4);
    const a = arts(driverFor(db, "async"));
    assert.ok(a, "the store has artifacts");
    await assert.rejects(async () => a.get("k"), { message: NEWER(4) });
    await assert.rejects(async () => a.put("k", new Uint8Array([1])), { message: NEWER(4) });
    assert.equal(db.prepare("SELECT count(*) AS n FROM restact_artifacts").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM restact_artifact_chunks").get()?.n, 0);
  });
  it("a table set that was never created: get and put reject with the schema error", async () => {
    const a = arts(driverFor(freshDb({ schema: false }), "async"));
    assert.ok(a, "the store has artifacts");
    await assert.rejects(async () => a.get("k"), { message: NOT_INSTALLED() });
    await assert.rejects(async () => a.put("k", new Uint8Array([1])), { message: NOT_INSTALLED() });
  });
  it("a missing artifact table is a rejection, never a miss", async () => {
    const { db, a } = fresh();
    await a.put("k", fill(80, 10));
    db.exec("DROP TABLE restact_artifact_chunks");
    await assert.rejects(async () => a.get("k"));
    await assert.rejects(async () => a.put("k2", new Uint8Array([1])));
    db.exec("DROP TABLE restact_artifacts");
    await assert.rejects(async () => a.get("k"));
  });
});

describe("put copies its input before it returns", () => {
  // The async driver runs every statement after put() has returned, so the caller can reuse its buffer meanwhile.
  for (const [label, make] of [
    ["a Buffer", (b: Uint8Array) => Buffer.from(b)],
    ["a plain Uint8Array", (b: Uint8Array) => Uint8Array.from(b)],
  ] as const) {
    for (const len of [100, 2 * MiB + 5]) {
      it(`${label} of ${len} bytes mutated before the promise settles`, async () => {
        const db = freshDb();
        const a = arts(driverFor(db, "async"));
        const want = fill(90, len);
        const input = make(want);
        const p = a.put("k", input);
        input.fill(9);
        await p;
        assert.ok(
          same(await a.get("k"), want),
          "the bytes passed to put, not the buffer's later contents",
        );
      });
    }
  }
});

describe("chunks are read in order of i", () => {
  it("get of 3 chunks returns the bytes in order when the database may return rows in any order", async () => {
    const db = freshDb();
    const real = driverFor(db);
    let chunkReads = 0;
    const driver: Driver = {
      ...real,
      all: (sql, p) => {
        const rows = real.all(sql, p) as Record<string, unknown>[];
        if (kindOf(sql) !== "chunkRead") return rows;
        chunkReads++;
        // The wrapper keys on the SQL text: rows are reversed unless the statement has ORDER BY i.
        if (/ORDER\s+BY[^;]*\bi\b/i.test(sql)) return rows;
        return [...rows].reverse();
      },
    };
    const a = arts(driver);
    const big = fill(91, 2 * MiB + 5);
    await a.put("k", big);
    assert.ok(same(await a.get("k"), big));
    assert.ok(chunkReads >= 1, "the chunk read went through the wrapper");
  });
});

describe("a driver that misreports the swap", () => {
  for (const seeded of [false, true]) {
    it(`${seeded ? "an existing head" : "no head"}: swap lands but reports 0 rows, head chunks survive`, async () => {
      const db = freshDb();
      if (seeded) await arts(driverFor(db)).put("k", fill(92, 10));
      const real = driverFor(db);
      let swaps = 0;
      const driver: Driver = {
        ...real,
        run: (sql, p) => {
          const n = real.run(sql, p) as number;
          if (kindOf(sql) !== "swap") return n;
          swaps++;
          return 0;
        },
      };
      const a = arts(driver);
      const nu = fill(93, MiB + 7);
      await a.put("k", nu);
      assert.equal(swaps, 1, "the swap was intercepted");
      assert.equal(heads(db)[0]?.chunks, 2, "the swap did land");
      assert.ok(
        same(await a.get("k"), nu),
        "a loser's delete never removes a generation a head names",
      );
    });
  }
});

describe("put resolves to nothing", () => {
  it("over a sync driver it returns undefined, not a row count", async () => {
    const a = arts(driverFor(freshDb()));
    assert.equal(a.put("k", fill(94, 10)), undefined, "first put");
    assert.equal(a.put("k", fill(95, MiB + 1)), undefined, "a replace");
  });
  it("over an async driver it resolves to undefined", async () => {
    const a = arts(driverFor(freshDb(), "async"));
    assert.equal(await a.put("k", fill(94, 10)), undefined, "first put");
    assert.equal(await a.put("k", fill(95, MiB + 1)), undefined, "a replace");
  });
});

describe("a chunk insert must report exactly one row changed", () => {
  // The wrapper runs the insert for real (the row is stored) and reports 0: a driver that lies, so the reported count
  // is what the store must act on.
  const wrap = (db: DatabaseSync, kind: "sync" | "async", target: number) => {
    const real = driverFor(db);
    let inserts = 0;
    const log: string[] = [];
    const run = (sql: string, p: readonly unknown[]) => {
      const n = real.run(sql, p) as number;
      log.push(kindOf(sql));
      if (kindOf(sql) !== "chunkInsert") return n;
      return inserts++ === target ? 0 : n;
    };
    const driver: Driver =
      kind === "sync"
        ? { ...real, run }
        : {
            all: (s, p) => Promise.resolve(real.all(s, p)),
            run: (s, p) => Promise.resolve(run(s, p)),
          };
    return { driver, log, inserts: () => inserts };
  };
  for (const kind of ["sync", "async"] as const) {
    for (const [which, target] of [
      ["first", 0],
      ["middle", 1],
      ["last", 2],
    ] as const) {
      for (const seeded of [false, true]) {
        it(`${kind}, ${which} of 3 chunks reports 0, ${seeded ? "old bytes" : "no artifact"}: no swap`, async () => {
          const db = freshDb();
          const old = fill(96, 20);
          if (seeded) await arts(driverFor(db)).put("k", old);
          const w = wrap(db, kind, target);
          const a = arts(w.driver);
          w.log.length = 0;
          await assert.rejects(async () => a.put("k", fill(97, 2 * MiB + 5)));
          assert.equal(w.inserts(), target + 1, "no chunk insert is issued after the failing one");
          assert.ok(!w.log.includes("swap"), "the head swap was never issued");
          const got = await arts(driverFor(db)).get("k");
          if (seeded) assert.ok(same(got, old), "the old bytes still read whole");
          else assert.ok(got === undefined, "a miss");
        });
      }
    }
  }
  it("a bigint 1n from the driver is one row", async () => {
    const db = freshDb();
    let inserts = 0;
    const like: SqliteLike = {
      prepare(sql) {
        const st = db.prepare(sql);
        return {
          all: (...p) => st.all(...(p as never[])),
          run: (...p) => {
            const r = st.run(...(p as never[]));
            if (kindOf(sql) === "chunkInsert") inserts++;
            return { changes: BigInt(r.changes) };
          },
        };
      },
    };
    const a = sqliteStore(like).artifacts;
    const nu = fill(98, 2 * MiB + 5);
    await a.put("k", nu);
    assert.equal(inserts, 3, "the chunk inserts went through the wrapper");
    assert.ok(same(await a.get("k"), nu));
  });
});

// Only the head swap may call a failure a lost race, and only when the driver says so (`lostRace`).
describe("artifact puts and lostRace", () => {
  const X = Object.assign(new Error("x"), { code: "X" });
  const isX = (e: unknown) => (e as { code?: string }).code === "X";
  const swap = (sql: string) =>
    /^(UPDATE restact_artifacts SET|INSERT INTO restact_artifacts \()/.test(sql);
  const chunkInsert = (sql: string) => sql.startsWith("INSERT INTO restact_artifact_chunks ");
  const cleanup = (sql: string) => sql.startsWith("DELETE FROM restact_artifact_chunks ");
  const gens = (db: DatabaseSync) =>
    Number(
      (
        db.prepare("SELECT count(DISTINCT gen) AS n FROM restact_artifact_chunks").get() as {
          n: unknown;
        }
      ).n,
    );

  for (const kind of ["sync", "async"] as const) {
    describe(`${kind} driver`, () => {
      it("a swap failure lostRace accepts is a lost put: it resolves, drops its chunks, old head stays", async () => {
        const db = freshDb();
        const old = fill(1, MiB + 5);
        await sqliteStore(db).artifacts.put("k", old);
        const f = faulty(db, kind, swap, X, isX);
        const s = sqlStore(f.driver, sqliteDialect);
        await (async () => s.artifacts.put("k", fill(2, MiB + 5)))();
        assert.deepEqual(f.seen, [X]);
        assert.equal(f.state.fired, 1);
        assert.ok(same(await s.artifacts.get("k"), old), "the old artifact stays whole");
        assert.equal(gens(db), 1, "the loser's own chunks are gone");
      });

      it("the insert of a first head is a conditional write too", async () => {
        const db = freshDb();
        const f = faulty(db, kind, swap, X, isX);
        const s = sqlStore(f.driver, sqliteDialect);
        await (async () => s.artifacts.put("k", fill(2, 100)))();
        assert.deepEqual(f.seen, [X]);
        assert.ok((await s.artifacts.get("k")) === undefined, "a miss");
        assert.equal(gens(db), 0);
      });

      it("a chunk insert failure rejects with that error, issues no swap, old artifact stays whole", async () => {
        const db = freshDb();
        const old = fill(1, MiB + 5);
        await sqliteStore(db).artifacts.put("k", old);
        const f = faulty(db, kind, chunkInsert, X, () => true);
        const s = sqlStore(f.driver, sqliteDialect);
        await assert.rejects(
          async () => s.artifacts.put("k", fill(2, MiB + 5)),
          (e) => e === X,
        );
        assert.deepEqual(f.seen, [], "lostRace is not asked");
        assert.equal(f.calls.filter(swap).length, 0, "the swap is never issued");
        assert.ok(same(await s.artifacts.get("k"), old), "the old artifact stays whole");
      });

      it("a cleanup failure after the swap rejects with that error, and the new bytes read whole", async () => {
        const db = freshDb();
        await sqliteStore(db).artifacts.put("k", fill(1, MiB + 5));
        const next = fill(2, MiB + 7);
        const f = faulty(db, kind, cleanup, X, () => true);
        const s = sqlStore(f.driver, sqliteDialect);
        await assert.rejects(
          async () => s.artifacts.put("k", next),
          (e) => e === X,
        );
        assert.deepEqual(f.seen, []);
        assert.ok(
          same(await sqliteStore(db).artifacts.get("k"), next),
          "the new artifact is stored whole",
        );
      });
    });
  }
});
