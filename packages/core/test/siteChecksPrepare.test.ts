// ADR 0049 sections 3 and 7: a `prepare` hook runs before the guest at a covered address, may replace its input, and
// its predicate judges the answer. A raised error there keeps no text of the verb's own.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { VerbError } from "../src/index.ts";
import { preparedError } from "../src/siteChecks.ts";
import { TOO_LARGE } from "../src/texts.ts";
import { adm, post as admitted, arig, MiB, okVerb } from "./admission.helpers.ts";
import { CALLER_FULL, FAILED, MAY_HAVE_WRITTEN, WEBHOOK_FULL } from "./clientTexts.helpers.ts";
import { act, type CRig, composeRig, fn, prog, type Step } from "./compose.helpers.ts";
import { isPrivate, type Rig, snapshot } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, until } from "./deadline.helpers.ts";
import { deploy, MAX_INPUT, put, putRaw, verbProblem } from "./invoke.helpers.ts";
import { fn as nativeFn } from "./native.helpers.ts";
import {
  at,
  atRoute,
  CHECK_FAILED,
  MARKER,
  PLAN,
  preparer,
  RESULT_REFUSED,
  recorder,
  refusedResult,
  under,
} from "./siteChecks.helpers.ts";
import { deployWasm, wasmRig } from "./wasm.helpers.ts";
import { failureOf, thrown } from "./withheld.helpers.ts";

const VERB_RAISED = "the verb raised an error";
const reserved = (code: string) => `the verb returned ${code}, a code only the server attests`;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const ALLOWED = ["ada", "bel", "cay"];
const onList = (v: unknown) => Array.isArray(v) && v.every((x) => ALLOWED.includes(x as string));
const PICKED = JSON.stringify(["ada", "bel"]);

const get = (r: { call: Rig["call"] }, route = PLAN, as = "alice") =>
  r.call("GET", `/${route}`, { as });
const asked = (r: { call: Rig["call"] }, input: string, route = PLAN) =>
  r.call("GET", `/${route}?input=${encodeURIComponent(input)}`, { as: "alice" });
const post = (r: { call: Rig["call"] }, route: string, as = "alice") =>
  r.call("POST", `/${route}`, { as, body: "x" });
const raise = (code: string, message = MARKER): Step => ["err", code, message, false];

// One uploaded JSON function at PLAN that answers `out`.
async function planned(
  prepare: unknown,
  out = PICKED,
  over: Parameters<typeof composeRig>[0] = {},
) {
  const r = composeRig({ ...over, siteChecks: [at(PLAN, prepare)] });
  await fn(r, PLAN, [["out", out]]);
  return r;
}
const inputs = (r: CRig) => r.stub.calls.map((c) => dec(c.input));
// The core's one line for a failed hook.
const logged = (t: TestContext) => t.mock.method(console, "error", () => {});

