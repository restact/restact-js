// ADR 0026 section 10 (the budget breaker) and #317: the front reserves child time from the BUDGET object before it sends
// a frame, charges the front's own wall time when the frame ends, and refuses with a fixed `unavailable` when the day's
// budget is spent or cannot be checked. Fake executor namespace, fake BUDGET namespace, fake clocks: no Cloudflare.
//
// Arithmetic. A 10,000 s figure makes the lease unit u 10,000 ms. A root frame with deadlineMs d reserves
// R = d + 3,000 ms; the first lease asks needMs R and wantMs R + u. The tests read what the front charged from the next
// lease's needMs: a frame that left idle balance b makes a frame needing b + k ask for exactly k.
//
// The clocks are frozen: performance.now and Date.now move only when a test advances them. Timers stay real, so a
// test that ends a call at the front uses a deadline of tens of milliseconds, or aborts the call's signal.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  type Behaviour,
  type BudgetBehaviour,
  deferred,
  errOf,
  type FakeBudget,
  fakeBudgetNamespace,
  GRANT,
  IN,
  isErr,
  isoDay,
  mk,
  okRun,
  SRC,
  TENANT,
  wasmCall,
} from "./workerd-front-helpers.ts";

const U = 10_000;
const FIGURE_MS = 10_000_000;
const SPENT_TEXT = "the day's child-time budget is spent and nothing ran";
const UNCHECKED_TEXT = "the child-time budget could not be checked and nothing ran";
const SECRET = "BUDGET-SECRET-TEXT";
const WIRE_FIX = "deploy the front script whole, from one @restact/runner version";
const MAX_TIMER_MS = 2_147_483_647;

function fakeTime() {
  let t = 1_000_000;
  let wall = Date.UTC(2026, 11, 13, 12, 0, 0);
  const p = mock.method(performance, "now", () => t);
  const d = mock.method(Date, "now", () => wall);
  return {
    advance(ms: number) {
      t += ms;
      wall += ms;
    },
    wall: () => wall,
    restore() {
      p.mock.restore();
      d.mock.restore();
    },
  };
}
// The running scenario's clock; top-level tests run one at a time.
let clk!: ReturnType<typeof fakeTime>;

// A test with frozen clocks, restored whatever happens. A hung hold fails the test instead of the run.
function scenario(name: string, fn: () => Promise<void>) {
  test(name, { timeout: 15_000 }, async () => {
    clk = fakeTime();
    try {
      await fn();
    } finally {
      clk.restore();
    }
  });
}

// The front under test, over a fake executor and a fake BUDGET. The figure is 10,000 s unless a test says otherwise.
async function rig(
  o: {
    behaviour?: Behaviour | ((bud: FakeBudget) => Behaviour);
    budget?: BudgetBehaviour;
    seconds?: number;
  } = {},
) {
  const bud = fakeBudgetNamespace(o.budget);
  const b = typeof o.behaviour === "function" ? o.behaviour(bud) : (o.behaviour ?? {});
  const r = await mk(b, {
    budget: { childSecondsPerDay: o.seconds ?? 10_000, namespace: bud.ns },
  });
  return { ...r, bud };
}

const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 1000, ...o });
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
// Waits on real time; the frozen clocks cannot time a wait out.
async function when(cond: () => boolean, what: string, ms = 3000) {
  for (let i = 0; i < ms / 2 && !cond(); i++) await sleepReal(2);
  assert.ok(cond(), "timed out waiting for " + what);
}
const isOk = (o: unknown) => assert.equal((o as { ok: boolean }).ok, true, JSON.stringify(o));
const dayOf = () => isoDay(clk.wall());
const grant = (grantedMs: number) => ({
  status: "granted",
  grantedMs,
  day: dayOf(),
  endsAt: clk.wall() + 6 * 3_600_000,
});
const spent = (leftMs: number, extra: Record<string, unknown> = {}) => ({
  status: "spent",
  leftMs,
  day: dayOf(),
  endsAt: clk.wall() + 3_600_000,
  ...extra,
});

// ---- the reservation and the charge ----

