import assert from "node:assert/strict";
import type { ObjectStore } from "../index.ts";
import type { TestApi } from "./index.ts";
import { objectBytes, objectUsage } from "./usage.ts";

type Factory = () => ObjectStore | Promise<ObjectStore>;
const body = (owner: string | null, n = 0) => ({ owner, members: { n } });

// Runs against any ObjectStore so a host's store (#6) is held to the same contract. `children` is optional on the
// interface, so its cases return early on a store without it.
// `opts.guard` opts in to foreignBelow: TestApi has no skip, so a store that omits it does not register those cases,
// and one that sets it without the member fails them by name. `scan` is optional too, and its cases return early on
// a store without it unless `opts.scan` says the store must have it, which then fails each case by name.
// `opts.scanDescending` does the same for the scanDescending flag and the descending cases. The guard variants skip
// them, since they repeat a store the plain variant already covers.
export function objectStoreContract(
  t: TestApi,
  name: string,
  make: Factory,
  opts: { guard?: boolean; scan?: boolean; scanDescending?: boolean } = {},
) {
  if (opts.guard) foreignBelowCases(t, name, make);
  // The guard variants repeat a store's suite, so the scan cases run once, in the plain one.
  if (!opts.guard) scanCases(t, name, make, opts.scan === true, opts.scanDescending === true);
  t.describe(`ObjectStore contract: ${name}`, () => {
    t.it("declares what it guarantees", async () => {
      const s = await make();
      assert.equal(typeof s.atomicConditional, "boolean");
      assert.ok(["eventual", "conditional"].includes(s.consistency));
    });

    // The core caps a path at 1024 bytes without its leading slash. A secret's record adds `/@secrets/`
    // (ADR 0030 section 2), so the longest key it sends at its default cap is 1034.
    t.it("keeps the longest key the core sends at its default cap (1034 bytes)", async () => {
      const s = await make();
      assert.ok(s.putObject, "a writable store has putObject");
      const key = `/@secrets/${"k".repeat(1024)}`;
      assert.equal(new TextEncoder().encode(key).length, 1034);
      assert.equal(typeof (await s.putObject(key, body(null, 7), null)), "string");
      assert.deepEqual((await s.getObject(key))?.members, { n: 7 });
    });

    // The one key the grammar refuses that a store still sees: the core's own shared record (ADR 0018 section 8).
    t.it("round-trips a /@shared/a/{id} key and never lists it as a child of /a", async () => {
      const s = await make();
      assert.ok(s.putObject, "a writable store has putObject");
      const key = "/@shared/a/{id}";
      await s.putObject("/a/x", body("alice"), null);
      const v = await s.putObject(key, { owner: null, members: { count: 5 } }, null);
      assert.equal(typeof v, "string");
      const got = await s.getObject(key);
      assert.equal(got?.owner, null);
      assert.deepEqual(got?.members, { count: 5 });
      assert.equal(got?.version, v);
      if (s.getAccess) assert.equal((await s.getAccess(key))?.version, v);
      assert.equal(await s.getObject("/a/{id}"), undefined, "no object appears at /a/{id}");
      if (s.children) assert.deepEqual(await walk(s, "/a"), ["/a/x"]);
    });

    // A secret is counted for its owner and listed under its own prefix alone (ADR 0030 section 2).
    t.it("keeps an owned /@secrets/a/b record out of /a, and scans it by its prefix", async () => {
      const s = await make();
      assert.ok(s.putObject, "a writable store has putObject");
      await s.putObject("/a/x", body("alice"), null);
      await s.putObject("/@secrets/a/b", body("alice"), null);
      if (s.children) assert.deepEqual(await walk(s, "/a"), ["/a/x"]);
      if (s.foreignBelow) assert.equal(await s.foreignBelow("/a", "alice", 10), "none");
      if (s.usage) assert.equal((await s.usage("alice")).objects, 2);
      if (s.scan) {
        const at = async (prefix: string) =>
          (await s.scan?.(prefix, undefined, 10))?.items.map((x) => x.path);
        assert.deepEqual(await at("/@secrets/"), ["/@secrets/a/b"]);
        assert.deepEqual(await at("/a/"), ["/a/x"]);
      }
    });

    t.it("returns undefined for an absent object", async () => {
      const s = await make();
      assert.equal(await s.getObject("/a/b"), undefined);
    });

    t.it("create-only: the first creates, the second is refused and changes nothing", async () => {
      const s = await make();
      assert.ok(s.putObject, "a writable store has putObject");
      const v = await s.putObject("/a", body("alice", 1), null);
      assert.equal(typeof v, "string");
      assert.equal(await s.putObject("/a", body("bob", 2), null), false);
      const got = await s.getObject("/a");
      assert.equal(got?.owner, "alice");
      assert.deepEqual(got?.members, { n: 1 });
    });

    t.it("returns the version it stored, and getObject reports the same one", async () => {
      const s = await make();
      const v = await s.putObject?.("/a", body("alice"), null);
      assert.equal(typeof v, "string");
      assert.equal((await s.getObject("/a"))?.version, v);
    });

    t.it("replaces only at the version it is given", async () => {
      const s = await make();
      const v1 = (await s.putObject?.("/a", body("alice", 1), null)) as string;
      const v2 = (await s.putObject?.("/a", body("alice", 2), v1)) as string;
      assert.equal(typeof v2, "string");
      assert.notEqual(v2, v1);
      assert.equal(await s.putObject?.("/a", body("mallory", 3), v1), false, "stale version");
      const got = await s.getObject("/a");
      assert.deepEqual(got?.members, { n: 2 });
      assert.equal(got?.owner, "alice");
    });

    t.it("refuses a version-conditioned write to an absent object", async () => {
      const s = await make();
      assert.equal(await s.putObject?.("/a", body("alice"), "no-such-version"), false);
      assert.equal(await s.getObject("/a"), undefined);
    });

    t.it("stores owner and policy beside the members, never inside them", async () => {
      const s = await make();
      const policy = { read: ["public"] };
      await s.putObject?.("/a", { owner: "alice", policy, members: { k: "v" } }, null);
      const got = await s.getObject("/a");
      assert.deepEqual(got?.policy, policy);
      assert.deepEqual(got?.members, { k: "v" });
    });

    t.it("races: of many concurrent creates exactly one wins and owns the object", async () => {
      const s = await make();
      const owners = Array.from({ length: 8 }, (_, i) => `u${i}`);
      const results = await Promise.all(
        owners.map(async (o) => ({ o, r: await s.putObject?.("/race", body(o), null) })),
      );
      const winners = results.filter((x) => x.r !== false);
      assert.equal(winners.length, 1);
      assert.equal((await s.getObject("/race"))?.owner, winners[0]?.o);
    });

    t.it("races: of many concurrent replacements at one version exactly one wins", async () => {
      const s = await make();
      const v = (await s.putObject?.("/race", body("alice", 0), null)) as string;
      const results = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => ({
          i,
          r: await s.putObject?.("/race", body("alice", i + 1), v),
        })),
      );
      const winners = results.filter((x) => x.r !== false);
      assert.equal(winners.length, 1);
      assert.deepEqual((await s.getObject("/race"))?.members, { n: (winners[0]?.i ?? 0) + 1 });
    });

    t.it("deletes only at the current version", async () => {
      const s = await make();
      assert.ok(s.deleteObject, "a writable store has deleteObject");
      const v1 = (await s.putObject?.("/a", body("alice", 1), null)) as string;
      const v2 = (await s.putObject?.("/a", body("alice", 2), v1)) as string;
      assert.equal(await s.deleteObject("/a", v1), false, "stale version");
      assert.ok(await s.getObject("/a"));
      assert.equal(await s.deleteObject("/a", v2), true);
      assert.equal(await s.getObject("/a"), undefined);
      assert.equal(await s.deleteObject("/a", v2), false, "already gone");
    });

    t.it("lets a deleted path be created again", async () => {
      const s = await make();
      const v = (await s.putObject?.("/a", body("alice"), null)) as string;
      await s.deleteObject?.("/a", v);
      assert.equal(typeof (await s.putObject?.("/a", body("bob"), null)), "string");
      assert.equal((await s.getObject("/a"))?.owner, "bob");
    });

    t.it("getAccess, when present, agrees with getObject and carries no members", async () => {
      const s = await make();
      if (!s.getAccess) return;
      assert.equal(await s.getAccess("/a"), undefined);
      await s.putObject?.(
        "/a",
        { owner: "alice", policy: { read: ["public"] }, members: { k: 1 } },
        null,
      );
      const obj = await s.getObject("/a");
      const acc = await s.getAccess("/a");
      assert.equal(acc?.owner, obj?.owner);
      assert.deepEqual(acc?.policy, obj?.policy);
      assert.equal(acc?.version, obj?.version);
      assert.equal(acc && "members" in acc, false);
      assert.deepEqual(Object.keys(acc ?? {}).sort(), ["owner", "policy", "version"]);
    });

    t.it("never reuses a version, for a recreated path or for earlier content", async () => {
      const s = await make();
      const seen: string[] = [];
      let v = (await s.putObject?.("/a", body("alice"), null)) as string;
      seen.push(v);
      for (let i = 0; i < 3; i++) {
        await s.deleteObject?.("/a", v);
        v = (await s.putObject?.("/a", body("alice", i), null)) as string;
        assert.ok(!seen.includes(v), `version ${v} was reused`);
        seen.push(v);
      }
      // A version made from the content would come back here, and a late write at it would then land.
      for (const n of [0, 1, 0]) {
        v = (await s.putObject?.("/a", body("alice", n), v)) as string;
        assert.equal(typeof v, "string", "the replacement at the current version lands");
        assert.ok(!seen.includes(v), `version ${v} was reused`);
        seen.push(v);
      }
      assert.equal(await s.putObject?.("/a", body("mallory"), seen[0] as string), false);
      assert.equal(await s.deleteObject?.("/a", seen[0] as string), false);
      assert.equal((await s.getObject("/a"))?.owner, "alice");
    });

    t.it("copies on the way in and out: callers cannot edit a stored value", async () => {
      const s = await make();
      const input = { owner: "alice", policy: { read: ["public"] }, members: { list: [1] } };
      await s.putObject?.("/a", input, null);
      input.members.list.push(2);
      input.policy.read.push("evil");
      const got = await s.getObject("/a");
      (got?.members.list as number[] | undefined)?.push(3);
      (got?.policy?.read as string[] | undefined)?.push("evil");
      const again = await s.getObject("/a");
      assert.deepEqual(again?.members, { list: [1] });
      assert.deepEqual(again?.policy, { read: ["public"] });
      if (s.getAccess) {
        ((await s.getAccess("/a"))?.policy?.read as string[] | undefined)?.push("evil");
        assert.deepEqual((await s.getObject("/a"))?.policy, { read: ["public"] });
      }
    });

    // Follows `next` to the end; a page is never empty while `next` is set (ADR 0014 section 2).
    const walk = async (s: ObjectStore, parent: string) => {
      assert.ok(s.children, "the store has children");
      const keys: string[] = [];
      const sent = new Set<string>();
      let cursor: string | undefined;
      for (let i = 0; i < 100; i++) {
        const page = await s.children(parent, cursor);
        // A cursor sent twice is a walk that never ends; the core only caps such a walk at maxShapeChildren.
        if (page.next !== undefined) {
          assert.ok(!sent.has(page.next), "next is not a cursor already sent");
          sent.add(page.next);
          assert.ok(page.items.length > 0, "empty page with next");
        }
        keys.push(...page.items);
        if (page.next === undefined) return keys;
        cursor = page.next;
      }
      return assert.fail("children never ended");
    };
    const seed = async (s: ObjectStore, paths: string[]) => {
      for (const p of paths) await s.putObject?.(p, body("alice"), null);
    };

    // Ill-formed keys: a store may keep them distinct or refuse them, but never fold two into one value.
    const attempt = async <T>(f: () => Promise<T> | T) => {
      try {
        return { ok: true as const, value: await f() };
      } catch {
        return { ok: false as const };
      }
    };

    t.it(
      "keys are exact: case, trailing space, % _ and a quote each name their own object",
      async () => {
        const s = await make();
        const keys = ["/K", "/k", "/k ", "/a%", "/a_", "/a'b"];
        for (const k of keys)
          assert.equal(typeof (await s.putObject?.(k, body(`o${k}`), null)), "string", k);
        for (const k of keys) assert.equal((await s.getObject(k))?.owner, `o${k}`, k);
      },
    );

    t.it("children does not treat _ or % as a wildcard", async () => {
      const s = await make();
      if (!s.children) return;
      await seed(s, ["/a_/x", "/ab/y", "/a%/w", "/abc/v"]);
      assert.deepEqual(await walk(s, "/a_"), ["/a_/x"]);
      assert.deepEqual(await walk(s, "/a%"), ["/a%/w"]);
    });

    for (const [x, y] of [
      ["/k\ud800", "/k\ud801"],
      ["/k\u0000a", "/k\u0000b"],
      ["/k\u0000", "/k"],
    ] as const) {
      t.it(`ill-formed keys stay distinct or are refused: ${JSON.stringify([x, y])}`, async () => {
        const s = await make();
        const first = await attempt(() => s.putObject?.(x, body("first"), null));
        if (!first.ok) return;
        assert.equal(typeof first.value, "string");
        const second = await attempt(() => s.putObject?.(y, body("second"), null));
        if (second.ok)
          assert.equal(typeof second.value, "string", "a create is never refused for another key");
        assert.equal((await s.getObject(x))?.owner, "first");
        if (second.ok) assert.equal((await s.getObject(y))?.owner, "second");
      });
    }

    t.it("an owner is stored exactly or refused; null reads back null", async () => {
      const s = await make();
      const odd = await attempt(() => s.putObject?.("/odd", body("u\ud800"), null));
      if (odd.ok) assert.equal((await s.getObject("/odd"))?.owner, "u\ud800");
      assert.equal(typeof (await s.putObject?.("/nil", body(null), null)), "string");
      assert.equal((await s.getObject("/nil"))?.owner, null);
    });

    t.it(
      "children lists direct children with stored data once each, not deeper or sibling keys",
      async () => {
        const s = await make();
        if (!s.children) return;
        await seed(s, ["/a", "/a/b", "/a/b/c", "/a/d", "/ab", "/a/e/f"]);
        const keys = await walk(s, "/a");
        assert.deepEqual([...keys].sort(), ["/a/b", "/a/d"]);
        assert.equal(new Set(keys).size, keys.length, "each once");
      },
    );

    t.it("children of a parent with none gives no items and no next", async () => {
      const s = await make();
      if (!s.children) return;
      await seed(s, ["/a"]);
      for (const parent of ["/a", "/nothing"]) {
        const page = await s.children(parent);
        assert.deepEqual(page.items, []);
        assert.equal(page.next, undefined);
      }
    });

    t.it("children lists a child whether or not the parent is stored", async () => {
      const s = await make();
      if (!s.children) return;
      await seed(s, ["/p/x"]);
      assert.deepEqual(await walk(s, "/p"), ["/p/x"]);
    });

    // A cursor names a key, never an offset: changing the parent's children between pages must not repeat or skip.
    // The two changes are separate walks, because an offset cursor that a create pushes up and a delete pulls down
    // would cancel out in one.
    t.it(
      "children pages by key: a child created before the cursor or deleted after it moves nothing",
      async () => {
        for (const change of ["create", "delete"] as const) {
          const s = await make();
          if (!s.children) return;
          await seed(s, ["/q/b", "/q/c", "/q/d", "/q/e", "/q/f"]);
          const first = await s.children("/q");
          const seen = [...first.items];
          let cursor = first.next;
          if (cursor === undefined) return; // one page holds them all: nothing to shift
          const gone = first.items[0] as string;
          if (change === "create") {
            await s.putObject?.("/q/a", body("alice"), null); // sorts before everything returned
          } else {
            const v = (await s.getObject(gone))?.version as string;
            await s.deleteObject?.(gone, v); // one already returned
          }
          for (let i = 0; i < 100 && cursor !== undefined; i++) {
            const page = await s.children("/q", cursor);
            seen.push(...page.items);
            cursor = page.next;
          }
          assert.equal(new Set(seen).size, seen.length, `${change}: no child twice: ${seen}`);
          for (const k of ["/q/b", "/q/c", "/q/d", "/q/e", "/q/f"]) {
            assert.ok(
              seen.includes(k),
              `${change}: ${k} was present throughout and is not skipped`,
            );
          }
        }
      },
    );

    t.it("children no longer lists a deleted child", async () => {
      const s = await make();
      if (!s.children) return;
      await seed(s, ["/a/b", "/a/d"]);
      const v = (await s.getObject("/a/b"))?.version as string;
      await s.deleteObject?.("/a/b", v);
      assert.deepEqual(await walk(s, "/a"), ["/a/d"]);
    });

    // Per-owner usage (#166, ADR 0033 section 10). `usage` is optional on the interface, so these return early on a
    // store without it; each shipped store has its own cell asserting the method exists.
    const fig = (objects: number, members: Record<string, unknown>[] = []) => ({
      objects,
      bytes: members.reduce((n, m) => n + objectBytes(m), 0),
    });

    t.it("usage: an owner with nothing, and null, hold zero", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      assert.deepEqual(await usage("alice"), { objects: 0, bytes: 0 });
      assert.deepEqual(await usage(null), { objects: 0, bytes: 0 });
    });

    t.it("usage: a create adds one object and the UTF-8 bytes of its JSON members", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      const members = { name: "é😀", n: 1 };
      await s.putObject?.("/a", { owner: "alice", members }, null);
      assert.deepEqual(await usage("alice"), fig(1, [members]));
      assert.ok(
        objectBytes(members) > JSON.stringify(members).length,
        "the members hold multi-byte text, so UTF-16 units would be fewer",
      );
    });

    t.it(
      "usage: a replace moves the bytes by the difference and a shrink lowers them",
      async () => {
        const s = await make();
        const usage = objectUsage(s);
        if (!usage) return;
        const small = { k: "x" };
        const big = { k: "x".repeat(500) };
        const v1 = (await s.putObject?.("/a", { owner: "alice", members: small }, null)) as string;
        const v2 = (await s.putObject?.("/a", { owner: "alice", members: big }, v1)) as string;
        assert.deepEqual(await usage("alice"), fig(1, [big]));
        await s.putObject?.("/a", { owner: "alice", members: small }, v2);
        assert.deepEqual(await usage("alice"), fig(1, [small]));
      },
    );

    t.it("usage: a policy change with the same members leaves the bytes alone", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      const members = { k: "v" };
      const v1 = (await s.putObject?.("/a", { owner: "alice", members }, null)) as string;
      const policy = { read: ["public"], write: ["alice"] };
      assert.equal(
        typeof (await s.putObject?.("/a", { owner: "alice", policy, members }, v1)),
        "string",
      );
      assert.deepEqual(await usage("alice"), fig(1, [members]));
    });

    t.it(
      "usage: a delete takes away the object and its bytes, and the last returns to zero",
      async () => {
        const s = await make();
        const usage = objectUsage(s);
        if (!usage) return;
        const a = { n: 1 };
        const b = { n: 22 };
        const va = (await s.putObject?.("/a", { owner: "alice", members: a }, null)) as string;
        const vb = (await s.putObject?.("/b", { owner: "alice", members: b }, null)) as string;
        assert.equal(await s.deleteObject?.("/a", va), true);
        assert.deepEqual(await usage("alice"), fig(1, [b]));
        assert.equal(await s.deleteObject?.("/b", vb), true);
        assert.deepEqual(await usage("alice"), { objects: 0, bytes: 0 });
      },
    );

    t.it("usage: a lost create, replace or delete changes nothing", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      const first = { n: 1 };
      const v1 = (await s.putObject?.("/a", { owner: "alice", members: first }, null)) as string;
      const second = { n: 2, pad: "y".repeat(40) };
      const v2 = (await s.putObject?.("/a", { owner: "alice", members: second }, v1)) as string;
      const held = fig(1, [second]);
      const big = { n: 3, pad: "z".repeat(80) };
      assert.equal(
        await s.putObject?.("/a", { owner: "bob", members: big }, null),
        false,
        "create on a present path",
      );
      assert.equal(
        await s.putObject?.("/a", { owner: "alice", members: big }, v1),
        false,
        "stale replace",
      );
      assert.equal(await s.deleteObject?.("/a", v1), false, "stale delete");
      assert.deepEqual(await usage("alice"), held);
      assert.deepEqual(await usage("bob"), { objects: 0, bytes: 0 });
      assert.equal(typeof v2, "string");
    });

    t.it("usage: owners are separate, and null is an owner of its own", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      const a = { n: 1 };
      const b = { n: 22 };
      const c = { n: 333 };
      await s.putObject?.("/a", { owner: "alice", members: a }, null);
      await s.putObject?.("/b", { owner: "bob", members: b }, null);
      await s.putObject?.("/c", { owner: null, members: c }, null);
      assert.deepEqual(await usage("alice"), fig(1, [a]));
      assert.deepEqual(await usage("bob"), fig(1, [b]));
      assert.deepEqual(await usage(null), fig(1, [c]));
      const vb = (await s.getObject("/b"))?.version as string;
      await s.deleteObject?.("/b", vb);
      assert.deepEqual(await usage("alice"), fig(1, [a]), "bob's delete leaves alice's figure");
      assert.deepEqual(await usage(null), fig(1, [c]), "and the null owner's");
    });

    // The core's own /@shared records have no owner to charge (ADR 0033 section 7); a record an owner holds there is hers.
    t.it(
      "usage: /@shared records written with owner null are not counted, a null-owned /a and an owned /@shared/b are",
      async () => {
        const s = await make();
        const usage = objectUsage(s);
        if (!usage) return;
        await s.putObject?.("/@shared", { owner: null, members: { count: 5 } }, null);
        await s.putObject?.("/@shared/a/{id}", { owner: null, members: { count: 6 } }, null);
        assert.deepEqual(await usage(null), { objects: 0, bytes: 0 });
        const mine = { count: 7 };
        await s.putObject?.("/a", { owner: null, members: mine }, null);
        assert.deepEqual(await usage(null), fig(1, [mine]));
        const hers = { n: 4444 };
        await s.putObject?.("/@shared/b", { owner: "alice", members: hers }, null);
        assert.deepEqual(
          await usage("alice"),
          fig(1, [hers]),
          "only the null-owned records are exempt",
        );
      },
    );

    t.it("usage: the figures are of type number", async () => {
      const s = await make();
      const usage = objectUsage(s);
      if (!usage) return;
      for (const owner of ["alice", null]) {
        const u = await usage(owner);
        assert.equal(typeof u.objects, "number");
        assert.equal(typeof u.bytes, "number");
      }
      await s.putObject?.("/a", { owner: "alice", members: { n: 1 } }, null);
      const u = await usage("alice");
      assert.equal(typeof u.objects, "number");
      assert.equal(typeof u.bytes, "number");
    });

    t.it(
      "usage: sixteen concurrent creates of distinct paths by one owner count exactly sixteen",
      async () => {
        const s = await make();
        const usage = objectUsage(s);
        if (!usage) return;
        const members = Array.from({ length: 16 }, (_, i) => ({ n: i, pad: "p".repeat(i) }));
        const results = await Promise.all(
          members.map((m, i) => s.putObject?.(`/c/${i}`, { owner: "alice", members: m }, null)),
        );
        assert.ok(
          results.every((r) => typeof r === "string"),
          "every distinct create wins",
        );
        assert.deepEqual(await usage("alice"), fig(16, members));
      },
    );

    // The request deadline (#240): the core passes the request's `{ signal }` as the last argument, `undefined` for an
    // optional parameter it skips. A store may ignore it; one that honors it answers an unaborted signal as it answers
    // none.
    t.it(
      "accepts a trailing unaborted { signal } on every method and answers as without one",
      async () => {
        const s = await make();
        const o = { signal: new AbortController().signal };
        assert.ok(s.putObject && s.deleteObject, "the contract needs a writable store");
        assert.equal(await s.getObject("/a", o), undefined);
        const v1 = await s.putObject("/a", body("alice", 1), null, o);
        assert.equal(typeof v1, "string");
        assert.equal(
          await s.putObject("/a", body("bob", 2), null, o),
          false,
          "create-only still refuses",
        );
        const got = await s.getObject("/a", o);
        assert.ok(got);
        assert.equal(got.owner, "alice");
        assert.deepEqual(got.members, { n: 1 });
        assert.equal(got.version, v1);
        if (s.getAccess) assert.equal((await s.getAccess("/a", o))?.version, v1);
        const v2 = await s.putObject("/a", body("alice", 3), v1 as string, o);
        assert.equal(typeof v2, "string");
        if (s.children) {
          const page = await s.children("/a", undefined, o);
          assert.ok(Array.isArray(page.items));
        }
        assert.equal(
          await s.deleteObject("/a", v1 as string, o),
          false,
          "a stale version deletes nothing",
        );
        assert.equal(await s.deleteObject("/a", v2 as string, o), true);
        assert.equal(await s.getObject("/a", o), undefined);
      },
    );
  });
}

