// Review carry-overs of ADR 0027: the operator answer needs the mark the core sets on a full-authority principal, and a
// pattern with a leading slash is a caller bug that the binding helpers refuse instead of passing through.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchorOf, isOperator, refuseRootScope } from "../src/binding.ts";
import { aliceOperator, rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";

const ctx = (operator: (p: never) => boolean) =>
  ({
    provider: { configured: true, challenge: "Bearer" },
    vary: "authorization",
    binding: { mode: "strict", operator, guard: true, verbs: {} },
  }) as never;
const principal = (sub: string | null) =>
  ({ sub, roles: [], groups: [], scopes: [], claims: new Map() }) as never;

describe("R1: only a principal the core produced for a full-authority request is an operator", () => {
  it("a principal built by hand with an operator's subject is not an operator, whatever the predicate says", () => {
    let asked = 0;
    const yes = () => {
      asked++;
      return true;
    };
    assert.equal(isOperator(ctx(yes), principal("alice")), false);
    // a spread copy is a new object too, so it carries no mark
    assert.equal(isOperator(ctx(yes), { ...(principal("alice") as object) } as never), false);
    assert.equal(asked, 0, "the predicate is not consulted for an unmarked principal");
  });

  // The positive side stays: the core's own principal reaches the predicate and a root-scope deploy is admitted.
  it("an operator authenticated through the core still deploys at root scope", async () => {
    const r = rig({ operator: aliceOperator });
    assert.equal((await deploy(r, ":rootping", { as: "alice" })).status, 201);
    assert.equal((await deploy(r, ":rootpong", { as: "bob" })).status, 403);
  });
});

describe("R2: a pattern with a leading slash is refused with a TypeError", () => {
  for (const pattern of ["/a", "/a/b", "/{id}", "/"]) {
    it(`anchorOf(${JSON.stringify(pattern)}) throws`, () => {
      assert.throws(() => anchorOf(pattern), TypeError);
    });
    it(`refuseRootScope on ${JSON.stringify(pattern)} throws instead of passing it through`, () => {
      const yes = () => true;
      assert.throws(() => refuseRootScope(ctx(yes), principal("bob"), pattern), TypeError);
    });
  }

  it("patterns without a leading slash are unaffected", () => {
    assert.equal(anchorOf("a/b"), "/a/b");
    assert.equal(anchorOf("counters/{id}"), "/counters");
    assert.equal(anchorOf(""), undefined);
    assert.equal(anchorOf("{id}/x"), undefined);
  });
});
