// W6b: the composition advertisement does not move. `fuelClamp` and the tree change what a frame is given, never what
// the core says it can do: composition needs asyncImports and preempts together (grants.ts, ADR 0025 section 2).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { discovery } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";

const features = async (r: Rig) => {
  const res = await discovery(r);
  assert.equal(res.status, 200);
  return ((await res.json()) as { service: { features: string[] } }).service.features;
};

const cases: [string, Record<string, unknown>, boolean][] = [
  ["asyncImports and preempts", { asyncImports: true, preempts: true }, true],
  ["with fuelClamp true", { asyncImports: true, preempts: true, fuelClamp: true }, true],
  ["with fuelClamp false", { asyncImports: true, preempts: true, fuelClamp: false }, true],
  ["preempts alone", { preempts: true }, false],
  ["preempts alone, clamped", { preempts: true, fuelClamp: true }, false],
  ["asyncImports without preempts", { asyncImports: true, preempts: false }, false],
  [
    "asyncImports, no preempts, clamp flag",
    { asyncImports: true, preempts: false, fuelClamp: true },
    false,
  ],
];

describe("the composition feature follows asyncImports and preempts only", () => {
  for (const [name, flags, composes] of cases) {
    it(`${name}: ${composes ? "advertised" : "not advertised"}`, async () => {
      const r = rig({ runner: Object.assign(stubRunner(), { heapCap: true, ...flags }) });
      assert.equal((await features(r)).includes("composition"), composes);
    });
  }
});
