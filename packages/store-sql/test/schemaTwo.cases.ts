// Schema 2 of the SQL stores: two (ns, owner) indexes for the per-owner caps and nothing else (#166, ADR 0033 sections 1
// and 9). One set of cells, run against each backend through a small environment.
import assert from "node:assert/strict";
import { type Dialect, schema } from "../src/index.ts";
import { MSG } from "./helpers.ts";

type Row = Record<string, unknown>;
type Stores = {
  objects: { getObject(p: string): unknown; putObject?(p: string, r: object, v: null): unknown };
  verbs: { list(): unknown };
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
};

// The tables as schema 1 created them, kept here as the table set an older install holds.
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

type Cell = (name: string, fn: () => Promise<void>) => void;

export function schemaTwoCases(it: Cell, env: SchemaEnv) {
  const meta = async (p: string) =>
    Object.fromEntries(
      (await env.rows(`SELECT key, value FROM ${p}meta`)).map((r) => [r.key, Number(r.value)]),
    );
  const hasOwnerIndex = async (p: string) => {
    for (const t of ["objects", "verbs"]) {
      const cols = (await env.indexes(p + t)).map((c) => c.join());
      assert.ok(
        cols.includes("ns,owner"),
        `${t} has an (ns, owner) index: ${JSON.stringify(cols)}`,
      );
    }
  };
  const install = async (p: string) => {
    for (const s of schema(env.dialect, { prefix: p })) await env.exec(s);
  };
  const oldInstall = async (p: string) => {
    for (const s of schemaOne(env.dialect, p)) await env.exec(s);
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

  it("running the schema twice keeps one owner index per table and the meta rows at schema 2, compat 1", async () => {
    const p = await env.fresh();
    await install(p);
    await install(p);
    for (const t of ["objects", "verbs"]) {
      const owner = (await env.indexes(p + t)).filter((c) => c.join() === "ns,owner");
      assert.equal(owner.length, 1, t);
    }
    assert.deepEqual(await meta(p), { schema: 2, compat: 1 });
  });

  it("a schema 1 table set, without the owner indexes, is refused with the schema error and nothing is written", async () => {
    const p = await env.fresh();
    await oldInstall(p);
    const store = () => env.store(p);
    await assert.rejects(async () => store().objects.getObject("/x"), { message: MSG(p) });
    await assert.rejects(async () => store().verbs.list(), { message: MSG(p) });
    await assert.rejects(
      async () => store().objects.putObject?.("/x", { owner: "alice", members: {} }, null),
      { message: MSG(p) },
    );
    assert.deepEqual(await env.rows(`SELECT path FROM ${p}objects`), []);
  });

  it("a table set upgraded from schema 1 by running the exported schema opens, keeps its rows and counts them", async () => {
    const p = await env.fresh();
    await oldInstall(p);
    await env.exec(oldWriterRow(p));
    await install(p);
    await hasOwnerIndex(p);
    assert.deepEqual(await meta(p), { schema: 2, compat: 1 });
    const s = env.store(p);
    assert.deepEqual(((await s.objects.getObject("/old")) as { members: unknown }).members, {
      k: "v",
    });
    const won = await s.objects.putObject?.("/new", { owner: "alice", members: { n: 1 } }, null);
    assert.equal(typeof won, "string", "a write against the upgraded tables wins");
    const u = (await usage((s as { objects: object }).objects, "alice")) as { objects: number };
    assert.equal(u.objects, 2);
  });

  it("a schema 2 table set still passes a schema 1 build's check, and a row a schema 1 writer inserts is seen", async () => {
    const p = await env.fresh();
    await install(p);
    // A schema 1 build runs while compat <= 1 <= schema.
    const m = await meta(p);
    assert.ok(
      m.compat !== undefined && m.schema !== undefined && m.compat <= 1 && 1 <= m.schema,
      JSON.stringify(m),
    );
    await env.exec(oldWriterRow(p));
    const s = env.store(p);
    assert.ok(await s.objects.getObject("/old"));
    assert.equal(((await usage(s.objects, "alice")) as { objects: number }).objects, 1);
  });
}