scenario("a root call builds the BUDGET stub lazily and leases R before session.run", async () => {
  const seen: number[] = [];
  const { driver, bud, fake } = await rig({
    behaviour: (b) => ({
      run: () => {
        seen.push(b.leases.length);
        return okRun();
      },
    }),
  });
  assert.equal(bud.log.length, 0, "construction touched the budget namespace");
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 2000 })));
  assert.equal(fake.sessions[0]?.runs.length, 1, "the executor never ran the frame");
  assert.deepEqual(seen, [1], "session.run was called before the lease was asked");
  assert.deepEqual(bud.leases, [{ v: 1, needMs: 5000, wantMs: 5000 + U, figureMs: FIGURE_MS }]);
  const named = bud.log.filter((o) => o.op === "idFromName" || o.op === "get");
  assert.deepEqual(
    named,
    [
      { op: "idFromName", arg: "restact-budget" },
      { op: "get", arg: "restact-budget" },
    ],
    "one named object, built once",
  );
});

scenario(
  "the lease runs beside admission and the frame is sent only when both are done",
  async () => {
    const lease = deferred<unknown>();
    const { driver, bud, fake } = await rig({ budget: { lease: () => lease.promise } });
    const call = driver.invoke(SRC, IN, opts());
    await when(() => bud.leases.length === 1, "the lease");
    await when(() => fake.sessions.length === 1, "admission, which does not wait for the lease");
    await flush();
    assert.equal(fake.sessions[0]?.runs.length, 0, "the frame was sent before its time was held");
    lease.resolve(grant(4000 + U));
    isOk(await call);
    assert.equal(fake.sessions[0]?.runs.length, 1);
  },
);

scenario("a frame is charged its own wall time: answered after 40 ms, 40 ms charged", async () => {
  const { driver, bud } = await rig({
    behaviour: {
      run: () => {
        clk.advance(40);
        return okRun();
      },
    },
  });
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 1000 })));
  assert.deepEqual(bud.gives, [], "an idle balance below the keep is not given back");
  // R was 4,000 and the lease 14,000, so 13,960 is idle. A frame that needs 13,961 is short by exactly 1 ms.
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 10_961 })));
  assert.equal(bud.leases.length, 2);
  assert.equal(bud.leases[1]?.needMs, 1, "the first frame was not charged 40 ms");
});

scenario("the admission wait comes off cpuMs and the shrink returns it", async () => {
  const { driver, bud, fake } = await rig({
    behaviour: {
      tryAdmit: () => {
        clk.advance(500);
        return GRANT;
      },
      run: () => {
        clk.advance(40);
        return okRun();
      },
    },
  });
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 2000 })));
  assert.equal(fake.sessions[0]?.runs[0]?.cpuMs, 1500, "the admission wait comes off cpuMs");
  assert.equal(bud.leases[0]?.needMs, 5000, "reserved d + 3,000 before the wait");
  // Reserved 5,000, shrunk to 1,500 + 3,000 = 4,500 (500 back), charged 40 (4,460 back): 10,000 + 500 + 4,460.
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 11_961 })));
  assert.equal(bud.leases[1]?.needMs, 1, "the shrink did not return exactly the wait");
});

// A rejected run is charged the shrunk R, cpuMs + 3,000, so the charge shows the pin.
scenario("a rejected run is charged the shrunk R: cpuMs + 3,000", async () => {
  let sent = 0;
  const { driver, bud } = await rig({
    behaviour: {
      tryAdmit: () => {
        clk.advance(500);
        return GRANT;
      },
      run: () => {
        clk.advance(40);
        if (sent++ === 0) return Promise.reject(new Error("child ended"));
        return okRun();
      },
    },
  });
  assert.equal((await driver.invoke(SRC, IN, opts({ deadlineMs: 2000 }))).ok, false);
  // Leased 15,000, shrunk to 1,500 + 3,000 = 4,500 and charged all of it: 10,500 idle. A frame needing 10,501 asks 1.
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 7501 })));
  assert.equal(bud.leases.length, 2, "the rejected frame was charged less than R");
  assert.equal(bud.leases[1]?.needMs, 1, "the rejected frame was charged other than cpuMs + 3,000");
});