type Scan = NonNullable<ObjectStore["scan"]>;
type ScanPage = Awaited<ReturnType<Scan>>;

// ADR 0031 section 2. Walks by the previous page's last key, as the core does.
function scanCases(
  t: TestApi,
  name: string,
  make: Factory,
  required: boolean,
  requiredDown: boolean,
) {
  t.describe(`ObjectStore scan contract: ${name}`, () => {
    async function setup(keys: string[]) {
      const s = await make();
      const scan = s.scan?.bind(s);
      if (required) assert.equal(typeof scan, "function", "the store has scan");
      assert.ok(s.putObject, "a writable store has putObject");
      for (const k of keys)
        assert.equal(typeof (await s.putObject(k, body("alice"), null)), "string");
      return { s, scan };
    }
    const paths = (p: ScanPage) => p.items.map((i) => i.path);
    async function walkScan(scan: Scan, prefix: string, limit: number) {
      const out: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < 1000; i++) {
        const p = await scan(prefix, after, limit, undefined);
        if (p.more) assert.ok(p.items.length > 0, "a page with more true is never empty");
        out.push(...paths(p));
        if (!p.more) return out;
        after = p.items[p.items.length - 1]?.path;
      }
      throw new Error("the walk did not end");
    }

    t.it("orders by code point, not by UTF-16 code unit", async () => {
      // U+1F600 is the surrogate pair D83D DE00, so UTF-16 order puts it before U+E000; code point order after.
      const hi = "/k/\u{1F600}";
      const lo = "/k/";
      const { scan } = await setup([hi, lo, "/k/z", "/k/é"]);
      if (!scan) return;
      assert.deepEqual(paths(await scan("/k/", undefined, 10)), ["/k/z", "/k/é", lo, hi]);
    });

    t.it("returns only keys under the prefix: /a/ is not /a, /ab, /a0 or /a-x", async () => {
      const { scan } = await setup(["/a", "/ab", "/ab/c", "/a0", "/a-x", "/a/b", "/a/b/c", "/b/a"]);
      if (!scan) return;
      const p = await scan("/a/", undefined, 10);
      assert.deepEqual(paths(p), ["/a/b", "/a/b/c"]);
      assert.equal(p.more, false);
    });

    t.it("treats _ and % in the prefix as plain characters", async () => {
      const { scan } = await setup(["/a_/x", "/ab/x", "/a%/x", "/a/x"]);
      if (!scan) return;
      assert.deepEqual(paths(await scan("/a_/", undefined, 10)), ["/a_/x"]);
      assert.deepEqual(paths(await scan("/a%/", undefined, 10)), ["/a%/x"]);
    });

    t.it("the root prefix / returns every object in order", async () => {
      const { scan } = await setup(["/b", "/a/c", "/a", "/@shared/a/{id}", "/c/d/e"]);
      if (!scan) return;
      const p = await scan("/", undefined, 10);
      assert.deepEqual(paths(p), ["/@shared/a/{id}", "/a", "/a/c", "/b", "/c/d/e"]);
      assert.equal(p.more, false);
    });

    t.it("returns reserved keys like any other", async () => {
      const { scan } = await setup(["/a/x", "/a/@y", "/a/@y/z"]);
      if (!scan) return;
      assert.deepEqual(paths(await scan("/a/", undefined, 10)), ["/a/@y", "/a/@y/z", "/a/x"]);
    });

    t.it("each item carries the stored object as getObject reads it", async () => {
      const { s, scan } = await setup([]);
      const v = await s.putObject?.(
        "/a/b",
        { owner: "alice", policy: { read: ["public"] }, members: { n: 3 } },
        null,
      );
      if (!scan) return;
      const p = await scan("/a/", undefined, 10);
      assert.deepEqual(
        p.items.map((i) => [i.path, i.object]),
        [["/a/b", await s.getObject("/a/b")]],
      );
      assert.equal(p.items[0]?.object.version, v);
    });

    t.it("after is exclusive, and need not be a stored key", async () => {
      const { scan } = await setup(["/a/1", "/a/2", "/a/3"]);
      if (!scan) return;
      assert.deepEqual(paths(await scan("/a/", "/a/1", 10)), ["/a/2", "/a/3"]);
      assert.deepEqual(paths(await scan("/a/", "/a/3", 10)), []);
      assert.deepEqual(paths(await scan("/a/", "/a/15", 10)), ["/a/2", "/a/3"]);
      assert.deepEqual(paths(await scan("/a/", "/a/zzz", 10)), []);
      assert.deepEqual(
        paths(await scan("/a/", "/0", 10)),
        ["/a/1", "/a/2", "/a/3"],
        "after below the prefix",
      );
      assert.deepEqual(paths(await scan("/a/", "/b", 10)), [], "after beyond the prefix");
    });

    t.it(
      "never returns a key at or before after, nor outside the prefix, whatever after is",
      async () => {
        const { scan } = await setup(["/a", "/a/1", "/a/2", "/ab", "/b"]);
        if (!scan) return;
        assert.deepEqual(paths(await scan("/a/", "/a", 10)), ["/a/1", "/a/2"]);
        assert.deepEqual(paths(await scan("/", "/a/1", 10)), ["/a/2", "/ab", "/b"]);
      },
    );

    t.it("respects limit: 1, equal to the count, and above it", async () => {
      const { scan } = await setup(["/a/1", "/a/2", "/a/3"]);
      if (!scan) return;
      const one = await scan("/a/", undefined, 1);
      assert.deepEqual(paths(one), ["/a/1"]);
      assert.equal(one.more, true, "two more remain");
      const all = await scan("/a/", undefined, 3);
      assert.deepEqual(paths(all), ["/a/1", "/a/2", "/a/3"]);
      const over = await scan("/a/", undefined, 256);
      assert.deepEqual(paths(over), ["/a/1", "/a/2", "/a/3"]);
      assert.equal(
        over.more,
        false,
        "nothing can remain after a page that fell short of its limit",
      );
    });

    t.it("an empty range is an empty page with more false", async () => {
      const { scan } = await setup(["/b/1"]);
      if (!scan) return;
      assert.deepEqual(await scan("/a/", undefined, 5), { items: [], more: false });
    });

    t.it("more is true on a non-empty page and false at the end of a walk", async () => {
      const keys = Array.from({ length: 7 }, (_, i) => `/a/${i}`);
      const { scan } = await setup(keys);
      if (!scan) return;
      let after: string | undefined;
      const seen: string[] = [];
      let last: ScanPage | undefined;
      for (let i = 0; i < 20; i++) {
        last = await scan("/a/", after, 3);
        if (last.more) assert.ok(last.items.length > 0, "a page with more true is never empty");
        seen.push(...paths(last));
        if (!last.more) break;
        after = last.items[last.items.length - 1]?.path;
      }
      assert.equal(last?.more, false);
      assert.deepEqual(seen, keys);
    });

    t.it("pages with every limit visit each key once", async () => {
      const keys = Array.from({ length: 10 }, (_, i) => `/a/${String.fromCharCode(97 + i)}`);
      const { scan } = await setup(keys);
      if (!scan) return;
      for (const limit of [1, 2, 3, 4, 9, 10, 11]) {
        assert.deepEqual(await walkScan(scan, "/a/", limit), keys, `limit ${limit}`);
      }
    });

    t.it("pages across code-point order with no skip or repeat", async () => {
      const keys = ["/k/z", "/k/é", "/k/", "/k/�", "/k/\u{10000}", "/k/\u{1F600}"];
      const { scan } = await setup(keys);
      if (!scan) return;
      assert.deepEqual(await walkScan(scan, "/k/", 2), keys);
    });

    t.it("no skip or repeat while other keys are inserted and deleted between calls", async () => {
      const stable = Array.from({ length: 12 }, (_, i) => `/a/s${String(i).padStart(2, "0")}`);
      const { s, scan } = await setup(stable);
      if (!scan) return;
      assert.ok(s.putObject && s.deleteObject);
      const seen: string[] = [];
      let after: string | undefined;
      let n = 0;
      for (let i = 0; i < 100; i++) {
        const p = await scan("/a/", after, 2);
        if (p.more) assert.ok(p.items.length > 0, "a page with more true is never empty");
        seen.push(...paths(p));
        if (!p.more) break;
        after = p.items[p.items.length - 1]?.path;
        // Churn: insert a key behind the cursor and one ahead of it; on odd rounds delete the previous round's key
        // behind the cursor and this round's key ahead (never returned).
        const before = `/a/s${String(n).padStart(2, "0")}-x`;
        const ahead = `/a/t${n}`;
        await s.putObject(before, body("bob"), null);
        await s.putObject(ahead, body("bob"), null);
        if (n % 2 === 1) {
          for (const k of [`/a/s${String(n - 1).padStart(2, "0")}-x`, ahead]) {
            const gone = await s.getObject(k);
            if (gone) await s.deleteObject(k, gone.version);
          }
        }
        n++;
      }
      assert.deepEqual([...seen].sort(), [...new Set(seen)].sort(), "no key twice");
      assert.deepEqual(seen, [...seen].sort(), "ascending across pages");
      for (const k of stable)
        assert.equal(seen.filter((x) => x === k).length, 1, `${k} appears once`);
    });

    t.it("returns copies: changing an item changes nothing stored", async () => {
      const { s, scan } = await setup([]);
      await s.putObject?.(
        "/a/b",
        { owner: "alice", policy: { read: ["public"] }, members: { n: 1, deep: { x: [1, 2] } } },
        null,
      );
      if (!scan) return;
      const before = await s.getObject("/a/b");
      const p = await scan("/a/", undefined, 10);
      const item = p.items[0];
      assert.ok(item);
      item.object.members.n = 99;
      (item.object.members.deep as { x: number[] }).x.push(3);
      item.object.owner = "mallory";
      (item.object.policy?.read as string[] | undefined)?.push("mallory");
      item.path = "/changed";
      p.items.length = 0;
      assert.deepEqual(await s.getObject("/a/b"), before);
      const again = await scan("/a/", undefined, 10);
      assert.deepEqual(paths(again), ["/a/b"]);
      assert.deepEqual(again.items[0]?.object, before);
    });

    t.it("a sync store answers synchronously, with no promise", async () => {
      const { s, scan } = await setup(["/a/1"]);
      if (!scan || s.sync !== true) return;
      const r = scan("/a/", undefined, 10);
      assert.equal(r instanceof Promise, false);
      assert.equal(typeof (r as { then?: unknown }).then, "undefined");
      assert.deepEqual(
        (r as ScanPage).items.map((i) => i.path),
        ["/a/1"],
      );
    });

    // The core never sends these; a store that answered them would hide a core bug or serve a wrong range.
    t.it("refuses malformed input with a TypeError", async () => {
      const { scan } = await setup(["/a/1", "/a/2"]);
      if (!scan) return;
      const bad = (label: string, call: () => unknown) =>
        assert.rejects(
          async () => call(),
          (e) => e instanceof TypeError,
          `${label} is a TypeError`,
        );
      const any = scan as (...a: unknown[]) => unknown;
      for (const prefix of ["", "/a", "a/", "a/b/", "/a/\u0000", "/a/\uD800", "/a/\uDC00x/"]) {
        await bad(`prefix ${JSON.stringify(prefix)}`, () => any(prefix, undefined, 5));
      }
      for (const after of ["/a/\u0000", "/a/\uD800", "\uDC00"]) {
        await bad(`after ${JSON.stringify(after)}`, () => any("/a/", after, 5));
      }
      for (const limit of [0, -1, 1.5, Number.NaN, "3", undefined, null]) {
        await bad(`limit ${String(limit)}`, () => any("/a/", undefined, limit));
      }
      assert.deepEqual(
        paths(await scan("/a/", undefined, 5)),
        ["/a/1", "/a/2"],
        "valid calls still answer",
      );
    });

    t.it("accepts a trailing unaborted { signal } and answers as without one", async () => {
      const { scan } = await setup(["/a/1"]);
      if (!scan) return;
      const o = { signal: new AbortController().signal };
      assert.deepEqual(paths(await scan("/a/", undefined, 10, o)), ["/a/1"]);
    });

    // #395: { descending: true } walks the same range from the top down. `after` is then exclusive from above: the
    // keys below it, highest first, so a walk continues from the last key of the previous page.
    // A store that does not declare scanDescending does not get these cases, as it is never passed the option.
    async function setupDown(keys: string[]) {
      const r = await setup(keys);
      if (requiredDown) assert.equal(r.s.scanDescending, true, "the store declares scanDescending");
      return r.s.scanDescending === true ? r : { ...r, scan: undefined };
    }
    const DOWN = { descending: true };
    const down = (scan: Scan, prefix: string, after: string | undefined, limit: number) =>
      scan(prefix, after, limit, DOWN);
    const reversed = (keys: string[]) => [...keys].reverse();
    async function walkDown(scan: Scan, prefix: string, limit: number) {
      const out: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < 1000; i++) {
        const p = await down(scan, prefix, after, limit);
        if (p.more) assert.ok(p.items.length > 0, "a page with more true is never empty");
        out.push(...paths(p));
        if (!p.more) return out;
        after = p.items[p.items.length - 1]?.path;
      }
      throw new Error("the walk did not end");
    }

    t.it("descending: orders by code point, highest first, not by UTF-16 code unit", async () => {
      const hi = "/k/\u{1F600}";
      const lo = "/k/\u{E000}";
      const { scan } = await setupDown([hi, lo, "/k/z", "/k/é"]);
      if (!scan) return;
      assert.deepEqual(paths(await down(scan, "/k/", undefined, 10)), [hi, lo, "/k/é", "/k/z"]);
    });

    t.it("descending: returns only keys under the prefix, treating _ and % as plain", async () => {
      const { scan } = await setupDown([
        "/a",
        "/ab",
        "/ab/c",
        "/a0",
        "/a-x",
        "/a/b",
        "/a/b/c",
        "/b/a",
        "/a_/x",
        "/a%/x",
      ]);
      if (!scan) return;
      const p = await down(scan, "/a/", undefined, 10);
      assert.deepEqual(paths(p), ["/a/b/c", "/a/b"]);
      assert.equal(p.more, false);
      assert.deepEqual(paths(await down(scan, "/a_/", undefined, 10)), ["/a_/x"]);
      assert.deepEqual(paths(await down(scan, "/a%/", undefined, 10)), ["/a%/x"]);
    });

    t.it("descending: the root prefix / returns every object, highest first", async () => {
      const { scan } = await setupDown(["/b", "/a/c", "/a", "/@shared/a/{id}", "/c/d/e"]);
      if (!scan) return;
      const p = await down(scan, "/", undefined, 10);
      assert.deepEqual(paths(p), ["/c/d/e", "/b", "/a/c", "/a", "/@shared/a/{id}"]);
      assert.equal(p.more, false);
    });

    t.it("descending: returns reserved keys like any other", async () => {
      const { scan } = await setupDown(["/a/x", "/a/@y", "/a/@y/z"]);
      if (!scan) return;
      assert.deepEqual(paths(await down(scan, "/a/", undefined, 10)), ["/a/x", "/a/@y/z", "/a/@y"]);
    });

    t.it("descending: each item carries the stored object as getObject reads it", async () => {
      const { s, scan } = await setupDown([]);
      await s.putObject?.(
        "/a/b",
        { owner: "alice", policy: { read: ["public"] }, members: { n: 3 } },
        null,
      );
      if (!scan) return;
      const p = await down(scan, "/a/", undefined, 10);
      assert.deepEqual(
        p.items.map((i) => [i.path, i.object]),
        [["/a/b", await s.getObject("/a/b")]],
      );
    });

    t.it("descending: after is exclusive from above, and need not be a stored key", async () => {
      const { scan } = await setupDown(["/a/1", "/a/2", "/a/3"]);
      if (!scan) return;
      assert.deepEqual(paths(await down(scan, "/a/", "/a/3", 10)), ["/a/2", "/a/1"]);
      assert.deepEqual(paths(await down(scan, "/a/", "/a/1", 10)), []);
      assert.deepEqual(paths(await down(scan, "/a/", "/a/25", 10)), ["/a/2", "/a/1"]);
      assert.deepEqual(paths(await down(scan, "/a/", "/a/0", 10)), []);
      assert.deepEqual(
        paths(await down(scan, "/a/", "/b", 10)),
        ["/a/3", "/a/2", "/a/1"],
        "after above the prefix",
      );
      assert.deepEqual(paths(await down(scan, "/a/", "/0", 10)), [], "after below the prefix");
    });

    t.it(
      "descending: never returns a key at or after after, nor outside the prefix, whatever after is",
      async () => {
        const { scan } = await setupDown(["/a", "/a/1", "/a/2", "/ab", "/b"]);
        if (!scan) return;
        assert.deepEqual(paths(await down(scan, "/a/", "/ab", 10)), ["/a/2", "/a/1"]);
        assert.deepEqual(paths(await down(scan, "/", "/a/2", 10)), ["/a/1", "/a"]);
      },
    );

    t.it("descending: respects limit: 1, equal to the count, and above it", async () => {
      const { scan } = await setupDown(["/a/1", "/a/2", "/a/3"]);
      if (!scan) return;
      const one = await down(scan, "/a/", undefined, 1);
      assert.deepEqual(paths(one), ["/a/3"]);
      assert.equal(one.more, true, "two more remain");
      const all = await down(scan, "/a/", undefined, 3);
      assert.deepEqual(paths(all), ["/a/3", "/a/2", "/a/1"]);
      assert.equal(all.more, false, "a page that took the last key has no more");
      const over = await down(scan, "/a/", undefined, 256);
      assert.deepEqual(paths(over), ["/a/3", "/a/2", "/a/1"]);
      assert.equal(over.more, false);
    });

    t.it("descending: an empty range is an empty page with more false", async () => {
      const { scan } = await setupDown(["/b/1"]);
      if (!scan) return;
      assert.deepEqual(await down(scan, "/a/", undefined, 5), { items: [], more: false });
    });

    t.it("descending: pages with every limit visit each key once, in reverse", async () => {
      const keys = Array.from({ length: 10 }, (_, i) => `/a/${String.fromCharCode(97 + i)}`);
      const { scan } = await setupDown(keys);
      if (!scan) return;
      for (const limit of [1, 2, 3, 4, 9, 10, 11]) {
        assert.deepEqual(await walkDown(scan, "/a/", limit), reversed(keys), `limit ${limit}`);
      }
    });

    t.it("descending: pages across code-point order with no skip or repeat", async () => {
      const keys = ["/k/z", "/k/é", "/k/\u{E000}", "/k/\u{FFFD}", "/k/\u{10000}", "/k/\u{1F600}"];
      const { scan } = await setupDown(keys);
      if (!scan) return;
      assert.deepEqual(await walkDown(scan, "/k/", 2), reversed(keys));
    });

    t.it(
      "descending: no skip or repeat while keys are inserted and deleted between calls",
      async () => {
        const stable = Array.from({ length: 12 }, (_, i) => `/a/s${String(i).padStart(2, "0")}`);
        const { s, scan } = await setupDown(stable);
        if (!scan) return;
        assert.ok(s.putObject && s.deleteObject);
        const seen: string[] = [];
        let after: string | undefined;
        for (let n = 0; n < 100; n++) {
          const p = await down(scan, "/a/", after, 2);
          if (p.more) assert.ok(p.items.length > 0, "a page with more true is never empty");
          seen.push(...paths(p));
          if (!p.more) break;
          after = p.items[p.items.length - 1]?.path;
          // Churn behind the cursor (higher keys, already passed) and ahead of it (lower keys, still to come).
          await s.putObject(`/a/t${n}`, body("bob"), null);
          await s.putObject(`/a/${String(n).padStart(2, "0")}-low`, body("bob"), null);
          if (n % 2 === 1) {
            const gone = await s.getObject(`/a/t${n - 1}`);
            if (gone) await s.deleteObject(`/a/t${n - 1}`, gone.version);
          }
        }
        assert.deepEqual([...seen].sort(), [...new Set(seen)].sort(), "no key twice");
        assert.deepEqual(seen, [...seen].sort().reverse(), "descending across pages");
        for (const k of stable)
          assert.equal(seen.filter((x) => x === k).length, 1, `${k} appears once`);
      },
    );

    t.it("descending: a sync store answers synchronously, with no promise", async () => {
      const { s, scan } = await setupDown(["/a/1"]);
      if (!scan || s.sync !== true) return;
      const r = down(scan, "/a/", undefined, 10);
      assert.equal(r instanceof Promise, false);
      assert.deepEqual(
        (r as ScanPage).items.map((i) => i.path),
        ["/a/1"],
      );
    });

    t.it("descending: refuses malformed input with a TypeError", async () => {
      const { scan } = await setupDown(["/a/1", "/a/2"]);
      if (!scan) return;
      const any = scan as (...a: unknown[]) => unknown;
      const bad = (label: string, call: () => unknown) =>
        assert.rejects(
          async () => call(),
          (e) => e instanceof TypeError,
          `${label} is a TypeError`,
        );
      for (const prefix of ["", "/a", "a/", "a/b/", "/a/\u0000", "/a/\uD800", "/a/\uDC00x/"]) {
        await bad(`prefix ${JSON.stringify(prefix)}`, () => any(prefix, undefined, 5, DOWN));
      }
      for (const after of ["/a/\u0000", "/a/\uD800", "\uDC00"]) {
        await bad(`after ${JSON.stringify(after)}`, () => any("/a/", after, 5, DOWN));
      }
      for (const limit of [0, -1, 1.5, Number.NaN, "3", undefined, null]) {
        await bad(`limit ${String(limit)}`, () => any("/a/", undefined, limit, DOWN));
      }
      assert.deepEqual(paths(await down(scan, "/a/", undefined, 5)), ["/a/2", "/a/1"]);
    });

    t.it(
      "descending: accepts { signal } beside descending, and false means ascending",
      async () => {
        const { scan } = await setupDown(["/a/1", "/a/2"]);
        if (!scan) return;
        const signal = new AbortController().signal;
        assert.deepEqual(paths(await scan("/a/", undefined, 10, { signal, descending: true })), [
          "/a/2",
          "/a/1",
        ]);
        assert.deepEqual(paths(await scan("/a/", undefined, 10, { signal, descending: false })), [
          "/a/1",
          "/a/2",
        ]);
        assert.deepEqual(paths(await scan("/a/", "/a/1", 10, { descending: false })), ["/a/2"]);
      },
    );
  });
}

