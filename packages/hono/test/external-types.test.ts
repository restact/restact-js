// The TypeScript of the external executor's guide (ADR 0042), its Hono app included, checked as the page has it. Types
// only: nothing is run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { typeCheckGuide } from "../../runner/test/guide-types.ts";

test("X6k.06 the guide's TypeScript blocks type-check as written", () => {
  assert.equal(typeCheckGuide(), "");
});
