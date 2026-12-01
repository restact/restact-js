// The artifact sweep (stackumi/restact-js#173) against a real PostgreSQL. Like postgres.test.ts it needs
// RESTACT_PG_URL, and fails in CI without it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, it } from "node:test";
import pg from "pg";
import * as store from "../src/index.ts";
import { type Driver, postgresDialect } from "../src/index.ts";
import { postgresSchema, postgresStore } from "../src/postgres.ts";
import { sweepCases } from "./sweepCases.ts";

const URL = process.env.RESTACT_PG_URL;

if (!URL) {
  if (process.env.CI) {
    it("RESTACT_PG_URL is set", () => {
      assert.fail(
        "RESTACT_PG_URL is not set, and CI must run the Postgres tests against a real server",
      );
    });
  } else {
    it("postgres sweep tests", { skip: "set RESTACT_PG_URL to run the Postgres tests" }, () => {});
  }
} else {
  const pool = new pg.Pool({ connectionString: URL, max: 4 });
  const prefixes: string[] = [];
  after(async () => {
    for (const p of prefixes) {
      await pool.query(
        "DROP TABLE IF EXISTS " +
          ["meta", "objects", "verbs", "artifacts", "artifact_chunks", "ledger", "ledger_charge"]
            .map((t) => p + t)
            .join(", "),
      );
    }
    await pool.end();
  });
  // The driver postgresStore builds.
  const driver: Driver = {
    all: async (sql, params) => (await pool.query(sql, [...params])).rows,
    run: async (sql, params) => (await pool.query(sql, [...params])).rowCount ?? 0,
    lostRace: (e) => (e as { code?: unknown } | null)?.code === "40001",
  };
  let seq = 0;
  sweepCases({
    name: "postgres",
    make: async () => {
      const prefix =
        "pgsw_" +
        process.pid.toString(36) +
        "_" +
        (seq++).toString(36) +
        "_" +
        randomBytes(3).toString("hex") +
        "_";
      prefixes.push(prefix);
      for (const s of postgresSchema({ prefix })) await pool.query(s);
      return { driver, dialect: postgresDialect, prefix };
    },
  });
  const T0 = 1_700_000_000_000;
  const EXPIRE = 30 * 86_400_000;
  const prefixFor = async () => {
    const prefix = `pgsw_${process.pid.toString(36)}_x${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;
    prefixes.push(prefix);
    for (const s of postgresSchema({ prefix })) await pool.query(s);
    return prefix;
  };

  it("postgresStore carries the bound sweepArtifacts", async () => {
    const prefix = await prefixFor();
    for (const ns of ["a", "b"]) {
      await pool.query(
        `INSERT INTO ${prefix}artifacts (ns, key, gen, chunks, bytes_len, put_at) VALUES ($1, 'old', 'g', 0, 0, $2)`,
        [ns, T0 - EXPIRE - 1],
      );
    }
    const s = postgresStore((sql, params) => pool.query(sql, params), {
      prefix,
      namespace: "a",
      now: () => T0,
      artifactSweep: false,
    });
    assert.deepEqual(await s.sweepArtifacts(), { artifacts: 1, chunks: 0, done: true });
    const left = await pool.query(`SELECT ns FROM ${prefix}artifacts`);
    assert.deepEqual(
      left.rows.map((r) => r.ns),
      ["b"],
    );
  });

  // READ COMMITTED: a head another transaction rewrote while the sweep waited on its row lock must be rechecked
  // against the sweep's own age test, not only against the subquery that chose it.
  it("a head rewritten by a concurrent transaction survives the sweep that was waiting on it", async () => {
    const prefix = await prefixFor();
    await pool.query(
      `INSERT INTO ${prefix}artifacts (ns, key, gen, chunks, bytes_len, put_at) VALUES ('n', 'k', 'g0', 0, 0, $1)`,
      [T0 - EXPIRE - 1],
    );
    const writer = await pool.connect();
    const sweeper = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        `UPDATE ${prefix}artifacts SET gen = 'g1', put_at = $1 WHERE ns = 'n' AND key = 'k' AND gen = 'g0'`,
        [T0 + 1000],
      );
      const viaSweeper: Driver = {
        all: async (sql, params) => (await sweeper.query(sql, [...params])).rows,
        run: async (sql, params) => (await sweeper.query(sql, [...params])).rowCount ?? 0,
      };
      let settled = false;
      const swept = store
        .sweepArtifacts(viaSweeper, postgresDialect, { prefix, namespace: "n", now: () => T0 })
        .finally(() => {
          settled = true;
        });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(settled, false, "the sweep is waiting on the writer's row lock");
      await writer.query("COMMIT");
      const r = await swept;
      assert.equal(r.artifacts, 0, "the rewritten head is not expired");
      const left = await pool.query(`SELECT key, gen FROM ${prefix}artifacts`);
      assert.deepEqual(left.rows, [{ key: "k", gen: "g1" }]);
    } finally {
      // A failed assertion must not leave the writer's transaction open: it would hold the lock the cleanup needs.
      await writer.query("ROLLBACK").catch(() => undefined);
      writer.release();
      sweeper.release();
    }
  });
}
