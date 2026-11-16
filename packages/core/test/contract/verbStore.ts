import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbRecord, VerbStore } from "../../src/index.ts";

type Factory = () => VerbStore | Promise<VerbStore>;
const enc = (s: string) => new TextEncoder().encode(s);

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
      assert.deepEqual(await s.list(), []);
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

    // A component's imports ride in the declarations (ADR 0015 section 3); a store that flattens or drops
    // the array would silently grant a verb the wrong interfaces.
    it("round-trips declarations.imports in order, in get and in list", async () => {
      const s = await make();
      const imports = ["rest-act:plugin/compose", "rest-act:plugin/host", "rest-act:plugin/types"];
      await s.put?.(
        rec({ lang: "application/wasm", declarations: { kind: "action", imports } }),
        null,
      );
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.declarations.imports, imports);
      assert.deepEqual((await s.list())[0]?.declarations.imports, imports);
    });

    it("lists headers without the code, and filters by verb name", async () => {
      const s = await make();
      await s.put?.(rec(), null);
      await s.put?.(rec({ pattern: "/cats", name: "purr" }), null);
      const all = await s.list();
      assert.equal(all.length, 2);
      for (const h of all) assert.equal("code" in h, false, "list must not carry code");
      const only = await s.list("purr");
      assert.deepEqual(
        only.map((h) => `${h.pattern}:${h.name}`),
        ["/cats:purr"],
      );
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
      ((await s.list())[0]?.declarations.tags as string[] | undefined)?.push("evil");
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.declarations.tags, ["a"]);
    });
  });
}
