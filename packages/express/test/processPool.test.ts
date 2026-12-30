// The process pool over HTTP through Express (shared suite: packages/core/test/processPoolHttp.suite.ts).
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import { processPoolSuite } from "../../core/test/processPoolHttp.suite.ts";
import { restact } from "../src/index.ts";
import { BASE, listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  processPoolSuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return listen(app);
    },
  });
}
