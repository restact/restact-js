// ADR 0049 sections 5, 6 and 10: a hook may answer with a promise, and judging ends at the frame's limit plus
// siteCheckTimeMs, within the request deadline and what a parent has left. Time is the mocked clock, and each promise
// is held by the test, so a request that does not wait for it has already answered.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { adm, refusedRoot } from "./admission.helpers.ts";
import {
  CALLER_FULL,
  detailOf,
  MAY_HAVE_WRITTEN,
  NOTHING_RAN,
  TIMEOUT,
} from "./clientTexts.helpers.ts";
import { type CRig, composeRig, fn, type Step } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, isPending, noUnhandled, until } from "./deadline.helpers.ts";
import { BASE } from "./helpers.ts";
import { verbProblem, who } from "./invoke.helpers.ts";
import { fn as nativeFn } from "./native.helpers.ts";
import {
  ANSWER,
  at,
  atRoute,
  CHECK_FAILED,
  checkedRig,
  MARKER,
  PICK,
  PLAN,
  preparer,
  RESULT_REFUSED,
  refusedResult,
  SKIP,
  under,
} from "./siteChecks.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
// The default limit of a verb, which ends judging where the site gives no more.
const LIMIT = 2000;
// What a root answers where the frame's time ran out after the verb had run.
const LATE_DETAIL = detailOf(TIMEOUT, MAY_HAVE_WRITTEN);

type Held = {
  p: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};
function held(): Held {
  let resolve!: Held["resolve"];
  let reject!: Held["reject"];
  const p = new Promise<unknown>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { p, resolve, reject };
}
// A check whose every answer the test settles.
function slow() {
  const calls: (Held & { signal: () => AbortSignal })[] = [];
  const check = (result: { signal: AbortSignal }) => {
    const h = held();
    calls.push({ ...h, signal: () => result.signal });
    return h.p;
  };
  const called = async (n = 1) => {
    await until(() => calls.length >= n, "the check");
    return calls[n - 1] as (typeof calls)[number];
  };
  return { check, calls, called };
}

const logged = (t: TestContext) => t.mock.method(console, "error", () => {});
const lineOf = (log: ReturnType<typeof logged>) =>
  log.mock.calls[0]?.arguments.map(String).join(" ") ?? "";

const get = (r: CRig, route = PICK) => r.call("GET", `/${route}`, { as: "alice" });
async function waits(res: Promise<unknown>) {
  assert.ok(await isPending(res), "the request waits for the hook's promise");
}
async function late(res: Response, detail = LATE_DETAIL, verb = ":pick") {
  const sent = await res.clone().text();
  const body = await verbProblem(res, 504, "timeout", verb);
  assert.equal(body.detail, detail);
  assert.equal(res.headers.get("etag"), null);
  assert.ok(!sent.includes(MARKER), sent);
}
async function failedCheck(res: Response, verb = ":pick") {
  const body = await verbProblem(res, 500, "internal", verb);
  assert.equal(body.detail, CHECK_FAILED);
}

// The one line of a check still pending when judging ended.
function unfinished(log: ReturnType<typeof logged>) {
  assert.equal(log.mock.callCount(), 1);
  assert.match(lineOf(log), /siteChecks\[0\] \(under \/, check\) did not finish in time/);
  assert.ok(!lineOf(log).includes(MARKER), lineOf(log));
}

// One verb at PICK under one slow check, on the mocked clock.
async function world(t: TestContext, over: Parameters<typeof checkedRig>[2] = {}) {
  const s = slow();
  const r = await checkedRig([under("/", s.check)], ANSWER, over);
  const c = clock(t);
  return { ...s, r, c };
}

describe("a check that answers with a promise (S1)", () => {
  const thenable = (v: boolean) => ({
    // biome-ignore lint/suspicious/noThenProperty: a thenable that is no Promise is the case
    then: (ok: (x: boolean) => void) => ok(v),
  });
  const cases: [string, (v: boolean) => unknown][] = [
    ["a promise", (v) => () => Promise.resolve(v)],
    ["an async function", (v) => async () => v],
    ["a thenable that is no Promise", (v) => () => thenable(v)],
  ];
  for (const [label, check] of cases) {
    it(`${label} of true sends the same bytes`, async () => {
      const r = await checkedRig([under("/", check(true))]);
      const res = await get(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), ANSWER);
    });
    it(`${label} of false is refused`, async () => {
      const r = await checkedRig([under("/", check(false))]);
      await refusedResult(await get(r), ":pick");
    });
  }
});

