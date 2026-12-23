import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type Driver, postgresDialect, schema, sqliteDialect, sqlStore } from "../src/index.ts";
import { type SqliteLike, sqliteStore } from "../src/sqlite.ts";
import {
  candidatesOf,
  driverFor,
  enc,
  faulty,
  freshDb,
  install,
  MSG,
  NEWER,
  obj,
  recorder,
  verb,
} from "./helpers.ts";

const win = (v: unknown): string => {
  assert.equal(typeof v, "string", "the write wins");
  return v as string;
};
const setMeta = (db: DatabaseSync, key: string, value: number, prefix = "restact_") =>
  db.prepare(`UPDATE ${prefix}meta SET value = ? WHERE key = ?`).run(value, key);
const metaRows = (db: DatabaseSync) =>
  (db.prepare("SELECT key, value FROM restact_meta ORDER BY key").all() as never[]).map(
    (r: { key: string; value: unknown }) => [r.key, Number(r.value)],
  );
// Lone surrogates and U+0000: the text a key must never hold (ADR 0016 section 4).
const BAD_TEXT = ["a\u0000b", "a\ud800b", "\udc00", "a\ud800"];

describe("construction refuses what it would interpolate or cannot key", () => {
  for (const prefix of ["Restact_", "a-b", 'x"; drop', "", "1a", "a b", "é"]) {
    it(`prefix ${JSON.stringify(prefix)} is a TypeError and no statement runs`, () => {
      const db = freshDb();
      const rec = recorder(db);
      assert.throws(() => sqlStore(rec.driver, sqliteDialect, { prefix }), TypeError);
      assert.throws(() => schema(sqliteDialect, { prefix }), TypeError);
      assert.equal(rec.calls.length, 0, "the driver was never called");
    });
  }

  it("prefix _x1 is accepted and names the tables", () => {
    const db = freshDb({ prefix: "_x1" });
    const s = sqliteStore(db, { prefix: "_x1" });
    assert.equal(s.objects.getObject("/x"), undefined);
    const t = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as never[]
    ).map((r: { name: string }) => r.name);
    assert.ok(
      t.includes("_x1objects") && t.includes("_x1verbs") && t.includes("_x1meta"),
      t.join(),
    );
  });

  for (const pageSize of [0, -1, 10001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5"]) {
    it(`pageSize ${String(pageSize)} is a TypeError`, () => {
      assert.throws(() => sqliteStore(freshDb(), { pageSize: pageSize as never }), TypeError);
    });
  }
  for (const pageSize of [1, 10000]) {
    it(`pageSize ${pageSize} is accepted`, () => {
      assert.doesNotThrow(() => sqliteStore(freshDb(), { pageSize }));
    });
  }

  const long = "a".repeat(256);
  for (const [label, namespace] of [
    ["256 bytes", long],
    ["128 two-byte characters", "é".repeat(128)],
    ["U+0000", "a\u0000b"],
    ["a lone high surrogate", "a\ud800"],
    ["a lone low surrogate", "\udc00a"],
  ] as const) {
    it(`namespace of ${label} is a TypeError and no statement runs`, () => {
      const rec = recorder(freshDb());
      assert.throws(() => sqlStore(rec.driver, sqliteDialect, { namespace }), TypeError);
      assert.equal(rec.calls.length, 0);
    });
  }
  for (const namespace of ["", "a".repeat(255), `${"é".repeat(127)}a`, "x😀y"]) {
    it(`namespace of ${namespace.length} code units is accepted`, () => {
      const s = sqliteStore(freshDb(), { namespace });
      win(s.objects.putObject?.("/x", obj(), null) as string | false);
      assert.ok(s.objects.getObject("/x"));
    });
  }
});

describe("a path, pattern, name or owner the store cannot key is refused before any statement", () => {
  for (const bad of BAD_TEXT) {
    it(`${JSON.stringify(bad)}`, async () => {
      const db = freshDb();
      const rec = recorder(db);
      const { objects, verbs } = sqlStore(rec.driver, sqliteDialect);
      // Taken before the ops, so a store without candidates fails here and not as a refusal.
      const cand = candidatesOf(verbs);
      rec.calls.length = 0;
      const ops: [string, () => unknown][] = [
        ["getObject", () => objects.getObject(`/${bad}`)],
        ["getAccess", () => objects.getAccess?.(`/${bad}`)],
        ["putObject path", () => objects.putObject?.(`/${bad}`, obj(), null)],
        ["putObject owner", () => objects.putObject?.("/ok", obj({ owner: bad }), null)],
        ["deleteObject", () => objects.deleteObject?.(`/${bad}`, "v")],
        ["children", () => objects.children?.(`/${bad}`)],
        ["putBound path", () => verbs.putBound?.(verb(), null, { path: `/${bad}`, version: "v" })],
        ["deleteBound path", () => verbs.deleteBound?.({ path: `/${bad}`, version: "v" })],
        ["verbs.put pattern", () => verbs.put?.(verb({ pattern: `/${bad}` }), null)],
        ["verbs.put name", () => verbs.put?.(verb({ name: bad }), null)],
        ["verbs.put owner", () => verbs.put?.(verb({ owner: bad }), null)],
        ["verbs.get pattern", () => verbs.get(`/${bad}`, "noise")],
        ["verbs.get name", () => verbs.get("/animals/dogs", bad)],
        ["verbs.delete pattern", () => verbs.delete?.(`/${bad}`, "noise", "v")],
        ["verbs.delete name", () => verbs.delete?.("/animals/dogs", bad, "v")],
        ["verbs.list name", () => verbs.list(bad)],
        ["verbs.candidates name", () => cand("animals/dogs", bad)],
      ];
      for (const [what, op] of ops) {
        let refused = false;
        try {
          await op();
        } catch {
          refused = true;
        }
        assert.ok(refused, `${what} refuses`);
      }
      assert.equal(
        rec.calls.length,
        0,
        `no statement reached the driver: ${JSON.stringify(rec.calls)}`,
      );
      assert.equal(db.prepare("SELECT count(*) AS n FROM restact_objects").get()?.n, 0);
    });
  }

  it("a pair of surrogates (an emoji) is well-formed and round-trips as its own key", () => {
    const { objects, verbs } = sqliteStore(freshDb());
    win(objects.putObject?.("/😀", obj({ owner: "😀" }), null) as string | false);
    assert.equal((objects.getObject("/😀") as { owner: string }).owner, "😀");
    win(verbs.put?.(verb({ pattern: "/😀", name: "😀" }), null) as string | false);
    assert.ok(verbs.get("/😀", "😀"));
  });
});

