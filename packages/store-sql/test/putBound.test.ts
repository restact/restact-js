// putBound and deleteBound need an atomic two-statement write: a driver without batch gives a store without them (ADR 0027 section 6),
// and sqliteStore's own batch must leave nothing half written.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type D1Like, d1Store } from "../src/d1.ts";
import { type Driver, sqliteDialect, sqlStore } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { driverFor, freshDb, verb } from "./helpers.ts";

describe("a store without an atomic batch has no putBound and no deleteBound", () => {
  it("sqlStore over a Driver with no batch", () => {
    const withBatch = driverFor(freshDb());
    assert.equal(
      typeof sqlStore(withBatch, sqliteDialect).verbs.putBound,
      "function",
      "the control has it",
    );
    const { batch: _drop, ...bare } = withBatch;
    const store = sqlStore(bare as Driver, sqliteDialect);
    assert.equal(typeof sqlStore(withBatch, sqliteDialect).verbs.deleteBound, "function");
    assert.equal(store.verbs.putBound, undefined);
    assert.equal(store.verbs.deleteBound, undefined);
    assert.equal(typeof store.verbs.put, "function", "the store itself still works");
  });

  const d1 = (batch: boolean): D1Like => {
    const bound = {
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
    };
    const db: D1Like = { prepare: () => ({ bind: () => bound }) };
    return batch ? { ...db, batch: async () => [] } : db;
  };
  it("d1Store over a D1Like with no batch", () => {
    assert.equal(typeof d1Store(d1(true)).verbs.putBound, "function", "the control has it");
    assert.equal(d1Store(d1(false)).verbs.putBound, undefined);
    assert.equal(typeof d1Store(d1(true)).verbs.deleteBound, "function");
    assert.equal(d1Store(d1(false)).verbs.deleteBound, undefined);
  });
});

describe("sqliteStore putBound: a failed statement rolls the batch back (S4)", () => {
  it("leaves no verb, no open transaction and an unchanged anchor, and a later putBound succeeds", async () => {
    const db = new DatabaseSync(":memory:");
    const { objects, verbs } = sqliteStore(db);
    const put = verbs.putBound;
    assert.ok(put && objects.putObject && objects.getAccess);
    assert.equal(
      typeof (await objects.putObject("/pets", { owner: "alice", members: {} } as never, null)),
      "string",
    );
    const before = (await objects.getAccess("/pets"))?.version as string;
    // The verb insert is the first statement and succeeds; the anchor bump is the second and throws.
    db.exec(
      "CREATE TRIGGER boom BEFORE UPDATE ON restact_objects BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await assert.rejects(
      async () =>
        put(verb({ pattern: "pets", name: "feed" }), null, { path: "/pets", version: before }),
      /boom/,
    );
    assert.equal(await verbs.get("pets", "feed"), undefined, "the first statement was rolled back");
    assert.equal((await objects.getAccess("/pets"))?.version, before);
    // BEGIN fails inside an open transaction, so this proves the batch closed its own.
    db.exec("BEGIN");
    db.exec("ROLLBACK");
    db.exec("DROP TRIGGER boom");
    const v = await put(verb({ pattern: "pets", name: "feed" }), null, {
      path: "/pets",
      version: before,
    });
    assert.equal(typeof v, "string");
    assert.notEqual((await objects.getAccess("/pets"))?.version, before);
    assert.equal((await verbs.get("pets", "feed"))?.version, v);
  });
});

describe("sqliteStore deleteBound: a failed statement rolls the batch back", () => {
  it("leaves the verb and the object, and a later deleteBound succeeds", async () => {
    const db = new DatabaseSync(":memory:");
    const { objects, verbs } = sqliteStore(db);
    const drop = verbs.deleteBound;
    assert.ok(drop && verbs.put && objects.putObject);
    const version = (await objects.putObject(
      "/pets",
      { owner: "alice", members: {} } as never,
      null,
    )) as string;
    assert.equal(typeof (await verbs.put(verb({ pattern: "pets", name: "feed" }), null)), "string");
    // The object's delete is the second statement and throws after the verb's has run.
    db.exec(
      "CREATE TRIGGER boom BEFORE DELETE ON restact_objects BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await assert.rejects(async () => drop({ path: "/pets", version }), /boom/);
    assert.equal((await verbs.get("pets", "feed"))?.name, "feed", "the verb delete was undone");
    assert.equal((await objects.getAccess?.("/pets"))?.version, version);
    db.exec("DROP TRIGGER boom");
    assert.equal(await drop({ path: "/pets", version }), true);
    assert.equal(await verbs.get("pets", "feed"), undefined);
    assert.equal(await objects.getObject("/pets"), undefined);
  });
});
