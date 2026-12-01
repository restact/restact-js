// ADR 0027 section 7 step 2: the cascade lists every page of the anchored verbs before it removes any, refuses the
// whole DELETE on a foreign verb on any page, and treats a store that pages wrongly as unavailable (503).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader, VerbStore } from "../src/index.ts";
import { objectExists, over, verbIds } from "./cascade.helpers.ts";
import { PATH, type Rig, rig } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";

type Anchored = (real: VerbStore, ...a: never[]) => unknown;
type Page = { items: VerbHeader[]; next?: unknown };
const realAnchored = (real: VerbStore, ...a: unknown[]) =>
  (real.anchored as (...x: unknown[]) => Promise<Page>)(...a);

// Serves the real list as pages of one item. `shape` may rewrite a page before it is returned.
function pagedOver(shape: (page: Page, n: number) => Page = (p) => p) {
  const state = { calls: 0 };
  const fn: Anchored = async (real, ...a) => {
    state.calls++;
    const [form] = a as unknown as [string];
    const all = (await realAnchored(real, form)).items;
    const at = (a as unknown[])[1];
    const i = typeof at === "string" ? Number(at.slice(1)) : 0;
    const items = all.slice(i, i + 1);
    const more = i + 1 < all.length;
    return shape({ items, ...(more ? { next: `c${i + 1}` } : {}) }, i);
  };
  return { state, fn };
}

const del = (r: Rig) => r.call("DELETE", PATH, { as: "alice" });

describe("the cascade follows every page of the anchored verbs", () => {
  it("removes the verbs of both pages and then the object", async () => {
    const p = pagedOver();
    const r = rig({ verbs: (i) => over(i, { anchored: p.fn }) });
    await put(r, "pets/fido:a");
    await put(r, "pets/fido:b");
    const res = await del(r);
    assert.equal(res.status, 204);
    assert.ok(p.state.calls >= 2, "the paging intercept fired for two pages");
    assert.deepEqual(await verbIds(r), []);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("a foreign verb on page two refuses the whole DELETE and removes nothing", async () => {
    const p = pagedOver();
    const r = rig({ verbs: (i) => over(i, { anchored: p.fn }) });
    await put(r, "pets/fido:a");
    // sorts after the caller's verb, so it is the second page
    await putRaw(r, "pets/fido:z", { owner: "bob" });
    const before = await verbIds(r);
    assert.equal(before.length, 2);
    const res = await del(r);
    assert.ok(p.state.calls >= 2, "the second page was read");
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbIds(r), before, "the verb on page one is intact");
    assert.ok(await objectExists(r, PATH), "the object is intact");
  });
});

describe("a store that pages wrongly is unavailable and removes nothing", () => {
  async function refused(shape: (page: Page, n: number) => Page) {
    const p = pagedOver(shape);
    const r = rig({ verbs: (i) => over(i, { anchored: p.fn }) });
    await put(r, "pets/fido:a");
    await put(r, "pets/fido:b");
    const before = await verbIds(r);
    const res = await del(r);
    assert.ok(p.state.calls >= 1, "the intercept fired");
    await assertProblem(res, 503, "unavailable");
    assert.deepEqual(await verbIds(r), before, "no verb removed");
    assert.ok(await objectExists(r, PATH), "the object stays");
  }

  it("a cursor that repeats", () => refused((page) => ({ ...page, next: "c0" })));
  it("a next that is a number", () => refused((page) => ({ ...page, next: 1 })));
  it("a header whose version is not a string", () =>
    refused((page, n) =>
      n === 0 ? { ...page, items: page.items.map((h) => ({ ...h, version: 5 as never })) } : page,
    ));

  it("an endless series of fresh cursors is cut off", async () => {
    let calls = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          anchored: async (real: VerbStore, ...a: never[]) => {
            calls++;
            const [form] = a as unknown as [string];
            const items = calls === 1 ? (await realAnchored(real, form)).items : [];
            return { items, next: `fresh${calls}` };
          },
        }),
    });
    await put(r, "pets/fido:a");
    const before = await verbIds(r);
    const t0 = Date.now();
    const res = await del(r);
    const ms = Date.now() - t0;
    assert.ok(calls > 1, "the intercept fired");
    await assertProblem(res, 503, "unavailable");
    assert.deepEqual(await verbIds(r), before);
    assert.ok(await objectExists(r, PATH));
    assert.ok(ms < 20_000, `the cap took ${ms} ms`);
  });
});
