import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { BASE, fakeProvider, makeCore, stubRunner } from "./helpers.ts";

// Keeps the #94 warning out of the etagKey/atomic-store warning counts below.
const preemptingRunner = () => ({ ...stubRunner(), preempts: true });

describe("createCore construction", () => {
  it("refuses a provider whose challenge is not a non-empty string", () => {
    for (const challenge of ["", undefined, 5]) {
      assert.throws(
        () => makeCore({ principal: fakeProvider(undefined, { challenge: challenge as never }) }),
        Error,
      );
    }
  });

  it("refuses a challenge that is not a legal header value", () => {
    for (const challenge of ["Bearer\r\nSet-Cookie: x=1", "Bearer\nx", "Bearer\u0000"]) {
      assert.throws(
        () => makeCore({ principal: fakeProvider(undefined, { challenge }) }),
        /legal header value/,
      );
    }
  });

  it("refuses identityFields holding a value that is not a legal header field name", () => {
    for (const bad of ["", "bad name", "x\r\ny", "a:b", "caf\u00e9", "(x)", 5]) {
      assert.throws(
        () =>
          makeCore({
            principal: fakeProvider(undefined, { identityFields: ["authorization", bad as never] }),
          }),
        Error,
        JSON.stringify(bad),
      );
    }
    assert.doesNotThrow(() =>
      makeCore({
        principal: fakeProvider(undefined, { identityFields: ["authorization", "x-api-key"] }),
      }),
    );
  });

  it("refuses a Promise as the principal, telling the caller to await bearerProvider", () => {
    const p = Promise.resolve(fakeProvider());
    assert.throws(() => makeCore({ principal: p as never }), /await/);
  });

  it("refuses a maxShapeChildren that is not a positive integer (ADR 0014)", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, "10", Number.POSITIVE_INFINITY, 2 ** 53]) {
      assert.throws(() => makeCore({ maxShapeChildren: bad } as never), TypeError, String(bad));
    }
  });

  it("accepts the default and a positive integer maxShapeChildren", () => {
    assert.doesNotThrow(() => makeCore());
    assert.doesNotThrow(() => makeCore({ maxShapeChildren: 1 } as never));
    assert.doesNotThrow(() => makeCore({ maxShapeChildren: 5000 } as never));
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
        runner: preemptingRunner(),
        objects: { ...m.objects, ...objects } as never,
        verbs: { ...m.verbs, ...verbs } as never,
        principal: fakeProvider(),
        etagKey: "k".repeat(32),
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

    it("a writable store with no etagKey gets one warning about per-instance tags", () => {
      const w = warnings(() => {
        createCore({
          basePath: BASE,
          runner: preemptingRunner(),
          ...memoryStore(),
          principal: fakeProvider(),
        });
      });
      assert.equal(w.length, 1);
      assert.match(w[0] ?? "", /etagKey/);
    });

    it("a read-only object store with no etagKey gets no warning", () => {
      const w = warnings(() => {
        const m = memoryStore();
        createCore({
          basePath: BASE,
          runner: preemptingRunner(),
          objects: { ...m.objects, putObject: undefined, deleteObject: undefined } as never,
          verbs: m.verbs,
          artifacts: m.artifacts,
          principal: fakeProvider(),
        });
      });
      assert.deepEqual(w, []);
    });

    it("memoryStore() gets none", () => {
      assert.equal(warnings(build({}, {})).length, 0);
    });
  });

  // #94: an in-process runner cannot preempt a loop, so a writable verb store (deploy) is the risk.
  describe("a writable verb store with a runner that cannot preempt", () => {
    function warnings(runner: object, verbsOver: object = {}) {
      const warn = mock.method(console, "warn", () => {});
      try {
        const m = memoryStore();
        createCore({
          basePath: BASE,
          runner: runner as never,
          objects: m.objects,
          verbs: { ...m.verbs, ...verbsOver } as never,
          artifacts: m.artifacts,
          principal: fakeProvider(),
          etagKey: "k".repeat(32),
        });
        return warn.mock.calls.map((c) => c.arguments.join(" "));
      } finally {
        warn.mock.restore();
      }
    }

    it("a store served read-only gets no preempt warning", () => {
      for (const over of [
        { atomicConditional: false },
        { put: undefined },
        { delete: undefined },
      ]) {
        const w = warnings(stubRunner(), over);
        assert.ok(!w.some((l) => /preempt/.test(l)), `preempt warning for ${Object.keys(over)[0]}`);
      }
    });

    it("warns once when preempts is absent", () => {
      const w = warnings(stubRunner());
      assert.equal(w.length, 1, "console.warn must fire once");
      assert.match(w[0] ?? "", /preempt/);
    });

    it("warns once when preempts is false, and the text names preemption", () => {
      const w = warnings({ ...stubRunner(), preempts: false });
      assert.equal(w.length, 1);
      assert.match(w[0] ?? "", /preempt/i);
    });

    it("does not warn for a runner that preempts", () => {
      assert.deepEqual(warnings({ ...stubRunner(), preempts: true }), []);
    });

    it("does not warn for a read-only verb store", () => {
      assert.deepEqual(warnings(stubRunner(), { put: undefined, delete: undefined }), []);
    });
  });
});
