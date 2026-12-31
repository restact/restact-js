// Fakes for hosted-probe.test.ts. Not a test file: the test glob is *.test.ts. Nothing here is Cloudflare and nothing
// allocates, spins or sleeps for real: the loader models one isolate per id with its own module state, a fake clock moves
// only when the code under test sleeps or a fake child "works", and abortIsolate is a flag, never the real call.
import assert from "node:assert/strict";

export type Json = Record<string, unknown>;

/**
 * Virtual time: a sleep ends only when nothing else is ready to run, and time then jumps to the earliest sleeper. A call that
 * answers, or never answers, therefore races a sleep the way it would race a real timer.
 */
export function fakeClock(start = 1_000_000) {
  let t = start;
  let pumping = false;
  const sleepers: { at: number; wake(): void }[] = [];
  const pump = () => {
    if (pumping || sleepers.length === 0) return;
    pumping = true;
    setImmediate(() => {
      pumping = false;
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers.shift();
      if (next) {
        t = Math.max(t, next.at);
        next.wake();
      }
      pump();
    });
  };
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        sleepers.push({ at: t + Math.max(1, ms), wake });
        pump();
      }),
  };
}
export type Clock = ReturnType<typeof fakeClock>;

/** A clock whose sleep does not move time: a bound that rests on the clock alone would never end. */
export function stuckClock(start = 1_000_000): Clock {
  return { ...fakeClock(start), sleep: async () => {} };
}

export function memStorage() {
  const m = new Map<string, unknown>();
  return {
    puts: 0,
    async get(k: string) {
      return structuredClone(m.get(k));
    },
    async put(k: string, v: unknown) {
      this.puts++;
      m.set(k, structuredClone(v));
    },
  };
}

export type LoaderOpts = {
  /** Module state survives a retire: what G5 exists to catch. */
  persist?: boolean;
  /** A retire never ends the isolate, so a probe waiting for the mark never sees it. */
  neverEnds?: boolean;
  /** Gets that still reach the old isolate after retire(); the one after them creates a new isolate. */
  endsAfterGets?: number;
  spinTakesMs?: number;
  /** A spin that is ended by the platform rejects; false makes it return, as if no limit applied. */
  spinRejects?: boolean;
  /** The fake reports a memory end; it never allocates. */
  allocRejects?: boolean;
  /** A background loop that goes on counting after the call that started it returned. */
  backgroundKeeps?: boolean;
  throwOnGet?: boolean;
  /** getCode runs at the isolate's first entrypoint call, not inside get(): the two moments a platform may pick. */
  getCodeAtCall?: boolean;
  /** Calls on an isolate that was retired and has not ended never settle. */
  hangAfterRetire?: boolean;
  /** The first call on an isolate created after a retire runs its getCode and then never settles. */
  freshCallHangs?: boolean;
};

type Iso = {
  counter: number;
  endIn: number | null;
  bgStart: number | null;
  pendingCode: (() => unknown) | null;
  recreated: boolean;
  firstCallDone: boolean;
};

export function fakeLoader(clock: Clock, o: LoaderOpts = {}) {
  const isolates = new Map<string, Iso>();
  const lastCounter = new Map<string, number>();
  const rec = {
    gets: [] as string[],
    loads: 0,
    entries: [] as { id: string; name: string; cpuMs: unknown }[],
    ops: [] as { id: string; op: string; arg: unknown; at: number }[],
    getCodeCalls: {} as Record<string, number>,
    created: {} as Record<string, number>,
    retired: 0,
  };
  const endsAfter = o.endsAfterGets ?? 2;
  const loader = {
    // The probe must never take the anonymous path: any call here is a finding.
    load() {
      rec.loads++;
      throw new Error("load() is not allowed");
    },
    get(id: string, getCode: () => unknown) {
      rec.gets.push(id);
      assert.ok(
        rec.gets.length < 600,
        "runaway: the probe keeps polling a loader that never answers",
      );
      if (o.throwOnGet) throw new Error("loader failed");
      let iso = isolates.get(id);
      if (iso && iso.endIn !== null && !o.neverEnds) {
        iso.endIn--;
        if (iso.endIn <= 0) {
          lastCounter.set(id, iso.counter);
          isolates.delete(id);
          iso = undefined;
        }
      }
      if (!iso) {
        // The platform runs getCode only when it creates an isolate: inside get(), or at the first call on the stub.
        rec.created[id] = (rec.created[id] ?? 0) + 1;
        iso = {
          counter: o.persist ? (lastCounter.get(id) ?? 0) : 0,
          endIn: null,
          bgStart: null,
          pendingCode: o.getCodeAtCall ? getCode : null,
          recreated: lastCounter.has(id),
          firstCallDone: false,
        };
        if (!o.getCodeAtCall) {
          rec.getCodeCalls[id] = (rec.getCodeCalls[id] ?? 0) + 1;
          getCode();
        }
        isolates.set(id, iso);
      }
      const here = iso;
      return {
        getEntrypoint(name: string, opts: { limits?: { cpuMs?: unknown } }) {
          rec.entries.push({ id, name, cpuMs: opts?.limits?.cpuMs });
          const log = (op: string, arg?: unknown) => {
            if (here.pendingCode) {
              const run = here.pendingCode;
              here.pendingCode = null;
              rec.getCodeCalls[id] = (rec.getCodeCalls[id] ?? 0) + 1;
              run();
            }
            rec.ops.push({ id, op, arg, at: clock.now() });
            const first = !here.firstCallDone;
            here.firstCallDone = true;
            const hangs =
              (o.hangAfterRetire === true && here.endIn !== null) ||
              (o.freshCallHangs === true && here.recreated && first);
            return hangs ? new Promise<never>(() => {}) : undefined;
          };
          return {
            async ping() {
              await log("ping");
              return ++here.counter;
            },
            async retire() {
              await log("retire");
              rec.retired++;
              here.endIn = endsAfter;
            },
            async spin(ms: number) {
              await log("spin", ms);
              clock.advance(o.spinTakesMs ?? 2500);
              if (o.spinRejects === false) return "done";
              throw new Error("Worker exceeded CPU time limit.");
            },
            async alloc(bytes: number) {
              await log("alloc", bytes);
              clock.advance(40);
              if (o.allocRejects === false) return "allocated";
              throw new Error("Memory limit would be exceeded before EOF.");
            },
            async background(ms: number) {
              await log("background", ms);
              here.bgStart = clock.now();
              return "started";
            },
            async ticks() {
              await log("ticks");
              if (!o.backgroundKeeps || here.bgStart === null) return 0;
              return Math.floor((clock.now() - here.bgStart) / 10);
            },
          };
        },
      };
    },
  };
  // The record stays one object so tests read live counters, not copies.
  return { loader, rec };
}
export type Loader = ReturnType<typeof fakeLoader>;

export const HEAVY_OPS = ["spin", "background", "alloc"] as const;
export const heavyEntries = (l: Loader) =>
  l.rec.ops.filter((o) => (HEAVY_OPS as readonly string[]).includes(o.op));
