// A racer stand-in that stops in a chosen way, for raceHarness.test.ts.
import { parentPort, workerData } from "node:worker_threads";

const { mode } = workerData as {
  mode: "exit-before-ready" | "exit-after-ready" | "throw-after-ready" | "complete";
};

if (mode === "exit-before-ready") process.exit(0);
parentPort?.postMessage({ ready: true });
if (mode === "exit-after-ready") process.exit(0);
if (mode === "throw-after-ready") throw new Error("boom");
parentPort?.postMessage({ created: ["v"] });
