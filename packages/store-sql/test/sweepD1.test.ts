// The artifact sweep (stackumi/restact-js#173) over a real D1 binding served by miniflare, a statement of which may
// bind at most 100 parameters.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Driver, sqliteDialect } from "../src/index.ts";
import { dbP, freshPrefix, install, storeOn } from "./d1.helpers.ts";
import { sweepCases } from "./sweepCases.ts";

// The driver d1Store builds, so the store and the sweep run the statements a D1 host runs.
const d1Driver = (db: Awaited<typeof dbP>): Driver => ({
  all: async (sql, params) =>
    (
      await db
        .prepare(sql)
        .bind(...params)
        .all()
    ).results,
  // A count that is not a number is NaN, as d1Store reports it.
  run: async (sql, params) => {
    const c = (
      await db
        .prepare(sql)
        .bind(...params)
        .run()
    ).meta.changes;
    return typeof c === "number" ? c : Number.NaN;
  },
  chunksPerRead: 1,
});

sweepCases({
  name: "d1",
  make: async () => {
    const prefix = freshPrefix();
    await install(prefix);
    return { driver: d1Driver(await dbP), dialect: sqliteDialect, prefix };
  },
});

describe("d1Store carries the bound sweepArtifacts, so a scheduled handler needs no driver", () => {
  it("sweeps its own namespace at its clock", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    const T0 = 1_700_000_000_000;
    const db = await dbP;
    for (const ns of ["a", "b"]) {
      await db
        .prepare(
          `INSERT INTO ${prefix}artifacts (ns, key, gen, chunks, bytes_len, put_at) VALUES (?, 'old', 'g', 0, 0, ?)`,
        )
        .bind(ns, T0 - 30 * 86_400_000 - 1)
        .run();
    }
    const s = (await storeOn(db, prefix, {
      namespace: "a",
      now: () => T0,
      artifactSweep: false,
    } as never)) as unknown as {
      sweepArtifacts(): Promise<unknown>;
    };
    assert.deepEqual(await s.sweepArtifacts(), { artifacts: 1, chunks: 0, done: true });
    const left = await db.prepare(`SELECT ns FROM ${prefix}artifacts`).all();
    assert.deepEqual(
      left.results.map((r: Record<string, unknown>) => r.ns),
      ["b"],
    );
  });
});
