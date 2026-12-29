import assert from "node:assert/strict";
import { test } from "node:test";
import { CHILD_BASE_BYTES } from "../src/process/options.ts";
import { clampHoldsUpToBytes, modelledBuffersBytes, runsAtLimit } from "./bench/m3-clamp.ts";

const MiB = 1024 * 1024;
const PAGE = 65_536;

test("M3 clamp arithmetic: the modelled buffers and the highest limit at which the clamp holds", () => {
  const rows = [64, 96, 128].map((m) => [
    modelledBuffersBytes(m * MiB, 12 * MiB) / PAGE,
    clampHoldsUpToBytes(m * MiB, 12 * MiB, 640 * MiB, 16 * MiB) / MiB,
  ]);
  assert.deepEqual(rows, [
    [2907, 816],
    [2907, 816],
    [6010, 1008],
  ]);
});

// The limits measured on 2026-12-29 (https://github.com/restact/restact-js/issues/790#issuecomment-8178438496), with a
// 12 MiB input. A base below what the child needs puts one of them above the limit the clamp's arithmetic holds up to.
test("M3 clamp arithmetic: the child base covers every limit measured", () => {
  const measured = {
    "js on Node 22.23.4": [304, 304, 496],
    "js on Node 24.22.2": [832, 896, 1040],
    compile: [848, 880, 1056],
  };
  for (const [run, limits] of Object.entries(measured))
    [64, 96, 128].forEach((m, i) => {
      const held = clampHoldsUpToBytes(m * MiB, 12 * MiB, CHILD_BASE_BYTES, 16 * MiB) / MiB;
      const limit = limits[i] as number;
      assert.ok(limit <= held, `${run}, M = ${m} MiB: ${limit} MiB is above ${held} MiB`);
    });
});

test("M3 clamp arithmetic: the runs of a limit give the least memory reached and the count that reached M", () => {
  assert.deepEqual(runsAtLimit([], 64), { leastBytes: null, passed: 0 });
  assert.deepEqual(runsAtLimit([64, 32, 64], 64), { leastBytes: 32, passed: 2 });
});
