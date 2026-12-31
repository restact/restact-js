// Helpers for the request deadline tests (#240). Time is driven by hand: a mocked performance.now and mocked timers,
// held promises, and flushes on setImmediate (which is not mocked), so no test sleeps or races the wall clock.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Deadline } from "../src/deadline.ts";
import type { ArtifactStore, CoreOptions, ObjectStore, VerbStore } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { type StubCall, type StubOutcome, stubRunner } from "./helpers.ts";
import { gate } from "./wasm.helpers.ts";

export { gate };

// The fixed detail of a 504 from the request deadline.
export const DETAIL = "the request ran out of time; writes it started may have landed";
// A deadline every test but the default's own sets, so the figures do not move with the default.
export const MS = 10_000;

export const withDeadline = (
  ms: number,
  over: Partial<CoreOptions> = {},
): Partial<CoreOptions> => ({
  ...over,
  requestTimeoutMs: ms,
});

export const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((f) => setImmediate(f));
};

export function clock(t: TestContext) {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return {
    now: () => now,
    // Time passes and the timers due in it fire.
    async advance(ms: number) {
      now += ms;
      t.mock.timers.tick(ms);
      await flush();
    },
    // The clock moves and no timer fires, so a check that asks the clock is told the deadline passed while the
    // timer has not run yet (a timer is allowed to fire late).
    async skew(ms: number) {
      now += ms;
      await flush();
    },
  };
}

// Waits until `cond` holds, so a test moves the clock only once the request has reached the step it holds. The bound is
// real time, not a count of turns: a step behind crypto.subtle work, which runs on libuv's thread pool, can take many
// turns on a loaded machine (#240). hrtime, because a test may mock Date and performance.now.
export async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = process.hrtime.bigint() + BigInt(ms) * 1_000_000n;
  while (!cond() && process.hrtime.bigint() < end) await flush(1);
  assert.ok(cond(), `never reached: ${what}`);
}

const PENDING: unique symbol = Symbol("pending");
// True when `p` has not settled within six turns. It shows only that an answer has not come yet; `answeredAfter` is
// the check that one came.
export const isPending = async (p: Promise<unknown>) =>
  (await Promise.race([p, flush().then((): typeof PENDING => PENDING)])) === PENDING;

export type Held = {
  release(): Promise<void>;
  fail(err: unknown): Promise<void>;
  readonly released: boolean;
};

type Call = {
  store: string;
  method: string;
  args: unknown[];
  signal: AbortSignal | undefined;
  at: number;
};
type Hold = {
  thunks: { run: () => unknown; ok: (v: unknown) => void; no: (e: unknown) => void }[];
  done: boolean;
};

const signalOf = (args: unknown[]): AbortSignal | undefined => {
  const last = args[args.length - 1] as { signal?: unknown } | undefined;
  return last && typeof last === "object" && last.signal instanceof AbortSignal
    ? last.signal
    : undefined;
};

// Wraps a rig's three stores. It records every call with the signal the call carried and the clock reading,
// and `hold` / `queue` make named methods return a promise the test settles. The wrapped store ignores the signal.
// `sync` is hidden while holding (a store that returns promises is not sync); `keepSync` leaves it for the sync-path test.
export function slowStore(t: TestContext, o: { keepSync?: boolean } = {}) {
  const all: Held[] = [];
  const calls: Call[] = [];
  const holds = new Map<string, Hold[]>(); // key: "verbs.candidates"; a queue of holds, the next call takes the first
  const always = new Map<string, Hold>();

  function mk(): { hold: Hold; held: Held } {
    const hold: Hold = { thunks: [], done: false };
    const held: Held = {
      async release() {
        hold.done = true;
        for (const th of hold.thunks.splice(0)) {
          try {
            th.ok(await th.run());
          } catch (e) {
            th.no(e);
          }
        }
        await flush();
      },
      async fail(err) {
        hold.done = true;
        for (const th of hold.thunks.splice(0)) th.no(err);
        await flush();
      },
      get released() {
        return hold.done;
      },
    };
    all.push(held);
    return { hold, held };
  }
  // A test that failed early must not leave a store call hanging.
  t.after(async () => {
    for (const h of all) if (!h.released) await h.release();
  });

  function wrap<T extends object>(store: string, base: T): T {
    return new Proxy(base, {
      get(tgt, k, rcv) {
        const v = Reflect.get(tgt, k, rcv);
        if (k === "sync") return o.keepSync ? v : undefined;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const method = String(k);
          const key = `${store}.${method}`;
          calls.push({ store, method, args, signal: signalOf(args), at: performance.now() });
          const hold = holds.get(key)?.shift() ?? always.get(key);
          if (!hold || hold.done) return v.apply(tgt, args);
          return new Promise((ok, no) => {
            hold.thunks.push({ run: () => v.apply(tgt, args), ok, no });
          });
        };
      },
    }) as T;
  }

  return {
    calls,
    // The three wrappers in the shape the rig takes: each wraps the rig's own store.
    objects: (inner: ObjectStore) => wrap("objects", inner),
    verbs: (inner: VerbStore) => wrap("verbs", inner),
    artifacts: (inner: ArtifactStore) => wrap("artifacts", inner),
    methods: (store?: string) =>
      calls
        .filter((c) => store === undefined || c.store === store)
        .map((c) => `${c.store}.${c.method}`),
    // Resolves once the `n`th call of `key` ("verbs.candidates") has been entered, held or not.
    reached: (key: string, n = 1) =>
      until(
        () => calls.filter((c) => `${c.store}.${c.method}` === key).length >= n,
        `the ${n}th call of ${key}`,
      ),
    // Every later call of `key` waits until the returned hold is released.
    hold(key: string): Held {
      const { hold, held } = mk();
      always.set(key, hold);
      return held;
    },
    // Only the next call of `key` waits; call it again to hold the one after.
    queue(key: string): Held {
      const { hold, held } = mk();
      holds.set(key, [...(holds.get(key) ?? []), hold]);
      return held;
    },
  };
}
export type SlowStore = ReturnType<typeof slowStore>;

