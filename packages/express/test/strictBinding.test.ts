// ADR 0027 sections 7 and 8 through the Express adapter, both majors; the scenarios are shared with Hono.
import { BASE, strictHttpSuite } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  strictHttpSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
