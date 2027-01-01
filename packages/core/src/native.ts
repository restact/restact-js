// ADR 0040: verbs whose code is a host function. This file holds the registration check, the registry resolution
// reads, and the call: the context a handler gets, its queue, the cap on unsettled handlers, and the race with the
// frame's end. Everything the handler can reach (objects, policy, quota, the commit) is the object import the frame
// already builds, so a native verb has no second path to a store.

import type { Deadline } from "./deadline.ts";
import { jcs } from "./json.ts";
import { essence, legalHeader, MEDIA_TYPE } from "./objects.ts";
import { concreteRoute, NEW_ROUTE_DETAIL, parseRoute, routeKey, validNewPath } from "./path.ts";
import { isPlain, parseVerbWritten } from "./policy.ts";
import { type Settled, settle } from "./settle.ts";
import {
  NATIVE_FAILED,
  NATIVE_NO_QUERY,
  NATIVE_TOO_LARGE,
  NATIVE_UNAVAILABLE,
  REVOKED,
} from "./texts.ts";
import type { NativeContext, Principal, VerbLogEntry, VerbRecord } from "./types.ts";
import { MAX_DESCRIPTION, MAX_WALL_MS, markNative, UI_TYPE } from "./verbRecord.ts";

// Brand on every instance, so a second loaded copy of this package still reads another copy's VerbError as one.
const BRAND = Symbol.for("@restact/core.VerbError");

// What a handler throws for an outcome the caller should see. A code only the server attests reaches the caller as
// the verb's own failure; the one way to raise 503 is the error ctx.unavailable returns (ruling C3).
export class VerbError extends Error {
  readonly #code: string;
  constructor(code: string, message: string) {
    super(message);
    this.#code = code;
    Object.defineProperty(this, "message", { value: message, writable: false, enumerable: false });
    Object.defineProperty(this, BRAND, { value: true });
  }
  get code(): string {
    return this.#code;
  }
}

function asVerbError(e: unknown): { code: string; message: string } | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  if (!(e instanceof VerbError) && (e as Record<symbol, unknown>)[BRAND] !== true) return undefined;
  const { code, message } = e as { code?: unknown; message?: unknown };
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

export type NativeEntry = {
  readonly pattern: string;
  readonly name: string;
  readonly kind: "function" | "action";
  readonly wallMs: number | undefined;
  readonly maxConcurrent: number;
  readonly shadow: "deny" | "allow";
  readonly handler: (ctx: NativeContext) => unknown;
  // Positions of the {id} segments in the pattern.
  readonly idAt: readonly number[];
  readonly record: VerbRecord;
  // Handlers called and not yet settled: the cap's count, shared by every path the pattern matches.
  active: number;
};

export type NativeRegistry = {
  // The records whose name is `name`; bestHead picks among them and the stored candidates.
  named(name: string): readonly VerbRecord[];
  has(pattern: string, name: string): boolean;
  // Every native record, grouped by name: for discovery, the `calls` check of a deploy (ADR 0040 section 7) and the
  // anchor check of a delete.
  all(): readonly VerbRecord[];
  // The entry of a record this registry built; no stored field marks a native verb.
  entryOf(rec: object): NativeEntry | undefined;
  // A verb at pattern `q` named `name` would win over a native verb that has shadow "deny" on some paths (section 10).
  shadows(pattern: string, name: string): boolean;
};

const KNOWN = [
  "route",
  "kind",
  "owner",
  "policy",
  "produces",
  "description",
  "wallMs",
  "calls",
  "shadow",
  "maxConcurrent",
  "handler",
] as const;
const MAX_CALLS = 256;
const DEFAULT_MAX_CONCURRENT = 64;
const MAX_MAX_CONCURRENT = 4096;

