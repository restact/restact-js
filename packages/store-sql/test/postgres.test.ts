// postgresStore against a real server through a pool of connections (ADR 0016, sections 2, 4, 7 and 8). The file
// needs RESTACT_PG_URL: CI sets it, and without it there the file fails instead of passing by doing nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import { type ArtifactStore, createCore, type ObjectStore, type VerbStore } from "@restact/core";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "@restact/core/contract";
import pg from "pg";
import { cascadeRefuseCases } from "../../core/test/cascadeRefuse.cases.ts";
import { createOnlyUploads } from "../../core/test/createOnly.cases.ts";
import { newPathCases } from "../../core/test/newPath.cases.ts";
import { postgresDialect } from "../src/index.ts";
import { postgresStore } from "../src/postgres.ts";
import {
  aPath,
  CATALOG,
  type Catalog,
  candidatesOf,
  depthCase,
  enc,
  expectedFor,
  idsOf,
  MSG,
  mixedCatalog,
  NEWER,
  NOT_INSTALLED,
  obj,
  PATHS,
  prng,
  same,
  seed,
  singleIdCatalog,
  verb,
} from "./helpers.ts";
import { pgIndexes, pgPlan, schemaThreeCases } from "./schemaThree.cases.ts";
import { verbDeleteCases } from "./verbDelete.cases.ts";

const URL = process.env.RESTACT_PG_URL;

