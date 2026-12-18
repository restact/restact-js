// The scheduler's seams for a process executor (ADR 0024 sections 8 and 9; ADR 0023 sections 5 and 9): a lost promise the
// executor owns, V8's out-of-memory line, a start the executor knows was refused, a blocked factory and emit(). Fake
// executors and fake time; no child, no wasm.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutorEvent } from "../src/events.ts";
import { formatEvent } from "../src/events.ts";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  type Factory,
  FakeClock,
  type FakeExec,
  fakeFactory,
  flush,
  loadScheduler,
} from "./scheduler-helpers.ts";

type Exit = {
  cause: "exit" | "error" | "messageerror";
  message?: string;
  oom?: true;
  start?: { classification: string; reach?: true };
};
type Pid = { pid: number };
// A fake executor that can exit with the new fields and can carry a lost promise.
type X = FakeExec & { lost?: Promise<Pid>; loseWith(p: Pid): void; exitWith(e: Exit): void };
type Ev = ExecutorEvent & { at: number; pid?: number };

const EXECUTOR_OOM = "the executor ran out of memory during the call";
const COMPILE_OOM =
  "compiling the component needs more memory than this host allows (memoryLimitBytes = 1024 MiB)";

// Wraps the factory so each executor takes an exit with oom or start, and, when asked, a lost promise.
function prepare(f: Factory, o: { lost?: boolean } = {}) {
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot) as X;
    let exit: ((x: Exit) => void) | undefined;
    const onExit = e.onExit.bind(e);
    e.onExit = ((cb: (x: Exit) => void) => {
      exit = cb;
      onExit(cb as never);
    }) as never;
    // The exit is a report and then the observed end, as FakeExec.crash does.
    e.exitWith = (x) => {
      assert.ok(exit, "the scheduler never registered onExit");
      exit(x);
      e.settleEnd();
    };
    if (o.lost) {
      e.lost = new Promise<Pid>((r) => {
        e.loseWith = r;
      });
    }
    return e;
  };
  return f.execs as X[];
}

type Opts = {
  size?: number;
  maxWorkers?: number;
  memoryLimitBytes?: number;
  subscribe?: boolean;
};
async function build(f: Factory, clock: FakeClock, o: Opts = {}) {
  const { createScheduler } = await loadScheduler();
  const events: Ev[] = [];
  const opts: Record<string, unknown> = {
    factory: f,
    size: o.size ?? 1,
    maxWorkers: o.maxWorkers ?? o.size ?? 1,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };
  if (o.memoryLimitBytes !== undefined) opts.memoryLimitBytes = o.memoryLimitBytes;
  if (o.subscribe !== false) {
    opts.onEvent = (e: ExecutorEvent) => {
      events.push({ ...e, at: clock.now() } as Ev);
    };
  }
  const s = createScheduler(opts) as unknown as {
    submit(j: Record<string, unknown>): Promise<Outcome<Uint8Array>>;
    emit?(e: Record<string, unknown>): void;
    readonly executors: { live: number; spare: number; lost: number; backingOff: number };
  };
  const out = (p: Promise<Outcome<Uint8Array>>) => {
    const w = { done: false, value: undefined as Outcome<Uint8Array> | undefined };
    p.then((v) => {
      w.done = true;
      w.value = v;
    });
    return w;
  };
  const run = (source: string, extra: Record<string, unknown> = {}) =>
    out(
      s.submit({
        kind: "run",
        source,
        input: bytes(""),
        correlationId: source,
        deadlineMs: 60_000,
        ...extra,
      }),
    );
  return { s, events, run, kindsOf: (k: string) => events.filter((e) => e.kind === k) };
}

// A run job whose executor runs out of memory; returns the outcome and the events.
async function oomRun(
  job: (t: Awaited<ReturnType<typeof build>>) => { value?: Outcome<Uint8Array> },
  o: Opts = {},
) {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f);
  const t = await build(f, clock, o);
  const w = job(t);
  await flush();
  assert.equal(execs.length, 1, "no executor took the job");
  execs[0]?.exitWith({ cause: "exit", oom: true });
  await flush();
  return { w, t, execs };
}

