// The fault hook of ADR 0023 section 2: checks that need a driver to fail on purpose. A driver author implements MakeFaulty,
// which builds a driver that makes one named fault happen, and runs runFaultChecks against it. ./contract exports them;
// runContract does not run them, so they cannot change its report.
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

/** The fault that a MakeFaulty driver makes happen. */
export type ContractFault =
  /** The second call's executor ends mid-run, while the first call waits in an import. */
  | { kind: "exit-in-run" }
  /** The first call's executor ends while its first import is outstanding. One executor slot and no spare. */
  | { kind: "exit-in-import" }
  /** The next count executor starts fail before the executor is ready. One executor slot and no spare. */
  | { kind: "fail-starts"; count: number }
  /** The driver observes an end it asks for ms milliseconds late. One executor slot and no spare. */
  | { kind: "late-end"; ms: number }
  /** The next call's executor sends a message the protocol forbids. One executor slot and no spare. */
  | { kind: "breach" };

/** Builds a driver in which the fault will happen. Throw notApplicable(reason) when the driver cannot make it. */
export type MakeFaulty = (fault: ContractFault) => ContractDriver | Promise<ContractDriver>;

const NOT_APPLICABLE = "not-applicable";
/** The error a MakeFaulty throws for a fault its driver cannot make. */
export function notApplicable(reason: string): Error {
  return Object.assign(new Error(reason), { code: NOT_APPLICABLE });
}
const isNotApplicable = (e: unknown) => isObj(e) && e.code === NOT_APPLICABLE;

const enc = new TextEncoder();
const dec = new TextDecoder();
const outText = (o: unknown) =>
  isObj(o) && o.ok === true && o.value instanceof Uint8Array ? dec.decode(o.value) : undefined;
const isTimeout = (o: unknown) =>
  isObj(o) &&
  o.ok === false &&
  isObj(o.error) &&
  o.error.code === "timeout" &&
  o.error.minted === true;

const R_LIMIT = "§limits, no host call started after the limit takes effect; ADR 0023 promise 3";
const R_SLOTS = "§security, isolation between tenants; ADR 0023 promise 4";
const R_END = "ADR 0023 promise 5; the draft has no slot rule";
const R_START = "§errors unavailable, a later retry may succeed; ADR 0023 section 5";

const LATE_END_MS = 4_000; // past the 2 s a process pool's preset may take to lose a slot, so a pool that frees early shows
const SLACK_MS = 50; // the clocks of two calls are read at different points
const SILENCE_MS = 1_000; // how long a settled call is watched for a stray import
const FIRST_IMPORT_MS = 2_000; // the first call's reply comes due this long after its import
const SECOND_IMPORT_MS = 3_000; // the second call waits in its own import while that reply arrives
const START_BOUND_MS = 10_000; // an executor that is not up by then is a failed start (the pool's READY_MS)
const SECOND_BACKSTOP_MS = START_BOUND_MS + BACKSTOP_SLACK_MS; // the second call may wait out a start, then ends
const GATE_MS = SECOND_BACKSTOP_MS + 3_000; // past that, so a second call that settles never races the gate
const SECOND_DEADLINE_MS = SECOND_BACKSTOP_MS; // the second call ends long before it
const LATE_END_DEADLINE_MS = 5_000; // an executor's start counts against it; it ends the call only on a driver that ignores the abort
const FIRST_DEADLINE_MS = GATE_MS + SECOND_BACKSTOP_MS + 5_000; // the first call only waits in an import
// Guests that stop on their own: a driver that never ends a call leaves no runaway executor behind. The first compose
// result is the call's output, so a reply that reached the wrong call shows in it.
const THREE_COMPOSES =
  "function invoke(input) { var a = compose('v', ''); compose('v', ''); compose('v', ''); return a; }";
const COMPOSE = "function invoke(input) { return compose('v', ''); }";
const ONE_SLOT = "the check needs a driver with exactly one executor slot and no spare";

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