describe("prepare runs before the guest", () => {
  it("P1: a fixed list accepts an answer on it, and the caller's input is kept", async () => {
    for (const later of [false, true]) {
      const made = { accept: onList };
      const p = preparer(later ? () => Promise.resolve(made) : made);
      const r = await planned(p.prepare);
      const input = ' { "want" : 2 } ';
      const res = await asked(r, input);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), PICKED);
      assert.ok(isPrivate(res), String(res.headers.get("cache-control")));
      assert.deepEqual(inputs(r), [input], "the guest got the caller's bytes");
      assert.equal(p.calls.length, 1);
      const [call] = p.calls;
      assert.equal(call?.route, PLAN);
      assert.equal(call?.caller.sub, "alice");
      assert.ok(call?.signal instanceof AbortSignal);
    }
  });

  it("P1: an ID off the list is 422", async () => {
    const p = preparer({ accept: onList });
    const r = await planned(p.prepare, JSON.stringify(["ada", MARKER]));
    await refusedResult(await get(r), ":plan");
    assert.equal(r.stub.calls.length, 1);
    assert.equal(p.calls.length, 1);
  });

  it("P2: null refuses the call, and the guest does not run", async () => {
    const p = preparer(null);
    const r = await planned(p.prepare);
    await refusedResult(await get(r), ":plan");
    assert.equal(p.calls.length, 1, "the hook was asked");
    assert.equal(r.stub.calls.length, 0);
    await fn(r, "open:plan", [["out", PICKED]]);
    assert.equal((await get(r, "open:plan")).status, 200, "control: an uncovered call runs");
    assert.equal(r.stub.calls.length, 1);
  });

  for (const [label, made, sent] of [
    ["an array", { input: [1, "two", { three: null }] }, '[1,"two",{"three":null}]'],
    ["null", { input: null }, "null"],
    ["undefined", { input: undefined }, "{ }"],
    ["absent", {}, "{ }"],
  ] as const) {
    it(`P3: an input that is ${label} reaches the guest as ${sent}`, async () => {
      const p = preparer({ ...made, accept: () => true });
      const r = await planned(p.prepare);
      const res = await asked(r, "{ }");
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(inputs(r), [sent]);
    });
  }

  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  // One character more than the cap once it is quoted.
  const huge = () => "x".repeat(MAX_INPUT - 1);
  for (const [label, input, status, code] of [
    ["cyclic", () => cyclic, 500, "internal"],
    ["a BigInt", () => 1n, 500, "internal"],
    ["a function", () => () => 1, 500, "internal"],
    ["over 12 MiB as JSON", huge, 413, "payload-too-large"],
  ] as const) {
    it(`P4 (Q6): an input that is ${label} is ${status} before the guest`, async (t) => {
      logged(t);
      let bad = true;
      const p = preparer(() => ({ accept: () => true, input: bad ? input() : [] }));
      const r = await planned(p.prepare);
      await verbProblem(await get(r), status, code, ":plan");
      assert.equal(p.calls.length, 1);
      assert.equal(r.stub.calls.length, 0);
      bad = false;
      assert.equal((await get(r)).status, 200, "control: the same rig runs the guest");
      assert.equal(r.stub.calls.length, 1);
    });
  }

  // 512 bytes: the list and then white space, which counts.
  const padded = (n: number) => PICKED + " ".repeat(n - PICKED.length);

  it("P5: maxBytes counts the raw bytes, before the predicate", async () => {
    let judged = 0;
    const prepare = () => ({
      maxBytes: 512,
      accept: () => {
        judged++;
        return true;
      },
    });
    const fits = await planned(prepare, padded(512));
    const res = await get(fits);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), padded(512));
    assert.equal(judged, 1);
    const over = await planned(prepare, padded(513));
    await refusedResult(await get(over), ":plan", "ada");
    assert.equal(over.stub.calls.length, 1);
    assert.equal(judged, 1, "the predicate is not asked about an answer over the limit");
  });

  for (const [label, maxBytes] of [
    ["0", 0],
    ["1.5", 1.5],
    ['"512"', "512"],
    ["NaN", Number.NaN],
  ] as const) {
    it(`P5: maxBytes ${label} is 500 before the guest`, async (t) => {
      const log = logged(t);
      const p = preparer({ accept: () => true, maxBytes });
      const r = await planned(p.prepare);
      const b = await verbProblem(await get(r), 500, "internal", ":plan");
      assert.equal(b.detail, CHECK_FAILED);
      assert.equal(log.mock.callCount(), 1);
      assert.equal(r.stub.calls.length, 0);
    });
  }

  for (const [label, hook] of [
    [
      "throws",
      () => {
        throw new Error("the rule broke");
      },
    ],
    ["rejects", () => Promise.reject(new Error("the rule broke"))],
    ["returns undefined", () => undefined],
    ["returns true", () => true],
    ["returns an object with no accept", () => ({})],
  ] as const) {
    it(`P6: a prepare that ${label} is 500 before the guest`, async (t) => {
      const log = logged(t);
      const r = await planned(hook);
      const res = await get(r);
      const sent = await res.clone().text();
      const b = await verbProblem(res, 500, "internal", ":plan");
      assert.equal(b.detail, CHECK_FAILED);
      assert.ok(!sent.includes("the rule broke"), sent);
      assert.equal(log.mock.callCount(), 1);
      assert.equal(r.stub.calls.length, 0);
    });
  }

  for (const [label, verdict] of [
    ["returns 1", () => 1],
    ["returns a rejected promise", () => Promise.reject(new Error("later"))],
  ] as const) {
    it(`P6: a predicate that ${label} is 500`, async (t) => {
      const log = logged(t);
      const r = await planned(() => ({ accept: verdict }));
      const b = await verbProblem(await get(r), 500, "internal", ":plan");
      assert.equal(b.detail, CHECK_FAILED);
      assert.equal(log.mock.callCount(), 1);
      assert.equal(r.stub.calls.length, 1);
      if (label.includes("rejected")) {
        assert.match(String(log.mock.calls[0]?.arguments[0]), /later/);
      }
    });
  }

  it("P6: a predicate that returns a promise of true accepts", async () => {
    const r = await planned(() => ({ accept: () => Promise.resolve(true) }));
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), PICKED);
  });
});

