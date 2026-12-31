// ADR 0040 section 7 and section 12: identity through a native frame. A native frame hands its children the tree's
// principal and a chain of ownership that stops at the native frame, so what a native parent does to its own context
// never changes what a child sees or may do.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seed } from "./dataPlane.helpers.ts";
import { act, type Ctx, post } from "./native.helpers.ts";
import { plan, planner, stored } from "./nativeCompose.helpers.ts";
import {
  as,
  callAs,
  DISCLOSE,
  members,
  OPEN,
  PAIR,
  rigWith,
  sRig,
  verbOf,
} from "./setSubject.helpers.ts";

const edgeTo = (route: string, kind: "function" | "action") => ({ route, kind });

describe("disclosure: a native parent cannot change what its uploaded child reads of the caller", () => {
  it("a native parent that clears ctx.principal.claims, then composes a child that returns claim('email'): the provider's value", async () => {
    let ran = 0;
    const r = planner(
      sRig(DISCLOSE, {
        nativeVerbs: [
          act(
            "n:r",
            async (c: Ctx) => {
              ran++;
              try {
                (c.principal.claims as Map<string, string>).clear();
              } catch {
                // a frozen map refuses; either way the child must read the provider's value
              }
              return c.compose("c:claim");
            },
            { calls: [edgeTo("c:claim", "function")] },
          ),
        ],
      }),
    );
    await stored(r, "c:claim", "function", plan(["claim", "email"]));
    const caller = JSON.stringify({ sub: "alice", claims: { email: "alice@x.test" } });
    const res = await post(r, "n:r", { as: caller });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(JSON.parse(await res.text()), "alice@x.test");
    assert.equal(ran, 1, "the parent ran and tried to clear");
  });
});

describe("pairwise identity: the chain of ownership stops at a native frame", () => {
  const nativeRoot = (owner: string) =>
    act("a/b:nat", (c: Ctx) => c.compose("a/b:up"), {
      owner,
      calls: [edgeTo("a/b:up", "action")],
    });
  const world = async (owner: string) => {
    const r = rigWith(PAIR, { nativeVerbs: [nativeRoot(owner)] });
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
    await verbOf(r, "a/b:up", "bob", [["setSubject", "for"]]);
    return r;
  };

  for (const owner of ["bob", "platform"]) {
    it(`an uploaded action the caller owns, composed by a native action ${owner} owns: its setSubject is refused 403 forbidden`, async () => {
      const r = await world(owner);
      const res = await callAs(r, "a/b:nat", as("bob"));
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual((res.out as { codes: string[] }).codes, ["forbidden"]);
      assert.ok(!("for" in ((await members(r)) as Record<string, unknown>)), "no subject stored");
    });
  }

  it("the same action called directly by its owner writes the subject (the control)", async () => {
    const r = await world("bob");
    const res = await callAs(r, "a/b:up", as("bob"));
    assert.deepEqual((res.out as { codes: string[] }).codes, ["ok"]);
    assert.equal(((await members(r)) as Record<string, unknown>).for, "bob");
  });

  it("an uploaded action the caller owns, composed by another the caller owns, below a native root: refused too", async () => {
    const r = rigWith(PAIR, {
      nativeVerbs: [
        act("a/b:nat", (c: Ctx) => c.compose("a/b:mid"), {
          owner: "bob",
          calls: [edgeTo("a/b:mid", "action")],
        }),
      ],
    });
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
    await verbOf(r, "a/b:up", "bob", [["setSubject", "for"]]);
    await verbOf(r, "a/b:mid", "bob", [["call", "a/b:up"]]);
    const control = await callAs(r, "a/b:mid", as("bob"));
    assert.deepEqual(
      (control.out as { child: { codes: string[] } }).child.codes,
      ["ok"],
      "control",
    );
    const res = await callAs(r, "a/b:nat", as("bob"));
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual((res.out as { child: { codes: string[] } }).child.codes, ["forbidden"]);
  });
});
