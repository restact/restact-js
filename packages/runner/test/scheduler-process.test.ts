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
  code,
  type Factory,
  FakeClock,
  type FakeExec,
  fakeFactory,
  flush,
  loadScheduler,
  makeSched,
} from "./scheduler-helpers.ts";

type Exit = {
  cause: "exit" | "error" | "messageerror";
  message?: string;
  oom?: true;
  start?: { classification: string; reach?: true };
};
type Pid = { pid: number };
// A fake executor that can exit with the new fields and can carry a lost promise.
type X = FakeExec & {
  lost?: Promise<Pid>;
  loseWith(p: Pid): void;
  exitWith(e: Exit): void;
  exitOnly(e: Exit): void;
};
type Ev = ExecutorEvent & { at: number; pid?: number };

const EXECUTOR_OOM = "the executor ran out of memory during the call";
const COMPILE_OOM =
  "compiling the component needs more memory than this host allows (memoryLimitBytes = 1024 MiB)";

// Wraps the factory so each executor takes an exit with oom or start, and, when asked, a lost promise.
// o.lost is read as an own property: a test that pollutes Object.prototype.lost must not give every executor one.
// endsOnKill(n): the n-th executor started (0-based) ends when killed, as a real child does; the others hold.
function prepare(f: Factory, o: { lost?: boolean; endsOnKill?: (n: number) => boolean } = {}) {
  const start = f.start.bind(f);
  let n = 0;
  f.start = (slot: number) => {
    const e = start(slot) as X;
    const mine = n++;
    if (o.endsOnKill?.(mine)) {
      const end = e.end.bind(e);
      e.end = () => {
        end();
        queueMicrotask(() => e.settleEnd());
      };
    }
    const wantsLost = Object.hasOwn(o, "lost") && o.lost;
    let exit: ((x: Exit) => void) | undefined;
    const onExit = e.onExit.bind(e);
    e.onExit = ((cb: (x: Exit) => void) => {
      exit = cb;
      onExit(cb as never);
    }) as never;
    // An exit report with no observed end: a child that is gone but whose reaper has not answered.
    e.exitOnly = (x) => {
      assert.ok(exit, "the scheduler never registered onExit");
      exit(x);
    };
    // The exit is a report and then the observed end, as FakeExec.crash does.
    e.exitWith = (x) => {
      assert.ok(exit, "the scheduler never registered onExit");
      exit(x);
      e.settleEnd();
    };
    if (wantsLost) {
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
  // Own only: a test that pollutes Object.prototype.memoryLimitBytes must not get it as an option.
  if (Object.hasOwn(o, "memoryLimitBytes")) opts.memoryLimitBytes = o.memoryLimitBytes;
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
    assert.equal(one[0]?.slot, 0, "the event names another slot");
    assert.equal(one[0]?.correlationId, "a", "the event names another call");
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
    // Past the window with no timer run (the clock reopens it, as on a runtime that drops timers): the next carries the count.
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
  // pid sits right after the classification, before the dropped count and the fix.
  assert.equal(
    formatEvent({ ...base, pid: 4242, dropped: 2, fix: "f" } as unknown as ExecutorEvent),
    "restact: slot-lost slot=3 correlation=c1 classification=end-not-observed pid=4242 dropped=2: f",
  );
});

test("7c.12 EXECUTOR_OOM is exported with the text the outcomes carry", async () => {
  const ns = (await import("../src/scheduler.ts")) as Record<string, unknown>;
  assert.equal(ns.EXECUTOR_OOM, EXECUTOR_OOM);
});

const MESSAGE =
  "operator: the process pool cannot start a child while its helper is down; read the host's log";
const BLOCKED_THROWS = "operator: the process pool cannot start a child now";
type Blocked = () => { message: string; fix: string } | undefined;
const withBlocked = (f: Factory, b: Blocked) => {
  (f as unknown as { blocked: Blocked }).blocked = b;
};
type Fail = { ok: false; error: { code: string; message: string; retryAfterMs?: number } };

test("7c.13 close() waits for a lost promise, not for 1 s, and reports the loss first", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true, endsOnKill: (n) => n > 0 });
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  const sched = t.s as unknown as { close(): Promise<void> };
  let closed = false;
  let lostAtClose = -1;
  const closing = sched.close().then(() => {
    closed = true;
    lostAtClose = t.kindsOf("slot-lost").length;
  });
  await clock.advance(1000);
  assert.equal(closed, false, "close() gave up 1 s after the kill although the child may live");
  await clock.advance(5000);
  assert.equal(closed, false);
  execs[0]?.loseWith({ pid: 4242 });
  await flush();
  await closing;
  assert.equal(lostAtClose, 1, "close() resolved before the loss was reported");
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1, "close() settled without the loss being reported");
  assert.equal(lost[0]?.pid, 4242);
});

