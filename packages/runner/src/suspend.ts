// What the in-process driver adds when the engine has JSPI (ADR 0003, amendment of 2026-11-29): the build choice, the
// cap on instances that may be suspended, and the race that ends an awaited import at the call's deadline or abort.
// No node: imports, so it loads on any runtime.

import { ABORTED, aborted, failed, type Slot } from "./call.ts";
import { isObj } from "./own.ts";
import type { AsyncImports, Outcome } from "./runner.ts";
import { isAborted, onAbort } from "./signal.ts";

export const DEFAULT_MAX_SUSPENDED = 8;
// The pool's own default.
export const DEFAULT_MAX_QUEUE = 64;

const noop = () => {};
// setTimeout's longest delay; a longer wait is re-armed in pieces.
const MAX_TIMER = 2 ** 31 - 1;

export function jspiAvailable(): boolean {
  const w = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown };
  return typeof w.Suspending === "function" && typeof w.promising === "function";
}

// Omitted: the engine decides. false: the synchronous build. true: JSPI, or a throw where the engine lacks it, so a
// host that needs async stores learns at start and not from a verb that gets no object import.
export function chooseAsyncImports(v: unknown): boolean {
  if (v !== undefined && typeof v !== "boolean")
    throw new RangeError("asyncImports must be true, false or omitted");
  if (v === false) return false;
  const has = jspiAvailable();
  if (v === true && !has)
    throw new Error(
      "asyncImports: true needs WebAssembly.Suspending and WebAssembly.promising, which this engine lacks",
    );
  return has;
}

// A safe integer of at least `min`, checked at construction like maxTicks: a bound that is silently ignored is no bound.
export function checkCount(name: string, v: unknown, fallback: number, min: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
    throw new RangeError(`${name} must be an integer of at least ${min}`);
  return v;
}

// Runs `fn` once at `deadlineAt` and returns the function that cancels it. An infinite deadline arms nothing.
function atDeadline(deadlineAt: number, fn: () => void): () => void {
  if (!Number.isFinite(deadlineAt)) return noop;
  let h: ReturnType<typeof setTimeout>;
  const arm = () => {
    const left = deadlineAt - performance.now();
    h = left > MAX_TIMER ? setTimeout(arm, MAX_TIMER) : setTimeout(fn, Math.max(0, left));
  };
  arm();
  return () => clearTimeout(h);
}

export type Place = { release(): void };
export type Gate = {
  // A place, or what the call answers without one. With a place free it answers at once, so a caller's synchronous
  // work before its first await stays synchronous; a call over the cap gets a promise and waits in arrival order.
  acquire(deadlineAt: number, signal?: AbortSignal): Outcome<Place> | Promise<Outcome<Place>>;
  close(): void;
};

// At most `max` places at once; at most `maxQueue` calls waiting for one. A waiting call that reaches its deadline or
// abort leaves the queue as a timeout and never starts (ADR 0022).
export function createGate(max: number, maxQueue: number): Gate {
  type Waiter = { settle(o: Outcome<Place>): void };
  const waiting: Waiter[] = [];
  let active = 0;
  let closed = false;
  const grant = (): Place => {
    active++;
    let held = true;
    return {
      release() {
        if (!held) return;
        held = false;
        active--;
        pump();
      },
    };
  };
  const pump = () => {
    while (!closed && active < max) {
      const w = waiting.shift();
      if (!w) return;
      w.settle({ ok: true, value: grant() });
    }
  };
  return {
    acquire(deadlineAt, signal) {
      if (closed) return failed("unavailable", "the runner is closed");
      if (active < max && waiting.length === 0) return { ok: true, value: grant() };
      if (waiting.length >= maxQueue) return failed("unavailable", "too many calls are waiting");
      return new Promise((resolve) => {
        let stopTimer = noop;
        let stopAbort = noop;
        const w: Waiter = {
          settle(o) {
            stopTimer();
            stopAbort();
            resolve(o);
          },
        };
        const expire = () => {
          const i = waiting.indexOf(w);
          if (i >= 0) waiting.splice(i, 1);
          w.settle(aborted());
        };
        waiting.push(w);
        stopTimer = atDeadline(deadlineAt, expire);
        stopAbort = onAbort(signal, expire);
        if (isAborted(signal)) expire();
      });
    },
    close() {
      closed = true;
      for (const w of waiting.splice(0)) w.settle(failed("unavailable", "the runner is closed"));
    },
  };
}

const isThenable = (r: unknown): r is PromiseLike<unknown> =>
  (typeof r === "object" || typeof r === "function") &&
  r !== null &&
  typeof (r as { then?: unknown }).then === "function";

// Waits for `r` unless the deadline or the signal comes first. Then the call is failed as a timeout, which resumes the
// suspended guest into HostAbort, and `r`'s later value or rejection is dropped. Once settled, nothing the store
// holds refers to the guest's stack: the store's handlers reach only `live`, which is cleared.
function race(
  r: PromiseLike<unknown>,
  slot: Slot,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let live: { resolve(v: unknown): void; reject(e: unknown): void; stop(): void } | undefined = {
      resolve,
      reject,
      stop: noop,
    };
    const end = (f: (h: NonNullable<typeof live>) => void) => {
      const h = live;
      if (!h) return;
      live = undefined;
      h.stop();
      f(h);
    };
    const expire = () =>
      end((h) => {
        try {
          if (!slot.call) throw new Error("no invocation is attached");
          slot.call.fail(ABORTED.code, ABORTED.message);
        } catch (e) {
          h.reject(e);
        }
      });
    const stopTimer = atDeadline(deadlineAt, expire);
    const stopAbort = onAbort(signal, expire);
    if (live)
      live.stop = () => {
        stopTimer();
        stopAbort();
      };
    // Handlers first, so a rejection after an early end is still handled.
    Promise.resolve(r).then(
      (v) => end((h) => h.resolve(v)),
      (e) => end((h) => h.reject(e)),
    );
    if (isAborted(signal)) expire();
  });
}

// An own-property check on a shell answers for the object behind it. Reported configurable, as the shell lacks the key,
// and without a prototype, whose `value` or `get` the engine would read as the descriptor's.
const described = (target: object, k: PropertyKey) => {
  const d = Reflect.getOwnPropertyDescriptor(target, k);
  return d && Object.assign(Object.create(null), d, { configurable: true });
};

// The embedder's imports with every function that returns a promise raced against this call's deadline and signal. Read
// lazily, as the call reads them, and over empty shells so a frozen imports object cannot break a proxy invariant.
// Which members count is the call's own check (`member`), made through these.
export function suspendable(
  imports: AsyncImports | undefined,
  slot: Slot,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): AsyncImports {
  if ((typeof imports !== "object" && typeof imports !== "function") || imports === null)
    return imports ?? {};
  const iface = (target: object) =>
    new Proxy(Object.create(null) as Record<string, unknown>, {
      getOwnPropertyDescriptor: (_, fn) => described(target, fn),
      get(_, fn) {
        const f = Reflect.get(target, fn);
        if (typeof f !== "function") return f;
        return (...a: unknown[]) => {
          const r: unknown = Reflect.apply(f, target, a);
          return isThenable(r) ? race(r, slot, deadlineAt, signal) : r;
        };
      },
    });
  return new Proxy(Object.create(null) as AsyncImports, {
    getOwnPropertyDescriptor: (_, name) => described(imports, name),
    get(_, name) {
      const v = Reflect.get(imports, name);
      return isObj(v) ? iface(v) : v;
    },
  });
}
