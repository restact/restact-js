// sqliteStore keeps its prepared statements. A kept statement must behave like a fresh one.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { type SqliteLike, sqliteStore } from "../src/sqlite.ts";
import { candidatesOf, obj, verb } from "./helpers.ts";

// Imported per case, so the store cases below report their own result while the module is missing.
const cacheOver = async (db: SqliteLike, max?: number) =>
  (await import("../src/statements.ts")).statementCache(db, max);

function counting(db: DatabaseSync) {
  const prepared: string[] = [];
  const like: SqliteLike = {
    prepare: (sql) => {
      prepared.push(sql);
      return db.prepare(sql) as unknown as ReturnType<SqliteLike["prepare"]>;
    },
  };
  return { like, prepared };
}

const open = () => {
  const c = counting(new DatabaseSync(":memory:"));
  const { objects, verbs } = sqliteStore(c.like);
  return { ...c, objects, verbs };
};

const win = (v: unknown): string => {
  assert.equal(typeof v, "string", "the write wins");
  return v as string;
};

type Store = Pick<ReturnType<typeof sqliteStore>, "objects" | "verbs">;
const putObject = (s: Store, path: string, members = {}, ifVersion: string | null = null) =>
  win(s.objects.putObject?.(path, obj({ members }) as never, ifVersion));
const putVerb = (s: Store, pattern: string, name = "feed") =>
  win(s.verbs.put?.(verb({ pattern, name }), null));
const members = (s: Store, path: string) =>
  (s.objects.getObject(path) as { members: unknown } | undefined)?.members;
const patterns = (s: Store, path: string) =>
  (candidatesOf(s.verbs)(path, "feed") as { pattern: string }[]).map((h) => h.pattern).sort();

describe("sqliteStore prepares a statement once", () => {
  // Runs `first`, which must reach the wrapper, then `second`, which must prepare nothing.
  const reuses = (prepared: string[], first: () => void, second: () => void) => {
    const start = prepared.length;
    first();
    assert.ok(prepared.length > start, "the first call prepared through the wrapper");
    const after = prepared.length;
    second();
    assert.deepEqual(prepared.slice(after), []);
  };

  it("getObject", () => {
    const s = open();
    putObject(s, "/a", { n: 1 });
    putObject(s, "/b", { n: 2 });
    reuses(
      s.prepared,
      () => assert.deepEqual(members(s, "/a"), { n: 1 }),
      () => assert.deepEqual(members(s, "/b"), { n: 2 }),
    );
  });

  it("verbs.get and verbs.candidates", () => {
    const s = open();
    const a = putVerb(s, "pets");
    const b = putVerb(s, "cars/{id}");
    const version = (p: string) => (s.verbs.get(p, "feed") as { version: string }).version;
    reuses(
      s.prepared,
      () => assert.equal(version("pets"), a),
      () => assert.equal(version("cars/{id}"), b),
    );
    reuses(
      s.prepared,
      () => assert.deepEqual(patterns(s, "pets/rex"), ["pets"]),
      () => assert.deepEqual(patterns(s, "cars/vw"), ["cars/{id}"]),
    );
  });

  it("putObject replacing an object", () => {
    const s = open();
    const a = putObject(s, "/a");
    const b = putObject(s, "/b");
    reuses(
      s.prepared,
      () => putObject(s, "/a", { n: 1 }, a),
      () => putObject(s, "/b", { n: 2 }, b),
    );
    assert.deepEqual(members(s, "/a"), { n: 1 });
    assert.deepEqual(members(s, "/b"), { n: 2 });
  });

  it("putBound and deleteBound, with BEGIN IMMEDIATE and COMMIT", () => {
    const s = open();
    const a = putObject(s, "/a");
    const b = putObject(s, "/b");
    const bind = (name: string, version: string) =>
      win(
        s.verbs.putBound?.(verb({ pattern: name, name: "feed" }), null, {
          path: `/${name}`,
          version,
        }),
      );
    reuses(
      s.prepared,
      () => bind("a", a),
      () => bind("b", b),
    );
    assert.ok(s.prepared.includes("BEGIN IMMEDIATE") && s.prepared.includes("COMMIT"));
    const drop = (path: string) => {
      const version = (s.objects.getObject(path) as { version: string }).version;
      assert.equal(s.verbs.deleteBound?.({ path, version }), true);
    };
    members(s, "/a"); // getObject is already kept before the count starts
    reuses(
      s.prepared,
      () => drop("/a"),
      () => drop("/b"),
    );
    assert.equal(s.objects.getObject("/b"), undefined);
    assert.equal(s.verbs.get("b", "feed"), undefined);
  });
});

