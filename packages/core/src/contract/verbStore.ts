import assert from "node:assert/strict";
import type { ObjectStore, VerbHeader, VerbRecord, VerbStore } from "../index.ts";
import type { TestApi } from "./index.ts";
import { verbUsage } from "./usage.ts";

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

const segs = (p: string) => (p === "" ? [] : p.split("/"));
// The contract's match rule, written out once: no deeper than the path, each segment equal or `{id}`.
function matches(pattern: string, path: string): boolean {
  const ps = segs(pattern);
  const xs = segs(path);
  return ps.length <= xs.length && ps.every((s, i) => s === "{id}" || s === xs[i]);
}

// `candidates` is required, so a store without it fails here by name instead of with a TypeError.
async function ask(s: VerbStore, path: string, name?: string): Promise<VerbHeader[]> {
  assert.equal(typeof s.candidates, "function", "VerbStore.candidates is required");
  const got = await (name === undefined ? s.candidates(path) : s.candidates(path, name));
  assert.ok(Array.isArray(got), "candidates answers one array");
  // A header is the index entry: the record's bytes and the fields that only a get serves stay out of it.
  for (const h of got) {
    for (const k of ["code", "lang", "artifactHashes"]) {
      assert.equal(k in h, false, `candidates must not carry ${k}`);
    }
  }
  return got;
}

