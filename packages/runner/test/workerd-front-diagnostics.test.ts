// The driver's `diagnostics` option (ADR 0026 sections 9 and 10; #621, #622): one record per call for a hosted test run, made of fixed
// words and numbers. It is off by default, nothing in it reaches a caller, and an executor's answer is read as hostile
// input: a category, a refusal or a number off the vocabulary is dropped.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { budgetCause, readChild } from "../src/workerd/diagnostics.ts";
import { pollutedAsync } from "./pollute.ts";
import {
  type Behaviour,
  BUSY,
  type BudgetBehaviour,
  deferred,
  fakeBudgetNamespace,
  GRANT,
  grantAsked,
  IN,
  isErr,
  mk,
  nest,
  okRun,
  owner,
  SRC,
  sleep,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

type Diag = {
  kind: string;
  deploy: boolean;
  correlationId: string | null;
  code: string;
  cause: string;
  cpuMs: number | null;
  admitMs: number | null;
  holdMs: number | null;
  runMs: number | null;
  totalMs: number;
  child: { wallMs: number; cold: boolean } | null;
  end: { category: string; detail: string; errorName?: string; textChars: number } | null;
  refusal: string | null;
  rejection: {
    category: string;
    detail: string;
    errorName?: string;
    remote?: boolean;
    retryable?: boolean;
    overloaded?: boolean;
    durableObjectReset?: boolean;
    textChars: number;
  } | null;
};
const SECRET = "EXECUTOR-OR-CHILD-SECRET";
const opts = () => ({ deadlineMs: 5000 });

async function rig(b: Behaviour = {}, extra: Record<string, unknown> = {}) {
  const seen: Diag[] = [];
  const r = await mk(b, { diagnostics: (d: Diag) => seen.push(d), ...extra });
  return { ...r, seen };
}
const childEnd = (end: unknown, child: unknown = { wallMs: 1800, cold: true }) => ({
  kind: "error",
  code: "host-error",
  message: "executor child failed",
  end,
  child,
});

test("diagnostics are off by default: no frame asks for them and a call's outcome is the same", async () => {
  const { driver, fake } = await mk({
    run: () => childEnd({ category: "cpu-limit", textChars: 3 }),
  });
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(!o.ok && o.error.code === "host-error");
  assert.deepEqual(Object.keys(fake.sessions[0]?.runs[0]?.opts ?? {}).sort(), [
    "heapBytes",
    "log",
    "maxTicks",
    "token",
  ]);
});

test("a driver with diagnostics asks the executor for them, and the caller's outcome is unchanged", async () => {
  const plain = await mk({ run: () => childEnd({ category: "cpu-limit", textChars: 3 }) });
  const withDiag = await rig({ run: () => childEnd({ category: "cpu-limit", textChars: 3 }) });
  const a = await plain.driver.invoke(SRC, IN, opts());
  const b = await withDiag.driver.invoke(SRC, IN, opts());
  assert.deepEqual(b, a);
  assert.equal(withDiag.fake.sessions[0]?.runs[0]?.opts.diagnose, true);
  assert.equal(withDiag.seen.length, 1);
});

test("a diagnostics option that is not a function is refused at construction", async () => {
  await assert.rejects(
    mk({}, { diagnostics: "yes" }),
    /createWorkerdDriver: diagnostics must be a function/,
  );
});

test("a sink that throws or rejects touches no call", async () => {
  for (const sink of [
    () => {
      throw new Error(SECRET);
    },
    () => Promise.reject(new Error(SECRET)),
  ]) {
    const { driver } = await mk({}, { diagnostics: sink });
    assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  }
});

test("an answered call records its cause, the CPU limit it sent, its times and the child's timing", async () => {
  const { driver, seen } = await rig({
    run: () => ({
      kind: "result",
      value: { ok: true, value: Uint8Array.of(7) },
      child: { wallMs: 41.6, cold: true },
    }),
  });
  const o = await driver.invoke(SRC, IN, { deadlineMs: 5000, correlationId: "c-1" });
  assert.equal(o.ok, true);
  const d = seen[0] as Diag;
  assert.equal(d.cause, "answered");
  assert.equal(d.code, "ok");
  assert.equal(d.kind, "js");
  assert.equal(d.deploy, false);
  assert.equal(d.correlationId, "c-1");
  assert.ok(Number.isInteger(d.cpuMs) && (d.cpuMs as number) >= 1 && (d.cpuMs as number) <= 5000);
  assert.deepEqual(d.child, { wallMs: 42, cold: true });
  assert.equal(d.end, null);
  for (const k of ["admitMs", "runMs", "totalMs"] as const)
    assert.ok(Number.isFinite(d[k]), k + " is not a number");
});

test("a validate is recorded as a deploy", async () => {
  const { driver, seen } = await rig({
    run: () => ({ kind: "result", value: { ok: true, value: new Uint8Array() } }),
  });
  await driver.validate(SRC, { tree: { token: "t-v" } });
  assert.equal(seen[0]?.deploy, true);
  assert.equal(seen[0]?.kind, "js");
});

for (const [category, errorName] of [
  ["cpu-limit", undefined],
  ["startup-limit", undefined],
  ["wall-time", undefined],
  ["exception", "TypeError"],
  ["memory-limit", undefined],
  ["other", undefined],
] as const)
  test(
    "a child that ended as " +
      category +
      " is recorded with the front's own sentence, never the executor's text",
    async () => {
      const { driver, seen } = await rig({
        run: () =>
          childEnd({
            category,
            detail: SECRET,
            errorName,
            textChars: 31,
            message: SECRET,
            stack: SECRET,
          }),
      });
      const o = await driver.invoke(SRC, IN, opts());
      assert.ok(!o.ok && o.error.code === "host-error", JSON.stringify(o));
      const d = seen[0] as Diag;
      assert.equal(d.cause, "child-ended");
      assert.equal(d.code, "host-error");
      assert.equal(d.end?.category, category);
      assert.equal(d.end?.errorName, errorName);
      assert.equal(d.end?.textChars, 31);
      assert.ok(!JSON.stringify(d).includes(SECRET), "the executor's text reached the record");
      assert.ok(!JSON.stringify(o).includes(SECRET), "the executor's text reached the caller");
      assert.deepEqual(d.child, { wallMs: 1800, cold: true });
    },
  );

test("an end off the vocabulary is dropped, and so are a name and a number the front does not accept", async () => {
  const { driver, seen } = await rig({
    run: () => childEnd({ category: "../etc/passwd", detail: SECRET }, { wallMs: "slow", cold: 1 }),
  });
  await driver.invoke(SRC, IN, opts());
  const d = seen[0] as Diag;
  assert.equal(d.cause, "child-ended");
  assert.equal(d.end, null);
  assert.equal(d.child, null);
  const named = await rig({
    run: () => childEnd({ category: "exception", errorName: SECRET, textChars: -4 }),
  });
  await named.driver.invoke(SRC, IN, opts());
  assert.equal(named.seen[0]?.end?.errorName, undefined);
  assert.equal(named.seen[0]?.end?.textChars, 0);
});

test("a run that rejects is its own cause, apart from a child that ended", async () => {
  const { driver, seen } = await rig({
    run: () => {
      throw new Error(SECRET);
    },
  });
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(!o.ok && o.error.code === "host-error");
  assert.equal(seen[0]?.cause, "run-rejected");
  assert.ok(!JSON.stringify(seen).includes(SECRET));
});

test("an executor refusal after admission carries its fixed reason, and an unknown reason is dropped", async () => {
  for (const reason of ["backing-off", "queue-full", "quarantine-cap"]) {
    const { driver, seen } = await rig({
      run: () => ({ kind: "error", code: "unavailable", message: SECRET, reason }),
    });
    const o = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
    assert.equal(seen[0]?.cause, "executor-refused");
    assert.equal(seen[0]?.refusal, reason);
    assert.equal(seen[0]?.code, "unavailable");
  }
  const odd = await rig({
    run: () => ({ kind: "error", code: "unavailable", message: SECRET, reason: SECRET }),
  });
  await odd.driver.invoke(SRC, IN, opts());
  assert.equal(odd.seen[0]?.cause, "executor-refused");
  assert.equal(odd.seen[0]?.refusal, null);
});

for (const name of [
  "cause",
  "cpuMs",
  "admitMs",
  "holdMs",
  "runMs",
  "child",
  "end",
  "refusal",
] as const)
  test(`own record: a call that ends before admission records no inherited ${name}`, async () => {
    const { driver, seen } = await rig({ tryAdmit: () => new Promise(() => {}) });
    const o = await pollutedAsync(name, "evil", () =>
      driver.invoke(SRC, IN, { ...opts(), deadlineMs: 50 }),
    );
    assert.equal(o.ok, false, JSON.stringify(o));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.cause, "front-ended");
    assert.ok(!JSON.stringify(seen).includes("evil"), JSON.stringify(seen));
  });