describe("the then of a thenable (S1)", () => {
  it("is read once", async () => {
    let reads = 0;
    // biome-ignore lint/suspicious/noThenProperty: a getter then is the case
    const answer = Object.defineProperty({}, "then", {
      get() {
        reads++;
        return (ok: (v: boolean) => void) => ok(true);
      },
    });
    const r = await checkedRig([under("/", () => answer)]);
    assert.equal((await get(r)).status, 200);
    assert.equal(reads, 1);
  });
});

describe("hooks run one after another (S2)", () => {
  async function two(t: TestContext) {
    const s = slow();
    let second = 0;
    const r = await checkedRig([
      under("/", () => {
        second++;
        return true;
      }),
      atRoute(PICK, s.check),
    ]);
    clock(t);
    const res = get(r);
    const first = await s.called();
    await waits(res);
    assert.equal(second, 0, "the next hook waits for the first");
    return { res, first, second: () => second };
  }

  it("the next one runs once the promise accepts", async (t) => {
    const w = await two(t);
    w.first.resolve(true);
    assert.equal((await answeredAfter(w.res)).status, 200);
    assert.equal(w.second(), 1);
  });

  it("a promise of false ends the step", async (t) => {
    const w = await two(t);
    w.first.resolve(false);
    await refusedResult(await answeredAfter(w.res), ":pick");
    assert.equal(w.second(), 0);
  });
});

describe("a promise that does not give a boolean (S3)", () => {
  const BOOM = "boom-kingfisher";
  const cases: [string, (h: Held) => void, string?][] = [
    ["rejects", (h) => h.reject(new Error(BOOM)), BOOM],
    ["settles to undefined", (h) => h.resolve(undefined)],
    ["settles to 1", (h) => h.resolve(1)],
    ['settles to "true"', (h) => h.resolve("true")],
  ];
  for (const [label, end, inLog] of cases) {
    it(`${label}: 500 internal and one log line`, async (t) => {
      const log = logged(t);
      const unhandled = noUnhandled(t);
      const w = await world(t);
      const res = get(w.r);
      const call = await w.called();
      await waits(res);
      end(call);
      const got = await answeredAfter(res);
      const sent = await got.clone().text();
      await failedCheck(got);
      assert.ok(!sent.includes(BOOM) && !sent.includes(MARKER), sent);
      await unhandled.check();
      assert.equal(log.mock.callCount(), 1);
      assert.match(lineOf(log), /siteChecks\[0\] \(under \/, check\) failed/);
      if (inLog) assert.ok(lineOf(log).includes(inLog), lineOf(log));
    });
  }

  it("a thenable whose then throws: 500 internal and one log line", async (t) => {
    const log = logged(t);
    const unhandled = noUnhandled(t);
    const r = await checkedRig([
      under("/", () => ({
        // biome-ignore lint/suspicious/noThenProperty: the broken thenable is the case
        then: () => {
          throw new Error(BOOM);
        },
      })),
    ]);
    const res = await get(r);
    const sent = await res.clone().text();
    await failedCheck(res);
    assert.ok(!sent.includes(BOOM) && !sent.includes(MARKER), sent);
    await unhandled.check();
    assert.equal(log.mock.callCount(), 1);
    assert.ok(lineOf(log).includes(BOOM), lineOf(log));
  });
});

