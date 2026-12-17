// The fault hook of ADR 0023 section 2: checks that need a driver to fail on purpose. A driver author implements MakeFaulty,
// which builds a driver that makes one named fault happen, and runs runFaultChecks against it. Internal until slice 9
// exports it: ./contract's closure does not reach this file, because a new check can fail a driver that passed.
//
// A MakeFaulty that cannot make a fault throws the error notApplicable(reason) returns, and that check reports
// not-applicable. Any other throw fails the check.
import {
  BACKSTOP_SLACK_MS,
  CLOSE_BACKSTOP_MS,
  closeQuietly,
  concurrencyOf,
  EMPTY,
  GRACE_MS,
  isDriver,
  isHostError,
  isObj,
  isOk,
  MAKE_BACKSTOP_MS,
  message,
  observe,
  show,
  sleep,
  view,
} from "./checks.ts";
import type {
  CheckResult,
  ContractCheck,
  ContractDriver,
  ContractOptions,
  ContractReport,
} from "./index.ts";

export type ContractFault =
  | { kind: "exit-in-run" } // the next call's executor ends mid-run, no import served
  | { kind: "exit-in-import" } // ... ends while its first import is outstanding
  | { kind: "fail-starts"; count: number } // the next count starts fail before ready
  | { kind: "late-end"; ms: number } // an asked end is observed ms later
  | { kind: "breach" }; // the next call's executor sends a message the protocol forbids

/** Builds a driver in which the fault will happen. Throw notApplicable(reason) when the driver cannot make it. */
export type MakeFaulty = (fault: ContractFault) => ContractDriver | Promise<ContractDriver>;

const NOT_APPLICABLE = "not-applicable";
/** The error a MakeFaulty throws for a fault its driver cannot make. */
export function notApplicable(reason: string): Error {
  return Object.assign(new Error(reason), { code: NOT_APPLICABLE });
}
const isNotApplicable = (e: unknown) => isObj(e) && e.code === NOT_APPLICABLE;

const R_IMPORTS = "§composition rule 3, no import after the call settled";
const R_SLOTS = "§isolation between calls; §limits, one executor's end touches no other call";
const R_END = "§limits wall clock, a slot is held until its end is observed";
const R_START = "§limits, a refused call has run nothing and says when to retry";

const LATE_END_MS = 1_500;
const SLACK_MS = 50; // the clocks of two calls are read at different points
const SILENCE_MS = 1_000; // how long a settled call is watched for a stray import
const IMPORT_MS = 300; // how long a test import takes, so its reply can arrive late
const BUSY = "var t = Date.now(); while (Date.now() - t < 20) {} ";
const LOOP = "function invoke(input) { for (;;) {} }";
const LOOP_COMPOSE = `function invoke(input) { for (;;) { compose('v', ''); ${BUSY}} }`;
const COMPOSE = "function invoke(input) { return compose('v', ''); }";
const SLOW =
  "function invoke(input) { var t = Date.now(); while (Date.now() - t < 1500) {} return 'b'; }";

type Verdict = { ok: true; note: string } | { ok: false; observed: unknown };
const pass = (note: string): Verdict => ({ ok: true, note });
const fail = (observed: unknown): Verdict => ({ ok: false, observed });

type Ctx = { driver: ContractDriver; concurrency: number };
type Spec = {
  id: string;
  promises: readonly (1 | 2 | 3 | 4 | 5)[];
  rule: string;
  title: string;
  fault: ContractFault;
  // A reason the fault cannot be driven at this concurrency.
  skip?(concurrency: number): string | undefined;
  body(c: Ctx): Promise<Verdict>;
};

const settleBackstop = (deadlineMs: number) => deadlineMs + BACKSTOP_SLACK_MS;

// One call whose executor is made to fail while a compose import is outstanding or before it: the call settles
// host-error, and a settled call is silent, so no import is dispatched after it (promise 3).
async function failsOnce(c: Ctx, source: string, needsImport: boolean): Promise<Verdict> {
  let dispatched = 0;
  const deadlineMs = 10_000; // a cold load counts against it; the fault ends the call long before
  const s = await observe(
    () =>
      c.driver.invoke(source, EMPTY, {
        deadlineMs,
        imports: {
          compose: {
            invoke: async () => {
              dispatched++;
              await sleep(IMPORT_MS); // the reply comes due after the executor is gone
              return EMPTY;
            },
          },
        },
      }),
    settleBackstop(deadlineMs),
  );
  const atSettle = dispatched;
  if (!(s.kind === "value" && isHostError(s.value))) return fail({ call: view(s) });
  await sleep(SILENCE_MS);
  if (dispatched !== atSettle) {
    return fail({
      importsAtSettle: atSettle,
      importsAfterSettle: dispatched,
      waitedMs: SILENCE_MS,
    });
  }
  if (needsImport && atSettle === 0) {
    return fail({ note: "the executor ended before its first import was dispatched" });
  }
  return pass(`host-error, ${atSettle} imports before the settle, none after`);
}

