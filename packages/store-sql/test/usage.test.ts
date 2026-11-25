// Per-owner usage at the SQL store that no tracking choice changes (#166, ADR 0026): tenants on one table set keep
// separate figures, and an aborted request deadline stops `usage` the way it stops every other method.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { enc, freshDb, obj, recorder, verb } from "./helpers.ts";

type Usage = (owner: string | null, opts?: { signal?: AbortSignal }) => unknown;
const usageOf = (s: object, label: string): Usage => {
  const f = (s as { usage?: Usage }).usage;
  assert.equal(typeof f, "function", `${label} has usage`);
  return (o, opts) => (f as Usage).call(s, o, opts);
};

describe("store-sql usage: namespaces on one table set", () => {
  it("each namespace counts only its own objects and verbs for the same owner", async () => {
    const db = freshDb();
    const a = sqliteStore(db, { namespace: "a" });
    const b = sqliteStore(db, { namespace: "b" });
    await a.objects.putObject?.("/x", obj({ members: { k: "aaaa" } }), null);
    await a.objects.putObject?.("/y", obj({ members: { k: "aaaa" } }), null);
    await b.objects.putObject?.("/x", obj({ members: { k: "b" } }), null);
    await a.verbs.put?.(verb({ code: enc("aaaaa") }), null);
    await b.verbs.put?.(verb({ code: enc("bb") }), null);
    await b.verbs.put?.(verb({ pattern: "/other", code: enc("bb") }), null);

    const members = (m: object) => enc(JSON.stringify(m)).length;
    assert.deepEqual(await usageOf(a.objects, "a.objects")("alice"), {
      objects: 2,
      bytes: 2 * members({ k: "aaaa" }),
    });
    assert.deepEqual(await usageOf(b.objects, "b.objects")("alice"), {
      objects: 1,
      bytes: members({ k: "b" }),
    });
    assert.deepEqual(await usageOf(a.verbs, "a.verbs")("alice"), { verbs: 1, bytes: 5 });
    assert.deepEqual(await usageOf(b.verbs, "b.verbs")("alice"), { verbs: 2, bytes: 4 });
    const none = sqliteStore(db);
    assert.deepEqual(await usageOf(none.objects, "default.objects")("alice"), {
      objects: 0,
      bytes: 0,
    });
  });

  it("a delete in one namespace leaves the other namespace's figure alone", async () => {
    const db = freshDb();
    const a = sqliteStore(db, { namespace: "a" });
    const b = sqliteStore(db, { namespace: "b" });
    const va = (await a.objects.putObject?.("/x", obj(), null)) as string;
    await b.objects.putObject?.("/x", obj(), null);
    assert.equal(await a.objects.deleteObject?.("/x", va), true);
    assert.deepEqual(await usageOf(a.objects, "a.objects")("alice"), { objects: 0, bytes: 0 });
    assert.equal(
      ((await usageOf(b.objects, "b.objects")("alice")) as { objects: number }).objects,
      1,
    );
  });
});

for (const kind of ["sync", "async"] as const) {
  describe(`store-sql usage: signal (${kind} driver)`, () => {
    for (const member of ["objects", "verbs"] as const) {
      it(`${member}.usage with an aborted signal rejects with signal.reason and sends no statement`, async () => {
        const rec = recorder(freshDb(), kind);
        const store = sqlStore(rec.driver, sqliteDialect)[member];
        const usage = usageOf(store, member);
        const before = rec.calls.length + rec.reads.length + rec.writes.length;
        const ctl = new AbortController();
        const why = new DOMException("the request deadline passed", "TimeoutError");
        ctl.abort(why);
        let err: unknown;
        try {
          await usage("alice", { signal: ctl.signal });
        } catch (e) {
          err = e;
        }
        assert.equal(err, why);
        assert.equal(
          rec.calls.length + rec.reads.length + rec.writes.length,
          before,
          "an aborted call sends no statement at all",
        );
      });
    }
  });
}