describe("statementCache", () => {
  // Each prepare returns a new object, so identity tells a kept statement from a fresh one.
  const fake = () => {
    const prepared: string[] = [];
    const state = { finalized: new Set<unknown>() };
    const db: SqliteLike = {
      prepare: (sql) => {
        prepared.push(sql);
        // As node:sqlite's statement does, `sourceSQL` throws once the statement is finalized.
        return {
          all: () => [],
          run: () => ({ changes: 0 }),
          get sourceSQL() {
            if (state.finalized.has(this)) throw finalized;
            return sql;
          },
        };
      },
    };
    return { db, prepared, state };
  };
  const self = <T>(st: T) => st;

  it("holds max statements and drops the least recently used first", async () => {
    const cache = await cacheOver(fake().db, 2);
    const get = (sql: string) => cache(sql, [], self);
    const a = get("a");
    const b = get("b");
    assert.equal(get("a"), a);
    const c = get("c"); // over max: b is the least recently used
    assert.equal(get("a"), a);
    assert.equal(get("c"), c);
    assert.notEqual(get("b"), b);
  });

  it("does not keep a statement that threw", async () => {
    const cache = await cacheOver(fake().db);
    const boom = new Error("boom");
    let used: unknown;
    const fail = () =>
      assert.throws(
        () =>
          cache("a", [], (st) => {
            used = st;
            throw boom;
          }),
        (e) => e === boom,
      );
    fail(); // thrown by a fresh statement
    assert.notEqual(cache("a", [], self), used);
    fail(); // thrown by a kept one
    assert.notEqual(cache("a", [], self), used);
  });

  it("gives a re-entrant call with the same SQL its own statement", async () => {
    const cache = await cacheOver(fake().db);
    cache("a", [], self);
    cache("a", [], (outer) => {
      cache("a", [], (inner) => assert.notEqual(inner, outer));
    });
  });

  const n = 16_384;
  for (const [label, params, kept] of [
    ["a string of 16,384", ["x".repeat(n)], true],
    ["a string of 16,385", ["x".repeat(n + 1)], false],
    ["a Uint8Array of 16,384", [new Uint8Array(n)], true],
    ["a Uint8Array of 16,385", [new Uint8Array(n + 1)], false],
    ["a sum of 16,384", ["x".repeat(8000), new Uint8Array(8000), "y".repeat(384), 1, null], true],
    ["a sum of 16,385", ["x".repeat(8000), new Uint8Array(8000), "y".repeat(385), 1, null], false],
  ] as const) {
    it(`${kept ? "keeps" : "drops"} a statement after it binds ${label}`, async () => {
      const cache = await cacheOver(fake().db);
      const small = cache("a", [], self);
      assert.equal(cache("a", params, self), small, "a kept statement runs the large call");
      assert.equal(cache("a", [], self) === small, kept);
    });
  }

  const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

  const finalized = coded("ERR_INVALID_STATE", "statement has been finalized");

  // A statement may have written before it threw, so whatever the error says it runs once.
  for (const keep of [false, true]) {
    for (const error of [finalized, coded("ERR_SQLITE_ERROR", "constraint failed")]) {
      it(`runs a ${keep ? "kept" : "fresh"} statement that throws ${error.code} once`, async () => {
        const { db, prepared } = fake();
        const cache = await cacheOver(db);
        if (keep) cache("a", [], self);
        let runs = 0;
        assert.throws(
          () =>
            cache("a", [], () => {
              runs++;
              throw error;
            }),
          (e) => e === error,
        );
        assert.deepEqual([runs, prepared.length], [1, 1]);
      });
    }
  }

  it("replaces a finalized statement before running it, and keeps the new one", async () => {
    const { db, prepared, state } = fake();
    const cache = await cacheOver(db);
    const old = cache("a", [], self);
    state.finalized.add(old);
    const seen: unknown[] = [];
    cache("a", [], (st) => seen.push(st));
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], old);
    assert.equal(cache("a", [], self), seen[0]);
    assert.equal(prepared.length, 2);
  });

  // bun:sqlite's statements still run after the database is closed and do not say so.
  it("keeps no statement that cannot say it was finalized", async () => {
    const cache = await cacheOver({
      prepare: () => ({ all: () => [], run: () => ({ changes: 0 }) }),
    });
    assert.notEqual(cache("a", [], self), cache("a", [], self));
  });

  // A wrapper that copied the text could not say it either: the copy outlives the statement.
  it("keeps no statement whose sourceSQL is a copied string", async () => {
    const cache = await cacheOver({
      prepare: (sql) => ({ all: () => [], run: () => ({ changes: 0 }), sourceSQL: sql }),
    });
    assert.notEqual(cache("a", [], self), cache("a", [], self));
  });

  // Node puts the getter on each statement, Deno on the prototype.
  it("keeps a statement whose sourceSQL getter is on its prototype", async () => {
    class Statement {
      all = () => [];
      run = () => ({ changes: 0 });
      get sourceSQL() {
        return "a";
      }
    }
    const cache = await cacheOver({ prepare: () => new Statement() });
    assert.equal(cache("a", [], self), cache("a", [], self));
  });

  // The write stands once it ran, so nothing asked of the statement afterwards may turn it into a failure.
  it("answers for a statement that is unusable after it ran", async () => {
    let revoke = () => {};
    const cache = await cacheOver({
      prepare: (sql) => {
        const target = {
          all: () => [],
          run: () => ({ changes: 1 }),
          get sourceSQL() {
            return sql;
          },
        };
        const p = Proxy.revocable(target, {});
        revoke = p.revoke;
        return p.proxy;
      },
    });
    const run = () =>
      cache("a", [], (st) => {
        const { changes } = st.run();
        revoke();
        return changes;
      });
    assert.equal(run(), 1);
    assert.equal(run(), 1, "the revoked statement is replaced");
  });
});

