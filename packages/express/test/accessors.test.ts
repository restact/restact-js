// ADR 0039 through the Express adapter, both majors; the scenarios are shared with Hono.
import { accessorsSuite, BASE } from "../../core/test/accessors.http.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  accessorsSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
