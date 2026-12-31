// Shared rig for the runs-as-owner tests (ADR 0038 sections 1 to 4): a core with the option on, implicit binding so a
// write grantee can replace a verb without owning its anchor, and the reads a test makes of the stored record.
import assert from "node:assert/strict";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, ROUTE } from "./deploy.helpers.ts";

export { ROUTE };
export const PATH = `/${ROUTE}`;
export const HOLD_DETAIL = "the stored verb needs runs-as-owner, which this server does not run";
export const OWNER_ONLY = "this verb runs as its owner; only its owner may replace it";
export const BAD_VALUE = "parameter runs_as must be owner or caller";
export const ANON_DETAIL = "an anonymous deployer has no authority to lend";
export const WARN = "anyone may run this verb as its owner";

type Over = NonNullable<Parameters<typeof rig>[0]>;
// Option on unless the test says otherwise (an explicit undefined leaves it out).
export const raRig = (over: Over = {}) =>
  rig({ objectBinding: "implicit", runsAsOwner: true, ...over });

export const dep = (r: Rig, as: CallInit["as"], query = "", route = ROUTE) =>
  deploy(r, route, { as, ...(query ? { query } : {}) });

export const declsOf = async (r: Rig, route = ROUTE) => {
  const i = route.lastIndexOf(":");
  const rec = await r.innerVerbs.get(route.slice(0, i), route.slice(i + 1));
  return rec ? { ...(rec.declarations as Record<string, unknown>) } : undefined;
};

// A 400 or 403 problem whose `errors` entry names a parameter, and whose detail is the fixed text.
export async function problemWith(
  res: Response,
  status: number,
  code: string,
  detail: string,
  param?: string,
) {
  assert.equal(res.status, status, await res.clone().text());
  const b = (await res.json()) as Record<string, unknown>;
  assert.equal(b.restact_code, code);
  assert.equal(b.detail, detail);
  if (param !== undefined) {
    const errors = b.errors as { source?: { parameter?: string } }[] | undefined;
    assert.equal(errors?.[0]?.source?.parameter, param, JSON.stringify(b));
  }
  return b;
}
