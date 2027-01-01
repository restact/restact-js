// Stands in for test/conformance/passes.ts, so that a run whose rows need one pass runs one: those that its scenario's
// only names. A hosted run has no preload, so nothing there can leave a pass out.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { PASSES as ALL, type Pass } from "../../conformance/passes.ts";

export type { Pass };

const scenario = process.env.CANNED_SCENARIO
  ? (JSON.parse(readFileSync(process.env.CANNED_SCENARIO, "utf8")) as {
      log: string;
      only?: string[];
    })
  : undefined;
const only = scenario?.only;
const chosen = only ? ALL.filter((p) => only.includes(p.name)) : ALL;
if (scenario && only) {
  assert.equal(chosen.length, only.length, `no such pass in ${only}`);
  const names = chosen.map((p) => p.name);
  appendFileSync(scenario.log, `${JSON.stringify({ event: "narrowed", pass: 0, names })}\n`);
}

export const PASSES: readonly Pass[] = chosen;