// The first call's executor is made to fail, with its first import outstanding or before it. The call settles host-error
// and no import follows it (promise 3). A second call then waits in its own import while the first call's reply comes
// due, and must get its own reply: a driver that reuses the dead executor's channel hands it the stale one.
async function failsOnce(c: Ctx, needsImport: boolean): Promise<Verdict> {
  let first = 0;
  let second = 0;
  const deadlineMs = 10_000; // a cold load counts against it; the fault ends the call long before
  const a = await observe(
    () =>
      c.driver.invoke(THREE_COMPOSES, EMPTY, {
        deadlineMs,
        imports: {
          compose: {
            invoke: async () => {
              if (first++ === 0) await sleep(FIRST_IMPORT_MS); // due after the executor is gone
              return enc.encode("stale");
            },
          },
        },
      }),
    settleBackstop(deadlineMs),
  );
  const atSettle = first;
  if (!(a.kind === "value" && isHostError(a.value))) return fail({ call: view(a) });
  if (needsImport && atSettle === 0) {
    return fail({ note: "the executor ended before its first import was dispatched" });
  }
  const b = await observe(
    () =>
      c.driver.invoke(THREE_COMPOSES, EMPTY, {
        deadlineMs: 15_000,
        imports: {
          compose: {
            invoke: async () => {
              if (second++ === 0) await sleep(SECOND_IMPORT_MS);
              return enc.encode("fresh");
            },
          },
        },
      }),
    settleBackstop(15_000),
  );
  await sleep(SILENCE_MS);
  if (first !== atSettle) {
    return fail({ importsAtSettle: atSettle, importsAfterSettle: first, waitedMs: SILENCE_MS });
  }
  if (b.kind === "value" && isOk(b.value) && outText(b.value) === "stale") {
    return fail({
      note: "the first call's stale reply reached the second call",
      secondCall: "stale",
    });
  }
  if (!(b.kind === "value" && isOk(b.value) && outText(b.value) === "fresh")) {
    return fail({ secondCall: view(b), expected: "ok with its own reply, fresh" });
  }
  return pass(
    `host-error, ${atSettle} imports before the settle, none after; the next call got its own reply`,
  );
}

// The first call waits in a compose import on a gate. Once that import arrives, the second call is posted and its
// executor ends mid-run. The second call must settle host-error while the gate is closed, so the end of one executor
// neither waits for the first call nor takes it along. Then the gate opens and the first call must settle ok. A driver
// that runs one call at a time leaves the second call unsettled; one whose end kills the first call settles it early.
async function otherCallCompletes(c: Ctx): Promise<Verdict> {
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let gateTimer: ReturnType<typeof setTimeout> | undefined;
  let openedAt: number | undefined;
  let openedByTimer = false;
  let firstImports = 0; // a second one means the call ran again after its executor ended
  const openGate = (byTimer: boolean) => {
    if (openedAt !== undefined) return;
    openedAt = performance.now();
    openedByTimer = byTimer;
    clearTimeout(gateTimer);
    open();
  };
  let arrived: () => void = () => {};
  const firstImport = new Promise<void>((r) => {
    arrived = r;
  });
  try {
    const first = observe(
      () =>
        c.driver.invoke(COMPOSE, EMPTY, {
          deadlineMs: FIRST_DEADLINE_MS,
          imports: {
            compose: {
              invoke: async () => {
                // The bound starts here, so a slow start of the first call does not use it up.
                firstImports++;
                if (openedAt === undefined) gateTimer ??= setTimeout(() => openGate(true), GATE_MS);
                arrived();
                await gate;
                return enc.encode("a");
              },
            },
          },
        }),
      settleBackstop(FIRST_DEADLINE_MS),
    );
    const reached = await Promise.race([firstImport.then(() => true), first.then(() => false)]);
    if (!reached) {
      return fail({
        firstCall: view(await first),
        note: "the first call settled before its import was dispatched",
      });
    }
    const second = await observe(
      () =>
        c.driver.invoke(COMPOSE, EMPTY, {
          deadlineMs: SECOND_DEADLINE_MS,
          imports: { compose: { invoke: () => enc.encode("b") } },
        }),
      SECOND_BACKSTOP_MS,
    );
    const secondFailed = second.kind === "value" && isHostError(second.value);
    const secondOk = second.kind === "value" && isOk(second.value);
    openGate(false);
    const firstSeen = await first;
    if (secondOk) return fail({ note: "no call failed, so the fault was not made" });
    if (!secondFailed) {
      return fail({
        secondCall: view(second),
        note: "the second call did not settle host-error while the first call waited in an import, so the calls did not run side by side",
      });
    }
    if (openedByTimer) {
      return fail({
        secondCall: view(second),
        note: `the gate timer opened the gate ${GATE_MS} ms after the first call's import, before the second call settled`,
      });
    }
    // A call whose executor made a request first is host-error and never replayed (ADR 0023 section 5).
    if (firstImports > 1) {
      return fail({
        firstCall: view(firstSeen),
        firstCallImports: firstImports,
        note: "the first call's executor ended and the call ran again",
      });
    }
    // The gate was closed while the second call ended, so a first call that is not ok ended with it.
    if (!(firstSeen.kind === "value" && isOk(firstSeen.value))) {
      return fail({
        firstCall: view(firstSeen),
        note: "the end of the second call's executor ended the first call too",
      });
    }
    if (outText(firstSeen.value) !== "a") {
      return fail({
        firstCall: view(firstSeen),
        note: "the first call did not get its own reply after the gate opened",
      });
    }
    return pass(
      "the second call failed while the first call waited in an import, and the first call completed",
    );
  } finally {
    openGate(false);
  }
}

