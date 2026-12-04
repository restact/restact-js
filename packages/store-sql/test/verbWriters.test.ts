// #396: the writers (codeBy, declBy) live in the row's `extra` JSON. A header reads each only when it is a string,
// and a row an older build wrote (no writers) reads none, so the core's ownedByCaller fails closed.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { candidatesOf, freshDb, recorder, verb } from "./helpers.ts";

type Writers = { codeBy?: unknown; declBy?: unknown };
const writers = (h: unknown): Writers => {
  const { codeBy, declBy } = (h ?? {}) as Writers;
  return { codeBy, declBy };
};

async function boot(extra: unknown) {
  const db: DatabaseSync = freshDb();
  const s = sqlStore(recorder(db).driver, sqliteDialect);
  const v = await s.verbs.put?.(verb({ pattern: "animals/dogs" }), null);
  assert.equal(typeof v, "string", "the put wins");
  const hit = db
    .prepare("UPDATE restact_verbs SET extra = ? WHERE name = 'noise'")
    .run(JSON.stringify(extra));
  assert.equal(
    Number(hit.changes),
    1,
    "the row's extra was rewritten, so the test reads what it wrote",
  );
  const lists = async () => ({
    list: (await s.verbs.list()).items[0],
    candidates: (await candidatesOf(s.verbs)("animals/dogs/fido", "noise"))[0],
    get: await s.verbs.get("animals/dogs", "noise"),
  });
  return { s, lists };
}

describe("sqlStore verb headers: writers in extra (#396)", () => {
  it("list and candidates carry codeBy and declBy when each is a string", async () => {
    const { lists } = await boot({ codeBy: "bob", declBy: "carol" });
    const got = await lists();
    assert.deepEqual(writers(got.list), { codeBy: "bob", declBy: "carol" }, "list");
    assert.deepEqual(writers(got.candidates), { codeBy: "bob", declBy: "carol" }, "candidates");
  });

  it("a row whose extra lacks writers (an older build) reads none", async () => {
    const { lists } = await boot({});
    const got = await lists();
    assert.ok(got.list, "the row is listed");
    assert.ok(got.candidates, "the row is a candidate");
    assert.deepEqual(writers(got.list), { codeBy: undefined, declBy: undefined });
    assert.deepEqual(writers(got.candidates), { codeBy: undefined, declBy: undefined });
  });

  it("a row whose extra holds non-string writers reads none, and one string writer is kept alone", async () => {
    for (const bad of [
      { codeBy: 5, declBy: { x: 1 } },
      { codeBy: null, declBy: ["alice"] },
      { codeBy: true, declBy: "carol" },
    ]) {
      const { lists } = await boot(bad);
      const got = await lists();
      const want = {
        codeBy: undefined,
        declBy: typeof bad.declBy === "string" ? bad.declBy : undefined,
      };
      assert.deepEqual(writers(got.list), want, `list ${JSON.stringify(bad)}`);
      assert.deepEqual(writers(got.candidates), want, `candidates ${JSON.stringify(bad)}`);
      // get must match the headers: the core writes get's record back on every policy write
      assert.ok(got.get, "get finds the row");
      assert.deepEqual(writers(got.get), want, `get ${JSON.stringify(bad)}`);
    }
  });
});

describe("sqlStore verb headers: unparseable extra (#396)", () => {
  // One corrupt row must not take down the namespace's listing or a candidates lookup.
  async function corrupt() {
    const db: DatabaseSync = freshDb();
    const s = sqlStore(recorder(db).driver, sqliteDialect);
    for (const name of ["noise", "other"]) {
      const v = await s.verbs.put?.(verb({ pattern: "animals/dogs", name }), null);
      assert.equal(typeof v, "string", "the put wins");
    }
    const hit = db
      .prepare("UPDATE restact_verbs SET extra = ? WHERE name = 'noise'")
      .run("{not json");
    assert.equal(Number(hit.changes), 1, "the corruption landed, so the test reads what it wrote");
    return s;
  }

  it("list still answers, and the corrupt row reads no writers", async () => {
    const s = await corrupt();
    const items = (await s.verbs.list()).items;
    assert.deepEqual(items.map((i) => i.name).sort(), ["noise", "other"]);
    const bad = items.find((i) => i.name === "noise");
    assert.deepEqual(writers(bad), { codeBy: undefined, declBy: undefined });
  });

  it("candidates still answers, and the corrupt row reads no writers", async () => {
    const s = await corrupt();
    const got = await candidatesOf(s.verbs)("animals/dogs/fido", "noise");
    assert.equal(got.length, 1, "the corrupt row is still a candidate");
    assert.deepEqual(writers(got[0]), { codeBy: undefined, declBy: undefined });
  });
});