// ---- #622: each way a deploy can answer 503 names its cause ----

const BACKOFF = { status: "unavailable", reason: "backoff", message: SECRET };
const causeOf = async (b: Behaviour, extra: Record<string, unknown> = {}) => {
  const { driver, seen } = await rig(b, extra);
  const o = await driver.validate(SRC, { tree: { token: "t-" + Math.random() } });
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  assert.ok(!JSON.stringify(o).includes(SECRET));
  const d = seen[0] as Diag;
  assert.equal(seen.length, 1);
  assert.equal(d.deploy, true);
  assert.equal(d.code, "unavailable");
  return d.cause;
};
const budgetOf = async (lease: NonNullable<BudgetBehaviour["lease"]>) => {
  const bud = fakeBudgetNamespace({ lease });
  return causeOf({}, { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } });
};
const spent = () => ({
  status: "spent",
  leftMs: 100,
  day: new Date().toISOString().slice(0, 10),
  endsAt: Date.now() + 3_600_000,
});

test("every cause of an unavailable deploy answers with a different cause", async () => {
  const causes: Record<string, string> = {
    "every slot backing off": await causeOf({ tryAdmit: () => BACKOFF }),
    "the queued admit backing off": await causeOf({ tryAdmit: () => BUSY, admit: () => BACKOFF }),
    "the queue full": await causeOf({
      tryAdmit: () => BUSY,
      admit: () => ({ status: "unavailable", message: SECRET, reason: "queue-full" }),
    }),
    "the queued admit aborted": await causeOf({
      tryAdmit: () => BUSY,
      admit: () => ({ status: "unavailable", message: SECRET, reason: "aborted" }),
    }),
    "an executor that cannot start": await causeOf({
      tryAdmit: () => ({ status: "unavailable", message: SECRET }),
    }),
    "a wire mismatch": await causeOf({
      tryAdmit: () => ({ status: "unavailable", message: SECRET, reason: "wire-mismatch" }),
    }),
    "an executor that cannot be reached": await causeOf({
      tryAdmit: () => {
        throw new Error(SECRET);
      },
    }),
    "an answer that is not an answer": await causeOf({ tryAdmit: () => "nonsense" }),
    "a run the executor refused": await causeOf({
      run: () => ({ kind: "error", code: "unavailable", message: SECRET, reason: "backing-off" }),
    }),
    "a spent day": await budgetOf(spent),
    "an unreachable budget": await budgetOf(() => {
      throw new Error(SECRET);
    }),
    "a budget wire mismatch": await budgetOf(() => ({
      status: "unavailable",
      reason: "wire-mismatch",
    })),
  };
  assert.deepEqual(causes, {
    "every slot backing off": "all-backing-off",
    "the queued admit backing off": "queued-backoff",
    "the queue full": "admit-queue-full",
    "the queued admit aborted": "admit-aborted",
    "an executor that cannot start": "admit-unavailable",
    "a wire mismatch": "admit-wire-mismatch",
    "an executor that cannot be reached": "admit-rpc-failed",
    "an answer that is not an answer": "admit-bad-answer",
    "a run the executor refused": "executor-refused",
    "a spent day": "budget-spent",
    "an unreachable budget": "budget-unreachable",
    "a budget wire mismatch": "budget-wire-mismatch",
  });
  // A hold the ledger refuses for a reason of its own (a need it cannot price) is neither "unreachable" nor a known one.
  const all: Record<string, string> = { ...causes };
  for (const [reason, cause] of [
    ["bad-need", "budget-bad-need"],
    ["something-new", "budget-refused"],
  ] as const) {
    assert.equal(budgetCause(reason), cause);
    assert.ok(!Object.values(causes).includes(cause));
    all[reason] = cause;
  }
  assert.equal(new Set(Object.values(all)).size, Object.keys(all).length);
});

