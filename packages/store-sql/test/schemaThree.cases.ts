// Schema 3 of the SQL stores: two (ns, owner) indexes for the per-owner caps (#166, ADR 0033 sections 1 and 9), and the
// ledger's total-cap index, which has no step of its own (#373). One set of cells, run against each backend through a
// small environment.
import assert from "node:assert/strict";
import type { RequestLedger } from "@restact/core";
import { type Dialect, schema } from "../src/index.ts";
import { MSG } from "./helpers.ts";

type Row = Record<string, unknown>;
type Stores = {
  objects: { getObject(p: string): unknown; putObject?(p: string, r: object, v: null): unknown };
  verbs: { list(): unknown; put?(r: object, v: null): unknown };
  ledger: RequestLedger;
};
export type SchemaEnv = {
  dialect: Dialect;
  // A prefix with no tables yet, and the statements the environment runs against it.
  fresh(): Promise<string>;
  exec(sql: string): Promise<void>;
  rows(sql: string): Promise<Row[]>;
  // The column lists of every index on a table, in index order.
  indexes(table: string): Promise<string[][]>;
  store(prefix: string): Stores;
  // A store that records the statements it sends, with the server's plan for one of them. Seeds enough rows that a
  // planner has a reason to prefer an index.
  plan?(prefix: string): Promise<{
    stores: Stores;
    sent(): { sql: string; params: readonly unknown[] }[];
    explain(sql: string, params: unknown[]): Promise<string>;
  }>;
};

// The tables as schema 1 created them, kept here as a table set an older install holds.
export function schemaOne(dialect: Dialect, prefix: string): string[] {
  const { keyText: k, blob: b } = dialect;
  const p = prefix;
  return [
    `CREATE TABLE IF NOT EXISTS ${p}meta (key ${k} PRIMARY KEY, value INTEGER NOT NULL)`,
    `INSERT INTO ${p}meta (key, value) VALUES ('schema', 1) ON CONFLICT DO NOTHING`,
    `INSERT INTO ${p}meta (key, value) VALUES ('compat', 1) ON CONFLICT DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS ${p}objects (ns ${k} NOT NULL, path ${k} NOT NULL, parent ${k} NOT NULL, ` +
      `leaf ${k} NOT NULL, owner ${k}, policy TEXT, members TEXT NOT NULL, version TEXT NOT NULL, ` +
      `created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (ns, path))`,
    `CREATE INDEX IF NOT EXISTS ${p}objects_children ON ${p}objects (ns, parent, leaf)`,
    `CREATE TABLE IF NOT EXISTS ${p}verbs (ns ${k} NOT NULL, name ${k} NOT NULL, pattern ${k} NOT NULL, ` +
      `owner ${k}, policy TEXT, declarations TEXT NOT NULL, lang TEXT NOT NULL, code ${b} NOT NULL, ` +
      `extra TEXT NOT NULL, version TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, ` +
      `PRIMARY KEY (ns, name, pattern))`,
    `CREATE INDEX IF NOT EXISTS ${p}verbs_pattern ON ${p}verbs (ns, pattern, name)`,
    `CREATE TABLE IF NOT EXISTS ${p}artifacts (ns ${k} NOT NULL, key ${k} NOT NULL, gen TEXT NOT NULL, ` +
      `chunks INTEGER NOT NULL, bytes_len BIGINT NOT NULL, put_at BIGINT NOT NULL, PRIMARY KEY (ns, key))`,
    `CREATE TABLE IF NOT EXISTS ${p}artifact_chunks (ns ${k} NOT NULL, key ${k} NOT NULL, gen TEXT NOT NULL, ` +
      `i INTEGER NOT NULL, bytes ${b} NOT NULL, put_at BIGINT NOT NULL, PRIMARY KEY (ns, key, gen, i))`,
  ];
}

