// The driver's `diagnostics` option (ADR 0026 sections 9 and 10; #621, #622): one record per call for a hosted test run, made of fixed
// words and numbers. It is off by default, nothing in it reaches a caller, and an executor's answer is read as hostile
// input: a category, a refusal or a number off the vocabulary is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetCause } from "../src/workerd/diagnostics.ts";
import { pollutedAsync } from "./pollute.ts";
import {
  type Behaviour,
  BUSY,
  type BudgetBehaviour,
  fakeBudgetNamespace,
  IN,
  isErr,
  mk,
  SRC,
} from "./workerd-front-helpers.ts";

type Diag = {
  kind: string;
  deploy: boolean;
  correlationId: string | null;
  code: string;
  cause: string;
  cpuMs: number | null;
  admitMs: number | null;
  runMs: number | null;
  totalMs: number;
  child: { wallMs: number; cold: boolean } | null;
  end: { category: string; detail: string; errorName?: string; textChars: number } | null;
  refusal: string | null;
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
