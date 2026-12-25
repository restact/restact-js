// An unknown query parameter through Express 4 and 5 (shared suite: packages/core/test/unknownQueryHttp.suite.ts).
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { unknownQuerySuite } from "../../core/test/unknownQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  unknownQuerySuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