describe("a promise still pending when judging ends (S4, Q9)", () => {
  const cases: [string, ((h: Held) => void)?][] = [
    ["never settles"],
    ["rejects after the limit", (h) => h.reject(new Error(MARKER))],
    ["accepts after the limit", (h) => h.resolve(true)],
  ];
  for (const [label, end] of cases) {
    it(`a check that ${label} is 504 at the verb's limit`, async (t) => {
      const log = logged(t);
      const unhandled = noUnhandled(t);
      const w = await world(t);
      const res = get(w.r);
      const call = await w.called();
      await w.c.advance(LIMIT - 1);
      await waits(res);
      await w.c.advance(1);
      await late(await answeredAfter(res));
      end?.(call);
      await unhandled.check();
      assert.equal(log.mock.callCount(), 1);
      const line = lineOf(log);
      assert.ok(line.includes("siteChecks[0]") && line.includes("under /"), line);
      assert.match(line, /did not finish in time/);
      assert.ok(!line.includes(MARKER), line);
    });
  }

  it("an acceptance that no timer has cut off is still 504 (S5)", async (t) => {
    const log = logged(t);
    const w = await world(t);
    const res = get(w.r);
    const call = await w.called();
    await waits(res);
    await w.c.skew(LIMIT);
    call.resolve(true);
    await late(await answeredAfter(res));
    unfinished(log);
  });

  const early: [string, (signal: AbortSignal) => Promise<unknown>][] = [
    ["never settles", () => new Promise(() => {})],
    [
      "rejects when its signal aborts",
      (signal) =>
        new Promise((_, no) => signal.addEventListener("abort", () => no(new Error(MARKER)))),
    ],
    [
      "refuses when its signal aborts",
      (signal) => new Promise((ok) => signal.addEventListener("abort", () => ok(false))),
    ],
  ];
  for (const [label, answer] of early) {
    it(`a check that ${label} is 504 when the timer fires before the clock reads the end`, async (t) => {
      const log = logged(t);
      const unhandled = noUnhandled(t);
      let calls = 0;
      const r = await checkedRig([
        under("/", (result: { signal: AbortSignal }) => {
          calls++;
          return answer(result.signal);
        }),
      ]);
      const c = clock(t);
      const res = get(r);
      await until(() => calls === 1, "the check");
      await waits(res);
      await c.skew(LIMIT - 0.3);
      t.mock.timers.tick(LIMIT);
      await late(await answeredAfter(res));
      await unhandled.check();
      unfinished(log);
    });
  }

  for (const reads of [0, 1, 2, 3, 4]) {
    it(`the end passes ${reads} clock reads after the check returned its promise`, async (t) => {
      const log = logged(t);
      let left = Number.POSITIVE_INFINITY;
      const r = await checkedRig([
        under("/", () => {
          left = reads;
          return Promise.resolve(true);
        }),
      ]);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.mock.method(performance, "now", () => (left-- > 0 ? 1000 : 1000 + LIMIT));
      await late(await answeredAfter(get(r)));
      unfinished(log);
    });
  }

  it("a check that blocks past the end and rejects is 504, with nothing unhandled", async (t) => {
    const log = logged(t);
    const unhandled = noUnhandled(t);
    let block = () => {};
    const r = await checkedRig([
      under("/", () => {
        block();
        return Promise.reject(new Error(MARKER));
      }),
    ]);
    const c = clock(t);
    block = () => void c.skew(LIMIT);
    await late(await answeredAfter(get(r)));
    await unhandled.check();
    unfinished(log);
  });
});

describe("the signal of a check (S6)", () => {
  it("is not aborted when a synchronous check reads it", async () => {
    let aborted: boolean | undefined;
    const r = await checkedRig([
      under("/", (result: { signal: AbortSignal }) => {
        aborted = result.signal.aborted;
        return true;
      }),
    ]);
    assert.equal((await get(r)).status, 200);
    assert.equal(aborted, false);
  });

  it("aborts when judging ends with the check still pending", async (t) => {
    logged(t);
    const w = await world(t);
    const res = get(w.r);
    const signal = (await w.called()).signal();
    await w.c.advance(LIMIT - 1);
    await waits(res);
    assert.equal(signal.aborted, false);
    await w.c.advance(1);
    assert.equal(signal.aborted, true);
    await late(await answeredAfter(res));
  });
});