// ADR 0027 section 8. The cases avoid any claim about which record a bounded read reaches first, since a store may
// scan in any order; they use sets where every record below is foreign, or every record is the owner's.
function foreignBelowCases(t: TestApi, name: string, make: Factory) {
  t.describe(`ObjectStore foreignBelow contract: ${name}`, () => {
    async function setup(owners: Record<string, string | null>) {
      const s = (await make()) as ObjectStore;
      assert.equal(
        typeof s.foreignBelow,
        "function",
        "ObjectStore.foreignBelow is required for the guard",
      );
      assert.ok(s.putObject, "a writable store has putObject");
      for (const [path, owner] of Object.entries(owners)) {
        assert.equal(typeof (await s.putObject(path, body(owner), null)), "string");
      }
      const ask = async (path: string, owner: string, limit = 1000) => {
        assert.ok(s.foreignBelow);
        return s.foreignBelow(path, owner, limit);
      };
      return { s, ask };
    }

    t.it("answers none when nothing is stored below the path", async () => {
      const { ask } = await setup({});
      assert.equal(await ask("/a", "alice"), "none");
    });

    t.it("answers none for objects below that the owner owns", async () => {
      const { ask } = await setup({ "/a/b": "alice", "/a/b/c": "alice" });
      assert.equal(await ask("/a", "alice"), "none");
    });

    t.it("answers found for a child owned by someone else", async () => {
      const { ask } = await setup({ "/a/b": "bob" });
      assert.equal(await ask("/a", "alice"), "found");
    });

    t.it("answers found for a deeper descendant owned by someone else", async () => {
      const { ask } = await setup({ "/a/b/c/d": "bob" });
      assert.equal(await ask("/a", "alice"), "found");
    });

    t.it("counts an owner of null as someone else", async () => {
      const { ask } = await setup({ "/a/b": null });
      assert.equal(await ask("/a", "alice"), "found");
    });

    t.it("finds a foreign object among the owner's own", async () => {
      const { ask } = await setup({ "/a/1": "alice", "/a/2": "bob", "/a/3": "alice" });
      assert.equal(await ask("/a", "alice"), "found");
    });

    t.it("looks strictly below: the object at the path itself never counts", async () => {
      const { ask } = await setup({ "/a": "bob" });
      assert.equal(await ask("/a", "alice"), "none");
    });

    t.it("never counts an object at a sibling prefix such as /ab, /a-x or /a0", async () => {
      const { ask } = await setup({
        "/ab": "bob",
        "/ab/c": "bob",
        "/a-x": "bob",
        "/a0": "bob",
        "/a0/b": "bob",
      });
      assert.equal(await ask("/a", "alice"), "none");
    });

    // A LIKE pattern would read the underscore and percent sign as wildcards.
    t.it("treats _ and % in the path as plain characters", async () => {
      const { ask } = await setup({ "/ab/x": "bob", "/a%/x": "bob" });
      assert.equal(await ask("/a_", "alice"), "none");
      assert.equal(await ask("/a%", "alice"), "found", "the real child of /a% is foreign");
    });

    t.it("does not see below a different parent", async () => {
      const { ask } = await setup({ "/b/c": "bob" });
      assert.equal(await ask("/a", "alice"), "none");
    });

    t.it("answers bound when limit + 1 records below all belong to the owner", async () => {
      const { ask } = await setup({ "/a/1": "alice", "/a/2": "alice", "/a/3": "alice" });
      assert.equal(await ask("/a", "alice", 2), "bound");
    });

    t.it(
      "answers none when exactly limit records are below and all belong to the owner",
      async () => {
        const { ask } = await setup({ "/a/1": "alice", "/a/2": "alice" });
        assert.equal(await ask("/a", "alice", 2), "none");
      },
    );

    t.it("answers found, not bound, when every record read is foreign", async () => {
      const { ask } = await setup({ "/a/1": "bob", "/a/2": "bob", "/a/3": "bob" });
      assert.equal(await ask("/a", "alice", 2), "found");
    });

    t.it("accepts a trailing unaborted { signal } and answers as without one", async () => {
      const { s } = await setup({ "/a/b": "bob" });
      assert.ok(s.foreignBelow);
      const o = { signal: new AbortController().signal };
      assert.equal(await s.foreignBelow("/a", "alice", 1000, o), "found");
    });
  });
}