describe("a key is exact: no collation, no wildcard, no quoting makes two keys one", () => {
  it("object paths differing by a trailing space, %, _, ' or case are distinct", () => {
    const { objects } = sqliteStore(freshDb());
    const paths = ["/k", "/k ", "/k%", "/k_", "/k'", "/K", "/k\\"];
    for (const [i, p] of paths.entries())
      win(objects.putObject?.(p, obj({ members: { i } }), null) as never);
    for (const [i, p] of paths.entries()) {
      assert.deepEqual((objects.getObject(p) as { members: unknown }).members, { i }, p);
    }
    assert.equal(objects.getObject("/k  "), undefined);
    assert.equal(objects.getObject("/k%%"), undefined);
    assert.equal(objects.getObject("/ka"), undefined, "% is not a wildcard");
    assert.equal(objects.getObject("/kb"), undefined, "_ is not a wildcard");
  });

  it("a hostile path or verb name selects nothing, and stores no more than itself", () => {
    const { objects, verbs } = sqliteStore(freshDb());
    win(objects.putObject?.("/a", obj(), null) as never);
    win(verbs.put?.(verb(), null) as never);
    assert.equal(objects.getObject("/a' OR '1'='1"), undefined);
    assert.equal(objects.getAccess?.("/a' OR '1'='1"), undefined);
    assert.deepEqual((verbs.list("x' OR '1'='1") as { items: unknown[] }).items, []);
    assert.equal(verbs.get("/animals/dogs' OR '1'='1", "noise"), undefined);
    assert.equal((verbs.list() as { items: unknown[] }).items.length, 1);
  });

  it("children of /a% does not list the children of /ab, nor /a_ those of /ab", () => {
    const { objects } = sqliteStore(freshDb());
    for (const p of ["/ab/x", "/a%/y", "/a_/z", "/p /c", "/p/c"]) {
      win(objects.putObject?.(p, obj(), null) as never);
    }
    const kids = (p: string) => (objects.children?.(p) as { items: string[] } | undefined)?.items;
    assert.deepEqual(kids("/a%"), ["/a%/y"]);
    assert.deepEqual(kids("/a_"), ["/a_/z"]);
    assert.deepEqual(kids("/ab"), ["/ab/x"]);
    assert.deepEqual(kids("/p "), ["/p /c"]);
    assert.deepEqual(kids("/p"), ["/p/c"]);
  });

  it("verb patterns and names differing by a trailing space, %, _ or ' are distinct", () => {
    const { verbs } = sqliteStore(freshDb());
    const keys = [
      ["/v", "n"],
      ["/v ", "n"],
      ["/v%", "n"],
      ["/v_", "n"],
      ["/v'", "n"],
      ["/v", "n "],
      ["/v", "n%"],
      ["/v", "n_"],
      ["/v", "N"],
    ] as const;
    for (const [pattern, name] of keys) {
      win(verbs.put?.(verb({ pattern, name, code: enc(`${pattern}|${name}`) }), null) as never);
    }
    for (const [pattern, name] of keys) {
      const r = verbs.get(pattern, name) as { code: Uint8Array } | undefined;
      assert.equal(new TextDecoder().decode(r?.code), `${pattern}|${name}`);
    }
    assert.equal((verbs.list("n") as { items: unknown[] }).items.length, 5, "list(name) is exact");
    assert.equal((verbs.list() as { items: unknown[] }).items.length, keys.length);
  });
});

describe("paging is by key and bounded by pageSize", () => {
  it("children pages hold at most pageSize and come back in leaf order", () => {
    const { objects } = sqliteStore(freshDb(), { pageSize: 2 });
    for (const l of ["e", "b", "d", "a", "c"])
      win(objects.putObject?.(`/c/${l}`, obj(), null) as never);
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const p = objects.children?.("/c", cursor) as { items: string[]; next?: string };
      pages.push(p.items);
      cursor = p.next;
    } while (cursor !== undefined && pages.length < 10);
    assert.deepEqual(pages, [["/c/a", "/c/b"], ["/c/c", "/c/d"], ["/c/e"]]);
  });

  it("verbs.list pages hold at most pageSize and no header repeats", () => {
    const { verbs } = sqliteStore(freshDb(), { pageSize: 2 });
    for (const n of ["a", "b", "c", "d", "e"]) win(verbs.put?.(verb({ name: n }), null) as never);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const p = verbs.list(undefined, cursor) as { items: { name: string }[]; next?: string };
      assert.ok(p.items.length <= 2);
      seen.push(...p.items.map((h) => h.name));
      cursor = p.next;
      pages++;
    } while (cursor !== undefined && pages < 10);
    assert.deepEqual(seen.sort(), ["a", "b", "c", "d", "e"]);
    assert.equal(pages, 3);
  });
});