describe("a signal first read after the end (S6)", () => {
  it("starts no timer with a negative delay", async (t) => {
    logged(t);
    let block = () => {};
    const r = await checkedRig([
      under("/", (result: { signal: AbortSignal }) => {
        block();
        return result.signal instanceof AbortSignal;
      }),
    ]);
    const c = clock(t);
    const spy = t.mock.method(globalThis, "setTimeout");
    let before = 0;
    block = () => {
      void c.skew(LIMIT + 20);
      before = spy.mock.callCount();
    };
    await late(await answeredAfter(get(r)));
    const delays = spy.mock.calls.slice(before).map((call) => Number(call.arguments[1] ?? 0));
    assert.ok(delays.length > 0, "the signal's timer is counted");
    assert.ok(
      delays.every((ms) => ms >= 0),
      delays.join(),
    );
  });
});

describe("the signal of a check once its answer is judged (S6)", () => {
  it("aborts, so nothing the check left running outlives the answer", async (t) => {
    const w = await world(t);
    const res = get(w.r);
    const call = await w.called();
    const signal = call.signal();
    await waits(res);
    assert.equal(signal.aborted, false);
    call.resolve(true);
    assert.equal((await answeredAfter(res)).status, 200);
    assert.equal(signal.aborted, true);
    assert.equal((signal.reason as DOMException).name, "AbortError");
  });

  it("is already aborted, and starts no timer, when it is first read then", async (t) => {
    let kept: { signal: AbortSignal } | undefined;
    const r = await checkedRig([
      under("/", (result: { signal: AbortSignal }) => {
        kept = result;
        return true;
      }),
    ]);
    assert.equal((await get(r)).status, 200);
    assert.ok(kept);
    const spy = t.mock.method(globalThis, "setTimeout");
    assert.equal(kept.signal.aborted, true);
    assert.equal(spy.mock.callCount(), 0);
  });
});

describe("a synchronous check starts no timer (S7)", () => {
  // The setTimeout calls of one request, on a rig deployed before the count starts.
  async function timers(t: TestContext, siteChecks?: unknown[]) {
    const r = siteChecks ? await checkedRig(siteChecks) : composeRig();
    if (!siteChecks) await fn(r, PICK, [["out", ANSWER]]);
    const spy = t.mock.method(globalThis, "setTimeout");
    const res = await get(r);
    const n = spy.mock.callCount();
    spy.mock.restore();
    assert.equal(res.status, 200, await res.clone().text());
    return n;
  }

  it("as many as without the option", async (t) => {
    let checked = 0;
    const plain = await timers(t);
    const sync = await timers(t, [
      under("/", () => {
        checked++;
        return true;
      }),
    ]);
    // Controls: the check ran, and the count sees a timer started while a result is judged.
    const own = await timers(t, [
      under("/", () => {
        clearTimeout(setTimeout(() => {}, 0));
        return true;
      }),
    ]);
    assert.equal(checked, 1);
    assert.ok(plain > 0, "the request's own deadline is counted");
    assert.equal(sync, plain);
    assert.equal(own, plain + 1);
  });
});

describe("a predicate that answers with a promise (S8, Q10)", () => {
  async function planned(t: TestContext) {
    const h = held();
    const args: unknown[][] = [];
    const p = preparer({
      accept: (...a: unknown[]) => {
        args.push(a);
        return h.p;
      },
    });
    const r = composeRig({ siteChecks: [at(PLAN, p.prepare)] });
    await fn(r, PLAN, [["out", ANSWER]]);
    const c = clock(t);
    const res = get(r, PLAN);
    await until(() => args.length === 1, "the predicate");
    await waits(res);
    const signal = (args[0]?.[1] as { signal?: unknown } | undefined)?.signal;
    return { h, c, res, args, signal };
  }

  it("true sends the answer, and the second argument holds a live signal", async (t) => {
    const w = await planned(t);
    assert.deepEqual(w.args[0]?.[0], [MARKER]);
    assert.ok(w.signal instanceof AbortSignal);
    assert.equal(w.signal.aborted, false);
    w.h.resolve(true);
    const res = await answeredAfter(w.res);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), ANSWER);
  });

  it("false is refused", async (t) => {
    const w = await planned(t);
    w.h.resolve(false);
    await refusedResult(await answeredAfter(w.res), ":plan");
  });

  for (const [label, end] of [
    ["1", (h: Held) => h.resolve(1)],
    ["a rejection", (h: Held) => h.reject(new Error("later"))],
  ] as const) {
    it(`${label} is 500 internal and one log line`, async (t) => {
      const log = logged(t);
      const unhandled = noUnhandled(t);
      const w = await planned(t);
      end(w.h);
      await failedCheck(await answeredAfter(w.res), ":plan");
      await unhandled.check();
      assert.equal(log.mock.callCount(), 1);
    });
  }

  it("one that hangs is 504 at the limit, and its signal aborts", async (t) => {
    const log = logged(t);
    const w = await planned(t);
    assert.ok(w.signal instanceof AbortSignal);
    await w.c.advance(LIMIT - 1);
    await waits(w.res);
    assert.equal(w.signal.aborted, false);
    await w.c.advance(1);
    assert.equal(w.signal.aborted, true);
    await late(await answeredAfter(w.res), LATE_DETAIL, ":plan");
    assert.equal(log.mock.callCount(), 1);
    assert.match(lineOf(log), /siteChecks\[0\].*did not finish in time/);
  });
});

