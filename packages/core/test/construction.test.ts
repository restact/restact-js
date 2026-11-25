import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { answered, callVerb, deployed, isPending } from "./deadline.helpers.ts";
import { assertProblem, BASE, fakeProvider, makeCore, stubRunner } from "./helpers.ts";

// A preempting runner needs no trustedVerbs opt-in (ADR 0019), so the warning counts below see only their own subject.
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

  // ADR 0019: a runner that cannot preempt serves only verbs the operator trusts, whatever the VerbStore holds.
  describe("a runner that cannot preempt (ADR 0019)", () => {
    const ABSENT = Symbol("absent");
    type Trusted = boolean | undefined | typeof ABSENT;
    const stores: Record<string, object> = {
      "a writable store": {},
      "a store without put and delete": { put: undefined, delete: undefined },
      "a store whose atomicConditional is false": { atomicConditional: false },
    };
    // preempts values that are not the boolean true: absent, false, and truthy look-alikes.
    const nonPreempting: [string, object][] = [
      ["preempts absent", stubRunner()],
      ["preempts false", { ...stubRunner(), preempts: false }],
      ["preempts 1", { ...stubRunner(), preempts: 1 }],
      ['preempts "true"', { ...stubRunner(), preempts: "true" }],
    ];

    function build(runner: object, verbsOver: object, trusted: Trusted, etag = true) {
      const m = memoryStore();
      return createCore({
        basePath: BASE,
        runner: runner as never,
        ...(trusted === ABSENT ? {} : { trustedVerbs: trusted as never }),
        objects: m.objects,
        verbs: { ...m.verbs, ...verbsOver } as never,
        artifacts: m.artifacts,
        principal: fakeProvider(),
        ...(etag ? { etagKey: "k".repeat(32) } : {}),
      });
    }
    // Runs the build with the console's log, info, warn, error and debug captured; returns what it logged and what it threw.
    function attempt(fn: () => unknown) {
      const methods = ["log", "info", "warn", "error", "debug"] as const;
      const spies = methods.map((name) => mock.method(console, name, () => {}));
      try {
        let error: unknown;
        try {
          fn();
        } catch (e) {
          error = e;
        }
        return {
          error,
          logs: spies.flatMap((spy, i) =>
            spy.mock.calls.map((c) => `console.${methods[i]}: ${c.arguments.join(" ")}`),
          ),
        };
      } finally {
        for (const spy of spies) spy.mock.restore();
      }
    }
    const isRefusal = (e: unknown) =>
      e instanceof TypeError &&
      e.message.startsWith("createCore: ") &&
      /cannot preempt/.test(e.message) &&
      /createPool/.test(e.message) &&
      /@restact\/runner\/node/.test(e.message) &&
      /trustedVerbs: true/.test(e.message);

    for (const [storeName, over] of Object.entries(stores)) {
      for (const [runnerName, runner] of nonPreempting) {
        for (const [trustedName, trusted] of [
          ["trustedVerbs absent", ABSENT],
          ["trustedVerbs undefined", undefined],
          ["trustedVerbs false", false],
        ] as [string, Trusted][]) {
          it(`${storeName}, ${runnerName}, ${trustedName}: throws a TypeError naming createPool and trustedVerbs, and logs nothing about preemption`, () => {
            const { error, logs } = attempt(() => build(runner, over, trusted));
            assert.ok(isRefusal(error), `got: ${String(error)}`);
            // The atomic-store warning is that store's own and may precede the refusal; nothing else logs.
            assert.deepEqual(
              logs.filter((l) => !/atomic/i.test(l)),
              [],
            );
          });
        }

        it(`${storeName}, ${runnerName}, trustedVerbs true: constructs and never mentions preemption`, () => {
          const { error, logs } = attempt(() => build(runner, over, true));
          assert.equal(error, undefined);
          // A store that cannot commit atomically still gets its own warning; every other store logs nothing.
          const atomic = storeName.includes("atomicConditional");
          assert.equal(logs.length, atomic ? 1 : 0, logs.join(" | "));
          if (atomic) assert.match(logs[0] ?? "", /atomic/i);
        });
      }

      const preempting = { ...stubRunner(), preempts: true };
      for (const [trustedName, trusted] of [
        ["absent", ABSENT],
        ["undefined", undefined],
        ["false", false],
        ["true", true],
      ] as [string, Trusted][]) {
        it(`${storeName}, preempts true, trustedVerbs ${trustedName}: constructs (true has no effect) and logs nothing extra`, () => {
          const { error, logs } = attempt(() => build(preempting, over, trusted));
          assert.equal(error, undefined);
          // Only a store that cannot commit atomically has a warning of its own.
          const atomic = storeName.includes("atomicConditional");
          assert.equal(logs.length, atomic ? 1 : 0, logs.join(" | "));
          if (atomic) assert.match(logs[0] ?? "", /atomic/i);
        });
      }
    }

    it("a writable store with no etagKey, opted in, logs exactly one warning and it is about etagKey", () => {
      const { error, logs } = attempt(() => build(stubRunner(), {}, true, false));
      assert.equal(error, undefined);
      assert.equal(logs.length, 1, logs.join(" | "));
      assert.match(logs[0] ?? "", /etagKey/);
    });

    it("a refused build on a writable store with an etagKey logs nothing", () => {
      const { error, logs } = attempt(() => build(stubRunner(), {}, ABSENT, true));
      assert.ok(isRefusal(error));
      assert.deepEqual(logs, []);
    });

    // The shape errors keep their own message, so a runner that is broken in two ways is told about the first.
    it("a runner with no invoke function gets the invoke error, not the preemption one", () => {
      for (const runner of [{}, { preempts: false }, { preempts: 1 }]) {
        const { error } = attempt(() => build(runner, {}, ABSENT));
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /invoke/);
        assert.doesNotMatch(error.message, /cannot preempt/);
      }
    });

    it("a runner whose validate is not a function gets the validate error, not the preemption one", () => {
      const { error } = attempt(() => build({ ...stubRunner(), validate: true }, {}, ABSENT));
      assert.ok(error instanceof TypeError);
      assert.match(error.message, /validate/);
      assert.doesNotMatch(error.message, /cannot preempt/);
    });
  });

  describe("trustedVerbs must be a boolean when present (ADR 0019)", () => {
    const BAD: [string, unknown][] = [
      ["null", null],
      ['"true"', "true"],
      ["1", 1],
      ["0", 0],
      ['""', ""],
      ["{}", {}],
    ];
    const runners: [string, object][] = [
      ["a preempting runner", { ...stubRunner(), preempts: true }],
      ["a runner that cannot preempt", stubRunner()],
    ];
    for (const [runnerName, runner] of runners) {
      for (const [valueName, value] of BAD) {
        it(`${valueName} with ${runnerName} throws a TypeError saying trustedVerbs must be a boolean`, () => {
          const m = memoryStore();
          assert.throws(
            () =>
              createCore({
                basePath: BASE,
                runner: runner as never,
                trustedVerbs: value as never,
                ...m,
                principal: fakeProvider(),
                etagKey: "k".repeat(32),
              }),
            (e: unknown) =>
              e instanceof TypeError &&
              e.message.startsWith("createCore: ") &&
              /trustedVerbs/.test(e.message) &&
              /must be a boolean/.test(e.message),
          );
        });
      }
    }
  });
});

describe("the request deadline option (#240)", () => {
  it("choice 2: refuses a requestTimeoutMs that is not an integer from 1 to 2**31 - 1", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, "45000"]) {
      assert.throws(() => makeCore({ requestTimeoutMs: bad } as never), TypeError, String(bad));
    }
  });

  for (const ms of [1, 2 ** 31 - 1]) {
    it(`choice 2: accepts ${ms}, and it is the deadline`, async (t) => {
      const { c, slow, r } = await deployed(t, { ms });
      slow.hold("verbs.candidates");
      const p = callVerb(r);
      await slow.reached("verbs.candidates");
      await c.advance(ms - 1);
      assert.equal(await isPending(p), true, `still waiting at ${ms - 1} ms`);
      await c.advance(1);
      await assertProblem(await answered(p), 504, "timeout");
    });
  }

  it("choice 1: the default is 45,000 ms", async (t) => {
    const { c, slow, r } = await deployed(t, { ms: null });
    slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(44_999);
    assert.equal(await isPending(p), true, "still waiting at 44,999 ms");
    await c.advance(1);
    await assertProblem(await answered(p), 504, "timeout");
  });
});