describe("namespaces: tenants share a table set and never see each other", () => {
  it("each namespace reads back only its own objects, verbs and children, and cannot write another's", () => {
    const db = freshDb();
    const a = sqliteStore(db, { namespace: "a" });
    const b = sqliteStore(db, { namespace: "b" });
    const none = sqliteStore(db);
    const ver = {
      a: win(a.objects.putObject?.("/x", obj({ members: { who: "a" } }), null) as never),
      b: win(b.objects.putObject?.("/x", obj({ members: { who: "b" } }), null) as never),
    };
    assert.equal(
      (a.objects.getObject("/x") as unknown as { members: { who: string } }).members.who,
      "a",
    );
    assert.equal(
      (b.objects.getObject("/x") as unknown as { members: { who: string } }).members.who,
      "b",
    );
    assert.equal(
      none.objects.getObject("/x"),
      undefined,
      "the default namespace is a third tenant",
    );
    assert.equal((a.objects.getAccess?.("/x") as { version: string } | undefined)?.version, ver.a);

    win(a.objects.putObject?.("/p/ca", obj(), null) as never);
    win(b.objects.putObject?.("/p/cb", obj(), null) as never);
    assert.deepEqual((a.objects.children?.("/p") as { items: string[] } | undefined)?.items, [
      "/p/ca",
    ]);
    assert.deepEqual((b.objects.children?.("/p") as { items: string[] } | undefined)?.items, [
      "/p/cb",
    ]);

    // Negative: b holds a's version of /y, and still cannot replace, delete or shadow it.
    const y = win(a.objects.putObject?.("/y", obj({ members: { v: 1 } }), null) as never);
    assert.equal(b.objects.putObject?.("/y", obj({ members: { v: 2 } }), y), false);
    assert.equal(b.objects.deleteObject?.("/y", y), false);
    assert.equal(b.objects.getObject("/y"), undefined);
    assert.deepEqual((a.objects.getObject("/y") as { members: unknown }).members, { v: 1 });

    const va = win(a.verbs.put?.(verb({ code: enc("A") }), null) as never);
    win(b.verbs.put?.(verb({ code: enc("B") }), null) as never);
    const code = (s: typeof a) =>
      new TextDecoder().decode(
        (s.verbs.get("/animals/dogs", "noise") as { code: Uint8Array }).code,
      );
    assert.equal(code(a), "A");
    assert.equal(code(b), "B");
    assert.equal((a.verbs.list() as { items: unknown[] }).items.length, 1);
    assert.equal((b.verbs.list("noise") as { items: unknown[] }).items.length, 1);
    assert.equal((none.verbs.list() as { items: unknown[] }).items.length, 0);

    const onlyA = win(a.verbs.put?.(verb({ name: "solo" }), null) as never);
    assert.equal(b.verbs.delete?.("/animals/dogs", "solo", onlyA), false);
    assert.equal(b.verbs.put?.(verb({ name: "solo", code: enc("evil") }), onlyA), false);
    assert.equal(
      new TextDecoder().decode((a.verbs.get("/animals/dogs", "solo") as { code: Uint8Array }).code),
      "export default () => 'woof'",
    );
    assert.equal(b.verbs.get("/animals/dogs", "solo"), undefined);
    assert.ok(va);
  });

  it("deleteBound leaves another namespace's object and verbs at the same path", () => {
    const db = freshDb();
    const a = sqliteStore(db, { namespace: "a" });
    const b = sqliteStore(db, { namespace: "b" });
    const at = (s: typeof a) => {
      const version = win(s.objects.putObject?.("/p", obj(), null) as never);
      win(s.verbs.put?.(verb({ pattern: "p/{id}" }), null) as never);
      return { path: "/p", version };
    };
    const [ofA, ofB] = [at(a), at(b)];
    const count = (s: typeof a) => (s.verbs.list() as { items: unknown[] }).items.length;
    assert.equal(b.verbs.deleteBound?.(ofA), false, "b cannot delete at a's version");
    assert.deepEqual([count(a), count(b)], [1, 1]);
    assert.equal(b.verbs.deleteBound?.(ofB), true);
    assert.deepEqual([count(a), count(b)], [1, 0]);
    assert.ok(a.objects.getObject("/p"));
  });

  it("every statement but the meta read binds the namespace, and none interpolates it", async () => {
    const ns = "tenant-é'; DROP TABLE restact_objects; --";
    const db = freshDb();
    const rec = recorder(db);
    const { objects, verbs } = sqlStore(rec.driver, sqliteDialect, { namespace: ns });
    const v = win((await objects.putObject?.("/x", obj(), null)) as never);
    await objects.getObject("/x");
    await objects.getAccess?.("/x");
    await objects.children?.("/");
    await objects.children?.("/x");
    await objects.putObject?.("/x", obj(), v);
    await objects.deleteObject?.("/x", v);
    const vv = win((await verbs.put?.(verb(), null)) as never);
    await verbs.get("/animals/dogs", "noise");
    await verbs.list();
    await verbs.list("noise");
    await verbs.put?.(verb(), vv);
    await verbs.delete?.("/animals/dogs", "noise", vv);
    const bound = win((await objects.putObject?.("/p", obj(), null)) as never);
    const next = await verbs.putBound?.(verb({ pattern: "p" }), null, {
      path: "/p",
      version: bound,
    });
    assert.equal(typeof next, "string");
    const now = (await objects.getObject("/p"))?.version as string;
    assert.equal(await verbs.deleteBound?.({ path: "/p", version: now }), true);
    const others = rec.calls.filter((c) => !c.sql.includes("restact_meta"));
    assert.ok(others.length >= 12, `statements were recorded (${others.length})`);
    for (const c of others) {
      assert.ok(c.params.includes(ns), `binds the namespace: ${c.sql}`);
      assert.ok(!c.sql.includes("DROP"), `never interpolates it: ${c.sql}`);
    }
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'restact_objects'").get()?.n,
      1,
    );
  });
});

