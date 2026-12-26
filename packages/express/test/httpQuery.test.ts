// Declared query parameters through Express 4 and 5 (shared suite: packages/core/test/httpQueryHttp.suite.ts).
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { httpQuerySuite } from "../../core/test/httpQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  httpQuerySuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
