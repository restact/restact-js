// postgresStore through the real postgres.js driver, wrapped as the store-sql README shows (ADR 0016, ADR 0021). The
// file needs RESTACT_PG_URL: CI sets it, and without it there the file fails instead of passing by doing nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import type { ArtifactStore, ObjectStore, VerbStore } from "@restact/core";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "@restact/core/contract";
import postgres from "postgres";
import { postgresDialect } from "../src/index.ts";
import { postgresStore } from "../src/postgres.ts";
import {
  CATALOG,
  candidatesOf,
  enc,
  expectedFor,
  idsOf,
  PATHS,
  same,
  seed,
  verb,
} from "./helpers.ts";
import { pgIndexes, pgPlan, schemaThreeCases } from "./schemaThree.cases.ts";

const URL = process.env.RESTACT_PG_URL;

if (!URL) {
  if (process.env.CI) {
    it("RESTACT_PG_URL is set", () => {
      assert.fail(
        "RESTACT_PG_URL is not set, and CI must run the Postgres tests against a real server",
      );
    });
  } else {
    it("postgres.js tests", { skip: "set RESTACT_PG_URL to run the Postgres tests" }, () => {});
  }
} else {
  // The wrapper from the store-sql README, with its statement_timeout option.
  const sql = postgres(URL, { connection: { statement_timeout: 10_000 } });
  const query = async (text: string, params: unknown[]) => {
    const rows = await sql.unsafe(text, params as never[]);
    return { rows: [...rows], rowCount: rows.count };
  };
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
  // The client is closed even when a drop fails, so open sockets never keep the process alive.
  after(async () => {
    try {
      for (const p of prefixes)
        await sql.unsafe(`DROP TABLE IF EXISTS ${TABLES.map((t) => p + t).join(", ")}`);
    } finally {
      await sql.end();
    }
  });

  type Opts = { pageSize?: number };
  type Stores = {
    objects: Required<ObjectStore>;
    verbs: Required<VerbStore>;
    artifacts: ArtifactStore;
  };
  // A store on its own table set, with the schema run as a host's migration would.
  async function make(opts: Opts = {}) {
    const mod = await load();
    const prefix = `pgj_${process.pid.toString(36)}_${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;
    prefixes.push(prefix);
    for (const s of mod.postgresSchema({ prefix })) await sql.unsafe(s);
    return mod.postgresStore(query, { prefix, ...opts }) as Stores;
  }

  describe("schema 3", () => {
    let seqThree = 0;
    const rows = async (text: string) => (await query(text, [])).rows;
    schemaThreeCases(it, {
      dialect: postgresDialect,
      fresh: async () => {
        const p = `pgj3_${process.pid.toString(36)}_${(seqThree++).toString(36)}_${randomBytes(3).toString("hex")}_`;
        prefixes.push(p);
        return p;
      },
      exec: async (text) => {
        await query(text, []);
      },
      rows,
      indexes: (table) => pgIndexes(rows, table),
      store: (prefix) => postgresStore(query, { prefix }) as never,
      plan: pgPlan(query, (q, prefix) => postgresStore(q, { prefix }) as never),
    });
  });

  describe("postgres.js serialises a json parameter a second time", () => {
    // ADR 0021: the server describes the parameter as json, and the driver then stringifies the text it was given.
    it("a text bound to ?::json arrives as a JSON string, and through a text cast as the array", async () => {
      const text = JSON.stringify(["a", "b"]);
      const kind = async (cast: string) =>
        (await query(`SELECT json_typeof(${cast}) AS t`, [text])).rows[0]?.t;
      assert.equal(await kind("$1::json"), "string");
      assert.equal(await kind("($1::text)::json"), "array");
    });
  });

  artifactStoreContract(
    { describe, it },
    "postgresStore on postgres.js",
    async () => (await make()).artifacts,
  );
  for (const [label, opts] of [
    ["default page size", {}],
    ["pageSize 1", { pageSize: 1 }],
  ] as const) {
    objectStoreContract(
      { describe, it },
      `postgresStore on postgres.js, ${label}`,
      async () => (await make(opts)).objects,
      { scan: true, scanDescending: true },
    );
    verbStoreContract(
      { describe, it },
      `postgresStore on postgres.js, ${label}`,
      async () => (await make(opts)).verbs,
      async () => make(opts),
    );
    objectStoreContract(
      { describe, it },
      `postgresStore on postgres.js, ${label}, guard`,
      async () => (await make(opts)).objects,
      { guard: true },
    );
  }

  describe("postgres.js store scan", () => {
    it("defines scan, so the core can serve verb-object-query on it (ADR 0031)", async () => {
      assert.equal(typeof ((await make()).objects as { scan?: unknown }).scan, "function");
    });
  });

  // The deleteBound contract cases return early on a store without it, so each shipped store must have it.
  it("postgresJs: verbs has deleteBound", async () => {
    assert.equal(typeof (await make()).verbs.deleteBound, "function");
  });

  // #166: the contract cases for `usage` return early on a store without it, so each shipped store must have it.
  describe("postgres.js store usage", () => {
    it("objects and verbs each have a usage method", async () => {
      const { objects, verbs } = await make();
      assert.equal(typeof (objects as { usage?: unknown }).usage, "function");
      assert.equal(typeof (verbs as { usage?: unknown }).usage, "function");
    });
  });

  describe("verbs.candidates on postgres.js", () => {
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
  });

  describe("bytes on postgres.js", () => {
    it("a verb's code round-trips", async () => {
      const { verbs } = await make();
      const code = enc("export default () => 'woof'");
      assert.equal(typeof (await verbs.put(verb({ code }), null)), "string");
      const got = await verbs.get("/animals/dogs", "noise");
      assert.ok(same(got?.code, code), "the code written");
    });

    // 1.5 MiB spans two 1 MiB chunks.
    for (const size of [0, 100, 1_572_864]) {
      it(`an artifact of ${size} bytes round-trips`, async () => {
        const { artifacts } = await make();
        const data = new Uint8Array(randomBytes(size));
        await artifacts.put("k", data);
        assert.ok(same(await artifacts.get("k"), data), "the bytes written");
      });
    }
  });
}
