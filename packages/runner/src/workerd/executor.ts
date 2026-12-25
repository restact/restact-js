// The executor core of ADR 0026: one object is one slot. It admits one tree at a time, leases child ids, queues frames,
// holds a frame until its kind's bundle check passes, forwards the front's bridge and observes each child's end. It has no storage, timers, alarms or waitUntil so the
// object can hibernate (the retire hook the Durable Object supplies has timers, bounded in retire.ts), and no deadline
// of its own: the front's clock is the only one trusted (section 4). It counts the children whose run rejects and backs
// the slot off when they come too fast (killrate.ts). The Durable Object subclass that wraps this class,
// and the cloudflare:workers import, belong to the shipped script.
//
// A frame token may be reused once its frame has ended; it only has to be unique among the session's live frames.

import {
  type AdmitReason,
  type ChildEnd,
  type ChildTiming,
  classifyEnd,
  type RunRefusal,
} from "./diagnostics.ts";
import { createKillRate } from "./killrate.ts";

export type ChildKind = "js" | "wr" | "cc";
const KINDS: ReadonlySet<string> = new Set<ChildKind>(["js", "wr", "cc"]);
export const isChildKind = (v: unknown): v is ChildKind => typeof v === "string" && KINDS.has(v);

// Fixed: the verify error's text names bundle details that stay out of the front's answer.
export const BUNDLE_REFUSAL =
  "the executor's child bundle failed its integrity check; redeploy the executor script with the bundle shipped in the same @restact/runner version";

/** Whether a kind's bundle may load: the verdict once it is known, else a promise of it that never rejects. */
export type BundleCheck = (kind: ChildKind) => boolean | Promise<boolean>;

/** One check per kind, its verdict kept, so a bad bundle stays refused for as long as this lives. */
export function createBundleCheck(verify?: (kind: ChildKind) => unknown): BundleCheck {
  if (!verify) return () => true;
  const verdicts = new Map<ChildKind, boolean | Promise<boolean>>();
  return (kind) => {
    const known = verdicts.get(kind);
    if (known !== undefined) return known;
    const keep = (ok: boolean): boolean => {
      verdicts.set(kind, ok);
      return ok;
    };
    const pending = (async () => verify(kind))().then(
      () => keep(true),
      () => keep(false),
    );
    verdicts.set(kind, pending);
    return pending;
  };
}

/** Platform limit of concurrent Dynamic Worker invocations per Durable Object, and so ids in flight per slot. */
const MAX_IN_FLIGHT = 10;
/** Waiters per slot: frames waiting for an id plus trees waiting in admit. The next one is refused with nothing run. */
const MAX_WAITING = 16;
/** The rejection an inline abortIsolate() produces; it marks the isolate's end, not a failure to retire. */
const ABORT_MESSAGE = "abortIsolate() was called.";
/** Quarantined ids per executor instance, across kinds. Each may hold a live isolate, so the cap bounds the spend:
 * ids in flight plus quarantined stay under 20. Past it the instance refuses to start anything until it resets. */
const MAX_QUARANTINED = 10;

/** Bytes of frames waiting in one slot's queues. Isolates are shared with other objects, so one slot must not exhaust them. */
const MAX_HELD_BYTES = 32 * 1024 * 1024;

// Fixed, and it names no bound key: the text may reach a log the binding names must not.
export const ENV_REFUSAL =
  "the executor env must bind LOADER and nothing else: bind the worker loader as LOADER and remove every other binding";

/**
 * An executor's env may hold LOADER and nothing else: a further binding would give a child-adjacent isolate authority
 * it must never hold (ADR 0026 section 1). ownKeys also sees non-enumerable and symbol keys.
 */
export function checkExecutorEnv(env: unknown): void {
  if (typeof env !== "object" || env === null) throw new Error(ENV_REFUSAL);
  const keys = Reflect.ownKeys(env);
  if (keys.length > 1 || (keys.length === 1 && keys[0] !== "LOADER")) {
    throw new Error(ENV_REFUSAL);
  }
}

export type FrontBridge = {
  call(iface: string, fn: string, args: unknown): unknown;
  log(line: unknown): unknown;
  poll(seq: unknown): unknown;
};

type Forwarder = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): unknown;
  poll(seq: unknown): Promise<unknown>;
};

/** Shared with the executor, which flips it; the forwarder has no method that could. */
type Gate = { revoked: boolean };

