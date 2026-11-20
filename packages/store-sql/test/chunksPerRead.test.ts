// The optional Driver.chunksPerRead (ADR 0016 section 6): `get` reads the chunk rows in groups by a range on `i`.
// Over node:sqlite wrapped as an async driver, so the statements are countable and a writer can be interposed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactStoreContract } from "@restact/core/contract";
import { type Driver, sqliteDialect, sqlStore } from "../src/index.ts";
import { driverFor, freshDb, same } from "./helpers.ts";

const MiB = 1_048_576;
// Distinct per seed, so a swapped or mixed chunk changes the bytes.
const fill = (seed: number, len: number) =>
  Uint8Array.from({ length: len }, (_, i) => (i * 7 + seed * 31 + (i >> 8)) & 255);

const isChunkRead = (sql: string) =>
  /^\s*SELECT/i.test(sql) && sql.includes("restact_artifact_chunks");
const isHeadRead = (sql: string) => /^\s*SELECT/i.test(sql) && /FROM restact_artifacts\b/.test(sql);

type Tap = {
  // Runs before the statement reaches the database (async, so a writer can finish first).
  before?: (sql: string, n: { head: number; chunk: number }) => Promise<void>;
  // May replace the rows a statement returned (async, so a writer can run in the gap).
  after?: (
    sql: string,
    rows: Record<string, unknown>[],
    n: { head: number; chunk: number },
  ) => Promise<Record<string, unknown>[]>;
};
function wrapped(db = freshDb(), cpr?: number, tap: Tap = {}) {
  const real = driverFor(db, "async");
  const n = { head: 0, chunk: 0 };
  const chunkRows: number[] = [];
  const driver: Driver = {
    ...real,
    ...(cpr === undefined ? {} : { chunksPerRead: cpr }),
    all: async (sql, p) => {
      if (isHeadRead(sql)) n.head++;
      if (isChunkRead(sql)) n.chunk++;
      if (tap.before) await tap.before(sql, n);
      let rows = (await real.all(sql, p)) as Record<string, unknown>[];
      if (tap.after) rows = await tap.after(sql, rows, n);
      if (isChunkRead(sql)) chunkRows.push(rows.length);
      return rows;
    },
  };
  return { db, n, chunkRows, store: sqlStore(driver, sqliteDialect).artifacts };
}

for (const cpr of [1, 2]) {
  artifactStoreContract(
    { describe, it },
    `chunksPerRead ${cpr}`,
    () => wrapped(undefined, cpr).store,
  );
}

describe("get reads the chunk rows in groups of chunksPerRead", () => {
  for (const [cpr, chunks, statements] of [
    [1, 5, 5],
    [2, 5, 3],
    [2, 4, 2],
    [3, 2, 1],
  ] as const) {
    it(`${chunks} chunks at chunksPerRead ${cpr} take ${statements} chunk statements of at most ${cpr} rows`, async () => {
      const w = wrapped(undefined, cpr);
      const data = fill(cpr, (chunks - 1) * MiB + 99);
      await w.store.put("k", data);
      w.chunkRows.length = 0;
      assert.ok(same(await w.store.get("k"), data), "bytes in order");
      assert.equal(w.chunkRows.length, statements);
      assert.ok(
        w.chunkRows.every((r) => r >= 1 && r <= cpr),
        `row counts ${w.chunkRows}`,
      );
      assert.equal(
        w.chunkRows.reduce((a, b) => a + b, 0),
        chunks,
      );
    });
  }

  it("without the member, get issues exactly one chunk statement", async () => {
    const w = wrapped();
    const data = fill(9, 3 * MiB + 5);
    await w.store.put("k", data);
    w.chunkRows.length = 0;
    assert.ok(same(await w.store.get("k"), data));
    assert.deepEqual(w.chunkRows, [4]);
  });
});

