// The artifact sweep (stackumi/restact-js#173) against a real PostgreSQL. Like postgres.test.ts it needs
// RESTACT_PG_URL, and fails in CI without it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, it } from "node:test";
import pg from "pg";
import { type Driver, postgresDialect } from "../src/index.ts";
import { postgresSchema } from "../src/postgres.ts";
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
          ["meta", "objects", "verbs", "artifacts", "artifact_chunks"].map((t) => p + t).join(", "),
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
}
