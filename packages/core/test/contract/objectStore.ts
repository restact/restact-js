import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../../src/index.ts";

type Factory = () => ObjectStore | Promise<ObjectStore>;
const body = (owner: string | null, n = 0) => ({ owner, members: { n } });

// Runs against any ObjectStore so a host's store (#6) is held to the same contract. `children` is optional on the
// interface, so its cases skip on a store without it.
export function objectStoreContract(name: string, make: Factory) {
  describe(`ObjectStore contract: ${name}`, () => {
    it("declares what it guarantees", async () => {
      const s = await make();
      assert.equal(typeof s.atomicConditional, "boolean");
      assert.ok(["eventual", "conditional"].includes(s.consistency));
    });

    it("returns undefined for an absent object", async () => {
      const s = await make();
      assert.equal(await s.getObject("/a/b"), undefined);
    });

    it("create-only: the first creates, the second is refused and changes nothing", async () => {
      const s = await make();
      assert.ok(s.putObject, "a writable store has putObject");
      const v = await s.putObject("/a", body("alice", 1), null);
      assert.equal(typeof v, "string");
      assert.equal(await s.putObject("/a", body("bob", 2), null), false);
      const got = await s.getObject("/a");
      assert.equal(got?.owner, "alice");
      assert.deepEqual(got?.members, { n: 1 });
    });

    it("returns the version it stored, and getObject reports the same one", async () => {
      const s = await make();
      const v = await s.putObject?.("/a", body("alice"), null);
      assert.equal(typeof v, "string");
      assert.equal((await s.getObject("/a"))?.version, v);
    });

    it("replaces only at the version it is given", async () => {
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

    it("refuses a version-conditioned write to an absent object", async () => {
      const s = await make();
      assert.equal(await s.putObject?.("/a", body("alice"), "no-such-version"), false);
      assert.equal(await s.getObject("/a"), undefined);
    });

    it("stores owner and policy beside the members, never inside them", async () => {
      const s = await make();
      const policy = { read: ["public"] };
      await s.putObject?.("/a", { owner: "alice", policy, members: { k: "v" } }, null);
      const got = await s.getObject("/a");
      assert.deepEqual(got?.policy, policy);
      assert.deepEqual(got?.members, { k: "v" });
    });

    it("races: of many concurrent creates exactly one wins and owns the object", async () => {
      const s = await make();
      const owners = Array.from({ length: 8 }, (_, i) => `u${i}`);
      const results = await Promise.all(
        owners.map(async (o) => ({ o, r: await s.putObject?.("/race", body(o), null) })),
      );
      const winners = results.filter((x) => x.r !== false);
      assert.equal(winners.length, 1);
      assert.equal((await s.getObject("/race"))?.owner, winners[0]?.o);
    });

    it("races: of many concurrent replacements at one version exactly one wins", async () => {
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

    it("deletes only at the current version", async () => {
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

    it("lets a deleted path be created again", async () => {
      const s = await make();
      const v = (await s.putObject?.("/a", body("alice"), null)) as string;
      await s.deleteObject?.("/a", v);
      assert.equal(typeof (await s.putObject?.("/a", body("bob"), null)), "string");
      assert.equal((await s.getObject("/a"))?.owner, "bob");
    });

    it("getAccess, when present, agrees with getObject and carries no members", async () => {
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

    it("never reuses a version: a recreated path differs from every earlier one", async () => {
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
      assert.equal(await s.putObject?.("/a", body("mallory"), seen[0] as string), false);
      assert.equal(await s.deleteObject?.("/a", seen[0] as string), false);
      assert.equal((await s.getObject("/a"))?.owner, "alice");
    });

    it("copies on the way in and out: callers cannot edit a stored value", async () => {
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
      let cursor: string | undefined;
      for (let i = 0; i < 100; i++) {
        const page = await s.children(parent, cursor);
        if (page.next !== undefined) assert.ok(page.items.length > 0, "empty page with next");
        keys.push(...page.items);
        if (page.next === undefined) return keys;
        cursor = page.next;
      }
      return assert.fail("children never ended");
    };
    const seed = async (s: ObjectStore, paths: string[]) => {
      for (const p of paths) await s.putObject?.(p, body("alice"), null);
    };

    it("children lists direct children with stored data once each, not deeper or sibling keys", async (t) => {
      const s = await make();
      if (!s.children) return t.skip("no children");
      await seed(s, ["/a", "/a/b", "/a/b/c", "/a/d", "/ab", "/a/e/f"]);
      const keys = await walk(s, "/a");
      assert.deepEqual([...keys].sort(), ["/a/b", "/a/d"]);
      assert.equal(new Set(keys).size, keys.length, "each once");
    });

    it("children of a parent with none gives no items and no next", async (t) => {
      const s = await make();
      if (!s.children) return t.skip("no children");
      await seed(s, ["/a"]);
      for (const parent of ["/a", "/nothing"]) {
        const page = await s.children(parent);
        assert.deepEqual(page.items, []);
        assert.equal(page.next, undefined);
      }
    });

    it("children lists a child whether or not the parent is stored", async (t) => {
      const s = await make();
      if (!s.children) return t.skip("no children");
      await seed(s, ["/p/x"]);
      assert.deepEqual(await walk(s, "/p"), ["/p/x"]);
    });

    it("children no longer lists a deleted child", async (t) => {
      const s = await make();
      if (!s.children) return t.skip("no children");
      await seed(s, ["/a/b", "/a/d"]);
      const v = (await s.getObject("/a/b"))?.version as string;
      await s.deleteObject?.("/a/b", v);
      assert.deepEqual(await walk(s, "/a"), ["/a/d"]);
    });
  });
}