// The tables as schema 2 created them (the schema 1 set plus the request ledger), the table set the previous release holds.
export function schemaTwo(dialect: Dialect, prefix: string): string[] {
  const { keyText: k, blob: b } = dialect;
  const p = prefix;
  return [
    ...schemaOne(dialect, p),
    `CREATE TABLE IF NOT EXISTS ${p}ledger (ns ${k} NOT NULL, kind ${k} NOT NULL, scope ${k} NOT NULL, ` +
      `owner ${k} NOT NULL, holder ${k} NOT NULL, state TEXT NOT NULL, fingerprint TEXT, ` +
      `lease_until BIGINT NOT NULL, retain_until BIGINT NOT NULL, bytes BIGINT NOT NULL, status INTEGER, ` +
      `headers TEXT, body ${b}, PRIMARY KEY (ns, kind, scope))`,
    `CREATE INDEX IF NOT EXISTS ${p}ledger_owner ON ${p}ledger (ns, owner, retain_until)`,
    `CREATE TABLE IF NOT EXISTS ${p}ledger_charge (ns ${k} NOT NULL, owner ${k} NOT NULL, win BIGINT NOT NULL, ` +
      `n INTEGER NOT NULL, PRIMARY KEY (ns, owner, win))`,
    `UPDATE ${p}meta SET value = 2 WHERE key = 'schema' AND value < 2`,
  ];
}

// The row a schema 1 writer inserts: only the schema 1 columns, in the default namespace.
const oldWriterRow = (p: string) =>
  `INSERT INTO ${p}objects (ns, path, parent, leaf, owner, policy, members, version, created_at, updated_at) ` +
  `VALUES ('', '/old', '/', 'old', 'alice', NULL, '{"k":"v"}', 'v1', 1, 1)`;

// Index column lists on Postgres, by table name.
export async function pgIndexes(
  rows: (sql: string) => Promise<Record<string, unknown>[]>,
  table: string,
): Promise<string[][]> {
  const r = await rows(
    "SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols FROM pg_index i " +
      "JOIN pg_class c ON c.oid = i.indrelid " +
      "CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) " +
      "JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum " +
      `WHERE c.relname = '${table}' GROUP BY i.indexrelid`,
  );
  return r.map((x) => x.cols as string[]);
}

