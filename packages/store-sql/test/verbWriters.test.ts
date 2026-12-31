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

  it("anchored still answers, and the corrupt row reads no writers", async () => {
    const s = await corrupt();
    const items = (await s.verbs.anchored?.("animals/dogs"))?.items ?? [];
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

// Runs `fn` and counts the JSON.parse calls that got exactly `text`.
async function parsesOf(text: string, fn: () => Promise<void>): Promise<number> {
  const real = JSON.parse;
  let n = 0;
  JSON.parse = ((...a: Parameters<typeof real>) => {
    if (a[0] === text) n++;
    return real(...a);
  }) as typeof real;
  try {
    await fn();
  } finally {
    JSON.parse = real;
  }
  return n;
}

describe("sqlStore verbs.get: extra", () => {
  // The verb, with `extra` and any other column written as text.
  async function row(set: Record<string, string | null>) {
    const db: DatabaseSync = freshDb();
    const s = sqlStore(recorder(db).driver, sqliteDialect);
    await s.verbs.put?.(verb({ pattern: "animals/dogs" }), null);
    for (const [col, v] of Object.entries(set)) {
      const hit = db.prepare(`UPDATE restact_verbs SET ${col} = ? WHERE name = 'noise'`).run(v);
      assert.equal(Number(hit.changes), 1, `${col} was rewritten`);
    }
    return s;
  }

  it("is parsed once for each full read", async () => {
    const extra = JSON.stringify({
      codeBy: "bob",
      declBy: "carol",
      codeFullAuthority: true,
      mark: 1,
    });
    const s = await row({ extra });
    const n = await parsesOf(extra, async () => {
      for (let i = 0; i < 100; i++) {
        const got = (await s.verbs.get("animals/dogs", "noise")) as unknown as Record<
          string,
          unknown
        >;
        assert.equal(got.mark, 1);
        assert.equal(got.codeBy, "bob");
        assert.equal(got.declBy, "carol");
        assert.equal(got.codeFullAuthority, true);
      }
    });
    assert.equal(n, 100);
  });

  it("keeps custom members, never replaces a column, and drops writers of the wrong type", async () => {
    const policy = '{"read":["owner"]}';
    const clean = await (await row({ extra: "{}", policy })).verbs.get("animals/dogs", "noise");
    const clash = { pattern: "x", name: "y", owner: "mallory", version: "0", lang: "z", code: "c" };
    const s = await row({
      policy,
      extra: JSON.stringify({
        ...clash,
        policy: { read: ["public"] },
        declarations: { kind: "function" },
        codeBy: 5,
        declBy: null,
        codeFullAuthority: "true",
        custom: { a: [1] },
      }),
    });
    const got = (await s.verbs.get("animals/dogs", "noise")) as unknown as Record<string, unknown>;
    for (const m of ["codeBy", "declBy", "codeFullAuthority"]) assert.equal(m in got, false, m);
    const { custom, ...rest } = got;
    assert.deepEqual(custom, { a: [1] });
    const { version: v1, ...was } = clean as unknown as Record<string, unknown>;
    const { version: v2, ...now } = rest;
    assert.equal(typeof v1, "string");
    assert.notEqual(v2, "0");
    assert.deepEqual(now, was);
  });

  it("reads a null extra, in SQL or in JSON, as no members", async () => {
    const plain = await (await row({ extra: "{}" })).verbs.get("animals/dogs", "noise");
    const members = Object.keys(plain as object).sort();
    const db: DatabaseSync = freshDb();
    const { driver } = recorder(db);
    await sqlStore(driver, sqliteDialect).verbs.put?.(verb({ pattern: "animals/dogs" }), null);
    for (const extra of [null, "null"]) {
      // The column is NOT NULL, so the driver supplies the value.
      const s = sqlStore(
        {
          ...driver,
          all: (q, p) =>
            (driver.all(q, p) as Record<string, unknown>[]).map((r) =>
              "extra" in r ? { ...r, extra } : r,
            ),
        } as typeof driver,
        sqliteDialect,
      );
      const got = await s.verbs.get("animals/dogs", "noise");
      assert.deepEqual(Object.keys(got as object).sort(), members, String(extra));
      assert.equal((await s.verbs.list()).items.length, 1);
    }
  });

  it("fails on an unparseable extra, before it reads the declarations", async () => {
    const s = await row({ extra: "{bad extra", declarations: "[bad declarations" });
    const want = (() => {
      try {
        return JSON.parse("{bad extra");
      } catch (e) {
        return (e as Error).message;
      }
    })();
    await assert.rejects(
      async () => s.verbs.get("animals/dogs", "noise"),
      (e: Error) => e instanceof SyntaxError && e.message === want,
    );
  });
});