test("7c.14 a name on Object.prototype is not a seam: no reach-failed, no minted oom, no refusal, a timer loss", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  const seams: Record<string, unknown> = {
    lost: Promise.resolve({ pid: 1 }),
    start: { classification: "reach-host-environ", reach: true },
    oom: true,
    blocked: () => ({ message: "from the prototype", fix: "x" }),
    compile: true,
  };
  for (const k of Object.keys(seams)) assert.equal(Object.hasOwn(proto, k), false);
  try {
    for (const [k, v] of Object.entries(seams)) proto[k] = v;
    const clock = new FakeClock();
    const f = fakeFactory({ endMode: "manual" });
    const execs = prepare(f);
    const t = await build(f, clock, { size: 3, maxWorkers: 3 });
    const a = t.run("a");
    const b = t.run("b");
    const d = t.run("d", { deadlineMs: 100 });
    await flush();
    assert.equal(execs.length, 3, "a blocked() on the prototype refused a start");
    await clock.advance(100);
    await clock.advance(999);
    assert.deepEqual(
      t.kindsOf("slot-lost"),
      [],
      "a lost on the prototype was read before the timer",
    );
    await clock.advance(1);
    const lost = t.kindsOf("slot-lost");
    assert.equal(lost.length, 1);
    assert.equal(lost[0]?.pid, undefined);
    assert.ok(d.done);
    // Replacements from here on are not ready, so a later job meets a start.
    f.autoReady = false;
    execs[0]?.exitWith({ cause: "exit" });
    execs[1]?.done();
    await flush();
    assert.equal((a.value as Fail).error.code, "host-error", "an oom on the prototype was read");
    assert.equal((b.value as { ok: boolean }).ok, true);
    assert.equal(t.kindsOf("executor-lost")[0]?.classification, "exit");
    // A validate that a prototype 'compile' could make a compile job: a plain exit stays a lost executor.
    const v = t.run("v", { kind: "validate" });
    await flush();
    // A warm replacement may have taken the job: crash whichever executor holds it.
    (f.busy() as X | undefined)?.exitWith({ cause: "exit" });
    await flush();
    assert.equal((v.value as Fail).error.code, "host-error");
    assert.deepEqual(t.kindsOf("reach-failed"), []);
    // A start that exits before ready is an ordinary failed start.
    const c = t.run("c");
    await flush();
    (f.busy() as X | undefined)?.exitWith({ cause: "exit" });
    await flush();
    assert.equal(t.kindsOf("start-failed")[0]?.classification, "exited-before-ready");
    assert.deepEqual(t.kindsOf("reach-failed"), []);
    assert.equal((c.value as Fail).error.code, "unavailable");
  } finally {
    for (const k of Object.keys(seams)) delete proto[k];
  }
});

test("7c.15 a start classification that is not a plain word is not printed or sent", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  const t = await build(f, clock);
  t.run("a");
  await flush();
  execs[0]?.exitWith({ cause: "exit", start: { classification: "x\ny=1 injected" } });
  await flush();
  assert.equal(t.kindsOf("start-failed")[0]?.classification, "exited-before-ready");
});

test("7c.16 the compile text names bytes when the limit is not whole MiB", async () => {
  const w = await oomRun(
    (t) =>
      t.run("a", {
        kind: "validate",
        wasm: { op: "compile", mods: {}, cap: 1024, bytes: new Uint8Array(8), recompile: false },
      }),
    { memoryLimitBytes: 1_000_000_000 },
  );
  assert.equal(
    (w.w.value as Fail).error.message,
    "compiling the component needs more memory than this host allows (memoryLimitBytes = 1000000000 bytes)",
  );
});

test("7c.17 a blocked factory still refuses with the operator's message during a backoff", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  let state: ReturnType<Blocked>;
  withBlocked(f, () => state);
  const t = await build(f, clock);
  t.run("a");
  await flush();
  execs[0]?.exitWith({ cause: "exit", start: { classification: "shell-ulimit" } });
  await flush();
  assert.equal(t.kindsOf("backoff-entered").length, 1);
  state = { message: MESSAGE, fix: "f" };
  const b = t.run("b");
  await flush();
  const out = b.value as Fail;
  assert.equal(out.error.message, MESSAGE, "the backoff's text hid the operator's");
  assert.equal(out.error.retryAfterMs, undefined);
});

test("7c.18 a blocked factory is not asked to warm a replacement, and one starts when the block lifts", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  prepare(f);
  let state: ReturnType<Blocked>;
  withBlocked(f, () => state);
  const t = await build(f, clock, { size: 1, maxWorkers: 2 });
  t.run("a", { deadlineMs: 100 });
  await flush();
  assert.equal(f.attempts, 1);
  state = { message: MESSAGE, fix: "f" };
  await clock.advance(100);
  await clock.advance(2000);
  assert.equal(f.attempts, 1, "a blocked factory was asked to start a replacement");
  assert.deepEqual(t.kindsOf("start-failed"), []);
  assert.deepEqual(t.kindsOf("backoff-entered"), []);
  state = undefined;
  const b = t.run("b");
  await flush();
  assert.equal(f.attempts, 2, "no replacement started once the block lifted");
  assert.equal(b.done, false);
});