// The `plan` hook for a Postgres driver: seeds both tables with many owners and runs ANALYZE, so a sequential scan is
// the planner's worse choice, and explains with the server's JSON plan.
export function pgPlan(
  query: (
    sql: string,
    params: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>,
  open: (q: typeof query, prefix: string) => Stores,
): NonNullable<SchemaEnv["plan"]> {
  return async (p) => {
    await query(
      `INSERT INTO ${p}objects (ns, path, parent, leaf, owner, policy, members, version, created_at, updated_at) ` +
        "SELECT '', '/o' || g, '/', 'o' || g, 'u' || (g % 2000), NULL, '{}', 'v', 0, 0 FROM generate_series(1, 20000) g",
      [],
    );
    await query(
      `INSERT INTO ${p}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, created_at, updated_at) ` +
        "SELECT '', 'n', 'v/' || g, 'u' || (g % 2000), NULL, '{}', 'javascript', '\\x00'::bytea, '{}', 'v', 0, 0 FROM generate_series(1, 20000) g",
      [],
    );
    // Mostly expired, as a table is between sweeps.
    await query(
      `INSERT INTO ${p}ledger (ns, kind, scope, owner, holder, state, lease_until, retain_until, bytes) ` +
        "SELECT '', 'idempotency', 's' || g, 'u' || (g % 2000), 'h', 'done', 0, CASE WHEN g <= 200 THEN 2000 ELSE 1 END, 10 " +
        "FROM generate_series(1, 20000) g",
      [],
    );
    await query(`ANALYZE ${p}ledger`, []);
    await query(`ANALYZE ${p}objects`, []);
    await query(`ANALYZE ${p}verbs`, []);
    const seen: { sql: string; params: readonly unknown[] }[] = [];
    const rec: typeof query = (sql, params) => {
      seen.push({ sql, params });
      return query(sql, params);
    };
    return {
      stores: open(rec, p),
      sent: () => seen,
      explain: async (sql, params) => {
        const { rows } = await query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
        return JSON.stringify(rows[0]?.["QUERY PLAN"]);
      },
    };
  };
}

type Cell = (name: string, fn: () => Promise<void>) => void;

export function schemaThreeCases(it: Cell, env: SchemaEnv) {
  const meta = async (p: string) =>
    Object.fromEntries(
      (await env.rows(`SELECT key, value FROM ${p}meta`)).map((r) => [r.key, Number(r.value)]),
    );
  const ownerIndexes = async (p: string, t: string) =>
    (await env.indexes(p + t)).filter((c) => c.join() === "ns,owner").length;
  const hasOwnerIndex = async (p: string) => {
    for (const t of ["objects", "verbs"]) {
      assert.equal(await ownerIndexes(p, t), 1, `${t} has one (ns, owner) index`);
    }
  };
  const install = async (p: string) => {
    for (const s of schema(env.dialect, { prefix: p })) await env.exec(s);
  };
  const oldInstall = async (p: string, old: typeof schemaOne) => {
    for (const s of old(env.dialect, p)) await env.exec(s);
  };
  const usage = async (s: object, owner: string | null) => {
    const f = (s as { usage?: (o: string | null) => unknown }).usage;
    assert.equal(typeof f, "function", "the store has usage");
    return (f as (o: string | null) => unknown).call(s, owner);
  };

  it("a fresh install has an (ns, owner) index on the objects table and on the verbs table", async () => {
    const p = await env.fresh();
    await install(p);
    await hasOwnerIndex(p);
  });

  it("running the schema twice keeps one owner index per table and the meta rows at schema 3, compat 1", async () => {
    const p = await env.fresh();
    await install(p);
    await install(p);
    await hasOwnerIndex(p);
    assert.deepEqual(await meta(p), { schema: 3, compat: 1 });
  });

  for (const [label, old] of [
    ["schema 1", schemaOne],
    ["schema 2", schemaTwo],
  ] as const) {
    it(`a ${label} table set is refused with the schema error and nothing is written`, async () => {
      const p = await env.fresh();
      await oldInstall(p, old);
      const store = () => env.store(p);
      await assert.rejects(async () => store().objects.getObject("/x"), { message: MSG(p) });
      await assert.rejects(async () => store().verbs.list(), { message: MSG(p) });
      await assert.rejects(
        async () => store().objects.putObject?.("/x", { owner: "alice", members: {} }, null),
        { message: MSG(p) },
      );
      assert.deepEqual(await env.rows(`SELECT path FROM ${p}objects`), []);
      assert.equal(await ownerIndexes(p, "objects"), 0, "opening a store runs no migration");
    });
  }

  it("a schema 2 table set upgraded by running the exported schema opens, keeps its rows, ledger included, and counts them", async () => {
    const p = await env.fresh();
    await oldInstall(p, schemaTwo);
    await env.exec(oldWriterRow(p));
    await env.exec(
      `INSERT INTO ${p}ledger (ns, kind, scope, owner, holder, state, fingerprint, lease_until, retain_until, bytes) ` +
        "VALUES ('', 'idempotency', 'abc', 'alice', 'h', 'in-flight', NULL, 1, 2, 3)",
    );
    await install(p);
    await hasOwnerIndex(p);
    assert.deepEqual(await meta(p), { schema: 3, compat: 1 });
    assert.equal(
      (await env.rows(`SELECT scope FROM ${p}ledger`)).length,
      1,
      "the ledger row stays",
    );
    const s = env.store(p);
    assert.deepEqual(((await s.objects.getObject("/old")) as { members: unknown }).members, {
      k: "v",
    });
    const won = await s.objects.putObject?.("/new", { owner: "alice", members: { n: 1 } }, null);
    assert.equal(typeof won, "string", "a write against the upgraded tables wins");
    const u = (await usage(s.objects, "alice")) as { objects: number };
    assert.equal(u.objects, 2);
  });

  it("a schema 3 table set passes an older build's check, and a row an older writer inserts is seen", async () => {
    const p = await env.fresh();
    await install(p);
    // A build of schema N runs while compat <= N <= schema; the older builds are 1 and 2.
    const m = await meta(p);
    for (const build of [1, 2]) {
      assert.ok(
        m.compat !== undefined && m.schema !== undefined && m.compat <= build && build <= m.schema,
        `build ${build}: ${JSON.stringify(m)}`,
      );
    }
    await env.exec(oldWriterRow(p));
    const s = env.store(p);
    assert.ok(await s.objects.getObject("/old"));
    assert.equal(((await usage(s.objects, "alice")) as { objects: number }).objects, 1);
  });

  it("the step never lowers a schema number that is already higher, and still adds the indexes", async () => {
    const p = await env.fresh();
    await oldInstall(p, schemaTwo);
    await env.exec(`UPDATE ${p}meta SET value = 4 WHERE key = 'schema'`);
    await install(p);
    assert.equal((await meta(p)).schema, 4);
    await hasOwnerIndex(p);
  });

  it("the schema row is raised only after both owner indexes exist, so a step that stops early leaves schema 2", async () => {
    const stmts = schema(env.dialect, { prefix: "x_" });
    // Every prefix of the step: whenever the row says 3, both indexes are there.
    for (let n = 0; n <= stmts.length; n++) {
      const p = await env.fresh();
      await oldInstall(p, schemaTwo);
      for (const s of schema(env.dialect, { prefix: p }).slice(0, n)) await env.exec(s);
      const schemaNo = (await meta(p)).schema;
      if (schemaNo === 3) {
        await hasOwnerIndex(p);
      } else {
        assert.equal(schemaNo, 2, `after ${n} statements`);
      }
    }
    const p = await env.fresh();
    await oldInstall(p, schemaTwo);
    const all = schema(env.dialect, { prefix: p });
    for (const s of all.slice(0, -1)) await env.exec(s);
    assert.equal((await meta(p)).schema, 2, "all but the last statement leave the row alone");
    assert.equal(await ownerIndexes(p, "objects"), 1);
    assert.equal(await ownerIndexes(p, "verbs"), 1);
    await env.exec(all[all.length - 1] as string);
    assert.equal((await meta(p)).schema, 3, "the last statement raises it");
  });

  const retainIndexes = async (p: string) =>
    (await env.indexes(`${p}ledger`)).filter((c) => c.join() === "ns,kind,retain_until").length;

  it("the ledger's (ns, kind, retain_until) index comes with a fresh install and with the schema run again on older tables, and changes no number", async () => {
    const fresh = await env.fresh();
    await install(fresh);
    assert.equal(await retainIndexes(fresh), 1, "a fresh install");
    // Tables of schema 3 from before the index existed.
    const p = await env.fresh();
    await install(p);
    await env.exec(`DROP INDEX ${p}ledger_retain`);
    assert.equal(await retainIndexes(p), 0);
    await install(p);
    assert.equal(await retainIndexes(p), 1, "the schema run again");
    assert.deepEqual(await meta(p), { schema: 3, compat: 1 });
  });

  const planIt = env.plan === undefined ? undefined : it;
  planIt?.(
    "a claim and an accept read the total caps through the (ns, kind, retain_until) index, and a claim the owner caps through the owner index",
    async () => {
      const p = await env.fresh();
      await install(p);
      const plan = await (env.plan as NonNullable<SchemaEnv["plan"]>)(p);
      const caps = { ownerCount: 10, ownerBytes: 1000, totalCount: 1000, totalBytes: 100_000 };
      const claimed = await plan.stores.ledger.claim({
        kind: "idempotency",
        scope: "one",
        owner: "u1",
        holder: "h",
        now: 1000,
        leaseUntil: 1500,
        retainUntil: 2000,
        reserveBytes: 10,
        caps,
      });
      assert.equal(claimed.state, "claimed");
      const result = { status: 200, headers: [], body: new Uint8Array(1) };
      const ledger = plan.stores.ledger;
      const kept = await ledger.accept("idempotency", "one", "h", 1000, 2000, caps, result);
      assert.equal(kept, true);
      // The index names in the plan of the one statement that starts so, one per cap subquery.
      const used = async (start: string) => {
        const mine = plan.sent().filter((s) => s.sql.startsWith(`${start} ${p}ledger `));
        assert.equal(mine.length, 1, `one ${start}`);
        const { sql, params } = mine[0] as { sql: string; params: unknown[] };
        const text = await plan.explain(sql, params);
        const n = (index: string) => text.split(p + index).length - 1;
        return { retain: n("ledger_retain"), owner: n("ledger_owner"), text };
      };
      const claim = await used("INSERT INTO");
      assert.deepEqual([claim.retain, claim.owner], [2, 2], claim.text);
      const accept = await used("UPDATE");
      assert.equal(accept.retain, 1, accept.text);
    },
  );
  planIt?.(
    "the usage statements read through the owner indexes, not a scan of the table",
    async () => {
      const p = await env.fresh();
      await install(p);
      const plan = await (env.plan as NonNullable<SchemaEnv["plan"]>)(p);
      // The first call also runs the schema check.
      await usage(plan.stores.objects, "alice");
      await usage(plan.stores.verbs, "alice");
      const before = plan.sent().length;
      await usage(plan.stores.objects, "alice");
      await usage(plan.stores.verbs, "alice");
      const sent = plan.sent().slice(before);
      for (const t of ["objects", "verbs"]) {
        const mine = sent.filter((s) => s.sql.includes(`${p}${t}`));
        assert.equal(mine.length, 1, `${t}: one statement per usage call`);
        const { sql, params } = mine[0] as { sql: string; params: unknown[] };
        const text = await plan.explain(sql, params);
        assert.match(text, new RegExp(`${p}${t}_owner`), `${t} plan: ${text}`);
      }
    },
  );
}
