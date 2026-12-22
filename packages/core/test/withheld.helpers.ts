// ADR 0045: what a caller is told of a failed verb. Shared by the composition and lent-authority cells.
import assert from "node:assert/strict";
import { assertProblem } from "./helpers.ts";

export const SECRET = "SECRET-7f3a";
export const thrown = (marker = SECRET) => `Error: ${marker}\n    at invoke (eval_script:3:10)\n`;
export const SCRIPT_TEXT = "the verb's script failed";
export const TRAP_TEXT = "the verb's code faulted while it ran";

export const failureOf = (name: string, marker = SECRET) => ({
  message: thrown(marker),
  source: { name },
  line: 3,
  column: 10,
});

// The caller may replace the failed verb: the fixed detail, and the runtime's message beside it.
export async function assertAdmitted(res: Response, name: string, marker = SECRET) {
  const b = await assertProblem(res, 422, "script-error");
  assert.equal(b.detail, SCRIPT_TEXT);
  assert.deepEqual(b.restact_failure, failureOf(name, marker));
}

// Every other caller: asserted on the raw body, so no member anywhere can carry a part of it.
export async function assertWithheld(res: Response, marker = SECRET) {
  const raw = await res.clone().text();
  for (const part of [marker, "eval_script", "3:10", "restact_failure"]) {
    assert.ok(!raw.includes(part), `${part} reached a caller who may not have it: ${raw}`);
  }
  const b = await assertProblem(res, 422, "script-error");
  assert.equal(b.detail, SCRIPT_TEXT);
}
