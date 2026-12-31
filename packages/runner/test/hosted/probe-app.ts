// The probe of the hosted run (#318): a closed list of loader ids, a closed list of ops and a durable cap on the heavy
// ones. Nothing here takes code, an id or an argument beyond those lists from a caller; the loader, storage, clock and
// sleep are injected, so this file imports no platform module and never calls load().

export const PROBE_IDS: readonly string[] = [
  "w8p:gc:1",
  "w8p:gc:2",
  "w8p:gc:3",
  "w8p:cpu:1",
  "w8p:cpu:2",
  "w8p:mem",
  "w8p:wu",
  "w8p:burst:1",
  "w8p:burst:2",
  "w8p:burst:3",
  "w8p:burst:4",
];
// Spins, background loops and allocations at most this many times over the object's life, across restarts and runs.
export const HEAVY_LIMIT = 12;

const OPS = ["ping", "retire", "spin", "background", "ticks", "alloc"] as const;
type Op = (typeof OPS)[number];
const HEAVY: readonly Op[] = ["spin", "background", "alloc"];
const LIGHT_CPU_MS = 50;
const CPU_MS: Record<"spin" | "background" | "alloc", number> = {
  spin: 100,
  background: 200,
  alloc: 5000,
};
const MAX_MS_ARG = 10_000;
const MAX_ALLOC = 2 ** 31;
const KEY = "heavy";
const MARK_WAIT_MS = 2000;
const MARK_EVERY_MS = 25;
// Caps the loop by count too: the time bound rests on a clock that may not move while the probe sleeps.
const MARK_MAX_TRIES = 100;
const ERROR_CHARS = 200;

type Child = {
  ping(): Promise<number>;
  retire(): Promise<void>;
  spin(ms: number): Promise<unknown>;
  alloc(bytes: number): Promise<unknown>;
  background(ms: number): Promise<unknown>;
  ticks(): Promise<number>;
};

export type ProbeDeps = {
  loader: {
    get(
      id: string,
      getCode: () => unknown,
    ): { getEntrypoint(name: string, o: { limits: { cpuMs: number } }): unknown };
  };
  storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> };
  code(): unknown;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type Item = {
  id: string;
  ended: boolean;
  shape: string | null;
  elapsedMs: number;
  lateMs: number | null;
  withinAllowance: boolean | null;
};
export type Probe = ReturnType<typeof createProbe>;

// The reservation's allowance in W7: how late past its CPU limit a call may end.
const ALLOWANCE_MS = 3000;
const noop = () => undefined;
const isOp = (x: unknown): x is Op =>
  typeof x === "string" && (OPS as readonly string[]).includes(x);
const isHeavy = (op: Op) => (HEAVY as readonly Op[]).includes(op);
const text = (e: unknown) =>
  String((e as { message?: unknown } | null)?.message ?? e).slice(0, ERROR_CHARS);

