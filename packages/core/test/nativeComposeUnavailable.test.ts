// ADR 0040 section 6 and section 7: the handler's Retry-After and its cause, through composed calls. The hint crosses
// every parent beside the refusal, and the root sends it only while the tree wrote nothing. Each case names the tree.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act as upAct, fn as upFn } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import {
  act,
  type Ctx,
  enc,
  fixed,
  fn,
  MAY_HAVE_WRITTEN,
  unavailableAct,
  unavailableFn,
  verbProblem,
  verr,
} from "./native.helpers.ts";
import { crig, plan, planner, stored } from "./nativeCompose.helpers.ts";
import { losing, objectRig } from "./object.helpers.ts";
import { OPEN } from "./setSubject.helpers.ts";

type CR = ReturnType<typeof crig>;
const send = (r: { call: CR["call"] }, route: string, method = "POST") =>
  r.call(method, `/${route}`, { as: "alice", ...(method === "POST" ? { body: "x" } : {}) });
const unavail = (n: number) => (c: Ctx) => Promise.reject(c.unavailable(n));
const edge = (route: string, kind: "function" | "action" = "function") => ({
  calls: [{ route, kind }],
});

// The root's 503 with the hint: the seconds, and the fixed cause joined to the "nothing was written" clause.
async function hinted(res: Response, seconds: number, verb = ":v") {
  const b = await verbProblem(res, 503, "unavailable", verb);
  assert.equal(b.detail, unavailableFn());
  assert.equal(res.headers.get("retry-after"), String(seconds));
}
// The root's 503 without it: the write clause, and no Retry-After.
async function unhinted(res: Response, verb = ":v") {
  const b = await verbProblem(res, 503, "unavailable", verb);
  assert.equal(b.detail, unavailableAct());
  assert.ok(b.detail?.includes(MAY_HAVE_WRITTEN));
  assert.equal(res.headers.get("retry-after"), null, "a write may have landed: no hint");
}

describe("an uploaded parent passes up a native child's ctx.unavailable(7)", () => {
  it("a native function child, nothing written: the parent sees the cause, the root sends Retry-After: 7 and NOTHING_WRITTEN", async () => {
    const r = crig([fn("n:f", unavail(7))]);
    await upAct(r, "p:v", [["call", "n:f"]], ["n:f"]);
    await hinted(await send(r, "p:v"), 7);
    const seen = r.stub.caught[0];
    assert.equal(seen?.code, "unavailable", "the parent saw the refusal");
    assert.ok(seen?.message.includes(fixed("NATIVE_UNAVAILABLE")), "with the fixed cause");
  });

  it("a native action child: MAY_HAVE_WRITTEN and no Retry-After, since its handler ran", async () => {
    const r = crig([act("n:a", unavail(7))]);
    await upAct(r, "p:v", [["call", "n:a"]], ["n:a"]);
    await unhinted(await send(r, "p:v"));
  });

  it("a setAt on another path first (the tree's count is 1): MAY_HAVE_WRITTEN and no Retry-After", async () => {
    const r = planner(objectRig({ nativeVerbs: [fn("q:f", unavail(7))] }));
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    await stored(r, "a/b:up", "action", plan(["setAt", "/x/y", "n", "v"], ["call", "q:f"]), [
      ["q:f", "function"],
    ]);
    await unhinted(await send(r, "a/b:up"), ":up");
    const kept = (await r.inner.getObject("/x/y"))?.members;
    assert.ok(kept && "n" in kept, "the setAt did land: the withheld hint is not for nothing");
  });

  it("a setAtIf refused as a version conflict on every attempt (the count returns to 0): Retry-After: 7 and NOTHING_WRITTEN", async () => {
    let lost = 0;
    const r = planner(
      objectRig({ nativeVerbs: [fn("q:f", unavail(7))], objects: losing(1000, () => lost++) }),
    );
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    await stored(r, "a/b:up", "action", plan(["setAtIf", "/x/y", "n", "v"], ["call", "q:f"]), [
      ["q:f", "function"],
    ]);
    const res = await send(r, "a/b:up");
    assert.ok(lost >= 1, "the store's conflict was reached, so the count was taken back");
    await hinted(res, 7, ":up");
  });

  it("an uploaded child that committed a write, then a later native function child's refusal: no Retry-After", async () => {
    const r = planner(objectRig({ nativeVerbs: [fn("q:f", unavail(7))] }));
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    await stored(r, "a/b:w", "action", plan(["setAt", "/x/y", "n", "v"]));
    await stored(r, "a/b:up", "action", plan(["call", "a/b:w"], ["call", "q:f"]), [
      ["a/b:w", "action"],
      ["q:f", "function"],
    ]);
    await unhinted(await send(r, "a/b:up"), ":up");
  });

  it("a native action child that returned bytes, then a later native function child's refusal: no Retry-After", async () => {
    const r = crig([act("n:a", () => enc("done")), fn("n:f", unavail(7))]);
    await upAct(
      r,
      "p:v",
      [
        ["call", "n:a"],
        ["call", "n:f"],
      ],
      ["n:a", "n:f"],
    );
    await unhinted(await send(r, "p:v"));
  });

  it("code unavailable with the fixed cause that no child raised: 422 invalid-input naming it, no Retry-After", async () => {
    // A guest cannot mint the hint: only a refusal a native handler raised carries one (regression guard).
    const r = crig([fn("n:f", () => enc("fine"))]);
    await upAct(
      r,
      "p:v",
      [
        ["call", "n:f"],
        ["err", "unavailable", fixed("NATIVE_UNAVAILABLE"), false],
      ],
      ["n:f"],
    );
    const res = await send(r, "p:v");
    const b = await verbProblem(res, 422, "invalid-input");
    assert.match(String(b.detail), /unavailable/);
    assert.equal(res.headers.get("retry-after"), null);
  });
});