// Two calls at once: the executor that fails takes one of them, and the other, on another executor, completes.
async function otherCallCompletes(c: Ctx): Promise<Verdict> {
  const deadlineMs = 10_000;
  const seen = await Promise.all(
    [0, 1].map(() =>
      observe(() => c.driver.invoke(SLOW, EMPTY, { deadlineMs }), settleBackstop(deadlineMs)),
    ),
  );
  const good = seen.filter((s) => s.kind === "value" && isOk(s.value));
  if (seen.some((s) => s.kind === "hung") || good.length === 0)
    return fail({ calls: seen.map(view) });
  if (good.length === seen.length)
    return fail({ note: "no call failed, so the fault was not made" });
  return pass("one call ended with the executor, the other completed");
}

// The first call ends its executor at its deadline, with the end observed ms late. The next call must not reach an
// executor before that, and its first import shows when it did.
async function lateEnd(c: Ctx): Promise<Verdict> {
  const first = await observe(
    () => c.driver.invoke(LOOP, EMPTY, { deadlineMs: 500 }),
    settleBackstop(500),
  );
  const settledAt = first.end;
  const deadlineMs = 5_000;
  let firstImportAt: number | undefined;
  const second = await observe(
    () =>
      c.driver.invoke(COMPOSE, EMPTY, {
        deadlineMs,
        imports: {
          compose: {
            invoke: () => {
              firstImportAt ??= performance.now();
              return EMPTY;
            },
          },
        },
      }),
    settleBackstop(deadlineMs),
  );
  if (second.kind === "hung") return fail({ secondCall: view(second) });
  if (firstImportAt !== undefined && firstImportAt < settledAt + LATE_END_MS - SLACK_MS) {
    return fail({
      firstCall: view(first),
      secondCallFirstImportAfterMs: Math.round(firstImportAt - settledAt),
      endObservedAfterMs: LATE_END_MS,
    });
  }
  return pass(
    firstImportAt === undefined
      ? "the next call reached no executor before the end was observed"
      : `the next call's first import came ${Math.round(firstImportAt - settledAt)} ms after the first call settled`,
  );
}

// A call posted to a start that fails ran nothing, and is refused with a time to retry; after that time a call runs.
async function failedStart(c: Ctx): Promise<Verdict> {
  let dispatched = 0;
  const deadlineMs = 5_000;
  const call = () =>
    observe(
      () =>
        c.driver.invoke(COMPOSE, EMPTY, {
          deadlineMs,
          imports: {
            compose: {
              invoke: () => {
                dispatched++;
                return EMPTY;
              },
            },
          },
        }),
      settleBackstop(deadlineMs),
    );
  const a = await call();
  const err =
    a.kind === "value" && isObj(a.value) ? (a.value as Record<string, unknown>).error : undefined;
  const retry = isObj(err) ? err.retryAfterMs : undefined;
  if (
    !(
      isObj(err) &&
      err.code === "unavailable" &&
      typeof retry === "number" &&
      retry > 0 &&
      dispatched === 0
    )
  ) {
    return fail({ failedStart: view(a), importsDispatched: dispatched });
  }
  await sleep(Math.min(retry, 30_000) + GRACE_MS / 2);
  const b = await call();
  if (!(b.kind === "value" && isOk(b.value))) return fail({ afterBackoff: view(b) });
  return pass(`unavailable with retryAfterMs ${Math.round(retry)}, then a call ran`);
}

