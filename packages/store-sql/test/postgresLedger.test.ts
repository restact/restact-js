// The ledger on a real Postgres server. Like postgres.test.ts it needs RESTACT_PG_URL, and in CI its absence fails.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import pg from "pg";
import { ledgerOf, sqlLedgerSuite } from "./ledger.helpers.ts";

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
  // ADR 0029 slice L2: READ COMMITTED lets racing claims pass the same count, so a cap may be exceeded by the number
  // of claims racing for its last place, and a single key still has exactly one winner (the row lock decides it).
  describe("postgresStore ledger, racing claims on separate connections", () => {
    const open = async () => {
      const p = `pgr_${process.pid.toString(36)}_${randomBytes(3).toString("hex")}_`;
      prefixes.push(p);
      const pgm = await load();
      for (const s of pgm.postgresSchema({ prefix: p })) await pool.query(s);
      return ledgerOf(pgm.postgresStore((sql, params) => pool.query(sql, params), { prefix: p }));
    };
    const sc = (n: number) => n.toString(16).padStart(64, "0");
    const claim = (
      scope: string,
      holder: string,
      caps: Record<string, number>,
      owner = "alice",
    ) => ({
      kind: "idempotency" as const,
      scope,
      owner,
      holder,
      now: 1_000_000,
      leaseUntil: 1_060_000,
      retainUntil: 87_400_000,
      reserveBytes: 10,
      caps: caps as never,
    });
    const BIG = { ownerCount: 1e6, ownerBytes: 1e12, totalCount: 1e6, totalBytes: 1e12 };

    it("has exactly one winner among 32 concurrent claims of one key, in each of 5 keys", async () => {
      const l = await open();
      for (let k = 0; k < 5; k++) {
        const r = await Promise.all(
          Array.from({ length: 32 }, (_, i) =>
            Promise.resolve(l.claim(claim(sc(k), "h" + i, BIG))),
          ),
        );
        const states = r.map((a) => a.state);
        assert.equal(states.filter((s) => s === "claimed").length, 1, "one claimed");
        assert.equal(states.filter((s) => s === "in-flight").length, 31, "the rest in-flight");
      }
    });

    it("keeps racing claims of distinct keys within ownerCount plus the racers minus one", async () => {
      const l = await open();
      const caps = { ...BIG, ownerCount: 3 };
      const racers = 12;
      const r = await Promise.all(
        Array.from({ length: racers }, (_, i) =>
          Promise.resolve(l.claim(claim(sc(100 + i), "h" + i, caps))),
        ),
      );
      const claimed = r.filter((a) => a.state === "claimed").length;
      assert.ok(claimed >= 3, "the cap's places are all given, got " + claimed);
      assert.ok(claimed <= 3 + racers - 1, "overshoot stays within the racers, got " + claimed);
      assert.equal(
        (await l.claim(claim(sc(999), "late", caps))).state,
        "full",
        "a claim after the race sees the cap",
      );
    });
  });

  sqlLedgerSuite({
    openInstalled: async (p) =>
      (await load()).postgresStore((sql, params) => pool.query(sql, params), { prefix: p }),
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