describe("a native parent passes up the same refusal by rethrowing the ctx.compose rejection", () => {
  it("a native function parent: 503 with Retry-After: 7", async () => {
    const r = crig([fn("n:p", (c: Ctx) => c.compose("n:f"), edge("n:f")), fn("n:f", unavail(7))]);
    await hinted(await send(r, "n:p", "GET"), 7, ":p");
  });

  it("a native action parent: MAY_HAVE_WRITTEN and no Retry-After", async () => {
    const r = crig([act("n:p", (c: Ctx) => c.compose("n:f"), edge("n:f")), fn("n:f", unavail(7))]);
    await unhinted(await send(r, "n:p"), ":p");
  });

  it("an uploaded parent whose two native function children raise unavailable(3) then unavailable(9): Retry-After: 9", async () => {
    // Both refusals are one code and one cause, so they share a record key and the later hint is kept.
    const r = crig([fn("n:f3", unavail(3)), fn("n:f9", unavail(9))]);
    await upFn(
      r,
      "p:v",
      [
        ["call", "n:f3", { mode: "catch" }],
        ["call", "n:f9"],
      ],
      ["n:f3", "n:f9"],
    );
    await hinted(await send(r, "p:v", "GET"), 9);
  });
});

describe("a hint crosses every parent", () => {
  it("an uploaded function composing an uploaded function composing a native function: Retry-After: 7", async () => {
    const r = crig([fn("n:f", unavail(7))]);
    await upFn(r, "u:two", [["call", "n:f"]], ["n:f"]);
    await upFn(r, "u:one", [["call", "u:two"]], ["u:two"]);
    await hinted(await send(r, "u:one", "GET"), 7, ":one");
  });

  it("with a native function in the middle that rethrows: Retry-After: 7", async () => {
    const r = crig([
      fn("n:mid", (c: Ctx) => c.compose("u:two"), edge("u:two")),
      fn("n:f", unavail(7)),
    ]);
    await upFn(r, "u:two", [["call", "n:f"]], ["n:f"]);
    await upFn(r, "u:one", [["call", "n:mid"]], ["n:mid"]);
    await hinted(await send(r, "u:one", "GET"), 7, ":one");
  });
});

describe("a native child's VerbError with a code only the server attests", () => {
  for (const code of ["quota", "timeout"]) {
    it(`${code}: the parent sees 422 invalid-input naming it, and a root that passes it up answers 422 with no Retry-After`, async () => {
      const r = crig([
        fn("n:f", () => {
          throw verr(code, "m");
        }),
      ]);
      await upAct(r, "c:v", [["call", "n:f", { mode: "catch" }]], ["n:f"]);
      await upAct(r, "p:v", [["call", "n:f"]], ["n:f"]);
      assert.equal(await (await send(r, "c:v")).text(), "caught:invalid-input");
      assert.match(r.stub.caught[0]?.message ?? "", new RegExp(code), "the refusal names the code");
      const res = await send(r, "p:v");
      const b = await verbProblem(res, 422, "invalid-input");
      assert.match(String(b.detail), new RegExp(code));
      assert.equal(res.headers.get("retry-after"), null);
    });
  }
});