describe("the statements the store sends", () => {
  async function every(rec: ReturnType<typeof recorder>, store: ReturnType<typeof sqlStore>) {
    const { objects, verbs } = store;
    const v = win((await objects.putObject?.("/a/b", obj(), null)) as never);
    win((await objects.putObject?.("/a/c", obj(), null)) as never);
    await objects.putObject?.("/a/b", obj(), v);
    await objects.getObject("/a/b");
    await objects.getAccess?.("/a/b");
    // Walk with real cursors: a cursor is opaque and only valid as a store returned it.
    for (let c: string | undefined, n = 0; n < 5; n++) {
      const p = (await objects.children?.("/a", c)) as { next?: string };
      c = p.next;
      if (c === undefined) break;
    }
    await objects.children?.("/a_%");
    await objects.deleteObject?.("/a/b", v);
    win((await verbs.put?.(verb(), null)) as never);
    win((await verbs.put?.(verb({ name: "other" }), null)) as never);
    await verbs.get("/animals/dogs", "noise");
    for (const name of [undefined, "noise"]) {
      for (let c: string | undefined, n = 0; n < 5; n++) {
        const p = await verbs.list(name, c);
        c = p.next;
        if (c === undefined) break;
      }
    }
    // Paths with wildcard characters, quotes and a deep tail, named and unnamed.
    const cand = candidatesOf(verbs);
    for (const name of [undefined, "noise"]) {
      for (const path of ["", "animals", "animals/dogs/x/y", "a_%", "it's/100%"]) {
        await cand(path, name);
      }
    }
    return rec.calls;
  }

  it("none uses LIKE or GLOB, so a wildcard in a key is only a character", async () => {
    const rec = recorder(freshDb());
    const calls = await every(rec, sqlStore(rec.driver, sqliteDialect, { pageSize: 1 }));
    assert.ok(calls.length > 10, "statements were recorded");
    for (const c of calls) assert.doesNotMatch(c.sql, /\b(LIKE|GLOB)\b/i, c.sql);
  });

  it("list never selects code, and getAccess never selects members", async () => {
    const rec = recorder(freshDb());
    const { objects, verbs } = sqlStore(rec.driver, sqliteDialect);
    await objects.putObject?.("/a", obj(), null);
    await verbs.put?.(verb(), null);
    const only = async (fn: () => unknown, table: string) => {
      rec.calls.length = 0;
      await fn();
      const s = rec.calls.filter((c) => !c.sql.includes("restact_meta"));
      assert.ok(s.length > 0 && s.every((c) => c.sql.includes(table)), `reads ${table}`);
      return s;
    };
    for (const s of [
      ...(await only(() => verbs.list(), "restact_verbs")),
      ...(await only(() => verbs.list("noise"), "restact_verbs")),
    ]) {
      assert.doesNotMatch(s.sql, /\bcode\b|\*/i, `list leaves code unread: ${s.sql}`);
    }
    for (const s of await only(() => objects.getAccess?.("/a"), "restact_objects")) {
      assert.doesNotMatch(s.sql, /\bmembers\b|\*/i, `getAccess leaves members unread: ${s.sql}`);
    }
  });

  it("candidates is one statement over the verbs table, selects no code, and binds every value", async () => {
    const rec = recorder(freshDb());
    const { verbs } = sqlStore(rec.driver, sqliteDialect);
    await verbs.put?.(verb({ pattern: "animals/dogs", name: "noise" }), null);
    const cand = candidatesOf(verbs);
    for (const name of [undefined, "noise"]) {
      rec.calls.length = 0;
      await cand("animals/dogs/x", name);
      const s = rec.calls.filter((c) => !c.sql.includes("restact_meta"));
      assert.equal(s.length, 1, "one statement per call");
      const sql = s[0]?.sql ?? "";
      assert.match(sql, /restact_verbs/);
      assert.doesNotMatch(sql, /\bcode\b|\*|restact_objects|restact_artifact/i, sql);
      assert.doesNotMatch(sql, /animals|noise|dogs/, "no value is part of the text");
      assert.ok(s[0]?.params.includes("noise") || name === undefined, "the name is bound");
    }
  });

  it("children filters on parent for equality and orders by leaf", async () => {
    const rec = recorder(freshDb());
    const { objects } = sqlStore(rec.driver, sqliteDialect);
    await objects.putObject?.("/a/b", obj(), null);
    rec.calls.length = 0;
    await objects.children?.("/a");
    const s = rec.calls.filter((c) => !c.sql.includes("restact_meta"));
    assert.equal(s.length, 1, "one statement per page");
    assert.match(s[0]?.sql ?? "", /\bparent\s*=/i);
    assert.match(s[0]?.sql ?? "", /ORDER BY[^;]*\bleaf\b/i);
    assert.ok(s[0]?.params.includes("/a"), "the parent is a bound parameter");
  });
});

describe("values", () => {
  it("1 MiB of multi-byte members round-trips, in key order, with every hostile character", () => {
    const { objects } = sqliteStore(freshDb());
    const members = { b: "é".repeat(512 * 1024), a: "\u0000\ud800 '\"\\", n: [1, { z: null }] };
    win(objects.putObject?.("/big", obj({ members }), null) as never);
    const got = (objects.getObject("/big") as unknown as { members: typeof members }).members;
    assert.equal(got.b.length, members.b.length);
    assert.equal(got.b, members.b);
    assert.deepEqual(got, members);
    assert.deepEqual(Object.keys(got), ["b", "a", "n"]);
  });

  it("an owner of quotes and an injection string is stored as text", () => {
    const { objects } = sqliteStore(freshDb());
    const owner = "alice' OR '1'='1";
    win(objects.putObject?.("/o", obj({ owner, policy: { read: ["owner"] } }), null) as never);
    assert.equal((objects.getAccess?.("/o") as { owner: string } | undefined)?.owner, owner);
    win(objects.putObject?.("/n", { owner: null, members: {} }, null) as never);
    assert.equal((objects.getObject("/n") as { owner: null }).owner, null);
  });

  it("a verb record's code comes back as a plain Uint8Array of exactly its bytes, copied", () => {
    const { verbs } = sqliteStore(freshDb());
    const code = enc("export default () => 1");
    win(verbs.put?.(verb({ code }), null) as never);
    code.fill(0); // the store kept a copy
    const got = verbs.get("/animals/dogs", "noise") as { code: Uint8Array };
    assert.equal(Object.getPrototypeOf(got.code), Uint8Array.prototype);
    assert.equal(got.code.byteOffset, 0);
    assert.equal(got.code.byteLength, got.code.buffer.byteLength, "no shared pool behind it");
    assert.equal(new TextDecoder().decode(got.code), "export default () => 1");
    got.code.fill(0);
    const again = verbs.get("/animals/dogs", "noise") as { code: Uint8Array };
    assert.equal(new TextDecoder().decode(again.code), "export default () => 1");
  });

  it("a verb record's unknown field reads back with it, and no field replaces a column", () => {
    const { verbs } = sqliteStore(freshDb());
    win(
      verbs.put?.(
        verb({
          componentSha256: "abc",
          artifactHashes: [
            { pin: "p2", sha256: "d" },
            { pin: "p1", sha256: "e" },
          ],
          policy: { read: ["public"] },
        }),
        null,
      ) as never,
    );
    const got = verbs.get("/animals/dogs", "noise") as Record<string, unknown>;
    assert.equal(got.componentSha256, "abc");
    assert.deepEqual(got.artifactHashes, [
      { pin: "p2", sha256: "d" },
      { pin: "p1", sha256: "e" },
    ]);
    assert.equal(got.owner, "alice");
    assert.deepEqual(got.policy, { read: ["public"] });
  });
});

describe("timestamps", () => {
  it("created_at and updated_at are set on create, a replace moves updated_at only, a lost one moves nothing", () => {
    const db = freshDb();
    let t = 1000;
    const { objects, verbs } = sqliteStore(db, { now: () => t });
    const times = (table: string) =>
      db.prepare(`SELECT created_at, updated_at FROM restact_${table}`).get() as {
        created_at: number;
        updated_at: number;
      };
    const o = win(objects.putObject?.("/x", obj(), null) as never);
    const v = win(verbs.put?.(verb(), null) as never);
    assert.deepEqual({ ...times("objects") }, { created_at: 1000, updated_at: 1000 });
    assert.deepEqual({ ...times("verbs") }, { created_at: 1000, updated_at: 1000 });
    t = 2000;
    win(objects.putObject?.("/x", obj({ members: { n: 1 } }), o) as never);
    win(verbs.put?.(verb(), v) as never);
    assert.deepEqual({ ...times("objects") }, { created_at: 1000, updated_at: 2000 });
    assert.deepEqual({ ...times("verbs") }, { created_at: 1000, updated_at: 2000 });
    t = 3000;
    assert.equal(objects.putObject?.("/x", obj(), o), false, "stale version");
    assert.equal(verbs.put?.(verb(), v), false, "stale version");
    assert.deepEqual({ ...times("objects") }, { created_at: 1000, updated_at: 2000 });
    assert.deepEqual({ ...times("verbs") }, { created_at: 1000, updated_at: 2000 });
  });
});

