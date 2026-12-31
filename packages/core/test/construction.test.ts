import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { hostGrants } from "../src/grants.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { answeredAfter, callVerb, deployed, isPending } from "./deadline.helpers.ts";
import {
  assertProblem,
  BASE,
  DISCOVERY,
  fakeProvider,
  get,
  makeCore,
  stubRunner,
} from "./helpers.ts";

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
      // the copied object store is the one the core gets, so the verb store's anchors names it (ADR 0027 section 6)
      const copy = { ...m.objects, ...objects };
      createCore({
        basePath: BASE,
        runner: preemptingRunner(),
        objects: copy as never,
        verbs: { ...m.verbs, ...verbs, anchors: copy } as never,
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
        const readOnly = { ...m.objects, putObject: undefined, deleteObject: undefined };
        createCore({
          basePath: BASE,
          runner: preemptingRunner(),
          objects: readOnly as never,
          verbs: { ...m.verbs, anchors: readOnly } as never,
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
      /createProcessPool from @restact\/runner\/process/.test(e.message) &&
      /createWorkerdDriver from @restact\/runner\/workerd/.test(e.message) &&
      /createExternalDriver from @restact\/runner\/workerd\/external/.test(e.message) &&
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

// ADR 0025 section 1: the host's ceiling. Tests hand it bad values on purpose, so they pass it through a cast; a bad
// value must be refused at construction, never read later.
describe("grants (ADR 0025)", () => {
  type Kind = "pool" | "in process";
  const KINDS: Kind[] = ["pool", "in process"];
  const build = (kind: Kind, grants?: unknown, absent = false) => {
    const m = memoryStore();
    return createCore({
      basePath: BASE,
      // The pool's two flags (ADR 0010 section 7): composition is advertised only with both, and preemptingRunner has one.
      runner: (kind === "pool"
        ? { ...stubRunner(), asyncImports: true, preempts: true }
        : stubRunner()) as never,
      ...(kind === "pool" ? {} : { trustedVerbs: true }),
      objects: m.objects,
      verbs: m.verbs,
      artifacts: m.artifacts,
      principal: fakeProvider(),
      etagKey: "k".repeat(32),
      ...((absent ? {} : { grants }) as object),
    });
  };
  const featuresOf = async (core: ReturnType<typeof build>) => {
    const res = await core.fetch(get(DISCOVERY), {}, DISCOVERY);
    assert.equal(res.status, 200);
    return (await res.json()) as { service: { features: string[] } };
  };
  const body = async (core: ReturnType<typeof build>) => {
    const res = await core.fetch(get(DISCOVERY), {}, DISCOVERY);
    return res.text();
  };

  const plain = Object.assign(Object.create(null) as object, { compose: "allow" });
  const OK: [string, unknown][] = [
    ["absent", undefined],
    ["{}", {}],
    ['{ compose: "allow" }', { compose: "allow" }],
    ['{ object: "allow" }', { object: "allow" }],
    ['both "allow"', { compose: "allow", object: "allow" }],
    ['both "deny"', { compose: "deny", object: "deny" }],
    ["{ compose: undefined }", { compose: undefined }],
    ["{ object: undefined, compose: undefined }", { object: undefined, compose: undefined }],
    ["a null-prototype object", plain],
  ];
  for (const kind of KINDS) {
    for (const [name, value] of OK) {
      it(kind + ": constructs with grants " + name, () => {
        assert.doesNotThrow(() => build(kind, value));
      });
    }

    it(
      kind + ": absent, {} and every member allow give one discovery document, byte for byte",
      async () => {
        const a = await body(build(kind, undefined, true));
        assert.ok(a.length > 2, "a document was read");
        for (const v of [
          undefined,
          {},
          { compose: "allow" },
          { object: "allow" },
          { compose: "allow", object: "allow" },
          { compose: undefined, object: undefined },
        ]) {
          assert.equal(await body(build(kind, v)), a, JSON.stringify(v));
        }
      },
    );

    // The negative control for the tests below: a ceiling that denies does change discovery, so a core that ignored
    // the option would fail here and not pass the byte-for-byte check by accident.
    it(kind + ": a denying ceiling changes the document (the option is read)", async () => {
      const a = await body(build(kind, undefined, true));
      assert.notEqual(await body(build(kind, { compose: "deny", object: "deny" })), a);
    });

    const NOT_PLAIN: [string, unknown][] = [
      ["null", null],
      ["[]", []],
      ['"deny"', "deny"],
      ["true", true],
      ["false", false],
      ["0", 0],
      ["new Map()", new Map()],
      [
        "a class instance",
        new (class Ceiling {
          compose = "deny";
        })(),
      ],
      ["a function", () => ({})],
    ];
    for (const [name, value] of NOT_PLAIN) {
      it(kind + ": " + name + " is a TypeError saying grants must be a plain object", () => {
        assert.throws(
          () => build(kind, value),
          (e: unknown) =>
            e instanceof TypeError &&
            e.message.startsWith("createCore: ") &&
            /grants must be a plain object/.test(e.message),
        );
      });
    }

    for (const key of ["composer", "event", "redirects", "Compose", "llm"]) {
      it(kind + ": the key " + key + " is a TypeError naming it and the two members", () => {
        assert.throws(
          () => build(kind, { [key]: "deny" }),
          (e: unknown) =>
            e instanceof TypeError &&
            e.message.includes(key) &&
            /\bcompose\b/.test(e.message.replace(key, "")) &&
            /\bobject\b/.test(e.message.replace(key, "")),
        );
      });
    }

    it(kind + ": a bad key beside a good member is still refused", () => {
      assert.throws(() => build(kind, { compose: "allow", redirects: "none" }), /redirects/);
    });

    // Every own key is judged, whatever its kind or enumerability, so a misspelling cannot hide from an Object.keys.
    it(kind + ": a symbol key is a TypeError", () => {
      assert.throws(
        () => build(kind, { compose: "allow", [Symbol("object")]: "deny" }),
        (e: unknown) => e instanceof TypeError && /\bcompose\b/.test(String(e.message)),
      );
    });

    it(kind + ": a non-enumerable key is a TypeError naming it and the two members", () => {
      const hidden = Object.defineProperty({ compose: "allow" }, "composer", {
        value: "deny",
        enumerable: false,
      });
      assert.deepEqual(
        Object.keys(hidden),
        ["compose"],
        "the premise: Object.keys does not see it",
      );
      assert.throws(
        () => build(kind, hidden),
        (e: unknown) =>
          e instanceof TypeError &&
          e.message.includes("composer") &&
          /\bobject\b/.test(e.message.replace("composer", "")),
      );
    });

    const BAD_VALUES: [string, unknown][] = [
      ['"Deny"', "Deny"],
      ['""', ""],
      ['"read"', "read"],
      ["null", null],
      ["false", false],
      ["true", true],
      ["1", 1],
      ['["deny"]', ["deny"]],
    ];
    for (const member of ["compose", "object"]) {
      for (const [name, value] of BAD_VALUES) {
        it(
          kind +
            ": " +
            member +
            " " +
            name +
            " is a TypeError naming the member and the two values",
          () => {
            assert.throws(
              () => build(kind, { [member]: value }),
              (e: unknown) =>
                e instanceof TypeError &&
                e.message.includes(member) &&
                /"allow"/.test(e.message) &&
                /"deny"/.test(e.message),
            );
          },
        );
      }
    }

    // object is the member used here: in process compose is never advertised, so a compose ceiling shows nothing.
    const advertised = async (core: ReturnType<typeof build>) =>
      (await featuresOf(core)).service.features.includes("object-self-path");

    it(
      kind + ": a getter member is read once, and a later request sees the value it gave then",
      async () => {
        assert.ok(
          await advertised(build(kind, undefined, true)),
          "control: the host advertises object-self-path",
        );
        let reads = 0;
        const grants = {
          get object() {
            reads++;
            return reads === 1 ? "deny" : "allow";
          },
        };
        const core = build(kind, grants);
        assert.equal(reads, 1, "each member is read once, at construction");
        for (let i = 0; i < 3; i++) assert.equal(await advertised(core), false);
        assert.equal(reads, 1, "no request reads it again");
      },
    );

    it(kind + ": a Proxy cannot answer differently after construction", async () => {
      let flip = false;
      const grants = new Proxy(
        { object: "deny" },
        {
          get(t, k, r) {
            const v = Reflect.get(t, k, r);
            return flip && k === "object" ? "allow" : v;
          },
        },
      );
      const core = build(kind, grants);
      flip = true;
      assert.equal(await advertised(core), false);
    });

    it(kind + ": a later change to the object the host passed changes nothing", async () => {
      const grants: { object: string } = { object: "deny" };
      const core = build(kind, grants);
      assert.equal(await advertised(core), false);
      const before = await body(core);
      grants.object = "allow";
      assert.equal(await body(core), before);
      assert.equal(await advertised(core), false);
    });
  }

  it("on the pool, compose deny drops composition and leaves the rest of the features as they were", async () => {
    const base = (await featuresOf(build("pool", undefined, true))).service.features;
    assert.ok(base.includes("composition"), "control: the pool advertises composition");
    const denied = (await featuresOf(build("pool", { compose: "deny" }))).service.features;
    assert.deepEqual(
      base.filter((t) => t !== "composition"),
      denied,
    );
  });
});

// ADR 0031 section 7: `HostGrants.query` is true when object is full or read and the store has `scan`.
describe("hostGrants and verb-object-query (ADR 0031 section 7)", () => {
  type In = Parameters<typeof hostGrants>[0];
  const POOL = { asyncImports: true, preempts: true };
  const INPROC = { asyncImports: false, preempts: false };
  const stores = (o: Partial<In["objects"]> & { scan: boolean }) =>
    ({ writable: true, children: true, sync: true, ...o }) as In["objects"];
  const grants = (
    runner: typeof POOL,
    objects: In["objects"],
    object: "allow" | "deny" = "allow",
    verbsSync = true,
  ) =>
    hostGrants({
      ceiling: { compose: "allow", object },
      runner,
      objects,
      verbs: { sync: verbsSync },
      http: false,
      identity: false,
    }) as ReturnType<typeof hostGrants> & { query?: boolean };

  const rows: [string, ReturnType<typeof grants>, "full" | "read" | "none", boolean][] = [
    ["full with scan", grants(POOL, stores({ scan: true })), "full", true],
    ["full without scan", grants(POOL, stores({ scan: false })), "full", false],
    [
      "read (no children) with scan",
      grants(POOL, stores({ children: false, scan: true })),
      "read",
      true,
    ],
    [
      "read (no children) without scan",
      grants(POOL, stores({ children: false, scan: false })),
      "read",
      false,
    ],
    [
      "read (read-only) with scan",
      grants(POOL, stores({ writable: false, scan: true })),
      "read",
      true,
    ],
    [
      "read in process, async VerbStore, with scan",
      grants(INPROC, stores({ scan: true }), "allow", false),
      "read",
      true,
    ],
    [
      "none in process over an async store, with scan",
      grants(INPROC, stores({ sync: false, scan: true })),
      "none",
      false,
    ],
    [
      "none under the ceiling, with scan",
      grants(POOL, stores({ scan: true }), "deny"),
      "none",
      false,
    ],
  ];
  for (const [name, g, tier, query] of rows) {
    it(`${name}: object is ${tier} and query is ${query}`, () => {
      assert.equal(g.object, tier, "control: the tier is the one section 2 gives");
      assert.equal(g.query, query);
    });
  }

  it("is decided by the store's scan alone: the same host, scan removed, loses query and nothing else", () => {
    const { query: _q, ...rest } = grants(POOL, stores({ scan: true }));
    const without = grants(POOL, stores({ scan: false }));
    const { query: _w, ...restWithout } = without;
    assert.equal(grants(POOL, stores({ scan: true })).query, true);
    assert.equal(without.query, false);
    assert.deepEqual(rest, restWithout);
  });
});

describe("the request deadline option (#240)", () => {
  it("refuses a requestTimeoutMs that is not an integer from 1 to 2**31 - 1", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, "45000"]) {
      assert.throws(() => makeCore({ requestTimeoutMs: bad } as never), TypeError, String(bad));
    }
  });

  for (const ms of [1, 2 ** 31 - 1]) {
    it(`accepts ${ms}, and it is the deadline`, async (t) => {
      const { c, slow, r } = await deployed(t, { ms });
      slow.hold("verbs.candidates");
      const p = callVerb(r);
      await slow.reached("verbs.candidates");
      await c.advance(ms - 1);
      assert.equal(await isPending(p), true, `still waiting at ${ms - 1} ms`);
      await c.advance(1);
      await assertProblem(await answeredAfter(p), 504, "timeout");
    });
  }

  it("the default is 45,000 ms", async (t) => {
    const { c, slow, r } = await deployed(t, { ms: null });
    slow.hold("verbs.candidates");
    const p = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(44_999);
    assert.equal(await isPending(p), true, "still waiting at 44,999 ms");
    await c.advance(1);
    await assertProblem(await answeredAfter(p), 504, "timeout");
  });
});