// The driver ends the first call's executor, with the end observed LATE_END_MS late. The next call must not reach the
// executor before that: its first import shows when it did, so a call that waits out the end is the only pass.
// The first call waits in an import that is not answered, so only the driver can end it. A guest that runs past its limit
// can end its own call when the host's thread is late, and then no end was asked. An abort asks for the end once the
// import has arrived; a driver that ignores the signal asks at the deadline.
async function lateEnd(c: Ctx): Promise<Verdict> {
  const miss = (observed: Record<string, unknown>) => fail({ ...observed, needs: ONE_SLOT });
  const stop = new AbortController();
  let release: () => void = () => {};
  const parked = new Promise<Uint8Array>((r) => {
    release = () => r(EMPTY);
  });
  try {
    const first = await observe(
      () =>
        c.driver.invoke(COMPOSE, EMPTY, {
          deadlineMs: LATE_END_DEADLINE_MS,
          signal: stop.signal,
          imports: {
            compose: {
              invoke: () => {
                queueMicrotask(() => stop.abort()); // after the driver has the import's promise
                return parked;
              },
            },
          },
        }),
      settleBackstop(LATE_END_DEADLINE_MS),
    );
    if (!(first.kind === "value" && isTimeout(first.value))) {
      return miss({
        firstCall: view(first),
        note: "the first call did not end as a timeout, so no end was asked",
      });
    }
    const settledAt = first.end;
    const deadlineMs = 10_000;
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
    if (firstImportAt === undefined || !(second.kind === "value" && isOk(second.value))) {
      return miss({
        secondCall: view(second),
        note: "the order cannot be judged: the second call made no import or did not settle ok",
      });
    }
    const after = firstImportAt - settledAt;
    if (after < LATE_END_MS - SLACK_MS) {
      return miss({
        secondCallFirstImportAfterMs: Math.round(after),
        endObservedAfterMs: LATE_END_MS,
      });
    }
    return pass(
      `the next call's first import came ${Math.round(after)} ms after the first call settled`,
    );
  } finally {
    release(); // so a driver that never ended the call leaves no guest waiting
  }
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
    rule: R_LIMIT,
    title:
      "an executor that ends with an import outstanding settles the call host-error once and no import follows",
    fault: { kind: "exit-in-import" },
    body: (c) => failsOnce(c, true),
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
    rule: R_LIMIT,
    title:
      "an executor that breaks the protocol settles the call host-error once and no import follows",
    fault: { kind: "breach" },
    body: (c) => failsOnce(c, false),
  },
];

/** A contract check whose driver is made for one fault. */
export type FaultCheck = Omit<ContractCheck, "run"> & {
  run(make: MakeFaulty, opts?: Pick<ContractOptions, "concurrency">): Promise<CheckResult>;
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
    async run(make, opts) {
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