describe("siteCheckTimeMs at startup (S9, C3)", () => {
  const start = (siteCheckTimeMs: unknown, checked = true) =>
    rig({
      siteCheckTimeMs,
      ...(checked ? { siteChecks: [under("/", () => true, SKIP)] } : {}),
    });

  for (const v of [-1, 1.5, "5", Number.NaN, 30_001]) {
    it(`${typeof v} ${v} is a TypeError that names the option`, () => {
      assert.throws(
        () => start(v),
        (e: unknown) => e instanceof TypeError && e.message.includes("siteCheckTimeMs"),
      );
    });
  }

  it("0 and 30000 start", () => {
    start(0);
    start(30_000);
  });

  it("starts without siteChecks", () => {
    start(5000, false);
  });
});

describe("siteCheckTimeMs gives judging more time (S10, C3)", () => {
  const EXTRA = 5000;

  it("a check that accepts 6900 ms after the call is 200, and the guest's limit is unmoved", async (t) => {
    const w = await world(t, { siteCheckTimeMs: EXTRA });
    const res = get(w.r);
    const call = await w.called();
    await w.c.advance(6900);
    await waits(res);
    call.resolve(true);
    const got = await answeredAfter(res);
    assert.equal(got.status, 200, await got.clone().text());
    assert.equal(await got.text(), ANSWER);
    const given = w.r.stub.calls[0]?.opts.deadlineMs ?? Number.NaN;
    assert.ok(given > 0 && given <= LIMIT, `${given} ms`);
  });

  it("one that has not settled 7000 ms after the call is 504", async (t) => {
    logged(t);
    const w = await world(t, { siteCheckTimeMs: EXTRA });
    const res = get(w.r);
    const call = await w.called();
    await w.c.advance(LIMIT + EXTRA - 1);
    await waits(res);
    await w.c.advance(1);
    await late(await answeredAfter(res));
    call.resolve(true);
  });
});

describe("the extra time stays within the tree (S11, Q9)", () => {
  it("ends at the request deadline", async (t) => {
    logged(t);
    const w = await world(t, { siteCheckTimeMs: 5000, requestTimeoutMs: 3000 });
    const res = get(w.r);
    await w.called();
    await w.c.advance(2999);
    await waits(res);
    await w.c.advance(1);
    await late(await answeredAfter(res), DETAIL);
  });

  it("a child gets no more than its parent has left", async (t) => {
    logged(t);
    const s = slow();
    const r = composeRig({ siteCheckTimeMs: 5000, siteChecks: [atRoute(PICK, s.check)] });
    await fn(r, PICK, [["out", ANSWER]]);
    await fn(r, "open:outer", [["call", PICK]], [PICK], "wall_ms=1000");
    const c = clock(t);
    const res = get(r, "open:outer");
    await s.called();
    await c.advance(999);
    await waits(res);
    await c.advance(1);
    await late(await answeredAfter(res), detailOf("timeout", MAY_HAVE_WRITTEN), ":outer");
  });
});