export const plain = (v: unknown): v is Record<string, unknown> => {
  if (!isPlain(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// The option is read once into frozen copies: a getter or a Proxy cannot answer differently after construction.
export function checkNativeVerbs(opt: unknown, maxPathBytes: number): NativeRegistry | undefined {
  if (opt === undefined) return undefined;
  if (!Array.isArray(opt)) throw new TypeError("createCore: nativeVerbs must be an array");
  const list: unknown[] = Array.from(opt);
  const byName = new Map<string, VerbRecord[]>();
  const entries = new WeakMap<object, NativeEntry>();
  const keys = new Set<string>();
  list.forEach((e, i) => {
    const fail = (member: string, why: string) =>
      new TypeError(`createCore: nativeVerbs[${i}]${member === "" ? "" : `.${member}`} ${why}`);
    if (!plain(e)) throw fail("", "must be a plain object");
    for (const k of Object.keys(e)) {
      if (!(KNOWN as readonly string[]).includes(k)) {
        throw fail(k, "is not a member of a native verb");
      }
    }
    // Each member once, route first.
    const route = e.route;
    const kind = e.kind;
    const owner = e.owner;
    const policy = e.policy;
    const produces = e.produces;
    const description = e.description;
    const wallMs = e.wallMs;
    const calls = e.calls;
    const shadow = e.shadow;
    const maxConcurrent = e.maxConcurrent;
    const handler = e.handler;

    // The parse a deploy's verb parameter gets.
    const parsed = typeof route === "string" ? parseRoute(route, maxPathBytes) : undefined;
    if (parsed === undefined || "tooLong" in parsed) {
      throw fail("route", "is not a route this server accepts");
    }
    if (!validNewPath(parsed.pattern)) throw fail("route", NEW_ROUTE_DETAIL);
    const key = routeKey(parsed);
    if (keys.has(key)) throw fail("route", `repeats the route ${key}`);
    if (kind !== "function" && kind !== "action") throw fail("kind", "must be function or action");
    if (typeof owner !== "string" || owner === "")
      throw fail("owner", "must be a non-empty string");

    if (!plain(policy)) throw fail("policy", "must be an object with an execute member");
    for (const k of Object.keys(policy)) {
      if (k === "write")
        throw fail("policy.write", "cannot be set: a native verb's code cannot be written");
      if (k !== "execute" && k !== "read") throw fail("policy", `has an unknown member ${k}`);
    }
    const tokens = (member: "execute" | "read", v: unknown): string[] => {
      if (v === undefined) throw fail(`policy.${member}`, "is required");
      // Copied before it is checked, so a getter-laden array cannot pass on one read and store another.
      const c: unknown = Array.isArray(v) ? [...(v as unknown[])] : v;
      if (typeof parseVerbWritten({ [member]: c }) === "string") {
        throw fail(`policy.${member}`, "is not a policy a verb accepts");
      }
      return typeof c === "string" ? [c] : (c as string[]);
    };
    const execute = tokens("execute", policy.execute);
    // A listing then shows a native verb only to the callers it runs for and to its owner.
    const read = policy.read === undefined ? execute : tokens("read", policy.read);

    const decl: Record<string, unknown> = { kind };
    if (produces !== undefined) {
      if (typeof produces !== "string" || !(MEDIA_TYPE.test(produces) && legalHeader(produces))) {
        throw fail("produces", "must be a media type");
      }
      if (kind === "action" && essence(produces) === UI_TYPE) {
        throw fail("produces", `${UI_TYPE} needs kind function`);
      }
      decl.produces = produces;
    }
    if (description !== undefined) {
      if (typeof description !== "string" || description.length > MAX_DESCRIPTION) {
        throw fail("description", `must be a string of at most ${MAX_DESCRIPTION} characters`);
      }
      if (description) decl.description = description;
    }
    let wall: number | undefined;
    if (wallMs !== undefined) {
      if (typeof wallMs !== "number" || !Number.isSafeInteger(wallMs) || wallMs < 1) {
        throw fail("wallMs", "must be a positive integer");
      }
      wall = Math.min(wallMs, MAX_WALL_MS);
      decl.capabilities = Object.freeze({ maxDurationSeconds: wall / 1000 });
    }
    if (calls !== undefined) {
      if (!Array.isArray(calls) || calls.length > MAX_CALLS) {
        throw fail("calls", `must be an array of at most ${MAX_CALLS} entries`);
      }
      const edges = new Map<string, "function" | "action">();
      for (const c of Array.from(calls) as unknown[]) {
        if (!plain(c) || Object.keys(c).some((k) => k !== "route" && k !== "kind")) {
          throw fail("calls", "has an entry that is not { route, kind }");
        }
        const cr = c.route;
        const ck = c.kind;
        // Concrete, no brace and no *, as a deploy's calls entry.
        const t =
          typeof cr === "string" && !cr.includes("*") ? concreteRoute(cr, maxPathBytes) : undefined;
        if (!t) throw fail("calls", "has an entry whose route is not a concrete route");
        if (!validNewPath(t.pattern)) throw fail("calls", NEW_ROUTE_DETAIL);
        if (ck !== "function" && ck !== "action")
          throw fail("calls", "has an entry whose kind is not function or action");
        if (kind === "function" && ck === "action")
          throw fail("calls", "has an action edge on a function");
        const ek = routeKey(t);
        if (edges.has(ek)) throw fail("calls", `names ${ek} twice`);
        edges.set(ek, ck);
      }
      if (edges.size > 0) {
        decl.callGraph = Object.freeze(
          [...edges]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([verb, k]) => Object.freeze({ verb, kind: k })),
        );
      }
    }
    if (shadow !== undefined && shadow !== "deny" && shadow !== "allow") {
      throw fail("shadow", "must be deny or allow");
    }
    if (
      maxConcurrent !== undefined &&
      (typeof maxConcurrent !== "number" ||
        !Number.isInteger(maxConcurrent) ||
        maxConcurrent < 1 ||
        maxConcurrent > MAX_MAX_CONCURRENT)
    ) {
      throw fail("maxConcurrent", `must be an integer from 1 to ${MAX_MAX_CONCURRENT}`);
    }
    if (typeof handler !== "function") throw fail("handler", "must be a function");

    markNative(decl);
    const record = Object.freeze({
      pattern: parsed.pattern,
      name: parsed.name,
      declarations: Object.freeze(decl),
      owner,
      policy: Object.freeze({
        read: Object.freeze(read),
        execute: Object.freeze(execute),
        write: Object.freeze([]),
      }),
      version: "native",
      lang: "",
      code: new Uint8Array(0),
    }) as unknown as VerbRecord;
    const segs = parsed.pattern === "" ? [] : parsed.pattern.split("/");
    keys.add(key);
    entries.set(
      record,
      Object.seal({
        pattern: parsed.pattern,
        name: parsed.name,
        kind,
        wallMs: wall,
        maxConcurrent: maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
        shadow: shadow ?? "deny",
        handler: handler as (ctx: NativeContext) => unknown,
        idAt: segs.flatMap((s, j) => (s === "{id}" ? [j] : [])),
        record,
        active: 0,
      }),
    );
    const group = byName.get(parsed.name);
    if (group) group.push(record);
    else byName.set(parsed.name, [record]);
  });
  if (list.length === 0) return undefined;
  // Fixed from here on, so every reader shares these arrays.
  const all = Object.freeze([...byName.values()].flat());
  for (const group of byName.values()) Object.freeze(group);
  return Object.freeze({
    named: (name: string) => byName.get(name) ?? [],
    has: (pattern: string, name: string) => keys.has(routeKey({ pattern, name })),
    all: () => all,
    entryOf: (rec: object) => entries.get(rec),
    shadows: (pattern: string, name: string) =>
      (byName.get(name) ?? []).some((r) => {
        const n = entries.get(r) as NativeEntry;
        return n.shadow === "deny" && shadowedBy(n.pattern, pattern);
      }),
  });
}

// Whether pattern `q` can win over `n` somewhere: the two agree over their common length, and `q` is deeper, or
// equally deep with the literal where one holds a literal and the other {id} (ADR 0040 section 10).
function shadowedBy(n: string, q: string): boolean {
  if (n === q) return false;
  const ns = n === "" ? [] : n.split("/");
  const qs = q === "" ? [] : q.split("/");
  const common = Math.min(ns.length, qs.length);
  let firstMixed: boolean | undefined;
  for (let i = 0; i < common; i++) {
    const a = ns[i];
    const b = qs[i];
    if (a === b) continue;
    if (a !== "{id}" && b !== "{id}") return false;
    firstMixed ??= b !== "{id}";
  }
  if (qs.length > ns.length) return true;
  return qs.length === ns.length && firstMixed === true;
}

// What the frame needs of a native call, from the frame that makes it.
export type NativeStart = {
  entry: NativeEntry;
  dl: Deadline;
  principal: Principal;
  input: Uint8Array;
  path: readonly string[];
  // The frame's object import and the recorded refusals its calls leave (ADR 0013).
  imports: Record<string, unknown>;
  record: Map<string, Settled>;
  identity: boolean;
  webhooks: boolean;
  // The host has site checks: `settle`'s flag for a code this handler raises.
  checked: boolean;
  // The frame's own wall limit in ms, the end of the tree it runs in on the performance.now() clock, and whether this
  // frame is the request's root: only a root's end is the request deadline.
  own: number;
  until: number;
  root: boolean;
  // The output cap: a native child's bytes enter its parent's worker.
  maxOutput: number;
  // The frame's compose import, absent where composition is not advertised: every ctx.compose call then rejects 501.
  // `remainingMs` is the frame's end less now, so the child runs under the smaller of its own limit and this frame's.
  compose?: (
    route: string,
    input: Uint8Array | undefined,
    remainingMs: number,
  ) => Promise<Uint8Array>;
  sink?: (e: VerbLogEntry) => void;
  // Run synchronously between the cap check and the handler call: the frame's end, and that the frame called.
  onCall: (frameEnd: number) => void;
  // Run when the handler settles, however late.
  onSettle: () => void;
};
export type NativeResult =
  | { kind: "value"; value: Uint8Array }
  // `raised`: the handler raised this error or let out a refusal; without it the host found the failure (ADR 0049
  // section 8).
  | { kind: "settled"; s: Settled; raised?: true }
  // The frame's end passed; `request` when that is the request deadline.
  | { kind: "timeout"; request: boolean };
export type NativeStarted =
  | { kind: "full" }
  | { kind: "expired" }
  | { kind: "running"; result: Promise<NativeResult> };

type HandlerOutcome = { ok: true; v: unknown } | { ok: false; e: unknown };
const noop = () => {};
type Row = { path: string; properties: [string, unknown][]; orderValue: unknown };

// The one TypedArray tag getter, so a subclass cannot spoof a name and another realm's Uint8Array still reads as one.
const tagOf = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  Symbol.toStringTag,
)?.get as (this: unknown) => unknown;
// The built-in getter, since a subclass can override `length` while the copy below reads the real one.
const byteLen = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  "length",
)?.get as (this: Uint8Array) => number;
const viewProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const bufOf = Object.getOwnPropertyDescriptor(viewProto, "buffer")?.get as (
  this: Uint8Array,
) => ArrayBufferLike;
const offOf = Object.getOwnPropertyDescriptor(viewProto, "byteOffset")?.get as (
  this: Uint8Array,
) => number;
const COMPOSE_INPUT_UNREADABLE = "ctx.compose input is not readable";
const isBytes = (v: unknown): v is Uint8Array =>
  ArrayBuffer.isView(v) && tagOf.call(v) === "Uint8Array";

