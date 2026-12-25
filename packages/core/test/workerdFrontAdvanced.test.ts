// ADR 0019 with ADR 0026 section 11: where the clock advances (Node, wrangler dev, self-hosted workerd) a core still
// refuses the real front, whatever the host states about containment.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { fakeProvider } from "./helpers.ts";
import { CLOCK_ADVANCED, front, HOSTED } from "./workerdFront.helpers.ts";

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

describe("createCore over the real workerd front on an advancing clock", () => {
  for (const [name, statement] of [
    ["externallyContained", HOSTED],
    ["uncontained", { uncontained: true }],
  ] as const) {
    it(`${name}: refuses it without trustedVerbs and says why`, async () => {
      const { driver } = await front(statement, { frozen: false });
      assert.throws(
        () => core(driver),
        (e: unknown) =>
          e instanceof TypeError &&
          e.message.includes("cannot preempt") &&
          e.message.endsWith(`The runner says: ${CLOCK_ADVANCED}.`),
      );
    });
  }
});