if (!URL) {
  if (process.env.CI) {
    it("RESTACT_PG_URL is set", () => {
      assert.fail(
        "RESTACT_PG_URL is not set, and CI must run the Postgres tests against a real server",
      );
    });
  } else {
    it("postgres tests", { skip: "set RESTACT_PG_URL to run the Postgres tests" }, () => {});
  }
} else {
  const pool = new pg.Pool({ connectionString: URL, max: 8 });
  type Q = (
    sql: string,
    params: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  const query: Q = (sql, params) => pool.query(sql, params);
  // Loaded lazily, so a missing module fails each test and not the whole file.
  const load = () => import("../src/postgres.ts");
  const TABLES = [
    "meta",
    "objects",
    "verbs",
    "artifacts",
    "artifact_chunks",
    "ledger",
    "ledger_charge",
  ];

  let seq = 0;
  const prefixes: string[] = [];
  const freshPrefix = () => {
    const p = `pgt_${process.pid.toString(36)}_${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;
    prefixes.push(p);
    return p;
  };
  after(async () => {
    for (const p of prefixes) {
      await pool.query(`DROP TABLE IF EXISTS ${TABLES.map((t) => p + t).join(", ")}`);
    }
    await pool.end();
  });

  type Opts = { namespace?: string; pageSize?: number };
  type Stores = {
    objects: Required<ObjectStore>;
    verbs: Required<VerbStore>;
    artifacts: ArtifactStore;
  };
  const storeOn = async (prefix: string, q: Q, opts: Opts = {}) =>
    (await load()).postgresStore(q, { prefix, ...opts }) as Stores;
  const install = async (prefix: string) => {
    for (const s of (await load()).postgresSchema({ prefix })) await pool.query(s);
  };
  // A store on its own table set, with the schema run as a host's migration would.
  async function make(opts: Opts = {}) {
    const prefix = freshPrefix();
    await install(prefix);
    return { prefix, ...(await storeOn(prefix, query, opts)) };
  }

  // A query function that sees every statement, and may answer or throw in place of the server. `hook` returns
  // undefined to pass a statement through.
  type Hook = (sql: string, params: unknown[]) => Awaited<ReturnType<Q>> | undefined;
  function spy(hook: Hook = () => undefined) {
    const calls: string[] = [];
    const q: Q = async (sql, params) => {
      calls.push(sql);
      return hook(sql, params) ?? query(sql, params);
    };
    return { q, calls };
  }
  const lost = () => Object.assign(new Error("could not serialize access"), { code: "40001" });
  const won = (v: unknown): string => {
    assert.equal(typeof v, "string", "the write wins");
    return v as string;
  };
  // Random base64url text does not compress, so key sizes are what the index sees.
  const rnd = (n: number) =>
    randomBytes(Math.ceil(n * 0.75) + 3)
      .toString("base64url")
      .slice(0, n);
  const bytesOf = (s: string) => Buffer.byteLength(s);
  const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

  // pageSize 1 sends a cursor on every page of the contract suites' small walks.
  artifactStoreContract({ describe, it }, "postgresStore", async () => (await make()).artifacts);
  for (const [label, opts] of [
    ["default page size", {}],
    ["pageSize 1", { pageSize: 1 }],
  ] as const) {
    objectStoreContract(
      { describe, it },
      `postgresStore, ${label}`,
      async () => (await make(opts)).objects,
      { scan: true, scanDescending: true },
    );
    verbStoreContract(
      { describe, it },
      `postgresStore, ${label}`,
      async () => (await make(opts)).verbs,
      async () => make(opts),
    );
    objectStoreContract(
      { describe, it },
      `postgresStore, ${label}, guard`,
      async () => (await make(opts)).objects,
      { guard: true },
    );
  }
  createOnlyUploads("postgresStore", () => make());
  newPathCases("postgresStore", () => make());
  cascadeRefuseCases("postgresStore", () => make());
  verbDeleteCases("postgresStore", () => make());

  describe("postgresStore scan", () => {
    it("defines scan, so the core can serve verb-object-query on it (ADR 0031)", async () => {
      assert.equal(typeof ((await make()).objects as { scan?: unknown }).scan, "function");
    });
  });

  // The deleteBound contract cases return early on a store without it, so each shipped store must have it.
  it("postgres: verbs has deleteBound", async () => {
    assert.equal(typeof (await make()).verbs.deleteBound, "function");
  });

  // #166: the contract cases for `usage` return early on a store without it, so each shipped store must have it.
  describe("postgresStore usage", () => {
    it("objects and verbs each have a usage method", async () => {
      const { objects, verbs } = await make();
      assert.equal(typeof (objects as { usage?: unknown }).usage, "function");
      assert.equal(typeof (verbs as { usage?: unknown }).usage, "function");
    });

    it("two namespaces on one table set keep separate figures", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      const a = await storeOn(prefix, query, { namespace: "a" });
      const b = await storeOn(prefix, query, { namespace: "b" });
      await a.objects.putObject("/x", { owner: "alice", members: { n: 1 } }, null);
      await a.objects.putObject("/y", { owner: "alice", members: { n: 1 } }, null);
      await b.objects.putObject("/x", { owner: "alice", members: { n: 1 } }, null);
      const count = async (s: object) =>
        (await (s as { usage(o: string): Promise<{ objects: number }> }).usage("alice")).objects;
      assert.equal(await count(a.objects), 2);
      assert.equal(await count(b.objects), 1);
    });
  });

  // The plain write below commits while putBound waits on the verb row. putBound must then answer false and leave
  // the anchor's version alone: the verb write and the anchor bump are both-or-neither (ADR 0027 section 6).
  describe("postgresStore putBound is both-or-neither under a concurrent plain write", () => {
    const plain: [string, (t: string) => string][] = [
      ["delete", (t) => `DELETE FROM ${t} WHERE name = $1`],
      ["put", (t) => `UPDATE ${t} SET version = 'rival', code = $2 WHERE name = $1`],
    ];
    for (const [label, sql] of plain) {
      it(`a plain ${label} that commits first: false, and the anchor keeps its version`, async () => {
        const { prefix, objects, verbs } = await make();
        await objects.putObject("/pets", { owner: "alice", members: {} } as never, null);
        const anchor = {
          path: "/pets",
          version: (await objects.getAccess("/pets"))?.version as string,
        };
        const v1 = won(await verbs.put(verb({ pattern: "pets", name: "feed" }), null));
        const table = `${prefix}verbs`;
        const holder = await pool.connect();
        let pending: unknown;
        try {
          await holder.query("BEGIN");
          await holder.query(
            sql(table),
            ["feed", Buffer.from("rival")].slice(0, label === "put" ? 2 : 1),
          );
          pending = verbs.putBound?.(verb({ pattern: "pets", name: "feed" }), v1, anchor);
          // Proof the write is blocked on the held row, so the plain write really lands first.
          let waiting = 0;
          for (let i = 0; i < 100 && waiting === 0; i++) {
            const { rows } = await pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
              [`%${table}%`],
            );
            waiting = Number(rows[0]?.n);
            if (waiting === 0) await new Promise((r) => setTimeout(r, 50));
          }
          assert.ok(waiting >= 1, "putBound waited on the held verb row (the intercept fired)");
          await holder.query("COMMIT");
        } catch (e) {
          await holder.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          holder.release();
        }
        assert.equal(await pending, false);
        assert.equal(
          (await objects.getAccess("/pets"))?.version,
          anchor.version,
          "the anchor did not move",
        );
      });
    }
  });

  // A create (ifVersion null) of 'feed' races a plain write that renames feed2 to feed and has not committed. The
  // create must wait on that row, then lose, and the anchor must not move: the guard of ADR 0027 section 6 for a
  // create, where the rows above cover a replace.
  describe("postgresStore putBound on a create racing a plain write of the same verb row", () => {
    it("is false after the plain write commits, and the anchor keeps its version", async () => {
      const { prefix, objects, verbs } = await make();
      await objects.putObject("/pets", { owner: "alice", members: {} } as never, null);
      const anchor = {
        path: "/pets",
        version: (await objects.getAccess("/pets"))?.version as string,
      };
      won(await verbs.put(verb({ pattern: "pets", name: "feed2" }), null));
      const table = `${prefix}verbs`;
      const holder = await pool.connect();
      let pending: unknown;
      try {
        await holder.query("BEGIN");
        await holder.query(`UPDATE ${table} SET name = 'feed' WHERE name = 'feed2'`);
        pending = verbs.putBound?.(verb({ pattern: "pets", name: "feed" }), null, anchor);
        // Proof the create is blocked on the held row, so the plain write really lands first.
        let waiting = 0;
        for (let i = 0; i < 100 && waiting === 0; i++) {
          const { rows } = await pool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
            [`%${table}%`],
          );
          waiting = Number(rows[0]?.n);
          if (waiting === 0) await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(waiting >= 1, "putBound waited on the held verb row (the intercept fired)");
        await holder.query("COMMIT");
      } catch (e) {
        await holder.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        holder.release();
      }
      assert.equal(await pending, false);
      assert.equal(
        (await objects.getAccess("/pets"))?.version,
        anchor.version,
        "the anchor did not move",
      );
      assert.equal((await verbs.get("pets", "feed"))?.name, "feed", "the plain write's row stands");
    });
  });

  // Each write below holds its row while the delete waits on it, then commits, so the delete decides on state that its
  // own snapshot did not see.
  describe("postgresStore deleteBound and deleteObject behind a concurrent write", () => {
    async function behind(sql: (prefix: string) => string[], how: "bound" | "object" = "bound") {
      const { prefix, objects, verbs } = await make();
      const version = won(
        await objects.putObject("/pets", { owner: "alice", members: {} } as never, null),
      );
      won(await verbs.put(verb({ pattern: "pets", name: "feed" }), null));
      won(await verbs.put(verb({ pattern: "pets/{id}", name: "walk" }), null));
      const holder = await pool.connect();
      let pending: unknown;
      try {
        await holder.query("BEGIN");
        for (const s of sql(prefix)) await holder.query(s);
        pending =
          how === "bound"
            ? verbs.deleteBound({ path: "/pets", version })
            : objects.deleteObject("/pets", version);
        let waiting = 0;
        for (let i = 0; i < 100 && waiting === 0; i++) {
          const { rows } = await pool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
            [how === "bound" ? `%${prefix}verbs%` : `DELETE FROM ${prefix}objects%`],
          );
          waiting = Number(rows[0]?.n);
          if (waiting === 0) await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(waiting >= 1, "the delete waited on the held row (the intercept fired)");
        await holder.query("COMMIT");
      } catch (e) {
        await holder.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        holder.release();
      }
      const names = async () => (await verbs.anchored("pets")).items.map((h) => h.name).sort();
      return { objects, done: await pending, names };
    }

    it("a deploy that commits first: false, and every verb and the object stay", async () => {
      const { objects, done, names } = await behind((p) => [
        `UPDATE ${p}objects SET version = 'rival' WHERE path = '/pets'`,
        `INSERT INTO ${p}verbs SELECT * FROM (SELECT ns, 'late' AS name, pattern, owner, policy, declarations, lang, code, extra, version, created_at, updated_at FROM ${p}verbs WHERE name = 'feed') v`,
      ]);
      assert.equal(done, false);
      assert.deepEqual(await names(), ["feed", "late", "walk"]);
      assert.equal((await objects.getAccess("/pets"))?.version, "rival");
    });

    it("deleteObject, as _cascade=refuse calls it, behind a deploy that commits first: false, and all stay", async () => {
      const { objects, done, names } = await behind(
        (p) => [
          `UPDATE ${p}objects SET version = 'rival' WHERE path = '/pets'`,
          `INSERT INTO ${p}verbs SELECT * FROM (SELECT ns, 'late' AS name, pattern, owner, policy, declarations, lang, code, extra, version, created_at, updated_at FROM ${p}verbs WHERE name = 'feed') v`,
        ],
        "object",
      );
      assert.equal(done, false);
      assert.deepEqual(await names(), ["feed", "late", "walk"]);
      assert.equal((await objects.getAccess("/pets"))?.version, "rival");
    });

    it("a verb write that leaves the object's version alone: true, and that verb goes too", async () => {
      const { objects, done, names } = await behind((p) => [
        `UPDATE ${p}verbs SET version = 'rival' WHERE name = 'feed'`,
      ]);
      assert.equal(done, true);
      assert.deepEqual(await names(), []);
      assert.equal(await objects.getObject("/pets"), undefined);
    });
  });

  describe("postgresStore declarations", () => {
    it("is async, conditional and atomic", async () => {
      const { objects, verbs, artifacts } = await make();
      for (const s of [objects, verbs, artifacts]) assert.equal("sync" in s, false);
      assert.equal(objects.atomicConditional, true);
      assert.equal(verbs.atomicConditional, true);
      assert.equal(objects.consistency, "conditional");
    });

    it("postgresSchema is idempotent DDL, one statement per entry", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      await install(prefix);
      const { rows } = await pool.query(`SELECT key, value FROM ${prefix}meta ORDER BY key`);
      assert.deepEqual(rows, [
        { key: "compat", value: 1 },
        { key: "schema", value: 3 },
      ]);
    });
  });

  describe("schema 3", () => {
    schemaThreeCases(it, {
      dialect: postgresDialect,
      fresh: async () => freshPrefix(),
      exec: async (sql) => {
        await pool.query(sql);
      },
      rows: async (sql) => (await pool.query(sql)).rows,
      indexes: (table) => pgIndexes(async (s) => (await pool.query(s)).rows, table),
      store: (prefix) => postgresStore(query, { prefix }) as never,
      plan: pgPlan(
        async (sql, params) => pool.query(sql, params),
        (q, prefix) => postgresStore(q, { prefix }) as never,
      ),
    });
  });

  describe("keys compare by bytes on a database whose default collation is not C", () => {
    const SAMPLE = "ARRAY['B','a','Z','b','é']";
    it("the database default collation orders the sample keys differently from C", async () => {
      const order = (coll: string) =>
        pool.query(`SELECT string_agg(x, ',' ORDER BY x${coll}) AS o FROM unnest(${SAMPLE}) AS x`);
      const def = (await order("")).rows[0]?.o;
      const c = (await order(' COLLATE "C"')).rows[0]?.o;
      const { rows } = await pool.query(
        "SELECT datcollate FROM pg_database WHERE datname = current_database()",
      );
      assert.notEqual(
        def,
        c,
        `database collation ${rows[0]?.datcollate} orders the sample like C (${c}): the order cases prove nothing`,
      );
    });

    // Equality is byte for byte under every deterministic collation, so this cannot fail on collation alone; it pins
    // that case-differing keys never share a row.
    it("/K and /k are two objects with one winner each, and a verb's name differs by case", async () => {
      const { objects, verbs } = await make();
      const [a, b] = await Promise.all([
        objects.putObject("/K", obj({ owner: "upper" }), null),
        objects.putObject("/k", obj({ owner: "lower" }), null),
      ]);
      won(a);
      won(b);
      assert.equal((await objects.getObject("/K"))?.owner, "upper");
      assert.equal((await objects.getObject("/k"))?.owner, "lower");
      won(await verbs.put(verb({ name: "N" }), null));
      won(await verbs.put(verb({ name: "n" }), null));
      assert.equal((await verbs.list("n")).items.length, 1);
    });

    it("children come back in byte order, not the database's", async () => {
      const { objects } = await make();
      for (const leaf of ["b", "é", "B", "a", "Z"])
        won(await objects.putObject(`/p/${leaf}`, obj(), null));
      const got = (await objects.children("/p")).items;
      assert.deepEqual(got, ["/p/B", "/p/Z", "/p/a", "/p/b", "/p/é"]);
    });
  });

  // Keys that quote, escape, wildcard or fall outside ASCII, so a LIKE, an escape bug or a locale shows.
  const AWKWARD = [
    "K",
    "k",
    "Z",
    "a",
    "B",
    "b",
    "é",
    "É",
    "e",
    "a'b",
    "a\\b",
    "a%",
    "a_",
    "_a",
    "%",
    "_",
    "a b",
    "a ",
    "日本",
    "😀",
    "Ω",
    "z",
    "ab",
    "aB",
    "Ab",
    'a"b',
    "a;b",
    "a--",
    "a%b",
    "a_b",
    "ÿ",
    "\u{10000}",
    "~",
    "!",
  ];

  describe("paging on a real server", () => {
    for (const pageSize of [1, 7]) {
      it(`children at pageSize ${pageSize}: every item once, in byte order`, async () => {
        const { objects } = await make({ pageSize });
        for (const leaf of AWKWARD) won(await objects.putObject(`/walk/${leaf}`, obj(), null));
        // Neighbours that a prefix match or a wildcard would pull in.
        for (const p of ["/walk_/z", "/walkx/z", "/wal%/z", "/walk"])
          won(await objects.putObject(p, obj(), null));
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 200; i++) {
          const page = await objects.children("/walk", cursor);
          assert.ok(page.items.length >= 1 && page.items.length <= pageSize);
          seen.push(...page.items);
          cursor = page.next;
          if (cursor === undefined) break;
        }
        assert.equal(cursor, undefined, "the walk ends");
        assert.deepEqual(seen, AWKWARD.map((l) => `/walk/${l}`).sort(byBytes));
      });

      it(`verbs list at pageSize ${pageSize}: every item once, in (name, pattern) byte order`, async () => {
        const { verbs } = await make({ pageSize });
        const names = ["n", "N", "é", "Z", "a'b"];
        const pairs = AWKWARD.map((s, i) => ({
          name: names[i % names.length] as string,
          pattern: `/${s}`,
        }));
        for (const p of pairs) won(await verbs.put(verb(p), null));
        const walk = async (name?: string) => {
          const seen: string[][] = [];
          let cursor: string | undefined;
          for (let i = 0; i < 200; i++) {
            const page = await verbs.list(name, cursor);
            assert.ok(page.items.length >= 1 && page.items.length <= pageSize);
            seen.push(...page.items.map((h) => [h.name, h.pattern]));
            cursor = page.next;
            if (cursor === undefined) break;
          }
          assert.equal(cursor, undefined, "the walk ends");
          return seen;
        };
        const order = (a: string[], b: string[]) =>
          byBytes(a[0] as string, b[0] as string) || byBytes(a[1] as string, b[1] as string);
        const all = pairs.map((p) => [p.name, p.pattern]);
        assert.deepEqual(await walk(), [...all].sort(order));
        assert.deepEqual(await walk("n"), all.filter((p) => p[0] === "n").sort(order));
      });
    }
  });

  describe("bytes", () => {
    it("a verb's code is a plain Uint8Array and a returned array is the caller's", async () => {
      const { verbs } = await make();
      const code = enc("export default () => 'woof'");
      won(await verbs.put(verb({ code }), null));
      // Several reads at once, so pooled Buffers are in use when the arrays are inspected.
      const reads = await Promise.all(
        Array.from({ length: 6 }, () => verbs.get("/animals/dogs", "noise")),
      );
      for (const r of reads) {
        assert.equal(Object.getPrototypeOf(r?.code), Uint8Array.prototype);
        // Not a view onto node-postgres's pooled slab.
        assert.equal(r?.code.byteOffset, 0);
        assert.equal(r?.code.buffer.byteLength, r?.code.byteLength);
        assert.deepEqual(r?.code, code);
      }
      reads[0]?.code.fill(0xff);
      assert.deepEqual(reads[1]?.code, code, "a sibling read is untouched");
      assert.deepEqual((await verbs.get("/animals/dogs", "noise"))?.code, code);
    });

    for (const size of [0, 100, 1_572_864]) {
      it(`an artifact of ${size} bytes is a plain Uint8Array, and mutating it changes no later read`, async () => {
        const { artifacts } = await make();
        const data = new Uint8Array(randomBytes(size));
        await artifacts.put("k", data);
        const [got, other] = await Promise.all([artifacts.get("k"), artifacts.get("k")]);
        assert.equal(Object.getPrototypeOf(got), Uint8Array.prototype);
        // Not a view onto node-postgres's pooled slab.
        assert.equal(got?.byteOffset, 0);
        assert.equal(got?.buffer.byteLength, got?.byteLength);
        assert.ok(same(got, data), "the bytes written");
        got?.fill(0xff);
        assert.ok(same(other, data), "a sibling read is untouched");
        assert.ok(same(await artifacts.get("k"), data), "a later read is untouched");
      });
    }

    it("a 1 MiB object of multi-byte text, U+0000 and a lone surrogate round-trips", async () => {
      const { objects } = await make();
      const members = { s: `${"€".repeat(349_525)}a\u0000b\ud800` };
      assert.ok(bytesOf(JSON.stringify(members)) >= 1_048_576);
      const v = won(await objects.putObject("/big", obj({ members }), null));
      const got = await objects.getObject("/big");
      assert.ok(got?.members.s === members.s, "the text round-trips exactly");
      assert.equal(got?.version, v);
    });
  });

  describe("the schema check", () => {
    it("a prefix whose schema was never run rejects every store, then works once it is run", async () => {
      const prefix = freshPrefix();
      const { objects, verbs, artifacts } = await storeOn(prefix, query);
      const m = { message: MSG(prefix) };
      await assert.rejects(async () => objects.getObject?.("/x"), m);
      await assert.rejects(async () => objects.putObject?.("/x", obj(), null), m);
      await assert.rejects(async () => verbs.list(), m);
      await assert.rejects(async () => artifacts.get("k"), { message: NOT_INSTALLED(prefix) });
      await install(prefix);
      assert.equal(await objects.getObject("/x"), undefined);
      won(await objects.putObject?.("/x", obj(), null));
      assert.ok(await objects.getObject("/x"));
    });

    it("compat 4 rejects with the upgrade message, and a failure is not memoized", async () => {
      const { prefix, objects, verbs } = await make();
      await pool.query(`UPDATE ${prefix}meta SET value = 4`);
      await assert.rejects(async () => objects.getObject("/x"), { message: NEWER(4, prefix) });
      await assert.rejects(async () => verbs.list(), { message: NEWER(4, prefix) });
      await pool.query(`UPDATE ${prefix}meta SET value = 1 WHERE key = 'compat'`);
      assert.equal(await objects.getObject("/x"), undefined);
    });
  });

  describe("refusals throw at the call and send nothing", () => {
    const BAD = ["a\u0000b", "a\ud800b", "\udfffa"];
    it("text with U+0000 or a lone surrogate, and an object path without a slash", async () => {
      const { prefix } = await make();
      const { q, calls } = spy();
      const { objects, verbs, artifacts } = await storeOn(prefix, q);
      const bytes = new Uint8Array(1);
      // Taken before the ops, so a store without candidates fails here and not as a refusal.
      const cand = candidatesOf(verbs);
      const refused: [string, () => unknown][] = [];
      for (const b of BAD) {
        refused.push(
          [`verbs.candidates name`, () => cand("a/b", b)],
          [`getObject ${JSON.stringify(b)}`, () => objects.getObject(`/${b}`)],
          [`getAccess`, () => objects.getAccess(`/${b}`)],
          [`putObject path`, () => objects.putObject?.(`/${b}`, obj(), null)],
          [`putObject owner`, () => objects.putObject?.("/ok", obj({ owner: b }), null)],
          [`deleteObject`, () => objects.deleteObject?.(`/${b}`, "v")],
          [`children path`, () => objects.children?.(`/${b}`)],
          [`children cursor`, () => objects.children?.("/ok", b)],
          [`verbs.get pattern`, () => verbs.get(b, "n")],
          [`verbs.get name`, () => verbs.get("/p", b)],
          [`verbs.put pattern`, () => verbs.put?.(verb({ pattern: b }), null)],
          [`verbs.put name`, () => verbs.put?.(verb({ name: b }), null)],
          [`verbs.put owner`, () => verbs.put?.(verb({ owner: b }), null)],
          [`verbs.delete`, () => verbs.delete?.(b, "n", "v")],
          [`verbs.list name`, () => verbs.list(b)],
          [`verbs.list cursor`, () => verbs.list(undefined, JSON.stringify([b, "x"]))],
          [`artifacts.get`, () => artifacts.get(b)],
          [`artifacts.put`, () => artifacts.put(b, bytes)],
        );
      }
      for (const p of ["a", "", "a/b"]) {
        refused.push(
          [`getObject no slash ${p}`, () => objects.getObject(p)],
          [`getAccess no slash`, () => objects.getAccess(p)],
          [`putObject no slash`, () => objects.putObject?.(p, obj(), null)],
          [`deleteObject no slash`, () => objects.deleteObject?.(p, "v")],
          [`children no slash`, () => objects.children?.(p)],
        );
      }
      for (const c of [
        "not json",
        "[1,2]",
        '["a"]',
        '{"a":1}',
        '["a","b","c"]',
        "null",
        '["a",null]',
      ]) {
        refused.push([`malformed cursor ${c}`, () => verbs.list(undefined, c)]);
      }
      for (const [what, f] of refused) assert.throws(f, TypeError, what);
      assert.deepEqual(calls, [], "the query function is never called");
    });
  });

  describe("lost races and driver errors", () => {
    const body = (over?: Record<string, unknown>) => obj(over);

    it("40001 and a null rowCount make an object write lose, and the row is unchanged", async () => {
      const { prefix, objects } = await make();
      const v0 = won(await objects.putObject("/o", body({ owner: "first" }), null));
      for (const make40001 of [
        () => {
          throw lost();
        },
        () => ({ rows: [], rowCount: null }),
      ]) {
        let fired = 0;
        const { q } = spy((sql) => {
          if (sql.includes(`${prefix}objects `) && /^(INSERT INTO|UPDATE|DELETE FROM)/.test(sql)) {
            fired++;
            return make40001();
          }
        });
        const s = (await storeOn(prefix, q)).objects;
        assert.equal(await s.putObject("/new", body(), null), false);
        assert.equal(await s.putObject("/o", body({ owner: "second" }), v0), false);
        assert.equal(await s.deleteObject("/o", v0), false);
        assert.equal(fired, 3, "the hook saw the three writes");
      }
      assert.equal((await objects.getObject("/o"))?.owner, "first");
      assert.equal(await objects.getObject("/new"), undefined);
    });

    it("40001 and a null rowCount make a verb write lose", async () => {
      const { prefix, verbs } = await make();
      const v0 = won(await verbs.put(verb(), null));
      for (const make40001 of [
        () => {
          throw lost();
        },
        () => ({ rows: [], rowCount: null }),
      ]) {
        let fired = 0;
        const { q } = spy((sql) => {
          if (sql.includes(`${prefix}verbs `) && /^(INSERT INTO|UPDATE|DELETE FROM)/.test(sql)) {
            fired++;
            return make40001();
          }
        });
        const s = (await storeOn(prefix, q)).verbs;
        assert.equal(await s.put(verb({ name: "other" }), null), false);
        assert.equal(await s.put(verb({ owner: "bob" }), v0), false);
        assert.equal(await s.delete("/animals/dogs", "noise", v0), false);
        assert.equal(fired, 3, "the hook saw the three writes");
      }
      assert.equal((await verbs.get("/animals/dogs", "noise"))?.owner, "alice");
    });

    it("40001 on a chunk insert is not a lost race: put rejects with it and the old artifact stays", async () => {
      const { prefix, artifacts } = await make();
      const old = new Uint8Array(randomBytes(2000));
      await artifacts.put("k", old);
      let fired = 0;
      const err = lost();
      const { q, calls } = spy((sql) => {
        if (sql.startsWith(`INSERT INTO ${prefix}artifact_chunks `)) {
          fired++;
          throw err;
        }
      });
      const s = await storeOn(prefix, q);
      await assert.rejects(
        async () => s.artifacts.put("k", new Uint8Array(randomBytes(2000))),
        (e) => {
          assert.equal(e, err);
          assert.equal((e as { code?: string }).code, "40001");
          return true;
        },
      );
      assert.equal(fired, 1);
      assert.equal(
        calls.filter((c) => new RegExp(`^(UPDATE|INSERT INTO) ${prefix}artifacts\\b`).test(c))
          .length,
        0,
        "no swap",
      );
      assert.deepEqual(await artifacts.get("k"), old);
    });

    it("40001 on the head swap is a lost put: it resolves, the previous artifact stays, no orphan chunks", async () => {
      const { prefix, artifacts } = await make();
      const old = new Uint8Array(randomBytes(2000));
      await artifacts.put("k", old);
      let fired = 0;
      const { q } = spy((sql) => {
        if (new RegExp(`^(UPDATE|INSERT INTO) ${prefix}artifacts\\b`).test(sql)) {
          fired++;
          throw lost();
        }
      });
      const s = await storeOn(prefix, q);
      await s.artifacts.put("k", new Uint8Array(randomBytes(2000)));
      assert.equal(fired, 1);
      assert.deepEqual(await artifacts.get("k"), old);
      const { rows } = await pool.query(
        `SELECT count(DISTINCT gen)::int AS gens FROM ${prefix}artifact_chunks`,
      );
      assert.equal(rows[0]?.gens, 1);
    });

    // The store reads null as "not one row" anyway, so only the reported count shows the glue mapped it to 0.
    it("a null rowCount on a chunk insert is reported as 0 rows changed", async () => {
      const { prefix } = await make();
      let fired = 0;
      const { q } = spy((sql) => {
        if (sql.startsWith(`INSERT INTO ${prefix}artifact_chunks `)) {
          fired++;
          return { rows: [], rowCount: null };
        }
      });
      const s = await storeOn(prefix, q);
      await assert.rejects(async () => s.artifacts.put("k", new Uint8Array(3)), /changed 0 rows/);
      assert.equal(fired, 1);
    });

    it("40001 on a read is not a lost race: it propagates unchanged", async () => {
      const { prefix, objects } = await make();
      won(await objects.putObject("/o", obj(), null));
      const err = lost();
      let fired = 0;
      const { q } = spy((sql) => {
        if (sql.startsWith("SELECT") && sql.includes(`${prefix}objects `)) {
          fired++;
          throw err;
        }
      });
      const s = await storeOn(prefix, q);
      await assert.rejects(
        async () => s.objects.getObject("/o"),
        (e) => e === err && (e as { code?: string }).code === "40001",
      );
      await assert.rejects(
        async () => s.objects.children("/"),
        (e) => e === err,
      );
      assert.equal(fired, 2);
    });

    it("any other error code propagates unchanged from putObject and artifacts.put", async () => {
      const { prefix } = await make();
      const boom = Object.assign(new Error("statement timeout"), { code: "57014" });
      let fired = 0;
      const { q } = spy((sql) => {
        if (/^(INSERT INTO|UPDATE)/.test(sql) && sql.includes(`${prefix}objects `)) {
          fired++;
          throw boom;
        }
        if (sql.startsWith(`INSERT INTO ${prefix}artifact_chunks `)) {
          fired++;
          throw boom;
        }
      });
      const s = await storeOn(prefix, q);
      const same = (e: unknown) => {
        assert.equal(e, boom);
        assert.equal((e as { code: string }).code, "57014");
        return true;
      };
      await assert.rejects(async () => s.objects.putObject?.("/x", obj(), null), same);
      await assert.rejects(async () => s.objects.putObject?.("/x", obj(), "v"), same);
      await assert.rejects(async () => s.artifacts.put("k", new Uint8Array(3)), same);
      assert.equal(fired, 3);
    });
  });

  describe("key lengths against the real index limit", () => {
    // A 255-byte namespace and no other limit but the server's, as ADR 0016 section 7 sets out.
    const NS = rnd(255);
    const objPathOf = (total: number) => `/${rnd(total - 3)}/x`; // parent of total - 2 bytes, leaf of 1
    const code54000 = (e: unknown) => {
      assert.equal(
        (e as { code?: string }).code,
        "54000",
        "the driver's program_limit_exceeded error",
      );
      return true;
    };

    it("the core's maximum keys store, read back and list", async () => {
      const { objects, verbs } = await make({ namespace: NS });
      const parent = `/${rnd(1022)}`;
      const path = `${parent}/x`;
      assert.equal(bytesOf(parent), 1023);
      assert.equal(bytesOf(path), 1025);
      const v = won(await objects.putObject(path, obj(), null));
      assert.equal((await objects.getObject(path))?.version, v);
      assert.deepEqual((await objects.children(parent)).items, [path]);
      const pattern = rnd(1024);
      const name = rnd(256);
      won(await verbs.put(verb({ pattern, name }), null));
      assert.equal((await verbs.get(pattern, name))?.name, name);
      assert.deepEqual(
        (await verbs.list()).items.map((h) => [h.name, h.pattern]),
        [[name, pattern]],
      );
      assert.equal((await verbs.list(name)).items.length, 1);
    });

    // Measured on Postgres 17 with 8 kB pages and this namespace: objects accept a key up to about 2,430 bytes and
    // verbs a pattern up to about 2,172 (name 256). The checks keep a margin on each side.
    it("an object key a little under the limit stores and one a little over rejects", async () => {
      const { objects } = await make({ namespace: NS });
      won(await objects.putObject(objPathOf(2400), obj(), null));
      await assert.rejects(async () => objects.putObject(objPathOf(2480), obj(), null), code54000);
    });

    it("a verb pattern a little under the limit stores and one a little over rejects", async () => {
      const { verbs } = await make({ namespace: NS });
      const name = rnd(256);
      won(await verbs.put(verb({ pattern: rnd(2100), name }), null));
      await assert.rejects(
        async () => verbs.put?.(verb({ pattern: rnd(2250), name }), null),
        code54000,
      );
    });

    for (const size of [3000, 9000]) {
      it(`a ${size}-byte object key or verb pattern rejects with the driver's error, never as absent`, async () => {
        const { objects, verbs } = await make({ namespace: NS });
        await assert.rejects(
          async () => objects.putObject(`/${rnd(size - 1)}`, obj(), null),
          code54000,
        );
        await assert.rejects(
          async () => objects.putObject(objPathOf(size), obj(), null),
          code54000,
        );
        await assert.rejects(
          async () => verbs.put(verb({ pattern: rnd(size), name: rnd(256) }), null),
          code54000,
        );
      });
    }
  });

  describe("interleaving on real connections", () => {
    const N = 16;
    const REPS = 50;
    const one = <T>(rs: T[], ok: (r: T) => boolean) => {
      const w = rs.flatMap((r, i) => (ok(r) ? [i] : []));
      assert.equal(w.length, 1, "exactly one writer wins");
      return w[0] as number;
    };

    it("16 concurrent object creates of one path have one winner, 50 times", async () => {
      const { objects } = await make();
      for (let rep = 0; rep < REPS; rep++) {
        const path = `/race/create/${rep}`;
        const rs = await Promise.all(
          Array.from({ length: N }, (_, i) =>
            objects.putObject(path, obj({ owner: `u${i}` }), null),
          ),
        );
        const w = one(rs, (r) => typeof r === "string");
        const got = await objects.getObject(path);
        assert.equal(got?.owner, `u${w}`);
        assert.equal(got?.version, rs[w]);
      }
    });

    it("16 concurrent replaces at one version have one winner, 50 times", async () => {
      const { objects } = await make();
      for (let rep = 0; rep < REPS; rep++) {
        const path = `/race/replace/${rep}`;
        const v0 = won(await objects.putObject(path, obj({ owner: "first" }), null));
        const rs = await Promise.all(
          Array.from({ length: N }, (_, i) => objects.putObject(path, obj({ owner: `u${i}` }), v0)),
        );
        const w = one(rs, (r) => typeof r === "string");
        const got = await objects.getObject(path);
        assert.equal(got?.owner, `u${w}`);
        assert.equal(got?.version, rs[w]);
      }
    });

    it("16 concurrent deletes at one version have one winner, 50 times", async () => {
      const { objects } = await make();
      for (let rep = 0; rep < REPS; rep++) {
        const path = `/race/delete/${rep}`;
        const v0 = won(await objects.putObject(path, obj(), null));
        const rs = await Promise.all(
          Array.from({ length: N }, () => objects.deleteObject(path, v0)),
        );
        one(rs, (r) => r === true);
        assert.equal(await objects.getObject(path), undefined);
      }
    });

    it("16 concurrent verb creates, replaces and deletes have one winner each, 50 times", async () => {
      const { verbs } = await make();
      for (let rep = 0; rep < REPS; rep++) {
        const name = `race${rep}`;
        const created = await Promise.all(
          Array.from({ length: N }, (_, i) => verbs.put(verb({ name, owner: `u${i}` }), null)),
        );
        const c = one(created, (r) => typeof r === "string");
        assert.equal((await verbs.get("/animals/dogs", name))?.owner, `u${c}`);
        const v1 = created[c] as string;
        const replaced = await Promise.all(
          Array.from({ length: N }, (_, i) => verbs.put(verb({ name, owner: `r${i}` }), v1)),
        );
        const r = one(replaced, (x) => typeof x === "string");
        const got = await verbs.get("/animals/dogs", name);
        assert.equal(got?.owner, `r${r}`);
        assert.equal(got?.version, replaced[r]);
        const deleted = await Promise.all(
          Array.from({ length: N }, () =>
            verbs.delete("/animals/dogs", name, replaced[r] as string),
          ),
        );
        one(deleted, (x) => x === true);
        assert.equal(await verbs.get("/animals/dogs", name), undefined);
      }
    });

    it("8 concurrent artifact puts of one key leave one input whole and one generation of chunks", async () => {
      const { prefix, artifacts } = await make();
      for (let rep = 0; rep < 3; rep++) {
        const key = `k${rep}`;
        // 1.2 MiB each: two chunks, so a torn mix of generations would show.
        const inputs = Array.from({ length: 8 }, () => new Uint8Array(randomBytes(1_258_291)));
        await Promise.all(inputs.map((d) => artifacts.put(key, d)));
        const got = await artifacts.get(key);
        assert.ok(got, "the artifact is present");
        assert.equal(
          inputs.filter((d) => Buffer.from(d).equals(got)).length,
          1,
          "one input, whole",
        );
        const { rows } = await pool.query(
          `SELECT count(DISTINCT gen)::int AS gens, count(*)::int AS n FROM ${prefix}artifact_chunks WHERE key = $1`,
          [key],
        );
        assert.deepEqual(rows[0], { gens: 1, n: 2 });
      }
    });
  });
  describe("verbs.candidates", () => {
    it("returns exactly the matching headers, named and unnamed, for every path", async () => {
      const { verbs } = await make();
      await seed(verbs, CATALOG);
      const cand = candidatesOf(verbs);
      for (const path of PATHS) {
        for (const name of [undefined, "get", "put", "none"]) {
          assert.deepEqual(
            idsOf(await cand(path, name)),
            expectedFor(CATALOG, path, name),
            `${JSON.stringify(path)} ${String(name)}`,
          );
        }
      }
    });

    it("sends one query per call, including for a 512-segment path", async () => {
      const { prefix } = await make();
      const { q, calls } = spy();
      const { verbs } = await storeOn(prefix, q);
      await seed(verbs, CATALOG);
      const cand = candidatesOf(verbs);
      const long = ["a", ...Array.from({ length: 511 }, (_, i) => `s${i}`)].join("/");
      for (const [path, name] of [
        ["a/b/c", "get"],
        ["a/b/c", undefined],
        [long, "get"],
        [long, undefined],
      ] as const) {
        calls.length = 0;
        const got = await cand(path, name);
        assert.equal(calls.length, 1, `one query: ${calls.join(" | ")}`);
        assert.deepEqual(idsOf(got), expectedFor(CATALOG, path, name));
      }
    });

    for (const bad of ["b\u0000c", "b\ud800c", "\udc00"]) {
      it(`a path segment ${JSON.stringify(bad)} matches {id} and a literal never, and no statement carries it`, async () => {
        const { prefix } = await make();
        const sent: { sql: string; params: unknown[] }[] = [];
        const { verbs } = await storeOn(prefix, (sql, params) => {
          sent.push({ sql, params });
          return query(sql, params);
        });
        await seed(verbs, [
          ["a/{id}", "n"],
          ["a/b", "n"],
        ]);
        const cand = candidatesOf(verbs);
        await cand("a/b", "n"); // the first call also runs the memoised schema check
        sent.length = 0;
        assert.deepEqual(idsOf(await cand(`a/${bad}`, "n")), ["n@a/{id}"]);
        assert.equal(sent.length, 1, "the lookup sent one statement");
        // The server cannot store U+0000 and a driver rewrites a lone surrogate, so the text must not travel at all,
        // raw or as a JSON escape.
        const escaped = JSON.stringify(bad).slice(1, -1);
        for (const p of sent.flatMap((c) => c.params)) {
          const text = typeof p === "string" ? p : JSON.stringify(p);
          assert.ok(
            !text.includes(bad) && !text.includes(escaped),
            `a parameter carries the segment: ${text}`,
          );
        }
      });
    }

    it("deleteBound leaves another namespace's object and verbs at the same path", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      const one = await storeOn(prefix, query, { namespace: "one" });
      const two = await storeOn(prefix, query, { namespace: "two" });
      const version = await one.objects.putObject?.("/p", obj(), null);
      await two.objects.putObject?.("/p", obj(), null);
      for (const s of [one, two]) await s.verbs.put?.(verb({ pattern: "p/{id}" }), null);
      const anchor = { path: "/p", version: version as string };
      assert.equal(await two.verbs.deleteBound?.(anchor), false, "not at the other's version");
      assert.equal(await one.verbs.deleteBound?.(anchor), true);
      assert.equal((await one.verbs.list()).items.length, 0);
      assert.equal((await two.verbs.list()).items.length, 1);
      assert.ok(await two.objects.getObject("/p"));
    });

    it("keeps two namespaces on one prefix apart, and compares segments by bytes", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      const one = await storeOn(prefix, query, { namespace: "one" });
      const two = await storeOn(prefix, query, { namespace: "two" });
      await seed(one.verbs, [
        ["a/b", "n"],
        ["a/B", "n"],
        ["a/b-x", "n"],
        ["a/b0", "n"],
      ]);
      await seed(two.verbs, [
        ["a/{id}", "n"],
        ["a", "m"],
      ]);
      assert.deepEqual(idsOf(await candidatesOf(one.verbs)("a/b")), ["n@a/b"]);
      assert.deepEqual(idsOf(await candidatesOf(one.verbs)("a/b/c")), ["n@a/b"]);
      assert.deepEqual(idsOf(await candidatesOf(two.verbs)("a/b")), ["m@a", "n@a/{id}"]);
    });

    it("the schema creates the index on ns, pattern, name, and running it twice keeps one", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      await install(prefix);
      const { rows } = await pool.query(
        "SELECT indexname, indexdef FROM pg_indexes WHERE indexname = $1",
        [`${prefix}verbs_pattern`],
      );
      assert.equal(rows.length, 1);
      assert.match(String(rows[0]?.indexdef), /\(ns, pattern, name\)/);
    });
  });

  // A short path's statement only probes: every index access to the verbs table has an equality on ns, pattern and,
  // when named, name, and at most 15 probes keep the pages few.
  async function assertPointProbes(prefix: string, sql: string, params: unknown[], named: boolean) {
    const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
    assert.ok(top, "the server returned a plan");
    assert.equal(
      walk(top).filter((n) => n["Node Type"] === "Recursive Union").length,
      0,
      "a short path does not walk",
    );
    const mine = walk(top).filter(
      (n) =>
        n["Relation Name"] === `${prefix}verbs` ||
        String(n["Index Name"] ?? "").startsWith(`${prefix}verbs`),
    );
    assert.ok(mine.length >= 1, "the plan reads the verbs table");
    for (const n of mine) {
      assert.notEqual(n["Node Type"], "Seq Scan", "no sequential scan of the verbs table");
      const cond =
        n["Index Cond"] ?? (n as Plan & { "Recheck Cond"?: string })["Recheck Cond"] ?? "";
      for (const col of named ? ["ns", "name", "pattern"] : ["ns", "pattern"]) {
        assert.match(cond, new RegExp(`\\b${col} = `), `${n["Node Type"]} probes ${col}: ${cond}`);
      }
    }
    const blocks = (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0);
    assert.ok(blocks <= 60, `${blocks} buffers`);
  }

  // The plan is the one the server picks for the statement the store sends, over rows no path asks for.
  describe("the candidates statement's plan over 10,000 rows", () => {
    type PlanNode = {
      "Node Type": string;
      "Relation Name"?: string;
      "Index Cond"?: string;
      "Recheck Cond"?: string;
      "Index Name"?: string;
      Plans?: PlanNode[];
    };
    const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

    // Every access to the verbs table is an index access whose condition constrains pattern. A condition on ns, or on
    // ns and name, is a read of every row under a name, which is what the lookup exists to avoid. In the named form
    // every index condition on the table also names the verb, so the name narrows the range and does not filter it.
    function assertIndexed(prefix: string, root: PlanNode, named = false) {
      const mine = nodes(root).filter((n) => n["Relation Name"] === `${prefix}verbs`);
      assert.ok(mine.length >= 1, "the plan reads the verbs table");
      for (const n of mine) {
        const cond = n["Index Cond"] ?? n["Recheck Cond"] ?? "";
        assert.notEqual(n["Node Type"], "Seq Scan", "no sequential scan of the verbs table");
        assert.match(cond, /\bpattern\b/, `${n["Node Type"]} constrains pattern: ${cond}`);
      }
      if (!named) return;
      const conds = nodes(root).filter(
        (n) =>
          n["Relation Name"] === `${prefix}verbs` ||
          String(n["Index Name"] ?? "").startsWith(`${prefix}verbs`),
      );
      for (const n of conds) {
        const cond = n["Index Cond"] ?? n["Recheck Cond"] ?? "";
        if (cond === "") continue;
        assert.match(cond, /\bname\b/, `${n["Node Type"]} names the verb: ${cond}`);
        assert.match(cond, /\bpattern\b/, `${n["Node Type"]} constrains pattern: ${cond}`);
      }
    }

    for (const analyze of [false, true]) {
      for (const name of ["pick", undefined]) {
        it(`${name === undefined ? "unnamed" : "named"}, ${analyze ? "after" : "without"} ANALYZE`, async () => {
          const { prefix } = await make();
          const seen: { sql: string; params: unknown[] }[] = [];
          const { verbs } = await storeOn(prefix, (sql, params) => {
            seen.push({ sql, params });
            return query(sql, params);
          });
          const cat: [string, string][] = [
            ["a/b/c", "pick"],
            ["a/{id}", "pick"],
            ["", "pick"],
            ["a/b", "put"],
          ];
          await seed(verbs, cat);
          await pool.query(
            `INSERT INTO ${prefix}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, ` +
              "created_at, updated_at) SELECT '', CASE WHEN g % 2 = 0 THEN 'pick' ELSE 'other' || (g % 9) END, " +
              "'u/' || g || '/' || (g % 7), 'alice', NULL, '{\"kind\":\"action\"}', 'javascript', '\\x00'::bytea, " +
              "'{}', 'v', 0, 0 FROM generate_series(1, 10000) g",
          );
          if (analyze) await pool.query(`ANALYZE ${prefix}verbs`);
          const cand = candidatesOf(verbs);
          await cand("a", name); // the first call also runs the memoised schema check
          for (const path of ["a/b/c/d", "a/b/c"]) {
            seen.length = 0;
            const got = await cand(path, name);
            assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is right");
            assert.equal(seen.length, 1, "one statement");
            const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
            const { rows } = await pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
            const top = (rows[0]?.["QUERY PLAN"] as { Plan: PlanNode }[] | undefined)?.[0]?.Plan;
            assert.ok(top, "the server returned a plan");
            assertIndexed(prefix, top, name !== undefined);
            if (path === "a/b/c") await assertPointProbes(prefix, sql, params, name !== undefined);
          }
        });
      }
    }
  });

  // Seeds rows straight into the table: one INSERT from arrays, so a 1,000-row catalog of 1,024-byte patterns is fast.
  async function bulkPg(prefix: string, cat: Catalog, declarations = '{"kind":"action"}') {
    await pool.query(
      `INSERT INTO ${prefix}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, ` +
        "created_at, updated_at) SELECT '', t.n, t.p, 'alice', NULL, $3, 'javascript', '\\x00'::bytea, '{}', 'v', 0, 0 " +
        "FROM unnest($1::text[], $2::text[]) AS t(p, n)",
      [cat.map(([p]) => p), cat.map(([, n]) => n), declarations],
    );
  }
  const bad = "not json{";

  type Plan = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Name"?: string;
    "Index Cond"?: string;
    "Actual Rows"?: number;
    "Actual Loops"?: number;
    "Shared Hit Blocks"?: number;
    "Shared Read Blocks"?: number;
    Plans?: Plan[];
  };
  const walk = (n: Plan): Plan[] => [n, ...(n.Plans ?? []).flatMap(walk)];
  // A condition that only bounds the pattern from below reads on to the end of the index unless a LIMIT stops it,
  // so such a node must sit under a Limit node.
  function lowerOnlyOutsideLimit(prefix: string, root: Plan): string[] {
    const bad: string[] = [];
    const visit = (n: Plan, limited: boolean) => {
      const cond = n["Index Cond"] ?? "";
      const mine =
        n["Relation Name"] === `${prefix}verbs` ||
        String(n["Index Name"] ?? "").startsWith(`${prefix}verbs`);
      if (mine && />/.test(cond) && !/</.test(cond) && !limited) {
        bad.push(`${n["Node Type"]}: ${cond}`);
      }
      for (const c of n.Plans ?? []) visit(c, limited || n["Node Type"] === "Limit");
    };
    visit(root, false);
    return bad;
  }
  const produced = (n: Plan) => (n["Actual Rows"] ?? 0) * (n["Actual Loops"] ?? 1);

  describe("the lookup is bounded by the walk and the rows of the name", () => {
    const CASES: { label: string; cat: Catalog }[] = [
      { label: "100 mixed patterns", cat: mixedCatalog(100) },
      { label: "500 mixed patterns", cat: mixedCatalog(500) },
      { label: "1,000 mixed patterns", cat: mixedCatalog(1000) },
      { label: "500 patterns with one {id} each", cat: singleIdCatalog(500) },
    ];
    for (const { label, cat } of CASES) {
      for (const name of ["n", undefined]) {
        it(`${label}, ${name === undefined ? "unnamed" : "named"}, a 512-segment path`, {
          timeout: 120_000,
        }, async () => {
          const prefix = freshPrefix();
          await install(prefix);
          await bulkPg(prefix, cat);
          await pool.query(`ANALYZE ${prefix}verbs`);
          const seen: { sql: string; params: unknown[] }[] = [];
          const { verbs } = await storeOn(prefix, (sql, params) => {
            seen.push({ sql, params });
            return query(sql, params);
          });
          const path = aPath(512);
          const cand = candidatesOf(verbs);
          await cand("a", name); // the first call also runs the memoised schema check
          seen.length = 0;
          const got = await cand(path, name);
          assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is exact");
          assert.equal(seen.length, 1, "one statement");
          const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
          const { rows } = await pool.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
            params,
          );
          const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
          assert.ok(top, "the server returned a plan");
          const all = walk(top);
          const union = all.filter((n) => n["Node Type"] === "Recursive Union");
          assert.equal(union.length, 1, "the plan holds the recursive walk");
          const nodesWalked = produced(union[0] as Plan);
          assert.ok(nodesWalked <= 511, `the walk produced ${nodesWalked} rows, at most 2^9 - 1`);
          // Two probes per walked node, then the rows under the kept prefixes.
          const touched = all
            .filter((n) => n["Relation Name"] === `${prefix}verbs`)
            .reduce((a, n) => a + produced(n), 0);
          assert.ok(
            touched <= 2 * 511 + cat.length,
            `the verbs table returned ${touched} rows for ${cat.length} stored`,
          );
        });
      }
    }
  });

  describe("patterns either side of the eight-segment walk, and rows filtered before JSON is parsed", () => {
    it("every path and name is exact", async () => {
      const { cat, paths } = depthCase();
      const prefix = freshPrefix();
      await install(prefix);
      await bulkPg(prefix, cat);
      const cand = candidatesOf((await storeOn(prefix, query)).verbs);
      for (const path of paths) {
        for (const name of ["n", "m", undefined]) {
          assert.deepEqual(
            idsOf(await cand(path, name)),
            expectedFor(cat, path, name),
            `${path.split("/").length} segments, ${String(name)}`,
          );
        }
      }
    });

    const seg = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
    const path = seg(10).join("/");
    const under = seg(8).join("/");
    it("a row that does not match and holds invalid JSON is skipped", async () => {
      const prefix = freshPrefix();
      await install(prefix);
      await bulkPg(prefix, [
        [path, "n"],
        [under, "n"],
      ]);
      await bulkPg(
        prefix,
        [
          [`${under}/zz/q`, "n"],
          [`${under}/s8/zz`, "n"],
          [`${under}/s8/s9/s10/s11`, "n"],
          [`${under}/{id}/s9/s10`, "n"],
          [`${under}/zz`, "m"],
        ],
        bad,
      );
      const cand = candidatesOf((await storeOn(prefix, query)).verbs);
      const want = [`n@${path}`, `n@${under}`].sort();
      assert.deepEqual(idsOf(await cand(path, "n")), want);
      assert.deepEqual(idsOf(await cand(path)), want);
    });

    it("a row that matches and holds invalid JSON still throws", async () => {
      for (const pattern of [path, `${under}/{id}`, seg(3).join("/")]) {
        const prefix = freshPrefix();
        await install(prefix);
        await bulkPg(prefix, [[pattern, "n"]], bad);
        const cand = candidatesOf((await storeOn(prefix, query)).verbs);
        await assert.rejects(async () => cand(path, "n"), pattern);
      }
    });
  });

  // postgres.js asks the server for each parameter's type and sends a json parameter as JSON.stringify of the value.
  // The segments travel as JSON text, so a parameter the server types as json would arrive as a JSON string.
  describe("a driver that types parameters the way postgres.js does", () => {
    it("the server describes no parameter of the candidates statement as json, and the lookup answers", async () => {
      const described: { sql: string; types: string[]; params: number }[] = [];
      let n = 0;
      const typed: Q = async (sql, params) => {
        // Only the lookup's statement depends on its parameter types here; the rest pass through.
        if (!sql.includes("json_array_elements_text")) return query(sql, params);
        const client = await pool.connect();
        try {
          const nm = `desc_${process.pid}_${n++}`;
          await client.query(`PREPARE ${nm} AS ${sql}`);
          const { rows } = await client.query(
            "SELECT parameter_types::text[] AS t FROM pg_prepared_statements WHERE name = $1",
            [nm],
          );
          await client.query(`DEALLOCATE ${nm}`);
          const types = (rows[0]?.t ?? []) as string[];
          described.push({ sql, types, params: params.length });
          const sent = params.map((p, i) =>
            /^jsonb?$/.test(types[i] ?? "") ? JSON.stringify(p) : p,
          );
          return await client.query(sql, sent);
        } finally {
          client.release();
        }
      };
      const prefix = freshPrefix();
      await install(prefix);
      const { verbs } = await storeOn(prefix, typed);
      await seed(verbs, CATALOG);
      const cand = candidatesOf(verbs);
      for (const [p, name] of [
        ["a/b/c", "get"],
        ["a/b/c", undefined],
        [aPath(12), "get"],
      ] as const) {
        assert.deepEqual(
          idsOf(await cand(p, name)),
          expectedFor(CATALOG, p, name),
          `${p} ${String(name)}`,
        );
      }
      assert.equal(
        described.length,
        3,
        "the driver described every lookup, so a rename breaks this test",
      );
      for (const d of described) {
        assert.equal(d.types.length, d.params, "a type for every parameter");
        for (const t of d.types)
          assert.doesNotMatch(t, /^jsonb?$/, `parameter types: ${d.types.join(",")}`);
      }
    });
  });

  // 20,000 rows crowd the prefix the walk probes, under other names. The named probe must use the primary key, so
  // the name bounds the range and the rows of other names are never visited.
  describe("the named range probe stays on the primary key when other names crowd the prefix", () => {
    for (const analyze of [false, true]) {
      it(`${analyze ? "after" : "without"} ANALYZE`, async () => {
        const prefix = freshPrefix();
        await install(prefix);
        const seen: { sql: string; params: unknown[] }[] = [];
        const { verbs } = await storeOn(prefix, (sql, params) => {
          seen.push({ sql, params });
          return query(sql, params);
        });
        const cat: Catalog = [
          ["a/b/c", "pick"],
          ["a/b/c/d", "pick"],
          ["a/{id}", "pick"],
          ["", "pick"],
        ];
        await seed(verbs, cat);
        await pool.query(
          `INSERT INTO ${prefix}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, ` +
            "created_at, updated_at) SELECT '', 'other' || (g % 9), 'a/b/' || g, 'alice', NULL, '{\"kind\":\"action\"}', " +
            "'javascript', '\\x00'::bytea, '{}', 'v', 0, 0 FROM generate_series(1, 20000) g",
        );
        if (analyze) await pool.query(`ANALYZE ${prefix}verbs`);
        const cand = candidatesOf(verbs);
        seen.length = 0;
        const got = await cand("a/b/c/d", "pick");
        assert.deepEqual(idsOf(got), expectedFor(cat, "a/b/c/d", "pick"));
        assert.equal(seen.length, 1, "one statement");
        const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
        assert.ok(top, "the server returned a plan");
        const mine = walk(top).filter(
          (n) =>
            n["Relation Name"] === `${prefix}verbs` ||
            String(n["Index Name"] ?? "").startsWith(`${prefix}verbs`),
        );
        assert.ok(mine.length >= 1, "the plan reads the verbs table");
        // A point probe holds an equality on ns, name and pattern together, reads one index row and may use either
        // index. Any other condition with a bound is a range probe, the one that crosses the crowd, and must use the
        // primary key. A >= and <= pair on pattern alone has no equality on pattern, so it is a range probe. A lower-only
        // condition is a range probe too.
        const isPoint = (c: string) =>
          /\bns = /.test(c) && /\bname = /.test(c) && /\bpattern = /.test(c);
        const ranges = mine.filter((n) => {
          const c = n["Index Cond"] ?? "";
          return /[<>]/.test(c) && !isPoint(c);
        });
        assert.deepEqual(
          lowerOnlyOutsideLimit(prefix, top),
          [],
          "a lower-only range sits under a LIMIT",
        );
        assert.ok(ranges.length >= 1, "the plan holds a range probe on the verbs table");
        for (const n of ranges) {
          assert.equal(
            n["Index Name"],
            `${prefix}verbs_pkey`,
            `${n["Node Type"]}: ${n["Index Cond"]}`,
          );
          assert.match(
            n["Index Cond"] ?? "",
            /\bname\b/,
            `the name is in the index condition: ${n["Index Cond"]}`,
          );
        }
        // Reading the 20,000 rows of other names costs hundreds of pages; the primary key reads a few per probe.
        const blocks = (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0);
        assert.ok(blocks <= 150, `${blocks} buffers`);

        for (const name of ["pick", undefined]) {
          seen.length = 0;
          const short = await cand("a/b/c", name);
          assert.deepEqual(idsOf(short), expectedFor(cat, "a/b/c", name));
          assert.equal(seen.length, 1, "one statement");
          const [sent] = seen as [{ sql: string; params: unknown[] }];
          await assertPointProbes(prefix, sent.sql, sent.params, name !== undefined);
        }
      });
    }
  });

  // The lookup's work must not grow with rows no path asks for: 100,000 rows of the same name elsewhere in the
  // namespace, or 100,000 rows of other names under the walked prefix a/b/. Buffers are the server's own count of
  // pages touched, so the bound holds whatever the machine's speed.
  describe("the lookup's work does not grow with unrelated rows", () => {
    const SMALL = 1_000;
    const LARGE = 100_000;
    const BASE: Catalog = [
      ["", "pick"],
      ["a", "pick"],
      ["a/{id}", "pick"],
      ["a/b/{id}", "pick"],
    ];
    const CROWDS = {
      "same-name rows elsewhere": (n: number): Catalog =>
        Array.from({ length: n }, (_, i) => [`other/x${i}/leaf`, "pick"]),
      "other-name rows under the walked prefix": (n: number): Catalog =>
        Array.from({ length: n }, (_, i) => [`a/b/x${i}`, `other${i % 9}`]),
    };
    const SQL_CROWD = {
      "same-name rows elsewhere": "'other/x' || g || '/leaf', 'pick'",
      "other-name rows under the walked prefix": "'a/b/x' || g, 'other' || (g % 9)",
    };
    const PATHS3 = ["a/b/c", "other/x5/leaf", "zzz/b/c"];
    // Four segments, so the walk is measured against each crowd too.
    const WALKED = {
      "same-name rows elsewhere": "other/x5/leaf/y",
      "other-name rows under the walked prefix": "a/b/c/d",
    };
    const BUFFER_SLACK = 100; // an index grows a page per probe between the sizes
    const ROWS_BOUND = 100; // two probes per walked node, a few walked nodes, and the matching rows

    const blocksOf = (n: Plan) => (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0);
    const readFromVerbs = (prefix: string, top: Plan) =>
      walk(top)
        .filter((n) => n["Relation Name"] === `${prefix}verbs`)
        .reduce((a, n) => {
          const loops = n["Actual Loops"] ?? 1;
          const x = n as Plan & {
            "Rows Removed by Filter"?: number;
            "Rows Removed by Index Recheck"?: number;
          };
          return (
            a +
            ((n["Actual Rows"] ?? 0) +
              (x["Rows Removed by Filter"] ?? 0) +
              (x["Rows Removed by Index Recheck"] ?? 0)) *
              loops
          );
        }, 0);

    async function table(crowd: keyof typeof CROWDS, n: number, analyze: boolean) {
      const prefix = freshPrefix();
      await install(prefix);
      // Without ANALYZE the planner works from its defaults, so autovacuum must not analyze behind the test.
      await pool.query(`ALTER TABLE ${prefix}verbs SET (autovacuum_enabled = false)`);
      await bulkPg(prefix, BASE);
      await pool.query(
        `INSERT INTO ${prefix}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, ` +
          `created_at, updated_at) SELECT '', t.n, t.p, 'alice', NULL, '{"kind":"action"}', 'javascript', ` +
          `'\\x00'::bytea, '{}', 'v', 0, 0 FROM (SELECT ${SQL_CROWD[crowd]} FROM generate_series(1, $1) g) AS t(p, n)`,
        [n],
      );
      if (analyze) await pool.query(`ANALYZE ${prefix}verbs`);
      const seen: { sql: string; params: unknown[] }[] = [];
      const { verbs } = await storeOn(prefix, (sql, params) => {
        seen.push({ sql, params });
        return query(sql, params);
      });
      const cat: Catalog = [...BASE, ...CROWDS[crowd](n)];
      const cand = candidatesOf(verbs);
      await cand("a", "pick"); // the first call also runs the memoised schema check
      return async (path: string, name: string | undefined) => {
        seen.length = 0;
        const got = await cand(path, name);
        assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is exact");
        assert.equal(seen.length, 1, "one statement, so the plan is the one sent");
        const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
        assert.ok(top, "the server returned a plan");
        assert.ok(
          walk(top).some((n) => n["Relation Name"] === `${prefix}verbs`),
          "the plan reads the verbs table",
        );
        return { prefix, top, buffers: blocksOf(top), rows: readFromVerbs(prefix, top) };
      };
    }

    for (const crowd of Object.keys(CROWDS) as (keyof typeof CROWDS)[]) {
      for (const analyze of [false, true]) {
        let ready:
          | Promise<[Awaited<ReturnType<typeof table>>, Awaited<ReturnType<typeof table>>]>
          | undefined;
        const both = () => {
          ready ??= Promise.all([table(crowd, SMALL, analyze), table(crowd, LARGE, analyze)]);
          return ready;
        };
        for (const name of ["pick", undefined]) {
          for (const path of [...PATHS3, WALKED[crowd]]) {
            it(`${crowd}, ${analyze ? "after" : "without"} ANALYZE, ${name === undefined ? "unnamed" : "named"}, path ${JSON.stringify(path)}`, {
              timeout: 120_000,
            }, async () => {
              const [small, large] = await both();
              const s = await small(path, name);
              const l = await large(path, name);
              assert.ok(
                l.buffers <= 2 * s.buffers + BUFFER_SLACK,
                `${l.buffers} buffers at ${LARGE} rows against ${s.buffers} at ${SMALL}`,
              );
              assert.ok(
                l.rows <= ROWS_BOUND,
                `${l.rows} verbs rows read at ${LARGE} rows (${s.rows} at ${SMALL})`,
              );
              assert.deepEqual(
                lowerOnlyOutsideLimit(l.prefix, l.top),
                [],
                "a lower-only range sits under a LIMIT",
              );
            });
          }
        }
      }
    }
  });
  // An analyzed table with few distinct patterns lets the planner pick a sequential scan for a probe whose
  // condition is an equality on the pattern, because the statistics say most rows share the value. The lookup must
  // read the index however the statistics look. N names on one pattern sit beside a few mixed patterns of up to
  // eight segments, and the pages read at 20,000 rows must stay near those at 1,000.
  describe("the lookup stays on the index when the table has few distinct patterns", () => {
    const SMALL = 1_000;
    const LARGE = 20_000;
    const BUFFER_SLACK = 100; // an index grows a page per probe between the sizes
    const mixedShort = (k: number): Catalog => {
      const rnd = prng(11);
      const seen = new Set<string>();
      while (seen.size < k) {
        const len = 1 + Math.floor(rnd() * 8);
        seen.add(Array.from({ length: len }, () => (rnd() < 0.5 ? "a" : "{id}")).join("/"));
      }
      return [...seen].map((p) => [p, "v"]);
    };
    const crowd = (n: number): Catalog => Array.from({ length: n }, (_, i) => ["zz", `n${i}`]);
    const blocksOf = (n: Plan) => (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0);

    // Each case is a path and the name asked for; the unnamed form never asks for zz, whose answer is every name.
    const CASES: [path: string, name: string | undefined][] = [
      [aPath(8), undefined],
      ["q/q/q", undefined],
      [aPath(10), undefined],
      [aPath(8), "v"],
      ["q/q/q", "v"],
      ["zz/q", "n5"],
      [aPath(8), "n5"],
    ];

    async function table(cat: Catalog, analyze: boolean) {
      const prefix = freshPrefix();
      await install(prefix);
      // Without ANALYZE the planner works from its defaults, so autovacuum must not analyze behind the test.
      await pool.query(`ALTER TABLE ${prefix}verbs SET (autovacuum_enabled = false)`);
      for (let i = 0; i < cat.length; i += 5_000) await bulkPg(prefix, cat.slice(i, i + 5_000));
      if (analyze) await pool.query(`ANALYZE ${prefix}verbs`);
      const seen: { sql: string; params: unknown[] }[] = [];
      const { verbs } = await storeOn(prefix, (sql, params) => {
        seen.push({ sql, params });
        return query(sql, params);
      });
      const cand = candidatesOf(verbs);
      await cand("a", "v"); // the first call also runs the memoised schema check
      return async (path: string, name: string | undefined) => {
        seen.length = 0;
        const got = await cand(path, name);
        assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is exact");
        assert.equal(seen.length, 1, "one statement, so the plan is the one sent");
        const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
        assert.ok(top, "the server returned a plan");
        const mine = walk(top).filter((n) => n["Relation Name"] === `${prefix}verbs`);
        assert.ok(mine.length >= 1, "the plan reads the verbs table");
        const scans = mine.filter((n) => n["Node Type"] === "Seq Scan");
        assert.equal(scans.length, 0, "no sequential scan of the verbs table");
        return blocksOf(top);
      };
    }

    for (const k of [16, 64]) {
      for (const analyze of [false, true]) {
        let ready:
          | Promise<[Awaited<ReturnType<typeof table>>, Awaited<ReturnType<typeof table>>]>
          | undefined;
        const both = () => {
          ready ??= Promise.all([
            table([...crowd(SMALL), ...mixedShort(k)], analyze),
            table([...crowd(LARGE), ...mixedShort(k)], analyze),
          ]);
          return ready;
        };
        for (const [path, name] of CASES) {
          it(`${k} mixed patterns, ${analyze ? "after" : "without"} ANALYZE, ${name === undefined ? "unnamed" : `named ${name}`}, path ${JSON.stringify(path)}`, {
            timeout: 120_000,
          }, async () => {
            const [small, large] = await both();
            const s = await small(path, name);
            const l = await large(path, name);
            assert.ok(
              l <= 2 * s + BUFFER_SLACK,
              `${l} buffers at ${LARGE} names against ${s} at ${SMALL}`,
            );
          });
        }
      }
    }

    // The same catalog through a real core: a verb that calls shapeAt makes one verbs statement for it, and the plan
    // of that statement reads the index only, at 5,000 names after ANALYZE.
    it("shapeAt through createCore sends one verbs statement, and its plan has no sequential scan", {
      timeout: 120_000,
    }, async () => {
      const prefix = freshPrefix();
      await install(prefix);
      await pool.query(`ALTER TABLE ${prefix}verbs SET (autovacuum_enabled = false)`);
      const cat: Catalog = [...crowd(5_000), ...mixedShort(16)];
      for (let i = 0; i < cat.length; i += 5_000) await bulkPg(prefix, cat.slice(i, i + 5_000));
      const verbSql: { sql: string; params: unknown[] }[] = [];
      const { verbs, objects } = await storeOn(prefix, (sql, params) => {
        if (sql.includes(`${prefix}verbs`)) verbSql.push({ sql, params });
        return query(sql, params);
      });
      const path = aPath(8);
      const put = await verbs.put?.(
        verb({
          pattern: "k",
          name: "go",
          owner: "alice",
          lang: "text/javascript",
          code: enc(`shape:${path}`),
          declarations: { kind: "action" },
        }),
        null,
      );
      assert.equal(typeof put, "string", "the entry verb is stored");
      await pool.query(`ANALYZE ${prefix}verbs`);
      const inShape: { sql: string; params: unknown[] }[] = [];
      let shapeCalls = 0;
      const runner = {
        asyncImports: true,
        preempts: true,
        async invoke(_src: string, _input: Uint8Array, opts: { imports?: unknown }) {
          const o = opts.imports as { object: { shapeAt(p: string): Promise<unknown> } };
          const before = verbSql.length;
          const shape = await o.object.shapeAt(path);
          shapeCalls++;
          inShape.push(...verbSql.slice(before));
          return { ok: true as const, value: enc(JSON.stringify(shape)) };
        },
      };
      const core = createCore({
        basePath: "/restact",
        etagKey: "k".repeat(32),
        objects,
        verbs,
        runner,
        principal: {
          configured: true,
          identityFields: ["authorization"],
          challenge: 'Bearer realm="restact"',
          authenticate: () =>
            Promise.resolve({
              principal: { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() },
            }),
        },
      });
      const url = "/restact/act/k:go";
      const res = await core.fetch(
        new Request(`http://localhost${url}`, { method: "POST", body: "x" }),
        {},
        url,
      );
      const text = await res.text();
      assert.equal(res.status, 200, text);
      assert.equal(shapeCalls, 1, "the runner stub ran shapeAt, so a rename breaks this test");
      assert.equal(
        inShape.length,
        1,
        `one verbs statement for shapeAt: ${inShape.map((s) => s.sql).join(" | ")}`,
      );
      const names = (JSON.parse(text) as { verbs: string[] }).verbs;
      assert.ok(
        names.includes("v"),
        `the mixed patterns' verb is in the shape: ${text.slice(0, 200)}`,
      );
      const [{ sql, params }] = inShape as [{ sql: string; params: unknown[] }];
      const { rows } = await pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
      const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
      assert.ok(top, "the server returned a plan");
      const mine = walk(top).filter((n) => n["Relation Name"] === `${prefix}verbs`);
      assert.ok(mine.length >= 1, "the plan reads the verbs table");
      assert.equal(
        mine.filter((n) => n["Node Type"] === "Seq Scan").length,
        0,
        "no sequential scan of the verbs table",
      );
    });

    // 256 rows is a table the planner may scan cheaply; the lookup still sends the index-only shape.
    for (const name of [undefined, "v"]) {
      it(`a 256-row analyzed table, ${name === undefined ? "unnamed" : "named"}`, async () => {
        const cat: Catalog = Array.from({ length: 256 }, (_, m) => [
          Array.from({ length: 8 }, (_, b) => ((m >> b) & 1 ? "a" : "{id}")).join("/"),
          "v",
        ]);
        const run = await table(cat, true);
        for (const path of [aPath(8), "q/q/q", aPath(10), `${aPath(3)}/x`]) await run(path, name);
      });
    }
  });

  // Two namespaces share one table. The planner multiplies the selectivities of ns, name and pattern as if they were
  // independent, so on freshly analyzed statistics a probe in one namespace can look cheap as a sequential scan
  // because the other namespace holds thousands of rows of the same name. The lookup must read the index, and the
  // pages it reads must not grow with the rows of the other namespace.
  describe("the lookup in one namespace does not read the rows of another", () => {
    const SHAPES = [
      {
        label: "5,000 x 1 pattern, 5,000 names, 3 mixed",
        other: 5_000,
        pats: [""],
        names: 5_000,
        k: 2,
      },
      {
        label: "5,000 x 3 patterns, 15,000 names, 5 mixed",
        other: 5_000,
        pats: ["", "items", "items/{id}"],
        names: 15_000,
        k: 4,
      },
      {
        label: "10,000 x 5 patterns, 50,000 names, 17 mixed",
        other: 10_000,
        pats: ["", "items", "items/{id}", "users", "users/{id}"],
        names: 50_000,
        k: 16,
      },
    ];
    const BUFFER_SLACK = 100;
    const blocksOf = (n: Plan) => (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0);
    // Short random patterns of a and {id}, plus the all-{id} pattern so a path of a's matches by wildcard.
    const mixedNs = (k: number): Catalog => {
      const rnd = prng(11);
      const seen = new Set<string>(["{id}/{id}/{id}/{id}/{id}/{id}/{id}/{id}"]);
      while (seen.size < k + 1) {
        const len = 1 + Math.floor(rnd() * 8);
        seen.add(Array.from({ length: len }, () => (rnd() < 0.5 ? "a" : "{id}")).join("/"));
      }
      return [...seen].map((p) => [p, "v"]);
    };
    const COLS =
      "(ns, name, pattern, owner, policy, declarations, lang, code, extra, version, created_at, updated_at)";
    const FIXED =
      "'alice', NULL, '{\"kind\":\"action\"}', 'javascript', '\\x00'::bytea, '{}', 'v', 0, 0";

    // Namespace A holds names on pattern zz and the mixed v rows; the other namespaces hold one v per pattern each.
    async function table(shape: (typeof SHAPES)[number], others: number) {
      const prefix = freshPrefix();
      await install(prefix);
      // Fresh statistics are the point, so autovacuum must not move them.
      await pool.query(`ALTER TABLE ${prefix}verbs SET (autovacuum_enabled = false)`);
      await pool.query(
        `INSERT INTO ${prefix}verbs ${COLS} SELECT 'ns' || g, 'v', p, ${FIXED} ` +
          "FROM generate_series(1, $1::int) g, unnest($2::text[]) p",
        [others, shape.pats],
      );
      await pool.query(
        `INSERT INTO ${prefix}verbs ${COLS} SELECT 'A', 'n' || g, 'zz', ${FIXED} FROM generate_series(1, $1::int) g`,
        [shape.names],
      );
      const mixed = mixedNs(shape.k);
      await pool.query(
        `INSERT INTO ${prefix}verbs ${COLS} SELECT 'A', 'v', p, ${FIXED} FROM unnest($1::text[]) p`,
        [mixed.map(([p]) => p)],
      );
      await pool.query(`ANALYZE ${prefix}verbs`);
      const cat: Catalog = [
        ...Array.from({ length: shape.names }, (_, i): [string, string] => ["zz", `n${i + 1}`]),
        ...mixed,
      ];
      const seen: { sql: string; params: unknown[] }[] = [];
      const { verbs } = await storeOn(
        prefix,
        (sql, params) => {
          seen.push({ sql, params });
          return query(sql, params);
        },
        { namespace: "A" },
      );
      const cand = candidatesOf(verbs);
      await cand("a", "v"); // the first call also runs the memoised schema check
      return async (path: string, name: string | undefined) => {
        seen.length = 0;
        const got = await cand(path, name);
        assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is exact");
        assert.equal(seen.length, 1, "one statement, so the plan is the one sent");
        const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        const top = (rows[0]?.["QUERY PLAN"] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
        assert.ok(top, "the server returned a plan");
        const mine = walk(top).filter((n) => n["Relation Name"] === `${prefix}verbs`);
        assert.ok(mine.length >= 1, "the plan reads the verbs table");
        assert.equal(
          mine.filter((n) => n["Node Type"] === "Seq Scan").length,
          0,
          "no sequential scan of the verbs table",
        );
        return blocksOf(top);
      };
    }

    // The a-path hits the wildcard row and the 9-segment path of q's matches no stored pattern.
    const CASES: [path: string, name: string | undefined][] = [
      [aPath(8), "v"],
      [aPath(8), undefined],
      [`${aPath(8)}/q`, "v"],
      ["q/q/q/q/q/q/q/q/q", "v"],
      ["q/q/q/q/q/q/q/q/q", undefined],
      ["zz/q", "n5"],
    ];

    for (const shape of SHAPES) {
      let ready:
        | Promise<[Awaited<ReturnType<typeof table>>, Awaited<ReturnType<typeof table>>]>
        | undefined;
      const both = () => {
        ready ??= Promise.all([table(shape, 100), table(shape, shape.other)]);
        return ready;
      };
      for (const [path, name] of CASES) {
        it(`${shape.label}, ${name === undefined ? "unnamed" : `named ${name}`}, path ${JSON.stringify(path)}`, {
          timeout: 120_000,
        }, async () => {
          const [small, large] = await both();
          const s = await small(path, name);
          const l = await large(path, name);
          assert.ok(
            l <= 2 * s + BUFFER_SLACK,
            `${l} buffers beside ${shape.other} other objects against ${s} beside 100`,
          );
        });
      }
    }
  });

  // A range condition on the pattern alone makes the planner estimate a large share of the table, and the estimate
  // alone sends the statement to the JIT compiler on a large benign catalog. The unnamed plan must stay far below the
  // threshold. The threshold here is lowered in this test's own connection to the scale of a 20,000-row table, which
  // the named plan (cost about 2,100) stays under and the range-only unnamed plan (about 5,100) passes.
  describe("the lookup's plan is not compiled by the JIT", () => {
    const JIT_ABOVE_COST = 3_000;
    for (const name of [undefined, "v"]) {
      it(`${name === undefined ? "unnamed" : "named"}, a 20,000-row analyzed benign catalog`, async () => {
        const prefix = freshPrefix();
        await install(prefix);
        await pool.query(`ALTER TABLE ${prefix}verbs SET (autovacuum_enabled = false)`);
        await pool.query(
          `INSERT INTO ${prefix}verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, ` +
            "created_at, updated_at) SELECT '', 'n' || (g % 1000), 'u/' || g || '/leaf', 'alice', NULL, " +
            "'{\"kind\":\"action\"}', 'javascript', '\\x00'::bytea, '{}', 'v', 0, 0 FROM generate_series(1, 20000) g",
        );
        const cat: Catalog = [
          ["", "v"],
          ["a", "v"],
          ["a/{id}", "v"],
          ["u/{id}/leaf", "v"],
        ];
        await bulkPg(prefix, cat);
        await pool.query(`ANALYZE ${prefix}verbs`);
        const client = await pool.connect();
        try {
          await client.query(`SET jit_above_cost = ${JIT_ABOVE_COST}`);
          // The control: a statement over the threshold on this connection does report a JIT section, so a server
          // without JIT, or a setting that did not apply, fails here and not as a silent pass below.
          const control = await client.query(
            "EXPLAIN (ANALYZE, FORMAT JSON) SELECT count(*) FROM generate_series(1, 1000000) g WHERE g % 7 = 3",
          );
          const ctl = (control.rows[0]?.["QUERY PLAN"] as { JIT?: unknown }[] | undefined)?.[0];
          assert.ok(ctl?.JIT, "the control statement is compiled, so this connection can JIT");
          const seen: { sql: string; params: unknown[] }[] = [];
          const { verbs } = await storeOn(prefix, (sql, params) => {
            seen.push({ sql, params });
            return client.query(sql, params) as ReturnType<Q>;
          });
          const cand = candidatesOf(verbs);
          await cand("a", "v"); // the first call also runs the memoised schema check
          for (const path of ["u/5/leaf", "u/5/leaf/x"]) {
            seen.length = 0;
            const got = await cand(path, name);
            assert.deepEqual(
              idsOf(got),
              expectedFor([...cat, ["u/5/leaf", "n5"]], path, name),
              "the answer is exact",
            );
            assert.equal(seen.length, 1, "one statement, so the plan is the one sent");
            const [{ sql, params }] = seen as [{ sql: string; params: unknown[] }];
            const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
            const top = (
              rows[0]?.["QUERY PLAN"] as { Plan: Plan; JIT?: unknown }[] | undefined
            )?.[0];
            assert.ok(top, "the server returned a plan");
            assert.equal(top.JIT, undefined, "the plan has no JIT section");
          }
        } finally {
          await client.query("RESET jit_above_cost");
          client.release();
        }
      });
    }
  });
}
