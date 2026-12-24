// The hosted test front of the one-time run (#318). Every route is a fixed plan step: no request
// field becomes source, input, a deadline, a slot or a key. Dependencies are injected so this file imports no platform module.
import {
  MEASURE_NAMES,
  MEASURE_STEPS,
  type MeasureCtx,
  type MeasureName,
  measures,
} from "./measure.ts";
import { COMPOSE_NAMES, CORE_NAMES, PROBE_NAMES } from "./plan.ts";
import {
  type CoreDeps,
  composeScenarios,
  coreDepth8,
  type Fn,
  type Runner,
  type Verdict,
} from "./scenarios.ts";

type Json = Record<string, unknown>;
type DriverLike = {
  readonly preempts?: boolean;
  readonly preemptsReason?: string;
  invoke(source: string, input: Uint8Array, opts: unknown): unknown;
  close(): Promise<void>;
  readonly wasmVerbs?: object;
};
type CheckLike = {
  readonly id: string;
  run(
    make: () => unknown,
    opts: Json,
  ): Promise<{ id: string; status: string; message: string; ms: number }>;
};

export type FrontEnv = {
  W8_GATE?: string;
  W8_TENANT_ROOT?: string;
  W8_RUN?: string;
  W8_UNTIL?: string;
  EXECUTOR: unknown;
  BUDGET: unknown;
} & Json;

export type FrontDeps = {
  createDriver(o: Json): DriverLike;
  RpcTarget: new () => object;
  contractChecks: readonly CheckLike[];
  core: CoreDeps;
  now(): number;
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
  /** A small wasm component the compile and fuel measurements use; without one they record a failure. */
  component?: Uint8Array;
};

// The driver's own text while its gate is closed (front.ts): the clock probe passed and only the hosted contract job is
// missing. Any other reason means the clock advanced, and then no deadline here would end a loop.
const GATE_TEXT = "the hosted contract job has not passed yet (ADR 0026 section 11)";
const ADVANCED_MESSAGE = "a driver saw the clock advance, so nothing ran";
const MAX_EVENTS = 500;
// One record per driver call, in order, with the core scenario's notes and those of rejected admits and runs between them.
const MAX_CALLS = 150;
const MAX_NOTE = 240;
const SLOTS = 2;
// One object for every probe call: the heavy-call count is per object.
const PROBE_OBJECT = "w8-probe";

const enc = new TextEncoder();
const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0;
const refuse = () => new Response(null, { status: 404 });
const sha256 = async (s: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));

async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

class ClockAdvanced extends Error {}

// A namespace whose admit answers pass through `wrap`; every other call goes straight to the real one.
function wrapAnswers(ns: unknown, wrap: (answer: unknown) => unknown): unknown {
  const space = ns as { idFromName: Fn; get: Fn };
  return {
    idFromName: (name: string) => space.idFromName(name),
    get: (id: unknown) => {
      const stub = space.get(id) as { tryAdmit: Fn; admit: Fn; cancelAdmit: Fn };
      return {
        tryAdmit: async (arg: unknown) => wrap(await stub.tryAdmit(arg)),
        admit: async (arg: unknown) => wrap(await stub.admit(arg)),
        cancelAdmit: (ticket: unknown) => stub.cancelAdmit(ticket),
      };
    },
  };
}

type SessionLike = { run: Fn; cancel: Fn; release: Fn; [Symbol.dispose]?: Fn };

// A granted session's run goes through `run`; the other calls pass at once.
function wrapRuns(
  ns: unknown,
  run: (s: SessionLike, args: unknown[]) => Promise<unknown>,
): unknown {
  return wrapAnswers(ns, (r) => {
    const a = r as { status?: unknown; session?: unknown };
    if (a?.status !== "admitted" || a.session === undefined) return r;
    const s = a.session as SessionLike;
    return {
      ...a,
      session: {
        run: (...args: unknown[]) => run(s, args),
        cancel: (...args: unknown[]) => s.cancel(...args),
        release: () => s.release(),
        [Symbol.dispose]: () => s[Symbol.dispose]?.(),
      },
    };
  });
}