const OOM_OUTCOME = {
  ok: false,
  error: { code: "memory-limit", message: EXECUTOR_OOM, minted: true },
};

test("7c.01 a lost promise replaces the 1 s end timer: slot-lost comes when it resolves, with the pid", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  const a = t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  assert.equal((a.value as { error?: { code: string } }).error?.code, "timeout");
  await clock.advance(1000);
  assert.deepEqual(
    t.kindsOf("slot-lost"),
    [],
    "the 1 s timer ran for an executor that has a lost promise",
  );
  await clock.advance(1000);
  execs[0]?.loseWith({ pid: 4242 });
  await flush();
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.pid, 4242);
  assert.equal(lost[0]?.slot, 0);
  assert.equal(lost[0]?.correlationId, "a");
  assert.equal(t.s.executors.lost, 1);
  await clock.advance(1000);
  execs[0]?.settleEnd();
  await flush();
  assert.equal(t.kindsOf("slot-recovered").length, 1);
  assert.equal(t.s.executors.lost, 0);
});

test("7c.02 an executor without lost is lost 1 s after the kill, with no pid (a thread, unchanged)", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  prepare(f);
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  const a = t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  assert.ok(a.done);
  const retired = clock.t;
  await clock.advance(999);
  assert.deepEqual(t.kindsOf("slot-lost"), []);
  await clock.advance(1);
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.at, retired + 1000);
  assert.equal(lost[0]?.pid, undefined);
});

test("7c.03 an end observed first leaves nothing for a later lost to report", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  // Past the 1 s a timer-based loss would have fired at: a lost promise defers the report, it does not drop it.
  await clock.advance(1400);
  execs[0]?.settleEnd();
  await flush();
  execs[0]?.loseWith({ pid: 4242 });
  await clock.advance(5000);
  assert.deepEqual(t.kindsOf("slot-lost"), [], "slot-lost for an executor whose end was observed");
  assert.deepEqual(t.kindsOf("slot-recovered"), []);
  assert.equal(t.s.executors.lost, 0);
});

test("7c.04 oom in a JS run settles memory-limit for that call only, and the event says out-of-memory", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f);
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  const a = t.run("a");
  const b = t.run("b");
  await flush();
  assert.equal(execs.length, 2);
  execs[0]?.exitWith({ cause: "exit", oom: true });
  await flush();
  assert.deepEqual(a.value, OOM_OUTCOME);
  const lost = t.kindsOf("executor-lost");
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.classification, "out-of-memory");
  assert.equal(lost[0]?.correlationId, "a");
  // The other call's executor is untouched: the flag is one executor's, not the pool's.
  assert.equal(b.done, false, "another job's call was settled by this executor's oom");
  execs[1]?.done();
  await flush();
  assert.equal((b.value as { ok: boolean }).ok, true);
});

test("7c.04 an exit without oom stays host-error with the exit classification", async () => {
  const { w, t } = await oomRunPlain();
  assert.equal((w.value as { error?: { code: string } }).error?.code, "host-error");
  assert.equal(t.kindsOf("executor-lost")[0]?.classification, "exit");
});
async function oomRunPlain() {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f);
  const t = await build(f, clock);
  const w = t.run("a");
  await flush();
  execs[0]?.exitWith({ cause: "exit" });
  await flush();
  return { w, t };
}

test("7c.05 oom in a wasm run settles the same memory-limit outcome", async () => {
  const { w, t } = await oomRun((t) =>
    t.run("a", {
      wasm: {
        op: "run",
        mods: {},
        cap: 1024,
        bytes: new Uint8Array(8),
        call: { expectedSha256: "00", fuel: 1, memoryBytes: 1 },
      },
    }),
  );
  assert.deepEqual(w.value, OOM_OUTCOME);
  assert.equal(t.kindsOf("executor-lost")[0]?.classification, "out-of-memory");
});