describe("a write wins or loses by the rows it changed, and nothing else", () => {
  // node:sqlite reports a bigint when the host opened the database with readBigInts.
  const bigint = (db: DatabaseSync): SqliteLike => ({
    prepare(sql) {
      const st = db.prepare(sql);
      return {
        all: (...p) => st.all(...(p as never[])),
        run: (...p) => ({ changes: BigInt(st.run(...(p as never[])).changes) }),
      };
    },
  });

  it("changes of 1n is a win and 0n a loss, for objects and verbs", () => {
    const { objects, verbs } = sqliteStore(bigint(freshDb({ schema: false })));
    const v = win(objects.putObject?.("/x", obj(), null) as never);
    assert.equal(
      objects.putObject?.("/x", obj(), null),
      false,
      "create over an existing key loses",
    );
    const v2 = win(objects.putObject?.("/x", obj(), v) as never);
    assert.notEqual(v2, v);
    assert.equal(objects.putObject?.("/x", obj(), v), false, "a stale replace loses");
    assert.equal(objects.deleteObject?.("/x", v), false);
    assert.equal(objects.deleteObject?.("/x", v2), true);
    assert.equal(objects.deleteObject?.("/x", v2), false);
    const w = win(verbs.put?.(verb(), null) as never);
    assert.equal(verbs.put?.(verb(), null), false);
    assert.equal(verbs.delete?.("/animals/dogs", "noise", w), true);
  });
});

describe("the shared definition runs over a sync and an async driver", () => {
  it("sqliteStore reports sync, conditional atomicity, and every call returns a value, not a promise", () => {
    const { objects, verbs } = sqliteStore(freshDb());
    assert.equal(objects.sync, true);
    assert.equal(verbs.sync, true);
    assert.equal(objects.atomicConditional, true);
    assert.equal(verbs.atomicConditional, true);
    assert.equal(objects.consistency, "conditional");
    const results: unknown[] = [];
    const v = objects.putObject?.("/a/b", obj(), null);
    results.push(
      v,
      objects.getObject("/a/b"),
      objects.getAccess?.("/a/b"),
      objects.children?.("/a"),
    );
    results.push(
      objects.putObject?.("/a/b", obj(), v as string),
      objects.deleteObject?.("/a/b", "nope"),
    );
    const w = verbs.put?.(verb(), null);
    results.push(w, verbs.get("/animals/dogs", "noise"), verbs.list(), verbs.list("noise"));
    results.push(
      verbs.put?.(verb(), w as string),
      verbs.delete?.("/animals/dogs", "noise", "nope"),
    );
    assert.equal(results.length, 12);
    for (const r of results) {
      assert.ok(
        !(r instanceof Promise) && typeof (r as { then?: unknown })?.then !== "function",
        "not a promise",
      );
    }
  });

  it("an async driver gives the same answers, as promises, and does not claim sync", async () => {
    const db = freshDb();
    const { objects, verbs } = sqlStore(driverFor(db, "async"), sqliteDialect);
    assert.equal(objects.sync, undefined);
    assert.equal(verbs.sync, undefined);
    assert.equal(objects.atomicConditional, true);
    const v = win(await objects.putObject?.("/a/b", obj({ members: { n: 1 } }), null));
    assert.equal(await objects.putObject?.("/a/b", obj(), null), false);
    assert.deepEqual(((await objects.getObject("/a/b")) as { members: unknown }).members, { n: 1 });
    assert.deepEqual((await objects.children?.("/a"))?.items, ["/a/b"]);
    assert.equal(await objects.deleteObject?.("/a/b", v), true);
    const w = win(await verbs.put?.(verb(), null));
    assert.equal((await verbs.list()).items.length, 1);
    assert.equal(await verbs.delete?.("/animals/dogs", "noise", w), true);
  });
});

describe("schema", () => {
  it("is idempotent, leaves two meta rows (schema 3, compat 1), and keeps data", () => {
    const db = freshDb();
    const first = sqliteStore(db);
    win(first.objects.putObject?.("/keep", obj({ members: { k: 1 } }), null) as never);
    install(db);
    install(db);
    assert.deepEqual(metaRows(db), [
      ["compat", 1],
      ["schema", 3],
    ]);
    const again = sqliteStore(db); // runs the schema a third time on a used database
    assert.deepEqual((again.objects.getObject("/keep") as { members: unknown }).members, { k: 1 });
    assert.deepEqual(metaRows(db), [
      ["compat", 1],
      ["schema", 3],
    ]);
  });

  it("indexes the objects table over ns, parent, leaf", () => {
    const db = freshDb();
    const cols = (db.prepare("PRAGMA index_list(restact_objects)").all() as never[]).map(
      (i: { name: string }) =>
        (db.prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`).all() as never[]).map(
          (c: { name: string }) => c.name,
        ),
    );
    assert.ok(
      cols.some((c) => c.join() === "ns,parent,leaf"),
      JSON.stringify(cols),
    );
    const info = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as never[]).map((c: { name: string }) => c.name);
    for (const c of [
      "ns",
      "path",
      "parent",
      "leaf",
      "owner",
      "policy",
      "members",
      "version",
      "created_at",
      "updated_at",
    ]) {
      assert.ok(info("restact_objects").includes(c), `objects.${c}`);
    }
    for (const c of [
      "ns",
      "name",
      "pattern",
      "owner",
      "policy",
      "declarations",
      "lang",
      "code",
      "extra",
      "version",
      "created_at",
      "updated_at",
    ]) {
      assert.ok(info("restact_verbs").includes(c), `verbs.${c}`);
    }
  });

  it("indexes the verbs table over ns, pattern, name, in an index named for the prefix", () => {
    const db = freshDb();
    const idx = () =>
      (db.prepare("PRAGMA index_list(restact_verbs)").all() as never[]).map(
        (i: { name: string }) => ({
          name: i.name,
          cols: (db.prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`).all() as never[]).map(
            (c: { name: string }) => c.name,
          ),
        }),
      );
    const found = idx().filter((i) => i.name === "restact_verbs_pattern");
    assert.equal(found.length, 1, JSON.stringify(idx()));
    assert.deepEqual(found[0]?.cols, ["ns", "pattern", "name"]);
    // Running the schema again, as a host's migration may, adds no second index and changes nothing.
    install(db);
    install(db);
    sqliteStore(db);
    assert.deepEqual(
      idx()
        .filter((i) => i.cols.join() === "ns,pattern,name")
        .map((i) => i.name),
      ["restact_verbs_pattern"],
    );
  });

  it("the index statement is in the exported schema for both dialects, safe to run again", () => {
    for (const d of [sqliteDialect, postgresDialect]) {
      const stmts = schema(d, { prefix: "t_" }).map((s) => s.replace(/\s+/g, " "));
      assert.ok(
        stmts.includes("CREATE INDEX IF NOT EXISTS t_verbs_pattern ON t_verbs (ns, pattern, name)"),
        stmts.join("\n"),
      );
    }
  });

  it("every index name stays under Postgres's 63-byte identifier limit at the longest prefix", () => {
    const prefix = "a".repeat(32);
    for (const d of [sqliteDialect, postgresDialect]) {
      const names = schema(d, { prefix })
        .map((s) => /CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(s)?.[1])
        .filter((n): n is string => n !== undefined);
      assert.ok(names.includes(`${prefix}verbs_pattern`), names.join());
      for (const n of names) assert.ok(new TextEncoder().encode(n).length < 63, n);
    }
  });

  it("a custom prefix names every table it creates", () => {
    const db = freshDb({ prefix: "t_", schema: true });
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as never[]
    ).map((r: { name: string }) => r.name);
    assert.ok(names.length >= 3);
    assert.ok(
      names.every((n) => n.startsWith("t_")),
      names.join(),
    );
  });
});