const tempDatabase = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "restact-statements-"));
  const open: DatabaseSync[] = [];
  // Windows cannot unlink a database until every connection has closed.
  t.after(() => {
    for (const db of open) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const db = new DatabaseSync(join(dir, "store.db"));
    open.push(db);
    return db;
  };
};

describe("sqliteStore across db.close() and db.open()", () => {
  it("fails as a fresh prepare does while closed, and reads and batches once reopened", (t) => {
    const connect = tempDatabase(t);
    const db = connect();
    const s = sqliteStore(db);
    const a = putObject(s, "/a", { n: 1 });
    const b = putObject(s, "/b");
    const bind = (name: string, version: string) =>
      s.verbs.putBound?.(verb({ pattern: name, name: "feed" }), null, {
        path: `/${name}`,
        version,
      });
    win(bind("a", a)); // BEGIN and COMMIT are now kept
    members(s, "/a");

    db.close();
    const closed = { code: "ERR_INVALID_STATE", message: "database is not open" };
    assert.throws(() => db.prepare("SELECT 1"), closed, "what a fresh prepare says");
    assert.throws(() => s.objects.getObject("/a"), closed);
    assert.throws(() => bind("b", b), closed);

    db.open();
    assert.deepEqual(members(s, "/a"), { n: 1 });
    const v = win(bind("b", b));
    assert.equal((s.verbs.get("b", "feed") as { version: string }).version, v);
    db.close();
  });
});

