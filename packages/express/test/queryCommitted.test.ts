// ADR 0031 section 4 through the Express adapter, both majors; the scenarios are shared with Hono.
import { queryCommittedSuite } from "../../core/test/queryCommitted.http.helpers.ts";
import { BASE } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  queryCommittedSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
