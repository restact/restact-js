import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RequestLedger } from "@restact/core";
import { requestLedgerContract } from "@restact/core/contract";

// The ledger of a store. The property is the seam ADR 0029 section 7 adds; the assertion names it when it is missing.
export function ledgerOf(store: unknown): RequestLedger {
  const l = (store as { ledger?: RequestLedger }).ledger;
  assert.ok(l, "the store has a ledger");
  return l;
}

export type Env = {
  label: string;
  fresh(): string; // a new table prefix with nothing in it
  // The current exported schema, run the way a host's migration runs it.
  migrate(prefix: string): Promise<void>;
  exec(sql: string): Promise<void>;
  rows(sql: string): Promise<Record<string, unknown>[]>;
  open(prefix: string, opts?: { namespace?: string }): Promise<unknown>; // a store with objects and ledger
  // A store over tables already installed, built without running the schema, so a database left at schema 1 stays there.
  openInstalled(prefix: string): Promise<unknown>;
};

const C = {
  kind: "idempotency" as const,
  scope: "ab".repeat(32),
  owner: "alice",
  now: 1_000_000,
  leaseUntil: 1_060_000,
  retainUntil: 87_400_000,
  reserveBytes: 10,
  caps: { ownerCount: 10, ownerBytes: 5_000_000, totalCount: 10, totalBytes: 10_000_000 },
};

