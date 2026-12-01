// ADR 0031 sections 2 and 6 as amended for #395: path order streams in both directions, so a descending query with
// no order-by walks the prefix by the store's descending scan instead of selecting a bounded set. A stub runner over a
// real core, on the pool and in process, under full and read. Every query is bob's unless a test says otherwise.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { refusal } from "./object.helpers.ts";
import {
  answer,
  as,
  ask,
  bulk,
  EMPTY,
  FULL,
  HOSTS,
  type Host,
  mk,
  num,
  OWN,
  type Page,
  PUB,
  paths,
  REFUSAL,
  seed,
  walk,
} from "./objectQuery.helpers.ts";

const LIMIT = 10_000;
const hidden = () => ({ policy: OWN });
const reversed = <T>(a: T[]) => [...a].reverse();

type ScanCall = { prefix: string; after: string | undefined; limit: number; descending: unknown };
type Item = { path: string; object: Stored };
type Raw = { items: Item[]; more: boolean };

// A store that records each scan's arguments and what it returned, and answers through `answerWith`.
function spyScan(answerWith?: (real: Raw, call: ScanCall) => Raw) {
  const calls: ScanCall[] = [];
  const returned: number[] = [];
  const wrap = (i: ObjectStore): ObjectStore => ({
    ...i,
    scan: (prefix, after, limit, o) => {
      const call = { prefix, after, limit, descending: o?.descending };
      calls.push(call);
      const real = i.scan?.(prefix, after, limit, o) as Raw;
      const out = answerWith ? answerWith(real, call) : real;
      returned.push(out.items.length);
      return out;
    },
  });
  return { wrap, calls, returned };
}

async function unavailable(res: Response) {
  const body = await assertProblem(res, 503, "unavailable");
  assert.equal(body.restact_verb, ":v");
}

describe("descending path order streams (#395)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: more than 10,000 objects under the prefix page by cursor, every row once, highest first`, async () => {
      const total = LIMIT + 500;
      const r = await mk(h);
      await bulk(r.inner, total, (i) => `/dp/${num(i)}`);
      const out = await as<{ first: Page; all: string[]; pages: number }>(r, "bob", async (o) => {
        const first = await ask(o, { prefix: "dp/", descending: true, limit: 100 });
        const w = await walk(o, { prefix: "dp/", descending: true, limit: 100 });
        return { first, all: paths(w.rows), pages: w.pages.length };
      });
      assert.equal(out.first.objects.length, 100, "a full page, not a refusal");
      assert.equal(out.first.objects[0]?.path, `dp/${num(total - 1)}`);
      assert.equal(out.first.cursor?.path, `dp/${num(total - 100)}`);
      assert.equal(out.all.length, total);
      assert.deepEqual(
        out.all,
        Array.from({ length: total }, (_, i) => `dp/${num(total - 1 - i)}`),
      );
      assert.equal(out.pages, total / 100, "full pages, the last one without a cursor");
    });

    it(`${h.name}: a page stops reading at its rows, as ascending does`, async () => {
      const spy = spyScan();
      const r = await mk(h, { objects: spy.wrap });
      await bulk(r.inner, LIMIT + 500, (i) => `/dp/${num(i)}`);
      spy.calls.length = 0;
      spy.returned.length = 0;
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "dp/", descending: true, limit: 5 }),
      );
      assert.equal(page.objects.length, 5);
      assert.ok(spy.calls.length >= 1, "the scan was called (the intercept fired)");
      assert.ok(
        spy.returned.reduce((a, b) => a + b, 0) <= 256,
        `read ${spy.returned.join("+")} records for a five-row page`,
      );
    });

    it(`${h.name}: the core asks the store for a descending scan from the top, then from the cursor; ascending asks for neither`, async () => {
      const spy = spyScan();
      const r = await mk(h, { objects: spy.wrap });
      await bulk(r.inner, 5, (i) => `/sc/${i}`);
      spy.calls.length = 0;
      const out = await as<{ down: Page; up: Page }>(r, "bob", async (o) => {
        const first = await ask(o, { prefix: "sc/", descending: true, limit: 2 });
        const down = await ask(o, {
          prefix: "sc/",
          descending: true,
          limit: 2,
          ...(first.cursor ? { cursor: first.cursor } : {}),
        });
        const mark = spy.calls.length;
        const up = await ask(o, { prefix: "sc/", limit: 2 });
        assert.ok(spy.calls.length > mark, "the ascending call scanned");
        return { down, up };
      });
      assert.deepEqual(paths(out.down), ["sc/2", "sc/1"]);
      const downCalls = spy.calls.slice(0, spy.calls.length - 1);
      assert.equal(downCalls[0]?.descending, true);
      assert.equal(
        downCalls[0]?.after,
        undefined,
        "the first page starts at the top of the prefix",
      );
      assert.equal(downCalls[0]?.prefix, "/sc/");
      assert.equal(downCalls.at(-1)?.descending, true);
      assert.equal(downCalls.at(-1)?.after, "/sc/3", "the next page starts below the cursor's row");
      assert.notEqual(spy.calls.at(-1)?.descending, true);
    });

    it(`${h.name}: a short descending page is not a refusal when the prefix is large and readable`, async () => {
      const r = await mk(h);
      await bulk(r.inner, LIMIT + 1, (i) => `/dp/${num(i)}`);
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "dp/", descending: true }));
      assert.equal(page.objects.length, 100);
      assert.notEqual(page.cursor, null);
    });
  }
});

