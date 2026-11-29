// The executor core of ADR 0026: one object is one slot. It admits one tree at a time, leases child ids, queues frames,
// forwards the front's bridge and observes each child's end. It has no storage, timers, alarms or waitUntil so the
// object can hibernate, and no deadline of its own: the front's clock is the only one trusted (section 4). The Durable
// Object subclass that wraps this class, and the cloudflare:workers import, belong to the shipped script.

export type ChildKind = "js" | "wr" | "cc";
const KINDS: ReadonlySet<string> = new Set<ChildKind>(["js", "wr", "cc"]);

/** Platform limit of concurrent Dynamic Worker invocations per Durable Object, and so ids in flight per slot. */
const MAX_IN_FLIGHT = 10;
/** Frames that may wait for an id; the next one is refused with nothing run. */
const MAX_QUEUED = 16;

export type FrontBridge = {
  call(iface: string, fn: string, args: unknown): unknown;
  log(line: unknown): void;
};

type Forwarder = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): void;
};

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
  code(kind: string): unknown;
  /** "L2" reuses isolates within the slot; "L1" retires the isolate after each call (needs `retire`). */
  reuse?: "L2" | "L1";
  /** The injected abortIsolate hook, called after a child's end under "L1". */
  retire?(id: string, stub: unknown): void;
};

export type RunResult =
  | { kind: "result"; value: unknown }
  | { kind: "error"; code: "unavailable" | "host-error"; message: string };

export type AdmitResult = { status: "admitted"; session: ExecutorSession } | { status: "busy" };
export type QueuedAdmitResult =
  | { status: "admitted"; session: ExecutorSession }
  | { status: "unavailable"; message: string };

const NOTHING_RAN = "executor unavailable, nothing ran";
const unavailable = (why: string): RunResult => ({
  kind: "error",
  code: "unavailable",
  message: `${why}: nothing ran`,
});

type QueuedFrame = {
  frame: Uint8Array;
  bridge: FrontBridge;
  cpuMs: number;
  kind: ChildKind;
  opts: unknown;
  resolve(r: RunResult): void;
};

type Waiter = { resolve(r: QueuedAdmitResult): void; signal?: AbortSignal; onAbort?: () => void };

export class Executor {
  readonly #loader: Loader;
  readonly #o: ExecutorOptions;
  readonly #waiters: Waiter[] = [];
  #session: ExecutorSession | undefined;

  // ctx is not read: storage, alarms and waitUntil stay unused so the object can hibernate.
  constructor(_ctx: unknown, env: Record<string, unknown>, opts: ExecutorOptions) {
    // A binding beyond LOADER would give a child-adjacent isolate authority it must never hold (ADR 0026 section 1).
    const keys = Object.keys(env);
    if (keys.length !== 1 || keys[0] !== "LOADER") {
      throw new Error("executor env must hold LOADER and nothing else");
    }
    this.#loader = env.LOADER as Loader;
    this.#o = opts;
  }

