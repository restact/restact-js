// Site checks (ADR 0049): rules the embedding site registers at startup and no verb can change. This file holds the
// registration check, the coverage lookup, preparation with its scoped read, and the judging of a result or a stored
// object.
import { type Deadline, requestTimeout, startDeadline } from "./deadline.ts";
import { encodedName } from "./http.ts";
import { parseJson } from "./json.ts";
import { frozenCopy, plain } from "./native.ts";
import { decide, essence, unavailable } from "./objects.ts";
import { concreteRoute, logSafe, routeKey, splitObjectPath } from "./path.ts";
import { problem } from "./problem.ts";
import { admitsAll } from "./props.ts";
import type { Settled } from "./settle.ts";
import {
  CALLER_FULL,
  CHECK_FAILED,
  FAILED,
  NATIVE_TOO_LARGE,
  RESERVED_CODE,
  RESULT_REFUSED,
  TOO_LARGE,
  VERB_RAISED,
  WEBHOOK_FULL,
} from "./texts.ts";
import type {
  MaybePromise,
  Principal,
  SiteCheckKind,
  SitePrepareCall,
  SiteResult,
} from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

const MEMBERS = ["route", "under", "check", "prepare", "filter", "skip"];
// Every name a `skip` may hold (section 2). `listings` and `events` are not served.
const KINDS: readonly SiteCheckKind[] = [
  "errors",
  "objects",
  "listings",
  "responses",
  "actions",
  "events",
];

export type SiteHook = {
  // The entry's place in the option, for the log line.
  readonly index: number;
  readonly scope: string;
  readonly hook: "check" | "prepare";
  readonly fn: (arg: never) => unknown;
  // The kinds a check's own `skip` names.
  readonly skips: ReadonlySet<SiteCheckKind>;
};
export type Covering = {
  // Deepest path first; at one path `route` before `under`, then registration order (section 3). A `prepare` stands
  // for its predicate here.
  readonly hooks: readonly SiteHook[];
  readonly prepares: readonly SiteHook[];
};
export type SiteRegistry = {
  covering(pattern: string, name: string, accessor?: string): Covering | undefined;
};