describe("the target of a prepare (P7, P8)", () => {
  // The same hook on PLAN and on an eligible function beside it, which shows that the registration is live.
  async function control(r: CRig, p: ReturnType<typeof preparer>) {
    const ran = r.stub.calls.length;
    await fn(
      r,
      "open:ok",
      [["out", PICKED]],
      [],
      "produces=application%2Fjson%3B%20charset%3Dutf-8",
    );
    const res = await get(r, "open:ok");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(p.calls.length, 1, "control: an eligible target is prepared");
    assert.equal(r.stub.calls.length, ran + 1);
  }
  const prepared = (over: Parameters<typeof composeRig>[0] = {}) => {
    const p = preparer();
    const r = composeRig({ ...over, siteChecks: [at(PLAN, p.prepare), at("open:ok", p.prepare)] });
    return { r, p };
  };
  async function refusedBeforeAnything(res: Response, r: CRig, p: ReturnType<typeof preparer>) {
    await refusedResult(res, ":plan", "ada");
    assert.equal(p.calls.length, 0);
    assert.equal(r.stub.calls.length, 0);
  }

  it("P7: an action is refused", async () => {
    const { r, p } = prepared();
    await put(r, PLAN, { src: JSON.stringify([["out", PICKED]]) });
    await refusedBeforeAnything(await post(r, PLAN), r, p);
    await control(r, p);
  });

  it("P7: an HTTP verb is refused", async () => {
    const { r, p } = prepared({ httpVerbs: {} });
    await fn(r, PLAN, [["out", PICKED]], [], "http=true");
    await refusedBeforeAnything(await get(r), r, p);
    await control(r, p);
  });

  for (const [label, query, over] of [
    ["a function that runs as its owner", "runs_as=owner", { runsAsOwner: true }],
    ["a text/plain function", "produces=text%2Fplain", {}],
    [
      "a function that declares another charset",
      "produces=application%2Fjson%3B%20charset%3Dutf-16",
      {},
    ],
  ] as const) {
    it(`P7: ${label} is refused`, async () => {
      const { r, p } = prepared({ ...over, objectBinding: "implicit" });
      await fn(r, PLAN, [["out", PICKED]], [], query);
      await refusedBeforeAnything(await get(r), r, p);
      await control(r, p);
    });
  }

  // Callers receive the type and a predicate never sees it, so a parameter could carry text past the rule.
  for (const type of [
    'application/json; note="any text"',
    "application/json; profile=x",
    "application/json; charset=utf-8; note=x",
    "application/json; note=x; charset=utf-8",
    "application/json; charset=utf-8; charset=utf-8",
    'application/json; charset="utf-8"',
    "application/json; charset=utf8",
    "application/json; lang=utf-8",
    "xapplication/json",
    "text/json",
    "application/problem+json",
  ]) {
    it(`P7: a function that declares ${type} is refused`, async () => {
      const { r, p } = prepared();
      await fn(r, PLAN, [["out", PICKED]], [], `produces=${encodeURIComponent(type)}`);
      await refusedBeforeAnything(await get(r), r, p);
      await control(r, p);
    });
  }

  for (const type of [
    "application/json",
    "Application/JSON;charset=UTF-8",
    "application/json ; charset=utf-8",
    "\tapplication/json\t;\tcharset=utf-8\t",
  ]) {
    it(`P7: a function that declares ${type} is prepared`, async () => {
      const { r, p } = prepared();
      await fn(r, PLAN, [["out", PICKED]], [], `produces=${encodeURIComponent(type)}`);
      const res = await get(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(p.calls.length, 1);
    });
  }

  it("P7: a stored type with an empty parameter, which no deploy accepts, is refused", async () => {
    const { r, p } = prepared();
    const src = JSON.stringify([["out", PICKED]]);
    const stored = (produces: string) => ({ src, declarations: { kind: "function", produces } });
    await putRaw(r, "open:ok", stored("application/json"));
    await putRaw(r, PLAN, stored("application/json;"));
    await refusedBeforeAnything(await get(r), r, p);
    const res = await get(r, "open:ok");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(p.calls.length, 1, "control: the plain type, stored alike, is prepared");
  });

  it("P7: a native function is refused", async () => {
    let ran = 0;
    const handler = () => {
      ran++;
      return enc(PICKED);
    };
    const { r, p } = prepared({
      nativeVerbs: [nativeFn(PLAN, handler, { produces: "application/json" })],
    });
    await refusedBeforeAnything(await get(r), r, p);
    assert.equal(ran, 0, "the handler did not run");
    await control(r, p);
  });

  it("control: a native parent may call an eligible function", async () => {
    const p = preparer();
    const r = composeRig({
      siteChecks: [at(PLAN, p.prepare)],
      nativeVerbs: [
        nativeFn(
          "open:native",
          (c: { compose(route: string): Promise<Uint8Array> }) => c.compose(PLAN),
          { calls: [{ route: PLAN, kind: "function" }] },
        ),
      ],
    });
    await fn(r, PLAN, [["out", PICKED]]);
    const res = await get(r, "open:native");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(p.calls.length, 1);
  });

  it("P8: execute, method and a missing definition are answered first", async () => {
    const p = preparer();
    const r = composeRig({ siteChecks: [at(PLAN, p.prepare), at("open:none", p.prepare)] });
    await put(r, PLAN, { src: JSON.stringify([["out", PICKED]]), query: "exec=owner" });
    await verbProblem(await post(r, PLAN, "bob"), 403, "forbidden", ":plan");
    await verbProblem(await get(r), 405, "method-not-allowed", ":plan");
    await verbProblem(await get(r, "open:none"), 404, "not-found", ":none");
    assert.equal(p.calls.length, 0);
    assert.equal(r.stub.calls.length, 0);
    await refusedResult(await post(r, PLAN), ":plan", "ada");
  });
});

describe("two preparations cover one call (P9, P10)", () => {
  type Made = { accept?: boolean; input?: unknown; maxBytes?: number; refuse?: boolean };
  // A hook that writes into `log` when it prepares and when its predicate is asked.
  const named = (log: string[], name: string, made: Made) => () => {
    log.push(`prepare ${name}`);
    if (made.refuse) return null;
    return {
      ...("input" in made ? { input: made.input } : {}),
      ...(made.maxBytes === undefined ? {} : { maxBytes: made.maxBytes }),
      accept: () => {
        log.push(name);
        return made.accept ?? true;
      },
    };
  };
  const out = PICKED + " ".repeat(100 - PICKED.length);
  async function world(outer: Made, closer: Made) {
    const log: string[] = [];
    const r = composeRig({
      siteChecks: [
        at("club:plan", named(log, "outer", outer)),
        at(PLAN, named(log, "closer", closer)),
      ],
    });
    await fn(r, PLAN, [["out", out]]);
    return { r, log };
  }
  const BOTH = ["prepare closer", "prepare outer", "closer", "outer"];

  it("P9: both run, the closer first, and both predicates judge", async () => {
    const { r, log } = await world({}, {});
    assert.equal((await get(r)).status, 200);
    assert.deepEqual(log, BOTH);
  });

  for (const [label, outer, closer, sent] of [
    ["the closer's input wins", { input: "outer" }, { input: "closer" }, '"closer"'],
    ["the outer's input is used when the closer gave none", { input: "outer" }, {}, '"outer"'],
  ] as const) {
    it(`P9: ${label}`, async () => {
      const { r } = await world(outer, closer);
      const res = await asked(r, "mine");
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(inputs(r), [sent]);
    });
  }

  for (const [label, outer, closer] of [
    ["the outer", { maxBytes: 99 }, { maxBytes: 100 }],
    ["the closer", { maxBytes: 100 }, { maxBytes: 99 }],
  ] as const) {
    it(`P9: the smaller maxBytes holds when it is ${label}'s`, async () => {
      const { r } = await world(outer, closer);
      await refusedResult(await get(r), ":plan", "ada");
      const loose = await world({ maxBytes: 100 }, { maxBytes: 101 });
      assert.equal((await get(loose.r)).status, 200, "control: the answer is 100 bytes");
    });
  }

  it("P9: either predicate refuses, and the first refusal ends the step", async () => {
    const first = await world({}, { accept: false });
    await refusedResult(await get(first.r), ":plan", "ada");
    assert.deepEqual(first.log, ["prepare closer", "prepare outer", "closer"]);
    const second = await world({ accept: false }, {});
    await refusedResult(await get(second.r), ":plan", "ada");
    assert.deepEqual(second.log, BOTH);
  });

  it("P9: a closer that refuses ends preparation", async () => {
    const { r, log } = await world({}, { refuse: true });
    await refusedResult(await get(r), ":plan", "ada");
    assert.deepEqual(log, ["prepare closer"]);
    assert.equal(r.stub.calls.length, 0);
  });

  // Each entry writes its name when it judges, and `refuses` names the one that says no.
  async function order(
    entries: (log: string[], say: (n: string) => () => boolean) => unknown[],
    refuses?: string,
  ) {
    const log: string[] = [];
    const say = (n: string) => () => {
      log.push(n);
      return n !== refuses;
    };
    const r = composeRig({ siteChecks: entries(log, say) });
    await fn(r, PLAN, [["out", PICKED]]);
    const res = await get(r);
    return { status: res.status, log };
  }
  const outerPlan = (accept: () => boolean) => at("club:plan", () => ({ accept }));

  it("P10: a check below the predicate's place runs first", async () => {
    const entries = (_: string[], say: (n: string) => () => boolean) => [
      outerPlan(say("predicate")),
      atRoute(PLAN, say("check")),
    ];
    assert.deepEqual(await order(entries), { status: 200, log: ["check", "predicate"] });
    assert.deepEqual(await order(entries, "check"), { status: 422, log: ["check"] });
  });

  it("P10: a predicate runs between a deeper check and a shallower one", async () => {
    const entries = (_: string[], say: (n: string) => () => boolean) => [
      under("/", say("root")),
      outerPlan(say("predicate")),
      atRoute(PLAN, say("deep")),
    ];
    assert.deepEqual(await order(entries), { status: 200, log: ["deep", "predicate", "root"] });
    assert.deepEqual(await order(entries, "predicate"), {
      status: 422,
      log: ["deep", "predicate"],
    });
  });

  it("P10: at one path a predicate keeps its place among the route checks", async () => {
    const entries = (_: string[], say: (n: string) => () => boolean) => [
      under("club", say("under")),
      atRoute("club:plan", say("before")),
      outerPlan(say("predicate")),
      atRoute("club:plan", say("after")),
    ];
    assert.deepEqual(await order(entries), {
      status: 200,
      log: ["before", "predicate", "after", "under"],
    });
  });
});

describe("preparation shares the verb's time (P11)", () => {
  const LIMIT = 1000;
  async function world(t: TestContext, hook: (c: ReturnType<typeof clock>) => Promise<unknown>) {
    let c: ReturnType<typeof clock> | undefined;
    const r = composeRig({
      siteChecks: [at(PLAN, () => hook(c as ReturnType<typeof clock>))],
    });
    await fn(r, PLAN, [["out", PICKED]], [], `wall_ms=${LIMIT}`);
    c = clock(t);
    return { r, c };
  }
  const after = (ms: number) => async (c: ReturnType<typeof clock>) => {
    await c.skew(ms);
    return { accept: () => true };
  };

  it("the guest gets what preparation left", async (t) => {
    const { r } = await world(t, after(600));
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 1);
    const left = r.stub.calls[0]?.opts.deadlineMs ?? Number.NaN;
    assert.ok(left > 0 && left <= 400, `${left} ms`);
  });

  it("a preparation that takes the whole limit is 504", async (t) => {
    const { r } = await world(t, after(LIMIT));
    await verbProblem(await get(r), 504, "timeout", ":plan");
    assert.equal(r.stub.calls.length, 0);
  });

  it("a preparation that never ends is 504 at the limit", async (t) => {
    let started = false;
    const { r, c } = await world(t, () => {
      started = true;
      return new Promise(() => {});
    });
    const res = get(r);
    await until(() => started, "the hook");
    await c.advance(LIMIT);
    await verbProblem(await answeredAfter(res), 504, "timeout", ":plan");
    assert.equal(r.stub.calls.length, 0);
  });
});