export function createProbe(deps: ProbeDeps) {
  // Reads and writes of the heavy count never interleave, so two calls cannot both take the last place.
  let chain: Promise<unknown> = Promise.resolve();
  const reserve = (): Promise<void> => {
    const step = chain.then(async () => {
      const saved = await deps.storage.get(KEY);
      const used = saved === undefined ? 0 : saved;
      // A count that does not read is spent: the probe fails closed.
      if (
        typeof used !== "number" ||
        !Number.isSafeInteger(used) ||
        used < 0 ||
        used >= HEAVY_LIMIT
      )
        throw new Error("heavy call limit reached (" + HEAVY_LIMIT + ")");
      await deps.storage.put(KEY, used + 1);
    });
    chain = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  };

  function checkArg(op: Op, arg: unknown) {
    if (op === "spin" || op === "background") {
      if (!Number.isSafeInteger(arg) || (arg as number) < 1 || (arg as number) > MAX_MS_ARG)
        throw new Error(op + " needs a whole number of ms from 1 to " + MAX_MS_ARG);
    } else if (op === "alloc") {
      if (!Number.isSafeInteger(arg) || (arg as number) < 1 || (arg as number) > MAX_ALLOC)
        throw new Error("alloc needs a whole number of bytes from 1 to " + MAX_ALLOC);
    }
  }

  // Validates, raises the durable count for a heavy op, and only then asks the loader for the id.
  async function open(id: string, op: unknown, arg?: unknown, getCode?: () => unknown) {
    if (!PROBE_IDS.includes(id)) throw new Error("not a probe id");
    if (!isOp(op)) throw new Error("not a probe op");
    checkArg(op, arg);
    if (isHeavy(op)) await reserve();
    const cpuMs = isHeavy(op) ? CPU_MS[op as keyof typeof CPU_MS] : LIGHT_CPU_MS;
    const stub = deps.loader.get(id, getCode ?? (() => deps.code()));
    return stub.getEntrypoint("Probe", { limits: { cpuMs } }) as Child;
  }
  function invoke(child: Child, op: Op, arg: unknown): Promise<unknown> {
    switch (op) {
      case "ping":
        return child.ping();
      case "retire":
        return child.retire();
      case "ticks":
        return child.ticks();
      case "spin":
        return child.spin(arg as number);
      case "alloc":
        return child.alloc(arg as number);
      case "background":
        return child.background(arg as number);
    }
  }
  async function call(id: string, op: string, arg?: unknown): Promise<unknown> {
    const child = await open(id, op, arg);
    return invoke(child, op as Op, arg);
  }

  // One heavy call timed and recorded; only a refusal or a loader failure throws, a child's end is the record.
  async function timed(id: string, op: "spin" | "alloc", arg: number): Promise<Item> {
    const child = await open(id, op, arg);
    const t0 = deps.now();
    let ended = false;
    let shape: string | null = null;
    try {
      await invoke(child, op, arg);
    } catch (e) {
      ended = true;
      shape = text(e);
    }
    const elapsedMs = deps.now() - t0;
    const lateMs = op === "spin" && ended ? elapsedMs - CPU_MS.spin : null;
    return {
      id,
      ended,
      shape,
      elapsedMs,
      lateMs,
      withinAllowance: lateMs === null ? null : lateMs <= ALLOWANCE_MS,
    };
  }

  async function g5() {
    const runs: { id: string; pings: number[]; marked: boolean; restarted: boolean }[] = [];
    try {
      for (const id of ["w8p:gc:1", "w8p:gc:2", "w8p:gc:3"]) {
        const pings: number[] = [];
        pings.push((await call(id, "ping")) as number);
        pings.push((await call(id, "ping")) as number);
        await call(id, "retire");
        // The platform runs getCode only when it creates an isolate, so the mark shows the old one is gone. It may run
        // inside get() or at the first call on the stub, as in the retire hook, so each try makes a light call and
        // races it with the mark.
        let marked = false;
        let setMark: () => void = () => {};
        const seen = new Promise<void>((r) => {
          setMark = r;
        });
        const mark = () => {
          marked = true;
          setMark();
          return deps.code();
        };
        const start = deps.now();
        for (let tries = 0; !marked && tries < MARK_MAX_TRIES; tries++) {
          if (deps.now() - start >= MARK_WAIT_MS) break;
          const child = await open(id, "ticks", undefined, mark);
          // The time left bounds the try too: a call that never settles must not outlast the mark wait.
          const timeLeft = Math.max(0, MARK_WAIT_MS - (deps.now() - start));
          await Promise.race([
            invoke(child, "ticks", undefined).then(noop, noop),
            seen,
            deps.sleep(timeLeft),
          ]);
          if (marked) break;
          await deps.sleep(MARK_EVERY_MS);
        }
        if (marked) pings.push((await call(id, "ping")) as number);
        runs.push({
          id,
          pings,
          marked,
          restarted: pings.length === 3 && pings[2] === 1,
        });
      }
    } catch (e) {
      return { ok: false, runs, error: text(e) };
    }
    return { ok: runs.every((r) => r.marked && r.restarted), runs };
  }

  async function m3() {
    const spins: Item[] = [];
    try {
      for (const id of ["w8p:cpu:1", "w8p:cpu:2"]) spins.push(await timed(id, "spin", 3000));
      const memory = await timed("w8p:mem", "alloc", 2 ** 30);
      return { spins, memory };
    } catch (e) {
      return { spins, memory: null, error: text(e) };
    }
  }

  async function m4() {
    try {
      // The call returns before the loop is done; the loop goes on through waitUntil if the platform lets it.
      await call("w8p:wu", "background", 5000);
      await deps.sleep(100);
      const ticksAfter = (await call("w8p:wu", "ticks")) as number;
      return { continued: ticksAfter > 0, ticksAfter };
    } catch (e) {
      return { continued: false, ticksAfter: 0, error: text(e) };
    }
  }

  async function burst() {
    const spins: Item[] = [];
    try {
      for (const n of [1, 2, 3, 4]) spins.push(await timed("w8p:burst:" + n, "spin", 3000));
      return { spins };
    } catch (e) {
      return { spins, error: text(e) };
    }
  }

  return { call, g5, m3, m4, burst };
}
