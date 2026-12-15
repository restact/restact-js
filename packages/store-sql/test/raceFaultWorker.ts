// A racer stand-in that stops in a chosen way, for raceHarness.test.ts.
import { parentPort, workerData } from "node:worker_threads";

const { mode } = workerData as {
  mode:
    | "exit-before-ready"
    | "exit-after-ready"
    | "throw-after-ready"
    | "complete"
    | "park-after-ready"
    | "slow-progress"
    | "progress-then-park";
};

if (mode === "exit-before-ready") process.exit(0);
parentPort?.postMessage({ ready: true });
if (mode === "exit-after-ready") process.exit(0);
// Alive and silent at 0% CPU: only the wait's deadline can see this one.
if (mode === "park-after-ready") Atomics.wait(workerData.flags as Int32Array, 0, 0);
// Slow but moving: 20 generations at 100 ms each, longer in total than a short deadline, each step well under it.
if (mode === "slow-progress") {
  const flags = workerData.flags as Int32Array;
  for (let i = 0; i < 20; i++) {
    Atomics.wait(flags, 0, 0, 100); // flags[0] stays 0, so this is a 100 ms sleep
    Atomics.add(flags, 3, 1);
  }
}
// Moves for three generations, then stops: the deadline must restart on each step and still fire after the last.
if (mode === "progress-then-park") {
  const flags = workerData.flags as Int32Array;
  for (let i = 0; i < 3; i++) {
    Atomics.wait(flags, 0, 0, 100);
    Atomics.add(flags, 3, 1);
  }
  Atomics.wait(flags, 0, 0);
}
if (mode === "throw-after-ready") throw new Error("boom");
parentPort?.postMessage({ created: ["v"] });
