// The ledger on a real Postgres server. Like postgres.test.ts it needs RESTACT_PG_URL, and in CI its absence fails.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, it } from "node:test";
import pg from "pg";
import { sqlLedgerSuite } from "./ledger.helpers.ts";

const URL = process.env.RESTACT_PG_URL;

if (!URL) {
  if (process.env.CI) {
    it("RESTACT_PG_URL is set", () => {
      assert.fail(
        "RESTACT_PG_URL is not set, and CI must run the Postgres tests against a real server",
      );
    });
  } else {
    it("postgres ledger tests", { skip: "set RESTACT_PG_URL to run the Postgres tests" }, () => {});
  }
} else {
  const pool = new pg.Pool({ connectionString: URL, max: 8 });
  const prefixes: string[] = [];
  const load = () => import("../src/postgres.ts");
  after(async () => {
    for (const p of prefixes) {
      await pool.query(
        `DROP TABLE IF EXISTS ${["meta", "objects", "verbs", "artifacts", "artifact_chunks", "ledger", "ledger_charge"].map((t) => p + t).join(", ")}`,
      );
    }
    await pool.end();
  });
  sqlLedgerSuite({
    label: "postgresStore",
    fresh: () => {
      const p = `pgl_${process.pid.toString(36)}_${prefixes.length.toString(36)}_${randomBytes(3).toString("hex")}_`;
      prefixes.push(p);
      return p;
    },
    migrate: async (p) => {
      for (const s of (await load()).postgresSchema({ prefix: p })) await pool.query(s);
    },
    exec: async (sql) => {
      await pool.query(sql);
    },
    rows: async (sql) => (await pool.query(sql)).rows,
    open: async (p, opts) => {
      for (const s of (await load()).postgresSchema({ prefix: p })) await pool.query(s);
      return (await load()).postgresStore((sql, params) => pool.query(sql, params), {
        prefix: p,
        ...opts,
      });
    },
  });
}
