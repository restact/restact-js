// Site checks (ADR 0049): rules the embedding site registers at startup and no verb can change. This file holds the
// registration check, the coverage lookup and the judging of a result.
import { parseJson } from "./json.ts";
import { frozenCopy, plain } from "./native.ts";
import { essence } from "./objects.ts";
import { concreteRoute, logSafe, routeKey, splitObjectPath } from "./path.ts";
import { problem } from "./problem.ts";
import { CHECK_FAILED, NATIVE_TOO_LARGE, RESULT_REFUSED } from "./texts.ts";
import type { Principal, SiteCheckKind, SiteResult } from "./types.ts";

const MEMBERS = ["route", "under", "check", "prepare", "filter", "skip"];
const KINDS: readonly SiteCheckKind[] = [
  "errors",
  "objects",
  "listings",
  "responses",
  "actions",
  "events",
];
// The kinds this host serves and cannot show to a check yet, so a check whose scope reaches one must skip it
// (section 2). `listings` and `events` are not served.
const UNCHECKED: readonly {
  kind: SiteCheckKind;
  // `name` is the verb name of a `route` scope; only `:get` covers stored objects.
  reaches: (name: string | undefined, httpVerbs: boolean) => boolean;
}[] = [
  { kind: "actions", reaches: () => true },
  { kind: "responses", reaches: (_, httpVerbs) => httpVerbs },
  { kind: "objects", reaches: (name) => name === undefined || name === "get" },
];

export type SiteHook = {
  // The entry's place in the option, for the log line.
  readonly index: number;
  readonly scope: string;
  readonly hook: "check" | "prepare";
  readonly fn: (arg: never) => unknown;
  // A check whose own `skip` names `errors`.
  readonly skipsErrors: boolean;
};
export type Covering = {
  // Deepest path first; at one path `route` before `under`, then registration order (section 3).
  readonly checks: readonly SiteHook[];
  readonly prepares: readonly SiteHook[];
};
export type SiteRegistry = {
  covering(pattern: string, name: string, accessor?: string): Covering | undefined;
};

