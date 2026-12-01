// The artifact sweep (stackumi/restact-js#173) on SQLite: the shared cases, then what needs no server or a sync driver.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as store from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { driverFor, faulty, freshDb, same } from "./helpers.ts";
import { type Opts, sweepCases } from "./sweepCases.ts";

let seq = 0;
sweepCases({
  name: "sqlite",
  make: async () => {
    const prefix = `sw${(seq++).toString(36)}_`;
    return {
      driver: driverFor(freshDb({ prefix }), "async"),
      dialect: store.sqliteDialect,
      prefix,
    };
  },
});

const T0 = 1_700_000_000_000;
const EXPIRE = 30 * 86_400_000;
const open = (opts: Opts = {}) => {
  const db = freshDb();
  return { db, driver: driverFor(db), opts };
};

describe("artifactSweep option validation", () => {
  const bad = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "5"] as const;
  for (const name of ["intervalMs", "orphanAfterMs", "expireAfterMs"] as const) {
    for (const value of bad) {
      it(`${name} ${String(value)} is a TypeError`, () => {
        const { driver } = open();
        assert.throws(
          () =>
            store.sqlStore(driver, store.sqliteDialect, {
              artifactSweep: { [name]: value as never },
            } as Opts),
          {
            name: "TypeError",
            message: `@restact/store-sql: ${name} must be a positive safe integer`,
          },
        );
      });
    }
  }
  it("false, {} and positive safe integers are accepted", () => {
    const { driver } = open();
    for (const artifactSweep of [
      false as const,
      {},
      { intervalMs: 1, orphanAfterMs: 1, expireAfterMs: Number.MAX_SAFE_INTEGER },
    ]) {
      store.sqlStore(driver, store.sqliteDialect, { artifactSweep } as Opts);
    }
  });
});

describe("sweepArtifacts is exported from the package root", () => {
  it("is a function", () => {
    assert.equal(typeof store.sweepArtifacts, "function");
  });
});

describe("the automatic sweep over a sync driver", () => {
  it("runs inside the put, which still returns without a promise", () => {
    const { db, driver } = open();
    const ins = db.prepare(
      "INSERT INTO restact_artifacts (ns, key, gen, chunks, bytes_len, put_at) VALUES ('sync-a', 'old', 'g', 0, 0, ?)",
    );
    ins.run(T0 - EXPIRE - 1);
    const { artifacts } = store.sqlStore(driver, store.sqliteDialect, {
      namespace: "sync-a",
      now: () => T0,
    });
    const r = artifacts.put("k", new Uint8Array([1, 2]));
    assert.equal(r, undefined, "no promise");
    const keys = db.prepare("SELECT key FROM restact_artifacts ORDER BY key").all();
    assert.deepEqual(
      keys.map((r) => ({ ...r })),
      [{ key: "k" }],
    );
  });

  it("swallows a sweep error thrown synchronously", () => {
    const db = freshDb();
    const f = faulty(
      db,
      "sync",
      (sql) => /^\s*DELETE FROM restact_artifacts\b/.test(sql),
      new Error("boom"),
    );
    const { artifacts } = store.sqlStore(f.driver, store.sqliteDialect, {
      namespace: "sync-b",
      now: () => T0,
    });
    const data = new Uint8Array([4, 5, 6]);
    assert.equal(artifacts.put("k", data), undefined);
    assert.ok(f.state.fired > 0, "the sweep statement was attempted");
    assert.ok(same(artifacts.get("k") as Uint8Array, data));
  });
});

describe("sweepArtifacts validates its options", () => {
  for (const name of ["orphanAfterMs", "expireAfterMs", "maxStatements"] as const) {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "5"]) {
      it(`${name} ${String(value)} is a TypeError`, async () => {
        const { driver } = open();
        await assert.rejects(
          async () => store.sweepArtifacts(driver, store.sqliteDialect, { [name]: value as never }),
          {
            name: "TypeError",
            message: `@restact/store-sql: ${name} must be a positive safe integer`,
          },
        );
      });
    }
  }
});

describe("sqliteStore carries the bound sweepArtifacts", () => {
  it("sweeps the store's own tables, namespace and clock", async () => {
    const db = freshDb({ prefix: "bound_" });
    const ins = db.prepare(
      "INSERT INTO bound_artifacts (ns, key, gen, chunks, bytes_len, put_at) VALUES (?, 'old', 'g', 0, 0, ?)",
    );
    ins.run("bound-a", T0 - EXPIRE - 1);
    ins.run("bound-b", T0 - EXPIRE - 1);
    const s = sqliteStore(db, {
      prefix: "bound_",
      namespace: "bound-a",
      now: () => T0,
      artifactSweep: false,
    });
    assert.deepEqual(await s.sweepArtifacts(), { artifacts: 1, chunks: 0, done: true });
    const left = db.prepare("SELECT ns FROM bound_artifacts").all();
    assert.deepEqual(
      left.map((r) => ({ ...r })),
      [{ ns: "bound-b" }],
    );
  });
});
