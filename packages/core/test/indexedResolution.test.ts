// #241: an invocation finds its definition through VerbStore.candidates(pattern, name), never by listing every
// definition that shares the name. The winner is chosen before authority is checked.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbStore } from "../src/index.ts";
import { bestHead } from "../src/path.ts";
import { argsOf, logVerbs, syncVerbs } from "./candidates.helpers.ts";
import { act, composeRig, post } from "./compose.helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putRaw, who } from "./invoke.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const ran = (r: { stub: { calls: { source: string }[] } }) => r.stub.calls.map((c) => c.source);

// A rig whose registry logs its reads; the log is cleared after the seeding so only the call under test shows.
function logged(over: Parameters<typeof logVerbs>[1] = {}) {
  let lv: ReturnType<typeof logVerbs> | undefined;
  // alice is the operator: the tests here deploy root definitions (ADR 0027 section 2)
  const r = rig({ operator: aliceOperator, verbs: (v) => (lv = logVerbs(v, over)) });
  assert.ok(lv, "the rig wrapped the registry");
  return { r, log: (lv as ReturnType<typeof logVerbs>).log };
}

describe("an invocation reads candidates(pattern, name) once, get once, and never list", () => {
  const cases: [string, string, string, [string, string]][] = [
    ["an ancestor definition", "a:v", "/a/b:v", ["a/b", "a"]],
    ["a definition at the pattern itself", "a/b:v", "/a/b:v", ["a/b", "a/b"]],
    ["a root definition", ":v", "/x/y/z:v", ["x/y/z", ""]],
    ["a wildcard definition", "a/{id}:v", "/a/7:v", ["a/7", "a/{id}"]],
  ];
  for (const [what, deployAt, request, [asked, winner]] of cases) {
    it(`${what}: ${request}`, async () => {
      const { r, log } = logged();
      await putFn(r, deployAt, { src: "S" });
      log.length = 0;
      const res = await r.call("GET", request, { as: "alice" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(ran(r), ["S"]);
      assert.deepEqual(argsOf(log, "candidates"), [[asked, "v"]], "candidates once, with the name");
      assert.deepEqual(argsOf(log, "get"), [[winner, "v"]], "get once, at the winner");
      assert.deepEqual(argsOf(log, "list"), [], "list never");
    });
  }

  it("a route with no definition is 404 after one candidates call and no get", async () => {
    const { r, log } = logged();
    await putFn(r, "other:v", { src: "S" });
    log.length = 0;
    await assertProblem(await r.call("GET", "/a/b:v", { as: "alice" }), 404, "not-found");
    assert.deepEqual(argsOf(log, "candidates"), [["a/b", "v"]]);
    assert.deepEqual(argsOf(log, "get"), []);
    assert.deepEqual(argsOf(log, "list"), []);
  });

  it("core.invoke of the root route asks candidates for the empty pattern", async () => {
    const { r, log } = logged();
    await putFn(r, ":v", { src: "ROOT" });
    log.length = 0;
    const out = await r.core.invoke(":v", enc("x"), { principal: who("alice") });
    assert.equal(out.ok, true);
    assert.deepEqual(argsOf(log, "candidates"), [["", "v"]]);
    assert.deepEqual(argsOf(log, "get"), [["", "v"]]);
    assert.deepEqual(argsOf(log, "list"), []);
  });

  it("a composed child resolves the same way: one candidates and one get each, no list", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = composeRig({ verbs: (v) => (lv = logVerbs(v)) });
    assert.ok(lv);
    const { log } = lv as ReturnType<typeof logVerbs>;
    await put(r, "c:v", { src: JSON.stringify([["out", "child"]]) });
    await act(r, "p:v", [["call", "c/d:v"]], ["c/d:v"]);
    log.length = 0;
    const res = await post(r, "p:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(argsOf(log, "candidates"), [
      ["p", "v"],
      ["c/d", "v"],
    ]);
    assert.deepEqual(argsOf(log, "get"), [
      ["p", "v"],
      ["c", "v"],
    ]);
    assert.deepEqual(argsOf(log, "list"), []);
  });

  for (const prop of ["code", "meta", "policy"]) {
    it(`GET /a/b:v/${prop} resolves through candidates once and get once`, async () => {
      const { r, log } = logged();
      await putFn(r, "a:v", { src: "S" });
      log.length = 0;
      const res = await r.call("GET", `/a/b:v/${prop}`, { as: "alice" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(argsOf(log, "candidates"), [["a/b", "v"]]);
      assert.deepEqual(argsOf(log, "get"), [["a", "v"]]);
      assert.deepEqual(argsOf(log, "list"), []);
    });
  }

  it("a registry whose list always throws still serves an invocation", async () => {
    const { r, log } = logged({
      list: () => {
        throw new Error("list is not for invocations");
      },
    });
    // Seeded past the wrapper so the throwing list is met only by the call under test.
    await putRaw(r, "a:v", { declarations: { kind: "function" }, src: "S" });
    log.length = 0;
    const res = await r.call("GET", "/a/b:v", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(argsOf(log, "list"), []);
    assert.deepEqual(argsOf(log, "candidates"), [["a/b", "v"]]);
  });
});

describe("precedence over a large same-name catalog equals bestHead over the full list", () => {
  // Mulberry32: the catalog and the paths repeat from run to run.
  const rng = (seed: number) => {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  it("10,000 definitions of one name: 120 paths each run the definition bestHead names, or 404", async () => {
    const next = rng(2411);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
    const alpha = ["a", "b", "c", "d", "{id}"];
    const patterns = new Set<string>();
    while (patterns.size < 10_000) {
      // No root definition, so the path of no segments is the one that finds nothing.
      const depth = 1 + Math.floor(next() * 6);
      patterns.add(Array.from({ length: depth }, () => pick(alpha)).join("/"));
    }
    const { r, log } = logged();
    for (const pattern of patterns) {
      const v = await r.innerVerbs.put?.(
        {
          pattern,
          name: "v",
          declarations: { kind: "function" },
          owner: "alice",
          lang: "text/javascript",
          code: enc(`P:${pattern}`),
        },
        null,
      );
      assert.equal(typeof v, "string");
    }
    const heads = (await r.innerVerbs.list()).items;
    assert.equal(heads.length, 10_000);
    log.length = 0;
    let hits = 0;
    let misses = 0;
    for (let i = 0; i < 120; i++) {
      const depth = Math.floor(next() * 9);
      const path = Array.from({ length: depth }, () => pick(["a", "b", "c", "d", "e"])).join("/");
      const want = bestHead(heads, path, "v");
      const before = r.stub.calls.length;
      const out = await r.core.invoke(`${path}:v`, enc("x"), { principal: who("alice") });
      if (want === undefined) {
        misses++;
        assert.equal(out.ok, false, `no definition matches ${JSON.stringify(path)}`);
        assert.equal(!out.ok && out.status, 404);
        assert.equal(r.stub.calls.length, before);
      } else {
        hits++;
        assert.equal(out.ok, true, `path ${JSON.stringify(path)}`);
        assert.equal(
          r.stub.calls.at(-1)?.source,
          `P:${want.pattern}`,
          `path ${JSON.stringify(path)}`,
        );
      }
    }
    assert.ok(
      hits > 0 && misses > 0,
      `the sample reaches both outcomes (hits ${hits}, misses ${misses})`,
    );
    assert.equal(argsOf(log, "candidates").length, 120, "one candidates call per invocation");
    assert.deepEqual(argsOf(log, "list"), [], "list never");
  });
});

describe("authority is judged on the winner alone", () => {
  it("a deeper match the caller may not execute is 403, and the shallower one is never read or run", async () => {
    const { r, log } = logged();
    await putFn(r, "a:v", { src: "SHALLOW" });
    await putFn(r, "a/b:v", { src: "DEEP", query: "exec=owner" });
    log.length = 0;
    await assertProblem(await r.call("GET", "/a/b/c:v", { as: "bob" }), 403, "forbidden");
    assert.deepEqual(argsOf(log, "candidates"), [["a/b/c", "v"]], "the intercept fired");
    assert.deepEqual(argsOf(log, "get"), [["a/b", "v"]], "only the winner was fetched");
    assert.deepEqual(ran(r), []);
    const anon = await r.call("GET", "/a/b/c:v");
    assert.equal(anon.status, 401);
    const out = await r.core.invoke("a/b/c:v", enc("x"), { principal: who("bob") });
    assert.deepEqual([out.ok, !out.ok && out.status], [false, 403]);
    assert.deepEqual(ran(r), []);
    assert.equal((await r.call("GET", "/a/b/c:v", { as: "alice" })).status, 200);
    assert.deepEqual(ran(r), ["DEEP"]);
  });

  it("a wildcard definition deeper than a permitted literal one still wins and refuses", async () => {
    const { r } = logged();
    await putFn(r, "x:v", { src: "LIT" });
    await putFn(r, "x/{id}:v", { src: "WILD", query: "exec=owner" });
    await assertProblem(await r.call("GET", "/x/y:v", { as: "bob" }), 403, "forbidden");
    assert.deepEqual(ran(r), []);
  });
});

// Skipping a malformed header could let a less specific definition win, so the call fails closed.
describe("a malformed header in the candidates answer fails closed", () => {
  const valid = {
    pattern: "a/b",
    name: "w",
    declarations: { kind: "function" },
    owner: "alice",
    version: "1",
  };
  const bad: [string, unknown][] = [
    ["a null entry", null],
    ["a matching name with a non-string pattern", { name: "v", pattern: 5, owner: "alice" }],
    ["a matching name with no pattern", { name: "v", owner: "alice" }],
    ["the number 5", 5],
    ["a string", "a/b:v"],
    ["true", true],
    ["an empty object", {}],
    ["an empty array", []],
    ["another name with a non-string pattern", { name: "w", pattern: 5, owner: "alice" }],
    ["an entry with no name", { pattern: "a/b", owner: "alice" }],
    ["a null name", { name: null, pattern: "a/b", owner: "alice" }],
    ["a numeric name", { name: 5, pattern: "a/b", owner: "alice" }],
    ["an array name", { name: ["v"], pattern: "a/b", owner: "alice" }],
    ["a String-object name", { name: new String("v"), pattern: "a/b", owner: "alice" }],
    ["upper-case PATTERN and NAME keys", { PATTERN: "a/b", NAME: "v", owner: "alice" }],
    [
      "a pattern that is an object with a split method",
      { name: "v", pattern: { split: () => ["a"] }, owner: "alice" },
    ],
    ["a String-object pattern", { name: "v", pattern: new String("a/b"), owner: "alice" }],
    [
      "a name getter that throws",
      {
        get name(): string {
          throw new Error("HOST-SECRET");
        },
        pattern: "a/b",
      },
    ],
    [
      "a pattern getter that throws",
      {
        name: "v",
        get pattern(): string {
          throw new Error("HOST-SECRET");
        },
      },
    ],
  ];
  for (const [what, entry] of bad) {
    it(`${what} is 503 unavailable over HTTP and core.invoke, with a valid shallower header present, and nothing runs`, async () => {
      const arm = { on: false };
      let asked = 0;
      const { r } = logged({
        candidates: ((p: string, n?: string) => {
          const real = syncVerbs(r.innerVerbs).candidates(p, n);
          if (!arm.on) return real;
          asked++;
          return [...real, entry];
        }) as VerbStore["candidates"],
      });
      await putFn(r, "a:v", { src: "SHALLOW" });
      arm.on = true;
      const res = await r.call("GET", "/a/b:v", { as: "alice" });
      const text = await res.clone().text();
      await assertProblem(res, 503, "unavailable");
      const out = await r.core.invoke("a/b:v", enc("x"), { principal: who("alice") });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, 503, "unavailable"],
      );
      // A host error's text is never the answer's.
      assert.ok(!text.includes("HOST-SECRET") && !JSON.stringify(out).includes("HOST-SECRET"));
      assert.deepEqual(ran(r), []);
      assert.equal(asked, 2, "the intercept fired once per call");
    });
  }

  it("a valid header with a different name is ignored and the call runs", async () => {
    let asked = 0;
    const { r } = logged({
      candidates: ((p: string, n?: string) => {
        asked++;
        return [...syncVerbs(r.innerVerbs).candidates(p, n), valid];
      }) as VerbStore["candidates"],
    });
    await putFn(r, "a:v", { src: "S" });
    asked = 0;
    assert.equal((await r.call("GET", "/a/b:v", { as: "alice" })).status, 200);
    assert.deepEqual(ran(r), ["S"]);
    assert.equal(asked, 1, "the intercept fired");
  });
});

describe("a registry that fails or lies about candidates", () => {
  const fail = (how: string): never => {
    if (how === "throw") throw new Error("store down");
    return Promise.reject(new Error("store down")) as never;
  };
  const faults: [string, () => unknown][] = [
    ["throws", () => fail("throw")],
    ["rejects", () => fail("reject")],
    ["answers undefined", () => undefined],
    ["answers null", () => null],
    ["answers a page object", () => ({ items: [] })],
    ["answers a string", () => "a:v"],
    ["answers a promise of a non-array", () => Promise.resolve({ items: [] })],
  ];
  for (const [what, answer] of faults) {
    it(`candidates that ${what} is 503 unavailable, over HTTP and core.invoke, and nothing runs`, async () => {
      const arm = { on: false };
      let calls = 0;
      const { r } = logged({
        candidates: (() => {
          if (!arm.on) return [];
          calls++;
          return answer() as never;
        }) as VerbStore["candidates"],
      });
      await putFn(r, "a:v", { src: "S" });
      arm.on = true;
      await assertProblem(await r.call("GET", "/a/b:v", { as: "alice" }), 503, "unavailable");
      const out = await r.core.invoke("a/b:v", enc("x"), { principal: who("alice") });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, 503, "unavailable"],
      );
      assert.deepEqual(ran(r), []);
      assert.equal(calls, 2, "the store was asked, once per call");
    });
  }

  // A small store may answer every header it holds. The core keeps the ones that match and picks as bestHead does.
  it("extra headers that do not match, or carry another name, never win", async () => {
    let asked = 0;
    const noisy = rig({
      verbs: (v) =>
        ({
          ...v,
          candidates: () => {
            asked++;
            return structuredClone(syncVerbs(v).list().items);
          },
        }) as VerbStore,
    });
    await putFn(noisy, "a:v", { src: "ANCESTOR" });
    await putRaw(noisy, "a/b/c/d:v", { declarations: { kind: "function" }, src: "TOO-DEEP" });
    await putRaw(noisy, "a/x:v", { declarations: { kind: "function" }, src: "SIBLING" });
    await putRaw(noisy, "a/b:w", { declarations: { kind: "function" }, src: "OTHER-NAME" });
    await putRaw(noisy, "q/r/s:v", { declarations: { kind: "function" }, src: "ELSEWHERE" });
    await putRaw(noisy, ":w", { declarations: { kind: "function" }, src: "ROOT-OTHER" });
    asked = 0;
    const res = await noisy.call("GET", "/a/b:v", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(ran(noisy), ["ANCESTOR"]);
    assert.equal(asked, 1, "candidates was the read the core made");
  });

  it("a duplicated header in the answer is harmless", async () => {
    let asked = 0;
    const r = rig({
      verbs: (v) =>
        ({
          ...v,
          candidates: () => {
            asked++;
            const all = structuredClone(syncVerbs(v).list().items);
            return [...all, ...structuredClone(all)];
          },
        }) as VerbStore,
    });
    await putFn(r, "a:v", { src: "A" });
    await putFn(r, "a/{id}:v", { src: "WILD" });
    asked = 0;
    assert.equal((await r.call("GET", "/a/b:v", { as: "alice" })).status, 200);
    assert.deepEqual(ran(r), ["WILD"]);
    assert.equal(asked, 1);
  });

  it("a get that finds nothing after candidates named a header is 404 not-found, and nothing runs", async () => {
    const ghost: VerbHeader = {
      pattern: "a/b",
      name: "v",
      declarations: { kind: "function" },
      owner: "alice",
      version: "v-ghost",
    };
    let asked = 0;
    const r = rig({
      verbs: (v) =>
        ({
          ...v,
          candidates: () => {
            asked++;
            return [ghost];
          },
        }) as VerbStore,
    });
    await putFn(r, "a:v", { src: "S" });
    asked = 0;
    await assertProblem(await r.call("GET", "/a/b:v", { as: "alice" }), 404, "not-found");
    assert.equal(asked, 1, "the intercept fired");
    assert.deepEqual(ran(r), []);
    const out = await r.core.invoke("a/b:v", enc("x"), { principal: who("alice") });
    assert.deepEqual(
      [out.ok, !out.ok && out.status, !out.ok && out.code],
      [false, 404, "not-found"],
    );
  });
});