test("7c.19 a rejected lost marks the slot lost at once, without a pid", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f);
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot) as X;
    const p = Promise.reject(new Error("probe failed"));
    p.catch(() => {});
    e.lost = p as never;
    return e;
  };
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  t.run("a", { deadlineMs: 100 });
  await flush();
  assert.equal(execs.length, 1);
  await clock.advance(100);
  await clock.advance(10);
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1, "a rejected lost left the slot unreported");
  assert.equal(lost[0]?.pid, undefined);
  assert.equal(t.s.executors.lost, 1);
});

test("7c.20 a blocked() that throws counts as blocked, with a fixed message", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  prepare(f);
  withBlocked(f, () => {
    throw new Error("secret detail");
  });
  const t = await build(f, clock);
  const a = t.run("a");
  await flush();
  assert.equal(f.attempts, 0, "a throwing blocked() let a start through");
  const out = a.value as Fail;
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, BLOCKED_THROWS);
  assert.equal(out.error.retryAfterMs, undefined);
  assert.deepEqual(t.kindsOf("start-failed"), []);
  assert.deepEqual(t.kindsOf("backoff-entered"), []);
});

test("7c.21 three reach refusals through the timer deliver one, then one with dropped 1", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  const t = await build(f, clock, { size: 3, maxWorkers: 3 });
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const n of ["a", "b", "c"]) t.run(n);
    await flush();
    for (const e of execs)
      e.exitWith({ cause: "exit", start: { classification: "reach-host-environ", reach: true } });
    await flush();
    assert.equal(t.kindsOf("reach-failed").length, 1);
    await clock.advance(1000);
    const all = t.kindsOf("reach-failed");
    assert.equal(all.length, 2);
    assert.equal(all[1]?.dropped, 1);
  } finally {
    console.warn = warn;
  }
});

// close() retires idle executors itself. A caller that tears down shared state after close() needs every end known, so
// close() must not give up at 1 s on an executor that owns lost.
test("7c.22 close() of an idle executor that owns lost waits past 1 s; slot-lost comes first when lost wins", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  t.run("a");
  t.run("b");
  await flush();
  assert.equal(execs.length, 2);
  execs[0]?.done();
  execs[1]?.done();
  await flush();
  assert.equal(t.s.executors.spare, 2);
  let closed = false;
  let lostAtClose = -1;
  const closing = (t.s as unknown as { close(): Promise<void> }).close().then(() => {
    closed = true;
    lostAtClose = t.kindsOf("slot-lost").length;
  });
  await clock.advance(1000);
  await clock.advance(5000);
  assert.ok(
    execs.every((e) => e.endCalls > 0),
    "close() did not kill the idle executors",
  );
  assert.equal(closed, false, "close() gave up on an idle executor that owns lost");
  execs[0]?.loseWith({ pid: 4242 });
  await flush();
  assert.equal(closed, false, "close() resolved with one end still unknown");
  execs[1]?.settleEnd();
  await flush();
  await closing;
  assert.equal(lostAtClose, 1, "close() resolved before the loss was reported");
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.pid, 4242);
});

test("7c.23 close() resolves when an idle executor's end is observed, with no loss reported", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock);
  t.run("a");
  await flush();
  execs[0]?.done();
  await flush();
  let closed = false;
  const closing = (t.s as unknown as { close(): Promise<void> }).close().then(() => {
    closed = true;
  });
  await clock.advance(6000);
  assert.equal(closed, false, "close() gave up on an idle executor that owns lost");
  execs[0]?.settleEnd();
  await flush();
  await closing;
  assert.deepEqual(t.kindsOf("slot-lost"), []);
});

const ALL_LOST = "operator: every executor slot is lost; restart the host process";

test("7c.24 a backstop marks an executor that owns lost and settles nothing, 10 s after the kill", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  // The replacement started after the kill ends when killed, so the test pins slot 0's backstop alone.
  prepare(f, { lost: true, endsOnKill: (n) => n > 0 });
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  let lostAtClose = -1;
  const closing = (t.s as unknown as { close(): Promise<void> }).close().then(() => {
    lostAtClose = t.kindsOf("slot-lost").length;
  });
  await clock.advance(1000);
  assert.deepEqual(t.kindsOf("slot-lost"), [], "the 1 s bound applied to an executor with lost");
  await clock.advance(8999);
  assert.deepEqual(t.kindsOf("slot-lost"), [], "the backstop came before 10 s");
  await clock.advance(1);
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.classification, "end-not-observed");
  assert.equal(lost[0]?.pid, undefined);
  await closing;
  assert.equal(lostAtClose, 1, "close() did not resolve after the backstop's loss");
});

