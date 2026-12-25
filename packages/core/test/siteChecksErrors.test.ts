// ADR 0049 section 8, raised errors: what a verb raises or passes on at a covered address is a result every check
// accepted, or a failure. A failure the host found in the frame itself skips the checks.
import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import { forge, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { VerbError } from "../src/index.ts";
import { type CRig, calls, composeRig, fn, type Step } from "./compose.helpers.ts";
import { isPrivate, type Rig, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { clock } from "./deadline.helpers.ts";
import { assertProblem, outErr } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import { act as nativeAct, fn as nativeFn } from "./native.helpers.ts";
import {
  ANSWER,
  atRoute,
  CHECK_FAILED,
  MARKER,
  PICK,
  RESULT_REFUSED,
  recorder,
  refusedResult,
  type SiteResult,
  SKIP,
  SKIP_HTTP,
  under,
} from "./siteChecks.helpers.ts";
import { deployWasm, runErr, wasmRig } from "./wasm.helpers.ts";
import { failureOf, SCRIPT_TEXT, thrown } from "./withheld.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const get = (r: { call: Rig["call"] }, route = PICK, as = "alice") =>
  r.call("GET", `/${route}`, { as });
const post = (r: { call: Rig["call"] }, route: string) =>
  r.call("POST", `/${route}`, { as: "alice", body: "x" });
// The verb's own error, one the host did not attest.
const raise = (code: string, message = MARKER): Step => ["err", code, message, false];
// The text for a code only the server attests (ADR 0009 section 5).
const reserved = (code: string, message: string) =>
  `the verb returned ${code}, a code only the server attests: ${message}`;
// A covered answer gains Cache-Control: private (F18), so comparisons with an unchecked rig leave that field out.
const unmarked = async (res: Response) => {
  const s = await snapshot(res);
  return { ...s, headers: s.headers.filter(([k]) => k !== "cache-control") };
};

// A function at club/rules:pick that raises, under a site-wide recorder.
async function raising(step: Step, verdict: unknown = true, skip = SKIP) {
  const rec = recorder(verdict);
  const r = composeRig({ siteChecks: [under("/", rec.check, skip)] });
  await fn(r, PICK, [step]);
  return { r, ...rec };
}
async function unchecked(step: Step) {
  const r = composeRig();
  await fn(r, PICK, [step]);
  return unmarked(await get(r));
}
// Shows that the registration of this rig is live: it sees the answer of a function.
async function sees(r: CRig, seen: SiteResult[]) {
  const n = seen.length;
  await fn(r, "club/rules:fine", [["out", ANSWER]]);
  await get(r, "club/rules:fine");
  assert.equal(seen.length, n + 1, "control: the registration checks");
}

function assertError(result: SiteResult | undefined, route: string, code: string, message: string) {
  assert.ok(result, "the check saw the error");
  assert.equal(result.kind, "error");
  assert.equal(result.route, route);
  assert.equal(result.code, code);
  assert.equal(result.message, message);
  assert.equal(result.mediaType, "text/plain; charset=utf-8");
  assert.deepEqual(result.bytes, enc(message));
  assert.deepEqual([...(result.strings ?? [])].sort(), [code, message].sort());
  assert.equal("value" in result, false);
}

describe("a raised error is a result", () => {
  it("E1 (Q1, Q2): accepted, it is the answer the verb gave", async () => {
    const { r, seen } = await raising(raise("oops"));
    const res = await get(r);
    assert.equal((await verbProblem(res.clone(), 422, "oops", ":pick")).detail, MARKER);
    assert.deepEqual(await unmarked(res), await unchecked(raise("oops")));
    assert.equal(seen.length, 1);
    assertError(seen[0], PICK, "oops", MARKER);
    assert.equal(seen[0]?.caller.sub, "alice");
  });

  it("E1: refused, it is result-refused with nothing of the error", async () => {
    const { r, seen } = await raising(raise("oops"), false);
    const res = await get(r);
    assert.ok(isPrivate(res), String(res.headers.get("cache-control")));
    await refusedResult(res, ":pick");
    assert.equal(seen.length, 1);
  });

  it("E2: a check that skips errors is not shown one", async () => {
    const { r, seen } = await raising(raise("oops"), true, [...SKIP, "errors"]);
    assert.deepEqual(await unmarked(await get(r)), await unchecked(raise("oops")));
    assert.equal(seen.length, 0);
    await sees(r, seen);
  });

  it("E3: a server-only code reaches the check as the caller would see it", async () => {
    const { r, seen } = await raising(raise("timeout"));
    const b = await verbProblem(await get(r), 422, "invalid-input", ":pick");
    assert.equal(b.detail, reserved("timeout", MARKER));
    assert.equal(seen.length, 1);
    assertError(seen[0], PICK, "invalid-input", reserved("timeout", MARKER));
  });
});

// The raising verbs are at open:*, which the one registration does not cover.
describe("result-refused raised by a verb", () => {
  const MINE = "the verb's own text";
  const raisers: [string, (siteChecks?: unknown[]) => Promise<() => Promise<Response>>][] = [
    [
      "a script",
      async (siteChecks) => {
        const r = composeRig(siteChecks ? { siteChecks } : {});
        await fn(r, "open:v", [raise("result-refused", MINE)]);
        return () => get(r, "open:v");
      },
    ],
    [
      "a component",
      async (siteChecks) => {
        const r = wasmRig(siteChecks ? { siteChecks } : {});
        r.wasm.run = () => runErr("result-refused", MINE, false);
        const res = await deployWasm(r, "open:w", { kind: "action" });
        assert.equal(res.status, 201, await res.clone().text());
        return async () => {
          const out = await post(r, "open:w");
          assert.ok(r.wasm.invokes.length > 0, "the component ran");
          return out;
        };
      },
    ],
    [
      "a native handler",
      async (siteChecks) => {
        const r = rig({
          ...(siteChecks ? { siteChecks } : {}),
          nativeVerbs: [
            nativeFn("open:n", () => {
              throw new VerbError("result-refused", MINE);
            }),
          ],
        });
        return () => get(r, "open:n");
      },
    ],
  ];
  // The component rig serves HTTP verbs, so its checks name `responses` as well.
  const covering = (check: unknown) => [atRoute(PICK, check, SKIP_HTTP)];

  for (const [label, world] of raisers) {
    it(`E4: ${label} raising it under a registry is 422 invalid-input`, async () => {
      const rec = recorder(false);
      const call = await world(covering(rec.check));
      const res = await call();
      const b = await assertProblem(res, 422, "invalid-input");
      assert.equal(b.detail, reserved("result-refused", MINE));
      assert.equal(rec.seen.length, 0, "the address is not covered");
    });

    it(`E5: ${label} raising it with no registry keeps the code`, async () => {
      for (const siteChecks of [undefined, []]) {
        const call = await world(siteChecks);
        const b = await assertProblem(await call(), 422, "result-refused");
        assert.equal(b.detail, MINE);
      }
    });
  }
});

describe("a refusal passed on, on the Node pool (E6)", () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  // One parent for both cases: it throws the child's refusal again, and where the child was accepted it throws the
  // same code and text itself.
  async function world(accept: boolean) {
    const rec = recorder(accept);
    const r = rig({
      runner: pool as never,
      siteChecks: [atRoute(PICK, rec.check)],
      requestTimeoutMs: 120_000,
    });
    await put(r, PICK, { kind: "function", src: verb(`return '${ANSWER}'`) });
    await put(r, "club:pass", {
      src: verb(
        `try { compose('${PICK}', '') } catch (e) { throw e } ${forge("result-refused", RESULT_REFUSED)}`,
      ),
      query: `${calls(PICK)}&wall_ms=30000`,
    });
    const res = await post(r, "club:pass");
    assert.equal(rec.seen.length, 1, "the child ran and was checked");
    return res;
  }

  it("the host's own refusal is 422 result-refused", async () => {
    const res = await world(false);
    const b = await verbProblem(res, 422, "result-refused", ":pass");
    assert.equal(b.detail, RESULT_REFUSED);
  });

  it("the same code and text with no refused child is 422 invalid-input", async () => {
    const res = await world(true);
    const b = await verbProblem(res, 422, "invalid-input", ":pass");
    assert.equal(b.detail, reserved("result-refused", RESULT_REFUSED));
  });
});

describe("a covered parent lets an error out (Q3)", () => {
  // The registration covers the parent alone, so the child's error is checked where it leaves the parent.
  async function world(verdict: unknown) {
    const rec = recorder(verdict);
    const r = composeRig({
      siteChecks: [atRoute(PICK, rec.check), atRoute("club/rules:native", rec.check)],
      nativeVerbs: [
        nativeFn(
          "club/rules:native",
          (c: { compose(route: string): Promise<Uint8Array> }) => c.compose("open:v"),
          { calls: [{ route: "open:v", kind: "function" }] },
        ),
      ],
    });
    await fn(r, "open:v", [raise("oops")]);
    await fn(r, PICK, [["call", "open:v"]], ["open:v"]);
    return { r, ...rec };
  }

  for (const [label, route, name] of [
    ["a script", PICK, ":pick"],
    ["a native handler", "club/rules:native", ":native"],
  ] as const) {
    it(`E7: ${label} letting out a child's error is checked at its own address`, async () => {
      const { r, seen } = await world(false);
      await refusedResult(await get(r, route), name);
      assert.equal(seen.length, 1);
      assertError(seen[0], route, "oops", MARKER);
    });
  }

  // The handler never looks at the call, so the host makes the child's refusal the answer after it returns.
  it("E7: a child's error that a native handler never awaited is checked", async () => {
    for (const [verdict, code] of [
      [true, "oops"],
      [false, "result-refused"],
    ] as const) {
      const rec = recorder(verdict);
      let returned = 0;
      const r = composeRig({
        siteChecks: [atRoute("club/rules:native", rec.check)],
        nativeVerbs: [
          nativeFn(
            "club/rules:native",
            (c: { compose(route: string): Promise<Uint8Array> }) => {
              void c.compose("open:v");
              returned++;
              return enc(ANSWER);
            },
            { calls: [{ route: "open:v", kind: "function" }] },
          ),
        ],
      });
      await fn(r, "open:v", [raise("oops", "kite")]);
      const res = await get(r, "club/rules:native");
      assert.equal(returned, 1, "the handler returned its own bytes");
      await verbProblem(res, 422, code, ":native");
      assert.equal(rec.seen.length, 1);
      assertError(rec.seen[0], "club/rules:native", "oops", "kite");
    }
  });

  // The parent declares no edge, so the host refuses its call and it lets the refusal out.
  async function undeclared(verdict: unknown) {
    const rec = recorder(verdict);
    const r = composeRig({ siteChecks: [under("/", rec.check)] });
    await fn(r, PICK, [["call", "open:v"]]);
    return { r, ...rec };
  }

  it("E8: not-declared is shown to the check and, accepted, stays 403", async () => {
    const { r, seen } = await undeclared(true);
    const b = await verbProblem(await get(r), 403, "not-declared", ":pick");
    assert.equal(seen.length, 1);
    assertError(seen[0], PICK, "not-declared", String(b.detail));
    assert.deepEqual(
      r.stub.caught.map((c) => c.code),
      ["not-declared"],
    );
  });

  it("E8: refused, it is result-refused", async () => {
    const { r, seen } = await undeclared(false);
    await refusedResult(await get(r), ":pick", "not-declared");
    assert.equal(seen.length, 1);
  });
});

describe("a script's uncaught error (E9, Q4)", () => {
  const step = raise("script-error", thrown(MARKER));
  async function world(verdict: unknown) {
    const rec = recorder(verdict);
    const r = composeRig({ siteChecks: [under("/", rec.check)] });
    await fn(r, PICK, [step], [], "exec=public");
    return { r, ...rec };
  }

  it("the check sees the fixed text and nothing of the runtime's message", async () => {
    const { r, seen } = await world(true);
    for (const as of ["alice", "bob"]) await get(r, PICK, as);
    assert.equal(seen.length, 2);
    for (const result of seen) {
      assertError(result, PICK, "script-error", SCRIPT_TEXT);
      const shown = JSON.stringify([result.strings, result.message, result.code]);
      assert.ok(!shown.includes(MARKER), shown);
    }
  });

  it("refused, the owner alone keeps restact_failure", async () => {
    const { r } = await world(false);
    const mine = await verbProblem(await get(r), 422, "result-refused", ":pick");
    assert.equal(mine.detail, RESULT_REFUSED);
    assert.deepEqual(mine.restact_failure, failureOf(PICK, MARKER));
    await refusedResult(await get(r, PICK, "bob"), ":pick");
  });
});

describe("a failure of the frame itself skips the checks (E10)", () => {
  for (const code of [
    "trap",
    "timeout",
    "cpu-budget",
    "memory-limit",
    "unavailable",
    "host-error",
  ]) {
    it(`a minted ${code} answers as without the option`, async () => {
      const step: Step = ["err", code, MARKER, true];
      const { r, seen } = await raising(step, false);
      const res = await get(r);
      assert.ok(res.status >= 400);
      assert.deepEqual(await unmarked(res), await unchecked(step));
      assert.equal(seen.length, 0);
      await sees(r, seen);
    });
  }

  it("a lost object read answers 503, whatever the verb raised after it", async () => {
    const run = async (siteChecks?: unknown[]) => {
      let armed = false;
      let lost = 0;
      const r = composeRig({
        ...(siteChecks ? { siteChecks } : {}),
        objects: (inner) =>
          new Proxy(inner, {
            get(t, k) {
              const v = Reflect.get(t, k, t);
              if (typeof v !== "function") return v;
              return (...a: unknown[]) => {
                if (armed && k === "getObject") {
                  lost++;
                  throw new Error("store down");
                }
                return v.apply(t, a);
              };
            },
          }),
      });
      await fn(r, PICK, [["out", ANSWER]]);
      r.stub.handler = async (c) => {
        armed = true;
        const { object } = c.opts.imports as { object: { get(name: string): unknown } };
        try {
          await object.get("n");
        } catch {}
        armed = false;
        return outErr("oops", MARKER, false);
      };
      const res = await get(r);
      assert.ok(lost > 0, "the read was lost");
      await verbProblem(res.clone(), 503, "unavailable", ":pick");
      return unmarked(res);
    };
    const rec = recorder(false);
    assert.deepEqual(await run([under("/", rec.check)]), await run());
    assert.equal(rec.seen.length, 0);
  });
});

describe("a limit the host found that is no hard one (E10)", () => {
  // The frame's own such limit is a failure of the frame, like the ones above.
  for (const code of ["payload-too-large", "quota", "unheard-of"]) {
    it(`a minted ${code} that no import recorded answers as without the option`, async () => {
      const step: Step = ["err", code, MARKER, true];
      const { r, seen } = await raising(step, false);
      const res = await get(r);
      assert.ok(res.status >= 400);
      assert.deepEqual(await unmarked(res), await unchecked(step));
      assert.equal(seen.length, 0);
      await sees(r, seen);
    });
  }

  // These two are about what the verb did with its response, so they are its errors.
  for (const [code, status] of [
    ["invalid-verb-response", 500],
    ["unsupported-feature", 501],
  ] as const) {
    it(`control: a minted ${code} is checked`, async () => {
      const step: Step = ["err", code, "kite", true];
      const rec = recorder(false);
      const r = composeRig({ siteChecks: [under("/", rec.check)] });
      await fn(r, PICK, [step], [], "exec=public");
      // bob does not own the verb, so no restact_failure comes with the answer
      await refusedResult(await get(r, PICK, "bob"), ":pick", "kite");
      assert.equal(rec.seen.length, 1);
      assert.equal(rec.seen[0]?.code, code);
      const plain = composeRig();
      await fn(plain, PICK, [step], [], "exec=public");
      await verbProblem(await get(plain, PICK, "bob"), status, code, ":pick");
    });
  }
});

describe("a child's failure passed up is judged where it leaves (E10)", () => {
  for (const [code, status] of [
    ["trap", 500],
    ["timeout", 504],
  ] as const) {
    it(`a child's ${code} let out by a covered parent is checked`, async () => {
      for (const [verdict, expected, answer] of [
        [true, status, code],
        [false, 422, "result-refused"],
      ] as const) {
        const rec = recorder(verdict);
        const r = composeRig({ siteChecks: [atRoute(PICK, rec.check)] });
        await fn(r, "open:v", [["err", code, "kite", true]], [], "exec=public");
        await fn(r, PICK, [["call", "open:v"]], ["open:v"], "exec=public");
        await verbProblem(await get(r, PICK, "bob"), expected, answer, ":pick");
        assert.equal(rec.seen.length, 1);
        assert.equal(rec.seen[0]?.code, code);
      }
    });
  }
});

describe("one check's errors skip (E2)", () => {
  for (const first of [true, false]) {
    const place = first ? "after" : "before";
    it(`leaves another check, registered ${place} it, to judge the error`, async () => {
      const skipping = recorder(true);
      const judging = recorder(false);
      const entries = [under("/", skipping.check, [...SKIP, "errors"]), under("/", judging.check)];
      const r = composeRig({ siteChecks: first ? entries : [...entries].reverse() });
      await fn(r, PICK, [raise("oops")]);
      await refusedResult(await get(r), ":pick");
      assert.equal(judging.seen.length, 1);
      assert.equal(skipping.seen.length, 0);
      await sees(composeRig({ siteChecks: [entries[0]] }), skipping.seen);
    });
  }
});

describe("a refused error keeps no retry hint", () => {
  // The leaf asks for a retry in 2 s, and the hint comes up with its refusal.
  const busy = nativeFn("open:busy", (c: { unavailable(seconds: number): Error }) => {
    throw c.unavailable(2);
  });

  async function world(verdict: unknown) {
    const rec = recorder(verdict);
    const r = composeRig({ siteChecks: [atRoute(PICK, rec.check)], nativeVerbs: [busy] });
    await fn(r, PICK, [["call", "open:busy"]], ["open:busy"]);
    return { res: await get(r), ...rec };
  }

  it("control: accepted, the answer has the hint", async () => {
    const { res, seen } = await world(true);
    await verbProblem(res.clone(), 503, "unavailable", ":pick");
    assert.equal(res.headers.get("retry-after"), "2");
    assert.equal(seen.length, 1);
  });

  it("refused, it has none", async () => {
    const { res, seen } = await world(false);
    await refusedResult(res.clone(), ":pick", "busy");
    assert.equal(res.headers.get("retry-after"), null);
    assert.equal(seen.length, 1);
  });
});

describe("a native handler's errors (E11)", () => {
  type C = { unavailable(seconds?: number): Error };
  const handlers = [
    nativeFn("host:raise", () => {
      throw new VerbError("conflict", MARKER);
    }),
    nativeFn("host:broken", () => {
      throw new Error(MARKER);
    }),
    nativeFn("host:busy", (c: C) => {
      throw c.unavailable(2);
    }),
    nativeFn("host:say", () => enc(ANSWER)),
  ];
  const world = (verdict: unknown) => {
    const rec = recorder(verdict);
    const r = rig({ siteChecks: [under("/", rec.check)], nativeVerbs: handlers });
    return { r, ...rec };
  };

  it("a VerbError is checked: accepted, then refused", async () => {
    const ok = world(true);
    const b = await verbProblem(await get(ok.r, "host:raise"), 409, "conflict", ":raise");
    assert.equal(b.detail, MARKER);
    assert.equal(ok.seen.length, 1);
    assertError(ok.seen[0], "host:raise", "conflict", MARKER);
    const no = world(false);
    await refusedResult(await get(no.r, "host:raise"), ":raise");
    assert.equal(no.seen.length, 1);
  });

  for (const [route, status] of [
    ["host:broken", 500],
    ["host:busy", 503],
  ] as const) {
    it(`${route} is ${status} as without the option, and not checked`, async (t) => {
      t.mock.method(console, "error", () => {});
      const { r, seen } = world(false);
      const res = await get(r, route);
      assert.equal(res.status, status);
      const plain = rig({ nativeVerbs: handlers });
      assert.deepEqual(await unmarked(res), await unmarked(await get(plain, route)));
      assert.equal(seen.length, 0);
      await refusedResult(await get(r, "host:say"), ":say");
      assert.equal(seen.length, 1, "control: the registration checks");
    });
  }
});

describe("an HTTP verb's error, on the Node pool (E12, Q7)", () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  const PAGE = "club/rules:page";
  async function call(body: string, siteChecks?: unknown[]) {
    const r = rig({
      runner: pool as never,
      httpVerbs: {},
      requestTimeoutMs: 120_000,
      ...(siteChecks ? { siteChecks } : {}),
    });
    await put(r, PAGE, { src: `function handle(i) { ${body} }`, query: "http=true&wall_ms=30000" });
    return post(r, PAGE);
  }
  const cases: [string, string, number, string][] = [
    ["a raised error", forge("conflict", MARKER), 409, "conflict"],
    [
      "a refused setter",
      `try { response.setHeader('x-${MARKER}', '1') } catch (e) {} return {};`,
      500,
      "invalid-verb-response",
    ],
  ];

  for (const [label, body, status, code] of cases) {
    it(`${label} is checked although responses are skipped`, async () => {
      const plain = await verbProblem(await call(body), status, code, ":page");
      assert.ok(String(plain.detail).includes(MARKER), "the error holds the marked text");

      const ok = recorder();
      const accepted = await call(body, [under("/", ok.check, SKIP_HTTP)]);
      assert.equal((await verbProblem(accepted, status, code, ":page")).detail, plain.detail);
      assert.equal(ok.seen.length, 1);
      assertError(ok.seen[0], PAGE, code, String(plain.detail));

      const no = recorder(false);
      await refusedResult(await call(body, [under("/", no.check, SKIP_HTTP)]), ":page");
      assert.equal(no.seen.length, 1);
    });
  }

  // Refused by the look at the whole response, after the verb returned, and by no setter.
  it("a response refused as a whole is checked although responses are skipped", async () => {
    const body = "response.setHeader('location', '/kite'); return {};";
    const plain = await verbProblem(await call(body), 500, "invalid-verb-response", ":page");

    const ok = recorder();
    const accepted = await call(body, [under("/", ok.check, SKIP_HTTP)]);
    const kept = await verbProblem(accepted, 500, "invalid-verb-response", ":page");
    assert.equal(kept.detail, plain.detail);
    assert.equal(ok.seen.length, 1);
    assertError(ok.seen[0], PAGE, "invalid-verb-response", String(plain.detail));

    const no = recorder(false);
    const res = await call(body, [under("/", no.check, SKIP_HTTP)]);
    const b = await verbProblem(res, 422, "result-refused", ":page");
    assert.equal(b.detail, RESULT_REFUSED);
    assert.equal(no.seen.length, 1);
  });

  it("control: an HTTP verb's answer is a response, which the skip leaves alone", async () => {
    const no = recorder(false);
    const res = await call("return {};", [under("/", no.check, SKIP_HTTP)]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(no.seen.length, 0);
  });
});

describe("an action's refused error commits nothing (E13)", () => {
  const SAVE = "club/rules:save";
  async function world(verdict: unknown, raises: boolean) {
    const rec = recorder(verdict);
    let wrote = 0;
    const r = rig({
      siteChecks: [under("/", rec.check)],
      nativeVerbs: [
        nativeAct(SAVE, async (c: { objects: { set(n: string, v: unknown): Promise<void> } }) => {
          await c.objects.set("n", 2);
          wrote++;
          if (raises) throw new VerbError("conflict", MARKER);
          return enc("done");
        }),
      ],
    });
    await seed(r.inner, "/club/rules", {
      members: { n: 1 },
      policy: { read: ["owner"], write: ["owner"] },
    });
    const res = await post(r, SAVE);
    assert.equal(wrote, 1, "the write was made");
    return { res, members: (await r.inner.getObject("/club/rules"))?.members, ...rec };
  }

  it("422, and the object is unchanged", async () => {
    const { res, members, seen } = await world(false, true);
    await refusedResult(res, ":save");
    assert.deepEqual(members, { n: 1 });
    assert.equal(seen.length, 1);
  });

  it("control: the same write lands when the action returns", async () => {
    const { res, members } = await world(false, false);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(members, { n: 2 });
  });
});

describe("edges (E14)", () => {
  it("verb-not-deployed, accepted, is 404 not-found", async () => {
    const step = raise("verb-not-deployed");
    const { r } = await raising(step);
    const res = await get(r);
    await verbProblem(res.clone(), 404, "not-found", ":pick");
    assert.deepEqual(await unmarked(res), await unchecked(step));
  });

  it("verb-not-deployed is the verb's error, so a check can refuse it", async () => {
    const { r, seen } = await raising(raise("verb-not-deployed"), false);
    await refusedResult(await get(r), ":pick");
    assert.equal(seen.length, 1);
    assertError(seen[0], PICK, "not-found", MARKER);
  });

  it("a check that throws on an error is 500 internal", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const { r, seen } = await raising(raise("oops"), () => {
      throw new Error("the rule broke");
    });
    const res = await get(r);
    const sent = await res.clone().text();
    assert.equal((await verbProblem(res, 500, "internal", ":pick")).detail, CHECK_FAILED);
    assert.ok(!sent.includes(MARKER) && !sent.includes("the rule broke"), sent);
    assert.equal(log.mock.callCount(), 1);
    assert.equal(seen.length, 1);
  });

  it("a check that accepts an error too late is 504", async (t: TestContext) => {
    // past the default wall limit of a verb, well inside the request's
    const LATE = 2001;
    let c: ReturnType<typeof clock> | undefined;
    const { r, seen } = await raising(raise("oops"), () => {
      void c?.skew(LATE);
      return true;
    });
    c = clock(t);
    await verbProblem(await get(r), 504, "timeout", ":pick");
    assert.equal(seen.length, 1);
  });
});
