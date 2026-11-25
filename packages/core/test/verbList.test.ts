// #110: VerbStore.list returns a Page and the core reads every page. A store that pages (memoryStore returns one page)
// stands in for a database one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verbStoreContract } from "../src/contract/index.ts";
import { memoryStore, type VerbHeader, type VerbStore } from "../src/index.ts";
import { allHeaders } from "../src/verbList.ts";
import { argsOf, logVerbs, syncVerbs } from "./candidates.helpers.ts";
import { calls, composeRig, prog, put } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { NO_DEADLINE } from "./deadline.helpers.ts";
import { deploy, discovery, listing, routeOf } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { objectRig, run } from "./object.helpers.ts";

// Re-pages `inner` `size` headers at a time in a fixed order (pattern, then name). The cursor is the last key
// returned and the next page is the keys after it, so a delete between pages moves nothing. `calls` records each
// cursor so a test can prove paging happened.
function pagedVerbs(inner: VerbStore, size: number, asyncAnswers = false) {
  const calls: (string | undefined)[] = [];
  const keyOf = (h: VerbHeader) => `${h.pattern}\0${h.name}`;
  const list = (verb?: string, cursor?: string) => {
    calls.push(cursor);
    const got = inner.list(verb) as unknown;
    // Either shape in, so a core that still reads an array fails on that, not on this helper.
    const raw = (Array.isArray(got) ? got : (got as { items: VerbHeader[] }).items) as VerbHeader[];
    const after = [...raw]
      .sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : 1))
      .filter((h) => cursor === undefined || keyOf(h) > cursor);
    const items = after.slice(0, size);
    const last = items[items.length - 1];
    const page = {
      items,
      ...(after.length > size && last ? { next: keyOf(last) } : {}),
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

// The shared contract over a store that really pages, so its paging cases are not run only over one page.
verbStoreContract({ describe, it }, "pagedVerbs(memoryStore().verbs, 2)", () =>
  pagedVerbs(memoryStore().verbs, 2),
);

// A small registry may answer candidates with its whole list; the suite accepts the extras.
verbStoreContract(
  { describe, it },
  "memoryStore().verbs with candidates answered from list",
  () => {
    const v = memoryStore().verbs;
    return { ...v, candidates: () => syncVerbs(v).list().items as VerbHeader[] };
  },
);

const FIVE = ["a:v", "b:w", "c:v", "d:w", "e:v"];
const seedFive = async (r: Parameters<typeof putRaw>[0]) => {
  for (const route of FIVE) await putRaw(r, route, { declarations: { kind: "function" } });
};
const seedThree = async (r: Parameters<typeof putRaw>[0], src = false) => {
  for (const route of ["a:v", "b:v", "m:v"]) {
    await putRaw(r, route, { declarations: { kind: "function" }, ...(src ? { src: route } : {}) });
  }
};

const hdr = (i: number): VerbHeader => ({
  pattern: `p${i}`,
  name: "v",
  declarations: { kind: "function" },
  owner: "alice",
  version: `v${i}`,
});

describe("allHeaders", () => {
  for (const [name, asyncAnswers] of [
    ["a sync store", false],
    ["an async store", true],
  ] as const) {
    it(`${name}, paged 2 at a time, holds all 5 headers once each`, async () => {
      const r = rig();
      await seedFive(r);
      const paged = pagedVerbs(r.innerVerbs, 2, asyncAnswers);
      const got = allHeaders(paged, undefined, NO_DEADLINE);
      // shape calls this inside a synchronous import in process: a sync store must answer with a value
      assert.equal(got instanceof Promise, asyncAnswers);
      assert.deepEqual(
        (await got).map((h) => `${h.pattern}:${h.name}`),
        FIVE,
      );
      assert.deepEqual(paged.calls, [undefined, "b\0w", "d\0w"]);
    });
  }

  it("allHeaders(store, name) holds only that name when its matches sit on different pages", async () => {
    const r = rig();
    await seedFive(r);
    const paged = pagedVerbs(r.innerVerbs, 2);
    const got = await allHeaders(paged, "v", NO_DEADLINE);
    assert.deepEqual(
      got.map((h) => `${h.pattern}:${h.name}`),
      ["a:v", "c:v", "e:v"],
    );
    assert.deepEqual(
      paged.calls,
      [undefined, "c\0v"],
      "v is two pages of the store's filtered list",
    );
  });
  // A store that never advances must end in an error, not a loop. The fake throws after 10000 calls so a missing
  // guard fails this test instead of hanging it.
  const stuckPages: [string, { items: VerbHeader[]; next: string }][] = [
    ["one header and the same next", { items: [hdr(0)], next: "same" }],
    ["next with no items", { items: [], next: "same" }],
  ];
  const stuckStore = (answer: (cursor?: string) => unknown, asyncAnswers: boolean) => {
    const st = { n: 0 };
    const store = {
      atomicConditional: false,
      ...(asyncAnswers ? {} : { sync: true }),
      candidates: () => [],
      list: (_verb?: string, cursor?: string) => {
        if (++st.n > 10000) throw new Error("runaway");
        const page = answer(cursor);
        return asyncAnswers ? Promise.resolve(page) : page;
      },
      get: () => undefined,
    } as VerbStore;
    return { st, store };
  };
  const notRunaway = (e: unknown) => e instanceof Error && e.message !== "runaway";
  // Cursors A then B then A again: a cycle, not a repeat of the last cursor.
  const alternate = (cursor?: string) => ({
    items: [hdr(cursor === undefined ? 0 : cursor === "A" ? 1 : 2)],
    next: cursor === "A" ? "B" : "A",
  });

  for (const [what, page] of stuckPages) {
    it(`allHeaders over a sync store that answers ${what} throws instead of looping`, () => {
      const { st, store } = stuckStore(() => page, false);
      assert.throws(() => allHeaders(store, undefined, NO_DEADLINE), notRunaway);
      assert.ok(st.n <= 3, `list was called ${st.n} times`);
    });
    it(`allHeaders over an async store that answers ${what} rejects instead of looping`, async () => {
      const { st, store } = stuckStore(() => page, true);
      await assert.rejects(async () => allHeaders(store, undefined, NO_DEADLINE), notRunaway);
      assert.ok(st.n <= 3, `list was called ${st.n} times`);
    });
  }

  it("allHeaders over a sync store whose cursors alternate throws within a few calls", () => {
    const { st, store } = stuckStore(alternate, false);
    assert.throws(() => allHeaders(store, undefined, NO_DEADLINE), notRunaway);
    assert.ok(st.n <= 4, `list was called ${st.n} times`);
  });
  it("allHeaders over an async store whose cursors alternate rejects within a few calls", async () => {
    const { st, store } = stuckStore(alternate, true);
    await assert.rejects(async () => allHeaders(store, undefined, NO_DEADLINE), notRunaway);
    assert.ok(st.n <= 4, `list was called ${st.n} times`);
  });
});

describe("allHeaders at scale", () => {
  const header = (i: number): VerbHeader => ({
    pattern: `p${String(i).padStart(6, "0")}`,
    name: "v",
    declarations: { kind: "function" },
    owner: "alice",
    version: `v${i}`,
  });
  const store = (list: VerbStore["list"]): VerbStore => ({
    atomicConditional: false,
    sync: true,
    list,
    candidates: () => [],
    get: () => undefined,
  });

  it("one page of 150000 headers comes back whole", async () => {
    const items = Array.from({ length: 150_000 }, (_, i) => header(i));
    const got = await allHeaders(
      store(() => ({ items })),
      undefined,
      NO_DEADLINE,
    );
    assert.equal(got.length, 150_000);
    assert.equal(got[0]?.pattern, "p000000");
    assert.equal(got[149_999]?.pattern, "p149999");
  });

  it("5000 pages of one header from a sync store come back as a plain array, in order", () => {
    const got = allHeaders(
      store((_v, c) => {
        const i = c === undefined ? 0 : Number(c);
        return { items: [header(i)], ...(i < 4999 ? { next: String(i + 1) } : {}) };
      }),
      undefined,
      NO_DEADLINE,
    );
    assert.equal(got instanceof Promise, false);
    const arr = got as VerbHeader[];
    assert.equal(arr.length, 5000);
    assert.equal(arr[0]?.pattern, "p000000");
    assert.equal(arr[4999]?.pattern, "p004999");
  });
});

describe("the core reads every page", () => {
  it("discovery lists a verb whose header is on page 3", async () => {
    let paged: ReturnType<typeof pagedVerbs> | undefined;
    const r = rig({ verbs: (v) => (paged = pagedVerbs(v, 2)) });
    await seedFive(r);
    assert.deepEqual((await listing(r, "alice")).map(routeOf).sort(), FIVE);
    assert.ok(paged?.calls.includes("d\0w"), "the third page was fetched");
  });

  // An invocation asks candidates for the one route, so it never meets a page of list.
  it("an invocation resolves an ancestor definition through candidates and reads no list page", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = rig({ verbs: (v) => (lv = logVerbs(pagedVerbs(v, 2))) });
    await seedThree(r, true);
    const res = await r.call("GET", "/m/n:v", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      r.stub.calls.map((c) => c.source),
      ["m:v"],
    );
    assert.deepEqual(argsOf(lv?.log ?? [], "candidates"), [["m/n", "v"]], "the intercept fired");
    assert.deepEqual(argsOf(lv?.log ?? [], "list"), [], "no list page");
  });

  it("shape in process on sync stores lists every name through one candidates call and no list page", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = objectRig({
      flags: { asyncImports: false, preempts: false },
      verbs: (v) => (lv = logVerbs(pagedVerbs(v, 2))),
    });
    for (const route of ["p:a", "p:b", "p:c", "p:d", "k:go"]) await putRaw(r, route);
    r.use((o) => o.shapeAt?.("p"));
    const res = await run(r, "k:go");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    // k:go is no ancestor of p, so it is not listed
    assert.deepEqual((res.out as { verbs: string[] }).verbs, ["a", "b", "c", "d"]);
    const log = lv?.log ?? [];
    assert.deepEqual(
      argsOf(log, "candidates").filter((a) => a[1] === undefined),
      [["p"]],
      "one unnamed candidates call for the shape",
    );
    assert.deepEqual(argsOf(log, "list"), [], "no list page");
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

  it("a candidates that throws answers an invocation 503 and runs nothing", async () => {
    const r = rig({
      verbs: (v) =>
        logVerbs(v, {
          candidates: () => {
            throw new Error("store down");
          },
        }),
    });
    await seedThree(r);
    const res = await r.call("GET", "/m/n:v", { as: "alice" });
    await assertProblem(res, 503, "unavailable");
    assert.deepEqual(r.stub.calls, []);
  });

  // Armed after the seeding so only the read under test meets the failing second page.
  const armed = () => {
    const arm = { on: false };
    const wrap = (v: VerbStore): VerbStore => {
      const paged = pagedVerbs(v, 2);
      return {
        ...paged,
        list: ((verb?: string, cursor?: string) => {
          if (arm.on && cursor !== undefined) throw new Error("store down");
          return paged.list(verb, cursor);
        }) as VerbStore["list"],
      };
    };
    return { arm, wrap };
  };

  it("a candidates that throws for the shape ends it as a store failure, even where the verb catches it", async () => {
    const arm = { on: false };
    const r = objectRig({
      verbs: (v) =>
        logVerbs(v, {
          // the invocation's own call names the verb; only the shape's call has no name
          candidates: ((p: string, n?: string) => {
            if (arm.on && n === undefined) throw new Error("store down");
            return v.candidates(p, n);
          }) as VerbStore["candidates"],
        }),
    });
    for (const route of ["p:a", "p:b", "p:c", "p:d"]) await putRaw(r, route);
    await putRaw(r, "k:go", { declarations: { kind: "action" } });
    r.use(async (o) => {
      try {
        return await o.shapeAt?.("p");
      } catch (e) {
        if (typeof (e as { code?: unknown }).code !== "string") throw e;
        return "caught";
      }
    });
    arm.on = true;
    const res = await r.call("POST", "/k:go", { as: "alice", body: "x" });
    await assertProblem(res, 503, "unavailable");
    assert.equal(r.imports().length, 1, "the verb ran");
  });

  it("a list that throws on its second page answers a deploy that declares calls 503 and stores nothing", async () => {
    const { arm, wrap } = armed();
    const r = composeRig({ verbs: wrap });
    // three definitions named act, so the edge check, which reads every header unfiltered, spans two pages
    for (const route of ["g:act", "h:act", "i:act"]) {
      await put(r, route, { src: prog(["out", "x"]) });
    }
    const before = (await r.innerVerbs.list()).items.length;
    arm.on = true;
    const res = await deploy(r, "n:fv", {
      as: "alice",
      kind: "function",
      query: calls("g:act"),
      src: prog(["out", "x"]),
    });
    await assertProblem(res, 503, "unavailable");
    assert.equal((await r.innerVerbs.list()).items.length, before);
  });
});
