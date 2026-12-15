// ADR 0038 section 3: the opt-in is two members of the record's declarations, so a store that keeps declarations as
// JSON keeps it with no schema change. These rows pin that on every shipped store; the Postgres rows need RESTACT_PG_URL.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import type { VerbStore } from "@restact/core";
import pg from "pg";
import { postgresSchema, postgresStore } from "../src/postgres.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { enc, verb } from "./helpers.ts";

const DECL = { kind: "action", runsAs: "owner", runsAsBy: "alice" };

async function roundTrips(verbs: VerbStore) {
  // helpers.verb is typed never so a test can pass any record; name the two members this reads.
  const rec = verb({ declarations: DECL }) as unknown as Parameters<
    NonNullable<VerbStore["put"]>
  >[0];
  const put = await verbs.put?.(rec, null);
  assert.equal(typeof put, "string", "the write wins");
  const got = await verbs.get(rec.pattern, rec.name);
  assert.deepEqual(got?.declarations, DECL);
  // A record without the opt-in must not grow it.
  const plain = verb({
    name: "plain",
    declarations: { kind: "action" },
    code: enc("x"),
  }) as unknown as typeof rec;
  await verbs.put?.(plain, null);
  const g2 = await verbs.get(plain.pattern, "plain");
  assert.deepEqual(g2?.declarations, { kind: "action" });
}

describe("sqliteStore keeps runsAs and runsAsBy in declarations", () => {
  it("round-trips them whole", async () => {
    await roundTrips(sqliteStore(new DatabaseSync(":memory:")).verbs);
  });
});

// ADR 0042: callOwners is a record member beside the declarations, kept in the extra column with no schema change.
describe("sqliteStore keeps callOwners", () => {
  it("round-trips it whole, and a replacement without it reads none", async () => {
    const verbs = sqliteStore(new DatabaseSync(":memory:")).verbs;
    const pins = { "ws/1:render": "alice", "lib:fmt": "zed" };
    const rec = verb({ declarations: DECL, callOwners: pins }) as unknown as Parameters<
      NonNullable<VerbStore["put"]>
    >[0];
    const v1 = await verbs.put?.(rec, null);
    assert.equal(typeof v1, "string");
    assert.deepEqual(
      ((await verbs.get(rec.pattern, rec.name)) as { callOwners?: unknown })?.callOwners,
      pins,
    );
    const bare = verb({ declarations: DECL }) as unknown as typeof rec;
    assert.equal(typeof (await verbs.put?.(bare, v1 as string)), "string");
    assert.equal(
      ((await verbs.get(rec.pattern, rec.name)) as { callOwners?: unknown })?.callOwners,
      undefined,
    );
  });
});

const URL = process.env.RESTACT_PG_URL;
if (!URL) {
  if (process.env.CI) {
    it("RESTACT_PG_URL is set", () => assert.fail("RESTACT_PG_URL is not set"));
  } else {
    it("postgres runsAs round trip", {
      skip: "set RESTACT_PG_URL to run the Postgres tests",
    }, () => {});
  }
} else {
  const pool = new pg.Pool({ connectionString: URL, max: 2 });
  const prefix = `pgra_${process.pid.toString(36)}_`;
  const TABLES = [
    "meta",
    "objects",
    "verbs",
    "artifacts",
    "artifact_chunks",
    "ledger",
    "ledger_charge",
  ];
  after(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${TABLES.map((t) => prefix + t).join(", ")}`);
    await pool.end();
  });
  describe("postgresStore keeps runsAs and runsAsBy in declarations", () => {
    it("round-trips them whole", async () => {
      for (const s of postgresSchema({ prefix })) await pool.query(s);
      const store = postgresStore((sql, params) => pool.query(sql, params), { prefix });
      await roundTrips(store.verbs as unknown as VerbStore);
    });
  });
}
