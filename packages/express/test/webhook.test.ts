// ADR 0032 slice V4 through the Express adapter, both majors; the scenarios are shared with Hono.
import { BASE, webhookHttpSuite } from "../../core/test/webhookHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  webhookHttpSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