scenario("a wasm call reserves its own d + 3,000 as well", async () => {
  const { driver, bud } = await rig();
  await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ deadlineMs: 2000 }));
  assert.equal(bud.leases[0]?.needMs, 5000);
  assert.equal(bud.leases[0]?.wantMs, 5000 + U);
});

// ---- deploys and builds ----

for (const [name, call] of [
  ["validate", (d: Awaited<ReturnType<typeof rig>>["driver"]) => d.validate(SRC, {})],
  [
    "compile",
    (d: Awaited<ReturnType<typeof rig>>["driver"]) =>
      d.wasmVerbs.compile(new Uint8Array(8), { recompile: false }),
  ],
] as const) {
  scenario(name + " reserves 13,000 ms", async () => {
    const { driver, bud } = await rig();
    await call(driver);
    assert.equal(bud.leases.length, 1, name + " did not lease");
    assert.equal(bud.leases[0]?.needMs, 13_000);
    assert.equal(bud.leases[0]?.wantMs, 13_000 + U);
  });
}

// ---- a hold is never left outstanding ----

// A first busy period leaves 32,999 ms idle (33,000 leased, 1 ms charged). A second one sends a frame whose run never
// answers and whose call then ends at the front. Its hold must be settled (charged R, never returned) so the isolate
// goes quiet: only then does the give-back of what the second period did not need happen.
for (const how of ["the caller's signal aborts", "the deadline passes"] as const) {
  scenario("a sent frame left unanswered when the call ends is settled: " + how, async () => {
    const hang = deferred<unknown>();
    let sent = 0;
    const { driver, bud, fake } = await rig({
      behaviour: {
        // The first frame answers after 1 ms; the second never answers.
        run: () => {
          if (sent++ > 0) return hang.promise;
          clk.advance(1);
          return okRun();
        },
      },
    });
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 20_000 })));
    assert.deepEqual(bud.gives, [], "the first period's idle balance is below its keep");
    const ac = new AbortController();
    const deadlineMs = how === "the deadline passes" ? 30 : 2000;
    const call = driver.invoke(SRC, IN, opts({ deadlineMs, signal: ac.signal }));
    await when(() => fake.sessions[1]?.runs.length === 1, "the second frame to be sent");
    if (how === "the caller's signal aborts") ac.abort();
    const out = await call;
    assert.equal(out.ok, false, JSON.stringify(out));
    const need = deadlineMs + 3000;
    const idle = 32_999 - need;
    const keep = need + U;
    await when(() => bud.gives.length === 1, "the give-back after the hold settled");
    assert.deepEqual(
      bud.gives[0],
      { v: 1, day: dayOf(), ms: idle - keep },
      "the unanswered frame's hold stayed outstanding, so nothing was given back",
    );
    assert.equal(bud.leases.length, 1, "the idle balance covered both frames");
    hang.resolve(okRun());
  });
}

// A hold settled at the call's end charges R; the late answer changes nothing.
scenario("a frame whose run answers after the front's deadline is charged R", async () => {
  const late = deferred<unknown>();
  const { driver, bud, fake } = await rig({ behaviour: { run: () => late.promise } });
  const out = await driver.invoke(SRC, IN, opts({ deadlineMs: 30 }));
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(fake.sessions[0]?.runs.length, 1);
  // R = 3,030. The run answers at cpuMs + 2,500: 2,530 ms after the send.
  clk.advance(2530);
  late.resolve(okRun());
  await flush();
  // The call ended with the run unanswered, so the hold was settled at R: idle is 10,000 and a frame needing 10,501
  // asks for 501. A charge of the wall time alone (10,500 idle) would ask for 1.
  isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 7501 })));
  assert.equal(
    bud.leases.length,
    2,
    "an undercharged frame left enough idle time to skip the lease",
  );
  assert.equal(bud.leases[1]?.needMs, 501, "the unanswered frame was not charged R");
});

// ---- a refused lease: the budget's text never reaches the caller ----

