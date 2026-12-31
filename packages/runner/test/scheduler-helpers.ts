// A fake executor, fake time and one adapter to src/scheduler.ts, for the scheduler's tests: no thread, no wasm.
//
// ASSUMED SEAM (ADR 0023 section 9, note section 10; the scheduler and its seam are internal, so a rename is a one-place
// edit here). The scheduler module exports createScheduler(options) with
//   options: { factory, size, maxWorkers, maxQueue?, onEvent?, now?, setTimeout?, clearTimeout? }
//   returns: { submit(job): Promise<Outcome>, executors: ExecutorCounts (a getter), close(): Promise<void> }
//   job:     { kind: "run", source, input, imports?, correlationId?, deadlineMs, signal?, bytes? }
// Slice 3 adds options.maxQueuedBytes and job.bytes: a job counts `bytes` from the moment it is admitted until it is
// handed to an executor or settles; a job that would take the total over maxQueuedBytes is refused unavailable.
// Fair queueing per caller key (ADR 0023 amendment 2026-12-04, #301) adds, all ASSUMED the same way:
//   options.maxRunningPerKey    integer 1..size, default max(1, size - 1)
//   job.tree                    { token, tenant, nested? }; a job without one is in a single keyless group
//   reserve(bytes, waits, tree?) and wouldWait(tree?) take the call's tree
// A job is told apart by its `source`, which the fake executor records (WorkerJob has no correlation id).
// The factory's start(slot) returns an executor or throws. An executor has
//   ready: Promise<void>        resolves when the worker is up; never rejects (an exit before it goes to onExit)
//   send(job)                   one job; the scheduler may call it before ready (the worker queues it)
//   onMessage(cb)               raw messages; this suite sends today's {t:"done"|"bridge"} shapes
//   reply(id, r)                the answer to a {t:"bridge"} request
//   end()                       the scheduler's kill; does not settle ended by itself
//   ended: Promise<void>        settles only when the end is observed
//   onExit(cb)                  an end the scheduler did not ask for; cb({cause: "exit"|"error"|"messageerror", message?})
//   reusable: boolean
// and a start(slot) is only ever called for a slot that is free: not live, not ending, not lost.
import assert from "node:assert/strict";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";

export type Ev = {
  kind: string;
  slot: number | null;
  correlationId: string | null;
  classification: string;
  security: boolean;
  dropped: number;
  fix?: string;
  untrustedHead?: string;
};
export type Counts = { live: number; spare: number; lost: number; backingOff: number };
export type Tree = { token: string; tenant: string; nested?: boolean };
export type JobSpec = {
  tree?: Tree;
  deadlineMs?: number;
  correlationId?: string;
  source?: string;
  input?: Uint8Array;
  imports?: Record<string, Record<string, unknown>>;
  signal?: AbortSignal;
  bytes?: number; // what the job counts against maxQueuedBytes while it waits (ADR 0023 section 8)
  reservation?: Reservation; // taken with reserve() before submit, as the pool does before it copies
};
export type Reservation = { release(): void; enter(): void };
export type Sched = {
  submit(job: JobSpec): Promise<Outcome<Uint8Array>>;
  readonly executors: Counts;
  close(): Promise<void>;
};

