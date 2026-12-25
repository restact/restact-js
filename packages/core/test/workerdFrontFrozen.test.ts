// ADR 0019 with ADR 0026 section 11: hosted, the real front preempts, so a core takes it without trustedVerbs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { fakeProvider } from "./helpers.ts";
import { front, HOSTED } from "./workerdFront.helpers.ts";

const core = (runner: unknown) => {
  const m = memoryStore();
  // The store is writable, so only preempts can let this construct: no trustedVerbs.
  assert.equal(typeof m.verbs.put, "function");
  return createCore({
    basePath: "/restact",
    runner: runner as never,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(),
    etagKey: "k".repeat(32),
  });
};

describe("createCore over the real workerd front on a frozen clock", () => {
  for (const [name, statement] of [
    ["externallyContained", HOSTED],
    ["uncontained", { uncontained: true }],
  ] as const) {
    it(`${name}: constructs over a writable store without trustedVerbs`, async () => {
      const { driver } = await front(statement, { frozen: true });
      assert.doesNotThrow(() => core(driver));
    });
  }
});