describe("the schema check", () => {
  // The build writes schema 3, so a database a later release marked compat 3 is still this build's to use.
  it("schema 3 with compat 3 runs", async () => {
    const db = freshDb();
    setMeta(db, "schema", 3);
    setMeta(db, "compat", 3);
    const { objects } = sqlStore(driverFor(db), sqliteDialect);
    win(objects.putObject?.("/x", obj(), null) as never);
    const asy = sqlStore(driverFor(db, "async"), sqliteDialect);
    assert.ok(await asy.objects.getObject("/x"));
  });

  it("names schema 3 as this build's when a database needs a newer one", () => {
    const db = freshDb();
    setMeta(db, "schema", 4);
    setMeta(db, "compat", 4);
    assert.throws(() => sqlStore(driverFor(db), sqliteDialect), {
      message: /need schema 4 or newer and this build is schema 3; upgrade/,
    });
  });

  it("schema 3 with compat 1 runs", async () => {
    const db = freshDb();
    setMeta(db, "schema", 3);
    const { objects } = sqlStore(driverFor(db), sqliteDialect);
    win(objects.putObject?.("/x", obj(), null) as never);
    const asy = sqlStore(driverFor(db, "async"), sqliteDialect);
    assert.ok(await asy.objects.getObject("/x"));
  });

  for (const [label, schemaV, compatV, message] of [
    ["compat 4", 4, 4, NEWER(4)],
    ["schema 1 with compat 1", 1, 1, MSG()],
    ["schema 2 with compat 1", 2, 1, MSG()],
    ["compat 7", 9, 7, NEWER(7)],
    ["schema 0", 0, 0, MSG()],
  ] as const) {
    it(`${label}: a sync driver throws at construction`, () => {
      const db = freshDb();
      setMeta(db, "schema", schemaV);
      setMeta(db, "compat", compatV);
      assert.throws(() => sqlStore(driverFor(db), sqliteDialect), { message });
    });
  }

  it("compat 4 under a custom prefix names that prefix and the compat value", async () => {
    const db = freshDb({ prefix: "t_" });
    setMeta(db, "schema", 4, "t_");
    setMeta(db, "compat", 4, "t_");
    assert.throws(() => sqlStore(driverFor(db), sqliteDialect, { prefix: "t_" }), {
      message: NEWER(4, "t_"),
    });
    const { objects } = sqlStore(driverFor(db, "async"), sqliteDialect, { prefix: "t_" });
    await assert.rejects(async () => objects.getObject("/x"), { message: NEWER(4, "t_") });
  });

  it("compat 4: an async driver rejects the first call, again on the next, then works once the row is 1", async () => {
    const db = freshDb();
    setMeta(db, "schema", 4);
    setMeta(db, "compat", 4);
    const { objects, verbs } = sqlStore(driverFor(db, "async"), sqliteDialect);
    await assert.rejects(async () => objects.getObject("/x"), { message: NEWER(4) });
    await assert.rejects(
      async () => verbs.list(),
      { message: NEWER(4) },
      "a failure is not memoized",
    );
    setMeta(db, "compat", 1);
    assert.equal(await objects.getObject("/x"), undefined);
    win(await objects.putObject?.("/x", obj(), null));
    assert.ok(await objects.getObject("/x"));
  });

  it("an async driver checks once: a pass is kept", async () => {
    const db = freshDb();
    const rec = recorder(db, "async");
    const { objects } = sqlStore(rec.driver, sqliteDialect);
    await objects.getObject("/x");
    await objects.getObject("/y");
    await objects.getObject("/z");
    assert.equal(rec.calls.filter((c) => c.sql.includes("restact_meta")).length, 1);
  });

  describe("missing tables reject, and are never an absent object or verb", () => {
    for (const prefix of ["restact_", "t_"]) {
      it(`sync driver, prefix ${prefix}: construction throws the schema error`, () => {
        const db = freshDb({ schema: false });
        assert.throws(() => sqlStore(driverFor(db), sqliteDialect, { prefix }), {
          message: MSG(prefix),
        });
      });

      it(`async driver, prefix ${prefix}: every call rejects the schema error`, async () => {
        const calls: [string, (s: ReturnType<typeof sqlStore>) => unknown][] = [
          ["getObject", (s) => s.objects.getObject("/x")],
          ["getAccess", (s) => s.objects.getAccess?.("/x")],
          ["children", (s) => s.objects.children?.("/x")],
          ["putObject", (s) => s.objects.putObject?.("/x", obj(), null)],
          ["deleteObject", (s) => s.objects.deleteObject?.("/x", "v")],
          ["verbs.get", (s) => s.verbs.get("/p", "n")],
          ["verbs.list", (s) => s.verbs.list()],
          ["verbs.put", (s) => s.verbs.put?.(verb(), null)],
          ["verbs.delete", (s) => s.verbs.delete?.("/p", "n", "v")],
        ];
        for (const [what, call] of calls) {
          const db = freshDb({ schema: false });
          let rejected: unknown;
          try {
            await call(sqlStore(driverFor(db, "async"), sqliteDialect, { prefix }));
          } catch (e) {
            rejected = e;
          }
          assert.equal((rejected as Error | undefined)?.message, MSG(prefix), what);
        }
      });
    }

    it("a database whose tables were dropped under a built store still rejects, not undefined", async () => {
      const db = freshDb();
      const { objects } = sqlStore(driverFor(db, "async"), sqliteDialect);
      win(await objects.putObject?.("/x", obj(), null));
      db.exec("DROP TABLE restact_objects");
      await assert.rejects(async () => objects.getObject("/x"));
    });
  });
});