// The examined bound counts in the direction the call walks (section 6).
describe("descending path order at the bound (#395)", () => {
  async function refused(res: Response) {
    const body = await assertProblem(res, 501, "unsupported-feature");
    assert.equal(body.detail, REFUSAL);
  }
  for (const h of HOSTS) {
    it(`${h.name}: a run of 10,001 unreadable objects at the top, then a readable one, refuses; a verb that catches it still ends 501`, async () => {
      const r = await mk(h);
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/u${num(i)}`, hidden);
      await seed(r.inner, "/pb/0", { owner: "alice", members: { n: 1 }, policy: PUB });
      for (const catches of [false, true]) {
        const res = await answer(r, "bob", async (o) => {
          if (!catches) return ask(o, { prefix: "pb/", descending: true, limit: 5 });
          const e = await refusal(() => ask(o, { prefix: "pb/", descending: true, limit: 5 }));
          return `caught ${e.code}`;
        });
        await refused(res);
      }
    });

    it(`${h.name}: a readable object first, then 10,001 unreadable, is a short page with a cursor at it, and from there the call refuses`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/pb/z", { owner: "alice", members: { n: 1 }, policy: PUB });
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/u${num(i)}`, hidden);
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "pb/", descending: true, limit: 5 }),
      );
      assert.deepEqual(paths(page), ["pb/z"]);
      assert.equal(page.cursor?.path, "pb/z", "the cursor is the readable row's");
      await refused(
        await answer(r, "bob", (o) =>
          ask(o, { prefix: "pb/", descending: true, limit: 5, cursor: page.cursor as never }),
        ),
      );
    });

    it(`${h.name}: a readable object as the 10,000th examined, walking down, is a row`, async () => {
      const r = await mk(h);
      await bulk(r.inner, 4999, (i) => `/pb/u${num(i)}`, hidden);
      await bulk(r.inner, 5000, (i) => `/pb/@r${num(i)}`);
      await seed(r.inner, "/pb/0", { owner: "alice", members: { n: 1 }, policy: PUB });
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "pb/", descending: true, limit: 5 }),
      );
      assert.deepEqual(paths(page), ["pb/0"]);
    });
  }
});

describe("pending writes merge in descending order (#395)", () => {
  async function rig(h: Host) {
    const r = await mk(h);
    for (const k of ["01", "03", "05", "07"])
      await seed(r.inner, `/pd/${k}`, { owner: "alice", policy: PUB, members: { n: 1 } });
    await put(r, "pd/03:w");
    return r;
  }
  const keys = (list: string[]) => list.map((k) => `pd/${k}`);

  for (const h of FULL) {
    it(`${h.name}: held keys among, above and below the stored ones are walked highest first, each once`, async () => {
      const r = await rig(h);
      const out = await as<{ down: string[]; up: string[]; pages: Page[] }>(
        r,
        "alice",
        async (o) => {
          await o.set?.("n", { tag: "json", val: "9" });
          await o.setAt?.("pd/00", "n", { tag: "json", val: "2" });
          await o.setAt?.("pd/04", "n", { tag: "json", val: "2" });
          await o.setAt?.("pd/08", "n", { tag: "json", val: "2" });
          const down = await walk(o, { prefix: "pd/", descending: true, limit: 2 });
          const up = await walk(o, { prefix: "pd/", limit: 2 });
          return { down: paths(down.rows), up: paths(up.rows), pages: down.pages };
        },
        "pd/03:w",
      );
      const all = ["00", "01", "03", "04", "05", "07", "08"];
      assert.deepEqual(out.up, keys(all), "premise: ascending sees the held keys once");
      assert.deepEqual(out.down, keys(reversed(all)));
      assert.ok(out.pages.length > 1, "the walk really paged");
    });

    it(`${h.name}: a held write to a stored key shows its pending value once, and the cursor continues below it`, async () => {
      const r = await rig(h);
      const out = await as<Page[]>(
        r,
        "alice",
        async (o) => {
          await o.set?.("n", { tag: "json", val: "9" });
          const first = await ask(o, { prefix: "pd/", descending: true, limit: 2 });
          const second = await ask(o, {
            prefix: "pd/",
            descending: true,
            limit: 2,
            ...(first.cursor ? { cursor: first.cursor } : {}),
          });
          return [first, second];
        },
        "pd/03:w",
      );
      assert.deepEqual(paths(out[0] as Page), keys(["07", "05"]));
      assert.deepEqual(paths(out[1] as Page), keys(["03", "01"]));
      assert.deepEqual(out[1]?.objects[0]?.properties, [["n", { tag: "json", val: "9" }]]);
      assert.equal(out[1]?.cursor, null, "nothing remains");
    });
  }
});

