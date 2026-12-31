// A query parameter on a verb property through Express 4 and 5 (shared suite: packages/core/test/propertyQueryHttp.suite.ts).
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { propertyQuerySuite } from "../../core/test/propertyQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  propertyQuerySuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
