import assert from "node:assert/strict";
import { test } from "node:test";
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

test("M3 clamp arithmetic: the runs of a limit give the least memory reached and the count that reached M", () => {
  assert.deepEqual(runsAtLimit([], 64), { leastBytes: null, passed: 0 });
  assert.deepEqual(runsAtLimit([64, 32, 64], 64), { leastBytes: 32, passed: 2 });
});
