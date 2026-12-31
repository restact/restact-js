// DELETE ?_cascade=refuse through Express 4 and 5 (shared suite: packages/core/test/cascadeRefuseHttp.suite.ts).
import { BASE, cascadeRefuseSuite } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  cascadeRefuseSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
