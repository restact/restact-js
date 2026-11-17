// #110: VerbStore.list returns a Page and the core reads every page. A store that pages (memoryStore returns one page)
// stands in for a database one. The allHeaders helper is imported dynamically so the other cases fail on behaviour,
// not on the module being absent.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbStore } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { discovery, listing, routeOf } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { objectRig, run } from "./object.helpers.ts";

// Re-pages `inner` `size` headers at a time. The cursor is the offset, so a page never comes back empty with next set.
// `calls` records each cursor so a test can prove paging happened.
function pagedVerbs(inner: VerbStore, size: number, asyncAnswers = false) {
  const calls: (string | undefined)[] = [];
  const list = (verb?: string, cursor?: string) => {
    calls.push(cursor);
    const got = inner.list(verb) as unknown;
    // Either shape in, so a core that still reads an array fails on that, not on this helper.
    const all = (Array.isArray(got) ? got : (got as { items: VerbHeader[] }).items) as VerbHeader[];
    const from = cursor === undefined ? 0 : Number(cursor);
    const page = {
      items: all.slice(from, from + size),
      ...(from + size < all.length ? { next: String(from + size) } : {}),
    };
    return asyncAnswers ? Promise.resolve(page) : page;
  };
  const { sync: _sync, ...rest } = inner;
  const store: VerbStore = {
    ...(asyncAnswers ? rest : inner),
    list: list as VerbStore["list"],
  };
  return Object.assign(store, { calls });
}

const FIVE = ["a:v", "b:w", "c:v", "d:w", "e:v"];
const seedFive = async (r: Parameters<typeof putRaw>[0]) => {
  for (const route of FIVE) await putRaw(r, route, { declarations: { kind: "function" } });
};
const seedThree = async (r: Parameters<typeof putRaw>[0], src = false) => {
  for (const route of ["a:v", "b:v", "m:v"]) {
    await putRaw(r, route, { declarations: { kind: "function" }, ...(src ? { src: route } : {}) });
  }
};

describe("allHeaders", () => {
  for (const [name, asyncAnswers] of [
    ["a sync store", false],
    ["an async store", true],
  ] as const) {
    it(`${name}, paged 2 at a time, holds all 5 headers once each`, async () => {
      const { allHeaders } = await import("../src/verbList.ts");
      const r = rig();
      await seedFive(r);
      const paged = pagedVerbs(r.innerVerbs, 2, asyncAnswers);
      const got = allHeaders(paged);
      // shape calls this inside a synchronous import in process: a sync store must answer with a value
      assert.equal(got instanceof Promise, asyncAnswers);
      assert.deepEqual(
        (await got).map((h) => `${h.pattern}:${h.name}`),
        FIVE,
      );
      assert.deepEqual(paged.calls, [undefined, "2", "4"]);
    });
  }

  it("allHeaders(store, name) holds only that name when its matches sit on different pages", async () => {
    const { allHeaders } = await import("../src/verbList.ts");
    const r = rig();
    await seedFive(r);
    const paged = pagedVerbs(r.innerVerbs, 2);
    const got = await allHeaders(paged, "v");
    assert.deepEqual(
      got.map((h) => `${h.pattern}:${h.name}`),
      ["a:v", "c:v", "e:v"],
    );
    assert.deepEqual(paged.calls, [undefined, "2"], "v is two pages of the store's filtered list");
  });
});

describe("the core reads every page", () => {
  it("discovery lists a verb whose header is on page 3", async () => {
    let paged: ReturnType<typeof pagedVerbs> | undefined;
    const r = rig({ verbs: (v) => (paged = pagedVerbs(v, 2)) });
    await seedFive(r);
    assert.deepEqual((await listing(r, "alice")).map(routeOf).sort(), FIVE);
    assert.ok(paged?.calls.includes("4"), "the third page was fetched");
  });

  it("an invocation resolves a verb whose header is on page 2", async () => {
    let paged: ReturnType<typeof pagedVerbs> | undefined;
    const r = rig({ verbs: (v) => (paged = pagedVerbs(v, 2)) });
    // list("v") is a, b, m: m, the ancestor of /m/n, is the third and so on page 2
    await seedThree(r, true);
    const res = await r.call("GET", "/m/n:v", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      r.stub.calls.map((c) => c.source),
      ["m:v"],
    );
    assert.ok(paged?.calls.includes("2"), "the second page was fetched");
  });

  it("shape in process on sync stores lists a verb name from page 2", async () => {
    let paged: ReturnType<typeof pagedVerbs> | undefined;
    const r = objectRig({
      flags: { asyncImports: false, preempts: false },
      verbs: (v) => (paged = pagedVerbs(v, 2)),
    });
    for (const route of ["p:a", "p:b", "p:c", "p:d", "k:go"]) await putRaw(r, route);
    r.use((o) => o.shapeAt?.("p"));
    const res = await run(r, "k:go");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    // c and d are not on the first page of the unfiltered list; k:go is no ancestor of p, so it is not listed
    assert.deepEqual((res.out as { verbs: string[] }).verbs, ["a", "b", "c", "d"]);
    assert.ok(paged?.calls.includes("2"), "a later page was fetched");
  });

  // A page that fails after the first is the store being down, never a shorter list.
  const failing = (v: VerbStore): VerbStore => {
    const paged = pagedVerbs(v, 2);
    return {
      ...paged,
      list: ((verb?: string, cursor?: string) => {
        if (cursor !== undefined) throw new Error("store down");
        return paged.list(verb, cursor);
      }) as VerbStore["list"],
    };
  };
  it("a list that throws on its second page answers discovery 503", async () => {
    const r = rig({ verbs: failing });
    await seedFive(r);
    const res = await discovery(r, "alice");
    await assertProblem(res, 503, "unavailable");
  });

  it("a list that throws on its second page answers an invocation 503 and runs nothing", async () => {
    const r = rig({ verbs: failing });
    await seedThree(r);
    const res = await r.call("GET", "/m/n:v", { as: "alice" });
    assert.equal(res.status, 503, await res.clone().text());
    assert.deepEqual(r.stub.calls, []);
  });
});