const SPECS: readonly Spec[] = [
  {
    id: "f3-exit-in-import",
    promises: [3],
    rule: R_IMPORTS,
    title:
      "an executor that ends with an import outstanding settles the call host-error once and no import follows",
    fault: { kind: "exit-in-import" },
    body: (c) => failsOnce(c, LOOP_COMPOSE, true),
  },
  {
    id: "f4-exit-in-run",
    promises: [4],
    rule: R_SLOTS,
    title: "an executor that ends mid-run leaves a call on another executor to complete ok",
    fault: { kind: "exit-in-run" },
    skip: (n) => (n < 2 ? "the check needs two calls at once: concurrency is 1" : undefined),
    body: otherCallCompletes,
  },
  {
    id: "f5-late-end",
    promises: [5],
    rule: R_END,
    title: "a call's executor is not replaced before its end is observed",
    fault: { kind: "late-end", ms: LATE_END_MS },
    body: lateEnd,
  },
  {
    id: "f1-fail-starts",
    promises: [1],
    rule: R_START,
    title:
      "a call refused for a failed start is unavailable with retryAfterMs above 0 and nothing ran",
    fault: { kind: "fail-starts", count: 1 },
    body: failedStart,
  },
  {
    id: "f3-breach",
    promises: [3],
    rule: R_IMPORTS,
    title:
      "an executor that breaks the protocol settles the call host-error once and no import follows",
    fault: { kind: "breach" },
    body: (c) => failsOnce(c, LOOP_COMPOSE, false),
  },
];

/** A contract check whose driver is made for one fault. */
export type FaultCheck = Omit<ContractCheck, "run"> & {
  run(make: MakeFaulty, opts?: ContractOptions): Promise<CheckResult>;
};

function toCheck(spec: Spec): FaultCheck {
  const failure = (observed: unknown, ms: number): CheckResult => ({
    id: spec.id,
    status: "fail",
    message: `FAIL ${spec.id}: promise ${spec.promises.join(" and ")} (${spec.rule}): ${spec.title}; observed ${show(observed)} after ${Math.round(ms)} ms`,
    ms,
  });
  return {
    id: spec.id,
    promises: spec.promises,
    rule: spec.rule,
    title: spec.title,
    async run(make: MakeFaulty, opts?: ContractOptions): Promise<CheckResult> {
      const t0 = performance.now();
      const elapsed = () => performance.now() - t0;
      const na = (why: string): CheckResult => ({
        id: spec.id,
        status: "not-applicable",
        message: `N/A ${spec.id}: ${why}`,
        ms: elapsed(),
      });
      // Never rejects: whatever the driver or the make does, the host gets a result.
      let madeDriver: unknown;
      try {
        const concurrency = concurrencyOf(opts?.concurrency);
        if (typeof concurrency === "string") return failure({ options: concurrency }, 0);
        const why = spec.skip?.(concurrency);
        if (why) return na(why);
        let unsupported: string | undefined;
        const made = await observe(
          async () => {
            try {
              return await make(spec.fault);
            } catch (e) {
              if (isNotApplicable(e)) unsupported = message(e);
              throw e;
            }
          },
          MAKE_BACKSTOP_MS,
          closeQuietly,
        );
        if (unsupported !== undefined) return na(unsupported);
        if (made.kind !== "value") return failure({ make: view(made) }, elapsed());
        madeDriver = made.value;
        if (!isDriver(made.value)) {
          closeQuietly(made.value);
          return failure({ make: "returned something that is not a driver" }, elapsed());
        }
        const driver = made.value;
        let result: CheckResult;
        try {
          const v = await spec
            .body({ driver, concurrency })
            .catch((e: unknown): Verdict => fail({ threw: message(e) }));
          const ms = elapsed();
          result = v.ok
            ? { id: spec.id, status: "pass", message: `PASS ${spec.id}: ${v.note}`, ms }
            : failure(v.observed, ms);
        } finally {
          const closed = await observe(() => driver.close(), CLOSE_BACKSTOP_MS);
          if (closed.kind === "hung") result = failure({ close: view(closed) }, elapsed());
        }
        return result;
      } catch (e) {
        closeQuietly(madeDriver);
        return failure({ threw: message(e) }, elapsed());
      }
    },
  };
}

export const faultChecks: readonly FaultCheck[] = SPECS.map(toCheck);

/** Runs every fault check in list order, each against a driver made for its fault. Rejects only for a bad option. */
export async function runFaultChecks(
  make: MakeFaulty,
  opts?: { concurrency?: number },
): Promise<ContractReport> {
  const c = concurrencyOf(opts?.concurrency);
  if (typeof c === "string") throw new RangeError(c);
  const results: CheckResult[] = [];
  for (const check of faultChecks) {
    results.push(await check.run(make, opts));
  }
  return {
    ok:
      results.some((r) => r.status === "pass") &&
      results.every((r) => r.status === "pass" || r.status === "not-applicable"),
    results,
    lines: results.map((r) => r.message),
  };
}