type Case = {
  name: string;
  lease: (req: unknown) => unknown;
  text: string;
  retryAfterMs: number;
  startFailed: string;
  entered?: string;
  fix?: string;
};
const REFUSALS: Case[] = [
  {
    name: "a spent day",
    lease: () => spent(100, { message: SECRET }),
    text: SPENT_TEXT,
    retryAfterMs: 3_600_000,
    startFailed: "budget-spent",
    entered: "budget-spent",
  },
  {
    name: "an unreachable object",
    lease: () => {
      throw new Error(SECRET);
    },
    text: UNCHECKED_TEXT,
    retryAfterMs: 1000,
    startFailed: "budget-unreachable",
    entered: "budget-unreachable",
  },
  {
    name: "a wire mismatch",
    lease: () => ({ status: "unavailable", reason: "wire-mismatch", message: SECRET }),
    text: UNCHECKED_TEXT,
    retryAfterMs: 1000,
    startFailed: "budget-wire-mismatch",
    fix: WIRE_FIX,
  },
  {
    name: "a grant smaller than the ask",
    lease: () => ({ ...grant(1), message: SECRET }),
    text: UNCHECKED_TEXT,
    retryAfterMs: 1000,
    startFailed: "budget-unreachable",
  },
];
for (const c of REFUSALS) {
  scenario(
    c.name + " refuses: nothing ran, fixed text, retryAfterMs, the session released",
    async () => {
      const { driver, bud, fake, events } = await rig({ budget: { lease: c.lease } });
      const out = await driver.invoke(SRC, IN, opts());
      assert.ok(isErr(out, "unavailable"), JSON.stringify(out));
      const e = errOf(out);
      assert.equal(e.message, c.text);
      assert.equal((e as { retryAfterMs?: number }).retryAfterMs, c.retryAfterMs);
      assert.equal(bud.leases.length, 1);
      // The session admitted beside the lease is released once, and the verb never ran.
      await when(() => fake.sessions.length === 1, "admission, which runs beside the lease");
      await when(() => fake.sessions[0]?.released === 1, "the admitted session to be released");
      await flush();
      assert.equal(fake.sessions[0]?.released, 1);
      assert.equal(fake.sessions[0]?.disposed, 1);
      assert.equal(fake.sessions[0]?.runs.length, 0, "a refused call ran");
      assert.ok(!JSON.stringify(out).includes(SECRET), "the budget's text reached the caller");
      assert.ok(!JSON.stringify(events).includes(SECRET), "the budget's text reached an event");
      const failed = events.filter((x) => x.kind === "start-failed");
      assert.equal(failed.length, 1, JSON.stringify(events));
      assert.equal(failed[0]?.classification, c.startFailed);
      assert.equal(failed[0]?.security, false);
      assert.equal(failed[0]?.fix, c.fix);
      if (c.entered)
        assert.deepEqual(
          events.filter((x) => x.kind === "backoff-entered").map((x) => x.classification),
          [c.entered],
        );
    },
  );
}

// ---- a spent day this isolate knows of ----

scenario(
  "a spent day is refused before the frame is encoded: an oversize input is unavailable",
  async () => {
    const { driver, fake } = await rig({ budget: { lease: () => spent(100) } });
    assert.ok(isErr(await driver.invoke(SRC, IN, opts()), "unavailable"));
    await flush();
    const sessions = fake.sessions.length;
    const big = await driver.invoke(SRC, new Uint8Array(13 * 1024 * 1024), opts());
    assert.ok(isErr(big, "unavailable"), JSON.stringify(big));
    const src = await driver.invoke("x".repeat(300 * 1024), IN, opts());
    assert.ok(isErr(src, "unavailable"), JSON.stringify(src));
    assert.equal(fake.sessions.length, sessions);
  },
);