test("7c.25 an unasked exit with neither lost nor ended settling is a lost slot at 10 s, and the next call is refused", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock);
  t.run("a");
  await flush();
  execs[0]?.exitOnly({ cause: "exit" });
  await clock.advance(9999);
  assert.deepEqual(t.kindsOf("slot-lost"), []);
  await clock.advance(1);
  assert.equal(t.kindsOf("slot-lost").length, 1);
  assert.equal(t.s.executors.lost, 1);
  const b = t.run("b");
  await flush();
  const out = b.value as Fail;
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, ALL_LOST);
});

test("7c.26 pid and fix are read as own properties: a prototype's never reaches an event or the default line", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(proto, "pid"), false);
  assert.equal(Object.hasOwn(proto, "fix"), false);
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
  try {
    proto.pid = 4242;
    proto.fix = "forged";
    const clock = new FakeClock();
    const f = fakeFactory({ endMode: "manual" });
    const execs = prepare(f, { lost: true });
    const t = await build(f, clock, { size: 2, maxWorkers: 2, subscribe: false });
    t.run("a", { deadlineMs: 100 });
    await flush();
    await clock.advance(100);
    execs[0]?.loseWith({} as Pid);
    await flush();
    const line = warned.find((l) => l.startsWith("restact: slot-lost"));
    assert.ok(line, `no slot-lost line was printed: ${warned.join("|")}`);
    assert.ok(!line.includes("pid="), line);
    assert.ok(!line.includes("forged"), line);
    const base = {
      kind: "slot-lost",
      slot: 3,
      correlationId: "c1",
      classification: "end-not-observed",
      security: false,
      dropped: 0,
    };
    assert.equal(
      formatEvent(base as unknown as ExecutorEvent),
      "restact: slot-lost slot=3 correlation=c1 classification=end-not-observed",
    );
  } finally {
    delete proto.pid;
    delete proto.fix;
    console.warn = warn;
  }
  // An own pid that is not a positive safe integer is not printed either.
  for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 53, "7"]) {
    const line = formatEvent({
      kind: "slot-lost",
      slot: 3,
      correlationId: "c1",
      classification: "end-not-observed",
      security: false,
      dropped: 0,
      pid: bad,
    } as unknown as ExecutorEvent);
    assert.ok(!line.includes("pid="), `${String(bad)}: ${line}`);
  }
});

test("7c.27 classification and reach on Object.prototype do not turn an ordinary start failure into a reach refusal", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(proto, "classification"), false);
  assert.equal(Object.hasOwn(proto, "reach"), false);
  try {
    proto.classification = "forged-class";
    proto.reach = true;
    const clock = new FakeClock();
    const f = fakeFactory({ endMode: "manual", autoReady: false });
    const execs = prepare(f);
    const t = await build(f, clock);
    const a = t.run("a");
    await flush();
    execs[0]?.exitWith({ cause: "exit", start: {} as never });
    await flush();
    assert.deepEqual(t.kindsOf("reach-failed"), []);
    assert.equal(t.kindsOf("start-failed")[0]?.classification, "exited-before-ready");
    assert.equal((a.value as Fail).error.code, "unavailable");
  } finally {
    delete proto.classification;
    delete proto.reach;
  }
});

test("7c.28 an own reach without a classification is still reach-failed, security, exited-before-ready", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const execs = prepare(f);
  const t = await build(f, clock);
  const warn = console.warn;
  console.warn = () => {};
  try {
    t.run("a");
    await flush();
    execs[0]?.exitWith({ cause: "exit", start: { reach: true } as never });
    await flush();
  } finally {
    console.warn = warn;
  }
  const r = t.kindsOf("reach-failed");
  assert.equal(r.length, 1);
  assert.equal(r[0]?.security, true);
  assert.equal(r[0]?.classification, "exited-before-ready");
  assert.deepEqual(t.kindsOf("start-failed"), []);
});

test("7c.29 job.compile, job.wasm, job.http and job.heapBytes on Object.prototype do not change what an oom means", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  const seams: Record<string, unknown> = {
    compile: true,
    wasm: { op: "compile", mods: {}, cap: 1, bytes: new Uint8Array(1), recompile: false },
    http: true,
    heapBytes: 1,
  };
  for (const k of Object.keys(seams)) assert.equal(Object.hasOwn(proto, k), false);
  try {
    for (const [k, v] of Object.entries(seams)) proto[k] = v;
    const run = await oomRun((t) => t.run("a"), { memoryLimitBytes: 1073741824 });
    assert.deepEqual((run.w.value as Fail).error, OOM_OUTCOME.error);
    // A JS validate that exits with its own oom is a lost executor, not a compile.
    const validate = await oomRun((t) => t.run("a", { kind: "validate" }), {
      memoryLimitBytes: 1073741824,
    });
    assert.deepEqual(validate.w.value, {
      ok: false,
      error: { code: "host-error", message: "the worker failed during the call", minted: true },
    });
  } finally {
    for (const k of Object.keys(seams)) delete proto[k];
  }
});