  /** Takes the slot if it is free and nobody is waiting; never queues. */
  async tryAdmit(): Promise<AdmitResult> {
    if (this.#session || this.#waiters.length > 0) return { status: "busy" };
    return { status: "admitted", session: this.#open() };
  }

  /** Queues FIFO until the slot is free. The caller ends the wait with `signal`. */
  admit(opts: { signal?: AbortSignal } = {}): Promise<QueuedAdmitResult> {
    const { signal } = opts;
    if (signal?.aborted) return Promise.resolve({ status: "unavailable", message: NOTHING_RAN });
    if (!this.#session && this.#waiters.length === 0) {
      return Promise.resolve({ status: "admitted", session: this.#open() });
    }
    return new Promise((resolve) => {
      const w: Waiter = { resolve, signal };
      if (signal) {
        w.onAbort = () => {
          const i = this.#waiters.indexOf(w);
          if (i >= 0) this.#waiters.splice(i, 1);
          resolve({ status: "unavailable", message: NOTHING_RAN });
        };
        signal.addEventListener("abort", w.onAbort, { once: true });
      }
      this.#waiters.push(w);
    });
  }

  /** @internal called by the session when the tree has ended every child and the front released it. */
  _slotFree(): void {
    this.#session = undefined;
    const w = this.#waiters.shift();
    if (!w) return;
    if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
    w.resolve({ status: "admitted", session: this.#open() });
  }

  /** @internal */
  get _loader(): Loader {
    return this.#loader;
  }

  /** @internal */
  get _options(): ExecutorOptions {
    return this.#o;
  }

  #open(): ExecutorSession {
    const s = new ExecutorSession(this);
    this.#session = s;
    return s;
  }
}

export class ExecutorSession {
  readonly #ex: Executor;
  #released = false;
  #inFlight = 0;
  // Ids in use, per kind. Slot-wide in-flight stays at or under MAX_IN_FLIGHT, so a free k < 10 always exists.
  readonly #used: Record<ChildKind, Set<number>> = { js: new Set(), wr: new Set(), cc: new Set() };
  readonly #queue: QueuedFrame[] = [];

  constructor(ex: Executor) {
    this.#ex = ex;
  }

  run(
    frame: Uint8Array,
    bridge: FrontBridge,
    cpuMs: unknown,
    kind: unknown,
    opts?: unknown,
  ): Promise<RunResult> {
    if (this.#released) return Promise.resolve(unavailable("session released"));
    // The kind becomes part of an isolate id and picks the code, so only the three known values pass.
    if (typeof kind !== "string" || !KINDS.has(kind))
      return Promise.resolve(unavailable("unknown child kind"));
    // A child without a CPU limit could burn unbounded, so a missing or unusable cpuMs starts nothing.
    if (typeof cpuMs !== "number" || !Number.isFinite(cpuMs) || cpuMs <= 0) {
      return Promise.resolve(unavailable("no usable cpuMs"));
    }
    const k = kind as ChildKind;
    return new Promise<RunResult>((resolve) => {
      const item: QueuedFrame = { frame, bridge, cpuMs, kind: k, opts, resolve };
      if (this.#queue.length === 0 && this.#inFlight < MAX_IN_FLIGHT) {
        this.#start(item);
      } else if (this.#queue.length >= MAX_QUEUED) {
        resolve(unavailable("executor queue full"));
      } else {
        this.#queue.push(item);
      }
    });
  }

  /** A queued frame never starts. A running frame is untouched: its id frees only when the child's end is observed. */
  cancel(frame: Uint8Array): void {
    const i = this.#queue.findIndex((q) => q.frame === frame);
    if (i < 0) return;
    const [q] = this.#queue.splice(i, 1);
    q?.resolve(unavailable("frame cancelled"));
  }

  /** The front is done with the tree. The slot frees once every child has ended. */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    for (const q of this.#queue.splice(0)) q.resolve(unavailable("session released"));
    this.#maybeFree();
  }

  #maybeFree(): void {
    if (this.#released && this.#inFlight === 0) this.#ex._slotFree();
  }

  #lease(kind: ChildKind): number {
    const used = this.#used[kind];
    let k = 0;
    while (used.has(k)) k++;
    used.add(k);
    this.#inFlight++;
    return k;
  }

  #end(kind: ChildKind, k: number): void {
    this.#used[kind].delete(k);
    this.#inFlight--;
  }

  #drain(): void {
    while (this.#inFlight < MAX_IN_FLIGHT) {
      const next = this.#queue.shift();
      if (!next) return;
      this.#start(next);
    }
  }

  #start(q: QueuedFrame): void {
    const o = this.#ex._options;
    const k = this.#lease(q.kind);
    const id = `${q.kind}:${o.build}:${o.slot}:${k}`;
    let stub: ChildStub;
    let entry: ChildEntrypoint;
    try {
      stub = this.#ex._loader.get(id, o.code(q.kind));
      entry = stub.getEntrypoint("Runner", { limits: { cpuMs: q.cpuMs } });
    } catch {
      // Nothing reached the child, so the id is not stranded and the caller may retry.
      this.#end(q.kind, k);
      q.resolve(unavailable("loader failure"));
      this.#drain();
      return;
    }
    let revoked = false;
    const bridge = q.bridge;
    // Revoked at the child's end so a stale child cannot reach the front's bridge.
    const fwd: Forwarder = {
      call: async (iface, fn, args) => {
        if (revoked) throw new Error("child has ended");
        return await bridge.call(iface, fn, args);
      },
      log: (line) => {
        if (!revoked) bridge.log(line);
      },
    };
    const finish = (r: RunResult): void => {
      revoked = true;
      if (o.reuse === "L1") {
        try {
          o.retire?.(id, stub);
        } catch {
          // A failed retire leaves a reusable isolate, which is the L2 behaviour; the call itself has ended.
        }
      }
      // The id and counts are updated before run() resolves so the caller's next frame sees them free.
      this.#end(q.kind, k);
      q.resolve(r);
      this.#drain();
      this.#maybeFree();
    };
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(entry.run(q.frame, fwd, q.opts));
    } catch {
      // run was issued, so the child may have started.
      finish({ kind: "error", code: "host-error", message: "executor child failed" });
      return;
    }
    p.then(
      (value) => finish({ kind: "result", value }),
      () => finish({ kind: "error", code: "host-error", message: "executor child failed" }),
    );
  }
}
