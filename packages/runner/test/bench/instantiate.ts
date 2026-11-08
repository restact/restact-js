// Instantiate cost: compiled modules to a callable instance at median <= 5 ms and p99 <= 20 ms over 200
// calls on Node 22, RSS flat over 1,000. A bench script, not a test: wall-clock percentiles are flaky on
// shared CI runners, so the mark is for a developer machine.
// Run: `pnpm --filter @restact/runner bench` (needs --expose-gc). Exits non-zero when the mark is missed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFrame, FRAME_VALIDATE } from "../../src/frame.ts";
import { loadRunner } from "../../src/load.ts";
import { ensureGen } from "../helpers.ts";

const gen = ensureGen();
const runner = await loadRunner({ bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) });

// One invoke per instance so the RSS check covers instances that ran, not only ones that linked.
const trivial = encodeFrame(
  FRAME_VALIDATE,
  new TextEncoder().encode("function invoke(i){return i}"),
);
const times: number[] = [];
for (let i = 0; i < 200; i++) {
  const t = performance.now();
  const inst = await runner.instantiate();
  times.push(performance.now() - t);
  inst.invoke(trivial);
}
times.sort((a, b) => a - b);
const median = times[100] ?? Number.NaN;
const p99 = times[Math.ceil(0.99 * times.length) - 1] ?? Number.NaN;

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");
gc();
const rss0 = process.memoryUsage().rss;
for (let i = 0; i < 1000; i++) (await runner.instantiate()).invoke(trivial);
gc();
const growthMiB = (process.memoryUsage().rss - rss0) / 2 ** 20;

console.log(
  `median ${median.toFixed(2)} ms, p99 ${p99.toFixed(2)} ms, rss growth ${growthMiB.toFixed(1)} MiB over 1000`,
);
const failures = [
  median > 5 && `median ${median.toFixed(2)} ms > 5 ms`,
  p99 > 20 && `p99 ${p99.toFixed(2)} ms > 20 ms`,
  // "Flat" has no fixed number; 32 MiB tolerates allocator noise but catches a per-instance leak.
  growthMiB > 32 && `rss grew ${growthMiB.toFixed(1)} MiB`,
].filter(Boolean);
if (failures.length) {
  console.error(failures.join("; "));
  process.exit(1);
}
