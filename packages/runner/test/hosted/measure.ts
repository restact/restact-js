// The measurements of the hosted run (#318): M2 and M5 to M9. Each is a fixed sequence of calls; nothing
// here reads a request. A measurement records what it saw and never gates. No cloudflare: and no node: import.
import type { Fn } from "./scenarios.ts";

export const MEASURE_NAMES = ["m2", "m5", "m6a", "m6b", "m7", "m8", "m9", "m10"] as const;
export type MeasureName = (typeof MEASURE_NAMES)[number];

type Outcome = { ok: true; value: unknown } | { ok: false; error: { code: string } };
type Driver = {
  invoke(source: string, input: Uint8Array, opts: Record<string, unknown>): Promise<Outcome>;
  close(): Promise<void>;
  wasmVerbs?: {
    maxMemoryBytes: number;
    compile(bytes: Uint8Array, opts: Record<string, unknown>): Promise<Outcome>;
    invoke(artifact: unknown, input: Uint8Array, opts: Record<string, unknown>): Promise<Outcome>;
  };
};

export type MeasureCtx = {
  /** A driver on the route's key and the front's executor; slots default to the plan's. onAdmit runs when a root call is admitted. */
  build(slots?: number, onAdmit?: () => void): Driver;
  token(): string;
  budget: unknown;
  component?: Uint8Array;
};

// The budget object's name, as the driver passes it to idFromName (front.ts); the test pins the two together.
const BUDGET_NAME = "restact-budget";
const FIGURE_MS = 3_600_000;
const CALL_MS = 20_000;
// An identified tenant's id: 16 to 64 lowercase hex characters, named only here.
const TENANT = "0123456789abcdef0123456789abcdef";
const ECHO = Uint8Array.of(0, 104, 105);
// The probe component's first byte 1 loops until fuel runs out, which is what the fuel rate needs.
const LOOP = Uint8Array.of(1);
// How long m6a waits for its hung root to take the slot before it records that it did not.
const ADMIT_WAIT_MS = 1500;
const MIB = 1 << 20;
const EMPTY = new Uint8Array();
const VERB = "function invoke(input) { return 'm'; }";
const HUNG = "function invoke(input) { for (;;) {} }";
const LOG_THEN_COMPOSE = "function invoke(input) { console.log('m7'); return compose('v', ''); }";
const CLOCK_LOOPS = 2e7;

const wall = async (f: () => Promise<unknown>): Promise<[number, string | null]> => {
  const t = performance.now();
  const o = (await f()) as Outcome;
  return [performance.now() - t, o.ok ? null : o.error.code];
};

// The compile envelope carries the artifact and its hash; a bare artifact is taken as it is.
function artifactOf(c: unknown): { artifact: unknown; sha: string } {
  const e = c as { artifact?: unknown; artifactSha256?: unknown };
  return {
    artifact: e.artifact ?? c,
    sha: typeof e.artifactSha256 === "string" ? e.artifactSha256 : "",
  };
}

function compileOpts(): Record<string, unknown> {
  return { recompile: false };
}

async function compileTwice(d: Driver, c: Uint8Array, wallMs: number[], codes: string[]) {
  const w = d.wasmVerbs as NonNullable<Driver["wasmVerbs"]>;
  let first: Outcome | undefined;
  for (let i = 0; i < 2; i++) {
    const t = performance.now();
    const o = await w.compile(c, compileOpts());
    wallMs.push(performance.now() - t);
    if (!o.ok) codes.push("cc#" + (i + 1) + ":" + o.error.code);
    first ??= o;
  }
  return first as Outcome;
}

function need(ctx: MeasureCtx): Uint8Array {
  if (ctx.component === undefined) throw new Error("the front was given no component");
  return ctx.component;
}