// A job that is killed, whose executor owns lost; returns the pieces the lost tests below need.
async function killedWithLost() {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const t = await build(f, clock);
  t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  return { clock, execs, t };
}

test("7c.30 memoryLimitBytes on Object.prototype is not the host's limit in the compile text", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(proto, "memoryLimitBytes"), false);
  try {
    proto.memoryLimitBytes = 2 * 1024 ** 3;
    const w = await oomRun((t) =>
      t.run("a", {
        kind: "validate",
        wasm: { op: "compile", mods: {}, cap: 1024, bytes: new Uint8Array(8), recompile: false },
      }),
    );
    const message = (w.w.value as Fail).error.message;
    assert.ok(!message.includes("2048"), message);
    assert.ok(!message.includes("2147483648"), message);
  } finally {
    delete proto.memoryLimitBytes;
  }
});

test("7c.31 a lost pid that is not a positive safe integer gives an event with no own pid", async () => {
  for (const bad of [-1, 0, 1.5, Number.NaN, 2 ** 53]) {
    const { execs, t } = await killedWithLost();
    execs[0]?.loseWith({ pid: bad });
    await flush();
    const e = t.kindsOf("slot-lost")[0];
    assert.ok(e, `no slot-lost for ${bad}`);
    assert.equal(Object.hasOwn(e, "pid"), false, String(bad));
  }
});

test("7c.32 an own fix that is not a string is not printed", () => {
  const line = formatEvent({
    kind: "slot-lost",
    slot: 3,
    correlationId: "c1",
    classification: "end-not-observed",
    security: false,
    dropped: 0,
    fix: { toString: () => "forged" },
  } as unknown as ExecutorEvent);
  assert.equal(line, "restact: slot-lost slot=3 correlation=c1 classification=end-not-observed");
});

test("7c.33 http, heapBytes and input on Object.prototype are not sent to the executor", async () => {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  try {
    proto.http = true;
    proto.heapBytes = 1;
    proto.input = new Uint8Array(3);
    const clock = new FakeClock();
    const f = fakeFactory({ endMode: "manual" });
    const t = await build(f, clock);
    // No own input, http or heapBytes on the job.
    t.s.submit({ kind: "run", source: "a", correlationId: "a", deadlineMs: 60_000 });
    await flush();
    const sent = f.execs[0]?.sent[0] as Record<string, unknown> | undefined;
    assert.ok(sent, "the job was not sent");
    assert.equal(sent.http, undefined);
    assert.equal(sent.heapBytes, undefined);
    assert.equal(sent.input, undefined);
  } finally {
    for (const k of ["http", "heapBytes", "input"]) delete proto[k];
  }
});

test("7c.34 lost clears the backstop timer, and a lost after the backstop reports nothing more", async () => {
  const first = await killedWithLost();
  assert.equal(first.clock.pending, 1, "the backstop timer is not the only timer left");
  first.execs[0]?.loseWith({ pid: 5 });
  await flush();
  assert.equal(first.clock.pending, 0, "a lost that settled left the backstop armed");
  const late = await killedWithLost();
  await late.clock.advance(10_000);
  late.execs[0]?.loseWith({ pid: 77 });
  await flush();
  assert.equal(late.t.kindsOf("slot-lost").length, 1);
});

test("7c.35 an oom that is truthy but not true is not an oom", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f);
  const t = await build(f, clock);
  const a = t.run("a");
  await flush();
  execs[0]?.exitWith({ cause: "exit", oom: 1 as never });
  await flush();
  assert.equal((a.value as Fail).error.code, "host-error");
  assert.equal(t.kindsOf("executor-lost")[0]?.classification, "exit");
});

test("7c.36 the backstop timer is not unref'd while close() waits", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const execs = prepare(f, { lost: true });
  const unref: number[] = [];
  const handles = new Map<unknown, number>();
  const { createScheduler } = await loadScheduler();
  const s = createScheduler({
    factory: f,
    size: 1,
    maxWorkers: 1,
    now: clock.now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = clock.setTimeout(fn, ms);
      const h = { unref: () => void unref.push(ms) };
      handles.set(h, id);
      return h;
    },
    clearTimeout: (h: unknown) => clock.clearTimeout(handles.get(h)),
    onEvent: () => {},
  }) as unknown as {
    submit(j: Record<string, unknown>): Promise<unknown>;
    close(): Promise<void>;
  };
  s.submit({ kind: "run", source: "a", input: bytes(""), correlationId: "a", deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  let closed = false;
  const closing = s.close().then(() => {
    closed = true;
  });
  await clock.advance(9000);
  assert.equal(closed, false);
  assert.ok(clock.pending > 0 && execs.length > 0, "no timer is armed: the spy proves nothing");
  assert.deepEqual(
    unref.filter((ms) => ms >= 10_000),
    [],
    "the backstop timer was unref'd",
  );
  await clock.advance(1000);
  await closing;
});

