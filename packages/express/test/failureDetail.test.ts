// ADR 0045 through the Express adapter, both majors; the scenario is shared with Hono.
import { failureDetailSuite } from "../../core/test/failureDetail.http.helpers.ts";
import { restact } from "../src/index.ts";
import { BASE, listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  failureDetailSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
