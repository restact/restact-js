import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbRecord, VerbStore } from "../../src/index.ts";

type Factory = () => VerbStore | Promise<VerbStore>;
const enc = (s: string) => new TextEncoder().encode(s);

// Every header across all pages; each page with a `next` must hold something, or a caller loops for nothing.
async function walk(s: VerbStore, verb?: string): Promise<VerbHeader[][]> {
  const pages: VerbHeader[][] = [];
  let cursor: string | undefined;
  do {
    const page = await s.list(verb, cursor);
    pages.push(page.items);
    cursor = page.next;
    if (cursor !== undefined)
      assert.ok(page.items.length > 0, "a page with next set is never empty");
    assert.ok(pages.length < 100, "paging ends");
  } while (cursor !== undefined);
  return pages;
}
const flat = async (s: VerbStore, verb?: string) => (await walk(s, verb)).flat();
const route = (h: VerbHeader) => `${h.pattern}:${h.name}`;

function rec(over: Partial<Omit<VerbRecord, "version">> = {}): Omit<VerbRecord, "version"> {
  return {
    pattern: "/animals/dogs",
    name: "noise",
    declarations: { kind: "function" },
    owner: "alice",
    lang: "javascript",
    code: enc("export default () => 'woof'"),
    ...over,
  };
}