test("7c.37 an own lost getter that throws falls back to the 1 s timer; nothing throws or rejects", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  prepare(f);
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot);
    Object.defineProperty(e, "lost", {
      get() {
        throw new Error("secret detail");
      },
    });
    return e;
  };
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  const a = t.run("a", { deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  assert.ok(a.done, "the deadline did not settle the call");
  assert.deepEqual(t.kindsOf("slot-lost"), []);
  await clock.advance(1000);
  const lost = t.kindsOf("slot-lost");
  assert.equal(lost.length, 1, "no 1 s fallback after a throwing getter");
  assert.equal(lost[0]?.pid, undefined);
  let rejected: unknown;
  let closed = false;
  const closing = (t.s as unknown as { close(): Promise<void> }).close().then(
    () => {
      closed = true;
    },
    (e: unknown) => {
      rejected = e;
    },
  );
  // The replacement never ends (manual end mode) and has the same throwing getter: the 1 s bound ends the wait.
  await clock.advance(1000);
  await closing;
  assert.equal(rejected, undefined, `close() rejected: ${String(rejected)}`);
  assert.equal(closed, true);
});

// ---- 7c.38 to 7c.46: spares of one-job executors (ADR 0024 sections 2 and 8) ----------------------------------------

type Warmable = { warm(): void };
const warm = (t: { s: unknown }) => (t.s as Warmable).warm();
const sourcesOf = (f: Factory) =>
  f.execs.flatMap((e) => e.sent.map((j) => (j as { source: string }).source));

test("7c.38 a blocked factory refuses a job even when an idle one-job spare is ready", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false });
  prepare(f);
  let state: ReturnType<Blocked>;
  withBlocked(f, () => state);
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  warm(t);
  await flush();
  assert.equal(t.s.executors.spare, 2, "the spares did not start");
  state = { message: MESSAGE, fix: "f" };
  const attempts = f.attempts;
  const b = t.run("b");
  await flush();
  // A one-job child ends after its job, and with the helper down that end cannot be shown: the spare must not take it.
  assert.deepEqual(
    sourcesOf(f),
    [],
    "a one-job spare was handed a job while the factory was blocked",
  );
  assert.ok(b.done, "the job was neither run nor refused");
  const out = b.value as Fail & { error: { minted?: boolean } };
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, MESSAGE);
  assert.equal(out.error.minted, true);
  assert.equal(Object.hasOwn(out.error, "retryAfterMs"), false);
  const { unavailableReason } = (await import("../src/scheduler.ts")) as {
    unavailableReason(e: object): string | undefined;
  };
  assert.equal(unavailableReason(out.error), "operator");
  assert.equal(f.attempts, attempts, "a blocked factory was asked to start");
  assert.deepEqual(t.kindsOf("start-failed"), []);
  assert.deepEqual(t.kindsOf("backoff-entered"), []);
});

test("7c.39 a blocked factory still gives a job to an idle reusable executor", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  prepare(f);
  let state: ReturnType<Blocked>;
  withBlocked(f, () => state);
  const t = await build(f, clock, { size: 2, maxWorkers: 2 });
  warm(t);
  await flush();
  assert.equal(t.s.executors.spare, 2);
  state = { message: MESSAGE, fix: "f" };
  const b = t.run("b");
  await flush();
  assert.deepEqual(sourcesOf(f), ["b"], "a reusable idle executor did not take the job");
  assert.equal(b.done, false);
});

// Starts that are not yet ready, read at every start the factory makes.
function countStarting(f: Factory) {
  const state = { max: 0, ready: new Set<unknown>() };
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot);
    const becomeReady = e.becomeReady.bind(e);
    e.becomeReady = () => {
      state.ready.add(e);
      becomeReady();
    };
    state.max = Math.max(state.max, f.execs.filter((x) => !state.ready.has(x) && !x.gone).length);
    return e;
  };
  return state;
}

test("7c.40 at most size children are starting at once while one-job children run", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false, autoReady: false });
  prepare(f);
  const starting = countStarting(f);
  const t = await build(f, clock, { size: 2, maxWorkers: 9 });
  warm(t);
  await flush();
  assert.equal(f.execs.length, 2);
  const a = t.run("a");
  const b = t.run("b");
  await flush();
  assert.deepEqual(sourcesOf(f).sort(), ["a", "b"], "the calls did not take the starting spares");
  assert.equal(
    f.execs.length,
    2,
    "replacements started while their predecessors were still starting",
  );
  assert.ok(starting.max <= 2, "children starting at once: " + starting.max);
  for (const e of [...f.execs]) e.becomeReady();
  await flush();
  // The calls' children were still starting when taken; once ready they are spent, and their spares are due now.
  assert.equal(f.execs.length, 4, "no spares started when the calls' children became ready");
  assert.ok(starting.max <= 2, "children starting at once after ready: " + starting.max);
  f.execs[0]?.done();
  await flush();
  assert.ok(f.execs.length > 2, "no spare started once a child ended");
  assert.ok(starting.max <= 2, "children starting at once after the end: " + starting.max);
  assert.equal(a.done, true);
  assert.equal(b.done, false);
});

