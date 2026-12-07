// ADR 0040 section 6 and ruling C3: a handler's 503, the tree's write count, and the fixed texts. The count is what decides
// whether a root may say "nothing was written, so the request can be retried" and send the handler's Retry-After.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seed } from "./dataPlane.helpers.ts";
import {
  act,
  type Ctx,
  fixed,
  fn,
  getv,
  invoke,
  MAY_HAVE_WRITTEN,
  nrig,
  post,
  unavailableAct,
  unavailableFn,
  verbProblem,
} from "./native.helpers.ts";
import { OPEN } from "./setSubject.helpers.ts";

const world = async (entries: unknown) => {
  const r = nrig(entries, { objectBinding: "implicit", noAnchors: true });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
  await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
  return r;
};
const failed = (r: Awaited<ReturnType<typeof invoke>>) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  return r as { ok: false; status: number; code: string; detail?: string };
};

describe("the fixed texts (ADR 0040 section 'Consequences')", () => {
  it("are the ADR's words, so a client that reads them reads the same sentence on every server", () => {
    assert.equal(fixed("NATIVE_UNAVAILABLE"), "a service the verb depends on is unavailable");
    assert.equal(fixed("NOTHING_WRITTEN"), "nothing was written, so the request can be retried");
    assert.equal(fixed("NATIVE_FAILED"), "the verb failed");
    assert.equal(fixed("NATIVE_TOO_LARGE"), "the verb's output is larger than the server allows");
    assert.equal(fixed("REVOKED"), "the invocation has ended");
    assert.equal(fixed("NATIVE_FULL"), "the verb is running as many calls as the server allows");
  });
});

describe("throw ctx.unavailable(5) through core.invoke", () => {
  it("from a native function: 503 unavailable with NATIVE_UNAVAILABLE and NOTHING_WRITTEN", async () => {
    const r = await world([fn("a/b:f", (c: Ctx) => Promise.reject(c.unavailable(5)))]);
    const f = failed(await invoke(r, "a/b:f"));
    assert.deepEqual([f.status, f.code], [503, "unavailable"]);
    assert.equal(f.detail, unavailableFn());
    assert.ok(
      f.detail?.includes(fixed("NATIVE_UNAVAILABLE")) &&
        f.detail.includes(fixed("NOTHING_WRITTEN")),
    );
  });

  it("from a native action that set its bound object first: MAY_HAVE_WRITTEN, and the set stores nothing", async () => {
    const r = await world([
      act("a/b:a", async (c: Ctx) => {
        await c.objects.set("n", 1);
        throw c.unavailable(5);
      }),
    ]);
    const f = failed(await invoke(r, "a/b:a"));
    assert.deepEqual([f.status, f.code], [503, "unavailable"]);
    assert.equal(f.detail, unavailableAct());
    assert.ok(!f.detail?.includes(fixed("NOTHING_WRITTEN")));
    assert.ok(
      !("n" in ((await r.inner.getObject("/a/b"))?.members ?? {})),
      "the held set was dropped",
    );
  });

  it("from a native action that wrote nothing: still MAY_HAVE_WRITTEN, since its handler ran", async () => {
    const r = await world([act("a/b:a", (c: Ctx) => Promise.reject(c.unavailable(5)))]);
    assert.equal(failed(await invoke(r, "a/b:a")).detail, unavailableAct());
  });

  it("a native function adds nothing to the count: a write it attempted and was refused leaves NOTHING_WRITTEN", async () => {
    const r = await world([
      fn("a/b:f", async (c: Ctx) => {
        await c.objects.setAt("x/y", "n", 1).catch(() => undefined); // refused: forbidden-side-effect
        throw c.unavailable(5);
      }),
    ]);
    assert.equal(failed(await invoke(r, "a/b:f")).detail, unavailableFn());
    assert.ok(!("n" in ((await r.inner.getObject("/x/y"))?.members ?? {})));
  });
});

describe("Retry-After at a root", () => {
  it("a native function's carries the handler's seconds and an action's carries none (core.fetch)", async () => {
    const r = await world([
      fn("a/b:f", (c: Ctx) => Promise.reject(c.unavailable(7))),
      act("a/b:a", (c: Ctx) => Promise.reject(c.unavailable(7))),
    ]);
    const fres = await getv(r, "a/b:f");
    await verbProblem(fres, 503, "unavailable", ":f");
    assert.equal(fres.headers.get("retry-after"), "7");
    const ares = await post(r, "a/b:a");
    const b = await verbProblem(ares, 503, "unavailable", ":a");
    assert.equal(ares.headers.get("retry-after"), null);
    assert.equal(b.detail, `${fixed("NATIVE_UNAVAILABLE")}; ${MAY_HAVE_WRITTEN}`);
  });
});

describe("a handler's 503 is not a core.invoke hint", () => {
  it("carries status, code and detail and no retry member", async () => {
    const r = await world([fn("a/b:f", (c: Ctx) => Promise.reject(c.unavailable(7)))]);
    const f = failed(await invoke(r, "a/b:f"));
    assert.deepEqual(Object.keys(f).sort(), ["code", "detail", "ok", "status"]);
  });
});

describe("a call the handler made and did not wait for (ADR 0040 section 2)", () => {
  // The write is allowed, so nothing refuses it: the handler's unavailable stays the answer, and the action still may have written.
  it("a queued write that lands does not change the handler's own 503 answer", async () => {
    const r = await world([
      act("a/b:v", (c: Ctx) => {
        void c.objects.setAt("x/y", "n", 1).then(undefined, () => undefined);
        throw c.unavailable(5);
      }),
    ]);
    const f = failed(await invoke(r, "a/b:v"));
    assert.equal(f.status, 503, JSON.stringify(f));
    assert.equal(f.detail, unavailableAct());
  });
});