// Everything a dialect's ledger must do beyond the shared contract: it is durable, it survives a second handle on the
// same tables, it keeps namespaces apart, and the schema step from version 1 is safe on a database in use.
export function sqlLedgerSuite(env: Env): void {
  const make = async () => ledgerOf(await env.open(env.fresh()));
  requestLedgerContract({ describe, it }, env.label + " ledger", make);

  describe(env.label + " ledger, store-sql specifics", () => {
    it("is durable", async () => {
      assert.equal((await make()).durable, true);
    });

    it("a second handle on the same tables sees a done entry and a live claim", async () => {
      const prefix = env.fresh();
      const a = ledgerOf(await env.open(prefix));
      const body = new Uint8Array(1_048_576).map((_, i) => i % 251);
      await a.claim({ ...C, holder: "h1" });
      await a.accept("idempotency", C.scope, "h1", C.now, C.retainUntil, C.caps, {
        status: 200,
        headers: [["content-type", "application/octet-stream"]],
        body,
      });
      await a.claim({ ...C, scope: "cd".repeat(32), holder: "h2" });
      const b = ledgerOf(await env.open(prefix));
      const done = (await b.claim({ ...C, holder: "h3" })) as {
        state: string;
        result?: { status: number; body: Uint8Array };
      };
      assert.equal(done.state, "done");
      assert.equal(done.result?.status, 200);
      assert.equal(done.result?.body.length, body.length);
      assert.ok(Buffer.from(done.result?.body ?? []).equals(Buffer.from(body)), "1 MiB round trip");
      assert.equal(
        (await b.claim({ ...C, scope: "cd".repeat(32), holder: "h3" })).state,
        "in-flight",
      );
    });

    it("keeps two namespaces on one table apart", async () => {
      const prefix = env.fresh();
      const a = ledgerOf(await env.open(prefix, { namespace: "tenant-a" }));
      const b = ledgerOf(await env.open(prefix, { namespace: "tenant-b" }));
      assert.equal((await a.claim({ ...C, holder: "h1" })).state, "claimed");
      assert.equal(
        (await b.claim({ ...C, holder: "h1" })).state,
        "claimed",
        "no cross-namespace hit",
      );
      assert.equal(await b.release("idempotency", C.scope, "h1", C.now), true);
      assert.equal(
        (await a.claim({ ...C, holder: "h2" })).state,
        "in-flight",
        "a's entry is untouched",
      );
    });

    it("keeps charge counts apart by namespace", async () => {
      const prefix = env.fresh();
      const a = ledgerOf(await env.open(prefix, { namespace: "tenant-a" }));
      const b = ledgerOf(await env.open(prefix, { namespace: "tenant-b" }));
      assert.equal(await a.charge("alice", 1, 1), true);
      assert.equal(await a.charge("alice", 1, 1), false);
      assert.equal(await b.charge("alice", 1, 1), true);
    });

    it("a sweep by one handle does not reopen a window another handle still charges", async () => {
      const prefix = env.fresh();
      const a = ledgerOf(await env.open(prefix));
      const b = ledgerOf(await env.open(prefix));
      assert.equal(await a.charge("alice", 8, 2), true);
      assert.equal(await a.charge("alice", 8, 2), true);
      assert.equal(await b.charge("alice", 9, 2), true, "b's clock is a window ahead");
      assert.ok(b.sweep, "the store has a sweep");
      await b.sweep(1_000_000, 100);
      assert.equal(await a.charge("alice", 8, 2), false, "a still counts its 2 in window 8");
    });

    it("sweeps at most limit closed windows per call and then the rest", async () => {
      const l = ledgerOf(await env.open(env.fresh()));
      assert.ok(l.sweep, "the store has a sweep");
      for (const w of [1, 2, 3, 4, 5, 6]) assert.equal(await l.charge("alice", w, 5), true);
      assert.equal(
        await l.sweep(1_000_000, 1),
        1,
        "limit 1 deletes one of the three windows with three newer ones",
      );
      assert.equal(await l.sweep(1_000_000, 100), 2, "the other two, and not the newest three");
      assert.equal(await l.sweep(1_000_000, 100), 0);
      assert.equal(await l.charge("alice", 5, 5), true, "the window one behind survived");
      assert.equal(await l.charge("alice", 6, 5), true);
    });

    it("sweeps one owner's windows without closing another owner's", async () => {
      const l = ledgerOf(await env.open(env.fresh()));
      assert.ok(l.sweep, "the store has a sweep");
      for (const w of [1, 2]) assert.equal(await l.charge("alice", w, 1), true);
      for (const w of [3, 4, 5]) assert.equal(await l.charge("bob", w, 1), true);
      await l.sweep(1_000_000, 100);
      assert.equal(await l.charge("alice", 1, 1), false, "alice's window 1 still holds its 1");
      assert.equal(await l.charge("alice", 2, 1), false, "alice's window 2 still holds its 1");
    });

    it("sweeps one namespace's windows without closing another's", async () => {
      const prefix = env.fresh();
      const a = ledgerOf(await env.open(prefix, { namespace: "tenant-a" }));
      const b = ledgerOf(await env.open(prefix, { namespace: "tenant-b" }));
      assert.ok(b.sweep, "the store has a sweep");
      for (const w of [1, 2]) assert.equal(await a.charge("alice", w, 1), true);
      for (const w of [3, 4, 5]) assert.equal(await b.charge("alice", w, 1), true);
      await b.sweep(1_000_000, 100);
      assert.equal(await a.charge("alice", 1, 1), false, "tenant-a's window 1 still holds its 1");
    });

    it("keeps the owner out of the entry key: a scope under another owner is the same entry", async () => {
      const l = await make();
      assert.equal((await l.claim({ ...C, owner: "alice", holder: "h1" })).state, "claimed");
      assert.equal((await l.claim({ ...C, owner: "bob", holder: "h2" })).state, "in-flight");
    });
  });

  describe(env.label + " ledger on a schema 1 database", () => {
    it("refuses every ledger call with the schema 2 message while the artifact store keeps working", async () => {
      const prefix = env.fresh();
      await env.migrate(prefix);
      await env.exec(`UPDATE ${prefix}meta SET value = 1 WHERE key = 'schema'`);
      const s = (await env.openInstalled(prefix)) as {
        artifacts: {
          put(k: string, b: Uint8Array): Promise<unknown> | unknown;
          get(k: string): Promise<Uint8Array | undefined> | Uint8Array | undefined;
        };
      };
      const l = ledgerOf(s);
      const refused = { message: /schema 2 is not installed under prefix/ };
      await assert.rejects(async () => l.claim({ ...C, holder: "h" }), refused);
      await assert.rejects(
        async () => l.accept("idempotency", C.scope, "h", C.now, C.retainUntil, C.caps),
        refused,
      );
      await assert.rejects(async () => l.release("idempotency", C.scope, "h", C.now), refused);
      await assert.rejects(async () => l.charge("alice", 1, 1), refused);
      await s.artifacts.put("still", new Uint8Array([1, 2, 3]));
      assert.deepEqual(await s.artifacts.get("still"), new Uint8Array([1, 2, 3]));
    });

    it("works again once the schema step has run", async () => {
      const prefix = env.fresh();
      await env.migrate(prefix);
      await env.exec(`UPDATE ${prefix}meta SET value = 1 WHERE key = 'schema'`);
      const l = ledgerOf(await env.openInstalled(prefix));
      await assert.rejects(async () => l.charge("alice", 1, 1), /schema 2 is not installed/);
      await env.migrate(prefix);
      assert.equal(await l.charge("alice", 1, 1), true, "a refusal is not remembered");
    });
  });

  describe(env.label + " ledger, the schema step from version 1", () => {
    const meta = async (prefix: string) =>
      Object.fromEntries(
        (await env.rows(`SELECT key, value FROM ${prefix}meta`)).map((r) => [
          r.key,
          Number(r.value),
        ]),
      );
    // A version 1 database in use: the current tables with data, the two ledger tables dropped and meta put back to 1.
    async function v1(prefix: string) {
      const s = (await env.open(prefix)) as {
        objects: { putObject(p: string, o: unknown, v: null): unknown };
      };
      const won = await s.objects.putObject("/keep", { owner: "alice", members: { k: 1 } }, null);
      assert.equal(typeof won, "string", "the seed object is written");
      await env.exec(`DROP TABLE IF EXISTS ${prefix}ledger`);
      await env.exec(`DROP TABLE IF EXISTS ${prefix}ledger_charge`);
      await env.exec(`UPDATE ${prefix}meta SET value = 1 WHERE key = 'schema'`);
      assert.deepEqual(await meta(prefix), { schema: 1, compat: 1 });
    }

    it("a fresh install is schema 3 and compat 1", async () => {
      const prefix = env.fresh();
      await env.migrate(prefix);
      assert.deepEqual(await meta(prefix), { schema: 3, compat: 1 });
    });

    it("steps a database in use from 1 to 3, creates both ledger tables, keeps compat 1 and the data", async () => {
      const prefix = env.fresh();
      await v1(prefix);
      await env.migrate(prefix);
      assert.deepEqual(
        await meta(prefix),
        { schema: 3, compat: 1 },
        "compat stays so an older build still runs",
      );
      assert.deepEqual(await env.rows(`SELECT 1 AS x FROM ${prefix}ledger`), []);
      assert.deepEqual(await env.rows(`SELECT 1 AS x FROM ${prefix}ledger_charge`), []);
      const s = (await env.open(prefix)) as {
        objects: { getObject(p: string): Promise<{ members: unknown } | undefined> };
      };
      assert.deepEqual((await s.objects.getObject("/keep"))?.members, { k: 1 });
      assert.equal((await ledgerOf(s).claim({ ...C, holder: "h" })).state, "claimed");
      assert.equal(await ledgerOf(s).charge("alice", 1, 1), true);
    });

    it("running the step again changes nothing and keeps ledger entries", async () => {
      const prefix = env.fresh();
      await v1(prefix);
      await env.migrate(prefix);
      const l = ledgerOf(await env.open(prefix));
      await l.claim({ ...C, holder: "h" });
      await l.charge("alice", 1, 5);
      await env.migrate(prefix);
      await env.migrate(prefix);
      assert.deepEqual(await meta(prefix), { schema: 3, compat: 1 });
      const again = ledgerOf(await env.open(prefix));
      assert.equal((await again.claim({ ...C, holder: "other" })).state, "in-flight");
      assert.equal(await again.charge("alice", 1, 1), false, "the one counted charge stayed");
    });

    it("the step never lowers a schema number that is already higher", async () => {
      const prefix = env.fresh();
      await env.migrate(prefix);
      await env.exec(`UPDATE ${prefix}meta SET value = 4 WHERE key = 'schema'`);
      await env.migrate(prefix);
      assert.equal((await meta(prefix)).schema, 4, "a newer build's number survives an older step");
    });
  });
}