describe("an error on a prepare route (P12)", () => {
  // bob may run it and does not own it, so restact_failure never goes to him.
  async function world(steps: Step[], others: [string, Step[], string[]?][] = [], over = {}) {
    let judged = 0;
    const r = composeRig({
      ...over,
      siteChecks: [
        at(PLAN, () => ({
          accept: () => {
            judged++;
            return true;
          },
        })),
      ],
    });
    for (const [route, s, edges] of others) await fn(r, route, s, edges ?? [], "exec=public");
    const edges = steps.flatMap((s) =>
      s[0] === "call" && s[1] !== "open:undeclared" ? [s[1]] : [],
    );
    await fn(r, PLAN, steps, edges, "exec=public");
    return { r, judged: () => judged };
  }
  async function expect(
    w: Awaited<ReturnType<typeof world>>,
    status: number,
    code: string,
    detail: string,
  ) {
    const res = await get(w.r, PLAN, "bob");
    const sent = await res.clone().text();
    const b = await verbProblem(res, status, code, ":plan");
    assert.equal(b.detail, detail);
    assert.ok(!sent.includes(MARKER), sent);
    assert.equal(w.judged(), 0, "a predicate never judges an error");
  }

  for (const [code, status] of [
    ["invalid-input", 422],
    ["forbidden", 403],
    ["not-found", 404],
    ["conflict", 409],
  ] as const) {
    it(`a raised ${code} keeps its code and loses its text`, async () => {
      await expect(await world([raise(code)]), status, code, VERB_RAISED);
    });
  }

  it("a code only the server attests is named", async () => {
    await expect(await world([raise("timeout")]), 422, "invalid-input", reserved("timeout"));
  });

  it("verb-not-deployed is 404", async () => {
    await expect(await world([raise("verb-not-deployed")]), 404, "not-found", VERB_RAISED);
  });

  it("any other code is invalid-input", async () => {
    await expect(await world([raise("oops")]), 422, "invalid-input", VERB_RAISED);
  });

  it("a script's uncaught error is invalid-input, and its owner keeps restact_failure", async () => {
    const w = await world([raise("script-error", thrown(MARKER))]);
    await expect(w, 422, "invalid-input", VERB_RAISED);
    const b = await verbProblem(await get(w.r), 422, "invalid-input", ":plan");
    assert.equal(b.detail, VERB_RAISED);
    assert.deepEqual(b.restact_failure, failureOf(PLAN, MARKER));
  });

  // A called verb's own choice of code is not a refusal of the host's.
  it("a code a child's verb chose is invalid-input", async () => {
    const w = await world([["call", "open:child"]], [["open:child", [raise("oops")]]]);
    await expect(w, 422, "invalid-input", VERB_RAISED);
  });

  const native = (handler: unknown, calls: string[] = []) => ({
    nativeVerbs: [
      nativeFn("open:native", handler, {
        calls: calls.map((route) => ({ route, kind: "function" })),
      }),
    ],
  });
  const relay = (route: string) => (c: { compose(route: string): Promise<Uint8Array> }) =>
    c.compose(route);

  it("a code a native verb chose is invalid-input", async () => {
    const throws = () => {
      throw new VerbError("oops", MARKER);
    };
    await expect(
      await world([["call", "open:native"]], [], native(throws)),
      422,
      "invalid-input",
      VERB_RAISED,
    );
  });

  it("a code a verb chose below a native parent is invalid-input", async () => {
    const w = await world(
      [["call", "open:native"]],
      [["open:child", [raise("oops")]]],
      native(relay("open:child"), ["open:child"]),
    );
    await expect(w, 422, "invalid-input", VERB_RAISED);
  });

  it("a host refusal passed on keeps its code", async () => {
    await expect(await world([["call", "open:undeclared"]]), 403, "not-declared", VERB_RAISED);
  });

  it("a host refusal passed on through a native parent keeps its code", async () => {
    const w = await world([["call", "open:native"]], [], native(relay("open:undeclared")));
    await expect(w, 403, "not-declared", VERB_RAISED);
  });

  it("a passed-on refusal keeps its retry hint", async () => {
    const busy = (c: { unavailable(seconds: number): Error }) => {
      throw c.unavailable(2);
    };
    const w = await world([["call", "open:native"]], [], native(busy));
    const res = await get(w.r, PLAN, "bob");
    await verbProblem(res.clone(), 503, "unavailable", ":plan");
    assert.equal(res.headers.get("retry-after"), "2");
    const b = (await res.json()) as { detail: string };
    assert.ok(b.detail.startsWith(VERB_RAISED), b.detail);
  });

  it("result-refused passed on keeps its text", async () => {
    const r = composeRig({
      siteChecks: [at(PLAN, () => ({ accept: () => true })), atRoute("open:child", () => false)],
    });
    await fn(r, "open:child", [["out", PICKED]]);
    await fn(r, PLAN, [["call", "open:child"]], ["open:child"]);
    const b = await verbProblem(await get(r), 422, "result-refused", ":plan");
    assert.equal(b.detail, RESULT_REFUSED);
  });

  it("a trap stays as it is", async () => {
    const step: Step = ["err", "trap", MARKER, true];
    const w = await world([step]);
    const plain = composeRig();
    await fn(plain, PLAN, [step], [], "exec=public");
    const bare = async (res: Response) => {
      const s = await snapshot(res);
      return { ...s, headers: s.headers.filter(([k]) => k !== "cache-control") };
    };
    assert.deepEqual(
      await bare(await get(w.r, PLAN, "bob")),
      await bare(await get(plain, PLAN, "bob")),
    );
  });

  it("a check sees the error before its text is replaced", async () => {
    for (const verdict of [true, false]) {
      const rec = recorder(verdict);
      const r = composeRig({
        siteChecks: [at(PLAN, () => ({ accept: () => true })), under("/", rec.check)],
      });
      await fn(r, PLAN, [raise("oops")]);
      const res = await get(r);
      if (verdict) {
        const b = await verbProblem(res, 422, "invalid-input", ":plan");
        assert.equal(b.detail, VERB_RAISED);
      } else await refusedResult(res, ":plan");
      assert.equal(rec.seen.length, 1);
      assert.equal(rec.seen[0]?.code, "oops");
      assert.equal(rec.seen[0]?.message, MARKER);
    }
  });
});