// The executor refuses any env but LOADER, so the gate sits here, one hop before the loader.
function gatedNamespace(ns: unknown, gate: Promise<void>): unknown {
  return wrapRuns(ns, async (s, args) => {
    await gate;
    return s.run(...args);
  });
}

// A string field of whatever was thrown, or "". Reading a hostile value never throws.
const textField = (e: unknown, k: string): string => {
  try {
    const v = (e as Json)[k];
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
};

// Notes why an admit or a session's run rejected, which the driver's record leaves out. The text may be shown here because
// the kit runs only its own fixed verbs behind the gate, so it is the platform's or the kit's. Long hex runs are ids.
function notedNamespace(ns: unknown, note: (text: string) => void): unknown {
  const noted = async (what: string, call: () => unknown) => {
    try {
      return await call();
    } catch (e) {
      const text = `${what}: ${textField(e, "name")}: ${textField(e, "message")}`;
      note(text.replace(/[0-9a-f]{16,}/gi, "[id]"));
      throw e;
    }
  };
  const space = ns as { idFromName: Fn; get: Fn };
  const admits = {
    idFromName: (name: string) => space.idFromName(name),
    get: (id: unknown) => {
      const stub = space.get(id) as { tryAdmit: Fn; admit: Fn; cancelAdmit: Fn };
      return {
        tryAdmit: (arg: unknown) => noted("admit rejected: tryAdmit", () => stub.tryAdmit(arg)),
        admit: (arg: unknown) => noted("admit rejected: admit", () => stub.admit(arg)),
        cancelAdmit: (ticket: unknown) => stub.cancelAdmit(ticket),
      };
    },
  };
  return wrapRuns(admits, (s, args) => noted("run rejected", () => s.run(...args)));
}

// Tells the caller when a root call took its slot, so a measurement need not guess how long admission takes.
function watchedNamespace(ns: unknown, onAdmit: () => void): unknown {
  return wrapAnswers(ns, (r) => {
    if ((r as { status?: unknown } | null)?.status === "admitted") onAdmit();
    return r;
  });
}

// The suite and the core see preempts true only because the front checked the clock itself; invoke and the wasm invoke get a
// root tree when the caller names none, as the suite's own calls carry none. Tokens count up per request, so a request's
// calls do not depend on a random value.
function wrapDriver(d: DriverLike, token: () => string): DriverLike {
  const bound = (t: object, k: string | symbol) => {
    const v = Reflect.get(t, k);
    return typeof v === "function" ? v.bind(t) : v;
  };
  const add = (o: unknown) =>
    typeof o === "object" && o !== null && !("tree" in o) ? { ...o, tree: { token: token() } } : o;
  const wasm =
    d.wasmVerbs === undefined
      ? undefined
      : new Proxy(d.wasmVerbs, {
          get: (t, k) =>
            k === "invoke"
              ? (a: unknown, i: unknown, o: unknown) => (t as { invoke: Fn }).invoke(a, i, add(o))
              : bound(t, k),
        });
  return new Proxy(d, {
    get: (t, k) =>
      k === "preempts"
        ? true
        : k === "invoke"
          ? (s: string, i: Uint8Array, o: unknown) => t.invoke(s, i, add(o))
          : k === "wasmVerbs"
            ? wasm
            : bound(t, k),
  });
}

export function createFrontApp(deps: FrontDeps) {
  const checks = new Map(deps.contractChecks.map((c) => [c.id, c] as const));
  const known = (kind: string, id: string) =>
    kind === "check"
      ? checks.has(id)
      : kind === "measure"
        ? (MEASURE_NAMES as readonly string[]).includes(id)
        : kind === "probe"
          ? (PROBE_NAMES as readonly string[]).includes(id)
          : kind === "compose"
            ? (COMPOSE_NAMES as readonly string[]).includes(id)
            : (CORE_NAMES as readonly string[]).includes(id);

  async function fetch(
    req: Request,
    env: FrontEnv,
    _ctx: { waitUntil(p: Promise<unknown>): void },
  ) {
    // The gate: every refusal is the same empty 404, answered before a driver is built or a binding is read.
    if (req.method !== "POST") return refuse();
    const url = new URL(req.url);
    const m = /^\/w8\/(check|compose|core|measure|probe)\/([^/]+)$/.exec(url.pathname);
    if (!m) return refuse();
    const kind = m[1] as string;
    const id = m[2] as string;
    if (!known(kind, id)) return refuse();
    const { W8_GATE: gate, W8_TENANT_ROOT: root, W8_RUN: run, W8_UNTIL: until } = env;
    if (!isStr(gate) || !isStr(root) || !isStr(run) || !isStr(until)) return refuse();
    // A forgotten teardown fails closed: a missing or unreadable expiry is the same as a past one.
    if (!(deps.now() < Date.parse(until))) return refuse();
    const attemptParams = url.searchParams.getAll("attempt");
    if (attemptParams.length > 1) return refuse();
    const raw = attemptParams[0];
    const attempt = raw === undefined || raw === "1" ? 1 : raw === "2" ? 2 : 0;
    if (attempt === 0) return refuse();
    const auth = req.headers.get("authorization");
    if (auth === null || !auth.startsWith("Bearer ")) return refuse();
    // Digests, so a token of any length compares in constant time.
    if (!deps.timingSafeEqual(await sha256(auth.slice(7)), await sha256(gate))) return refuse();

    const route = `${kind}/${id}`;
    // m6a and m6b ask the same key: b measures what a left behind.
    const keyRoute = id === "m6a" || id === "m6b" ? "measure/m6" : route;
    const [key, gatedKey] = await Promise.all([
      hmacHex(root, `w8/${run}/${keyRoute}/${attempt}`),
      hmacHex(root, `w8/${run}/${keyRoute}/${attempt}/gated`),
    ]);

    const events: { kind: unknown; classification: unknown }[] = [];
    // The driver's scrubbed call records (the diagnostics option, #621 and #622), fixed words and numbers, and the kit's
    // notes. Only the note of a rejected admit or run carries error text; notedNamespace says why it may.
    const calls: Json[] = [];
    // A record or note past the cap is counted, not kept, and the answer says so.
    let dropped = 0;
    const record = (d: unknown) => {
      if (typeof d !== "object" || d === null) return;
      if (calls.length < MAX_CALLS) calls.push(d as Json);
      else dropped++;
    };
    // The core scenario says which deploy answered what, so a call record can be matched to it.
    const note = (text: string) => record({ note: text.slice(0, MAX_NOTE) });
    const truncation = () => (dropped > 0 ? { truncated: dropped } : {});
    let n = 0;
    const token = () => `w8-${++n}`;
    let advanced: { reason: string | null } | undefined;
    let built = 0;
    // Built synchronously in the handler, so the probe reads the frozen clock the platform gives a handler without I/O.
    const build = (tenantKey: string, executor: unknown, slots = SLOTS): DriverLike => {
      const d = deps.createDriver({
        externallyContained: true,
        tenantKey,
        slots: { anonymous: slots },
        budget: { childSecondsPerDay: 3600, namespace: env.BUDGET },
        RpcTarget: deps.RpcTarget,
        executor: notedNamespace(executor, note),
        onEvent: (e: unknown) => {
          const ev = e as { kind?: unknown; classification?: unknown } | null;
          if (events.length < MAX_EVENTS)
            events.push({ kind: ev?.kind, classification: ev?.classification });
        },
        diagnostics: record,
      });
      built++;
      const frozen = d.preempts === true || d.preemptsReason === GATE_TEXT;
      if (!frozen) {
        advanced = { reason: d.preemptsReason ?? null };
        void Promise.resolve(d.close()).catch(() => {});
        throw new ClockAdvanced(ADVANCED_MESSAGE);
      }
      return wrapDriver(d, token);
    };
    // Set on every answer from a route that built a driver, so a clock that moved during any measurement is seen.
    const clockHeader = (): string | undefined =>
      built === 0 ? undefined : advanced === undefined ? "frozen" : "advanced";

    const started = performance.now();
    if (kind === "measure" || kind === "probe") {
      const ms = () => Math.round(performance.now() - started);
      const answer = (status: string, message: string, data: unknown) => {
        const clock = clockHeader();
        return new Response(
          JSON.stringify({ id: route, status, message, ms: ms(), data, calls, ...truncation() }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
              ...(clock === undefined ? {} : { "x-w8-clock": clock }),
            },
          },
        );
      };
      // A thrown message can carry a binding's text, so a failure answers a fixed line and no data.
      try {
        if (kind === "probe") {
          const ns = env.W8PROBE as { idFromName: Fn; get: Fn };
          const stub = ns.get(ns.idFromName(PROBE_OBJECT)) as { run: Fn };
          const data = (await stub.run(id)) as { ok?: unknown } | null;
          if (id !== "g5") return answer("recorded", "recorded", data);
          const ok = data?.ok === true;
          return answer(
            ok ? "pass" : "fail",
            ok ? "no state after a retire" : "state persisted",
            data,
          );
        }
        const data = await measures[id as MeasureName]({
          build: (slots, onAdmit) =>
            build(
              key,
              onAdmit === undefined ? env.EXECUTOR : watchedNamespace(env.EXECUTOR, onAdmit),
              slots,
            ) as unknown as ReturnType<MeasureCtx["build"]>,
          token,
          budget: env.BUDGET,
          component: deps.component,
        });
        return answer("recorded", "recorded", data);
      } catch (e) {
        // Only a step from the closed list is named; the thrown text can carry a binding's, so it is never echoed.
        const step = (e as { step?: unknown } | null)?.step;
        const named =
          kind === "measure" && (MEASURE_STEPS as readonly unknown[]).includes(step)
            ? " at " + String(step)
            : "";
        return answer(
          id === "g5" ? "fail" : "failed",
          advanced === undefined ? "the " + kind + " did not run" + named : ADVANCED_MESSAGE,
          null,
        );
      }
    }
    let verdict: { id: string; status: string; message: string; ms: number } | undefined;
    try {
      if (kind === "check") {
        const check = checks.get(id) as CheckLike;
        // One driver per request: the suite asks once, and a second ask must not build a second set of slots.
        let main: DriverLike | undefined;
        verdict = await check.run(() => (main ??= build(key, env.EXECUTOR)), {
          concurrency: SLOTS,
          makeGated: (gate: Promise<void>) => build(gatedKey, gatedNamespace(env.EXECUTOR, gate)),
        });
      } else {
        const d = build(key, env.EXECUTOR);
        try {
          const v: Verdict =
            kind === "compose"
              ? await (composeScenarios[id] as NonNullable<(typeof composeScenarios)[string]>)(
                  d as unknown as Runner,
                  token,
                )
              : await coreDepth8(d, deps.core, note);
          verdict = { id: route, ...v, ms: Math.round(performance.now() - started) };
        } finally {
          await Promise.resolve(d.close()).catch(() => {});
        }
      }
    } catch (e) {
      if (!(e instanceof ClockAdvanced) && advanced === undefined)
        verdict = {
          id: route,
          status: "fail",
          message: "the route threw: " + String((e as Error)?.message ?? e).slice(0, 200),
          ms: Math.round(performance.now() - started),
        };
    }
    const clockOk = advanced === undefined && built > 0;
    // A driver that saw the clock advance overrides the verdict, whatever the check made of its own refusal.
    const out = advanced
      ? {
          id: verdict?.id ?? route,
          status: "clock-advanced",
          message: ADVANCED_MESSAGE,
          ms: Math.round(performance.now() - started),
          reason: advanced.reason,
        }
      : { ...(verdict as NonNullable<typeof verdict>), reason: null };
    return new Response(
      JSON.stringify({
        id: out.id,
        status: out.status,
        message: out.message,
        ms: out.ms,
        reason: out.reason,
        events,
        calls,
        ...truncation(),
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-w8-clock": clockOk ? "frozen" : "advanced",
        },
      },
    );
  }
  return { fetch };
}