// Rethrows a failure with the context in front, so a loop over paths and forms names the one that failed.
async function within(context: string, f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch (e) {
    throw new Error(`${context}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

// Extra headers are allowed; every match must be there, once. A literal `{id}` path segment matches a `{id}`
// pattern segment one way only, so it must not come back twice.
function assertCovers(
  got: VerbHeader[],
  entries: readonly (readonly [string, string])[],
  path: string,
  name: string | undefined,
  label: string,
) {
  const have = got.map(route);
  for (const [p, n] of entries) {
    if (!matches(p, path) || (name !== undefined && n !== name)) continue;
    assert.equal(
      have.filter((r) => r === `${p}:${n}`).length,
      1,
      `${label}: ${JSON.stringify(p)}:${n} appears once for path ${JSON.stringify(path)}`,
    );
  }
}

async function seedAll(s: VerbStore, entries: readonly (readonly [string, string])[]) {
  assert.ok(s.put, "a writable store has put");
  for (const [pattern, name] of entries) {
    assert.equal(typeof (await s.put(rec({ pattern, name, owner: "alice" }), null)), "string");
  }
}

// Mulberry32: a fixed seed makes a failing catalog reproducible.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CATALOG: readonly (readonly [string, string])[] = [
  ["", "v"],
  ["a", "v"],
  ["a", "w"],
  ["a/b", "v"],
  ["a/{id}", "v"],
  ["a/b/c", "v"],
  ["a/b/c", "w"],
  // Sorts between "a/b" and "a/b/", so a range scan on the prefix reaches it without it matching.
  ["a/b-x", "v"],
  ["a/b/c/d", "v"],
  ["{id}", "v"],
  ["{id}/b", "v"],
  ["a/{id}/c", "v"],
  ["x/y/z/w", "v"],
  // A literal branch that dead-ends for d/e/q while the wildcard branch matches.
  ["d", "v"],
  ["d/e/f", "v"],
  ["d/{id}/q", "v"],
  ["K", "v"],
  ["k", "v"],
  ["a%", "v"],
  ["a_", "v"],
  ["a'b", "v"],
  ["p/q", "w"],
];
const PATHS = [
  "",
  "a",
  "a/b",
  "a/b/c",
  "a/b/c/d",
  "a/b/c/d/e/f",
  "a/b-x",
  "a/b/x",
  "a/q",
  "a/{id}",
  "{id}",
  "{id}/b",
  "x",
  "x/y",
  "x/y/z/w",
  "d/e/q",
  "d/e/f",
  "d/g/q",
  "K",
  "k",
  "A",
  "a%",
  "a_",
  "a'b",
  "a%25",
  "zz",
  "p/q/r",
];

const WRITERS = { codeBy: "bob", declBy: "carol" } satisfies Pick<VerbHeader, "codeBy" | "declBy">;
const fullOf = (h: VerbHeader | undefined) => h?.codeFullAuthority;
const writersOf = (h: VerbHeader | undefined) => ({ codeBy: h?.codeBy, declBy: h?.declBy });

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

// A store pair built together: the bound cases need the ObjectStore the VerbStore ties its writes to.
type PairFactory = () =>
  | { verbs: VerbStore; objects: ObjectStore }
  | Promise<{ verbs: VerbStore; objects: ObjectStore }>;

type CallOpts = { signal?: AbortSignal };

// Runs against any VerbStore so a host's registry is held to the same contract. `pair` opts in to the optional
// members putBound, anchors and anchored: TestApi has no skip, so a store that omits `pair` does not register those
// cases, and one that passes `pair` without the members fails them by name.
export function verbStoreContract(t: TestApi, name: string, make: Factory, pair?: PairFactory) {
  if (pair) boundVerbCases(t, name, pair);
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

    // #396: who last wrote a verb's code and declarations rides on the record, in get, list and candidates.
    t.it("round-trips codeBy and declBy through get and list", async () => {
      const s = await make();
      await s.put?.(rec(WRITERS), null);
      assert.deepEqual(writersOf(await s.get("/animals/dogs", "noise")), WRITERS, "get");
      assert.deepEqual(writersOf((await flat(s))[0]), WRITERS, "list");
    });

    // ADR 0038 section 6: codeFullAuthority rides beside codeBy and is compared strictly, as the run-time check does.
    t.it("round-trips codeFullAuthority through get and list", async () => {
      const s = await make();
      await s.put?.(rec({ ...WRITERS, codeFullAuthority: true }), null);
      assert.equal(fullOf(await s.get("/animals/dogs", "noise")), true, "get");
      assert.equal(fullOf((await flat(s))[0]), true, "list");
    });

    // ADR 0043: the owner each exact edge reached rides on the record, read through get.
    t.it("round-trips callOwners through get, and a put without it reads none back", async () => {
      const s = await make();
      const pins = { "ws/1:render": "alice", "lib:fmt": "zed" };
      const v1 = (await s.put?.(
        rec({ callOwners: pins } as unknown as Parameters<typeof rec>[0]),
        null,
      )) as string;
      const got = (await s.get("/animals/dogs", "noise")) as { callOwners?: unknown } | undefined;
      assert.deepEqual(got?.callOwners, pins, "get");
      assert.equal(typeof (await s.put?.(rec(), v1)), "string", "the replacing put wins");
      const after = (await s.get("/animals/dogs", "noise")) as { callOwners?: unknown } | undefined;
      assert.equal(after?.callOwners, undefined, "a put without it leaves none");
    });

    t.it("candidates: carries codeFullAuthority", async () => {
      const s = await make();
      await s.put?.(rec({ ...WRITERS, codeFullAuthority: true, pattern: "animals/dogs" }), null);
      const got = await ask(s, "animals/dogs/fido", "noise");
      assert.equal(got.length, 1, "the record is a candidate for its own path");
      assert.equal(fullOf(got[0]), true);
    });

    t.it("a put without the mark over a marked record reads none back", async () => {
      const s = await make();
      const v1 = (await s.put?.(rec({ ...WRITERS, codeFullAuthority: true }), null)) as string;
      assert.equal(typeof (await s.put?.(rec(WRITERS), v1)), "string", "the replacing put wins");
      assert.equal(fullOf(await s.get("/animals/dogs", "noise")), undefined, "get");
      assert.equal(fullOf((await flat(s))[0]), undefined, "list");
    });

    // Named for candidates so the suite's own sabotage checks attribute a store that drops it to a candidates case.
    t.it("candidates: carries codeBy and declBy", async () => {
      const s = await make();
      // pattern form has no leading slash; a store that matches strictly would answer nothing for rec()'s default
      await s.put?.(rec({ ...WRITERS, pattern: "animals/dogs" }), null);
      const got = await ask(s, "animals/dogs/fido", "noise");
      assert.equal(got.length, 1, "the record is a candidate for its own path");
      assert.deepEqual(writersOf(got[0]), WRITERS);
    });

    t.it("a record put without writers reads none back", async () => {
      const s = await make();
      await s.put?.(rec(), null);
      const none = { codeBy: undefined, declBy: undefined };
      assert.deepEqual(writersOf(await s.get("/animals/dogs", "noise")), none, "get");
      assert.deepEqual(writersOf((await flat(s))[0]), none, "list");
    });

    // Replace, not merge: a store that merges would keep stale writers, and ownedByCaller would read true.
    t.it("a put without writers over a record with writers reads none back", async () => {
      const s = await make();
      const v1 = (await s.put?.(rec(WRITERS), null)) as string;
      assert.equal(typeof v1, "string");
      const v2 = await s.put?.(rec(), v1);
      assert.equal(typeof v2, "string", "the replacing put wins");
      const none = { codeBy: undefined, declBy: undefined };
      assert.deepEqual(writersOf(await s.get("/animals/dogs", "noise")), none, "get");
      assert.deepEqual(writersOf((await flat(s))[0]), none, "list");
    });

    // Named for candidates so the suite's sabotage checks attribute it correctly.
    t.it(
      "candidates: a put without writers over a record with writers reads none back",
      async () => {
        const s = await make();
        const v1 = (await s.put?.(rec({ ...WRITERS, pattern: "animals/dogs" }), null)) as string;
        const v2 = await s.put?.(rec({ pattern: "animals/dogs" }), v1);
        assert.equal(typeof v2, "string", "the replacing put wins");
        const got = await ask(s, "animals/dogs/fido", "noise");
        assert.equal(got.length, 1, "the record is a candidate for its own path");
        assert.deepEqual(writersOf(got[0]), { codeBy: undefined, declBy: undefined });
      },
    );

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
      // The hashes stay off the candidates headers too, named and unnamed.
      for (const named of [["noise"], []] as const) {
        const heads = await ask(s, "/animals/dogs", ...named);
        assert.ok(heads.length > 0, "candidates answers the verb, so the loop checks something");
      }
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

    // ADR 0041 section 6: a schema is nested JSON in the declarations, with member names a naive store mangles. A store
    // that rebuilds it through a plain object, sorts or flattens it, or aliases the returned value fails here.
    t.it(
      "round-trips nested JSON declarations, __proto__ and constructor members included, in get, list and candidates",
      async () => {
        const s = await make();
        let chain: unknown = { type: "string" };
        for (let i = 0; i < 60; i++) chain = { not: chain };
        const text =
          '{"maximum":9007199254740993,"minimum":-1e300,' +
          '"properties":{"__proto__":{"type":"string"},"constructor":{"type":"integer"},"10":{},"2":{}},' +
          '"description":"é 😀 \\u0000 end","$defs":{"chain":' +
          JSON.stringify(chain) +
          "}}";
        // The expectation is a separate parse of the same text, so a store that keeps the caller's object cannot
        // pass by sharing it with the comparison.
        const x = JSON.parse(text);
        const want = { kind: "function", inputSchema: JSON.parse(text), outputSchema: true };
        await s.put?.(
          rec({ declarations: { kind: "function", inputSchema: x, outputSchema: true } }),
          null,
        );
        const check = (got: Record<string, unknown> | undefined, where: string) => {
          assert.deepEqual(got, want, where);
          const props = ((got ?? {}).inputSchema as { properties: object }).properties;
          assert.ok(Object.hasOwn(props, "__proto__"), `${where}: __proto__ is an own member`);
          assert.equal(Object.getPrototypeOf(props), Object.prototype, where);
        };
        const got = await s.get("/animals/dogs", "noise");
        check(got?.declarations, "get");
        check((await flat(s))[0]?.declarations, "list");
        check((await ask(s, "/animals/dogs", "noise"))[0]?.declarations, "candidates");
        // a value a caller mutates must not reach the next read
        (got?.declarations.inputSchema as { description?: string }).description = "changed";
        (x as { description?: string }).description = "caller changed it after put";
        check((await s.get("/animals/dogs", "noise"))?.declarations, "get after a mutation");
      },
    );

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

    // Candidates (#241): every header that can match a path, found without reading the rest of the registry.
    t.it("candidates: an empty store answers an empty array, named and unnamed", async () => {
      const s = await make();
      assert.deepEqual(await ask(s, "a/b", "v"), []);
      assert.deepEqual(await ask(s, "a/b"), []);
      assert.deepEqual(await ask(s, ""), []);
    });

    t.it("candidates: a store with sync set answers with a value, not a promise", async () => {
      const s = await make();
      if (s.sync !== true) return;
      assert.equal(typeof s.candidates, "function", "VerbStore.candidates is required");
      await seedAll(s, [["a", "v"]]);
      for (const got of [s.candidates("a/b", "v"), s.candidates("a/b")]) {
        assert.equal(typeof (got as { then?: unknown }).then, "undefined", "not thenable");
        assert.ok(Array.isArray(got));
      }
    });

    t.it("candidates: the root pattern matches every path", async () => {
      const s = await make();
      await seedAll(s, [["", "v"]]);
      for (const path of ["", "a", "a/b/c", "{id}", "a%"]) {
        assertCovers(await ask(s, path, "v"), [["", "v"]], path, "v", "named");
        assertCovers(await ask(s, path), [["", "v"]], path, undefined, "unnamed");
      }
    });

    for (const depth of [1, 2, 3, 4]) {
      t.it(
        `candidates: an all-literal and an all-{id} pattern at depth ${depth} both match`,
        async () => {
          const s = await make();
          const lit = Array.from({ length: depth }, (_, i) => `s${i}`).join("/");
          const wild = Array.from({ length: depth }, () => "{id}").join("/");
          const mixed = Array.from({ length: depth }, (_, i) =>
            i === depth - 1 ? "{id}" : `s${i}`,
          ).join("/");
          // At depth 1 the mixed pattern is the wildcard one; a create at a taken route is refused.
          const entries = [...new Set([lit, wild, mixed])].map((p) => [p, "v"] as const);
          await seedAll(s, entries);
          const path = `${lit}/tail`;
          assertCovers(await ask(s, path, "v"), entries, path, "v", "named");
          assertCovers(await ask(s, lit, "v"), entries, lit, "v", "at the pattern's own depth");
        },
      );
    }

    // One seeded store serves every path: each seed is a round trip on a networked store. A failure names the path and
    // the form that failed.
    t.it(
      "candidates: every matching header is present for every path, named and unnamed",
      async () => {
        const s = await make();
        await seedAll(s, CATALOG);
        for (const path of PATHS) {
          const at = (form: string, name: string | undefined) =>
            within(`path ${JSON.stringify(path)}, ${form}`, async () =>
              assertCovers(await ask(s, path, name), CATALOG, path, name, form),
            );
          await at("named v", "v");
          await at("named w", "w");
          await at("unnamed", undefined);
        }
      },
    );

    t.it("candidates: a deleted header is gone and the rest still answer", async () => {
      const s = await make();
      assert.ok(s.delete, "a writable store has delete");
      await seedAll(s, [
        ["a/b", "v"],
        ["a", "v"],
      ]);
      const gone = (await ask(s, "a/b/c", "v")).find((h) => h.pattern === "a/b");
      assert.ok(gone, "present before the delete");
      assert.equal(await s.delete("a/b", "v", gone.version), true);
      const after = (await ask(s, "a/b/c", "v")).map(route);
      assert.ok(!after.includes("a/b:v"), "the deleted header is not returned");
      assert.ok(after.includes("a:v"), "its neighbour is");
      assert.ok(!(await ask(s, "a/b")).map(route).includes("a/b:v"), "unnamed too");
    });

    t.it("candidates: a replaced header answers once, with the new version and owner", async () => {
      const s = await make();
      const v1 = (await s.put?.(
        rec({ pattern: "a/b", name: "v", owner: "alice" }),
        null,
      )) as string;
      const v2 = (await s.put?.(rec({ pattern: "a/b", name: "v", owner: "alice" }), v1)) as string;
      assert.notEqual(v1, v2);
      for (const name of ["v", undefined]) {
        const hit = (await ask(s, "a/b/c", name)).filter((h) => route(h) === "a/b:v");
        assert.equal(hit.length, 1, `once (${name ?? "unnamed"})`);
        assert.equal(hit[0]?.version, v2);
        assert.equal(hit[0]?.owner, "alice");
      }
      assert.ok(await s.delete?.("a/b", "v", v2));
      const v3 = (await s.put?.(rec({ pattern: "a/b", name: "v", owner: "bob" }), null)) as string;
      const hit = (await ask(s, "a/b", "v")).filter((h) => route(h) === "a/b:v");
      assert.deepEqual(
        hit.map((h) => [h.version, h.owner]),
        [[v3, "bob"]],
        "a recreated header carries its own version and owner",
      );
    });

    t.it("candidates: headers carry the declarations and policy a list carries", async () => {
      const s = await make();
      const policy = { read: ["public"] };
      await s.put?.(
        rec({ pattern: "a", name: "v", declarations: { kind: "function" }, policy }),
        null,
      );
      const hit = (await ask(s, "a/b", "v")).find((h) => route(h) === "a:v");
      const listed = (await flat(s)).find((h) => route(h) === "a:v");
      assert.ok(hit && listed);
      assert.deepEqual(hit, listed);
    });

    t.it("candidates: returned headers are copies, and so is the array", async () => {
      const s = await make();
      await s.put?.(
        rec({ pattern: "a", name: "v", declarations: { kind: "function", tags: ["a"] } }),
        null,
      );
      const first = await ask(s, "a/b", "v");
      const h = first.find((x) => route(x) === "a:v");
      assert.ok(h);
      (h.declarations.tags as string[]).push("evil");
      h.declarations.kind = "action";
      h.owner = "mallory";
      first.length = 0;
      const again = (await ask(s, "a/b", "v")).find((x) => route(x) === "a:v");
      assert.deepEqual(again?.declarations, { kind: "function", tags: ["a"] });
      assert.equal(again?.owner, "alice");
      assert.deepEqual((await s.get("a", "v"))?.declarations.tags, ["a"]);
    });

    // The answer must hold every match that a full walk of the registry finds, whatever else it adds.
    t.it(
      "candidates: on a seeded random catalog the matches equal those of a full list walk",
      async () => {
        const next = rng(241);
        const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
        const alpha = ["a", "b", "c", "{id}", "a-b", "B"];
        const names = ["v", "w", "x"];
        const entries = new Map<string, readonly [string, string]>();
        while (entries.size < 80) {
          const depth = Math.floor(next() * 5);
          const pattern = Array.from({ length: depth }, () => pick(alpha)).join("/");
          const name = pick(names);
          entries.set(`${pattern}:${name}`, [pattern, name]);
        }
        const s = await make();
        await seedAll(s, [...entries.values()]);
        const full = await flat(s);
        assert.equal(full.length, 80);
        const walkAlpha = [...alpha, "zz"];
        for (let i = 0; i < 120; i++) {
          const depth = Math.floor(next() * 7);
          const path = Array.from({ length: depth }, () => pick(walkAlpha)).join("/");
          for (const name of [undefined, "v", "w"]) {
            const want = full
              .filter((h) => matches(h.pattern, path) && (name === undefined || h.name === name))
              .map(route)
              .sort();
            const got = (await ask(s, path, name))
              .filter((h) => matches(h.pattern, path) && (name === undefined || h.name === name))
              .map(route)
              .sort();
            assert.deepEqual(got, want, `path ${JSON.stringify(path)} name ${name ?? "(none)"}`);
          }
        }
      },
    );

    // The request deadline (#240): see the object contract. A trailing unaborted `{ signal }` changes no answer.
    t.it(
      "accepts a trailing unaborted { signal } on get, put, list and delete and answers as without one",
      async () => {
        const s = await make();
        const o = { signal: new AbortController().signal };
        assert.ok(s.put && s.delete, "the contract needs a writable store");
        assert.equal(await s.get("/animals/dogs", "noise", o), undefined);
        const v1 = await s.put(rec(), null, o);
        assert.equal(typeof v1, "string");
        assert.equal(
          await s.put(rec({ owner: "bob" }), null, o),
          false,
          "create-only still refuses",
        );
        const got = await s.get("/animals/dogs", "noise", o);
        assert.ok(got);
        assert.equal(got.version, v1);
        assertBytes(got.code, rec().code);
        const listed = await s.list(undefined, undefined, o);
        assert.deepEqual(listed.items.map(route), ["/animals/dogs:noise"]);
        assert.equal(await s.delete("/animals/dogs", "noise", "stale", o), false);
        assert.equal(await s.delete("/animals/dogs", "noise", v1 as string, o), true);
        assert.equal(await s.get("/animals/dogs", "noise", o), undefined);
      },
    );

    // Per-owner usage (#166, ADR 0033 sections 5 and 10): a verb count and the byte length of the stored code. `usage`
    // is optional, so these return early on a store without it; each shipped store has a cell asserting it exists.
    t.it("usage: an owner with nothing, and null, hold zero", async () => {
      const s = await make();
      const usage = verbUsage(s);
      if (!usage) return;
      assert.deepEqual(await usage("alice"), { verbs: 0, bytes: 0 });
      assert.deepEqual(await usage(null), { verbs: 0, bytes: 0 });
    });

    t.it("usage: a script and a byte array each add one verb and their code length", async () => {
      const s = await make();
      const usage = verbUsage(s);
      if (!usage) return;
      const script = enc("export default () => 'é😀'"); // multi-byte: bytes, not characters
      const wasm = new Uint8Array(37).map((_, i) => i); // not text
      await s.put?.(rec({ pattern: "/a", code: script }), null);
      assert.deepEqual(await usage("alice"), { verbs: 1, bytes: script.length });
      await s.put?.(rec({ pattern: "/b", lang: "application/wasm", code: wasm }), null);
      assert.deepEqual(await usage("alice"), { verbs: 2, bytes: script.length + 37 });
    });

    t.it(
      "usage: a redeploy that changes the code length moves the bytes by the difference",
      async () => {
        const s = await make();
        const usage = verbUsage(s);
        if (!usage) return;
        const v1 = (await s.put?.(rec({ code: enc("x".repeat(10)) }), null)) as string;
        const v2 = (await s.put?.(rec({ code: enc("x".repeat(300)) }), v1)) as string;
        assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 300 });
        await s.put?.(rec({ code: enc("x".repeat(4)) }), v2);
        assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 4 });
      },
    );

    t.it(
      "usage: a delete takes away the verb and its code, and the last returns to zero",
      async () => {
        const s = await make();
        const usage = verbUsage(s);
        if (!usage) return;
        const va = (await s.put?.(rec({ pattern: "/a", code: enc("aaa") }), null)) as string;
        const vb = (await s.put?.(rec({ pattern: "/b", code: enc("bbbbb") }), null)) as string;
        assert.equal(await s.delete?.("/a", "noise", va), true);
        assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 5 });
        assert.equal(await s.delete?.("/b", "noise", vb), true);
        assert.deepEqual(await usage("alice"), { verbs: 0, bytes: 0 });
      },
    );

    t.it("usage: a lost create, replace or delete changes nothing", async () => {
      const s = await make();
      const usage = verbUsage(s);
      if (!usage) return;
      const v1 = (await s.put?.(rec({ code: enc("one") }), null)) as string;
      await s.put?.(rec({ code: enc("twotwo") }), v1);
      const held = { verbs: 1, bytes: 6 };
      assert.equal(await s.put?.(rec({ owner: "bob", code: enc("z".repeat(50)) }), null), false);
      assert.equal(await s.put?.(rec({ code: enc("z".repeat(50)) }), v1), false, "stale replace");
      assert.equal(await s.delete?.("/animals/dogs", "noise", v1), false, "stale delete");
      assert.deepEqual(await usage("alice"), held);
      assert.deepEqual(await usage("bob"), { verbs: 0, bytes: 0 });
    });

    t.it("usage: owners are separate, and null is an owner of its own", async () => {
      const s = await make();
      const usage = verbUsage(s);
      if (!usage) return;
      await s.put?.(rec({ pattern: "/a", owner: "alice", code: enc("a") }), null);
      const vb = (await s.put?.(
        rec({ pattern: "/b", owner: "bob", code: enc("bb") }),
        null,
      )) as string;
      await s.put?.(rec({ pattern: "/c", owner: null, code: enc("ccc") }), null);
      assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 1 });
      assert.deepEqual(await usage("bob"), { verbs: 1, bytes: 2 });
      assert.deepEqual(await usage(null), { verbs: 1, bytes: 3 });
      await s.delete?.("/b", "noise", vb);
      assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 1 }, "bob's delete leaves alice's");
      assert.deepEqual(await usage(null), { verbs: 1, bytes: 3 }, "and the null owner's");
    });

    t.it("usage: the figures are of type number", async () => {
      const s = await make();
      const usage = verbUsage(s);
      if (!usage) return;
      await s.put?.(rec(), null);
      for (const owner of ["alice", "nobody", null]) {
        const u = await usage(owner);
        assert.equal(typeof u.verbs, "number");
        assert.equal(typeof u.bytes, "number");
      }
    });

    t.it(
      "usage: sixteen concurrent creates of distinct routes by one owner count exactly sixteen",
      async () => {
        const s = await make();
        const usage = verbUsage(s);
        if (!usage) return;
        const results = await Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            s.put?.(rec({ pattern: `/c/${i}`, code: enc("x".repeat(i + 1)) }), null),
          ),
        );
        assert.ok(
          results.every((r) => typeof r === "string"),
          "every distinct create wins",
        );
        assert.deepEqual(await usage("alice"), { verbs: 16, bytes: (16 * 17) / 2 });
      },
    );

    // The core asks `candidates(path, undefined, { signal })` on every request.
    t.it(
      "candidates: accepts a trailing unaborted { signal } and answers as without one",
      async () => {
        const s = await make();
        assert.ok(s.put, "the contract needs a writable store");
        assert.equal(typeof (await s.put(rec(), null)), "string");
        const o = { signal: new AbortController().signal };
        const routes = (hs: VerbHeader[]) => hs.map(route).sort();
        const path = "/animals/dogs";
        assert.deepEqual(
          routes(await s.candidates(path, undefined, o)),
          routes(await s.candidates(path)),
        );
        assert.deepEqual(
          routes(await s.candidates(path, "noise", o)),
          routes(await s.candidates(path, "noise")),
        );
        assert.ok((await s.candidates(path, undefined, o)).length > 0, "the seeded verb answers");
      },
    );
  });
}

const ANCHOR = "/counters";
const BOUND_PATTERN = "counters/{id}";

async function boundPair(pair: PairFactory) {
  const { verbs, objects } = await pair();
  const s = verbs as VerbStore;
  assert.equal(typeof s.putBound, "function", "VerbStore.putBound is required for strict binding");
  assert.ok(objects.putObject, "the contract needs a writable object store");
  const policy = { read: ["public"] };
  const created = await objects.putObject(
    ANCHOR,
    { owner: "alice", policy, members: { k: "v" } },
    null,
  );
  assert.equal(typeof created, "string");
  return { s, objects, policy, anchorVersion: created as string };
}

// Cases for ADR 0027 sections 6 and 7.
function boundVerbCases(t: TestApi, name: string, pair: PairFactory) {
  t.describe(`VerbStore bound contract: ${name}`, () => {
    t.it("anchors is the ObjectStore the store pair was built with", async () => {
      const { verbs, objects } = await pair();
      assert.ok((verbs as VerbStore).anchors, "VerbStore.anchors is required for strict binding");
      assert.equal((verbs as VerbStore).anchors, objects);
    });

    t.it("putBound creates a verb when none is stored and the anchor version matches", async () => {
      const { s, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound);
      const v1 = await s.putBound(rec({ pattern: BOUND_PATTERN }), null, {
        path: ANCHOR,
        version: anchorVersion,
      });
      assert.equal(typeof v1, "string");
      const got = await s.get(BOUND_PATTERN, "noise");
      assert.equal(got?.version, v1);
      assertBytes(got?.code, rec().code);
    });

    t.it("putBound gives the anchor a new version and changes nothing else about it", async () => {
      const { s, objects, policy, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound);
      await s.putBound(rec({ pattern: BOUND_PATTERN }), null, {
        path: ANCHOR,
        version: anchorVersion,
      });
      const after = await objects.getObject(ANCHOR);
      assert.ok(after);
      assert.notEqual(after.version, anchorVersion, "the anchor has a new version");
      assert.equal(after.owner, "alice");
      assert.deepEqual(after.policy, policy);
      assert.deepEqual(after.members, { k: "v" });
      if (objects.getAccess)
        assert.equal((await objects.getAccess(ANCHOR))?.version, after.version);
    });

    t.it("putBound replaces a stored verb at its version and bumps the anchor again", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound);
      const v1 = (await s.putBound(rec({ pattern: BOUND_PATTERN }), null, {
        path: ANCHOR,
        version: anchorVersion,
      })) as string;
      const a2 = (await objects.getObject(ANCHOR))?.version as string;
      const v2 = await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("two") }), v1, {
        path: ANCHOR,
        version: a2,
      });
      assert.equal(typeof v2, "string");
      assert.notEqual(v2, v1);
      assertBytes((await s.get(BOUND_PATTERN, "noise"))?.code, enc("two"));
      assert.notEqual((await objects.getObject(ANCHOR))?.version, a2);
    });

    // The strict-binding deploy writes through putBound, so the figure has to follow it as it follows put (ADR 0033 section 7).
    t.it("usage: a putBound create and a putBound replace move the figure like put", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      const usage = verbUsage(s);
      if (!usage) return;
      assert.ok(s.putBound);
      const v1 = (await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("one") }), null, {
        path: ANCHOR,
        version: anchorVersion,
      })) as string;
      assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 3 });
      const a2 = (await objects.getObject(ANCHOR))?.version as string;
      await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("twotwo") }), v1, {
        path: ANCHOR,
        version: a2,
      });
      assert.deepEqual(await usage("alice"), { verbs: 1, bytes: 6 });
      assert.equal(
        await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("z".repeat(40)) }), v1, {
          path: ANCHOR,
          version: a2,
        }),
        false,
        "a lost putBound",
      );
      assert.deepEqual(
        await usage("alice"),
        { verbs: 1, bytes: 6 },
        "a lost putBound changes nothing",
      );
    });

    t.it("putBound with a stale verb version is false and writes and bumps nothing", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      assert.ok(s.put && s.putBound);
      assert.equal(typeof (await s.put(rec({ pattern: BOUND_PATTERN }), null)), "string");
      const before = await s.get(BOUND_PATTERN, "noise");
      const got = await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("evil") }), "stale", {
        path: ANCHOR,
        version: anchorVersion,
      });
      assert.equal(got, false);
      assert.equal((await s.get(BOUND_PATTERN, "noise"))?.version, before?.version);
      assertBytes((await s.get(BOUND_PATTERN, "noise"))?.code, rec().code);
      assert.equal(
        (await objects.getObject(ANCHOR))?.version,
        anchorVersion,
        "the anchor is unchanged",
      );
    });

    t.it("putBound with ifVersion null is false when a verb is already stored", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      assert.ok(s.put && s.putBound);
      await s.put(rec({ pattern: BOUND_PATTERN }), null);
      const got = await s.putBound(rec({ pattern: BOUND_PATTERN, code: enc("evil") }), null, {
        path: ANCHOR,
        version: anchorVersion,
      });
      assert.equal(got, false);
      assertBytes((await s.get(BOUND_PATTERN, "noise"))?.code, rec().code);
      assert.equal((await objects.getObject(ANCHOR))?.version, anchorVersion);
    });

    t.it("putBound with a stale anchor version is false and writes no verb", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound);
      const got = await s.putBound(rec({ pattern: BOUND_PATTERN }), null, {
        path: ANCHOR,
        version: "stale",
      });
      assert.equal(got, false);
      assert.equal(await s.get(BOUND_PATTERN, "noise"), undefined, "no verb was written");
      assert.equal((await objects.getObject(ANCHOR))?.version, anchorVersion);
    });

    // A deploy that decided against an object since deleted and re-created must not bind to the new object.
    t.it("putBound against a replaced anchor is false and writes no verb", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound && objects.deleteObject && objects.putObject);
      assert.equal(await objects.deleteObject(ANCHOR, anchorVersion), true);
      await objects.putObject(ANCHOR, { owner: "mallory", members: {} }, null);
      const got = await s.putBound(rec({ pattern: BOUND_PATTERN }), null, {
        path: ANCHOR,
        version: anchorVersion,
      });
      assert.equal(got, false);
      assert.equal(await s.get(BOUND_PATTERN, "noise"), undefined);
    });

    t.it("putBound with an absent anchor is false and writes no verb", async () => {
      const { s } = await boundPair(pair);
      assert.ok(s.putBound);
      const got = await s.putBound(rec({ pattern: "nowhere/{id}" }), null, {
        path: "/nowhere",
        version: "any",
      });
      assert.equal(got, false);
      assert.equal(await s.get("nowhere/{id}", "noise"), undefined);
    });

    t.it(
      "the anchor version a putBound returned is spent: the old one is refused, the new one works",
      async () => {
        const { s, objects, anchorVersion } = await boundPair(pair);
        assert.ok(s.putBound);
        await s.putBound(rec({ pattern: BOUND_PATTERN, name: "one" }), null, {
          path: ANCHOR,
          version: anchorVersion,
        });
        const next = (await objects.getObject(ANCHOR))?.version as string;
        assert.equal(
          await s.putBound(rec({ pattern: BOUND_PATTERN, name: "two" }), null, {
            path: ANCHOR,
            version: anchorVersion,
          }),
          false,
          "the version the first write read is stale",
        );
        assert.equal(
          typeof (await s.putBound(rec({ pattern: BOUND_PATTERN, name: "two" }), null, {
            path: ANCHOR,
            version: next,
          })),
          "string",
        );
      },
    );

    t.it(
      "two concurrent putBound calls on one verb and one anchor version: exactly one wins",
      async () => {
        const { s, anchorVersion } = await boundPair(pair);
        assert.ok(s.putBound);
        const anchor = { path: ANCHOR, version: anchorVersion };
        const put = s.putBound.bind(s);
        const results = await Promise.all([
          (async () => put(rec({ pattern: BOUND_PATTERN, code: enc("one") }), null, anchor))(),
          (async () => put(rec({ pattern: BOUND_PATTERN, code: enc("two") }), null, anchor))(),
        ]);
        const wins = results.filter((r) => typeof r === "string");
        assert.equal(wins.length, 1, `one winner, got ${JSON.stringify(results)}`);
        assert.equal(results.filter((r) => r === false).length, 1);
        const stored = await s.get(BOUND_PATTERN, "noise");
        assert.equal(stored?.version, wins[0]);
      },
    );

    // Two different verbs share the anchor, so the anchor version is what serializes them.
    t.it(
      "two concurrent putBound calls on different verbs and one anchor version: exactly one wins",
      async () => {
        const { s, anchorVersion } = await boundPair(pair);
        assert.ok(s.putBound);
        const anchor = { path: ANCHOR, version: anchorVersion };
        const put = s.putBound.bind(s);
        const results = await Promise.all([
          (async () => put(rec({ pattern: BOUND_PATTERN, name: "one" }), null, anchor))(),
          (async () => put(rec({ pattern: BOUND_PATTERN, name: "two" }), null, anchor))(),
        ]);
        assert.equal(
          results.filter((r) => typeof r === "string").length,
          1,
          JSON.stringify(results),
        );
        const stored = [await s.get(BOUND_PATTERN, "one"), await s.get(BOUND_PATTERN, "two")];
        assert.equal(
          stored.filter((r) => r !== undefined).length,
          1,
          "exactly one verb was written",
        );
      },
    );

    t.it(
      "putBound accepts a trailing unaborted { signal } and answers as without one",
      async () => {
        const { s, anchorVersion } = await boundPair(pair);
        assert.ok(s.putBound);
        const o = { signal: new AbortController().signal };
        assert.equal(
          typeof (await s.putBound(
            rec({ pattern: BOUND_PATTERN }),
            null,
            { path: ANCHOR, version: anchorVersion },
            o,
          )),
          "string",
        );
      },
    );

    // deleteBound is optional (ADR 0027 section 7), so these return early on a store without it.
    const verbsAt = [
      [BOUND_PATTERN, "noise"],
      ["counters", "exact"],
      ["counters/{id}/x/{id}", "deep"],
    ] as const;
    const verbsNear = [
      ["counters/a", "v"],
      ["counters/a/{id}", "v"],
      ["counters2", "v"],
      ["counter", "v"],
      ["{id}", "v"],
      ["", "v"],
    ] as const;
    async function deletable() {
      const { s, objects, anchorVersion } = await boundPair(pair);
      if (!s.deleteBound) return undefined;
      await seedAll(s, [...verbsAt, ...verbsNear]);
      const left = async () => (await flat(s)).map(route).sort();
      const all = [...verbsAt, ...verbsNear].map(([p, n]) => `${p}:${n}`).sort();
      const near = verbsNear.map(([p, n]) => `${p}:${n}`).sort();
      const drop = s.deleteBound.bind(s);
      return { s, objects, version: anchorVersion, left, all, near, drop };
    }

    t.it("deleteBound removes the object and every verb anchored there, no other", async () => {
      const d = await deletable();
      if (!d) return;
      const { s, objects, version, left, near, drop } = d;
      await objects.putObject?.("/counters/a", { owner: "alice", members: {} }, null);
      // A write that leaves the object's version alone does not make a listed verb outlive it.
      const cur = (await s.get("counters", "exact"))?.version as string;
      assert.equal(
        typeof (await s.put?.(rec({ pattern: "counters", name: "exact" }), cur)),
        "string",
      );
      const o = { signal: new AbortController().signal };
      assert.equal(await drop({ path: ANCHOR, version }, o), true);
      assert.equal(await objects.getObject(ANCHOR), undefined);
      assert.ok(await objects.getObject("/counters/a"), "an object below stays");
      assert.deepEqual(await left(), near);
      for (const [p, n] of verbsAt) assert.equal(await s.get(p, n), undefined);
      const found = (await s.candidates("counters", "exact")).map(route);
      assert.equal(found.includes("counters:exact"), false);
    });

    t.it("deleteBound removes an object no verb is anchored at", async () => {
      const { s, objects, anchorVersion } = await boundPair(pair);
      if (!s.deleteBound) return;
      assert.equal(await s.deleteBound({ path: ANCHOR, version: anchorVersion }), true);
      assert.equal(await objects.getObject(ANCHOR), undefined);
    });

    t.it("deleteBound with a stale version is false and removes nothing", async () => {
      const d = await deletable();
      if (!d) return;
      const { objects, version, left, all, drop } = d;
      assert.equal(await drop({ path: ANCHOR, version: "stale" }), false);
      assert.deepEqual(await left(), all);
      assert.equal((await objects.getObject(ANCHOR))?.version, version);
    });

    t.it("deleteBound with an absent object is false and removes no verb", async () => {
      const d = await deletable();
      if (!d) return;
      const { objects, version, left, all, drop } = d;
      assert.equal(await objects.deleteObject?.(ANCHOR, version), true);
      assert.equal(await drop({ path: ANCHOR, version }), false);
      assert.deepEqual(await left(), all);
    });

    t.it("deleteBound after a putBound is false and leaves every verb and the object", async () => {
      const d = await deletable();
      if (!d) return;
      const { s, objects, version, left, all, drop } = d;
      const late = await s.putBound?.(rec({ pattern: BOUND_PATTERN, name: "late" }), null, {
        path: ANCHOR,
        version,
      });
      assert.equal(typeof late, "string");
      assert.equal(await drop({ path: ANCHOR, version }), false);
      assert.deepEqual(await left(), [...all, `${BOUND_PATTERN}:late`].sort());
      assert.ok(await objects.getObject(ANCHOR), "the object stays");
    });

    t.it("a putBound and a deleteBound at one version: exactly one wins", async () => {
      const d = await deletable();
      if (!d) return;
      const { s, objects, version, left, all, near, drop } = d;
      assert.ok(s.putBound);
      const put = s.putBound.bind(s);
      const anchor = { path: ANCHOR, version };
      const [wrote, gone] = await Promise.all([
        (async () => put(rec({ pattern: BOUND_PATTERN, name: "late" }), null, anchor))(),
        (async () => drop(anchor))(),
      ]);
      if (gone) {
        assert.equal(wrote, false);
        assert.deepEqual(await left(), near, "no verb is left on an absent object");
        assert.equal(await objects.getObject(ANCHOR), undefined);
      } else {
        assert.equal(typeof wrote, "string");
        assert.deepEqual(await left(), [...all, `${BOUND_PATTERN}:late`].sort());
        assert.ok(await objects.getObject(ANCHOR), "the object stays");
      }
    });

    // What `_cascade=refuse` rests on (ADR 0027 section 7), and a cascade on a store without deleteBound.
    t.it("a putBound and a deleteObject at one version: exactly one wins", async () => {
      const { s, objects, anchorVersion: version } = await boundPair(pair);
      assert.ok(s.putBound && objects.deleteObject);
      const put = s.putBound.bind(s);
      const drop = objects.deleteObject.bind(objects);
      const [wrote, gone] = await Promise.all([
        (async () => put(rec({ pattern: BOUND_PATTERN }), null, { path: ANCHOR, version }))(),
        (async () => drop(ANCHOR, version))(),
      ]);
      const left = await s.get(BOUND_PATTERN, "noise");
      if (gone) {
        assert.equal(wrote, false);
        assert.equal(left, undefined, "no verb is left on an absent object");
        assert.equal(await objects.getObject(ANCHOR), undefined);
      } else {
        assert.equal(typeof wrote, "string");
        assert.ok(left);
        assert.ok(await objects.getObject(ANCHOR), "the object stays");
      }
    });

    // The patterns treat {id} as a wildcard, so none of them is anchored at an object whose path spells it.
    t.it("deleteBound at a path with a literal {id} removes the object and no verb", async () => {
      const d = await deletable();
      if (!d) return;
      const { objects, left, all, drop } = d;
      const path = "/counters/{id}";
      const version = await objects.putObject?.(path, { owner: "alice", members: {} }, null);
      assert.equal(await drop({ path, version: version as string }), true);
      assert.equal(await objects.getObject(path), undefined);
      assert.deepEqual(await left(), all);
    });

    t.it(
      "usage: a deleteBound takes the verbs and the object off their owner's figures",
      async () => {
        const d = await deletable();
        if (!d) return;
        const usage = verbUsage(d.s);
        if (!usage || !d.objects.usage) return;
        assert.equal(await d.drop({ path: ANCHOR, version: d.version }), true);
        assert.equal((await usage("alice")).verbs, verbsNear.length);
        assert.equal((await d.objects.usage("alice")).objects, 0);
      },
    );

    t.it("putBound keeps the stored header's owner and declarations", async () => {
      const { s, anchorVersion } = await boundPair(pair);
      assert.ok(s.putBound);
      await s.putBound(
        rec({ pattern: BOUND_PATTERN, owner: "bob", declarations: { kind: "function", n: 1 } }),
        null,
        { path: ANCHOR, version: anchorVersion },
      );
      const got = await s.get(BOUND_PATTERN, "noise");
      assert.equal(got?.owner, "bob");
      assert.deepEqual(got?.declarations, { kind: "function", n: 1 });
    });
  });

  t.describe(`VerbStore anchored contract: ${name}`, () => {
    // Each entry's anchor is its literal segments before the first {id} (ADR 0027 section 3).
    const SEED: readonly (readonly [string, string])[] = [
      ["a", "v"],
      ["a", "w"],
      ["a/{id}", "v"],
      ["a/{id}/x", "v"],
      ["a/{id}/b/{id}", "v"],
      ["a/b", "v"],
      ["a/b/{id}", "v"],
      ["a/b/c", "v"],
      ["ab", "v"],
      ["ab/{id}", "v"],
      ["a-x", "v"],
      ["a_", "v"],
      ["a%", "v"],
      ["{id}", "v"],
      ["{id}/x", "v"],
      ["", "v"],
      ["z/{id}", "v"],
    ];
    const want: Record<string, string[]> = {
      a: ["a:v", "a:w", "a/{id}:v", "a/{id}/x:v", "a/{id}/b/{id}:v"],
      "a/b": ["a/b:v", "a/b/{id}:v"],
      "a/b/c": ["a/b/c:v"],
      ab: ["ab:v", "ab/{id}:v"],
      "a-x": ["a-x:v"],
      a_: ["a_:v"],
      "a%": ["a%:v"],
      z: ["z/{id}:v"],
    };

    const wantA = want["a"] as string[];

    async function seeded(): Promise<VerbStore> {
      const { verbs } = await pair();
      const s = verbs as VerbStore;
      assert.equal(
        typeof s.anchored,
        "function",
        "VerbStore.anchored is required for the coupled delete",
      );
      await seedAll(s, SEED);
      return s;
    }
    async function walkAnchored(s: VerbStore, path: string, opts?: CallOpts) {
      assert.ok(s.anchored);
      const items: VerbHeader[] = [];
      const sent = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await s.anchored(path, cursor, opts);
        if (page.next !== undefined) {
          assert.ok(page.items.length > 0, "a page with next set is never empty");
          assert.ok(!sent.has(page.next), "next is not a cursor already sent");
          sent.add(page.next);
        }
        items.push(...page.items);
        cursor = page.next;
        assert.ok(++pages < 100, "paging ends");
      } while (cursor !== undefined);
      return items;
    }

    for (const [path, routes] of Object.entries(want)) {
      t.it(
        `anchored(${JSON.stringify(path)}) lists exactly the headers anchored there`,
        async () => {
          const s = await seeded();
          const got = (await walkAnchored(s, path)).map(route).sort();
          assert.deepEqual(got, [...routes].sort());
        },
      );
    }

    // The memory store indexes eight segments and keeps deeper patterns apart; a database store may split its keys
    // by length too, so the boundary and a few depths past it are checked.
    for (const depth of [7, 8, 9, 12]) {
      t.it(
        `anchored at depth ${depth} lists the anchor's own patterns and nothing near them`,
        async () => {
          const { verbs } = await pair();
          const s = verbs as VerbStore;
          assert.ok(s.anchored, "VerbStore.anchored is required for the coupled delete");
          const segs = Array.from({ length: depth }, (_, i) => `s${i}`);
          const at = segs.join("/");
          const mine = [at, `${at}/{id}`, `${at}/{id}/x`, `${at}/{id}/b/{id}`];
          // A parent, a sibling sharing the last segment's prefix, and a child that is its own anchor.
          const near = [segs.slice(0, -1).join("/"), `${at}c`, `${at}/c`, `${at}/c/{id}`];
          await seedAll(
            s,
            [...mine, ...near].map((p) => [p, "v"] as const),
          );
          const got = (await walkAnchored(s, at)).map(route).sort();
          assert.deepEqual(got, mine.map((p) => `${p}:v`).sort());
        },
      );
    }

    // An object path may contain a segment spelled {id} (core/src/path.ts allows it); the patterns below are
    // wildcards, so a literal {id} in the asked path matches none of them.
    t.it(
      "anchored answers an empty page when a segment of the path is a literal {id}",
      async () => {
        const { verbs } = await pair();
        const s = verbs as VerbStore;
        assert.ok(s.anchored, "VerbStore.anchored is required for the coupled delete");
        await seedAll(s, [
          ["a", "v"],
          ["a/{id}", "v"],
          ["a/{id}/{id}", "v"],
          ["a/{id}/x", "v"],
        ]);
        for (const path of ["a/{id}", "a/{id}/{id}", "{id}", "{id}/a"]) {
          assert.deepEqual(await s.anchored(path), { items: [] }, `anchored(${path})`);
        }
        assert.equal((await walkAnchored(s, "a")).length, 4, "the real anchor still lists its own");
      },
    );

    t.it("anchored refuses a path with a leading slash", async () => {
      const { verbs } = await pair();
      const s = verbs as VerbStore;
      assert.ok(s.anchored, "VerbStore.anchored is required for the coupled delete");
      await seedAll(s, [["a", "v"]]);
      const anchored = s.anchored.bind(s);
      // a TypeError, as binding.ts throws for a leading slash, not any rejection
      await assert.rejects(async () => anchored("/a"), TypeError);
    });

    t.it(
      "anchored never lists a parent's exact verb, the root verb or an unanchored {id} verb",
      async () => {
        const s = await seeded();
        for (const path of Object.keys(want)) {
          const got = (await walkAnchored(s, path)).map(route);
          for (const r of [":v", "{id}:v", "{id}/x:v"]) {
            assert.equal(got.includes(r), false, `${r} is not anchored at ${path}`);
          }
        }
      },
    );

    t.it(
      "anchored answers a path nothing is anchored at with an empty page and no next",
      async () => {
        const s = await seeded();
        assert.ok(s.anchored);
        assert.deepEqual(await s.anchored("nothing/here"), { items: [] });
      },
    );

    t.it("anchored answers headers: the code and the fields only get serves stay out", async () => {
      const s = await seeded();
      for (const h of await walkAnchored(s, "a")) {
        for (const k of ["code", "lang", "artifactHashes"]) {
          assert.equal(k in h, false, `anchored must not carry ${k}`);
        }
        assert.equal(h.owner, "alice");
        assert.equal(typeof h.version, "string");
        assert.deepEqual(h.declarations, { kind: "function" });
      }
    });

    t.it(
      "anchored pages like list: every header once, no empty page with next, a repeat-free cursor",
      async () => {
        const s = await seeded();
        const got = (await walkAnchored(s, "a")).map(route);
        assert.equal(new Set(got).size, got.length, "each header appears once across the pages");
        assert.equal(got.length, wantA.length);
      },
    );

    t.it(
      "anchored follows a deletion between page reads without skipping or repeating",
      async () => {
        const s = await seeded();
        assert.ok(s.anchored && s.delete);
        const first = await s.anchored("a");
        const seen = first.items.map(route);
        if (first.next === undefined) return; // a store that answers one page has nothing to resume
        const gone = first.items[0] as VerbHeader;
        assert.equal(await s.delete(gone.pattern, gone.name, gone.version), true);
        let cursor: string | undefined = first.next;
        while (cursor !== undefined) {
          const page = await s.anchored("a", cursor);
          seen.push(...page.items.map(route));
          cursor = page.next;
        }
        assert.equal(new Set(seen).size, seen.length, "no header repeats");
        for (const r of wantA)
          assert.ok(seen.includes(r) || r === route(gone), `${r} is not skipped`);
      },
    );

    t.it(
      "anchored accepts a trailing unaborted { signal } and answers as without one",
      async () => {
        const s = await seeded();
        const o = { signal: new AbortController().signal };
        assert.deepEqual(
          (await walkAnchored(s, "a", o)).map(route).sort(),
          (await walkAnchored(s, "a")).map(route).sort(),
        );
      },
    );
  });
}