test("7c.06 oom in a compile is invalid-component naming memoryLimitBytes, or internal on a recompile", async () => {
  const wasm = (recompile: boolean) => ({
    op: "compile",
    mods: {},
    cap: 1024,
    bytes: new Uint8Array(8),
    recompile,
  });
  const first = await oomRun((t) => t.run("a", { kind: "validate", wasm: wasm(false) }), {
    memoryLimitBytes: 1073741824,
  });
  assert.deepEqual(first.w.value, {
    ok: false,
    error: { code: "invalid-component", message: COMPILE_OOM, minted: true },
  });
  const again = await oomRun((t) => t.run("a", { kind: "validate", wasm: wasm(true) }), {
    memoryLimitBytes: 1073741824,
  });
  assert.deepEqual(again.w.value, {
    ok: false,
    error: { code: "internal", message: "the host could not compile the component", minted: true },
  });
});

test("7c.07 oom in a JS validate is a lost executor: host-error, the worker-failed text", async () => {
  const { w, t } = await oomRun((t) => t.run("a", { kind: "validate" }));
  assert.deepEqual(w.value, {
    ok: false,
    error: { code: "host-error", message: "the worker failed during the call", minted: true },
  });
  assert.equal(t.kindsOf("executor-lost")[0]?.classification, "out-of-memory");
});

test("7c.08 a refused start the executor classified: start-failed carries that word, then the backoff", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  const t = await build(f, clock);
  const a = t.run("a");
  await flush();
  execs[0]?.exitWith({ cause: "exit", start: { classification: "shell-ulimit" } });
  await flush();
  const failed = t.kindsOf("start-failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.classification, "shell-ulimit");
  assert.equal(failed[0]?.security, false);
  assert.deepEqual(
    t.events.map((e) => e.kind),
    ["start-failed", "backoff-entered"],
  );
  const err = (a.value as { error?: { code: string; retryAfterMs?: number } }).error;
  assert.equal(err?.code, "unavailable");
  assert.equal(err?.retryAfterMs, 1000);
});

test("7c.09 a reach refusal is reach-failed, security, printed with a subscriber, coalesced per second", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  const t = await build(f, clock, { size: 4, maxWorkers: 4 });
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
  try {
    for (const n of ["a", "b", "c", "d"]) t.run(n);
    await flush();
    assert.equal(execs.length, 4);
    const refuse = (i: number) =>
      execs[i]?.exitWith({
        cause: "exit",
        start: { classification: "reach-host-environ", reach: true },
      });
    refuse(0);
    await flush();
    const one = t.kindsOf("reach-failed");
    assert.equal(one.length, 1);
    assert.equal(one[0]?.security, true);
    assert.equal(one[0]?.classification, "reach-host-environ");
    assert.ok(
      warned.some((l) => l.startsWith("restact: reach-failed ")),
      `reach-failed was not printed although a subscriber exists: ${warned.join("|")}`,
    );
    assert.deepEqual(
      t.kindsOf("start-failed"),
      [],
      "a refused reach was also reported as an ordinary start failure",
    );
    assert.equal(t.kindsOf("backoff-entered").length, 1);
    refuse(1);
    refuse(2);
    await flush();
    assert.equal(
      t.kindsOf("reach-failed").length,
      1,
      "three in one second delivered more than one",
    );
    // Past the window with no timer run (workerd drops timers): the next carries what was held back.
    clock.t += 1000;
    refuse(3);
    await flush();
    const all = t.kindsOf("reach-failed");
    assert.equal(all.length, 2);
    assert.equal(all[1]?.dropped, 2);
  } finally {
    console.warn = warn;
  }
});