test("an entry check that already knows the day is spent records its cause before any executor call", async () => {
  const bud = fakeBudgetNamespace({ lease: spent });
  const { driver, seen, fake } = await rig(
    {},
    { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } },
  );
  await driver.invoke(SRC, IN, opts());
  await driver.invoke(SRC, IN, opts());
  assert.deepEqual(
    seen.map((d) => d.cause),
    ["budget-spent", "budget-spent"],
  );
  assert.equal(seen[1]?.totalMs, 0);
  assert.equal(fake.ops("tryAdmit").length, 1, "the second call reached the executor");
  assert.ok(fake.sessions.every((s) => s.runs.length === 0));
});

// ---- #621, change B: why the run RPC itself rejected ----
// The executor never answered, so the reason is all there is. Memory resets are suspected, not confirmed.

const rejecting = (e: unknown): Behaviour => ({
  run: () => {
    throw e;
  },
});
async function rejected(e: unknown) {
  let runs = 0;
  const { driver, seen } = await rig({
    run: () => {
      runs++;
      throw e;
    },
  });
  const o = await driver.invoke(SRC, IN, opts());
  assert.equal(runs, 1, "the rejecting run was never reached");
  assert.equal(seen.length, 1);
  const d = seen[0] as Diag;
  assert.equal(d.cause, "run-rejected");
  assert.equal(d.end, null, "end is the executor's report, and there is none");
  assert.ok(d.rejection, "the record says nothing about why the run rejected");
  return { o, d, r: d.rejection };
}
const err = (message: string, more: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), more);