const toWire = (v: unknown) => {
  if (typeof v === "string") return { tag: "text", val: v };
  try {
    return { tag: "json", val: jcs(v) };
  } catch {
    // Not JSON (a BigInt, a cycle): the import refuses it as malformed.
    return { tag: "json", val: "" };
  }
};
const fromWire = (w: unknown): unknown => {
  const v = w as { tag?: unknown; val?: unknown } | null | undefined;
  if (typeof v?.val !== "string") return undefined;
  return v.tag === "text" ? v.val : JSON.parse(v.val);
};
export const frozenCopy = (p: Principal): Principal =>
  Object.freeze({
    sub: p.sub,
    roles: Object.freeze([...p.roles]),
    groups: Object.freeze([...p.groups]),
    scopes: Object.freeze([...p.scopes]),
    // The core's own claims map stays out of a handler's reach: a child reads it.
    claims: new Map(p.claims),
  });

// Steps 16 and 17 of ADR 0040 section 4. Everything up to the handler call is synchronous: the cap check, the place,
// the frame's end and the call have no await between them, so calls reaching it in one tick cannot pass the cap
// together and nothing can answer the frame between the take and the call.
export function startNative(a: NativeStart): NativeStarted {
  const { entry } = a;
  const ctl = new AbortController();
  // The instances this frame's context made, and what each answers: a VerbError attests only here, by identity.
  const made = new WeakSet<VerbError>();
  const answers = new WeakMap<VerbError, Settled>();
  const hints = new WeakMap<VerbError, number>();
  const revokedErrors = new WeakSet<VerbError>();
  let handlerDone = false;
  // Set once the frame's answer is decided: calls still queued are refused without running.
  let decided = false;
  // The first refusal of a call the handler did not see: it is the frame's answer ahead of the handler's outcome.
  let unseen: Settled | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  // The ctx.compose call running now, if any: a child frame's 504 waits for it (section 7).
  let composing: Promise<unknown> | undefined;

  const make = (code: string, message: string, s: Settled) => {
    const e = new VerbError(code, message);
    made.add(e);
    answers.set(e, s);
    return e;
  };
  const revoked = () => {
    const e = make("timeout", REVOKED, { status: 504, code: "timeout", detail: REVOKED });
    revokedErrors.add(e);
    return e;
  };
  const failed: Settled = { status: 500, code: "internal", detail: NATIVE_FAILED };
  // A refusal the object import recorded, as the error the handler sees.
  const refusalOf = (e: unknown): VerbError => {
    if (e instanceof VerbError && made.has(e)) return e;
    const { code, message } = (typeof e === "object" && e !== null ? e : {}) as {
      code?: unknown;
      message?: unknown;
    };
    const s =
      typeof code === "string" && typeof message === "string"
        ? a.record.get(JSON.stringify([code, message]))
        : undefined;
    return s ? make(code as string, message as string, s) : make("internal", NATIVE_FAILED, failed);
  };
  const refuse501 = (message: string) => {
    a.record.set(JSON.stringify(["unsupported-feature", message]), {
      status: 501,
      code: "unsupported-feature",
      detail: message,
    });
    return { code: "unsupported-feature", message };
  };

  // Every promise the context returns is marked handled, derived ones included.
  const handled = <T>(p: Promise<T>): Promise<T> => {
    p.then(noop, noop);
    return p;
  };

  // One queue per frame (section 2): the object import and the compose import keep per-frame state that assumes one
  // call at a time. The returned promise is marked handled, so a refusal the handler never awaits is the frame's answer
  // and never also an unhandled rejection.
  const enqueue = (run: () => unknown): Promise<unknown> => {
    let p: Promise<unknown>;
    if (handlerDone || decided) p = Promise.reject(revoked());
    else {
      p = tail
        .then(() => {
          if (decided) throw revoked();
          return run();
        })
        .then(undefined, (e: unknown) => {
          const v = refusalOf(e);
          if (handlerDone && !decided && !revokedErrors.has(v)) {
            unseen ??= answers.get(v);
            decided = true;
          }
          throw v;
        });
      tail = p.then(noop, noop);
    }
    return handled(p);
  };
  const imp = (name: string, ...args: unknown[]) =>
    enqueue(() => {
      const f = a.imports[name];
      if (typeof f !== "function") {
        // A store with no scan leaves every other call working, so the cause is the query, not object access.
        throw refuse501(
          name === "query" && typeof a.imports.get === "function"
            ? NATIVE_NO_QUERY
            : "object access is not available here",
        );
      }
      return f(...args);
    });
  const read = (p: Promise<unknown>) => handled(p.then(fromWire));
  const done = (p: Promise<unknown>) => handled(p.then(() => undefined));
  const objects: Record<string, unknown> = {
    get: (n: unknown) => read(imp("get", n)),
    getAt: (at: unknown, n: unknown) => read(imp("getAt", at, n)),
    set: (n: unknown, v: unknown) => done(imp("set", n, toWire(v))),
    setAt: (at: unknown, n: unknown, v: unknown) => done(imp("setAt", at, n, toWire(v))),
    setAtIf: (at: unknown, n: unknown, v: unknown, x?: unknown) =>
      done(imp("setAtIf", at, n, toWire(v), x === undefined || x === null ? undefined : toWire(x))),
    remove: (n: unknown) => done(imp("remove", n)),
    removeAt: (at: unknown, n: unknown) => done(imp("removeAt", at, n)),
    delete: () => done(imp("delete")),
    deleteAt: (at: unknown) => done(imp("deleteAt", at)),
    shape: () => imp("shape"),
    shapeAt: (at: unknown) => imp("shapeAt", at),
    query: (...q: unknown[]) =>
      handled(
        imp("query", ...q.slice(0, 6)).then((page) => {
          const pg = page as { objects: Row[]; cursor?: unknown };
          return {
            objects: pg.objects.map((o) => ({
              path: o.path,
              properties: o.properties.map(([k, v]) => [k, fromWire(v)] as [string, unknown]),
              orderValue: fromWire(o.orderValue),
            })),
            ...(pg.cursor === undefined || pg.cursor === null ? {} : { cursor: pg.cursor }),
          };
        }),
      ),
    ...(a.identity
      ? {
          setSubject: (n: unknown) => done(imp("setSubject", n)),
          setSubjectAt: (at: unknown, n: unknown) => done(imp("setSubjectAt", at, n)),
        }
      : {}),
  };

  const ctx: NativeContext = Object.freeze({
    principal: frozenCopy(a.principal),
    input: a.input,
    path: Object.freeze([...a.path]),
    ids: Object.freeze(entry.idAt.map((i) => a.path[i] as string)),
    signal: ctl.signal,
    // The call takes its turn; where composition is not advertised it is then refused, before any check.
    compose: (route: string, input?: Uint8Array) => {
      // Refused before the call takes its turn or reaches a child. The child gets a plain view of the real bytes, so a
      // subclass that lies about its length cannot slip under the size cap.
      if (input !== undefined && !isBytes(input)) {
        return Promise.reject(new TypeError("ctx.compose input must be a Uint8Array or undefined"));
      }
      // Intrinsic getters only: an own getter can throw or lie. Building the view throws on a detached buffer.
      let bytes: Uint8Array | undefined;
      try {
        if (input === undefined) bytes = undefined;
        else {
          const buf = bufOf.call(input);
          const off = offOf.call(input);
          // A view whose own accessors throw or disagree with the real ones is refused, not trusted either way.
          if (input.buffer !== buf || input.byteOffset !== off) {
            throw new Error(COMPOSE_INPUT_UNREADABLE);
          }
          bytes = new Uint8Array(buf, off, byteLen.call(input));
        }
      } catch {
        // The thrown value is never read: a hostile view can throw a revoked Proxy that throws on any inspection.
        return Promise.reject(new TypeError(COMPOSE_INPUT_UNREADABLE));
      }
      return enqueue(() => {
        const f = a.compose;
        if (f === undefined) throw refuse501("composition is not available here");
        const run = f(route, bytes, frameEnd - performance.now());
        composing = run;
        const clear = () => {
          if (composing === run) composing = undefined;
        };
        run.then(clear, clear);
        return run;
      }) as Promise<Uint8Array>;
    },
    objects: Object.freeze(objects) as unknown as NativeContext["objects"],
    log(line: string, level?: string) {
      if (decided || !a.sink) return;
      try {
        a.sink({
          stream: "log",
          ...(typeof level === "string" ? { level } : {}),
          line: String(line),
          truncated: false,
        });
      } catch {}
    },
    unavailable(retryAfterSeconds?: number) {
      const n: unknown = retryAfterSeconds === undefined ? 1 : retryAfterSeconds;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 30) {
        throw new TypeError("unavailable takes an integer number of seconds from 1 to 30");
      }
      const e = new VerbError("unavailable", NATIVE_UNAVAILABLE);
      made.add(e);
      hints.set(e, n);
      return e;
    },
  });

  // The deadline is checked before the cap, so a frame past its end answers as a timeout whatever the load.
  const now = performance.now();
  const left = a.until - now;
  const ms = Math.min(a.own, left);
  if (ms <= 0 || a.dl.expired()) return { kind: "expired" };
  // The cap: the one place a native call can be refused after admission, the input read and the claim.
  if (entry.active >= entry.maxConcurrent) return { kind: "full" };
  const frameEnd = now + ms;
  const requestLimited = a.root && left <= a.own;

  // Take the place and call, with nothing that can throw or answer in between.
  entry.active++;
  a.onCall(frameEnd);
  let sync: HandlerOutcome | undefined;
  let outcome: Promise<HandlerOutcome> | undefined;
  // The place is given back when the handler settles, however late, and exactly once: from one of these branches.
  const settled = (r: HandlerOutcome): HandlerOutcome => {
    handlerDone = true;
    entry.active--;
    a.onSettle();
    return r;
  };
  try {
    // Not entry.handler(ctx): the handler's this must not be the registry's own entry, whose cap it could reset.
    const h: unknown = Reflect.apply(entry.handler, undefined, [ctx]);
    if (typeof (h as { then?: unknown } | null | undefined)?.then === "function") {
      outcome = new Promise<unknown>((res) => res(h)).then(
        (v) => settled({ ok: true, v }),
        (e: unknown) => settled({ ok: false, e }),
      );
    } else sync = settled({ ok: true, v: h });
  } catch (e) {
    sync = settled({ ok: false, e });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let remove: (() => void) | undefined;
  const ended = new Promise<"end">((res) => {
    timer = setTimeout(() => res("end"), ms);
    // The handler's signal aborts with the frame's, in the same turn, as a driver's does.
    remove = a.dl.onAbort(() => {
      decided = true; // first: a listener on the handler's signal meets a revoked context
      ctl.abort(new DOMException("the verb exceeded its time limit", "TimeoutError"));
      res("end");
    });
  });
  const drained: Promise<HandlerOutcome> = (
    outcome ?? Promise.resolve(sync as HandlerOutcome)
  ).then(async (r) => {
    // The handler has settled, so no new call is queued: this is the last of them.
    await tail;
    return r;
  });

  const asResult = (r: HandlerOutcome): NativeResult => {
    if (r.ok) {
      const v = r.v;
      if (!isBytes(v)) return { kind: "settled", s: failed };
      if (byteLen.call(v) > a.maxOutput) {
        return { kind: "settled", s: { status: 500, code: "internal", detail: NATIVE_TOO_LARGE } };
      }
      // Copied once, so what the handler keeps changes nothing the frame sends.
      return { kind: "value", value: new Uint8Array(v) };
    }
    try {
      const own = asVerbError(r.e);
      if (own === undefined) return { kind: "settled", s: failed };
      if (r.e instanceof VerbError && made.has(r.e)) {
        const hint = hints.get(r.e);
        if (hint !== undefined) {
          return {
            kind: "settled",
            s: { status: 503, code: "unavailable", detail: NATIVE_UNAVAILABLE, retryAfter: hint },
          };
        }
        const s = answers.get(r.e) ?? failed;
        // `failed` stands for an import that threw no refusal.
        return { kind: "settled", s, ...(s === failed ? {} : { raised: true as const }) };
      }
      const s = settle({ ...own, minted: false }, false, a.webhooks, a.checked);
      return { kind: "settled", s, raised: true };
    } catch {
      return { kind: "settled", s: failed };
    }
  };

  const result = (async (): Promise<NativeResult> => {
    try {
      const first = await Promise.race([drained, ended]);
      // A value that arrives past the limit is never an answer.
      const over = first === "end" || performance.now() >= frameEnd || a.dl.expired();
      decided = true;
      if (over) {
        ctl.abort(new DOMException("the verb exceeded its time limit", "TimeoutError"));
        // A child's 504 reaches its parent only once its running child has answered, so an uploaded parent cannot
        // resume while an uploaded grandchild still runs. A root answers at once; a running objects call is not held.
        if (!a.root && composing) await composing.then(noop, noop);
        return { kind: "timeout", request: requestLimited || a.dl.expired() };
      }
      ctl.abort(new DOMException("the invocation has ended", "AbortError"));
      if (unseen) return { kind: "settled", s: unseen, raised: true };
      return asResult(first as HandlerOutcome);
    } catch {
      return { kind: "settled", s: failed };
    } finally {
      clearTimeout(timer);
      remove?.();
    }
  })();
  return { kind: "running", result };
}