test("7c.10 a blocked factory refuses a job that needs a start, with no start-failed and no backoff", async () => {
  const MESSAGE =
    "operator: the process pool cannot start a child while its helper is down; read the host's log";
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  prepare(f);
  let state: { message: string; fix: string } | undefined;
  (f as unknown as { blocked: () => typeof state }).blocked = () => state;
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  // A ready spare: one job ran and is done.
  const warm = t.run("warm");
  await flush();
  f.execs[0]?.done();
  await flush();
  assert.equal(t.s.executors.spare, 1);
  state = { message: MESSAGE, fix: "read the host's log" };
  const attempts = f.attempts;
  const b = t.run("b");
  await flush();
  assert.equal(f.execs.length, 1, "the job with a ready spare started a child");
  assert.equal(
    (f.execs[0]?.sent.at(-1) as { source: string } | undefined)?.source,
    "b",
    "the spare did not take the job",
  );
  const c = t.run("c");
  await flush();
  assert.ok(c.done, "a job that needs a start was not refused while the factory was blocked");
  const out = c.value as {
    ok: boolean;
    error: { code: string; message: string; minted: boolean; retryAfterMs?: number };
  };
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, MESSAGE);
  assert.equal(out.error.minted, true);
  assert.equal(out.error.retryAfterMs, undefined);
  const { unavailableReason } = (await import("../src/scheduler.ts")) as {
    unavailableReason(e: object): string | undefined;
  };
  assert.equal(unavailableReason(out.error), "operator");
  assert.equal(f.attempts, attempts, "a blocked factory was asked to start");
  assert.deepEqual(t.kindsOf("start-failed"), []);
  assert.deepEqual(t.kindsOf("backoff-entered"), []);
  assert.equal(t.s.executors.backingOff, 0);
  // Lifted: the next job starts at once, which a backoff would refuse.
  state = undefined;
  const d = t.run("d");
  await flush();
  assert.equal(f.execs.length, 2, "the block left a backoff behind");
  assert.equal(warm.done, true);
  assert.equal(b.done, false);
  assert.equal(d.done, false);
});

test("7c.11 emit() passes an executor-owned event on: state changes once each, end-rerun coalesced per second", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await build(f, clock);
  assert.equal(typeof t.s.emit, "function", "the scheduler has no emit()");
  const ev = (kind: string) => ({
    kind,
    slot: null,
    correlationId: null,
    classification: "x",
    security: false,
  });
  t.s.emit?.(ev("helper-died"));
  t.s.emit?.(ev("helper-restarted"));
  t.s.emit?.(ev("helper-died"));
  assert.deepEqual(
    t.events.map((e) => [e.kind, e.dropped]),
    [
      ["helper-died", 0],
      ["helper-restarted", 0],
      ["helper-died", 0],
    ],
  );
  for (let i = 0; i < 4; i++) t.s.emit?.(ev("end-rerun"));
  assert.equal(t.kindsOf("end-rerun").length, 1);
  await clock.advance(1000);
  const reruns = t.kindsOf("end-rerun");
  assert.equal(reruns.length, 2);
  assert.equal(reruns[1]?.dropped, 2);
});

test("7c.12 the default line appends the pid after the classification, and only when there is one", () => {
  const base = {
    kind: "slot-lost",
    slot: 3,
    correlationId: "c1",
    classification: "end-not-observed",
    security: false,
    dropped: 0,
  };
  assert.equal(
    formatEvent({ ...base, pid: 4242 } as unknown as ExecutorEvent),
    "restact: slot-lost slot=3 correlation=c1 classification=end-not-observed pid=4242",
  );
  assert.equal(
    formatEvent(base as ExecutorEvent),
    "restact: slot-lost slot=3 correlation=c1 classification=end-not-observed",
  );
});

test("7c.12 EXECUTOR_OOM is exported with the text the outcomes carry", async () => {
  const ns = (await import("../src/scheduler.ts")) as Record<string, unknown>;
  assert.equal(ns.EXECUTOR_OOM, EXECUTOR_OOM);
});
