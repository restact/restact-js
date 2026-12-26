// Shared fixtures for the native-verb tests (ADR 0040). The option, VerbError and the fixed texts do not exist until the
// implementation lands, so they are reached through the module namespaces and each use asserts the export first: a red
// test then says what is missing, not that undefined is not a constructor. The types are local and structural, copied
// from the ADR's section 2, so the files typecheck before and after.
import assert from "node:assert/strict";
import * as api from "../src/index.ts";
import * as texts from "../src/texts.ts";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import { flush, noUnhandled, until as untilBase } from "./deadline.helpers.ts";
import { text, verbProblem, who } from "./invoke.helpers.ts";

export { flush, noUnhandled, text, verbProblem, who };
// Bounded at 5 s, not the base helper's 10: a red run then fails each wait quickly instead of stacking 10 s waits.
export const until = (cond: () => boolean, what: string, ms = 5000) => untilBase(cond, what, ms);
export const enc = (s: string) => new TextEncoder().encode(s);

// ADR 0040 section 2: the context, as the ADR writes it.
type Call = (...a: unknown[]) => Promise<unknown>;
export type Objects = Record<
  | "get"
  | "getAt"
  | "set"
  | "setAt"
  | "setAtIf"
  | "remove"
  | "removeAt"
  | "delete"
  | "deleteAt"
  | "shape"
  | "shapeAt"
  | "query"
  | "setSubject"
  | "setSubjectAt",
  Call
>;
export type Ctx = {
  readonly principal: {
    sub: string | null;
    roles: readonly string[];
    groups: readonly string[];
    scopes: readonly string[];
    claims: ReadonlyMap<string, string>;
  };
  readonly input: Uint8Array;
  readonly path: readonly string[];
  readonly ids: readonly string[];
  readonly signal: AbortSignal;
  compose(route: string, input?: Uint8Array): Promise<Uint8Array>;
  readonly objects: Objects;
  log(line: string, level?: string): void;
  unavailable(retryAfterSeconds?: number): Error;
};
export type Handler = (ctx: Ctx) => Uint8Array | Promise<Uint8Array>;
// A handler that returns what it likes: the outcome tests return strings, null and so on on purpose.
export type LooseHandler = (ctx: Ctx) => unknown;
export type Entry = Record<string, unknown>;

// "@restact/core exports VerbError" (ADR 0040 section 6): the constructor, asserted where it is used.
export function VerbErrorClass(): new (code: string, message: string) => Error & { code: string } {
  const c = (api as Record<string, unknown>).VerbError;
  assert.equal(typeof c, "function", "@restact/core must export VerbError (ADR 0040 section 6)");
  return c as never;
}
export const verr = (code: string, message = "m") => new (VerbErrorClass())(code, message);

// A fixed text from texts.ts (ADR 0040 section "Consequences"), asserted to exist.
export function fixed(name: string): string {
  const v = (texts as Record<string, unknown>)[name];
  assert.equal(typeof v, "string", `texts.ts must export ${name} (ADR 0040 Consequences)`);
  return v as string;
}
export const { NOTHING_RAN, MAY_HAVE_WRITTEN, withClause } = texts;
export const full = () => withClause(fixed("NATIVE_FULL"), NOTHING_RAN);
export const unavailableFn = () =>
  withClause(fixed("NATIVE_UNAVAILABLE"), fixed("NOTHING_WRITTEN"));
export const unavailableAct = () => withClause(fixed("NATIVE_UNAVAILABLE"), MAY_HAVE_WRITTEN);

// A registration with the members every test needs; `over` replaces or adds any member.
export function nv(
  route: string,
  kind: "function" | "action",
  handler: unknown,
  over: Entry = {},
): Entry {
  return { route, kind, owner: "platform", policy: { execute: "public" }, handler, ...over };
}
export const fn = (route: string, handler: unknown, over: Entry = {}) =>
  nv(route, "function", handler, over);
export const act = (route: string, handler: unknown, over: Entry = {}) =>
  nv(route, "action", handler, over);

type RigOver = Parameters<typeof rig>[0];
// A rig whose core has the entries registered. A runner is still needed, and the rig's stub is one that records calls,
// so "the runner is never called for a native verb" reads off `stub.calls`.
export function nrig(entries: unknown, over: RigOver = {}): Rig {
  return rig({ ...over, nativeVerbs: entries });
}

// The slot an HTTP call at `route` (`a/b:v`) is made to; a function is a GET and an action a POST.
export const post = (r: Rig, route: string, o: CallInit = {}) =>
  r.call("POST", `/${route}`, { as: "alice", body: "ok", ...o });