scenario(
  "a spent day this isolate knows of refuses every entry point before any executor or budget call",
  async () => {
    const { driver, bud, fake } = await rig({ budget: { lease: () => spent(100) } });
    const first = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(first, "unavailable"), JSON.stringify(first));
    await flush();
    const execBefore = fake.log.length;
    const budBefore = bud.log.length;
    clk.advance(1000);
    const calls = {
      invoke: () => driver.invoke(SRC, IN, opts()),
      validate: () => driver.validate(SRC, {}),
      "wasm invoke": () => driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall()),
      compile: () => driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false }),
    };
    for (const [name, call] of Object.entries(calls)) {
      const o = await call();
      assert.ok(isErr(o, "unavailable"), name + ": " + JSON.stringify(o));
      assert.equal(errOf(o).message, SPENT_TEXT, name);
      assert.equal(
        (errOf(o) as { retryAfterMs?: number }).retryAfterMs,
        3_599_000,
        name + ": the time to the day's end, read from the wall clock now",
      );
    }
    await flush();
    assert.equal(
      fake.log.length,
      execBefore,
      "a refusal the isolate already knew of touched the executor",
    );
    assert.equal(
      bud.log.length,
      budBefore,
      "a refusal the isolate already knew of asked the object again",
    );
  },
);

// ---- admission refused by the executor ----

scenario(
  "an executor that refuses admission releases the hold: the next call needs no lease",
  async () => {
    const { driver, bud, fake } = await rig({
      behaviour: {
        tryAdmit: (_s, _a, n) => (n === 0 ? { status: "unavailable", message: "no" } : GRANT),
      },
    });
    const first = await driver.invoke(SRC, IN, opts({ deadlineMs: 11_000 }));
    assert.ok(isErr(first, "unavailable"), JSON.stringify(first));
    await flush();
    assert.equal(bud.leases.length, 1);
    assert.deepEqual(bud.gives, []);
    // 24,000 leased and nothing spent: a frame needing all 24,000 is covered only if the first hold came back whole.
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 21_000 })));
    assert.equal(bud.leases.length, 1, "the refused call's hold was not released");
    assert.equal(fake.sessions.at(-1)?.runs.length, 1);
  },
);

scenario(
  "a call that ends during admission releases the hold: the next call needs no lease",
  async () => {
    const admit = deferred<unknown>();
    const { driver, bud } = await rig({
      behaviour: { tryAdmit: (_s, _a, n) => (n === 0 ? admit.promise : GRANT) },
    });
    const ac = new AbortController();
    const first = driver.invoke(SRC, IN, opts({ deadlineMs: 11_000, signal: ac.signal }));
    await when(() => bud.leases.length === 1, "the lease");
    await flush();
    ac.abort();
    assert.equal((await first).ok, false);
    admit.resolve(GRANT);
    await flush();
    assert.deepEqual(bud.gives, []);
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 21_000 })));
    assert.equal(bud.leases.length, 1, "the call that never sent kept its hold");
  },
);

// ---- composition ----