describe("sqliteStore when a write fails after it began", () => {
  it("does not run a kept insert twice for an error that reads like a finalized statement", () => {
    const db = new DatabaseSync(":memory:");
    const s = sqliteStore(db);
    putObject(s, "/warm"); // the insert is now kept
    let calls = 0;
    db.function("once", () => {
      if (++calls === 1) {
        throw Object.assign(new Error("statement has been finalized"), {
          code: "ERR_INVALID_STATE",
        });
      }
      return 0;
    });
    db.exec(
      "CREATE TRIGGER t AFTER INSERT ON restact_objects WHEN NEW.path = '/x' BEGIN SELECT once(); END",
    );
    assert.throws(() => putObject(s, "/x"), { code: "ERR_INVALID_STATE" });
    assert.equal(calls, 1);
    assert.equal(s.objects.getObject("/x"), undefined);
  });
});

describe("sqliteStore after a failed batch", () => {
  it("reports the original error, rolls back, and commits the next batch", () => {
    const db = new DatabaseSync(":memory:");
    const s = sqliteStore(db);
    const good = putObject(s, "/good");
    const bad = putObject(s, "/bad");
    const next = putObject(s, "/next");
    const bind = (name: string, version: string) =>
      s.verbs.putBound?.(verb({ pattern: name, name: "feed" }), null, {
        path: `/${name}`,
        version,
      });
    win(bind("good", good)); // the batch's statements are kept before one fails
    // The verb insert succeeds and the anchor bump, second in the batch, aborts.
    db.exec(
      "CREATE TRIGGER boom BEFORE UPDATE ON restact_objects WHEN OLD.path = '/bad' " +
        "BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    assert.throws(() => bind("bad", bad), /^Error: boom$/);
    assert.equal(s.verbs.get("bad", "feed"), undefined);
    const v = win(bind("next", next));
    // BEGIN fails inside an open transaction, so this proves both batches closed theirs.
    db.exec("BEGIN");
    db.exec("ROLLBACK");
    assert.equal((s.verbs.get("next", "feed") as { version: string }).version, v);
  });
});

describe("sqliteStore with a second connection on the same WAL file", () => {
  it("a kept read sees its writes and blocks neither them nor a checkpoint", (t) => {
    const connect = tempDatabase(t);
    const mine = connect();
    mine.exec("PRAGMA journal_mode = WAL");
    const c = counting(mine);
    const s = sqliteStore(c.like);
    const theirs = connect();
    const other = sqliteStore(theirs);

    const v = putObject(s, "/a", { n: 1 });
    putVerb(s, "pets");
    assert.deepEqual(members(s, "/a"), { n: 1 });
    assert.deepEqual(patterns(s, "pets/rex"), ["pets"]);
    const prepares = c.prepared.length;

    // No busy timeout is set, so a read left open here would fail these at once.
    putObject(other, "/a", { n: 2 }, v);
    putVerb(other, "pets/{id}");
    const checkpoint = theirs.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    assert.equal((checkpoint as { busy: number }).busy, 0);
    assert.deepEqual(members(s, "/a"), { n: 2 });
    assert.deepEqual(patterns(s, "pets/rex"), ["pets", "pets/{id}"]);

    theirs.exec("CREATE INDEX extra ON restact_verbs (ns, owner); ANALYZE");
    assert.deepEqual(members(s, "/a"), { n: 2 });
    assert.deepEqual(patterns(s, "pets/rex"), ["pets", "pets/{id}"]);
    assert.deepEqual(c.prepared.slice(prepares), [], "every read above used a kept statement");
  });
});
