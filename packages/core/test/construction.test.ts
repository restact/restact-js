import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { BASE, fakeProvider, makeCore } from "./helpers.ts";

describe("createCore construction", () => {
  it("refuses a provider whose challenge is not a non-empty string", () => {
    for (const challenge of ["", undefined, 5]) {
      assert.throws(
        () => makeCore({ principal: fakeProvider(undefined, { challenge: challenge as never }) }),
        Error,
      );
    }
  });

  it("accepts a well-formed configuration", () => {
    assert.doesNotThrow(() => makeCore());
  });

  describe("a store without atomic conditional writes", () => {
    function warnings(run: () => void) {
      const warn = mock.method(console, "warn", () => {});
      try {
        run();
        return warn.mock.calls.map((c) => c.arguments.join(" "));
      } finally {
        warn.mock.restore();
      }
    }
    const build = (objects: object, verbs: object) => () => {
      const m = memoryStore();
      createCore({
        basePath: BASE,
        runner: {},
        objects: { ...m.objects, ...objects } as never,
        verbs: { ...m.verbs, ...verbs } as never,
        principal: fakeProvider(),
      });
    };

    it("with write methods gets exactly one warning naming the store and the reason", () => {
      const w = warnings(build({ atomicConditional: false }, {}));
      assert.equal(w.length, 1, "console.warn must fire once");
      assert.match(w[0] ?? "", /objects/i);
      assert.match(w[0] ?? "", /atomic/i);
    });

    it("the same holds for the verb store", () => {
      const w = warnings(build({}, { atomicConditional: false }));
      assert.equal(w.length, 1);
      assert.match(w[0] ?? "", /verbs/i);
    });

    it("without write methods is read-only by intent and gets no warning", () => {
      const w = warnings(
        build({ atomicConditional: false, putObject: undefined, deleteObject: undefined }, {}),
      );
      assert.equal(w.length, 0);
    });

    it("memoryStore() gets none", () => {
      assert.equal(warnings(build({}, {})).length, 0);
    });
  });
});
