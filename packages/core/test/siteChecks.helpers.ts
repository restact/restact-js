// Shared fixtures for the site-check tests (ADR 0049). The option has no type in the core yet, so the result a hook is
// given is described here, structurally, from the shared contract.
import assert from "node:assert/strict";
import type { Principal } from "../src/index.ts";
import { composeRig, fn } from "./compose.helpers.ts";
import { verbProblem } from "./invoke.helpers.ts";

export const RESULT_REFUSED = "the site's rules refused this result";
export const CHECK_FAILED = "the server could not check this result";

// The kinds a check under a scope must name while the core cannot show them to it.
export const SKIP = ["objects", "actions"];
export const SKIP_HTTP = [...SKIP, "responses"];

export const PICK = "club/rules:pick";
// A word that only the refused content holds, so a leak shows.
export const MARKER = "plover";
export const ANSWER = JSON.stringify([MARKER]);

export type SiteResult = {
  kind: string;
  route: string;
  mediaType: string;
  bytes: Uint8Array;
  strings: readonly string[] | null;
  value?: unknown;
  code?: string;
  message?: string;
  caller: Principal;
  signal: AbortSignal;
};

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

export async function refusedResult(res: Response, verb: string, marker = MARKER) {
  const sent = await res.clone().text();
  const body = await verbProblem(res, 422, "result-refused", verb);
  assert.equal(body.detail, RESULT_REFUSED);
  assert.equal(res.headers.get("etag"), null, "a refused result has no entity tag");
  assert.ok(!sent.includes(marker), `the refusal holds nothing of the result: ${sent}`);
}