const ESCAPE = /%[0-9a-f]{2}/i;
// Spellings no canonical address holds, so a scope with one would start and cover nothing (section 1).
const NEVER = /[\p{Cc}\\?#]|(?:^|[/:]) | (?:[/:]|$)/u;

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
export function checkSiteChecks(
  opt: unknown,
  maxPathBytes: number,
  httpVerbs: boolean,
): SiteRegistry | undefined {
  if (opt === undefined) return undefined;
  if (!Array.isArray(opt)) throw new TypeError("createCore: siteChecks must be an array");
  const list: unknown[] = Array.from(opt);
  const byRoute = new Map<string, SiteHook[]>();
  const byPath = new Map<string, SiteHook[]>();
  const prepared = new Set<string>();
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

    let map = byPath;
    let key: string;
    let name: string | undefined;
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
      name = r.name;
    }

    let skipsErrors = false;
    if (hook === "prepare") {
      if (name === undefined) throw fail("prepare", "needs a route, not under");
      if (skip !== undefined) throw fail("skip", "belongs to a check");
      if (name === "get") throw fail("prepare", "cannot cover a :get route");
      if (prepared.has(key)) throw fail("route", `repeats the prepare route ${key}`);
      prepared.add(key);
    } else {
      if (Object.prototype.toString.call(fn) === "[object AsyncFunction]") {
        throw fail("check", "cannot be an async function: that is not supported yet");
      }
      if (skip !== undefined && !Array.isArray(skip)) throw fail("skip", "must be an array");
      const skipped: unknown[] = skip === undefined ? [] : Array.from(skip as unknown[]);
      if (!skipped.every((k) => (KINDS as readonly unknown[]).includes(k))) {
        throw fail("skip", `may name only ${KINDS.join(", ")}`);
      }
      skipsErrors = skipped.includes("errors");
      for (const u of UNCHECKED) {
        if (u.reaches(name, httpVerbs) && !skipped.includes(u.kind)) {
          throw fail("skip", `must name "${u.kind}": this server cannot check them yet`);
        }
      }
    }
    const entry: SiteHook = Object.freeze({
      index: i,
      scope: `${route === undefined ? "under" : "route"} ${logSafe(key === "" ? "/" : key)}`,
      hook,
      fn: fn as SiteHook["fn"],
      skipsErrors,
    });
    const at = map.get(key);
    if (at) at.push(entry);
    else map.set(key, [entry]);
  });
  if (list.length === 0) return undefined;
  return Object.freeze({
    covering(pattern: string, name: string, accessor?: string) {
      // A bare read that `:list` answers is also a plain read, which a `:get` route covers.
      const names = accessor === "list" ? [name, "get"] : [name];
      const segs = pattern === "" ? [] : pattern.split("/");
      const found: SiteHook[] = [];
      for (let n = segs.length; n >= 0; n--) {
        const path = segs.slice(0, n).join("/");
        const routes = names.flatMap(
          (x) => byRoute.get(routeKey({ pattern: path, name: x })) ?? [],
        );
        found.push(...routes.sort((a, b) => a.index - b.index), ...(byPath.get(path) ?? []));
      }
      if (found.length === 0) return undefined;
      return {
        checks: found.filter((h) => h.hook === "check"),
        prepares: found.filter((h) => h.hook === "prepare"),
      };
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

export type Judged = (
  | { kind: "function"; mediaType: string; output: Uint8Array }
  // The code and detail the caller would get.
  | { kind: "error"; code: string; message: string }
) & {
  route: string;
  // The request's principal, whatever the frame runs as.
  caller: Principal;
  signal: AbortSignal;
  // The host's own output cap.
  cap: number;
  // The frame's end on the performance.now() clock, and its answer once that has passed.
  end: number;
  late: () => Response;
};

const ERROR_TYPE = "text/plain; charset=utf-8";

// The bytes, type and content the hooks share, or undefined for a JSON type whose bytes are not one strict value.
function shown(a: Judged) {
  if (a.kind === "function") {
    return {
      output: a.output,
      mediaType: a.mediaType,
      parse: () => contentOf(a.output, a.mediaType),
    };
  }
  const { code, message } = a;
  return {
    output: new TextEncoder().encode(message),
    mediaType: ERROR_TYPE,
    parse: (): Content => ({ strings: Object.freeze([code, message]) }),
  };
}

// The answer that replaces a result, or undefined where every check accepted it (sections 4 to 6, 10).
export function judge(cov: Covering, a: Judged): Response | undefined {
  const checks = a.kind === "error" ? cov.checks.filter((h) => !h.skipsErrors) : cov.checks;
  if (checks.length === 0) return undefined;
  const expired = () => a.signal.aborted || performance.now() >= a.end;
  try {
    const { output, mediaType, parse } = shown(a);
    if (output.byteLength > a.cap) {
      return problem(500, "internal", {}, { detail: NATIVE_TOO_LARGE });
    }
    // Read on both sides of the parse, so a late answer is 504 whatever its bytes (section 6).
    if (expired()) return a.late();
    const content = parse();
    if (expired()) return a.late();
    if (!content) return resultRefused();
    for (const h of checks) {
      if (expired()) return a.late();
      let verdict: unknown;
      let failure: { e: unknown } | undefined;
      try {
        let bytes: Uint8Array | undefined;
        const result: SiteResult = Object.freeze({
          kind: a.kind,
          route: a.route,
          mediaType,
          ...content,
          ...(a.kind === "error" ? { code: a.code, message: a.message } : {}),
          caller: frozenCopy(a.caller),
          signal: a.signal,
          get bytes() {
            bytes ??= new Uint8Array(output);
            return bytes;
          },
        });
        const check = h.fn as (r: SiteResult) => unknown;
        verdict = check(result);
        if (typeof verdict !== "boolean") {
          const then = (verdict as { then?: unknown } | null | undefined)?.then;
          if (typeof then === "function") {
            // Marked handled, so a rejection that follows is never unhandled.
            (verdict as PromiseLike<unknown>).then(
              () => {},
              () => {},
            );
          }
          const got = typeof then === "function" ? "a promise" : typeof verdict;
          failure = { e: `returned ${got}, not a boolean` };
        }
      } catch (e) {
        failure = { e };
      }
      if (failure) {
        console.error(
          `restact: siteChecks[${h.index}] (${h.scope}, ${h.hook}) failed: ${quoted(failure.e)}`,
        );
      }
      // Read after the hook too: a late acceptance passes nothing on.
      if (expired()) return a.late();
      if (failure) return checkFailed();
      if (verdict === false) return resultRefused();
    }
    return undefined;
  } catch (e) {
    console.error(`restact: siteChecks could not judge a result: ${quoted(e)}`);
    return checkFailed();
  }
}