scenario("a nested frame reserves its own R while the root keeps its hold", async () => {
  const hold = deferred<unknown>();
  const { driver, bud, fake } = await rig({
    behaviour: { run: (_r, s) => (s.runs.length === 1 ? hold.promise : okRun()) },
  });
  const tree = { token: "R", tenant: TENANT };
  const root = driver.invoke(SRC, IN, opts({ tree }));
  await when(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  // The root took 4,000 of the 14,000 leased: 10,000 idle. A nested frame needing 11,001 is short by 1,001.
  const child = await driver.invoke(
    SRC,
    IN,
    opts({ deadlineMs: 8001, tree: { ...tree, nested: true } }),
  );
  isOk(child);
  assert.equal(bud.leases.length, 2);
  assert.equal(bud.leases[1]?.needMs, 1001, "the nested frame did not reserve its own R");
  hold.resolve(okRun());
  isOk(await root);
});

scenario(
  "a nested refusal reaches the parent's import as unavailable and the root completes",
  async () => {
    const hold = deferred<unknown>();
    const { driver, bud, fake } = await rig({
      budget: {
        lease: (req, n) => (n === 0 ? grant((req as { wantMs: number }).wantMs) : spent(5)),
      },
      behaviour: { run: (_r, s) => (s.runs.length === 1 ? hold.promise : okRun()) },
    });
    const tree = { token: "R", tenant: TENANT };
    const root = driver.invoke(SRC, IN, opts({ tree }));
    await when(() => fake.sessions[0]?.runs.length === 1, "the root frame");
    const child = await driver.invoke(
      SRC,
      IN,
      opts({ deadlineMs: 8001, tree: { ...tree, nested: true } }),
    );
    assert.ok(isErr(child, "unavailable"), JSON.stringify(child));
    assert.equal(errOf(child).message, SPENT_TEXT);
    assert.equal(bud.leases.length, 2);
    await flush();
    assert.equal(fake.sessions[0]?.runs.length, 1, "the refused nested frame was sent");
    assert.equal(fake.sessions[0]?.released, 0, "a nested refusal ended the root's session");
    hold.resolve(okRun());
    isOk(await root);
    await when(() => fake.sessions[0]?.released === 1, "the root to release its session");
  },
);

// ---- an unreachable budget ----

scenario(
  "an unreachable budget: covered frames run, the rest answer with the backoff left, events coalesce",
  async () => {
    const { driver, bud, fake, events } = await rig({
      budget: {
        lease: (req, n) => {
          if (n === 0) return grant((req as { wantMs: number }).wantMs);
          throw new Error(SECRET);
        },
      },
    });
    // 14,000 leased, 4,000 held, 1 ms charged: 13,999 idle.
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 1000 })));
    const refused = async (deadlineMs: number, retryAfterMs: number, what: string) => {
      const o = await driver.invoke(SRC, IN, opts({ deadlineMs }));
      assert.ok(isErr(o, "unavailable"), what + ": " + JSON.stringify(o));
      assert.equal(errOf(o).message, UNCHECKED_TEXT, what);
      assert.equal((errOf(o) as { retryAfterMs?: number }).retryAfterMs, retryAfterMs, what);
      assert.ok(!JSON.stringify(o).includes(SECRET));
    };
    await refused(11_000, 1000, "the first failed lease starts a 1 s backoff");
    assert.equal(bud.leases.length, 2);
    // Granted time is still spent during the backoff.
    const runs = fake.sessions.reduce((n, s) => n + s.runs.length, 0);
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs: 1000 })));
    assert.equal(
      fake.sessions.reduce((n, s) => n + s.runs.length, 0),
      runs + 1,
    );
    // A frame the balance cannot cover is refused without a lease or an executor call.
    clk.advance(400);
    await flush();
    const execBefore = fake.log.length;
    await refused(11_000, 600, "inside the backoff");
    assert.equal(bud.leases.length, 2, "a lease was tried inside the backoff");
    assert.equal(
      fake.log.length,
      execBefore,
      "a frame refused by the known backoff touched the executor",
    );
    const failed = events.filter(
      (e) => e.kind === "start-failed" && e.classification === "budget-unreachable",
    );
    assert.equal(failed.length, 1, "start-failed is one a second: " + JSON.stringify(events));
    assert.equal(events.filter((e) => e.kind === "backoff-entered").length, 1);
    // After the period the next lease is tried and fails again: the backoff doubles.
    clk.advance(700);
    await refused(11_000, 2000, "after the first period");
    assert.equal(bud.leases.length, 3);
    assert.ok(
      events.some((e) => e.kind === "backoff-left" && e.classification === "period-ended"),
      JSON.stringify(events),
    );
  },
);

// ---- the front prices each need as a safe integer ----

for (const [deadlineMs, want] of [
  [1000.5, 4001],
  [0.2, 3001],
  [1e300, undefined],
  [Number.MAX_SAFE_INTEGER, undefined],
] as const) {
  scenario("a deadline of " + deadlineMs + " sends only safe integers to the object", async () => {
    const { driver, bud } = await rig({ seconds: 2 ** 31 - 1 });
    isOk(await driver.invoke(SRC, IN, opts({ deadlineMs })));
    assert.equal(bud.leases.length, 1);
    for (const req of [...bud.leases, ...bud.gives])
      for (const [k, v] of Object.entries(req))
        if (k !== "day" && k !== "v")
          assert.ok(
            Number.isSafeInteger(v),
            k + " is " + String(v) + " for a deadline of " + deadlineMs,
          );
    const need = bud.leases[0]?.needMs as number;
    if (want !== undefined) assert.equal(need, want);
    else
      assert.ok(need <= MAX_TIMER_MS + 3000, "a deadline past the timer's range reserved " + need);
  });
}
