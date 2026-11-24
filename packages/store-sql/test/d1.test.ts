// d1Store against a real D1 binding served by miniflare (ADR 0016). One Miniflare instance serves the whole file;
// every store gets its own table prefix on its one database. There is no environment gate: the file always runs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import type { ArtifactStore, ObjectStore, VerbStore } from "@restact/core";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "@restact/core/contract";
import { Miniflare } from "miniflare";
import type { D1Like } from "../src/d1.ts";
import { schema, sqliteDialect } from "../src/index.ts";
import {
  CATALOG,
  candidatesOf,
  depthCase,
  enc,
  expectedFor,
  idsOf,
  MSG,
  obj,
  PATHS,
  same,
  seed,
  verb,
} from "./helpers.ts";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('ok'); } }",
  d1Databases: { DB: "store-sql-test" },
});
// Without this the test process does not exit.
after(() => mf.dispose());
const dbP = mf.getD1Database("DB");

// Loaded lazily, so a missing module fails each test and not the whole file.
const load = () => import("../src/d1.ts");

let seq = 0;
const freshPrefix = () => `d1t_${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;

type Opts = { namespace?: string; pageSize?: number };
type Stores = {
  objects: Required<ObjectStore>;
  verbs: Required<VerbStore>;
  artifacts: ArtifactStore;
};
const storeOn = async (db: D1Like, prefix: string, opts: Opts = {}) =>
  (await load()).d1Store(db, { prefix, ...opts }) as Stores;
const install = async (prefix: string, db?: D1Like) => {
  const target = db ?? (await dbP);
  for (const s of (await load()).d1Schema({ prefix })) await target.prepare(s).bind().run();
};
// A store on its own table set, with the schema run as a host's migration would.
async function make(opts: Opts = {}, wrap: (db: D1Like) => D1Like = (d) => d) {
  const prefix = freshPrefix();
  await install(prefix);
  return { prefix, ...(await storeOn(wrap(await dbP), prefix, opts)) };
}

// A D1Like that tells `hook` about every statement and the rows each SELECT returned.
function spy(inner: D1Like, hook: (sql: string, rows?: number) => void): D1Like {
  return {
    prepare: (sql) => {
      const st = inner.prepare(sql);
      return {
        bind: (...p) => {
          const b = st.bind(...p);
          return {
            all: async () => {
              const r = await b.all();
              hook(sql, r.results.length);
              return r;
            },
            run: () => {
              hook(sql);
              return b.run();
            },
          };
        },
      };
    },
  };
}

const won = (v: unknown): string => {
  assert.equal(typeof v, "string", "the write wins");
  return v as string;
};

describe("the D1 binding from miniflare is a D1Like", () => {
  it("is assignable with no cast", async () => {
    // Pinned by `pnpm typecheck`, which covers test/ (tsconfig include).
    const db: D1Like = await dbP;
    assert.equal(typeof db.prepare, "function");
  });
});

// Page size never reaches the artifact store, so that suite runs once. pageSize 1 sends a cursor on every page
// of the object and verb suites' small walks.
artifactStoreContract({ describe, it }, "d1Store", async () => (await make()).artifacts);
for (const [label, opts] of [
  ["default page size", {}],
  ["pageSize 1", { pageSize: 1 }],
] as const) {
  objectStoreContract(
    { describe, it },
    `d1Store, ${label}`,
    async () => (await make(opts)).objects,
  );
  verbStoreContract({ describe, it }, `d1Store, ${label}`, async () => (await make(opts)).verbs);
}

describe("d1Store shape", () => {
  it("has no sync property on any store", async () => {
    const { objects, verbs, artifacts } = await make();
    for (const s of [objects, verbs, artifacts]) assert.equal("sync" in s, false);
  });
});

describe("d1Schema", () => {
  it("returns the SQLite schema statements for the same options", async () => {
    const { d1Schema } = await load();
    assert.deepEqual(d1Schema(), schema(sqliteDialect));
    assert.deepEqual(d1Schema({ prefix: "x_" }), schema(sqliteDialect, { prefix: "x_" }));
  });

  it("running it twice is harmless and leaves the version rows alone", async () => {
    const db = await dbP;
    const prefix = freshPrefix();
    await install(prefix);
    await install(prefix);
    const { results } = await db
      .prepare(`SELECT key, value FROM ${prefix}meta ORDER BY key`)
      .bind()
      .all();
    assert.deepEqual(results, [
      { key: "compat", value: 1 },
      { key: "schema", value: 1 },
    ]);
    const { objects } = await storeOn(db, prefix);
    won(await objects.putObject("/a", obj(), null));
    assert.ok(await objects.getObject("/a"));
  });
});

describe("bytes", () => {
  it("a verb's code is a plain Uint8Array, not an Array and not a Buffer", async () => {
    const { verbs } = await make();
    const code = enc("export default () => 'woof'");
    won(await verbs.put(verb({ code }), null));
    const got = (await verbs.get("/animals/dogs", "noise"))?.code;
    assert.equal(got?.constructor, Uint8Array);
    assert.deepEqual(got, code);
  });

  for (const size of [0, 100, 1_572_864]) {
    it(`an artifact of ${size} bytes is a plain Uint8Array with the bytes written`, async () => {
      const { artifacts } = await make();
      const data = new Uint8Array(randomBytes(size));
      await artifacts.put("k", data);
      const got = await artifacts.get("k");
      assert.equal(got?.constructor, Uint8Array);
      assert.ok(same(got, data));
    });
  }

  it("a 1 MiB object of multi-byte text round-trips exactly", async () => {
    const { objects } = await make();
    const members = { s: `${"€".repeat(349_525)}é日本😀` };
    assert.ok(Buffer.byteLength(JSON.stringify(members)) >= 1_048_576);
    const v = won(await objects.putObject("/big", obj({ members }), null));
    const got = await objects.getObject("/big");
    assert.ok(got?.members.s === members.s, "the text round-trips exactly");
    assert.equal(got?.version, v);
  });

  it("a 5 MiB artifact with a partial last chunk round-trips, one chunk row per statement", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    const rowsPerStatement: number[] = [];
    const db = spy(await dbP, (sql, rows) => {
      if (
        rows !== undefined &&
        sql.startsWith("SELECT") &&
        sql.includes(`${prefix}artifact_chunks`)
      ) {
        rowsPerStatement.push(rows);
      }
    });
    const { artifacts } = await storeOn(db, prefix);
    const data = new Uint8Array(randomBytes(5 * 1_048_576 + 12_345));
    await artifacts.put("k", data);
    rowsPerStatement.length = 0; // only the get is measured
    const got = await artifacts.get("k");
    assert.ok(same(got, data), "byte for byte");
    assert.equal(got?.constructor, Uint8Array);
    assert.deepEqual(rowsPerStatement, [1, 1, 1, 1, 1, 1], "six chunk statements, each one row");
  });
});

describe("the schema check", () => {
  it("a prefix whose schema was never run rejects every store, then works once it is run", async () => {
    const prefix = freshPrefix();
    const { objects, verbs, artifacts } = await storeOn(await dbP, prefix);
    const m = { message: MSG(prefix) };
    await assert.rejects(async () => objects.getObject("/x"), m);
    await assert.rejects(async () => objects.putObject("/x", obj(), null), m);
    await assert.rejects(async () => verbs.list(), m);
    await assert.rejects(async () => artifacts.get("k"), m);
    await install(prefix);
    assert.equal(await objects.getObject("/x"), undefined);
    won(await objects.putObject("/x", obj(), null));
    assert.ok(await objects.getObject("/x"));
  });
});

describe("refusals throw at the call and send nothing", () => {
  const BAD = ["a\u0000b", "a\ud800b", "\udfffa"];
  it("text with U+0000 or a lone surrogate, a path without a slash, a malformed cursor", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    let sent = 0;
    const { objects, verbs, artifacts } = await storeOn(
      spy(await dbP, () => sent++),
      prefix,
    );
    // Taken before the ops, so a store without candidates fails here and not as a refusal.
    const cand = candidatesOf(verbs);
    const refused: [string, () => unknown][] = [];
    for (const b of BAD) {
      refused.push(
        [`verbs.candidates name`, () => cand("a/b", b)],
        [`getObject`, () => objects.getObject(`/${b}`)],
        [`getAccess`, () => objects.getAccess(`/${b}`)],
        [`putObject path`, () => objects.putObject(`/${b}`, obj(), null)],
        [`putObject owner`, () => objects.putObject("/ok", obj({ owner: b }), null)],
        [`deleteObject`, () => objects.deleteObject(`/${b}`, "v")],
        [`children path`, () => objects.children(`/${b}`)],
        [`children cursor`, () => objects.children("/ok", b)],
        [`verbs.get`, () => verbs.get(b, "n")],
        [`verbs.put name`, () => verbs.put(verb({ name: b }), null)],
        [`verbs.delete`, () => verbs.delete(b, "n", "v")],
        [`verbs.list name`, () => verbs.list(b)],
        [`artifacts.get`, () => artifacts.get(b)],
        [`artifacts.put`, () => artifacts.put(b, new Uint8Array(1))],
      );
    }
    for (const p of ["a", "", "a/b"]) {
      refused.push(
        [`getObject no slash`, () => objects.getObject(p)],
        [`putObject no slash`, () => objects.putObject(p, obj(), null)],
        [`deleteObject no slash`, () => objects.deleteObject(p, "v")],
        [`children no slash`, () => objects.children(p)],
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
    assert.equal(sent, 0, "no statement reaches D1");
  });
});

describe("verbs.candidates over D1", () => {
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

  it("sends one query per call, including for a 512-segment path (the binding allows 100 parameters)", async () => {
    const seen: string[] = [];
    const { verbs, prefix } = await make({}, (db) =>
      spy(db, (sql, rows) => {
        if (rows !== undefined) seen.push(sql);
      }),
    );
    await seed(verbs, CATALOG);
    const cand = candidatesOf(verbs);
    const long = ["a", ...Array.from({ length: 511 }, (_, i) => `s${i}`)].join("/");
    for (const [path, name] of [
      ["a/b/c", "get"],
      ["a/b/c", undefined],
      [long, "get"],
      [long, undefined],
    ] as const) {
      seen.length = 0;
      const got = await cand(path, name);
      assert.equal(seen.length, 1, `one query: ${seen.join(" | ")}`);
      assert.ok(seen[0]?.includes(`${prefix}verbs`), "it reads the verbs table");
      assert.deepEqual(idsOf(got), expectedFor(CATALOG, path, name));
    }
  });

  for (const bad of ["b\u0000c", "b\ud800c", "\udc00"]) {
    it(`a path segment ${JSON.stringify(bad)} matches {id} and a literal never`, async () => {
      const { verbs } = await make();
      await seed(verbs, [
        ["a/{id}", "n"],
        ["a/b", "n"],
      ]);
      assert.deepEqual(idsOf(await candidatesOf(verbs)(`a/${bad}`, "n")), ["n@a/{id}"]);
    });
  }

  it("keeps two namespaces on one prefix apart", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    const db = await dbP;
    const one = await storeOn(db, prefix, { namespace: "one" });
    const two = await storeOn(db, prefix, { namespace: "two" });
    await seed(one.verbs, [["a/b", "n"]]);
    await seed(two.verbs, [
      ["a/{id}", "n"],
      ["a", "m"],
    ]);
    assert.deepEqual(idsOf(await candidatesOf(one.verbs)("a/b")), ["n@a/b"]);
    assert.deepEqual(idsOf(await candidatesOf(two.verbs)("a/b")), ["m@a", "n@a/{id}"]);
  });

  it("the schema creates the index on ns, pattern, name, and running it twice keeps one", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    await install(prefix);
    const db = await dbP;
    const { results } = await db
      .prepare(`SELECT name FROM pragma_index_info('${prefix}verbs_pattern') ORDER BY seqno`)
      .bind()
      .all();
    assert.deepEqual(
      results.map((r: Record<string, unknown>) => r.name),
      ["ns", "pattern", "name"],
    );
  });
});

describe("verbs.candidates over D1 past the eight-segment walk", () => {
  it("every path and name is exact for patterns at depths 7, 8, 9, 12 and 300", async () => {
    const { cat, paths } = depthCase();
    const { verbs } = await make();
    await seed(verbs, cat);
    const cand = candidatesOf(verbs);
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

  it("a nine-segment path answers in one statement, with the schema run twice in a row", async () => {
    const prefix = freshPrefix();
    // A migration rerun must succeed, index included.
    await install(prefix);
    await install(prefix);
    const seen: string[] = [];
    const { verbs } = await storeOn(
      spy(await dbP, (sql, rows) => {
        if (rows !== undefined) seen.push(sql);
      }),
      prefix,
    );
    const cat = [
      ["s0/s1/s2/s3/s4/s5/s6/s7/s8", "n"],
      ["s0/s1/s2/s3/s4/s5/s6/s7/{id}", "n"],
      ["s0/s1/s2/s3/s4/s5/s6/s7/zz", "n"],
      ["s0/s1/s2/s3/s4/s5/s6/s7", "n"],
    ] as [string, string][];
    await seed(verbs, cat);
    const cand = candidatesOf(verbs);
    const path = "s0/s1/s2/s3/s4/s5/s6/s7/s8/s9";
    await cand(path, "n");
    seen.length = 0;
    assert.deepEqual(idsOf(await cand(path, "n")), expectedFor(cat, path, "n"));
    assert.equal(seen.length, 1, `one query: ${seen.join(" | ")}`);
  });
});

describe("concurrent conditional writes have one winner per round", () => {
  const N = 12;
  const ROUNDS = 3;
  const winners = (rs: unknown[]) => rs.filter((r) => r !== false).length;

  it("objects: create-if-absent, compare-and-swap and conditional delete", async () => {
    const { objects } = await make();
    for (let r = 0; r < ROUNDS; r++) {
      const path = `/race/${r}`;
      const made = await Promise.all(
        Array.from({ length: N }, (_, i) => objects.putObject(path, obj({ owner: `w${i}` }), null)),
      );
      assert.equal(winners(made), 1, "create");
      const i0 = made.findIndex((m) => m !== false);
      assert.equal((await objects.getObject(path))?.owner, `w${i0}`);
      const v0 = made[i0] as string;
      const swapped = await Promise.all(
        Array.from({ length: N }, (_, i) => objects.putObject(path, obj({ owner: `s${i}` }), v0)),
      );
      assert.equal(winners(swapped), 1, "swap");
      const i1 = swapped.findIndex((m) => m !== false);
      assert.equal((await objects.getObject(path))?.owner, `s${i1}`);
      const v1 = swapped[i1] as string;
      const dels = await Promise.all(
        Array.from({ length: N }, () => objects.deleteObject(path, v1)),
      );
      assert.equal(dels.filter((d) => d === true).length, 1, "delete");
      assert.equal(await objects.getObject(path), undefined);
    }
  });

  it("verbs: create-if-absent, compare-and-swap and conditional delete", async () => {
    const { verbs } = await make();
    for (let r = 0; r < ROUNDS; r++) {
      const name = `v${r}`;
      const made = await Promise.all(
        Array.from({ length: N }, (_, i) => verbs.put(verb({ name, owner: `w${i}` }), null)),
      );
      assert.equal(winners(made), 1, "create");
      const i0 = made.findIndex((m) => m !== false);
      assert.equal((await verbs.get("/animals/dogs", name))?.owner, `w${i0}`);
      const v0 = made[i0] as string;
      const swapped = await Promise.all(
        Array.from({ length: N }, (_, i) => verbs.put(verb({ name, owner: `s${i}` }), v0)),
      );
      assert.equal(winners(swapped), 1, "swap");
      const i1 = swapped.findIndex((m) => m !== false);
      assert.equal((await verbs.get("/animals/dogs", name))?.owner, `s${i1}`);
      const v1 = swapped[i1] as string;
      const dels = await Promise.all(
        Array.from({ length: N }, () => verbs.delete("/animals/dogs", name, v1)),
      );
      assert.equal(dels.filter((d) => d === true).length, 1, "delete");
      assert.equal(await verbs.get("/animals/dogs", name), undefined);
    }
  });

  it("artifacts: concurrent puts of one key read back whole as one of the written values", async () => {
    const { artifacts } = await make();
    // Two chunks each, so a mix of two writers' chunks would be visible.
    const values = Array.from({ length: 4 }, () => new Uint8Array(randomBytes(1_048_576 + 10)));
    await Promise.all(values.map((v) => artifacts.put("k", v)));
    const got = await artifacts.get("k");
    assert.ok(
      values.some((v) => same(got, v)),
      "the artifact is exactly one writer's value",
    );
  });
});

describe("a head whose chunk count is not a whole number", () => {
  it("get resolves undefined after a bounded number of statements", async () => {
    const prefix = freshPrefix();
    await install(prefix);
    const db = await dbP;
    let statements = 0;
    // A guard, so a regression rejects instead of hanging.
    const guarded = spy(db, () => {
      if (++statements > 30) throw new Error("runaway: more than 30 statements");
    });
    const { artifacts } = await storeOn(guarded, prefix);
    await artifacts.put("k", new Uint8Array(randomBytes(2_000)));
    for (const bad of ["abc", 1.5, -1]) {
      await db.prepare(`UPDATE ${prefix}artifacts SET chunks = ?`).bind(bad).run();
      statements = 0;
      assert.ok((await artifacts.get("k")) === undefined, `chunks ${bad} is a miss`);
    }
  });
});

describe("values the binding hands back are checked, not coerced", () => {
  // A fake binding: every statement answers from the hooks given.
  const fake = (all: (sql: string) => Record<string, unknown>[], changes?: unknown): D1Like => ({
    prepare: (sql) => ({
      bind: () => ({
        all: async () => ({ results: all(sql) }),
        run: async () => ({ meta: { changes } as never }),
      }),
    }),
  });
  const META = [
    { key: "schema", value: 1 },
    { key: "compat", value: 1 },
  ];
  const withMeta = (sql: string) => (sql.includes("_meta") ? META : []);

  for (const changes of [undefined, true, "1", [1], null, 0]) {
    it(`a run result with changes ${JSON.stringify(changes)} is a lost conditional write`, async () => {
      const { objects } = await storeOn(fake(withMeta, changes), "p_");
      assert.equal(await objects.putObject("/a", obj(), null), false);
      assert.equal(await objects.deleteObject("/a", "v"), false);
    });
  }

  it("a run result with changes 1 is a won write", async () => {
    const { objects } = await storeOn(fake(withMeta, 1), "p_");
    won(await objects.putObject("/a", obj(), null));
  });

  // The real rows, with one byte of a BLOB made something a byte is not and the length unchanged.
  const tamper = (inner: D1Like, column: string, bad: unknown): D1Like => ({
    prepare: (sql) => ({
      bind: (...p) => {
        const b = inner.prepare(sql).bind(...p);
        return {
          run: () => b.run(),
          all: async () => {
            const r = await b.all();
            let hit = 0;
            for (const row of r.results) {
              const v = row[column];
              if (Array.isArray(v) && v.length > 0) {
                row[column] = [bad, ...v.slice(1)];
                hit++;
              }
            }
            tampered += hit;
            return r;
          },
        };
      },
    }),
  });
  let tampered = 0;

  for (const bad of [256, 1.5, -1]) {
    it(`an artifact chunk holding ${bad} makes get reject`, async () => {
      const { prefix, artifacts } = await make();
      await artifacts.put("k", new Uint8Array(randomBytes(100)));
      const s = await storeOn(tamper(await dbP, "bytes", bad), prefix);
      tampered = 0;
      await assert.rejects(async () => s.artifacts.get("k"), TypeError);
      assert.equal(tampered, 1, "the tamper fired");
    });

    it(`a verb's code holding ${bad} makes get reject`, async () => {
      const { prefix, verbs } = await make();
      won(await verbs.put(verb({ code: enc("export default () => 1") }), null));
      const s = await storeOn(tamper(await dbP, "code", bad), prefix);
      tampered = 0;
      await assert.rejects(async () => s.verbs.get("/animals/dogs", "noise"), TypeError);
      assert.equal(tampered, 1, "the tamper fired");
    });
  }
});