async function m2(ctx: MeasureCtx) {
  const component = need(ctx);
  const d = ctx.build();
  try {
    const w = d.wasmVerbs as NonNullable<Driver["wasmVerbs"]>;
    const js: number[] = [];
    const wr: number[] = [];
    const cc: number[] = [];
    const failed: string[] = [];
    // Two calls with no tenant (the anonymous bucket) and two with one, each pair on its own slots.
    const trees = () => [
      { token: ctx.token() },
      { token: ctx.token() },
      { token: ctx.token(), tenant: TENANT },
      { token: ctx.token(), tenant: TENANT },
    ];
    for (const [i, tree] of trees().entries()) {
      const [ms, code] = await wall(() => d.invoke(VERB, EMPTY, { deadlineMs: CALL_MS, tree }));
      js.push(ms);
      if (code) failed.push("js#" + (i + 1) + ":" + code);
    }
    const compiled = await compileTwice(d, component, cc, failed);
    if (!compiled.ok) throw new Error("compile failed");
    const { artifact, sha } = artifactOf(compiled.value);
    const memoryBytes = Math.min(4 * MIB, w.maxMemoryBytes);
    for (const [i, tree] of trees().entries()) {
      const [ms, code] = await wall(() =>
        w.invoke(artifact, ECHO, {
          deadlineMs: CALL_MS,
          expectedSha256: sha,
          fuel: 1e8,
          memoryBytes,
          tree,
        }),
      );
      wr.push(ms);
      if (code) failed.push("wr#" + (i + 1) + ":" + code);
    }
    return { wallMs: { js, wr, cc }, failed };
  } finally {
    await Promise.resolve(d.close()).catch(() => {});
  }
}

// The steps a measure can fail at, as the front may name them. A closed list: an error's own step is only used when it is here.
export const MEASURE_STEPS = ["read-before", "grant", "read-after", "give-back"] as const;
export type MeasureStep = (typeof MEASURE_STEPS)[number];

export class MeasureError extends Error {
  readonly step: MeasureStep;
  constructor(step: MeasureStep) {
    super("the measure did not run at " + step);
    this.step = step;
  }
}