describe("pending writes over a prefix past the bound (#395)", () => {
  for (const h of FULL) {
    it(`${h.name}: held keys at both ends of 10,100 stored objects join a descending walk once`, async () => {
      const r = await mk(h);
      await bulk(
        r.inner,
        10_100,
        (i) => `/pe/${num(i + 1)}`,
        () => ({ owner: "alice" }),
      );
      await put(r, "pe/05000:w");
      const out = await as<string[]>(
        r,
        "alice",
        async (o) => {
          await o.setAt?.("pe/00000", "n", { tag: "json", val: "2" });
          await o.setAt?.("pe/99999", "n", { tag: "json", val: "2" });
          return paths((await walk(o, { prefix: "pe/", descending: true, limit: 200 })).rows);
        },
        "pe/05000:w",
      );
      const stored = Array.from({ length: 10_100 }, (_, i) => `pe/${num(i + 1)}`);
      assert.deepEqual(out, ["pe/99999", ...reversed(stored), "pe/00000"]);
    });
  }
});

// A store with `scan` but no `scanDescending` flag keeps bounded selection and is never passed the option.
describe("a store without the scanDescending flag (#395)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: is never passed descending, answers by bounded selection, and refuses 501 past the bound`, async () => {
      const spy = spyScan();
      const r = await mk(h, {
        objects: (i) => {
          const { scanDescending: _flag, ...rest } = spy.wrap(i);
          return rest;
        },
      });
      for (const k of ["a", "b", "c"])
        await seed(r.inner, `/nf/${k}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "nf/", descending: true }));
      assert.deepEqual(paths(page), ["nf/c", "nf/b", "nf/a"]);
      assert.ok(spy.calls.length > 0);
      assert.ok(
        spy.calls.every((c) => c.descending === undefined),
        "descending is never passed",
      );
      await bulk(r.inner, LIMIT + 1, (i) => `/nb/${num(i)}`);
      const res = await answer(r, "bob", (o) => ask(o, { prefix: "nb/", descending: true }));
      const body = await assertProblem(res, 501, "unsupported-feature");
      assert.equal(body.detail, REFUSAL);
    });
  }
});

// A store that sets the flag but answers ascending rows fails as a malformed page does (a 503 and a page with no rows)
// when the page shows it: two or more rows, or a row not below the cursor. A one-row page cannot show it.
describe("a store that declares scanDescending but ignores it (#395)", () => {
  const ignores = (real: Raw, call: ScanCall): Raw => {
    // Re-answer as an ascending scan would: the same range, the other end.
    return call.descending === true ? { items: reversed(real.items), more: real.more } : real;
  };
  for (const h of HOSTS) {
    it(`${h.name}: ascending rows for a descending call are a 503 with no rows`, async () => {
      const r = await mk(h, { objects: spyScan(ignores).wrap });
      for (const p of ["a", "b", "c"])
        await seed(r.inner, `/q/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      let seen: Page | undefined;
      const res = await answer(r, "bob", async (o) => {
        seen = await ask(o, { prefix: "q/", descending: true });
        return "fine";
      });
      assert.deepEqual(seen, EMPTY, "the verb got no rows and no cursor");
      await unavailable(res);
      assert.ok(r.spy.calls.includes("scan"), "the scan was called (the intercept fired)");
    });

    it(`${h.name}: a page that does not step below the cursor is a 503`, async () => {
      // From the cursor on, the store answers with the key it was told to go below.
      const spy = spyScan((real, call) =>
        call.after === undefined
          ? real
          : { items: [{ path: call.after, object: real.items[0]?.object as Stored }], more: false },
      );
      const r = await mk(h, { objects: spy.wrap });
      for (const p of ["a", "b", "c", "d"])
        await seed(r.inner, `/q/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      const first = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "q/", descending: true, limit: 2 }),
      );
      assert.deepEqual(paths(first), ["q/d", "q/c"]);
      const res = await answer(r, "bob", (o) =>
        ask(o, { prefix: "q/", descending: true, limit: 2, cursor: first.cursor as never }),
      );
      await unavailable(res);
    });
  }
});