describe("every surface waits for the check (S12)", () => {
  type Got = { status: number; code?: string; text: string };
  const problemOf = (status: number, sent: string): Got => {
    if (status === 200) return { status, text: sent };
    const b = JSON.parse(sent) as { restact_code: string; detail: string };
    return { status, code: b.restact_code, text: b.detail };
  };
  const over = async (res: Promise<Response>) => {
    const r = await res;
    return problemOf(r.status, await r.text());
  };
  const answer: Got = { status: 200, text: ANSWER };
  const raised: Step = ["err", "invalid-input", MARKER, false];

  const surfaces: [string, Got, (check: unknown) => Promise<() => Promise<Got>>][] = [
    [
      "a raised error",
      { status: 422, code: "invalid-input", text: MARKER },
      async (check) => {
        const r = composeRig({ siteChecks: [under("/", check)] });
        await fn(r, PICK, [raised]);
        return () => over(get(r));
      },
    ],
    [
      "a raised error on a prepare route",
      { status: 422, code: "invalid-input", text: "the verb raised an error" },
      async (check) => {
        const r = composeRig({
          siteChecks: [at(PLAN, () => ({ accept: () => true })), under("/", check)],
        });
        await fn(r, PLAN, [raised]);
        return () => over(get(r, PLAN));
      },
    ],
    [
      "a native function",
      answer,
      async (check) => {
        const r = rig({
          siteChecks: [under("/", check)],
          nativeVerbs: [nativeFn("host:say", () => enc(ANSWER))],
        });
        return () => over(r.call("GET", "/host:say", { as: "alice" }));
      },
    ],
    [
      "call_function",
      answer,
      async (check) => {
        const r = await checkedRig([under("/", check)], ANSWER, { mcp: true });
        return async () => {
          const res = await r.core.fetch(
            new Request(`http://localhost${BASE}/mcp`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-as": "alice" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "call_function", arguments: { route: PICK } },
              }),
            }),
            {},
            null,
          );
          const { result } = (await res.json()) as {
            result: {
              isError?: boolean;
              content: { text: string }[];
              structuredContent?: { status: number; restact_code: string; detail: string };
            };
          };
          const p = result.structuredContent;
          assert.equal(result.isError === true, p !== undefined);
          return p
            ? { status: p.status, code: p.restact_code, text: p.detail }
            : { status: 200, text: result.content[0]?.text ?? "" };
        };
      },
    ],
    [
      "core.invoke",
      answer,
      async (check) => {
        const r = await checkedRig([under("/", check)]);
        return async () => {
          const out = await r.core.invoke(PICK, new Uint8Array(), { principal: who("alice") });
          return out.ok
            ? { status: 200, text: new TextDecoder().decode(out.output) }
            : { status: out.status, code: out.code, text: out.detail ?? "" };
        };
      },
    ],
  ];

  for (const [label, accepted, make] of surfaces) {
    const outcomes: [string, Got, (h: Held, c: ReturnType<typeof clock>) => unknown][] = [
      ["accepted", accepted, (h) => h.resolve(true)],
      [
        "refused",
        { status: 422, code: "result-refused", text: RESULT_REFUSED },
        (h) => h.resolve(false),
      ],
      ["late", { status: 504, code: "timeout", text: LATE_DETAIL }, (_, c) => c.advance(LIMIT)],
    ];
    for (const [outcome, expected, end] of outcomes) {
      it(`${label}: ${outcome}`, async (t) => {
        logged(t);
        const s = slow();
        const run = await make(s.check);
        const c = clock(t);
        const res = run();
        const call = await s.called();
        await waits(res);
        await end(call, c);
        assert.deepEqual(await answeredAfter(res), expected);
      });
    }
  }
});

describe("the admission slot stays taken while a result is judged (S13)", () => {
  it("a second call is refused until the check settles", async (t) => {
    const first = held();
    let calls = 0;
    const r = composeRig({
      admission: adm({ calls: 1 }),
      siteChecks: [under("/", () => (++calls === 1 ? first.p : true))],
    });
    await fn(r, PICK, [["out", ANSWER]]);
    clock(t);
    const res = get(r);
    await until(() => calls === 1, "the check");
    await waits(res);
    const b = await refusedRoot(await answeredAfter(get(r)), 429, "quota", ":pick");
    assert.equal(b.detail, detailOf(CALLER_FULL, NOTHING_RAN));
    first.resolve(true);
    assert.equal((await answeredAfter(res)).status, 200);
    assert.equal((await get(r)).status, 200);
  });
});