const ESCAPE = /%[0-9a-f]{2}/i;
// Spellings no canonical address holds, so a scope with one would start and cover nothing (section 1).
const NEVER = /[\p{Cc}\\?#]|(?:^|[/:]) | (?:[/:]|$)/u;

// Format characters, white space other than a plain space, and what Unicode says to draw as nothing. Pasted text can carry
// one unseen, and the rule would then cover another address than the one it shows (section 1). Variation selectors are
// left out, since ordinary emoji hold them.
const INVISIBLE = /\p{Cf}|(?!\p{Variation_Selector})\p{Default_Ignorable_Code_Point}|[^\S ]/u;

// An object path or `/` as its canonical key, "" for the root; undefined where it is neither.
function underKey(under: string, maxPathBytes: number): string | undefined {
  if (under === "/") return "";
  const path = under.replace(/^\//, "");
  // A `*` or a brace reads as a pattern, and a registration that covers nothing would fail open.
  // A percent escape would start, and not cover, the decoded address (section 1).
  if (path === "" || /[*{}]/.test(path) || ESCAPE.test(path) || NEVER.test(path)) return undefined;
  return splitObjectPath(`/${path}`, maxPathBytes).kind === "object" ? path : undefined;
}

// The option is read once into frozen copies, as `nativeVerbs` is (section 1).
export function checkSiteChecks(opt: unknown, maxPathBytes: number): SiteRegistry | undefined {
  if (opt === undefined) return undefined;
  if (!Array.isArray(opt)) throw new TypeError("createCore: siteChecks must be an array");
  const list: unknown[] = Array.from(opt);
  const byRoute = new Map<string, SiteHook[]>();
  const byPath = new Map<string, SiteHook[]>();
  const prepared = new Set<string>();
  // The most segments any scope has.
  let deepest = 0;
  list.forEach((e, i) => {
    const fail = (member: string, why: string) =>
      new TypeError(`createCore: siteChecks[${i}]${member === "" ? "" : `.${member}`} ${why}`);
    if (!plain(e)) throw fail("", "must be a plain object");
    for (const k of Object.keys(e)) {
      if (!MEMBERS.includes(k)) throw fail(k, "is not a member of a site check");
    }
    const { route, under, check, prepare, filter, skip } = e;
    if (filter !== undefined) throw fail("filter", "is not available yet");
    if ((route === undefined) === (under === undefined)) {
      throw fail("", "must have one scope, route or under");
    }
    if ((check === undefined) === (prepare === undefined)) {
      throw fail("", "must have one hook, check or prepare");
    }
    const hook = check === undefined ? "prepare" : "check";
    const fn = check === undefined ? prepare : check;
    if (typeof fn !== "function") throw fail(hook, "must be a function");

    const scope = route === undefined ? under : route;
    const unseen =
      typeof scope === "string" ? INVISIBLE.exec(scope)?.[0].codePointAt(0) : undefined;
    if (unseen !== undefined) {
      const point = `U+${unseen.toString(16).toUpperCase().padStart(4, "0")}`;
      throw fail(route === undefined ? "under" : "route", `holds an invisible character, ${point}`);
    }

    let map = byPath;
    let key: string;
    if (route === undefined) {
      const k = typeof under === "string" ? underKey(under, maxPathBytes) : undefined;
      if (k === undefined) throw fail("under", "must be / or an object path");
      key = k;
    } else {
      // Accessor names are routes here whatever `accessors` says: a `:get` rule holds with dispatch off.
      const r =
        typeof route === "string" &&
        !route.includes("*") &&
        !ESCAPE.test(route) &&
        !NEVER.test(route)
          ? concreteRoute(route, maxPathBytes, true)
          : undefined;
      if (!r) throw fail("route", "is not a concrete verb route this server accepts");
      map = byRoute;
      key = routeKey(r);
    }

    let skips: ReadonlySet<SiteCheckKind> = new Set();
    if (hook === "prepare") {
      if (route === undefined) throw fail("prepare", "needs a route, not under");
      if (skip !== undefined) throw fail("skip", "belongs to a check");
      if (prepared.has(key)) throw fail("route", `repeats the prepare route ${key}`);
      prepared.add(key);
    } else {
      if (skip !== undefined && !Array.isArray(skip)) throw fail("skip", "must be an array");
      const skipped: unknown[] = skip === undefined ? [] : Array.from(skip as unknown[]);
      if (!skipped.every((k) => (KINDS as readonly unknown[]).includes(k))) {
        throw fail("skip", `may name only ${KINDS.join(", ")}`);
      }
      skips = new Set(skipped as SiteCheckKind[]);
    }
    const entry: SiteHook = Object.freeze({
      index: i,
      scope: `${route === undefined ? "under" : "route"} ${logSafe(key === "" ? "/" : key)}`,
      hook,
      fn: fn as SiteHook["fn"],
      skips,
    });
    const at = map.get(key);
    if (at) at.push(entry);
    else map.set(key, [entry]);
    deepest = Math.max(deepest, key.split("/").length);
  });
  if (list.length === 0) return undefined;
  return Object.freeze({
    covering(pattern: string, name: string, accessor?: string) {
      // A bare read that `:list` answers is also a plain read, which a `:get` route covers.
      const names = accessor === "list" ? [name, "get"] : [name];
      // Nothing below the deepest scope is looked up, so the cost does not grow with the length of the called path.
      const segs = pattern === "" ? [] : pattern.split("/", deepest);
      const found: SiteHook[] = [];
      for (let n = segs.length; n >= 0; n--) {
        const path = segs.slice(0, n).join("/");
        const routes = names.flatMap(
          (x) => byRoute.get(routeKey({ pattern: path, name: x })) ?? [],
        );
        found.push(...routes.sort((a, b) => a.index - b.index), ...(byPath.get(path) ?? []));
      }
      if (found.length === 0) return undefined;
      return { hooks: found, prepares: found.filter((h) => h.hook === "prepare") };
    },
  });
}

export const resultRefused = () => problem(422, "result-refused", {}, { detail: RESULT_REFUSED });
const checkFailed = () => problem(500, "internal", {}, { detail: CHECK_FAILED });

const MAX_LOGGED = 4096;
// The exception as one JSON string: content that reached it cannot start a line of its own.
function quoted(e: unknown): string {
  let text: string;
  try {
    text = String((e as { stack?: unknown } | null | undefined)?.stack ?? e);
  } catch {
    text = "an exception that cannot be read";
  }
  // JSON.stringify leaves DEL, the C1 controls and the line separators as they are.
  const encode = (s: string) =>
    JSON.stringify(s).replace(
      /[\u{7f}-\u{9f}\u{2028}\u{2029}]/gu,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  let n = MAX_LOGGED;
  let out = encode(text.slice(0, n));
  while (out.length > MAX_LOGGED) {
    n >>= 1;
    out = encode(text.slice(0, n));
  }
  return out;
}

const decode = (b: Uint8Array): string | undefined => {
  try {
    // A byte order mark is kept: in JSON it is malformed, and in text it is part of what is sent.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return undefined;
  }
};

// Freezes a parsed value and lists its strings and member names. parseJson bounds the depth.
function freeze(v: unknown, strings: string[]): void {
  if (typeof v === "string") strings.push(v);
  if (typeof v !== "object" || v === null) return;
  if (Array.isArray(v)) {
    for (const x of v) freeze(x, strings);
  } else {
    for (const [k, x] of Object.entries(v)) {
      strings.push(k);
      freeze(x, strings);
    }
  }
  Object.freeze(v);
}

const UTF8_CHARSET = /^[ \t]*charset=(?:utf-8|"utf-8")[ \t]*$/i;

// Whether no client can read the type as naming another charset: every piece between semicolons that mentions one is
// a plain UTF-8 parameter. Stricter than `utf8Only`, which reads the first one only.
const onlyUtf8 = (mediaType: string) =>
  mediaType.split(";").every((p) => !/charset/i.test(p) || UTF8_CHARSET.test(p));

// Whether a function of this media type can be prepared (section 7). Callers receive the type and a predicate never sees
// it, so no parameter but the plain charset is allowed.
const PREPARABLE = /^[ \t]*application\/json[ \t]*(?:;[ \t]*charset=utf-8[ \t]*)?$/i;
export const preparable = (mediaType: string) => PREPARABLE.test(mediaType);

const failed = (h: SiteHook, e: unknown) => {
  console.error(`restact: siteChecks[${h.index}] (${h.scope}, ${h.hook}) failed: ${quoted(e)}`);
  return checkFailed();
};

type Ref = { path: string; member: string; owner: string };

// The read's argument as a canonical object path, a member name and an owner; each member is read once.
function refOf(ref: unknown, maxPathBytes: number): Ref | undefined {
  const { path, member, owner } = (ref ?? {}) as Partial<Record<keyof Ref, unknown>>;
  if (typeof path !== "string" || typeof member !== "string" || typeof owner !== "string") return;
  if (member === "" || /^[$@]/.test(member) || owner === "") return;
  const at = splitObjectPath(`/${path.replace(/^\//, "")}`, maxPathBytes);
  return at.kind === "object" ? { path: at.path, member, owner } : undefined;
}

// Decides on the one stored record, with the original caller's permissions: nothing is inherited, defaulted or shared
// (section 7). Every refusal is the same answer. Never rejects.
async function readMember(
  ctx: VerbsCtx,
  p: Principal,
  dl: Deadline,
  { path, member, owner }: Ref,
): Promise<{ value: unknown } | Response> {
  try {
    const segs = path.split("/");
    for (let n = segs.length; n > 1; n--) {
      if (ctx.secrets?.isMount(segs.slice(0, n).join("/"))) return resultRefused();
    }
    const o = await dl.gate((s) => ctx.store.getObject(path, s));
    if (!o) return resultRefused();
    const d = decide(o, p);
    if (!d) return unavailable(ctx.dl);
    if (o.owner !== owner || !d.canRead || !Object.hasOwn(o.members, member)) {
      return resultRefused();
    }
    const g = ctx.props.at(path).get(member);
    if (g && (g.scope === "shared" || !admitsAll(g.read, p, o.owner))) return resultRefused();
    // The hook gets its own copy.
    return { value: JSON.parse(JSON.stringify(o.members[member])) };
  } catch {
    return unavailable(ctx.dl);
  }
}

// One hook's read. A failure is kept here, whether or not the hook looks at the rejection.
function scopedRead(ctx: VerbsCtx, p: Principal, dl: Deadline) {
  let used = false;
  let ended = false;
  let lost: Response | undefined;
  let misuse: string | undefined;
  let pending: Promise<void> | undefined;
  // Marked handled, so a hook that never awaits the read leaves no unhandled rejection.
  const handled = (r: Promise<unknown>) => {
    r.catch(() => {});
    return r;
  };
  // Kept like a lost read while preparation lasts, so a hook that swallows the rejection does not go on.
  const mistake = (why: string) => {
    if (!ended) misuse ??= why;
    return handled(Promise.reject(new TypeError(why)));
  };
  const read: SitePrepareCall["read"] = (ref) => {
    if (ended) return mistake("read: preparation has ended");
    if (used) return mistake("read may be called once");
    used = true;
    let target: Ref | undefined;
    try {
      target = refOf(ref, ctx.maxPathBytes);
    } catch {
      // A member that throws when read is a malformed argument.
    }
    if (!target) return mistake("read needs an object path, a member name and an owner");
    const got = readMember(ctx, p, dl, target);
    pending = got.then((x) => {
      if (x instanceof Response) lost = x;
    });
    return handled(
      got.then((x) => {
        if (x instanceof Response) throw new Error("the read failed");
        return x.value;
      }),
    );
  };
  return {
    read,
    // Ends the read, waits for one left pending and returns what went wrong with it.
    async end() {
      ended = true;
      await pending;
      return { lost, misuse };
    },
  };
}

export type Prepared = {
  // The replacement input as the guest's own bytes; absent leaves the caller's.
  input?: Uint8Array;
  maxBytes?: number;
  accept: ReadonlyMap<SiteHook, (value: unknown, call: { signal: AbortSignal }) => unknown>;
};

export type Preparing = {
  route: string;
  // The request's principal, whatever the frame runs as.
  caller: Principal;
  // What preparation may take, of the frame's wall limit.
  ms: number;
  // The input cap.
  cap: number;
  late: () => Response;
};

// Runs the `prepare` hooks, deepest path first. The first that refuses or fails ends the step (section 7).
export async function prepare(
  ctx: VerbsCtx,
  cov: Covering,
  a: Preparing,
): Promise<Prepared | Response> {
  const { dl, done } = startDeadline(a.ms);
  const accept = new Map<SiteHook, (value: unknown, call: { signal: AbortSignal }) => unknown>();
  let input: Uint8Array | undefined;
  let maxBytes: number | undefined;
  try {
    for (const h of cov.prepares) {
      if (dl.expired()) return a.late();
      const scoped = scopedRead(ctx, a.caller, dl);
      let made: unknown;
      let failure: { e: unknown } | undefined;
      try {
        const hook = h.fn as (c: SitePrepareCall) => unknown;
        made = await dl.gate(() =>
          hook(
            Object.freeze({
              route: a.route,
              caller: frozenCopy(a.caller),
              signal: dl.signal,
              read: scoped.read,
            }),
          ),
        );
      } catch (e) {
        failure = { e };
      }
      const { lost, misuse } = await scoped.end();
      // The deadline first, then a failed or misused read, which outranks whatever the hook did.
      if (dl.expired()) return a.late();
      if (lost) return lost;
      if (misuse !== undefined) return failed(h, misuse);
      if (failure) return failed(h, failure.e);
      if (made === null) return resultRefused();
      try {
        if (typeof made !== "object" || Array.isArray(made)) {
          return failed(h, "did not return a preparation or null");
        }
        const {
          accept: predicate,
          input: replacement,
          maxBytes: max,
        } = made as { accept?: unknown; input?: unknown; maxBytes?: unknown };
        if (typeof predicate !== "function") return failed(h, "returned no accept function");
        if (max !== undefined) {
          if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
            return failed(h, "returned a maxBytes that is not a positive integer");
          }
          maxBytes = Math.min(max, maxBytes ?? max);
        }
        const self = made;
        accept.set(h, (value, call) => Reflect.apply(predicate, self, [value, call]));
        // The closest hook that gave one wins. Serialized now, apart from what the predicate kept.
        if (input === undefined && replacement !== undefined) {
          const text = JSON.stringify(replacement) as string | undefined;
          if (text === undefined) return failed(h, "returned an input that is not JSON");
          input = new TextEncoder().encode(text);
          if (input.length > a.cap) return problem(413, "payload-too-large");
        }
      } catch (e) {
        return failed(h, e);
      }
      if (dl.expired()) return a.late();
    }
    return {
      accept,
      ...(input === undefined ? {} : { input }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    };
  } finally {
    done();
  }
}

// What a settled error on a `prepare` route becomes once the checks accepted it (section 8): the verb's own code and
// text would otherwise be a way to answer anything.
export function preparedError(s: Settled): Settled {
  if (s.replaced !== undefined) return { ...s, detail: RESERVED_CODE(s.replaced) };
  if (!s.own && RETRY_TEXTS.has(s.detail)) return s;
  if (s.own && !KEPT.has(s.code)) {
    return { ...s, status: 422, code: "invalid-input", detail: VERB_RAISED };
  }
  return { ...s, detail: s.code === "result-refused" ? RESULT_REFUSED : VERB_RAISED };
}
const KEPT = new Set(["invalid-input", "forbidden", "not-found", "conflict"]);
// Fixed host texts that a root's answer extends with whether the verb may have written (`clientAnswer`).
const RETRY_TEXTS = new Set([CALLER_FULL, WEBHOOK_FULL, TOO_LARGE, FAILED]);

type Content = Pick<SiteResult, "strings" | "value">;
// What the hooks share about the bytes, or undefined for a JSON type whose bytes are not one strict value.
function contentOf(bytes: Uint8Array, mediaType: string): Content | undefined {
  const text = decode(bytes);
  const t = essence(mediaType);
  const readable = text !== undefined && onlyUtf8(mediaType);
  if (t !== "application/json" && t !== "text/json" && !t.endsWith("+json")) {
    return { strings: readable ? Object.freeze([text]) : null };
  }
  const value = text === undefined ? undefined : parseJson(text, undefined, { anyInteger: true });
  if (value === undefined) return undefined;
  const strings: string[] = [];
  freeze(value, strings);
  return { value, strings: readable ? Object.freeze(strings) : null };
}

// The result itself: a verb's answer or a stored object. A response also has what is sent beside the body.
type Answer = { mediaType: string; output: Uint8Array } & (
  | { kind: "function" | "object" | "action" }
  | { kind: "response"; status: number; headers: Readonly<Record<string, string>> }
);

export type Judged = (
  | Answer
  // The code and detail the caller would get.
  | { kind: "error"; code: string; message: string }
) & {
  route: string;
  // The request's principal, whatever the frame runs as.
  caller: Principal;
  signal: AbortSignal;
  // The host's own output cap.
  cap: number;
  // When judging ends, on the performance.now() clock, and the answer once that has passed.
  end: number;
  late: () => Response;
};

const ERROR_TYPE = "text/plain; charset=utf-8";

// An action's or a response's: no body is no value and no text, whatever the type (section 10).
const bodyContent = (bytes: Uint8Array, mediaType: string): Content | undefined =>
  bytes.byteLength === 0 ? { strings: Object.freeze([]) } : contentOf(bytes, mediaType);

// A response's header text follows the body's, and is in no list where the body is not text.
function responseContent(a: Extract<Judged, { kind: "response" }>): Content | undefined {
  const content = bodyContent(a.output, a.mediaType);
  if (!content?.strings) return content;
  const disposition = a.headers["content-disposition"];
  const name = disposition === undefined ? undefined : encodedName(disposition);
  const strings = [...content.strings, ...Object.values(a.headers)];
  if (name !== undefined) strings.push(name);
  return { ...content, strings: Object.freeze(strings) };
}

// The bytes, type and content the hooks share, or undefined for a JSON type whose bytes are not one strict value.
function shown(a: Judged) {
  if (a.kind !== "error") {
    return {
      output: a.output,
      mediaType: a.mediaType,
      parse: () => {
        if (a.kind === "response") return responseContent(a);
        return (a.kind === "action" ? bodyContent : contentOf)(a.output, a.mediaType);
      },
    };
  }
  const { code, message } = a;
  return {
    output: new TextEncoder().encode(message),
    mediaType: ERROR_TYPE,
    parse: (): Content => ({ strings: Object.freeze([code, message]) }),
  };
}

// The one deadline of a judged result, ending when judging does (ADR 0049 section 6). It is made only when a hook
// reads `signal` or returns a promise, so a synchronous check starts no timer.
function judgingDeadline(end: number, request: AbortSignal) {
  let own: ReturnType<typeof startDeadline> | undefined;
  let spent: AbortSignal | undefined;
  let over = false;
  const start = () => {
    if (!own) {
      // Rounded up, since a timer drops the fraction and would fire before the end it stands for.
      own = startDeadline(Math.max(0, Math.ceil(end - performance.now())));
      // The request's end stops a hook that is still running.
      request.addEventListener("abort", own.done, { once: true });
    }
    return own.dl;
  };
  return {
    start,
    // A timer can still fire a hair before the clock reads the end, so its abort counts as the end.
    passed: () => own?.dl.expired() ?? false,
    signal(): AbortSignal {
      if (!over || own) return start().signal;
      spent ??= AbortSignal.abort(new DOMException("the request ended", "AbortError"));
      return spent;
    },
    // Aborts the signal, so nothing a hook left running outlives the answer.
    finish() {
      over = true;
      if (!own) return;
      request.removeEventListener("abort", own.done);
      own.done();
    },
  };
}

// What a read may take to be judged, where no verb's limit applies.
const READ_MS = 2000;

// The answer in place of a stored object's representation, or undefined where `output`, the bytes about to be sent,
// may go out. It is judged as the answer of a built-in `:get`; a prepared one can only come from a function.
export function judgeObject(
  ctx: { siteCheckTimeMs: number; dl: Deadline },
  cov: Covering,
  a: { path: string; caller: Principal; output: Uint8Array },
): MaybePromise<Response | undefined> {
  if (cov.prepares.length > 0) return resultRefused();
  return judge(cov, {
    kind: "object",
    route: routeKey({ pattern: a.path.slice(1), name: "get" }),
    mediaType: "application/json",
    output: a.output,
    caller: a.caller,
    signal: ctx.dl.signal,
    // A stored object is no verb's output, so no output cap applies.
    cap: Number.POSITIVE_INFINITY,
    end: Math.min(performance.now() + READ_MS + ctx.siteCheckTimeMs, ctx.dl.at),
    late: () => requestTimeout(),
  });
}

// The kinds a check may skip. A predicate judges a function's answer alone, which no check can skip.
const SKIPPABLE: Partial<Record<Judged["kind"], SiteCheckKind>> = {
  error: "errors",
  object: "objects",
  response: "responses",
  action: "actions",
};

// The hooks that judge a result of this kind; none means it is not judged.
export function hooksFor(cov: Covering, kind: Judged["kind"]): readonly SiteHook[] {
  const skipped = SKIPPABLE[kind];
  return skipped === undefined
    ? cov.hooks
    : cov.hooks.filter((h) => h.hook === "check" && !h.skips.has(skipped));
}

// The answer that replaces a result, or undefined where every check and predicate accepted it (sections 4 to 6, 10).
// A promise only where a hook returned one.
export function judge(
  cov: Covering,
  a: Judged,
  prepared?: Prepared,
): MaybePromise<Response | undefined> {
  const hooks = hooksFor(cov, a.kind);
  if (hooks.length === 0) return undefined;
  const judging = judgingDeadline(a.end, a.signal);
  const expired = () => a.signal.aborted || judging.passed() || performance.now() >= a.end;
  const broken = (e: unknown) => {
    console.error(`restact: siteChecks could not judge a result: ${quoted(e)}`);
    return checkFailed();
  };

  const run = (): MaybePromise<Response | undefined> => {
    const { output, mediaType, parse } = shown(a);
    if (output.byteLength > a.cap) {
      return problem(500, "internal", {}, { detail: NATIVE_TOO_LARGE });
    }
    // Read on both sides of the parse, so a late answer is 504 whatever its bytes (section 6).
    if (expired()) return a.late();
    if (prepared?.maxBytes !== undefined && output.byteLength > prepared.maxBytes) {
      return resultRefused();
    }
    const content = parse();
    if (expired()) return a.late();
    if (!content) return resultRefused();

    const call = (h: SiteHook): unknown => {
      if (h.hook === "prepare") {
        const accept = prepared?.accept.get(h);
        if (!accept) throw new Error("no preparation ran for this answer");
        return accept(
          content.value,
          Object.freeze({
            get signal() {
              return judging.signal();
            },
          }),
        );
      }
      let bytes: Uint8Array | undefined;
      const result: SiteResult = Object.freeze({
        kind: a.kind,
        route: a.route,
        mediaType,
        ...content,
        ...(a.kind === "error" ? { code: a.code, message: a.message } : {}),
        ...(a.kind === "response" ? { status: a.status, headers: a.headers } : {}),
        caller: frozenCopy(a.caller),
        get signal() {
          return judging.signal();
        },
        get bytes() {
          bytes ??= new Uint8Array(output);
          return bytes;
        },
      });
      const check = h.fn as (r: SiteResult) => unknown;
      return check(result);
    };

    // What one hook's outcome ends judging with, or undefined to go on.
    const ruling = (h: SiteHook, verdict: unknown, failure?: { e: unknown }) => {
      // Logged before the clock is read, so a late failure is not lost.
      const broke =
        failure || typeof verdict !== "boolean"
          ? failed(h, failure ? failure.e : `returned ${typeof verdict}, not a boolean`)
          : undefined;
      // Read after the hook too: a late acceptance passes nothing on.
      if (expired()) return a.late();
      if (broke) return broke;
      return verdict === false ? resultRefused() : undefined;
    };
    const unfinished = (h: SiteHook) => {
      console.error(
        `restact: siteChecks[${h.index}] (${h.scope}, ${h.hook}) did not finish in time`,
      );
      return a.late();
    };

    const from = (start: number): MaybePromise<Response | undefined> => {
      for (let i = start; i < hooks.length; i++) {
        const h = hooks[i] as SiteHook;
        if (expired()) return a.late();
        let verdict: unknown;
        let pending: Promise<unknown> | undefined;
        let failure: { e: unknown } | undefined;
        try {
          verdict = call(h);
          if (typeof verdict !== "boolean") {
            // Read once: it may be a getter.
            const then = (verdict as { then?: unknown } | null | undefined)?.then;
            if (typeof then === "function") {
              const thenable = verdict;
              pending = new Promise((ok, no) => void Reflect.apply(then, thenable, [ok, no]));
              // Marked handled, so a rejection nothing waits for is never unhandled.
              pending.catch(() => {});
            }
          }
        } catch (e) {
          failure = { e };
        }
        if (pending && !failure) {
          const later = (v: unknown, f?: { e: unknown }) => {
            // The clock first: what a late promise gave, its own rejection included, is not looked at.
            if (expired()) return unfinished(h);
            return ruling(h, v, f) ?? from(i + 1);
          };
          const wait = pending;
          // The gate throws where the end has passed since the last look; as a rejection it reaches `later` too.
          return new Promise((ok) => ok(judging.start().gate(() => wait))).then(
            (v) => later(v),
            (e: unknown) => later(undefined, { e }),
          );
        }
        const end = ruling(h, verdict, failure);
        if (end) return end;
      }
      return undefined;
    };
    return from(0);
  };

  let out: MaybePromise<Response | undefined>;
  try {
    out = run();
  } catch (e) {
    out = broken(e);
  }
  // The outcome is settled before `finish`, which aborts the signal that judging reads.
  if (out instanceof Promise) return out.catch(broken).finally(judging.finish);
  judging.finish();
  return out;
}
