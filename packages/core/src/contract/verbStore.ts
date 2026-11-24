import assert from "node:assert/strict";
import type { VerbHeader, VerbRecord, VerbStore } from "../index.ts";
import type { TestApi } from "./index.ts";

type Factory = () => VerbStore | Promise<VerbStore>;
const enc = (s: string) => new TextEncoder().encode(s);

// A view into the middle of a larger buffer: the aliasing hazard of a pooled Node allocation, with no Node import.
function bytes(text: string): Uint8Array {
  const src = enc(text);
  const view = new Uint8Array(new ArrayBuffer(64), 8, src.length);
  view.set(src);
  return view;
}

// Any Uint8Array passes, a Node subclass included; deepEqual would compare prototypes.
function assertBytes(got: Uint8Array | undefined, want: Uint8Array, msg?: string) {
  assert.ok(got instanceof Uint8Array, msg ?? "bytes come back as a Uint8Array");
  assert.deepEqual([...got], [...want], msg);
}

// Every header across all pages; each page with a `next` must hold something, or a caller loops for nothing.
async function walk(s: VerbStore, verb?: string): Promise<VerbHeader[][]> {
  const pages: VerbHeader[][] = [];
  const sent = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await s.list(verb, cursor);
    pages.push(page.items);
    // A cursor sent twice is a walk that never ends; the core refuses such a store.
    if (page.next !== undefined)
      assert.ok(!sent.has(page.next), "next is not a cursor already sent");
    if (page.next !== undefined) sent.add(page.next);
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
export function verbStoreContract(t: TestApi, name: string, make: Factory) {
  t.describe(`VerbStore contract: ${name}`, () => {
    t.it("declares atomicConditional", async () => {
      assert.equal(typeof (await make()).atomicConditional, "boolean");
    });

    // The core caps a pattern at 1024 bytes and a verb name at 256; a database store must keep both at the cap.
    t.it("keeps a pattern of 1024 bytes and a name of 256 bytes", async () => {
      const s = await make();
      assert.ok(s.put, "a writable store has put");
      const pattern = "p".repeat(1024);
      const name = `v${"n".repeat(255)}`;
      assert.equal(typeof (await s.put(rec({ pattern, name }), null)), "string");
      assertBytes((await s.get(pattern, name))?.code, rec().code);
    });

    t.it("returns undefined and an empty list when nothing is deployed", async () => {
      const s = await make();
      assert.equal(await s.get("/animals/dogs", "noise"), undefined);
      assert.deepEqual(await flat(s), []);
    });

    t.it(
      "create-only: the second create at one pattern and name is refused and changes nothing",
      async () => {
        const s = await make();
        assert.ok(s.put, "a writable store has put");
        const v = await s.put(rec(), null);
        assert.equal(typeof v, "string");
        assert.equal(await s.put(rec({ owner: "mallory", code: enc("evil") }), null), false);
        const got = await s.get("/animals/dogs", "noise");
        assert.equal(got?.owner, "alice");
        assertBytes(got?.code, enc("export default () => 'woof'"));
      },
    );

    t.it("returns the version it stored, and get reports the same one", async () => {
      const s = await make();
      const v = await s.put?.(rec(), null);
      assert.equal(typeof v, "string");
      assert.equal((await s.get("/animals/dogs", "noise"))?.version, v);
    });

    t.it("replaces only at the version it is given", async () => {
      const s = await make();
      const v1 = (await s.put?.(rec(), null)) as string;
      const v2 = (await s.put?.(rec({ code: enc("two") }), v1)) as string;
      assert.notEqual(v2, v1);
      assert.equal(await s.put?.(rec({ owner: "mallory", code: enc("evil") }), v1), false);
      const got = await s.get("/animals/dogs", "noise");
      assertBytes(got?.code, enc("two"));
      assert.equal(got?.owner, "alice");
    });

    t.it("refuses a version-conditioned put where nothing is deployed", async () => {
      const s = await make();
      assert.equal(await s.put?.(rec(), "no-such-version"), false);
      assert.equal(await s.get("/animals/dogs", "noise"), undefined);
    });

    // One trusted hash per runner pin (ADR 0015); the order is part of the data, the oldest pin first.
    t.it("round-trips artifactHashes in order, and keeps them off the list headers", async () => {
      const s = await make();
      const artifactHashes = [
        { pin: "pin-2", sha256: "cd".repeat(32) },
        { pin: "pin-1", sha256: "ab".repeat(32) },
        { pin: "pin-3", sha256: "ef".repeat(32) },
      ];
      await s.put?.(rec({ lang: "application/wasm", artifactHashes }), null);
      const got = await s.get("/animals/dogs", "noise");
      assert.deepEqual(got?.artifactHashes, artifactHashes);
      const replaced = [{ pin: "pin-9", sha256: "01".repeat(32) }];
      await s.put?.(
        rec({ lang: "application/wasm", artifactHashes: replaced }),
        got?.version ?? null,
      );
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.artifactHashes, replaced);
      const listed = await flat(s);
      assert.equal(listed.length, 1, "the one verb comes back, so the loop checks something");
      for (const h of listed)
        assert.equal("artifactHashes" in h, false, "list must not carry the hashes");
    });

    // A component's imports ride in the declarations (ADR 0015 section 3); a store that flattens or drops
    // the array would silently grant a verb the wrong interfaces.
    t.it("round-trips declarations.imports in order, in get and in list", async () => {
      const s = await make();
      const imports = ["rest-act:plugin/compose", "rest-act:plugin/host", "rest-act:plugin/types"];
      await s.put?.(
        rec({ lang: "application/wasm", declarations: { kind: "action", imports } }),
        null,
      );
      assert.deepEqual((await s.get("/animals/dogs", "noise"))?.declarations.imports, imports);
      assert.deepEqual((await flat(s))[0]?.declarations.imports, imports);
    });

    t.it("lists headers without the code, and filters by verb name", async () => {
      const s = await make();
      await s.put?.(rec(), null);
      await s.put?.(rec({ pattern: "/cats", name: "purr" }), null);
      const all = await flat(s);
      assert.equal(all.length, 2);
      for (const h of all) assert.equal("code" in h, false, "list must not carry code");
      const only = await flat(s, "purr");
      assert.deepEqual(only.map(route), ["/cats:purr"]);
    });

    t.it("list pages hold every header exactly once", async () => {
      const s = await make();
      const want = ["/a", "/b", "/c", "/d", "/e"].map((p) => `${p}:noise`);
      for (const p of ["/a", "/b", "/c", "/d", "/e"]) await s.put?.(rec({ pattern: p }), null);
      assert.deepEqual((await flat(s)).map(route).sort(), want);
    });

    t.it("list(name) filters on every page", async () => {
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

    t.it("a header deleted between page reads does not make list skip another", async () => {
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

    t.it("a header created between page reads is not repeated", async () => {
      const s = await make();
      const pats = ["/a", "/b", "/c", "/d", "/e", "/f"];
      for (const p of pats) await s.put?.(rec({ pattern: p }), null);
      const first = await s.list();
      // Sorts before every header already read: an offset cursor repeats one, a keyset cursor does not.
      await s.put?.(rec({ pattern: "/0" }), null);
      const seen = first.items.map(route);
      for (let c = first.next; c !== undefined; ) {
        const page = await s.list(undefined, c);
        seen.push(...page.items.map(route));
        c = page.next;
        assert.ok(seen.length < 100, "paging ends");
      }
      assert.equal(new Set(seen).size, seen.length, "no header twice");
      for (const p of pats) assert.equal(seen.filter((r) => r === `${p}:noise`).length, 1, p);
    });

    t.it(
      "keys are exact: case, trailing space, % _ and a quote each name their own verb",
      async () => {
        const s = await make();
        const pats = ["/K", "/k", "/k ", "/a%", "/a_", "/a'b"];
        for (const p of pats) {
          assert.equal(
            typeof (await s.put?.(rec({ pattern: p, owner: `o${p}` }), null)),
            "string",
            p,
          );
        }
        for (const p of pats) assert.equal((await s.get(p, "noise"))?.owner, `o${p}`, p);
        assert.deepEqual((await flat(s)).map(route).sort(), pats.map((p) => `${p}:noise`).sort());
      },
    );

    t.it(
      "names are exact: two names that differ only in case are two verbs at one pattern",
      async () => {
        const s = await make();
        for (const n of ["noise", "nOise"]) {
          assert.equal(
            typeof (await s.put?.(rec({ name: n, owner: `o-${n}` }), null)),
            "string",
            n,
          );
        }
        for (const n of ["noise", "nOise"]) {
          assert.equal((await s.get("/animals/dogs", n))?.owner, `o-${n}`, n);
        }
        assert.deepEqual((await flat(s)).map(route).sort(), [
          "/animals/dogs:nOise",
          "/animals/dogs:noise",
        ]);
      },
    );

    for (const [x, y] of [
      ["/k\ud800", "/k\ud801"],
      ["/k\u0000a", "/k\u0000b"],
      ["/k\u0000", "/k"],
    ] as const) {
      t.it(
        `ill-formed patterns stay distinct or are refused: ${JSON.stringify([x, y])}`,
        async () => {
          const s = await make();
          const attempt = async (pattern: string, owner: string) => {
            try {
              return { ok: true as const, value: await s.put?.(rec({ pattern, owner }), null) };
            } catch {
              return { ok: false as const };
            }
          };
          const first = await attempt(x, "first");
          if (!first.ok) return;
          assert.equal(typeof first.value, "string");
          const second = await attempt(y, "second");
          if (second.ok)
            assert.equal(
              typeof second.value,
              "string",
              "a create is never refused for another key",
            );
          assert.equal((await s.get(x, "noise"))?.owner, "first");
          if (second.ok) assert.equal((await s.get(y, "noise"))?.owner, "second");
        },
      );
    }

    t.it("an owner is stored exactly or refused; null reads back null", async () => {
      const s = await make();
      let stored = true;
      try {
        await s.put?.(rec({ pattern: "/odd", owner: "u\ud800" }), null);
      } catch {
        stored = false;
      }
      if (stored) assert.equal((await s.get("/odd", "noise"))?.owner, "u\ud800");
      assert.equal(typeof (await s.put?.(rec({ pattern: "/nil", owner: null }), null)), "string");
      assert.equal((await s.get("/nil", "noise"))?.owner, null);
    });

    t.it("a list page is never empty while next is set", async () => {
      const s = await make();
      for (const p of ["/a", "/b", "/c"]) await s.put?.(rec({ pattern: p }), null);
      const pages = await walk(s); // walk fails on an empty page that carries next
      assert.equal(pages.flat().length, 3);
    });

    t.it(
      "races: of many concurrent creates at one route exactly one wins and owns it",
      async () => {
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
      },
    );

    t.it("races: of many concurrent replacements at one version exactly one wins", async () => {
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
      assertBytes((await s.get("/animals/dogs", "noise"))?.code, enc(`c${winners[0]?.i}`));
    });

    t.it("deletes only at the current version", async () => {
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

    t.it("never reuses a version: a recreated verb differs from every earlier one", async () => {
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

    t.it("copies on the way in and out: callers cannot edit a stored record", async () => {
      const s = await make();
      // A view over a larger buffer is the input most likely to be aliased rather than copied.
      const code = bytes("woof");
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