// An RpcTarget exposes prototype methods only, so the forwarder keeps its state in # fields and takes its revocation from
// a gate the executor holds. Without a base it is a plain class, which the in-process tests use.
function forwarderClass(
  Base: new () => object,
): new (
  bridge: FrontBridge,
  gate: Gate,
) => Forwarder {
  return class extends Base implements Forwarder {
    readonly #bridge: FrontBridge;
    readonly #gate: Gate;
    constructor(bridge: FrontBridge, gate: Gate) {
      super();
      this.#bridge = bridge;
      this.#gate = gate;
    }
    async call(iface: string, fn: string, args: unknown): Promise<unknown> {
      if (this.#gate.revoked) throw new Error("child has ended");
      return await this.#bridge.call(iface, fn, args);
    }
    // The bridge's own promise, so the child's bounded wait covers both hops.
    log(line: unknown): unknown {
      return this.#gate.revoked ? undefined : this.#bridge.log(line);
    }
    async poll(seq: unknown): Promise<unknown> {
      if (this.#gate.revoked) throw new Error("child has ended");
      return await this.#bridge.poll(seq);
    }
  };
}

type ChildEntrypoint = {
  run(frame: Uint8Array, fwd: Forwarder, opts: unknown): Promise<unknown> | unknown;
};
type ChildStub = {
  getEntrypoint(name: string, options: { limits: { cpuMs: number } }): ChildEntrypoint;
};
export type Loader = { get(id: string, code: unknown): ChildStub };

export type ExecutorOptions = {
  build: string;
  slot: string;
  /** The platform's RpcTarget, so the forwarder a child receives crosses RPC by reference. Default: a plain class. */
  RpcTarget?: new () => object;
  code(kind: string): unknown;
  /** Asked before a frame's id is leased or its code is loaded. Default: every kind passes. */
  check?: BundleCheck;
  /** "L2" reuses isolates within the slot; "L1" retires the isolate after each call (needs `retire`). */
  reuse?: "L2" | "L1";
  /**
   * The injected abortIsolate hook. Under "L1" its promise settles when the old isolate's end is observed. The hook
   * must settle in bounded time: the slot stays busy until it does, and the executor has no timer of its own.
   * createRetire bounds it (#336).
   */
  retire?(id: string, stub: unknown): Promise<void>;
  /** The clock for the kill-rate rule, in milliseconds. Default: Date.now. Read at each use, never cached. */
  now?: () => number;
};

// `child`, `reason` and `end` are fixed-vocabulary diagnostics (diagnostics.ts); the front reads them only when a test run
// asks, and never passes them to a caller.
export type RunResult =
  | { kind: "result"; value: unknown; child?: ChildTiming }
  | {
      kind: "error";
      code: "unavailable" | "host-error";
      message: string;
      reason?: RunRefusal;
      end?: ChildEnd;
      child?: ChildTiming;
    };

export type AdmitResult =
  | { status: "admitted"; session: ExecutorSession }
  | { status: "busy" }
  | { status: "backoff" };
export type QueuedAdmitResult =
  | { status: "admitted"; session: ExecutorSession }
  | { status: "unavailable"; message: string; reason?: "backoff" | AdmitReason };

// Fixed: it names no slot, level or child text.
export const BACKOFF_MESSAGE = "executor backing off after repeated child ends: nothing ran";

const NOTHING_RAN = "executor unavailable, nothing ran";
const BACKOFF_REFUSAL: QueuedAdmitResult = Object.freeze({
  status: "unavailable",
  message: BACKOFF_MESSAGE,
  reason: "backoff",
});
// The reason is sent only to a front that asked for diagnostics, so the default answer is unchanged.
const unavailable = (why: string, reason: RunRefusal, diag: boolean): RunResult => ({
  kind: "error",
  code: "unavailable",
  message: `${why}: nothing ran`,
  ...(diag ? { reason } : {}),
});
// The reason goes out without diagnostics too: the front needs it to tell the operator.
const bundleRefused = (): RunResult => unavailable(BUNDLE_REFUSAL, "bundle-refused", true);

type QueuedFrame = {
  frame: Uint8Array;
  /** The length counted against the slot's cap, fixed when the frame was accepted. */
  bytes: number;
  bridge: FrontBridge;
  cpuMs: number;
  kind: ChildKind;
  opts: unknown;
  token: string;
  /** The front asked for diagnostics: the answer carries the fixed-vocabulary fields of RunResult. */
  diag: boolean;
  /** Set while the frame's bytes count against the slot's cap. */
  held: boolean;
  resolve(r: RunResult): void;
};

type Waiter = { resolve(r: QueuedAdmitResult): void; signal?: AbortSignal; onAbort?: () => void };

type Quarantine = Record<ChildKind, Set<number>>;

/** What a session may ask of its executor. Held privately by the session; nothing public exposes it. */
type Host = {
  loader(): Loader;
  check: BundleCheck;
  options: Readonly<Required<Pick<ExecutorOptions, "build" | "slot" | "code">>> & {
    reuse: "L2" | "L1";
    forwarder: new (bridge: FrontBridge, gate: Gate) => Forwarder;
    retire?: ExecutorOptions["retire"];
  };
  /** Ids whose retirement failed. They live as long as the executor and are never leased again. */
  quarantine: Quarantine;
  /** Bytes of queued frames, across the slot's sessions. */
  bytes: { held: number };
  /** Trees waiting in admit, which share the cap with queued frames. */
  waiting(): number;
  /** Lets the executor count the session's queued frames toward the same cap. */
  bindQueued(count: () => number): void;
  free(session: ExecutorSession): void;
  /** A child's run rejected: a CPU end, a memory end or a child that threw. */
  kill(): void;
  /** The executor's clock, for the wall time of a child's run. */
  now(): number;
  /** Ids this executor object has started, so a first use can be told from a reuse. */
  started: Set<string>;
  backingOff(): boolean;
};

// Only the executor holds this, so a session cannot be built anywhere else.
const MINT = Symbol("session");

export class Executor {
  readonly #env: Record<string, unknown>;
  readonly #o: Host["options"];
  readonly #quarantine: Quarantine = { js: new Set(), wr: new Set(), cc: new Set() };
  readonly #waiters: Waiter[] = [];
  #session: ExecutorSession | undefined;
  #queuedFrames: () => number = () => 0;
  readonly #bytes = { held: 0 };
  readonly #started = new Set<string>();
  readonly #kills = createKillRate();
  readonly #now: () => number;
  readonly #check: BundleCheck;

  // ctx is not read: storage, alarms and waitUntil stay unused so the object can hibernate.
  constructor(_ctx: unknown, env: Record<string, unknown>, opts: ExecutorOptions) {
    checkExecutorEnv(env);
    const reuse = opts.reuse ?? "L2";
    if (reuse !== "L2" && reuse !== "L1") throw new Error("executor reuse must be L2 or L1");
    // Without retire, L1 would quietly behave as L2 and a verb's state would persist across callers.
    if (reuse === "L1" && typeof opts.retire !== "function") {
      throw new Error("executor reuse L1 needs a retire function");
    }
    this.#env = env;
    this.#check = opts.check ?? (() => true);
    const now = opts.now;
    this.#now = typeof now === "function" ? now : () => Date.now();
    // Copied so the caller cannot change reuse or retire after construction.
    this.#o = Object.freeze({
      build: opts.build,
      slot: opts.slot,
      code: opts.code,
      reuse,
      retire: opts.retire,
      forwarder: forwarderClass(opts.RpcTarget ?? Object),
    });
  }

  /** Takes the slot if it is free and nobody is waiting; never queues. */
  async tryAdmit(): Promise<AdmitResult> {
    if (this.#backingOff()) return { status: "backoff" };
    if (this.#session || this.#waiters.length > 0) return { status: "busy" };
    return { status: "admitted", session: this.#open() };
  }

  /** Queues FIFO until the slot is free. The caller ends the wait with `signal`. */
  admit(opts: { signal?: AbortSignal } = {}): Promise<QueuedAdmitResult> {
    const { signal } = opts;
    const refused = (reason: AdmitReason): QueuedAdmitResult => ({
      status: "unavailable",
      message: NOTHING_RAN,
      reason,
    });
    if (this.#backingOff()) return Promise.resolve(BACKOFF_REFUSAL);
    if (signal?.aborted) return Promise.resolve(refused("aborted"));
    if (!this.#session && this.#waiters.length === 0) {
      return Promise.resolve({ status: "admitted", session: this.#open() });
    }
    if (this.#waiters.length + this.#queuedFrames() >= MAX_WAITING)
      return Promise.resolve(refused("queue-full"));
    return new Promise((resolve) => {
      const w: Waiter = { resolve, signal };
      if (signal) {
        w.onAbort = () => {
          const i = this.#waiters.indexOf(w);
          if (i >= 0) this.#waiters.splice(i, 1);
          resolve(refused("aborted"));
        };
        signal.addEventListener("abort", w.onAbort, { once: true });
      }
      this.#waiters.push(w);
    });
  }

  #free(session: ExecutorSession): void {
    // A session that is not the holder frees nothing, so a stale or forged one cannot open the slot to a second tree.
    if (this.#session !== session) return;
    this.#session = undefined;
    this.#queuedFrames = () => 0;
    // The executor has no timer to wake a waiter when the backoff ends, so every waiter is refused now.
    if (this.#backingOff()) {
      for (const x of this.#waiters.splice(0)) {
        if (x.signal && x.onAbort) x.signal.removeEventListener("abort", x.onAbort);
        x.resolve(BACKOFF_REFUSAL);
      }
      return;
    }
    const w = this.#waiters.shift();
    if (!w) return;
    if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
    w.resolve({ status: "admitted", session: this.#open() });
  }

  #backingOff(): boolean {
    return this.#kills.backingOff(this.#now());
  }

  #open(): ExecutorSession {
    const host: Host = {
      loader: () => this.#env.LOADER as Loader,
      check: this.#check,
      options: this.#o,
      bytes: this.#bytes,
      quarantine: this.#quarantine,
      waiting: () => this.#waiters.length,
      bindQueued: (count) => {
        this.#queuedFrames = count;
      },
      free: (s) => this.#free(s),
      kill: () => this.#kills.kill(this.#now()),
      now: () => this.#now(),
      started: this.#started,
      backingOff: () => this.#backingOff(),
    };
    const s = new ExecutorSession(MINT, host);
    this.#session = s;
    return s;
  }
}

export class ExecutorSession {
  readonly #host: Host;
  #released = false;
  #freed = false;
  #inFlight = 0;
  // Ids leased in this session, per kind, including ones whose isolate is still retiring.
  readonly #used: Record<ChildKind, Set<number>> = { js: new Set(), wr: new Set(), cc: new Set() };
  readonly #tokens = new Set<string>();
  // Running frames' forwarder gates, by token.
  readonly #gates = new Map<string, Gate>();
  readonly #queue: QueuedFrame[] = [];
  // The pending check the queue's head waits on, so it is listened to once.
  #awaiting: Promise<boolean> | undefined;

  /** @internal Only the executor can call this; it holds the key. */
  constructor(mint: symbol, host: Host) {
    if (mint !== MINT) throw new Error("an executor session is made by admit");
    this.#host = host;
    host.bindQueued(() => this.#queue.length);
  }

  run(
    frame: Uint8Array,
    bridge: FrontBridge,
    cpuMs: unknown,
    kind: unknown,
    opts?: unknown,
  ): Promise<RunResult> {
    const diag =
      typeof opts === "object" &&
      opts !== null &&
      (opts as { diagnose?: unknown }).diagnose === true;
    if (this.#released) return Promise.resolve(unavailable("session released", "released", diag));
    if (this.#capped())
      return Promise.resolve(
        unavailable("executor quarantine cap reached", "quarantine-cap", diag),
      );
    if (this.#host.backingOff())
      return Promise.resolve(unavailable("executor backing off", "backing-off", diag));
    // The kind becomes part of an isolate id and picks the code, so only the three known values pass.
    if (!isChildKind(kind))
      return Promise.resolve(unavailable("unknown child kind", "bad-kind", diag));
    // A child without a CPU limit could burn unbounded, and a fraction may truncate to 0 on the platform.
    if (typeof cpuMs !== "number" || !Number.isSafeInteger(cpuMs) || cpuMs < 1) {
      return Promise.resolve(unavailable("no usable cpuMs", "bad-cpu", diag));
    }
    // The front names a frame by token because an object does not survive RPC identity.
    const token =
      typeof opts === "object" && opts !== null ? (opts as { token?: unknown }).token : undefined;
    if (typeof token !== "string")
      return Promise.resolve(unavailable("no frame token", "bad-token", diag));
    if (this.#tokens.has(token))
      return Promise.resolve(unavailable("duplicate frame token", "duplicate-token", diag));
    // The byte cap counts a byte array's length; any other value has no length the cap can trust.
    if (!(frame instanceof Uint8Array))
      return Promise.resolve(unavailable("frame is not bytes", "bad-frame", diag));
    const bytes = frame.byteLength;
    if (bytes > MAX_HELD_BYTES)
      return Promise.resolve(unavailable("frame over the byte cap", "frame-too-big", diag));
    return new Promise<RunResult>((resolve) => {
      const item: QueuedFrame = {
        frame,
        bytes,
        bridge,
        cpuMs,
        kind,
        opts,
        token,
        diag,
        held: false,
        resolve,
      };
      // Only a frame that could start now asks for its verdict here; a queued one is asked when it reaches the head.
      const free = this.#queue.length === 0 && this.#inFlight < MAX_IN_FLIGHT;
      const checked = free ? this.#host.check(kind) : undefined;
      if (checked === true) {
        this.#tokens.add(token);
        this.#start(item);
      } else if (checked === false) {
        resolve(bundleRefused());
      } else if (this.#queue.length + this.#host.waiting() >= MAX_WAITING) {
        resolve(unavailable("executor queue full", "queue-full", diag));
      } else if (this.#host.bytes.held + bytes > MAX_HELD_BYTES) {
        // Queued frames sit in this isolate, which other objects share, so the slot's total is capped.
        resolve(unavailable("executor byte cap reached", "byte-cap", diag));
      } else {
        this.#tokens.add(token);
        item.held = true;
        this.#host.bytes.held += bytes;
        this.#queue.push(item);
        this.#drain();
      }
    });
  }

  /** A queued frame never starts. A running frame loses its forwarder at once; its id frees only when the child's end is observed. */
  cancel(token: unknown): void {
    if (typeof token !== "string") return;
    const gate = this.#gates.get(token);
    if (gate) gate.revoked = true;
    const i = this.#queue.findIndex((q) => q.token === token);
    if (i < 0) return;
    const [q] = this.#queue.splice(i, 1);
    if (!q) return;
    this.#unhold(q);
    this.#tokens.delete(q.token);
    q.resolve(unavailable("frame cancelled", "cancelled", q.diag));
    // The one cancelled may have been a head waiting for its check, with ids free behind it.
    this.#drain();
  }

  /** The front is done with the tree. The slot frees once every child has ended. */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    for (const q of this.#queue.splice(0)) {
      this.#unhold(q);
      this.#tokens.delete(q.token);
      q.resolve(unavailable("session released", "released", q.diag));
    }
    this.#maybeFree();
  }

  #unhold(q: QueuedFrame): void {
    if (!q.held) return;
    q.held = false;
    this.#host.bytes.held -= q.bytes;
  }

  #maybeFree(): void {
    if (this.#released && this.#inFlight === 0 && !this.#freed) {
      this.#freed = true;
      this.#host.free(this);
    }
  }

  #capped(): boolean {
    const q = this.#host.quarantine;
    return q.js.size + q.wr.size + q.cc.size >= MAX_QUARANTINED;
  }

  #lease(kind: ChildKind): number {
    const used = this.#used[kind];
    const bad = this.#host.quarantine[kind];
    let k = 0;
    while (used.has(k) || bad.has(k)) k++;
    used.add(k);
    this.#inFlight++;
    return k;
  }

  #end(kind: ChildKind, k: number): void {
    this.#used[kind].delete(k);
    this.#inFlight--;
  }

  // Frames start in order, so a head whose kind is not yet checked holds back those behind it.
  #drain(): void {
    while (this.#inFlight < MAX_IN_FLIGHT) {
      const next = this.#queue[0];
      if (!next) return;
      const checked = this.#host.check(next.kind);
      if (typeof checked !== "boolean") {
        if (this.#awaiting !== checked) {
          this.#awaiting = checked;
          // The head may be gone by then, so the queue is read afresh.
          void checked.then(() => this.#drain());
        }
        return;
      }
      this.#queue.shift();
      this.#unhold(next);
      if (checked) this.#start(next);
      else {
        this.#tokens.delete(next.token);
        next.resolve(bundleRefused());
      }
    }
  }

  #start(q: QueuedFrame): void {
    // A quarantine can reach the cap while this frame waited in the queue.
    if (this.#capped()) {
      this.#tokens.delete(q.token);
      q.resolve(unavailable("executor quarantine cap reached", "quarantine-cap", q.diag));
      this.#drain();
      this.#maybeFree();
      return;
    }
    // The slot can trip while this frame waited. Nothing started, so the frame is refused the same way.
    if (this.#host.backingOff()) {
      this.#tokens.delete(q.token);
      q.resolve(unavailable("executor backing off", "backing-off", q.diag));
      this.#drain();
      this.#maybeFree();
      return;
    }
    const o = this.#host.options;
    const k = this.#lease(q.kind);
    const id = `${q.kind}:${o.build}:${o.slot}:${k}`;
    const diag = q.diag;
    const cold = !this.#host.started.has(id);
    this.#host.started.add(id);
    const startedAt = this.#host.now();
    const timing = (): ChildTiming => ({
      wallMs: Math.max(0, this.#host.now() - startedAt),
      cold,
    });
    let stub: ChildStub;
    let entry: ChildEntrypoint;
    let started: Promise<unknown>;
    // Revoked at the child's end, or at once on the front's cancel, so a stale child cannot reach the bridge.
    const gate: Gate = { revoked: false };
    this.#gates.set(q.token, gate);
    const { token, kind: childKind, resolve, frame } = q;
    try {
      const fwd = new o.forwarder(q.bridge, gate);
      stub = this.#host.loader().get(id, o.code(q.kind));
      entry = stub.getEntrypoint("Runner", { limits: { cpuMs: q.cpuMs } });
      // The token is the executor's own; the child gets a copy without it and the caller's object stays intact. The kind is the
      // checked one, set last so a caller's own `kind` in opts cannot name a different child.
      const {
        token: _token,
        diagnose: _diagnose,
        ...childOpts
      } = q.opts as {
        token?: unknown;
        diagnose?: unknown;
      };
      started = Promise.resolve(entry.run(frame, fwd, { ...childOpts, kind: childKind }));
    } catch {
      // A synchronous throw means the call never reached a child, so the id is free and the caller may retry.
      gate.revoked = true;
      this.#gates.delete(token);
      this.#tokens.delete(token);
      this.#end(childKind, k);
      resolve(unavailable("child did not start", "child-start-failed", diag));
      this.#drain();
      this.#maybeFree();
      return;
    }
    // finish reads no field of q, so the frame's bytes are not kept alive once the child has them.
    const finish = (r: RunResult): void => {
      gate.revoked = true;
      this.#gates.delete(token);
      this.#tokens.delete(token);
      // The id and counts are updated before run() resolves so the caller's next frame sees them free.
      if (o.reuse === "L1") this.#retire(childKind, k, id, stub);
      else this.#end(childKind, k);
      resolve(r);
      this.#drain();
      this.#maybeFree();
    };
    started.then(
      (value) => finish({ kind: "result", value, ...(diag ? { child: timing() } : {}) }),
      (e: unknown) => {
        // Counted before finish so the drain it runs already sees a slot this end has tripped.
        this.#host.kill();
        // The rejection's text stays here; only its category crosses (diagnostics.ts).
        finish({
          kind: "error",
          code: "host-error",
          message: "executor child failed",
          ...(diag ? { end: classifyEnd(e), child: timing() } : {}),
        });
      },
    );
  }

  // Under L1 the id stays leased until the old isolate's end is observed, so the next frame cannot enter an isolate
  // that is about to abort or still holds the last caller's state.
  #retire(kind: ChildKind, k: number, id: string, stub: ChildStub): void {
    const done = (ok: boolean): void => {
      // Anything but the abort's own rejection may leave a live isolate, so its id is never leased again.
      if (!ok) this.#host.quarantine[kind].add(k);
      this.#end(kind, k);
      this.#drain();
      this.#maybeFree();
    };
    let p: Promise<void>;
    try {
      const r: unknown = this.#host.options.retire?.(id, stub);
      // A hook that returns no promise gave nothing to observe, so the isolate's end is unknown.
      if (typeof (r as { then?: unknown } | null | undefined)?.then !== "function") {
        done(false);
        return;
      }
      p = Promise.resolve(r as Promise<void>);
    } catch {
      done(false);
      return;
    }
    p.then(
      () => done(true),
      (e: unknown) => done(isAbort(e)),
    );
  }
}

function isAbort(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  return (e as { message?: unknown }).message === ABORT_MESSAGE;
}