// The host's own words for a refusal or a lost run tell the caller whether to retry, so a `prepare` route keeps them.
describe("the host's text passed up through a prepared function", () => {
  const CHILD = "open:child";
  // An action that calls a writing action and then the prepared function, which calls a child.
  async function world(checked: boolean, child: Step, over: Parameters<typeof composeRig>[0] = {}) {
    let prepared = 0;
    const hook = () => {
      prepared++;
      return { accept: () => true };
    };
    const r = composeRig({ ...over, ...(checked ? { siteChecks: [at(PLAN, hook)] } : {}) });
    await fn(r, CHILD, [child]);
    await fn(r, PLAN, [["call", CHILD]], [CHILD]);
    await act(r, "open:write", [["out", "saved"]]);
    await act(
      r,
      "open:save",
      [
        ["call", "open:write"],
        ["call", PLAN],
      ],
      ["open:write", PLAN],
    );
    const res = await post(r, "open:save");
    assert.equal(prepared, checked ? 1 : 0);
    return { res, ran: r.stub.calls.length };
  }

  for (const [label, child, over, status, code, detail, ran] of [
    [
      "admission's 429",
      ["out", PICKED],
      // The action and the function fill her share, so the function's child is refused.
      { admission: adm({ calls: 2 }) },
      429,
      "quota",
      `${CALLER_FULL}; ${MAY_HAVE_WRITTEN}`,
      3,
    ],
    [
      "the runner's failure",
      ["err", "host-error", "lost", true],
      {},
      500,
      "internal",
      `${FAILED}; ${MAY_HAVE_WRITTEN}`,
      4,
    ],
  ] as const) {
    for (const checked of [false, true]) {
      it(`${label} says the verb may have written, ${checked ? "with" : "without"} siteChecks`, async () => {
        const w = await world(checked, child as unknown as Step, over);
        const b = await verbProblem(w.res, status, code, ":save");
        assert.equal(b.detail, detail);
        assert.equal(w.ran, ran, "the writing action ran before the refusal");
      });
    }
  }

  // The text alone earns nothing: a verb that writes it itself is no host.
  it("a verb that raises the host's text itself does not keep it", async () => {
    const r = composeRig({ siteChecks: [at(PLAN, () => ({ accept: () => true }))] });
    await fn(r, PLAN, [["err", "conflict", CALLER_FULL, false]]);
    const b = await verbProblem(await get(r), 409, "conflict", ":plan");
    assert.equal(b.detail, VERB_RAISED);
  });

  // Unit level: no cheap call reaches 413 or the webhook account through a function, and a function writes nothing, so
  // no request gives a prepared frame a quota with `errors`.
  for (const [status, code, detail] of [
    [429, "quota", CALLER_FULL],
    [429, "quota", WEBHOOK_FULL],
    [413, "payload-too-large", TOO_LARGE],
    [500, "internal", FAILED],
  ] as const) {
    it(`preparedError keeps "${detail}" from the host and not from a verb`, () => {
      const s = { status, code, detail };
      assert.deepEqual(preparedError(s), s);
      assert.notEqual(preparedError({ ...s, own: true }).detail, detail);
    });
  }

  it("preparedError keeps a quota's errors", () => {
    const errors = [{ detail: "objects" }];
    const s = preparedError({ status: 429, code: "quota", detail: "over", errors });
    assert.deepEqual(s.errors, errors);
  });
});