test("7c.41 a spare that fails to start is replaced when the backoff ends and a one-job call has ended", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false });
  prepare(f);
  f.throwOn = (n) => (n === 2 ? new Error("no start") : undefined);
  const t = await build(f, clock, { size: 1, maxWorkers: 2 });
  warm(t);
  await flush();
  const a = t.run("a");
  await flush();
  assert.equal(f.attempts, 2, "the replacement was not attempted");
  assert.equal(t.kindsOf("backoff-entered").length, 1);
  // The end of the job asks for a warm replacement again, which the backoff holds back.
  f.execs[0]?.done();
  await flush();
  assert.equal(a.done, true);
  assert.equal(f.attempts, 2, "a start was attempted during the backoff");
  await clock.advance(1000);
  assert.equal(t.kindsOf("backoff-left").length, 1);
  assert.equal(f.attempts, 3, "no spare after the backoff: the end of the job did not ask for one");
  assert.equal(t.s.executors.spare, 1);
});

test("7c.42 a scheduler in backoff starts no spare, with a spare taken or a call ended", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false });
  prepare(f);
  f.throwOn = (n) => (n === 3 ? new Error("no start") : undefined);
  const t = await build(f, clock, { size: 2, maxWorkers: 4 });
  warm(t);
  await flush();
  const a = t.run("a");
  await flush();
  assert.equal(f.attempts, 3);
  assert.equal(t.kindsOf("backoff-entered").length, 1);
  // The second ready spare takes a call during the backoff; that is no reason to start a child.
  const b = t.run("b");
  await flush();
  assert.deepEqual(sourcesOf(f).sort(), ["a", "b"]);
  assert.equal(f.attempts, 3, "a spare was started during the backoff");
  f.execs[0]?.done();
  await flush();
  assert.equal(a.done, true);
  assert.equal(f.attempts, 3, "a spare was started during the backoff after a call ended");
  await clock.advance(1000);
  assert.equal(t.kindsOf("backoff-left").length, 1);
  assert.equal(f.attempts, 5, "the spares were not refilled when the backoff ended");
  assert.equal(t.s.executors.spare, 2);
  assert.equal(b.done, false);
});

test("7c.43 backingOff counts the spares a backoff holds back, not the busy one-job children", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false });
  prepare(f);
  f.throwOn = (n) => (n === 3 ? new Error("no start") : undefined);
  const t = await build(f, clock, { size: 2, maxWorkers: 4 });
  warm(t);
  await flush();
  assert.equal(t.s.executors.backingOff, 0);
  t.run("a");
  await flush();
  assert.equal(t.kindsOf("backoff-entered").length, 1);
  assert.equal(t.s.executors.backingOff, 1, "one spare is missing");
  t.run("b");
  await flush();
  assert.equal(t.s.executors.backingOff, 2, "both spares are missing");
  await clock.advance(1000);
  assert.equal(t.s.executors.backingOff, 0);
});

test("7c.44 a one-job child is ended before its outcome is reported: no second job reaches it", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false });
  const tree = { token: "T1", tenant: "a" };
  let t!: Awaited<ReturnType<typeof makeSched>>;
  // A compose import that answers before its child job settles, as a forwarder whose front gave up on the child would.
  const imports = {
    compose: {
      invoke: async () => {
        void t.submit({ source: "C", tree: { ...tree, nested: true } });
        return new Uint8Array(0);
      },
    },
  };
  t = await makeSched({ size: 2, maxWorkers: 4, factory: f, clock });
  void t.submit({ source: "P", tree, imports });
  await flush();
  const holder = (name: string) =>
    f.execs.find((e) => e.sent.some((j) => (j as { source: string }).source === name));
  const pe = holder("P");
  assert.ok(pe, "P started");
  pe.bridge(1, "compose");
  await flush();
  assert.ok(holder("C"), "C started");
  assert.equal(pe.replies.length, 1, "P got its reply");
  void t.submit({ source: "R", tree: { token: "T2", tenant: "b" } });
  await flush();
  assert.equal(holder("R"), undefined, "R waits");
  pe.done();
  await flush();
  assert.deepEqual(
    pe.sent.map((j) => (j as { source: string }).source),
    ["P"],
    "a used one-job child was handed another job",
  );
  assert.equal(pe.endCalls, 1);
});

