// Shared fixtures for the site-check tests (ADR 0049).
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { SitePrepareCall, SiteResult } from "../src/types.ts";
import { composeRig, fn } from "./compose.helpers.ts";
import { aliceOperator, isPrivate, rig, varyHas } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { BASE, outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";
import { verbProblem } from "./invoke.helpers.ts";

export const RESULT_REFUSED = "the site's rules refused this result";
export const CHECK_FAILED = "the server could not check this result";

// The kinds a check names where its rows do not judge stored objects, actions or responses.
export const SKIP = ["objects", "actions"];
export const SKIP_HTTP = [...SKIP, "responses"];

export const PICK = "club/rules:pick";
// The route the preparations cover.
export const PLAN = "club/rules:plan";
// A word that only the refused content holds, so a leak shows.
export const MARKER = "plover";
export const ANSWER = JSON.stringify([MARKER]);

export type { SitePrepareCall, SiteResult };

const MEMBERS = [
  "kind",
  "route",
  "mediaType",
  "bytes",
  "strings",
  "value",
  "code",
  "message",
  "caller",
  "signal",
] as const;

// A check that keeps a plain copy of each result. A member the result lacks stays absent from the copy.
export function recorder(verdict: unknown = true) {
  const seen: SiteResult[] = [];
  const check = (result: SiteResult): unknown => {
    const copy: Record<string, unknown> = {};
    for (const k of MEMBERS) if (k in result) copy[k] = result[k];
    copy.bytes = new Uint8Array(result.bytes);
    copy.strings = result.strings === null ? null : [...result.strings];
    seen.push(copy as SiteResult);
    return typeof verdict === "function"
      ? (verdict as (r: SiteResult) => unknown)(result)
      : verdict;
  };
  return { check, seen };
}

export const under = (scope: string, check: unknown, skip: string[] = SKIP) => ({
  under: scope,
  check,
  skip,
});
export const atRoute = (route: string, check: unknown, skip: string[] = SKIP) => ({
  route,
  check,
  skip,
});

type Over = NonNullable<Parameters<typeof composeRig>[0]>;
// A core with the registrations and one uploaded function at club/rules:pick that answers `out`.
export async function checkedRig(siteChecks: unknown, out = ANSWER, over: Over = {}) {
  const r = composeRig({ ...over, siteChecks });
  await fn(r, PICK, [["out", out]]);
  return r;
}

// A `prepare` that keeps each call it was given. `made` is what it returns, or a function of the call.
export function preparer(made: unknown = { accept: () => true }) {
  const calls: SitePrepareCall[] = [];
  const prepare = (call: SitePrepareCall): unknown => {
    calls.push(call);
    return typeof made === "function" ? (made as (c: SitePrepareCall) => unknown)(call) : made;
  };
  return { prepare, calls };
}
export const at = (route: string, prepare: unknown) => ({ route, prepare });

export async function refusedResult(res: Response, verb: string, marker = MARKER) {
  const sent = await res.clone().text();
  const body = await verbProblem(res, 422, "result-refused", verb);
  assert.equal(body.detail, RESULT_REFUSED);
  assert.equal(res.headers.get("etag"), null, "a refused result has no entity tag");
  assert.ok(!sent.includes(marker), `the refusal holds nothing of the result: ${sent}`);
}

export const privately = (res: Response) => {
  assert.ok(isPrivate(res), res.headers.get("cache-control") ?? "no cache-control");
  assert.ok(varyHas(res, "authorization"), res.headers.get("vary") ?? "no vary");
};

// A check that never answers. `calls` holds what would settle each one.
export function hanging() {
  const calls: ((v: unknown) => void)[] = [];
  const check = () => new Promise((ok) => calls.push(ok));
  return { check, calls };
}
export const logged = (t: TestContext) => t.mock.method(console, "error", () => {});
// The host's own lines: Node also warns there the first time a test mocks its timers.
export const lines = (log: ReturnType<typeof logged>) =>
  log.mock.calls
    .map((c) => c.arguments.map(String).join(" "))
    .filter((line) => line.startsWith("restact:"));

export type Rigged = ReturnType<typeof siteRig>;
export type Answer = {
  status?: number;
  type?: string;
  fields?: [string, string][];
  body?: string | Uint8Array;
  // The error the verb raises or passes on, in place of an answer.
  raise?: { code: string; message: string; minted?: boolean };
};
export type Verb = (c: StubCall) => Answer | Promise<Answer>;
export type RigOver = NonNullable<Parameters<typeof rig>[0]>;

type ResponseImport = {
  setStatus(n: number): void;
  setHeader(name: string, value: string): void;
  setContentType(type: string): void;
};
type ObjectImport = {
  set(name: string, value: unknown): unknown;
  setAt(path: string, name: string, value: unknown): unknown;
  setAtIf(path: string, name: string, value: unknown, expected: unknown): unknown;
  removeAt(path: string, name: string): unknown;
};
type Compose = { invoke(route: string, input: Uint8Array, call: { remainingMs: number }): unknown };
type Imports = { response: ResponseImport; object: ObjectImport; compose: Compose };
export const imports = (c: StubCall) => c.opts.imports as unknown as Imports;

// A core with HTTP verbs whose stub runner looks the verb up by its source, so a test writes it as a function.
export function siteRig(over: RigOver = {}) {
  const verbs = new Map<string, Verb>();
  const runs: string[] = [];
  const runner = Object.assign(
    stubRunner(async (c) => {
      const verb = verbs.get(c.source);
      if (!verb) return outErr("boom", `no verb ${c.source}`);
      runs.push(c.source);
      const a = await verb(c);
      const res = () => imports(c).response;
      try {
        if (a.status !== undefined) res().setStatus(a.status);
        if (a.type !== undefined) res().setContentType(a.type);
        for (const [k, v] of a.fields ?? []) res().setHeader(k, v);
      } catch {
        // as a verb that catches a refused setter does: the core has recorded it
      }
      if (a.raise) return outErr(a.raise.code, a.raise.message, a.raise.minted ?? false);
      return outOk(a.body ?? "");
    }),
    { preempts: true, asyncImports: true, httpFrames: true },
  );
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    operator: aliceOperator,
    httpVerbs: {},
    ...over,
    runner,
  });
  return Object.assign(r, { verbs, runs });
}

