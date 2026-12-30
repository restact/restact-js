// The process pool over HTTP through Express (shared suite: packages/core/test/processPoolHttp.suite.ts).
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import {
  type PoolMount,
  processPoolLiveSuite,
  processPoolSuite,
} from "../../core/test/processPoolHttp.suite.ts";
import { restact } from "../src/index.ts";
import { BASE, listen, MAJORS } from "./harness.ts";

const mounts: PoolMount[] = MAJORS.map(([name, ex]) => ({
  name,
  serve: async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  },
}));
for (const mount of mounts) processPoolSuite(mount);
// The live rows run on the first major, Express 5.
processPoolLiveSuite(mounts[0] as PoolMount, "transport");
