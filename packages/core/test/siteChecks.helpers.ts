// Shared fixtures for the site-check tests (ADR 0049).
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { SitePrepareCall, SiteResult } from "../src/types.ts";
import { composeRig, fn } from "./compose.helpers.ts";
import { isPrivate, varyHas } from "./dataPlane.helpers.ts";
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