describe("what preparation leaves to the call", () => {
  it("a component gets only the time preparation left", async (t) => {
    let c: ReturnType<typeof clock> | undefined;
    const prepare = async () => {
      await c?.skew(600);
      return { accept: () => true };
    };
    const r = wasmRig({ siteChecks: [at(PLAN, prepare)] });
    const query = "produces=application%2Fjson&wall_ms=1000";
    const res = await deployWasm(r, PLAN, { kind: "function", query });
    assert.equal(res.status, 201, await res.clone().text());
    r.wasm.run = () => ({ ok: true, value: enc(PICKED) });
    c = clock(t);
    const got = await get(r);
    assert.equal(got.status, 200, await got.clone().text());
    const left = r.wasm.invokes[0]?.opts.deadlineMs ?? Number.NaN;
    assert.ok(left > 0 && left <= 400, `${left} ms`);
  });

  it("an output over the host's cap is 500, whatever maxBytes says", async (t) => {
    logged(t);
    const r = await planned(() => ({ maxBytes: 1, accept: () => true }));
    r.stub.handler = () => ({ ok: true, value: new Uint8Array(MAX_INPUT + 1) });
    await verbProblem(await get(r), 500, "internal", ":plan");
    assert.equal(r.stub.calls.length, 1);
  });

  it("a replacement input is charged to the caller's admission share", async () => {
    const r = arig({
      admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }),
      siteChecks: [at(PLAN, () => ({ input: "x".repeat(9 * MiB), accept: () => true }))],
    });
    r.stub.h.release();
    await fn(r as unknown as CRig, PLAN, [["out", PICKED]]);
    await okVerb(r);
    assert.equal((await get(r)).status, 200, "control: the input fits an empty share");
    r.stub.h.hold();
    const before = r.stub.h.entered;
    r.stub.h.when = (_, i) => i.length === 8 * MiB;
    const held = admitted(r, "k:v", "alice", new Uint8Array(8 * MiB));
    try {
      await until(() => r.stub.h.entered === before + 1, "alice's other call held");
      await verbProblem(await get(r), 429, "quota", ":plan");
      assert.equal(r.stub.h.entered, before + 1, "the guest did not run");
    } finally {
      r.stub.h.release();
    }
    assert.equal((await held).status, 200);
  });
});

