// The process pool over HTTP through Hono (shared suite: packages/core/test/processPoolHttp.suite.ts).
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import { Hono } from "hono";
import type { PoolMount } from "../../core/test/processPoolHttp.suite.ts";
import { processPoolLiveSuite, processPoolSuite } from "../../core/test/processPoolHttp.suite.ts";
import { restact } from "../src/index.ts";
import { BASE, listen } from "./harness.ts";

const mount: PoolMount = {
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
};
processPoolSuite(mount);
processPoolLiveSuite(mount, "all");
