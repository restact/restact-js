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
      assert.ok(claimed <= racers, "no more places than racers, got " + claimed);
      assert.equal(
        (await l.claim(claim(sc(999), "late", caps))).state,
        "full",
        "a claim after the race sees the cap",
      );
    });

    // Accepts racing for the last room can each read the stored total before another commits, so the total may
    // pass the cap by one result for each racer beyond the first.
    it("keeps racing accepts within totalBytes plus the racers minus one results", async () => {
      const l = await open();
      const caps = { ...BIG, totalBytes: 1000 };
      const racers = 8;
      const result = { status: 200, headers: [] as [string, string][], body: new Uint8Array(400) };
      for (let i = 0; i < racers; i++) {
        const c = claim(sc(200 + i), "h" + i, caps, "o" + i);
        assert.equal((await l.claim(c)).state, "claimed", "every racer holds room in flight");
      }
      const accepted = await Promise.all(
        Array.from({ length: racers }, (_, i) =>
          Promise.resolve(
            l.accept("idempotency", sc(200 + i), "h" + i, 1_000_000, 87_400_000, caps, result),
          ),
        ),
      );
      const stored = accepted.filter(Boolean).length;
      assert.ok(stored >= 2, "the two results the total holds are stored, got " + stored);
      // Sequential accepts see the committed total, so a further result cannot fit whatever the race stored.
      const extra = claim(sc(300), "extra", BIG, "o300");
      assert.equal((await l.claim(extra)).state, "claimed");
      assert.equal(
        await l.accept("idempotency", sc(300), "extra", 1_000_000, 87_400_000, caps, {
          ...result,
          body: new Uint8Array(400),
        }),
        false,
        "the race left the stored total at or past the cap",
      );
      for (let i = 0; i < racers; i++) {
        const again = await l.claim(claim(sc(200 + i), "late" + i, BIG, "o" + i));
        assert.equal(
          again.state,
          accepted[i] ? "done" : "claimed",
          "a refused accept leaves no entry behind, an accepted one is done",
        );
        if (again.state === "claimed") {
          await l.release("idempotency", sc(200 + i), "late" + i, 1_000_000);
        }
      }
      assert.equal(
        (await l.claim({ ...claim(sc(999), "late", caps, "o999"), reserveBytes: 300 })).state,
        "full",
        "stored results leave less than 300 bytes of the total",
      );
    });
  });

  // A charge that counted its newer windows before one more committed can still insert after a sweep deletes its row, so
  // the sweep keeps one window more than `charge` refuses (ADR 0029 section 7).
  describe("postgresStore ledger, a sweep racing a charge", () => {
    it("does not reopen a window whose charge read its count before a newer window committed", async () => {
      const p = `pgs_${process.pid.toString(36)}_${randomBytes(3).toString("hex")}_`;
      prefixes.push(p);
      const pgm = await load();
      for (const s of pgm.postgresSchema({ prefix: p })) await pool.query(s);
      const on = (q: (sql: string, params?: unknown[]) => Promise<unknown>) =>
        ledgerOf(pgm.postgresStore((sql, params) => q(sql, params) as never, { prefix: p }));
      const [holder, charger] = [await pool.connect(), await pool.connect()];
      let charge: Promise<boolean> | undefined;
      try {
        const main = on((sql, params) => pool.query(sql, params));
        assert.equal(await main.charge("alice", 8, 2), true);
        assert.equal(await main.charge("alice", 8, 2), true);
        assert.equal(await main.charge("alice", 9, 2), true);
        const pid = (await charger.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await holder.query("BEGIN");
        await holder.query(
          `SELECT n FROM ${p}ledger_charge WHERE owner = 'alice' AND win = 8 FOR UPDATE`,
        );
        charge = Promise.resolve(
          on((sql, params) => charger.query(sql, params)).charge("alice", 8, 2),
        );
        charge.catch(() => {});
        let blocked = false;
        for (let i = 0; i < 200 && !blocked; i++) {
          const r = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
            [pid],
          );
          blocked = r.rowCount === 1;
          if (!blocked) await new Promise((res) => setTimeout(res, 25));
        }
        assert.ok(blocked, "the charge is waiting on window 8's row");
        assert.equal(await main.charge("alice", 10, 2), true, "window 10 commits");
        const sweeper = on((sql, params) => holder.query(sql, params));
        assert.ok(sweeper.sweep, "the store has a sweep");
        await sweeper.sweep(1_000_000, 100);
        await holder.query("COMMIT");
        assert.equal(await charge, false, "window 8 still holds its 2");
        const n = await pool.query(
          `SELECT n FROM ${p}ledger_charge WHERE owner = 'alice' AND win = 8`,
        );
        assert.deepEqual(
          n.rows.map((r) => Number(r.n)),
          [2],
        );
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await charge?.catch(() => {});
        holder.release();
        charger.release();
      }
    });
  });

  sqlLedgerSuite({
    openRecorded: async (p, sql) => {
      for (const s of (await load()).postgresSchema({ prefix: p })) await pool.query(s);
      return (await load()).postgresStore(
        (q, params) => {
          sql.push(q);
          return pool.query(q, params);
        },
        { prefix: p },
      );
    },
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