describe("a group that comes back short is a torn read", () => {
  // Drops the last row of the first chunk statement of each pass in `passes` (a pass starts at each head read).
  const shortOn = (passes: number[]) => {
    const dropped = new Set<number>();
    return {
      after: async (sql: string, rows: Record<string, unknown>[], n: { head: number }) => {
        if (!isChunkRead(sql) || !passes.includes(n.head) || dropped.has(n.head)) return rows;
        dropped.add(n.head);
        return rows.slice(0, -1);
      },
    };
  };
  const data = fill(3, 2 * MiB + 17);

  it("reads the head again once, and returns the bytes when the second pass is whole", async () => {
    const w = wrapped(undefined, 2, shortOn([1]));
    await w.store.put("k", data);
    w.n.head = 0;
    assert.ok(same(await w.store.get("k"), data));
    assert.equal(w.n.head, 2, "the head is read twice");
  });

  it("is a miss when the second pass is short too, after exactly two head reads", async () => {
    const w = wrapped(undefined, 2, shortOn([1, 2]));
    await w.store.put("k", data);
    w.n.head = 0;
    assert.ok((await w.store.get("k")) === undefined, "a miss");
    assert.equal(w.n.head, 2, "one retry and no more");
  });
});

describe("a put that replaces the artifact during a get", () => {
  const OLD = fill(1, 3 * MiB + 5);
  const NEW = fill(2, 3 * MiB + 5); // the same shape, so only the bytes tell the generations apart

  // The writer finishes before the retry, so each outcome is fixed: a read that sees the swap re-reads and returns
  // NEW, and a read whose last group was already in hand returns OLD.
  for (const [cpr, gap, want, where] of [
    [1, 1, NEW, "between two groups"],
    [1, 2, NEW, "between two groups"],
    [2, 1, NEW, "between two groups"],
    [2, 2, OLD, "after the last group"],
  ] as const) {
    it(`chunksPerRead ${cpr}, writer ${where} (statement ${gap}): ${want === NEW ? "new" : "old"} whole`, async () => {
      const db = freshDb();
      const writer = wrapped(db).store;
      let fired = 0;
      const w = wrapped(db, cpr, {
        after: async (sql, rows, n) => {
          if (isChunkRead(sql) && n.chunk === gap && fired === 0) {
            fired++;
            await writer.put("k", NEW);
          }
          return rows;
        },
      });
      await w.store.put("k", OLD);
      w.n.chunk = 0;
      const got = await w.store.get("k");
      assert.equal(fired, 1, "the writer ran during the get");
      assert.ok(same(got, want), "the whole value, never a mix and never a miss");
    });
  }
});

describe("a head whose chunk count is not a whole number", () => {
  const LIMIT = 30;
  for (const bad of ["abc", "NaN", 1.5, -1]) {
    for (const cpr of [undefined, 1]) {
      it(`${typeof bad === "string" ? `"${bad}"` : String(bad)} with ${cpr === undefined ? "the single SELECT" : "chunksPerRead 1"}: undefined, after a bounded read`, async () => {
        const db = freshDb();
        let statements = 0;
        const w = wrapped(db, cpr, {
          // A guard, so a regression rejects instead of hanging.
          after: async (_sql, rows) => {
            if (++statements > LIMIT) throw new Error(`runaway: more than ${LIMIT} statements`);
            return rows;
          },
        });
        await w.store.put("k", fill(5, 2 * MiB + 1));
        db.prepare("UPDATE restact_artifacts SET chunks = ?").run(bad);
        w.n.head = 0;
        w.n.chunk = 0;
        assert.ok((await w.store.get("k")) === undefined, "a miss");
        assert.equal(w.n.head, 2, "the head is read again once");
        assert.equal(w.n.chunk, 0, "no chunk statement is sent for a head that cannot be read");
      });
    }
  }
});

describe("a failing group statement", () => {
  it("rejects get with that error, never undefined", async () => {
    const boom = new Error("group 2 failed");
    const w = wrapped(undefined, 1, {
      after: async (sql, rows, n) => {
        if (isChunkRead(sql) && n.chunk === 2) throw boom;
        return rows;
      },
    });
    await w.store.put("k", fill(6, 2 * MiB + 1));
    w.n.chunk = 0;
    await assert.rejects(
      async () => w.store.get("k"),
      (e: unknown) => e === boom,
    );
    assert.equal(w.n.chunk, 2, "the injected failure fired");
  });
});

describe("chunksPerRead is checked at construction", () => {
  for (const bad of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
    it(`${typeof bad === "string" ? `"${bad}"` : String(bad)} is a TypeError`, () => {
      const driver: Driver = { ...driverFor(freshDb(), "async"), chunksPerRead: bad as never };
      assert.throws(() => sqlStore(driver, sqliteDialect), TypeError);
    });
  }
  for (const ok of [1, 2, undefined]) {
    it(`${String(ok)} is accepted`, () => {
      const driver: Driver = {
        ...driverFor(freshDb(), "async"),
        ...(ok === undefined ? {} : { chunksPerRead: ok }),
      };
      assert.doesNotThrow(() => sqlStore(driver, sqliteDialect));
    });
  }
});