// `produces: null` deploys without the parameter.
export type Deploy = {
  kind?: "action" | "function";
  produces?: string | null;
  query?: string;
  http?: boolean;
};
export async function put(r: Rigged, route: string, verb: Verb | Answer, o: Deploy = {}) {
  r.verbs.set(route, typeof verb === "function" ? verb : () => verb);
  const res = await deploy(r, route, {
    as: "alice",
    kind: o.kind ?? "action",
    src: route,
    query: [
      o.http === false ? "" : "http=true",
      o.produces === null ? "" : `produces=${encodeURIComponent(o.produces ?? "application/json")}`,
      o.query ?? "",
    ]
      .filter(Boolean)
      .join("&"),
  });
  assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
}
export const post = (
  r: Pick<Rigged, "call">,
  route = "a/b:h",
  headers: Record<string, string> = {},
) => r.call("POST", `/${route}`, { as: "alice", body: "x", headers });
export const get = (
  r: Pick<Rigged, "call">,
  route = "a/b:h",
  headers: Record<string, string> = {},
) => r.call("GET", `/${route}`, { as: "alice", headers });

// A check that keeps what it was given, copied, and answers `verdict`.
export function watch(verdict: (r: SiteResult) => unknown = () => true) {
  const seen: (SiteResult & { headersFrozen: boolean })[] = [];
  const check = (result: SiteResult) => {
    seen.push({
      ...result,
      strings: result.strings === null ? null : [...result.strings],
      ...(result.headers ? { headers: { ...result.headers } } : {}),
      headersFrozen: Object.isFrozen(result.headers),
      bytes: new Uint8Array(result.bytes),
    });
    return verdict(result);
  };
  return { check, seen };
}

// One tool call over MCP, as `as`. `sent` is the whole reply, for a search for content.
export async function mcpCall(r: Pick<Rigged, "core">, tool: string, args: object, as = "alice") {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": as },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    }),
    {},
    null,
  );
  const sent = await res.text();
  const { result } = JSON.parse(sent) as {
    result: { isError?: boolean; structuredContent?: { restact_code?: string; status?: number } };
  };
  return { res, sent, result };
}