describe("a driver error propagates and is not read as a loss or an absence", () => {
  it("a failing run rejects the write", async () => {
    const db = freshDb();
    const inner = driverFor(db, "async");
    const failing: Driver = {
      all: inner.all,
      run: (s, p) =>
        /^\s*(INSERT|UPDATE|DELETE)/i.test(s) && !s.includes("restact_meta")
          ? Promise.reject(new Error("db down"))
          : inner.run(s, p),
    };
    const { objects } = sqlStore(failing, sqliteDialect);
    await assert.rejects(async () => objects.putObject?.("/x", obj(), null), {
      message: "db down",
    });
  });
});

describe("the schema check refuses a meta row it cannot read as a number", () => {
  // A driver that answers the meta read with these rows, so values a typed column would never hold can be tried.
  const metaDriver = (rows: Record<string, unknown>[], kind: "sync" | "async"): Driver => ({
    ...(kind === "sync" ? { sync: true as const } : {}),
    all: (sql) => {
      const out = sql.includes("restact_meta") ? rows : [];
      return kind === "sync" ? out : Promise.resolve(out);
    },
    run: () => (kind === "sync" ? 1 : Promise.resolve(1)),
  });
  const bad: [string, unknown][] = [
    ["missing", undefined],
    ["NULL", null],
    ["empty", ""],
    ["non-numeric", "abc"],
  ];
  for (const row of ["compat", "schema"]) {
    for (const [label, value] of bad) {
      const rows = [
        { key: row === "schema" ? "compat" : "schema", value: 1 },
        ...(value === undefined ? [] : [{ key: row, value }]),
      ];
      it(`${row} ${label}: sync throws at construction`, () => {
        assert.throws(() => sqlStore(metaDriver(rows, "sync"), sqliteDialect), { message: MSG() });
      });
      it(`${row} ${label}: async rejects the first call`, async () => {
        const { objects } = sqlStore(metaDriver(rows, "async"), sqliteDialect);
        await assert.rejects(async () => objects.getObject("/x"), { message: MSG() });
      });
    }
  }

  it("a failed meta read is the schema error, with the driver's error as its cause", async () => {
    const boom = new Error("connection reset");
    const failing = (kind: "sync" | "async"): Driver => ({
      ...(kind === "sync" ? { sync: true as const } : {}),
      all: () => {
        if (kind === "sync") throw boom;
        return Promise.reject(boom);
      },
      run: () => 1,
    });
    let thrown: unknown;
    try {
      sqlStore(failing("sync"), sqliteDialect);
    } catch (e) {
      thrown = e;
    }
    assert.equal((thrown as Error).message, MSG());
    assert.equal((thrown as Error).cause, boom);
    const { objects } = sqlStore(failing("async"), sqliteDialect);
    await assert.rejects(
      async () => objects.getObject("/x"),
      (e: Error) => e.message === MSG() && e.cause === boom,
    );
  });
});

describe("a verb's code from the driver", () => {
  // Rewrites the `code` of every row the verbs read returns, as another driver's BLOB shape would.
  const withCode = (db: DatabaseSync, code: unknown): Driver => {
    const inner = driverFor(db);
    return {
      ...inner,
      all: (sql, p) => {
        const rows = inner.all(sql, p) as Record<string, unknown>[];
        return rows.map((r) => ("code" in r ? { ...r, code } : r));
      },
    };
  };
  const seed = () => {
    const db = freshDb();
    win(sqliteStore(db).verbs.put?.(verb({ code: enc("abc") }), null));
    return db;
  };

  for (const [label, code] of [
    ["a string", "abc"],
    ["null", null],
    ["a number", 5],
    ["an object", {}],
  ] as const) {
    it(`${label} makes get throw or reject, never empty code`, async () => {
      const { verbs } = sqlStore(withCode(seed(), code), sqliteDialect);
      let got: unknown = "returned";
      try {
        got = await verbs.get("/animals/dogs", "noise");
      } catch {
        got = "refused";
      }
      assert.equal(got, "refused", `get returned ${JSON.stringify(got)}`);
    });
  }

  for (const [label, code] of [
    ["an ArrayBuffer", enc("abc").buffer],
    ["an array of numbers", [97, 98, 99]],
    ["a Buffer", Buffer.from("abc")],
  ] as const) {
    it(`${label} reads back as the same bytes in a plain Uint8Array`, async () => {
      const { verbs } = sqlStore(withCode(seed(), code), sqliteDialect);
      const got = (await verbs.get("/animals/dogs", "noise")) as { code: Uint8Array };
      assert.equal(Object.getPrototypeOf(got.code), Uint8Array.prototype);
      assert.equal(new TextDecoder().decode(got.code), "abc");
    });
  }
});

describe("prefix length", () => {
  it("33 bytes that match the pattern is a TypeError from sqlStore and schema", () => {
    const prefix = "a".repeat(33);
    assert.throws(() => sqlStore(driverFor(freshDb()), sqliteDialect, { prefix }), TypeError);
    assert.throws(() => schema(sqliteDialect, { prefix }), TypeError);
  });
  it("32 bytes works", () => {
    const prefix = "a".repeat(32);
    const db = freshDb({ prefix });
    const s = sqliteStore(db, { prefix });
    win(s.objects.putObject?.("/x", obj(), null));
    assert.ok(s.objects.getObject("/x"));
  });
});