describe("the rule follows the address (P13, P14)", () => {
  it("P13: registered first, then deployed, edited, overridden below and deleted back", async () => {
    const p = preparer({ accept: onList });
    const r = composeRig({ siteChecks: [at(PLAN, p.prepare)] });
    const below = "club/rules/x:plan";
    await verbProblem(await get(r), 404, "not-found", ":plan");
    assert.equal(p.calls.length, 0);

    const holds = async (step: string, route: string, ran: string) => {
      const n = p.calls.length;
      const res = await get(r, route);
      assert.equal(res.status, ran === "ada" ? 200 : 422, `${step}: ${await res.clone().text()}`);
      assert.equal(p.calls.length, n + 1, step);
    };
    // The first deploy at an address is 201 and a later one 200.
    const answer = async (route: string, word: string) => {
      const src = prog(["out", JSON.stringify([word])]);
      const res = await deploy(r, route, { as: "alice", kind: "function", src });
      assert.ok(res.ok, `deploying ${route}: ${await res.clone().text()}`);
    };

    await answer(PLAN, "ada");
    await holds("deployed", PLAN, "ada");
    await answer(PLAN, MARKER);
    await holds("edited", PLAN, MARKER);
    await holds("inherited below", below, MARKER);
    await answer(below, "ada");
    await holds("overridden below", below, "ada");
    await answer(below, "zed");
    await holds("overridden with an answer off the list", below, "zed");
    const gone = await r.call("DELETE", `/${below}/code`, { as: "alice" });
    assert.equal(gone.status, 204, await gone.clone().text());
    await answer(PLAN, "ada");
    await holds("back to inheritance", below, "ada");
  });

  it("P14: two calls from one parent are prepared twice", async () => {
    const p = preparer();
    const r = composeRig({ siteChecks: [at(PLAN, p.prepare)] });
    await fn(r, PLAN, [["out", PICKED]]);
    await fn(
      r,
      "open:twice",
      [
        ["call", PLAN],
        ["call", PLAN],
      ],
      [PLAN],
    );
    const res = await get(r, "open:twice");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(p.calls.length, 2);
  });
});