const PATHS = [
  ["the single SELECT", undefined],
  ["chunksPerRead 1", 1],
] as const;

describe("get reads again only while the head's generation moves, at most 4 head reads", () => {
  // The writer finishes a put just before the chunk read of each of the first `puts` attempts, so those attempts are
  // torn and every retry sees a new generation.
  const VALUES = [10, 11, 12, 13].map((seed) => fill(seed, MiB + 9));
  for (const [path, cpr] of PATHS) {
    for (const puts of [1, 2, 3, 4]) {
      it(`${path}: a put inside each of the first ${puts} attempts`, async () => {
        const db = freshDb();
        const writer = wrapped(db).store;
        let done = 0;
        const w = wrapped(db, cpr, {
          before: async (sql, n) => {
            if (isChunkRead(sql) && n.head === done + 1 && done < puts) {
              await writer.put("k", VALUES[done] as Uint8Array);
              done++;
            }
          },
        });
        await w.store.put("k", fill(9, MiB + 9));
        w.n.head = 0;
        const got = await w.store.get("k");
        assert.equal(done, puts, "the writer ran inside each attempt");
        if (puts < 4) {
          assert.ok(same(got, VALUES[puts - 1] as Uint8Array), "the newest value, whole");
          assert.equal(w.n.head, puts + 1);
        } else {
          assert.ok(got === undefined, "past the bound it is a miss");
          assert.equal(w.n.head, 4, "exactly 4 head reads");
        }
      });
    }

    it(`${path}: a corrupted head whose generation does not move is read twice, then a miss`, async () => {
      const w = wrapped(undefined, cpr);
      await w.store.put("k", fill(8, 2 * MiB + 1));
      w.db.prepare("DELETE FROM restact_artifact_chunks WHERE i = 1").run();
      w.n.head = 0;
      assert.ok((await w.store.get("k")) === undefined, "a miss");
      assert.equal(w.n.head, 2);
    });
  }
});

describe("the retry compares each torn read with the one before it", () => {
  for (const [path, cpr] of PATHS) {
    it(`${path}: a put moves the generation, then the new one is damaged: 3 head reads, then a miss`, async () => {
      const db = freshDb();
      const writer = wrapped(db).store;
      let put = 0;
      const w = wrapped(db, cpr, {
        before: async (sql, n) => {
          if (!isChunkRead(sql)) return;
          if (n.head === 1 && put === 0) {
            put++;
            await writer.put("k", fill(21, MiB + 9));
          } else if (n.head === 2) {
            db.prepare("DELETE FROM restact_artifact_chunks WHERE i = 1").run();
          }
        },
      });
      await w.store.put("k", fill(20, MiB + 9));
      w.n.head = 0;
      assert.ok((await w.store.get("k")) === undefined, "a miss");
      assert.equal(put, 1, "the writer ran inside attempt 1");
      assert.equal(w.n.head, 3, "torn on g0, torn on g1, then g1 unchanged stops");
    });
  }
});

describe("the grouped read converts each group as it arrives", () => {
  it("an invalid byte in the first group rejects get before a second group is requested", async () => {
    const w = wrapped(undefined, 1, {
      after: async (sql, rows) => (isChunkRead(sql) ? rows.map(() => ({ bytes: [256] })) : rows),
    });
    await w.store.put("k", fill(7, 3 * MiB + 1));
    w.n.chunk = 0;
    await assert.rejects(async () => w.store.get("k"), TypeError);
    assert.equal(w.n.chunk, 1, "exactly one chunk statement was sent");
  });
});

describe("an empty artifact", () => {
  for (const [path, cpr] of PATHS) {
    it(`${path}: reads as empty bytes with no chunk statement`, async () => {
      const w = wrapped(undefined, cpr);
      await w.store.put("k", new Uint8Array(0));
      w.n.chunk = 0;
      const got = await w.store.get("k");
      assert.equal(got?.byteLength, 0);
      assert.equal(w.n.chunk, 0);
    });
  }
});