// A stray done: the executor answered with a reply nobody read. Ending the composed child inside the settle schedules a
// queued job, so the used executor must already be ended by then, whether it is a one-job child or a reusable one.
for (const [n, label, reusable] of [
  ["7c.45", "a one-job", false],
  ["7c.46", "a reusable", true],
] as const) {
  test(
    n +
      " a stray done on " +
      label +
      " executor is a breach, and the executor is ended before a queued job can reach it",
    async () => {
      const clock = new FakeClock();
      const f = fakeFactory({ reusable });
      const tree = { token: "T1", tenant: "a" };
      const events: ExecutorEvent[] = [];
      let t!: Awaited<ReturnType<typeof makeSched>>;
      // A compose import that answers before its child settles, so P's settle ends C and schedules inside it.
      const imports = {
        compose: {
          invoke: async () => {
            void t.submit({ source: "C", tree: { ...tree, nested: true } });
            return new Uint8Array(0);
          },
        },
      };
      t = await makeSched({
        size: 2,
        maxWorkers: 4,
        factory: f,
        clock,
        onEvent: (e) => void events.push(e as ExecutorEvent),
      });
      const p = t.submit({ source: "P", tree, imports });
      await flush();
      const holder = (name: string) =>
        f.execs.find((e) => e.sent.some((j) => (j as { source: string }).source === name));
      const pe = holder("P");
      assert.ok(pe, "P started");
      pe.bridge(1, "compose");
      await flush();
      assert.ok(holder("C"), "C started");
      void t.submit({ source: "R", tree: { token: "T2", tenant: "b" } });
      await flush();
      assert.equal(holder("R"), undefined, "R waits");
      pe.post({ t: "done", outcome: { ok: true, value: bytes("ok") }, stray: true });
      await flush();
      assert.equal(p.done, true, "the outcome the executor finished with stands");
      assert.equal(
        code(p.value),
        "ok",
        "the outcome the executor finished with is the one that stands",
      );
      const breaches = events.filter((e) => e.kind === "protocol-breach") as (ExecutorEvent & {
        classification?: string;
        security?: boolean;
      })[];
      assert.equal(breaches.length, 1, "one protocol-breach, got " + JSON.stringify(events));
      assert.equal(breaches[0]?.classification, "unread-reply");
      assert.equal(breaches[0]?.security, true);
      assert.equal(pe.endCalls, 1, "the executor was ended once");
      assert.deepEqual(
        pe.sent.map((j) => (j as { source: string }).source),
        ["P"],
        "a queued job reached the executor that sent a stray reply",
      );
    },
  );
}

// ---- 7c.47: the ready-time refill goes through the guarded loop (ADR 0024 slice 7, task 8) ---------------------------
// A one-job child taken while still starting stops counting as a spare when it turns ready; the refill then must meet the
// blocked factory, the backoff and a closed pool like any other start.
async function twoTakenStarting(blockedOn: () => ReturnType<Blocked>) {
  const clock = new FakeClock();
  const f = fakeFactory({ reusable: false, autoReady: false });
  prepare(f);
  withBlocked(f, blockedOn);
  const t = await build(f, clock, { size: 2, maxWorkers: 9 });
  warm(t);
  await flush();
  const a = t.run("a");
  const b = t.run("b");
  await flush();
  assert.deepEqual(sourcesOf(f).sort(), ["a", "b"], "the calls did not take the starting spares");
  assert.equal(f.attempts, 2);
  return { clock, f, t, a, b };
}

test("7c.47a a blocked factory is not asked for spares when the calls' children turn ready", async () => {
  let state: ReturnType<Blocked>;
  const { f, t } = await twoTakenStarting(() => state);
  state = { message: MESSAGE, fix: "f" };
  for (const e of [...f.execs]) e.becomeReady();
  await flush();
  assert.equal(f.attempts, 2, "a blocked factory was asked to start a spare at ready");
  assert.deepEqual(t.kindsOf("start-failed"), []);
});

test("7c.47b no spare starts at ready during a backoff, and they start when it ends", async () => {
  const { clock, f, t } = await twoTakenStarting(() => undefined);
  const execs = f.execs;
  // A child that dies before ready is a failed start: the backoff begins.
  (execs[1] as X).exitWith({ cause: "exit" });
  await flush();
  assert.equal(
    t.kindsOf("backoff-entered").length,
    1,
    "the crash before ready did not enter a backoff",
  );
  const attempts = f.attempts;
  execs[0]?.becomeReady();
  await flush();
  assert.equal(f.attempts, attempts, "a spare started at ready during the backoff");
  await clock.advance(1000);
  assert.equal(t.kindsOf("backoff-left").length, 1);
  assert.ok(f.attempts > attempts, "no spare started once the backoff ended");
});

test("7c.47c a closed pool starts no spare when the calls' children turn ready", async () => {
  const { clock, f, t } = await twoTakenStarting(() => undefined);
  const closing = (t.s as unknown as { close(): Promise<void> }).close();
  for (const e of [...f.execs]) e.becomeReady();
  await flush();
  assert.equal(f.attempts, 2, "a closed pool started a spare at ready");
  await clock.advance(120_000);
  await closing;
});
