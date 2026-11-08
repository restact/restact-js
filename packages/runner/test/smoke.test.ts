import assert from "node:assert/strict";
import { test } from "node:test";
import { PACKAGE } from "../src/index.ts";

test("package entry loads", () => {
  assert.equal(PACKAGE, "@restact/runner");
});
