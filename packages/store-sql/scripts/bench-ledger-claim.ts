// Times a ledger claim against a ledger filled with live webhook entries (ADR 0032 Consequences, #76, #373). Not part
// of pnpm test. Run one engine at a time, from packages/store-sql:
//   node scripts/bench-ledger-claim.ts <sqlite|postgres|d1> <owners> [claims=50]
// postgres reads RESTACT_PG_URL. Each run fills a fresh table to 65,536 live rows and times claims, tops the table up to
// 1,048,576 and times them again (the default totalCount is 65,536). A claim with reserveBytes 0 is the statement
// without the byte subqueries; reserveBytes 1 (r1) is the statement with both SUM(bytes) subqueries. Prints one JSON
// line per cell.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RequestLedger } from "@restact/core";
import { Miniflare } from "miniflare";
import pg from "pg";
import { d1Schema, d1Store } from "../src/d1.ts";
import { postgresSchema, postgresStore } from "../src/postgres.ts";
import { sqliteStore } from "../src/sqlite.ts";

const [engine, ownersArg, claimsArg] = process.argv.slice(2);
const owners = Number(ownersArg);
const claims = Number(claimsArg ?? 50);
if (!["sqlite", "postgres", "d1"].includes(engine ?? "") || !(owners > 0)) {
  throw new Error("usage: bench-ledger-claim.ts <sqlite|postgres|d1> <owners> [claims]");
}

const NS = "bench";
const FAR = 10 ** 12;
const NOW = 1_000_000;
const STAGES = [65_536, 1_048_576];
const CHUNK = 65_536;

// The run stops when the box is short of memory (the fill is the only thing that grows).
// /proc/meminfo exists on Linux only; elsewhere the guard is skipped.
const availableGiB = () =>
  platform() === "linux"
    ? Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]) / 1048576
    : Number.NaN;
const guard = () => {
  if (availableGiB() < 6) throw new Error("MemAvailable under 6 GiB: stopping");
};

// Rows i in [from, to): done, zero bytes, as a webhook delivery's entry is, spread over `owners` owners.
const fillSql = (t: string, from: number, to: number, pgDialect: boolean) =>
  pgDialect
    ? `INSERT INTO ${t} (ns, kind, scope, owner, holder, state, fingerprint, lease_until, retain_until, bytes) ` +
      `SELECT '${NS}', 'webhook', lpad(to_hex(i), 64, '0'), 'o' || (i % ${owners}), 'h', 'done', NULL, ${FAR}, ${FAR}, 0 ` +
      `FROM generate_series(${from}, ${to - 1}) AS i`
    : `WITH RECURSIVE c(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM c WHERE i < ${to - 1}) ` +
      `INSERT INTO ${t} (ns, kind, scope, owner, holder, state, fingerprint, lease_until, retain_until, bytes) ` +
      `SELECT '${NS}', 'webhook', printf('%064x', i), 'o' || (i % ${owners}), 'h', 'done', NULL, ${FAR}, ${FAR}, 0 FROM c`;

type Cell = {
  ledger: RequestLedger;
  fill(from: number, to: number): Promise<void>;
  done(): Promise<void>;
};

const dropSql = (prefix: string, t: string) =>
  `DROP TABLE IF EXISTS ${prefix}meta, ${prefix}objects, ${prefix}verbs, ${prefix}artifacts, ${prefix}artifact_chunks, ${t}, ${prefix}ledger_charge`;

async function open(prefix: string): Promise<Cell> {
  const t = `${prefix}ledger`;
  if (engine === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "ledger-bench-"));
    const db = new DatabaseSync(join(dir, "bench.db"));
    db.exec("PRAGMA journal_mode = WAL");
    const store = sqliteStore(db, { prefix, namespace: NS }) as unknown as {
      ledger: RequestLedger;
    };
    return {
      ledger: store.ledger,
      fill: async (from, to) => {
        for (let a = from; a < to; a += CHUNK)
          db.exec(fillSql(t, a, Math.min(a + CHUNK, to), false));
      },
      done: async () => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  if (engine === "postgres") {
    const url = process.env.RESTACT_PG_URL;
    if (!url) throw new Error("RESTACT_PG_URL is not set");
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    // A killed run leaves its tables behind; drop them (lb<base36>_ prefixes) before the fresh prefix is used.
    const old = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename ~ '^lb[0-9a-z]+_(meta|objects|verbs|artifacts|artifact_chunks|ledger|ledger_charge)$'`,
    );
    for (const row of old.rows) await pool.query(`DROP TABLE IF EXISTS "${row.tablename}"`);
    for (const s of postgresSchema({ prefix })) await pool.query(s);
    const store = postgresStore((sql, p) => pool.query(sql, p), {
      prefix,
      namespace: NS,
    }) as unknown as {
      ledger: RequestLedger;
    };
    return {
      ledger: store.ledger,
      fill: async (from, to) => {
        await pool.query(fillSql(t, from, to, true));
        await pool.query(`ANALYZE ${t}`);
      },
      done: async () => {
        await pool.query(dropSql(prefix, t));
        await pool.end();
      },
    };
  }
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "ledger-bench" },
  });
  const db = await mf.getD1Database("DB");
  for (const s of d1Schema({ prefix })) await db.prepare(s).bind().run();
  const store = d1Store(db, { prefix, namespace: NS }) as unknown as { ledger: RequestLedger };
  return {
    ledger: store.ledger,
    fill: async (from, to) => {
      for (let a = from; a < to; a += CHUNK)
        await db
          .prepare(fillSql(t, a, Math.min(a + CHUNK, to), false))
          .bind()
          .run();
    },
    done: async () => {
      await mf.dispose();
    },
  };
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] as number;
};

const cell = await open(`lb${Date.now().toString(36)}_`);
let rows = 0;
let seq = 0;
try {
  for (const stage of STAGES) {
    guard();
    const t0 = performance.now();
    await cell.fill(rows, stage);
    rows = stage;
    console.error(
      `filled ${stage} rows in ${((performance.now() - t0) / 1000).toFixed(1)} s, ${availableGiB().toFixed(1)} GiB available`,
    );
    for (const reserveBytes of [0, 1]) {
      const times: number[] = [];
      for (let k = -3; k < claims; k++) {
        const t1 = performance.now();
        const a = await cell.ledger.claim({
          kind: "webhook",
          scope: (2 ** 40 + seq++).toString(16).padStart(64, "0"),
          owner: "o0",
          holder: "bench",
          now: NOW,
          leaseUntil: FAR,
          retainUntil: FAR,
          reserveBytes,
          caps: {
            ownerCount: 2 ** 31,
            ownerBytes: 10 ** 12,
            totalCount: stage + 1000,
            totalBytes: 10 ** 12,
          },
        });
        const ms = performance.now() - t1;
        if (a.state !== "claimed") throw new Error(`claim answered ${a.state}`);
        if (k >= 0) times.push(ms);
      }
      console.log(
        JSON.stringify({
          engine,
          owners,
          rows: stage,
          reserveBytes,
          n: claims,
          medianMs: +pct(times, 0.5).toFixed(2),
          p95Ms: +pct(times, 0.95).toFixed(2),
        }),
      );
    }
  }
} finally {
  await cell.done();
}
