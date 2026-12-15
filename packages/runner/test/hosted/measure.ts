// The measurements of the hosted run (#318): M2 and M5 to M9. Each is a fixed sequence of calls; nothing
// here reads a request. A measurement records what it saw and never gates. No cloudflare: and no node: import.
import type { Fn } from "./scenarios.ts";

export const MEASURE_NAMES = ["m2", "m5", "m6a", "m6b", "m7", "m8", "m9"] as const;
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

const CUT_AT = 2_048;
// Cuts what a thrown message can carry of a binding's text: URLs, hosts, emails and long runs that look like ids or keys.
export function scrubText(s: string): string {
  return (
    s
      // Bounded first: the patterns below scan from every position.
      .slice(0, CUT_AT)
      .replace(/\b[a-z][a-z0-9+.-]{0,30}:\/\/\S*/gi, "[url]")
      .replace(/(^|[\s(<"'=,;])\/\/\S+/g, "$1[url]")
      .replace(/[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,255}\.[a-z]{2,24}/gi, "[email]")
      .replace(/\b(?:[a-z0-9-]{1,63}\.){0,10}workers\.dev\b\S*/gi, "[host]")
      .replace(/\b(?:[a-z0-9-]{1,63}\.){1,10}[a-z]{2,24}(?::\d+|\/\S*)/gi, "[host]")
      // Base64 with a + or / and a digit, 24 or more characters: words and paths with slashes stay. The plain-run rule after
      // it also covers 32 hex digits, so they have no rule of their own.
      .replace(/(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[+/])[A-Za-z0-9+/]{24,}={0,2}/g, "[token]")
      .replace(/[A-Za-z0-9_-]{24,}/g, "[token]")
      .replace(/\s+/g, " ")
      .trim()
  );
}

const safeRead = (f: () => unknown): unknown => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

const FLAG_NAMES = ["remote", "retryable", "overloaded"] as const;

// The class name, a scrubbed message cut to 160 characters and the platform's RPC flags of an error. Never throws: a getter
// that throws reads as absent.
function partsOf(e: unknown): { name: string; message: string; flags: string[] } {
  const obj = typeof e === "object" && e !== null ? e : undefined;
  const read = (k: string) =>
    obj === undefined ? undefined : safeRead(() => (obj as Record<string, unknown>)[k]);
  const rawName = read("name");
  const named = typeof rawName === "string" ? scrubText(rawName) : "";
  const name = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(named) ? named : "Error";
  const rawMessage = read("message");
  const message = scrubText(
    typeof rawMessage === "string" ? rawMessage : typeof e === "string" ? e : "",
  ).slice(0, 160);
  return { name, message, flags: FLAG_NAMES.filter((k) => read(k) === true) };
}

// The flags follow the cut message, so the cap never removes them.
export function reasonOf(e: unknown): string {
  const { name, message, flags } = partsOf(e);
  return (
    name +
    (message === "" ? "" : ": " + message) +
    (flags.length ? " [" + flags.join(" ") + "]" : "")
  );
}

// What a status the budget answered may say: a short scrubbed word, or the type when it is not a string.
const statusText = (s: unknown) => (typeof s === "string" ? scrubText(s).slice(0, 40) : typeof s);

async function m5(ctx: MeasureCtx) {
  const ns = ctx.budget as { idFromName: Fn; get: Fn };
  const id = ns.idFromName(BUDGET_NAME);
  type Stub = { lease: Fn; give: Fn; abort: Fn };
  // A stub whose object was aborted is broken, so every call after the abort goes through a stub taken anew.
  const stub = () => ns.get(id) as Stub;
  // A failing step names itself, so the record says which call threw.
  const step = async <T>(name: string, f: () => Promise<T> | T): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      // The inner flags ride on the wrapper, so the wrapper's own cap cannot cut them.
      const p = partsOf(e);
      throw Object.assign(
        new Error(name + " threw " + p.name + (p.message === "" ? "" : ": " + p.message)),
        Object.fromEntries(p.flags.map((k) => [k, true])),
      );
    }
  };
  // Needs one ms more than the figure, so it never fits and only reads what is left.
  const read = { v: 1, needMs: FIGURE_MS + 1, wantMs: FIGURE_MS + 1, figureMs: FIGURE_MS };
  const left = (r: unknown) => {
    const a = r as { status?: unknown; leftMs?: unknown; day?: unknown };
    if (a.status !== "spent" || typeof a.leftMs !== "number" || typeof a.day !== "string")
      throw new Error("the budget did not answer a read: status " + statusText(a.status));
    return { leftMs: a.leftMs, day: a.day };
  };
  const before = left(await step("the first read", async () => stub().lease(read)));
  let granted = false;
  let result: { leftBefore: number; leftAfter: number; survived: boolean } | undefined;
  let failure: unknown;
  let failed = false;
  try {
    const g = (await step("the grant", async () =>
      stub().lease({ v: 1, needMs: 1000, wantMs: 1000, figureMs: FIGURE_MS }),
    )) as { status?: unknown };
    if (g.status !== "granted")
      throw new Error("the budget did not grant: status " + statusText(g.status));
    granted = true;
    // A real abort rejects the call that triggered it; what matters is what the object holds afterwards.
    await Promise.resolve(stub().abort()).catch(() => {});
    const after = left(await step("the read after the abort", async () => stub().lease(read)));
    result = {
      leftBefore: before.leftMs,
      leftAfter: after.leftMs,
      survived: after.leftMs === before.leftMs - 1000,
    };
  } catch (e) {
    failed = true;
    failure = e;
  }
  // The give runs after the outcome is known, so a failing give is recorded and never hides the error on its way.
  const gaveBack = granted
    ? await Promise.resolve(stub().give({ v: 1, day: before.day, ms: 1000 })).then(
        () => true,
        () => false,
      )
    : undefined;
  if (failed) {
    const said = safeRead(() => (failure as { message?: unknown }).message);
    if (gaveBack === false)
      throw new Error(
        (typeof said === "string" ? said : "m5 failed") + "; the grant was not given back",
      );
    throw failure;
  }
  return { ...(result as NonNullable<typeof result>), gaveBack };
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
};
