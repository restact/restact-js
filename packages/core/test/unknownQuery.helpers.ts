// The query strings and the refusal shared by the unknown-query-parameter tests.
import assert from "node:assert/strict";
import { snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// [query, the decoded name the refusal gives]. No verb and no object declares any of these.
export const PLAIN: [string, string][] = [
  ["x=SENT", "x"],
  ["x", "x"],
  ["%78+y=SENT", "x y"],
  ["x=SENT&x=SENT", "x"],
  ["y=SENT&x=SENT", "y"],
  ["Input=SENT", "Input"],
  ["=SENT", ""],
  // Names an extension defines, whose feature this server does not advertise.
  ["meta=policy", "meta"],
  ["pageSize=5", "pageSize"],
];
// Refused from the request alone, and before any other name.
export const RESERVED: [string, string][] = [
  ["access_token=SENT", "access_token"],
  ["access%5Ftoken=SENT", "access_token"],
  ["_x=SENT", "_x"],
  ["%5Fx=SENT", "_x"],
  ["x=SENT&_x=SENT", "_x"],
];

// 400 invalid-input naming the parameter, in the detail and in `errors`, and never its value.
export async function refused(res: Response, name: string, tag?: string) {
  const body = await assertProblem(res, 400, "invalid-input");
  const detail = String(body.detail);
  assert.ok(detail.includes(name), detail);
  assert.deepEqual(body.errors, [{ detail, source: { parameter: name } }]);
  assert.equal(body.restact_verb, tag);
  assert.ok(!JSON.stringify(body).includes("SENT"), "the value is not echoed");
}

// The same status, header fields and body, and the status the test expects.
export async function same(got: Response, plain: Response, status: number, what?: string) {
  const want = await snapshot(plain);
  assert.equal(want.status, status, `control: ${what}`);
  assert.deepEqual(await snapshot(got), want, what);
}