describe("a cursor is checked like a key", () => {
  const fresh = () => {
    const db = freshDb();
    const rec = recorder(db);
    const s = sqlStore(rec.driver, sqliteDialect);
    rec.calls.length = 0;
    return { rec, ...s };
  };
  for (const cursor of ["not json", "{}", "[1,2]", "[]", '["a"]', '["a","b","c"]', "null", '"x"']) {
    it(`verbs.list refuses the cursor ${JSON.stringify(cursor)} as a malformed cursor`, () => {
      const { rec, verbs } = fresh();
      assert.throws(() => verbs.list(undefined, cursor), {
        name: "TypeError",
        message: "@restact/store-sql: malformed cursor",
      });
      assert.equal(rec.calls.length, 0, "no statement was sent");
    });
  }
  for (const bad of BAD_TEXT) {
    it(`verbs.list refuses a well-formed cursor holding ${JSON.stringify(bad)}`, () => {
      for (const c of [JSON.stringify([bad, "/p"]), JSON.stringify(["n", bad])]) {
        const { rec, verbs } = fresh();
        assert.throws(() => verbs.list(undefined, c), TypeError);
        assert.equal(rec.calls.length, 0, "no statement was sent");
      }
    });
    it(`objects.children refuses a cursor holding ${JSON.stringify(bad)}`, () => {
      const { rec, objects } = fresh();
      assert.throws(() => objects.children?.("/x", bad), TypeError);
      assert.equal(rec.calls.length, 0, "no statement was sent");
    });
  }
});

describe("an object path must start with a slash", () => {
  for (const path of ["abc", "", "a/b"]) {
    it(`${JSON.stringify(path)} is a TypeError on every object operation, and no statement runs`, () => {
      const db = freshDb();
      const rec = recorder(db);
      const { objects, verbs } = sqlStore(rec.driver, sqliteDialect);
      rec.calls.length = 0;
      const anchor = { path, version: "v" };
      const ops: [string, () => unknown][] = [
        ["putBound", () => verbs.putBound?.(verb(), null, anchor)],
        ["deleteBound", () => verbs.deleteBound?.(anchor)],
        ["putObject", () => objects.putObject?.(path, obj(), null)],
        ["getObject", () => objects.getObject(path)],
        ["getAccess", () => objects.getAccess?.(path)],
        ["deleteObject", () => objects.deleteObject?.(path, "v")],
        ["children", () => objects.children?.(path)],
      ];
      for (const [what, op] of ops) assert.throws(op, TypeError, what);
      assert.equal(rec.calls.length, 0, "no statement was sent");
    });
  }
  it("the root path '/' still answers children (the existing tests and the core use it)", () => {
    const { objects } = sqliteStore(freshDb());
    assert.deepEqual(objects.children?.("/"), { items: [] });
  });
});

// Only a conditional write may call a failure a lost race, and only when the driver says so (`lostRace`).
describe("lostRace: the driver decides, for conditional writes only", () => {
  const X = Object.assign(new Error("x"), { code: "X" });
  const Y = Object.assign(new Error("y"), { code: "Y" });
  const isX = (e: unknown) => (e as { code?: string }).code === "X";
  const writeSql = (sql: string) =>
    /^(INSERT INTO|UPDATE|DELETE FROM) restact_(objects|verbs) /.test(sql);
  const readSql = (sql: string) => sql.startsWith("SELECT") && !sql.includes("restact_meta");

  type S = ReturnType<typeof sqlStore>;
  // Each write answers `false` when it loses, as the memory store does.
  const writes: [string, (s: S, v: string, vv: string) => unknown][] = [
    ["object create", (s) => s.objects.putObject?.("/new", obj(), null)],
    ["object replace", (s, v) => s.objects.putObject?.("/a", obj(), v)],
    ["object delete", (s, v) => s.objects.deleteObject?.("/a", v)],
    ["verb create", (s) => s.verbs.put?.(verb({ name: "new" }), null)],
    ["verb replace", (s, _v, vv) => s.verbs.put?.(verb(), vv)],
    ["verb delete", (s, _v, vv) => s.verbs.delete?.("/animals/dogs", "noise", vv)],
  ];
  const reads: [string, (s: S) => unknown][] = [
    ["getObject", (s) => s.objects.getObject("/a")],
    ["getAccess", (s) => s.objects.getAccess?.("/a")],
    ["children", (s) => s.objects.children?.("/")],
    ["verbs.list", (s) => s.verbs.list()],
    ["verbs.get", (s) => s.verbs.get("/animals/dogs", "noise")],
    ["artifacts.get", (s) => s.artifacts.get("k")],
  ];
  const seeded = () => {
    const db = freshDb();
    const s = sqliteStore(db);
    const v = win(s.objects.putObject?.("/a", obj(), null) as never);
    const vv = win(s.verbs.put?.(verb(), null) as never);
    s.artifacts.put("k", new Uint8Array([1, 2, 3]));
    return { db, v, vv };
  };

  for (const kind of ["sync", "async"] as const) {
    describe(`${kind} driver`, () => {
      for (const [label, op] of writes) {
        it(`${label}: a failure lostRace accepts is a lost race`, async () => {
          const { db, v, vv } = seeded();
          const f = faulty(db, kind, writeSql, X, isX);
          assert.equal(await (async () => op(sqlStore(f.driver, sqliteDialect), v, vv))(), false);
          assert.deepEqual(f.seen, [X], "lostRace was asked about the thrown error");
          assert.equal(f.state.fired, 1);
        });

        it(`${label}: a failure lostRace refuses propagates unchanged`, async () => {
          const { db, v, vv } = seeded();
          const f = faulty(db, kind, writeSql, Y, isX);
          await assert.rejects(
            async () => op(sqlStore(f.driver, sqliteDialect), v, vv),
            (e) => e === Y,
          );
          assert.deepEqual(f.seen, [Y]);
        });

        it(`${label}: with no lostRace every failure propagates`, async () => {
          const { db, v, vv } = seeded();
          const f = faulty(db, kind, writeSql, X);
          await assert.rejects(
            async () => op(sqlStore(f.driver, sqliteDialect), v, vv),
            (e) => e === X,
          );
          assert.equal(f.state.fired, 1);
        });
      }

      for (const [label, op] of reads) {
        it(`${label}: a read failure propagates and lostRace is not asked`, async () => {
          const { db } = seeded();
          const f = faulty(db, kind, readSql, X, () => true);
          await assert.rejects(
            async () => op(sqlStore(f.driver, sqliteDialect)),
            (e) => e === X,
          );
          assert.deepEqual(f.seen, []);
          assert.equal(f.state.fired, 1);
        });
      }
    });
  }
});