// Messages that name two categories pin the order: the earlier one wins. The patterns are substrings, as the platform
// also writes exceededMemory and exceededCpu.
const CASES: [category: string, what: string, error: unknown][] = [
  ["memory-limit", "a memory reset", err("Isolate exceeded its MEMORY limit and was reset.")],
  ["memory-limit", "memory before cpu", err("cpu and memory")],
  ["cpu-limit", "a CPU reset", err("Object exceeded its CPU time limit and was reset.")],
  ["cpu-limit", "cpu before a code update", err("cpu: code was updated")],
  ["memory-limit", "exceededMemory", err("exceededMemory")],
  ["cpu-limit", "exceededCpu", err("exceededCpu")],
  ["code-updated", "a new deploy", err("Durable Object reset because its code was updated.")],
  ["code-updated", "a code update before overloaded", err("code was updated; overloaded")],
  ["overloaded", "the overloaded flag", err("Network connection lost.", { overloaded: true })],
  ["overloaded", "the word", err("Durable Object is overloaded; connection queued.")],
  [
    "wall-time",
    "an event that ran too long, before the disconnect it names",
    err("Actor exceeded event execution time and was disconnected."),
  ],
  ["wall-time", "a timeout, before the connection it names", err("connection timed out")],
  ["overloaded", "overloaded before a timeout", err("overloaded: request timed out")],
  ["connection-lost", "a lost connection", err("Network connection lost.")],
  ["connection-lost", "a disconnect", err("peer disconnected")],
  ["connection-lost", "a connection before a reset", err("connection reset")],
  ["connection-lost", "a false overloaded flag", err("connection", { overloaded: false })],
  ["reset", "a reset", err("the object was reset")],
  ["reset", "a broken object", err("broken.inputGateBroken")],
  ["reset", "the reset flag alone", err("internal fault", { durableObjectReset: true })],
  ["reset", "the reset flag on a non-Error", { message: "x", durableObjectReset: true }],
  [
    "connection-lost",
    "a connection before the reset flag",
    err("connection", { durableObjectReset: true }),
  ],
  ["exception", "a false reset flag", err("internal fault", { durableObjectReset: false })],
  ["exception", "a reset flag that is no boolean", err("x", { durableObjectReset: "true" })],
  ["exception", "an Error the vocabulary misses", err("internal fault")],
  ["other", "not an Error", { message: "internal fault" }],
];
for (const [category, what, error] of CASES)
  test(`a rejected run is recorded as ${category}: ${what}`, async () => {
    const { r } = await rejected(error);
    assert.equal(r.category, category);
  });

test("each category has one fixed sentence of its own", async () => {
  const details = new Map<string, Set<string>>();
  for (const [category, , error] of CASES) {
    const { r } = await rejected(error);
    assert.ok(typeof r.detail === "string" && r.detail.length > 0, category);
    details.set(category, (details.get(category) ?? new Set()).add(r.detail));
  }
  for (const [category, set] of details) assert.equal(set.size, 1, `${category} varies`);
  assert.equal(new Set([...details.values()].map((s) => [...s][0])).size, details.size);
});