export const getv = (r: Rig, route: string, o: CallInit & { q?: string } = {}) =>
  r.call("GET", `/${route}${o.q ?? ""}`, { as: "alice", ...o });

// core.invoke as `sub` (null: anonymous).
export const invoke = (
  r: Rig,
  route: string,
  input: string | Uint8Array = "",
  sub: string | null = "alice",
) => r.core.invoke(route, typeof input === "string" ? enc(input) : input, { principal: who(sub) });

export type Gate = { p: Promise<void>; open(): void };
export function gate(): Gate {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
}

// A handler whose behaviour the input text picks, with counters the tests read. It ignores its signal wherever the mode
// says so, since a handler that honours it gives its place back and hides the cap.
//   ok          resolves "ok" while the frame runs
//   sync        returns a Uint8Array with no promise
//   sync-throw  throws synchronously
//   throw       rejects while the frame runs
//   hang        waits for the gate, then resolves "late"; ignores its signal
//   hang-throw  waits for the gate, then rejects; ignores its signal
//   sig         waits for its signal, then resolves "aborted"
export function modal() {
  const st = {
    entered: 0,
    settled: 0,
    signals: [] as AbortSignal[],
    gate: gate(),
    // A new gate for the next hangers; the old one stays as it was.
    regate() {
      st.gate = gate();
      return st.gate;
    },
  };
  const done = <T>(v: T): T => {
    st.settled++;
    return v;
  };
  const handler = (ctx: Ctx): Uint8Array | Promise<Uint8Array> => {
    st.entered++;
    st.signals.push(ctx.signal);
    const mode = text(ctx.input);
    const g = st.gate;
    if (mode === "sync") return done(enc("sync"));
    if (mode === "sync-throw") {
      st.settled++;
      throw new Error("sync boom");
    }
    return (async () => {
      try {
        if (mode === "throw") {
          await Promise.resolve();
          throw new Error("boom");
        }
        if (mode === "hang") {
          await g.p;
          return enc("late");
        }
        if (mode === "hang-throw") {
          await g.p;
          throw new Error("late boom");
        }
        if (mode === "sig") {
          await new Promise<void>((res) =>
            ctx.signal.addEventListener("abort", () => res(), { once: true }),
          );
          return enc("aborted");
        }
        await Promise.resolve();
        return enc("ok");
      } finally {
        st.settled++;
      }
    })();
  };
  return Object.assign(st, { handler });
}

// A refusal for a native verb at its cap: 503 unavailable, NATIVE_FULL joined to NOTHING_RAN, no Retry-After, tagged.
export async function assertFull(res: Response, verb: string) {
  const b = await verbProblem(res, 503, "unavailable", verb);
  assert.equal(b.detail, full(), "NATIVE_FULL; nothing ran");
  assert.equal(res.headers.get("retry-after"), null, "a cap refusal sends no Retry-After");
  return b;
}

// The cap check the ADR's tests end with: `max` calls whose handlers hang are all called, and the next is refused with
// its handler not called. A place that was never given back fails the first part; one given back twice leaves the count
// too low and fails the second. The hangers are released at the end and the verb is checked to answer again.
export async function capCheck(
  r: Rig,
  m: ReturnType<typeof modal>,
  route: string,
  max: number,
  verb = `:${route.split(":").pop()}`,
  // `as` is a USERS name or a JSON principal spec (dataPlane.helpers.ts), so a fresh caller is a JSON sub.
  // A rig with a per-caller admission limit needs each call made by a different caller, so that admission never
  // refuses before the cap does; the default is one caller for every call.
  distinctCallers = false,
) {
  const before = m.entered;
  const g = m.regate();
  const as = (i: number) =>
    distinctCallers ? { as: JSON.stringify({ sub: `cap-caller-${i}` }) } : {};
  const held = Array.from({ length: max }, (_, i) => post(r, route, { body: "hang", ...as(i) }));
  await until(() => m.entered === before + max, `${max} handlers called`);
  const refused = await post(r, route, { body: "ok", ...as(max) });
  await assertFull(refused, verb);
  assert.equal(m.entered, before + max, "the refused call's handler was not called");
  g.open();
  await Promise.all(held.map((p) => p.then((x) => x.arrayBuffer())));
  await until(() => m.settled === m.entered, "the hangers settled");
  await flush();
  const after = await post(r, route, { body: "ok", ...as(max + 1) });
  assert.equal(after.status, 200, "a place is free again once the handlers settled");
}