// Runs against any VerbStore so a host's registry is held to the same contract.
export function verbStoreContract(name: string, make: Factory) {
  describe(`VerbStore contract: ${name}`, () => {
    it("declares atomicConditional", async () => {
      assert.equal(typeof (await make()).atomicConditional, "boolean");
    });

    it("returns undefined and an empty list when nothing is deployed", async () => {
      const s = await make();
      assert.equal(await s.get("/animals/dogs", "noise"), undefined);
      assert.deepEqual(await flat(s), []);
    });

    it("create-only: the second create at one pattern and name is refused and changes nothing", async () => {
      const s = await make();
      assert.ok(s.put, "a writable store has put");
      const v = await s.put(rec(), null);
      assert.equal(typeof v, "string");
      assert.equal(await s.put(rec({ owner: "mallory", code: enc("evil") }), null), false);
      const got = await s.get("/animals/dogs", "noise");
      assert.equal(got?.owner, "alice");
      assert.deepEqual(got?.code, enc("export default () => 'woof'"));
    });

    it("returns the version it stored, and get reports the same one", async () => {
      const s = await make();
      const v = await s.put?.(rec(), null);
      assert.equal(typeof v, "string");
      assert.equal((await s.get("/animals/dogs", "noise"))?.version, v);
    });

    it("replaces only at the version it is given", async () => {
      const s = await make();
      const v1 = (await s.put?.(rec(), null)) as string;
      const v2 = (await s.put?.(rec({ code: enc("two") }), v1)) as string;
      assert.notEqual(v2, v1);
      assert.equal(await s.put?.(rec({ owner: "mallory", code: enc("evil") }), v1), false);
      const got = await s.get("/animals/dogs", "noise");
      assert.deepEqual(got?.code, enc("two"));
      assert.equal(got?.owner, "alice");
    });

    it("refuses a version-conditioned put where nothing is deployed", async () => {
      const s = await make();
      assert.equal(await s.put?.(rec(), "no-such-version"), false);
      assert.equal(await s.get("/animals/dogs", "noise"), undefined);
    });

    it("keeps wasm bookkeeping fields on the record", async () => {
      const s = await make();
      await s.put?.(
        rec({ lang: "application/wasm", artifactSha256: "ab".repeat(32), runnerPin: "pin-1" }),
        null,
      );
      const got = await s.get("/animals/dogs", "noise");
      assert.equal(got?.artifactSha256, "ab".repeat(32));
      assert.equal(got?.runnerPin, "pin-1");
    });

    it("lists headers without the code, and filters by verb name", async () => {
      const s = await make();
      await s.put?.(rec(), null);
      await s.put?.(rec({ pattern: "/cats", name: "purr" }), null);
      const all = await flat(s);
      assert.equal(all.length, 2);
      for (const h of all) assert.equal("code" in h, false, "list must not carry code");
      const only = await flat(s, "purr");
      assert.deepEqual(only.map(route), ["/cats:purr"]);
    });

    it("list pages hold every header exactly once", async () => {
      const s = await make();
      const want = ["/a", "/b", "/c", "/d", "/e"].map((p) => `${p}:noise`);
      for (const p of ["/a", "/b", "/c", "/d", "/e"]) await s.put?.(rec({ pattern: p }), null);
      assert.deepEqual((await flat(s)).map(route).sort(), want);
    });

    it("list(name) filters on every page", async () => {
      const s = await make();
      for (const p of ["/a", "/b", "/c", "/d"]) {
        await s.put?.(rec({ pattern: p, name: "purr" }), null);
        await s.put?.(rec({ pattern: p, name: "noise" }), null);
      }
      const pages = await walk(s, "purr");
      assert.deepEqual(
        pages.flat().map(route).sort(),
        ["/a", "/b", "/c", "/d"].map((p) => `${p}:purr`),
      );
    });

    it("a header deleted between page reads does not make list skip another", async () => {
      const s = await make();
      const pats = ["/a", "/b", "/c", "/d", "/e", "/f"];
      for (const p of pats) await s.put?.(rec({ pattern: p }), null);
      const first = await s.list();
      const gone = first.items[0] as VerbHeader;
      assert.equal(await s.delete?.(gone.pattern, gone.name, gone.version), true);
      const seen = first.items.map(route);
      for (let c = first.next; c !== undefined; ) {
        const page = await s.list(undefined, c);
        seen.push(...page.items.map(route));
        c = page.next;
        assert.ok(seen.length < 100, "paging ends");
      }
      const kept = pats.filter((p) => p !== gone.pattern).map((p) => `${p}:noise`);
      assert.deepEqual(
        seen.filter((r) => r !== route(gone)).sort(),
        kept,
        "every header never deleted appears exactly once",
      );
      assert.equal(
        seen.filter((r) => r === route(gone)).length,
        1,
        "the deleted one is not listed again",
      );
    });

    it("a list page is never empty while next is set", async () => {
      const s = await make();
      for (const p of ["/a", "/b", "/c"]) await s.put?.(rec({ pattern: p }), null);
      const pages = await walk(s); // walk fails on an empty page that carries next
      assert.equal(pages.flat().length, 3);
    });

    it("races: of many concurrent creates at one route exactly one wins and owns it", async () => {
      const s = await make();
      const results = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => ({
          o: `u${i}`,
          r: await s.put?.(rec({ owner: `u${i}` }), null),
        })),
      );
      const winners = results.filter((x) => x.r !== false);
      assert.equal(winners.length, 1);
      assert.equal((await s.get("/animals/dogs", "noise"))?.owner, winners[0]?.o);
    });

    it("races: of many concurrent replacements at one version exactly one wins", async () => {
      const s = await make();
      const v = (await s.put?.(rec(), null)) as string;
      const results = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => ({
          i,
          r: await s.put?.(rec({ code: enc(`c${i}`) }), v),
        })),
      );
      const winners = results.filter((x) => x.r !== false);
      assert.equal(winners.length, 1);
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.code, enc(`c${winners[0]?.i}`));
    });

    it("deletes only at the current version", async () => {
      const s = await make();
      assert.ok(s.delete, "a writable store has delete");
      const v1 = (await s.put?.(rec(), null)) as string;
      const v2 = (await s.put?.(rec({ code: enc("two") }), v1)) as string;
      assert.equal(await s.delete("/animals/dogs", "noise", v1), false, "stale version");
      assert.ok(await s.get("/animals/dogs", "noise"));
      assert.equal(await s.delete("/animals/dogs", "noise", v2), true);
      assert.equal(await s.get("/animals/dogs", "noise"), undefined);
      assert.equal(await s.delete("/animals/dogs", "noise", v2), false);
    });

    it("never reuses a version: a recreated verb differs from every earlier one", async () => {
      const s = await make();
      const seen: string[] = [];
      let v = (await s.put?.(rec(), null)) as string;
      seen.push(v);
      for (let i = 0; i < 3; i++) {
        await s.delete?.("/animals/dogs", "noise", v);
        v = (await s.put?.(rec({ code: enc(`c${i}`) }), null)) as string;
        assert.ok(!seen.includes(v), `version ${v} was reused`);
        seen.push(v);
      }
      assert.equal(await s.put?.(rec({ owner: "mallory" }), seen[0] as string), false);
      assert.equal(await s.delete?.("/animals/dogs", "noise", seen[0] as string), false);
      assert.equal((await s.get("/animals/dogs", "noise"))?.owner, "alice");
    });

    it("stores exactly the code bytes, not the pool a Node Buffer sits in", async () => {
      const s = await make();
      await s.put?.(rec({ code: Buffer.from("woof") }), null);
      const got = await s.get("/animals/dogs", "noise");
      assert.equal(got?.code.buffer.byteLength, got?.code.byteLength);
    });

    it("copies on the way in and out: callers cannot edit a stored record", async () => {
      const s = await make();
      // A Node Buffer is the input most likely to be aliased rather than copied.
      const code = Buffer.from("woof");
      const declarations = { kind: "function", tags: ["a"] };
      await s.put?.(rec({ code, declarations }), null);
      code[0] = 0;
      declarations.tags.push("evil");
      const got = await s.get("/animals/dogs", "noise");
      assert.equal(new TextDecoder().decode(got?.code), "woof");
      assert.deepEqual(got?.declarations, { kind: "function", tags: ["a"] });
      if (got) {
        got.code[1] = 0;
        (got.declarations.tags as string[]).push("evil");
      }
      const again = await s.get("/animals/dogs", "noise");
      assert.equal(new TextDecoder().decode(again?.code), "woof");
      assert.deepEqual(again?.declarations, { kind: "function", tags: ["a"] });
      ((await s.list()).items[0]?.declarations.tags as string[] | undefined)?.push("evil");
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.declarations.tags, ["a"]);
    });
  });
}