// A match says what the text names, not what happened: the sentence must not claim a cause.
test("a matched category's sentence says what the error names, never why", async () => {
  for (const [category, what, error] of CASES) {
    if (category === "exception" || category === "other") continue;
    const { r } = await rejected(error);
    assert.ok(
      r.detail.startsWith("the run call rejected with an error that names "),
      `${what}: ${r.detail}`,
    );
    assert.ok(!r.detail.includes("because"), r.detail);
  }
});

test("nothing of the error's text reaches the record or the caller", async () => {
  const e = err(`${SECRET} memory ${SECRET}`, {
    name: SECRET,
    stack: SECRET,
    cause: SECRET,
    code: SECRET,
    remote: SECRET,
  });
  const { o, d, r } = await rejected(e);
  assert.equal(r.category, "memory-limit");
  assert.equal(r.textChars, e.message.length);
  assert.ok(!JSON.stringify(d).includes(SECRET), "the error's text reached the record");
  assert.ok(!JSON.stringify(o).includes(SECRET), "the error's text reached the caller");
  const allowed = [
    "category",
    "detail",
    "errorName",
    "remote",
    "retryable",
    "overloaded",
    "durableObjectReset",
    "textChars",
  ];
  assert.deepEqual(
    Object.keys(r).filter((k) => !allowed.includes(k)),
    [],
  );
  assert.ok(!("errorName" in r), "a name off the list was recorded");
});

test("a rejection keeps the language's own error name, and caps the message length", async () => {
  const { r } = await rejected(new TypeError("x".repeat(50_000)));
  assert.equal(r.errorName, "TypeError");
  assert.equal(r.textChars, 10_000);
});

test("the platform's flags are recorded only when they are booleans", async () => {
  const flags = ["remote", "retryable", "overloaded", "durableObjectReset"] as const;
  for (const v of [true, false]) {
    const { r } = await rejected(err("x", Object.fromEntries(flags.map((k) => [k, v]))));
    for (const k of flags) assert.equal(r[k], v, k);
  }
  for (const v of ["true", 1, null, {}, undefined]) {
    const { r } = await rejected(err("x", Object.fromEntries(flags.map((k) => [k, v]))));
    for (const k of flags) assert.ok(!(k in r), `${k} = ${String(v)} was recorded`);
  }
});

const boom = () => {
  throw new Error(SECRET);
};
function throwingGetters() {
  const e = new Error("x");
  for (const k of ["message", "name", "remote", "retryable", "overloaded", "durableObjectReset"])
    Object.defineProperty(e, k, { get: boom });
  return e;
}
const HOSTILE: [string, () => unknown][] = [
  ["throwing getters", throwingGetters],
  [
    "a Proxy whose traps throw",
    () =>
      new Proxy(new Error("x"), {
        get: boom,
        has: boom,
        getPrototypeOf: boom,
        getOwnPropertyDescriptor: boom,
        ownKeys: boom,
      }),
  ],
  [
    "a revoked Proxy",
    () => {
      const p = Proxy.revocable(new Error("x"), {});
      p.revoke();
      return p.proxy;
    },
  ],
  ["null", () => null],
  ["undefined", () => undefined],
  ["a string", () => `${SECRET} memory`],
  ["a symbol", () => Symbol(SECRET)],
];
const hostError = async () => (await mk(rejecting(new Error("x")))).driver.invoke(SRC, IN, opts());

for (const [what, make] of HOSTILE)
  test(`a hostile rejection (${what}) is recorded and leaves the call's outcome alone`, async () => {
    const { o, d, r } = await rejected(make());
    assert.deepEqual(o, await hostError());
    assert.ok(
      CASES.some(([c]) => c === r.category),
      r.category,
    );
    assert.ok(!JSON.stringify(d).includes(SECRET));
  });

for (const [what, make] of HOSTILE)
  test(`guard: a hostile rejection (${what}) without the option is a plain host-error`, async () => {
    const { driver } = await mk(rejecting(make()));
    const o = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(o, "host-error"), JSON.stringify(o));
    assert.ok(!JSON.stringify(o).includes(SECRET));
  });

test("guard: without the option the rejection is never read", async () => {
  let reads = 0;
  const e = new Proxy(new Error("x"), {
    get(t, k) {
      // The promise machinery's look for "then" is not the front reading the error.
      if (k !== "then") reads++;
      return Reflect.get(t, k);
    },
  });
  const { driver } = await mk(rejecting(e));
  assert.ok(isErr(await driver.invoke(SRC, IN, opts()), "host-error"));
  assert.equal(reads, 0);
});

