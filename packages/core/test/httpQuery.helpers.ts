// Shared by the declared query parameter tests (#689).
import assert from "node:assert/strict";
import type { Step } from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { stored } from "./deploy.helpers.ts";
import { type HRig, refusedDeploy } from "./http.helpers.ts";

// Reads `name` both ways, so one run records the two answers in `runner.seen`.
export const read = (name: string): Step[] => [
  ["req", "query", name],
  ["req", "queryAll", name],
];
export const OK: Step[] = [["out", "ok"]];

// What the reads since the last call gave: a value, or the refusal the verb caught.
export function reads(r: HRig) {
  return r.runner.seen.splice(0).map((s) => {
    if (s.error === undefined) return [s.step, s.value];
    return [s.step, "refused", (s.error as { code?: string }).code];
  });
}
export const got = (value: string | undefined, ...all: string[]) => [
  ["query", value],
  ["queryAll", all],
];
export const REFUSED = [
  ["query", "refused", "invalid-input"],
  ["queryAll", "refused", "invalid-input"],
];

// A refused deploy of request_query. A server that does not know the parameter at all also answers 400 naming it, so
// that answer is not accepted.
export async function refusedQuery(r: Rig, res: Response, kept = 0) {
  const b = await refusedDeploy(r, res, "request_query", "invalid-input", kept);
  assert.doesNotMatch(String(b.detail), /unrecognized parameter/);
  return b;
}

export const declared = async (r: Rig) =>
  ((await stored(r))[0]?.declarations.httpVerb as { requestQuery?: unknown } | undefined)
    ?.requestQuery;
