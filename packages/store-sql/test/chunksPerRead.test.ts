// The optional Driver.chunksPerRead (ADR 0016 section 6): `get` reads the chunk rows in groups by a range on `i`.
// Over node:sqlite wrapped as an async driver, so the statements are countable and a writer can be interposed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactStoreContract } from "@restact/core/contract";
import { type Driver, sqliteDialect, sqlStore } from "../src/index.ts";
import { driverFor, freshDb } from "./helpers.ts";

const MiB = 1_048_576;
// Distinct per seed, so a swapped or mixed chunk changes the bytes.
const fill = (seed: number, len: number) =>
  Uint8Array.from({ length: len }, (_, i) => (i * 7 + seed * 31 + (i >> 8)) & 255);
const same = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && Buffer.from(a).equals(Buffer.from(b));

const isChunkRead = (sql: string) =>
  /^\s*SELECT/i.test(sql) && sql.includes("restact_artifact_chunks");
const isHeadRead = (sql: string) => /^\s*SELECT/i.test(sql) && /FROM restact_artifacts\b/.test(sql);

type Tap = {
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
    assert.equal(await w.store.get("k"), undefined);
    assert.equal(w.n.head, 2, "one retry and no more");
  });
});

describe("a put that replaces the artifact between two groups", () => {
  const OLD = fill(1, 3 * MiB + 5);
  const NEW = fill(2, 3 * MiB + 5); // the same shape, so only the bytes tell the generations apart

  for (const cpr of [1, 2]) {
    for (const gap of [1, 2]) {
      it(`chunksPerRead ${cpr}, after chunk statement ${gap}: old whole, new whole or a miss, never a mix`, async () => {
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
        assert.equal(fired, 1, "the writer ran between two groups");
        assert.ok(
          got === undefined || same(got, OLD) || same(got, NEW),
          "one value whole, or a miss",
        );
      });
    }
  }
});