test("a run that throws synchronously is recorded the same way", async () => {
  let runs = 0;
  const session = {
    run() {
      runs++;
      throw err("Network connection lost.", { retryable: true });
    },
    cancel() {},
    release() {},
  };
  const seen: Diag[] = [];
  const { driver } = await mk(
    {},
    {
      diagnostics: (d: Diag) => seen.push(d),
      executor: {
        idFromName: (name: string) => name,
        get: () => ({ tryAdmit: async () => ({ status: "admitted", session }) }),
      },
    },
  );
  assert.ok(isErr(await driver.invoke(SRC, IN, opts()), "host-error"));
  assert.equal(runs, 1, "the throwing run was never reached");
  assert.equal(seen[0]?.cause, "run-rejected");
  assert.equal(seen[0]?.rejection?.category, "connection-lost");
  assert.equal(seen[0]?.rejection?.retryable, true);
});

test("every other cause records rejection: null", async () => {
  const calls: [cause: string, b: Behaviour, extra?: Record<string, unknown>][] = [
    ["answered", { run: () => okRun() }],
    ["child-ended", { run: () => childEnd({ category: "memory-limit", textChars: 3 }) }],
    ["executor-refused", { run: () => ({ kind: "error", code: "unavailable", message: SECRET }) }],
    ["all-backing-off", { tryAdmit: () => BACKOFF }],
    [
      "admit-rpc-failed",
      {
        tryAdmit: () => {
          throw new Error("memory");
        },
      },
    ],
    [
      "budget-spent",
      {},
      {
        budget: {
          childSecondsPerDay: 10_000,
          namespace: fakeBudgetNamespace({ lease: spent }).ns,
        },
      },
    ],
    ["front-ended", { tryAdmit: () => new Promise(() => {}) }],
  ];
  for (const [cause, b, extra] of calls) {
    const { driver, seen } = await rig(b, extra);
    // The second budget call is refused at entry, which builds its record on a separate path.
    for (let i = 0; i < (cause === "budget-spent" ? 2 : 1); i++)
      await driver.invoke(SRC, IN, { deadlineMs: cause === "front-ended" ? 50 : 5000 });
    assert.ok(seen.length > 0, cause);
    for (const d of seen) {
      assert.equal(d.cause, cause);
      assert.ok(Object.hasOwn(d, "rejection"), `${cause}: the record has no rejection field`);
      assert.equal(d.rejection, null, cause);
    }
  }
});

// The clocks are frozen so the charge is exact (the arithmetic of workerd-front-budget.test.ts).
test("guard: with diagnostics, a hostile rejection is still charged cpuMs + 3,000", async () => {
  let now = 1_000_000;
  const clock = mock.method(performance, "now", () => now);
  try {
    const bud = fakeBudgetNamespace();
    let runs = 0;
    const { driver } = await rig(
      {
        tryAdmit: () => {
          now += 500;
          return GRANT;
        },
        run: () => {
          if (runs++ === 0) throw throwingGetters();
          return okRun();
        },
      },
      { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } },
    );
    assert.equal((await driver.invoke(SRC, IN, { deadlineMs: 2000 })).ok, false);
    assert.equal((await driver.invoke(SRC, IN, { deadlineMs: 7501 })).ok, true);
    assert.equal(bud.leases.length, 2);
    assert.equal(bud.leases[1]?.needMs, 1);
  } finally {
    clock.mock.restore();
  }
});

test("a record's times start and end where each phase does", async () => {
  let now = 1_000_000;
  const admitted = deferred<void>();
  const bud = fakeBudgetNamespace({
    lease: async (req) => {
      await admitted.promise;
      await sleep(20);
      now += 200;
      return grantAsked(req);
    },
  });
  const { driver, seen } = await rig(
    {
      tryAdmit: () => {
        now += 500;
        admitted.resolve();
        return GRANT;
      },
      run: () => {
        now += 300;
        return okRun();
      },
    },
    { budget: { childSecondsPerDay: 10_000, namespace: bud.ns } },
  );
  const clock = mock.method(performance, "now", () => now);
  try {
    assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  } finally {
    clock.mock.restore();
  }
  const d = seen[0] as Diag;
  assert.deepEqual([d.admitMs, d.holdMs, d.cpuMs, d.runMs, d.totalMs], [500, 200, 4300, 300, 1000]);
});