async function m5(ctx: MeasureCtx) {
  const ns = ctx.budget as { idFromName: Fn; get: Fn };
  type Stub = { lease: Fn; give: Fn; abort: Fn };
  const id = ns.idFromName(BUDGET_NAME);
  const stub = ns.get(id) as Stub;
  // Needs one ms more than the figure, so it never fits and only reads what is left.
  const read = { v: 1, needMs: FIGURE_MS + 1, wantMs: FIGURE_MS + 1, figureMs: FIGURE_MS };
  const left = (r: unknown, step: MeasureStep) => {
    const a = r as { status?: unknown; leftMs?: unknown; day?: unknown } | null | undefined;
    if (a?.status !== "spent" || typeof a.leftMs !== "number" || typeof a.day !== "string")
      throw new MeasureError(step);
    return { leftMs: a.leftMs, day: a.day };
  };
  const at = async <T>(step: MeasureStep, f: () => Promise<T> | T): Promise<T> => {
    try {
      return await f();
    } catch {
      throw new MeasureError(step);
    }
  };
  const before = left(await at("read-before", () => stub.lease(read)), "read-before");
  let granted = false;
  let result: { leftBefore: number; leftAfter: number; survived: boolean } | undefined;
  let failure: Error | undefined;
  try {
    const g = (await at("grant", () =>
      stub.lease({ v: 1, needMs: 1000, wantMs: 1000, figureMs: FIGURE_MS }),
    )) as { status?: unknown } | null | undefined;
    if (g?.status !== "granted") throw new MeasureError("grant");
    granted = true;
    // A real abort rejects the call that triggered it; what matters is what the object holds afterwards.
    await Promise.resolve()
      .then(() => stub.abort())
      .catch(() => {});
    // The aborted object's stub rejects every later call, so the read and the give-back use a new one. The object may
    // still be restarting, so a rejected read is tried once more on another stub; a failed measurement is never rerun.
    let answer: unknown;
    try {
      answer = await (ns.get(id) as Stub).lease(read);
    } catch {
      answer = await at("read-after", () => (ns.get(id) as Stub).lease(read));
    }
    const after = left(answer, "read-after");
    result = {
      leftBefore: before.leftMs,
      leftAfter: after.leftMs,
      survived: after.leftMs === before.leftMs - 1000,
    };
  } catch (e) {
    // An error that carries no step stays unnamed, so the front answers its fixed line.
    failure = e instanceof Error ? e : new Error("the measure did not run");
  }
  if (granted) {
    try {
      await ((ns.get(id) as Stub).give({ v: 1, day: before.day, ms: 1000 }) as Promise<unknown>);
    } catch {
      // The first cause is the one reported.
      failure ??= new MeasureError("give-back");
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

// A hung root holds the key's only slot; the request ends without closing the driver, so nothing here disposes the session.
// It answers only once the root is admitted, or after a bound, so m6b never reads a slot that was never taken.
async function m6a(ctx: MeasureCtx) {
  let admit: () => void = () => {};
  const taken = new Promise<true>((r) => {
    admit = () => r(true);
  });
  const d = ctx.build(1, admit);
  void d.invoke(HUNG, EMPTY, { deadlineMs: 30_000, tree: { token: ctx.token() } }).then(
    () => undefined,
    () => undefined,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ADMIT_WAIT_MS);
  });
  const admitted = await Promise.race([taken, late]);
  clearTimeout(timer);
  return { started: true, admitted };
}

async function m6b(ctx: MeasureCtx) {
  const d = ctx.build(1);
  try {
    const o = await d.invoke(VERB, EMPTY, { deadlineMs: 10_000, tree: { token: ctx.token() } });
    // The call is admitted only if a's session was disposed at its request end.
    return { disposed: o.ok, code: o.ok ? null : o.error.code };
  } finally {
    await Promise.resolve(d.close()).catch(() => {});
  }
}

async function m7(ctx: MeasureCtx) {
  const d = ctx.build();
  const order: string[] = [];
  try {
    await d.invoke(LOG_THEN_COMPOSE, EMPTY, {
      deadlineMs: CALL_MS,
      onLog: () => {
        order.push("log");
      },
      imports: {
        compose: {
          invoke: async () => {
            order.push("call");
            return Uint8Array.of(1);
          },
        },
      },
    });
    return { order };
  } finally {
    await Promise.resolve(d.close()).catch(() => {});
  }
}

// How many cold first calls m10 makes, and how long each may run. Each failed call is charged its full reservation, so
// eight rounds of a 10 s limit stay far under the day's figure.
const COLD_ROUNDS = 8;
const COLD_CALL_MS = 10_000;

// Repeats a cold first call (#621): each round is a tenant no slot has seen, so its executor object and child isolate are
// new, and a warm second call follows on the same slot. The driver's call records (the response's `calls`) carry the
// child's scrubbed end reason, the executor's wall time and the front's own times for every one of them.
async function m10(ctx: MeasureCtx) {
  const d = ctx.build();
  try {
    const rounds: { coldMs: number; cold: string | null; warmMs: number; warm: string | null }[] =
      [];
    for (let i = 0; i < COLD_ROUNDS; i++) {
      // 16 to 64 lowercase hex characters; the prefix keeps these apart from m2's tenant.
      const tenant = "c01d" + i.toString(16).padStart(28, "0");
      const call = () =>
        wall(() =>
          d.invoke(VERB, EMPTY, { deadlineMs: COLD_CALL_MS, tree: { token: ctx.token(), tenant } }),
        );
      const [coldMs, cold] = await call();
      const [warmMs, warm] = await call();
      rounds.push({ coldMs: Math.round(coldMs), cold, warmMs: Math.round(warmMs), warm });
    }
    return { rounds };
  } finally {
    await Promise.resolve(d.close()).catch(() => {});
  }
}

// The same loop at module load and in a handler: a frozen clock shows no span at either place.
function clockLoop() {
  const t0 = Date.now();
  const p0 = performance.now();
  let x = 1;
  for (let i = 0; i < CLOCK_LOOPS; i++) x = (x * 31 + i) % 1000003;
  const spanMs = Date.now() - t0;
  // x is never negative; reading it keeps the loop from being removed.
  return { advanced: spanMs > 0 || performance.now() > p0, spanMs: x < 0 ? -1 : spanMs };
}
const atLoad = clockLoop();

function m8() {
  return { global: atLoad, handler: clockLoop() };
}

async function m9(ctx: MeasureCtx) {
  const component = need(ctx);
  const d = ctx.build();
  try {
    const w = d.wasmVerbs as NonNullable<Driver["wasmVerbs"]>;
    const compiled = await w.compile(component, compileOpts());
    if (!compiled.ok) throw new Error("compile failed");
    const { artifact, sha } = artifactOf(compiled.value);
    const memoryBytes = Math.min(4 * MIB, w.maxMemoryBytes);
    const runs: number[] = [];
    const codes: (string | null)[] = [];
    for (const fuel of [1e8, 3e8]) {
      const [ms, code] = await wall(() =>
        w.invoke(artifact, LOOP, {
          deadlineMs: 60_000,
          expectedSha256: sha,
          fuel,
          memoryBytes,
          tree: { token: ctx.token() },
        }),
      );
      runs.push(ms);
      codes.push(code);
    }
    const gapMs = (runs[1] as number) - (runs[0] as number);
    return { fuelPerSecond: gapMs > 0 ? (2e8 / gapMs) * 1000 : null, wallMs: runs, codes };
  } finally {
    await Promise.resolve(d.close()).catch(() => {});
  }
}

export const measures: Record<MeasureName, (ctx: MeasureCtx) => unknown> = {
  m2,
  m5,
  m6a,
  m6b,
  m7,
  m8: () => m8(),
  m9,
  m10,
};
