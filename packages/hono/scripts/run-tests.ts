// The test entry of package.json, for test, test:hono5 and test:coverage: each file that starts a live process pool runs in a lane of its own
// (../../../scripts/run-lanes.mts says why).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runLanes } from "../../../scripts/run-lanes.mts";

runLanes(join(dirname(fileURLToPath(import.meta.url)), ".."), [
  "external-live.test.ts",
  "processPool.test.ts",
]);