export const flush = async () => {
  // Two turns of the real event loop: every promise chain the scheduler runs is a microtask chain.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

// Time the scheduler reads through its options; advance() runs due timers in order, at their own instants.
export class FakeClock {
  t = 0;
  #seq = 0;
  #timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms = 0): number => {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  };
  clearTimeout = (id: unknown) => void this.#timers.delete(id as number);
  get pending() {
    return this.#timers.size;
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (let guard = 0; guard < 10_000; guard++) {
      await flush();
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
    this.t = end;
    await flush();
  }
}

export class FakeExec {
  readonly reusable: boolean;
  sent: unknown[] = [];
  replies: { id: number; r: unknown }[] = [];
  endCalls = 0;
  readonly ready: Promise<void>;
  readonly ended: Promise<void>;
  #ready!: () => void;
  #end!: () => void;
  #msg?: (m: unknown) => void;
  #exit?: (e: { cause: string; message?: string }) => void;
  gone = false;
  finished = 0; // jobs answered with done()
  readonly slot: number;
  readonly auto: boolean;
  constructor(slot: number, auto: boolean, autoReady: boolean, reusable = true) {
    this.reusable = reusable;
    this.slot = slot;
    this.auto = auto;
    this.ready = new Promise((r) => {
      this.#ready = r;
    });
    this.ended = new Promise((r) => {
      this.#end = r;
    });
    if (autoReady) this.#ready();
  }
  send(job: unknown) {
    this.sent.push(job);
  }
  onMessage(cb: (m: unknown) => void) {
    this.#msg = cb;
  }
  onExit(cb: (e: { cause: string; message?: string }) => void) {
    this.#exit = cb;
  }
  reply(id: number, r: unknown) {
    this.replies.push({ id, r });
  }
  end() {
    this.endCalls++;
    if (this.auto) queueMicrotask(() => this.settleEnd());
  }
  // Test controls.
  becomeReady() {
    this.#ready();
  }
  settleEnd() {
    this.gone = true;
    this.#end();
  }
  post(m: unknown) {
    this.#msg?.(m);
  }
  get busy() {
    return this.sent.length > this.finished && !this.gone && this.endCalls === 0;
  }
  done(outcome: Outcome<Uint8Array> = { ok: true, value: bytes("ok") }) {
    this.finished++;
    this.post({ t: "done", outcome, stray: false });
  }
  // A request on the named import. The function and arguments are ones the dispatch module accepts for that interface, so
  // a slot can block on an import other than compose.
  bridge(id = 1, iface = "compose") {
    const call: Record<string, { fn: string; args: unknown[] }> = {
      compose: { fn: "invoke", args: ["verb", new Uint8Array(0)] },
      event: { fn: "publish", args: ["topic", "kind", "{}"] },
    };
    const c = call[iface];
    assert.ok(c, "bridge(): no request shape for the interface " + iface);
    this.post({ t: "bridge", id, iface, fn: c.fn, args: c.args });
  }
  // An end nobody asked for: the exit is observed, so the end is too.
  crash(cause: "exit" | "error" | "messageerror" = "exit", message?: string) {
    assert.equal(this.endCalls, 0, "crash() on an executor the scheduler already ended");
    this.#exit?.({ cause, message });
    this.settleEnd();
  }
}

export type FactoryOpts = {
  endMode?: "auto" | "manual"; // auto: end() settles ended at once
  autoReady?: boolean; // default true
  reusable?: boolean; // default true: an executor that is not reusable ends after one job
};
export function fakeFactory(o: FactoryOpts = {}) {
  const execs: FakeExec[] = [];
  const occupied = new Map<number, FakeExec | "failed">();
  const violations: string[] = [];
  const f = {
    execs,
    attempts: 0,
    // Called with the attempt number; a truthy return makes start() throw it.
    throwOn: (_n: number, _slot: number): Error | undefined => undefined,
    autoReady: o.autoReady ?? true,
    violations,
    start(slot: number) {
      f.attempts++;
      const held = occupied.get(slot);
      if (held && !(held !== "failed" && held.gone)) {
        violations.push("start(" + slot + ") on a slot that is still held");
      }
      const err = f.throwOn(f.attempts, slot);
      if (err) {
        occupied.delete(slot);
        throw err;
      }
      const e = new FakeExec(
        slot,
        (o.endMode ?? "auto") === "auto",
        f.autoReady,
        o.reusable ?? true,
      );
      occupied.set(slot, e);
      execs.push(e);
      return e;
    },
    // The executor that holds a job now.
    busy: () => execs.find((e) => e.busy),
    check() {
      assert.deepEqual(violations, []);
    },
  };
  return f;
}
export type Factory = ReturnType<typeof fakeFactory>;

export async function loadScheduler(): Promise<{
  createScheduler: (o: Record<string, unknown>) => Sched;
}> {
  let ns: Record<string, unknown>;
  try {
    // A variable specifier: the module does not exist yet, and a literal path would fail typecheck, not the test.
    const path = "../src/scheduler.ts";
    ns = (await import(path)) as Record<string, unknown>;
  } catch (e) {
    assert.fail("src/scheduler.ts must exist and load: " + (e as Error).message);
  }
  assert.equal(
    typeof ns.createScheduler,
    "function",
    "src/scheduler.ts must export createScheduler",
  );
  return ns as never;
}

export type MakeOpts = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  maxQueuedBytes?: number; // ASSUMED: a scheduler option; absent means no byte ceiling at the scheduler
  maxRunningPerKey?: number; // ASSUMED: the per-key running share; absent means the scheduler's default
  factory: Factory;
  clock: FakeClock;
  onEvent?: ((e: Ev) => void) | null; // null: leave the option out, so the default sink runs
};
// onEvent's events are kept with the fake instant they arrived at.
export async function makeSched(o: MakeOpts) {
  const { createScheduler } = await loadScheduler();
  const events: (Ev & { at: number })[] = [];
  const opts: Record<string, unknown> = {
    factory: o.factory,
    size: o.size ?? 1,
    maxWorkers: o.maxWorkers ?? o.size ?? 1,
    now: o.clock.now,
    setTimeout: o.clock.setTimeout,
    clearTimeout: o.clock.clearTimeout,
  };
  if (o.maxQueue !== undefined) opts.maxQueue = o.maxQueue;
  if (o.maxQueuedBytes !== undefined) opts.maxQueuedBytes = o.maxQueuedBytes;
  if (o.maxRunningPerKey !== undefined) opts.maxRunningPerKey = o.maxRunningPerKey;
  if (o.onEvent !== null) {
    opts.onEvent = (e: Ev) => {
      events.push({ ...e, at: o.clock.now() });
      return o.onEvent?.(e);
    };
  }
  const s = createScheduler(opts);
  const submit = (j: JobSpec = {}) => {
    const p = s.submit({
      kind: "run",
      source: j.source ?? "function invoke() {}",
      input: j.input ?? bytes(""),
      imports: j.imports,
      correlationId: j.correlationId,
      deadlineMs: j.deadlineMs ?? 60_000,
      signal: j.signal,
      bytes: j.bytes, // ASSUMED: a job's byte cost, counted by the scheduler while the job is queued
      reservation: j.reservation,
      tree: j.tree,
    } as never);
    return watch(p);
  };
  return {
    s,
    submit,
    reserve: (n: number, waits = false, tree?: Tree) =>
      (
        s as unknown as { reserve(n: number, w: boolean, t?: Tree): Reservation | undefined }
      ).reserve(n, waits, tree),
    wouldWait: (tree?: Tree) => (s as unknown as { wouldWait(t?: Tree): boolean }).wouldWait(tree),
    backoffRefusal: (tree?: Tree) =>
      (s as unknown as { backoffRefusal(t?: Tree): Outcome<never> | undefined }).backoffRefusal(
        tree,
      ),
    events,
    counts: () => ({ ...s.executors }) as Counts,
    close: () => s.close(),
  };
}

// A promise read without awaiting it, so a test can ask "has it settled yet" after fake time moves.
export function watch<T>(p: Promise<T>) {
  const w = { done: false, value: undefined as T | undefined };
  p.then((v) => {
    w.done = true;
    w.value = v;
  });
  return w;
}
export const code = (o: Outcome<unknown> | undefined) =>
  o === undefined ? "pending" : o.ok ? "ok" : o.error.code;

// close() waits for calls in flight, which end at their own deadline: move the fake clock past them.
export async function finish(t: { close(): Promise<void> }, clock: FakeClock) {
  const closing = t.close();
  await clock.advance(120_000);
  await closing;
}

export const kinds = (evs: { kind: string }[]) => evs.map((e) => e.kind);

// A fake factory that also logs which job each executor was handed, in the order the scheduler started them. A job is
// named by its source, so a test says submit({ source: "a1" }) and reads starts() back.
export function tracedFactory(o: FactoryOpts = {}) {
  const f = fakeFactory(o);
  const log: string[] = [];
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot);
    const send = e.send.bind(e);
    e.send = (job: unknown) => {
      log.push((job as { source: string }).source);
      send(job);
    };
    return e;
  };
  return {
    f,
    starts: () => [...log],
    // The executor that holds the named job now.
    execOf(name: string) {
      const e = f.execs.find(
        (x) => x.busy && (x.sent.at(-1) as { source: string }).source === name,
      );
      assert.ok(e, "no executor holds " + name + "; started: " + log.join(","));
      return e;
    },
  };
}