test("a nested frame waiting on its root's admission records why that failed", async () => {
  const answer = deferred();
  const { raw, seen, fake } = await rig({ tryAdmit: () => answer.promise });
  const root = owner(raw);
  const child = nest(raw);
  await until(() => fake.ops("tryAdmit").length === 1, "the root to ask for a slot");
  answer.resolve({ status: "unavailable", reason: "queue-full", message: SECRET });
  assert.ok(isErr(await root, "unavailable"));
  assert.ok(isErr(await child, "unavailable"));
  assert.deepEqual(
    seen.map((d) => d.cause),
    ["admit-queue-full", "admit-queue-full"],
  );
});

// ---- #1074: what a driver does with the option on and off ----
// Each case runs once with a sink and once without on a fixed clock, then makes one more call that asks for more time
// than the first lease left, so that lease shows what the case was charged.

type Rigged = Awaited<ReturnType<typeof mk>>;
type Case = {
  behaviour: Behaviour;
  lease?: BudgetBehaviour["lease"];
  /** Runs the case's calls and answers their outcomes. */
  calls?: (r: Rigged) => Promise<unknown[]>;
  causes: string[];
  /** The clock reads the record alone needs: start and end, admission, hold, and the run's two. */
  clockReads: number;
  /** The run calls that reached a session, the last call's not counted. */
  runs: number;
};
const one = async ({ driver }: Rigged) => [
  await driver.invoke(SRC, IN, { deadlineMs: 2000, correlationId: "c-1" }),
];
const cancelled =
  (ready: (r: Rigged) => boolean) =>
  async (r: Rigged): Promise<unknown[]> => {
    const ac = new AbortController();
    const p = r.driver.invoke(SRC, IN, { deadlineMs: 2000, signal: ac.signal });
    await until(() => ready(r), "the call to reach the point where it is cancelled");
    ac.abort();
    return [await p];
  };
const firstRun = (first: () => unknown): Behaviour => {
  let n = 0;
  return { run: () => (n++ === 0 ? first() : okRun()) };
};
const refusal = (reason: string) => ({
  kind: "error",
  code: "unavailable",
  message: SECRET,
  reason,
});

const ON_OFF: Record<string, () => Case> = {
  "an answered call": () => ({
    behaviour: {},
    causes: ["answered"],
    clockReads: 6,
    runs: 1,
  }),
  "an answered validate": () => ({
    behaviour: {},
    calls: async ({ driver }) => [await driver.validate(SRC, { tree: { token: "t-v" } })],
    causes: ["answered"],
    clockReads: 6,
    runs: 1,
  }),
  "an answered compile": () => ({
    behaviour: {},
    calls: async ({ driver }) => [
      await driver.wasmVerbs.compile(IN, { recompile: false, tree: { token: "t-c" } }),
    ],
    causes: ["answered"],
    clockReads: 6,
    runs: 1,
  }),
  "an answered wasm call": () => ({
    behaviour: {},
    calls: async ({ driver }) => [await driver.wasmVerbs.invoke(IN, IN, wasmCall())],
    causes: ["answered"],
    clockReads: 6,
    runs: 1,
  }),
  "a call whose child ended": () => ({
    behaviour: firstRun(() => childEnd({ category: "cpu-limit", textChars: 3 })),
    causes: ["child-ended"],
    clockReads: 6,
    runs: 1,
  }),
  "a run the executor refused": () => ({
    behaviour: firstRun(() => refusal("queue-full")),
    causes: ["executor-refused"],
    clockReads: 6,
    runs: 1,
  }),
  "a run refused for a damaged bundle": () => ({
    behaviour: firstRun(() => refusal("bundle-refused")),
    causes: ["executor-refused"],
    clockReads: 6,
    runs: 1,
  }),
  "a run that rejected": () => ({
    behaviour: firstRun(() => {
      throw new Error(SECRET);
    }),
    causes: ["run-rejected"],
    clockReads: 6,
    runs: 1,
  }),
  "a call refused at admission": () => ({
    behaviour: {
      tryAdmit: (_slot, _arg, n) =>
        n === 0 ? { status: "unavailable", reason: "queue-full", message: SECRET } : GRANT,
    },
    causes: ["admit-queue-full"],
    clockReads: 3,
    runs: 0,
  }),
  "a call refused by its hold, then one refused at entry": () => ({
    behaviour: { tryAdmit: () => new Promise(() => {}) },
    lease: spent,
    calls: async (r) => [...(await one(r)), ...(await one(r))],
    causes: ["budget-spent", "budget-spent"],
    clockReads: 3,
    runs: 0,
  }),
  "a call cancelled while its run is out": () => ({
    behaviour: firstRun(() => new Promise(() => {})),
    calls: cancelled((r) => r.fake.sessions[0]?.runs.length === 1),
    causes: ["front-ended"],
    clockReads: 5,
    runs: 1,
  }),
  "a call cancelled while it waits for admission": () => ({
    behaviour: {
      tryAdmit: (_slot, _arg, n) => (n === 0 ? new Promise(() => {}) : GRANT),
    },
    calls: cancelled((r) => r.fake.ops("tryAdmit").length === 1),
    causes: ["front-ended"],
    clockReads: 3,
    runs: 0,
  }),
};