const enc = new TextEncoder();
// A body that gives `first` and then waits on a held promise; `cancelled` says whether the reader was cancelled.
export function trickleBody(first = "x") {
  const g = gate();
  let cancelled = false;
  let sent = false;
  let waiting = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (!sent) {
          sent = true;
          c.enqueue(enc.encode(first));
          return;
        }
        waiting = true;
        await g.p;
        try {
          c.close();
        } catch {
          // the reader cancelled first
        }
      },
      cancel() {
        cancelled = true;
        g.open();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    // The reader asked for more after the first chunk, so the read is in progress.
    get waiting() {
      return waiting;
    },
    get cancelled() {
      return cancelled;
    },
    // The rest of the body arrives: the stream ends.
    async finish() {
      g.open();
      await flush();
    },
  };
}
export type Trickle = ReturnType<typeof trickleBody>;

// A request whose body is the trickle; Fetch needs `duplex` for a stream body.
export function streamRequest(
  method: string,
  path: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "x-as": "alice", ...headers },
    body,
    // Node's Request needs it; the DOM typings do not name it.
    duplex: "half",
  } as RequestInit);
}

// Collects unhandled rejections for the test; `check` flushes and asserts there were none.
export function noUnhandled(t: TestContext) {
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  process.on("unhandledRejection", on);
  t.after(() => process.off("unhandledRejection", on));
  return {
    async check() {
      await flush();
      assert.deepEqual(seen, [], "no unhandled rejection");
    },
  };
}

export type DeadlineOpts = StubCall["opts"] & { signal?: AbortSignal };
// The options the core gave the runner on call `n`, with the signal the seam adds.
export const optsOf = (s: ReturnType<typeof stubRunner>, n = 0) => s.calls[n]?.opts as DeadlineOpts;

// A stub runner that answers only when the test releases it.
export function holdingRunner(
  answer: StubOutcome = { ok: true, value: new TextEncoder().encode("out") },
) {
  const g = gate();
  const s = Object.assign(
    stubRunner(async () => {
      await g.p;
      return answer;
    }),
    { preempts: true },
  );
  return Object.assign(s, {
    release: async () => {
      g.open();
      await flush();
    },
  });
}

// A core on the memory store behind a slow wrapper, a mocked clock and one deployed verb `k:v`; the wrapper's call log
// is cleared so a test counts only its own request.
export async function deployed(
  t: TestContext,
  o: {
    ms?: number | null;
    keepSync?: boolean;
    over?: Parameters<typeof rig>[0];
    query?: string;
    src?: string;
  } = {},
) {
  const c = clock(t);
  const slow = slowStore(t, o.keepSync === undefined ? {} : { keepSync: o.keepSync });
  const r = rig({
    objects: slow.objects,
    verbs: slow.verbs,
    artifacts: slow.artifacts,
    ...o.over,
    ...(o.ms === null ? {} : { requestTimeoutMs: o.ms ?? MS }),
  });
  const res = await deploy(r, "k:v", {
    as: "alice",
    ...(o.query === undefined ? {} : { query: o.query }),
    ...(o.src === undefined ? {} : { src: o.src }),
  });
  assert.equal(res.status, 201, "deploying k:v");
  slow.calls.length = 0;
  r.spy.calls.length = 0;
  r.verbs.calls.length = 0;
  return { c, slow, r };
}
export const callVerb = (r: Awaited<ReturnType<typeof deployed>>["r"]) =>
  r.call("POST", "/k:v", { as: "alice", body: "x" });

// The answer of a request that must answer with no further step from the test. It waits in real time, not for a count of
// turns, and a request that never answers fails an assertion instead of hanging.
export async function answeredAfter<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await until(() => done, "the request answered");
  return p;
}

// No request deadline: a test that calls a core function directly supplies its own clocks.
export const NO_DEADLINE: Deadline = {
  at: Number.POSITIVE_INFINITY,
  signal: new AbortController().signal,
  left: () => Number.POSITIVE_INFINITY,
  expired: () => false,
  gate: <T>(call: (o: { signal: AbortSignal }) => T) =>
    call({ signal: new AbortController().signal }),
  stopped: () => false,
  onAbort: () => () => {},
  child: () => ({ dl: NO_DEADLINE, done: () => {} }),
  endComposed: () => {},
  committing: () => {},
};