// The fixed clock also stops until(), so the runner's own limit ends a case that hangs.
for (const [what, make] of Object.entries(ON_OFF))
  test(`${what} is the same with diagnostics on and off, and off reads no clock for a record`, {
    timeout: 20_000,
  }, async () => {
    const play = async (on: boolean) => {
      const c = make();
      const bud = fakeBudgetNamespace(c.lease === undefined ? {} : { lease: c.lease });
      const records: Diag[] = [];
      const r = await mk(c.behaviour, {
        budget: { childSecondsPerDay: 10_000, namespace: bud.ns },
        // One slot each, so both drivers ask the same one.
        slots: { identified: 1, anonymous: 1 },
        ...(on ? { diagnostics: (d: Diag) => records.push(d) } : {}),
      });
      let reads = 0;
      // Every read counts: the fakes, the deadline, the ledger and the events read as often with the option as without.
      const clock = mock.method(performance, "now", () => {
        reads++;
        return 1_000_000;
      });
      const wall = Date.now();
      const day = mock.method(Date, "now", () => wall - (wall % 86_400_000) + 3_600_000);
      let outcomes: unknown[];
      let clockReads: number;
      try {
        outcomes = await (c.calls ?? one)(r);
        // The last clock read of a call may come a microtask after its outcome.
        await new Promise<void>((done) => setImmediate(done));
        clockReads = reads;
        outcomes.push(await r.driver.invoke(SRC, IN, { deadlineMs: 60_000 }));
        await new Promise<void>((done) => setImmediate(done));
      } finally {
        clock.mock.restore();
        day.mock.restore();
      }
      await r.driver.close();
      return {
        c,
        records,
        clockReads,
        seen: {
          outcomes,
          sessions: r.fake.sessions.map((s) => ({
            ...s,
            runs: s.runs.map(({ frame, cpuMs, kind, opts: { diagnose: _, ...sent } }) => ({
              frame,
              cpuMs,
              kind,
              opts: sent,
            })),
          })),
          ops: r.fake.log.map(({ op, slot }) => ({ op, slot })),
          asked: bud.leases,
          given: bud.gives.map((g) => g.ms),
          events: r.events,
        },
      };
    };
    const on = await play(true);
    const off = await play(false);
    assert.deepEqual(off.seen, on.seen);
    assert.deepEqual(
      on.records.slice(0, on.c.causes.length).map((d) => d.cause),
      on.c.causes,
    );
    assert.equal(off.records.length, 0);
    const lastRan = on.c.lease === undefined ? 1 : 0;
    assert.equal(
      on.seen.sessions.flatMap((s) => s.runs).length,
      on.c.runs + lastRan,
      "the case did not take the path it names",
    );
    assert.equal(on.clockReads - off.clockReads, on.c.clockReads);
  });

test("workerd child timing reads own fields once and propagates getter failures", () => {
  let reads = 0;
  const timing = {
    get wallMs() {
      reads++;
      return 2.6;
    },
    cold: false,
  };
  for (const raw of [null, {}, Object.create(timing), Object.assign([], { wallMs: 1, cold: true })])
    assert.equal(readChild(raw), undefined);
  assert.equal(reads, 0);
  const proxy = new Proxy(timing, {
    get(target, key) {
      return key === "cold" ? true : Reflect.get(target, key);
    },
  });
  assert.deepEqual(readChild(proxy), { wallMs: 3, cold: true });
  assert.equal(reads, 1);
  const failure = new Error("wallMs");
  const broken = {
    get wallMs() {
      throw failure;
    },
  };
  assert.throws(
    () => readChild(broken),
    (e) => e === failure,
  );
});
