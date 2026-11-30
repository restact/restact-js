// ADR 0028 section 8 through the Express adapter, both majors; the scenarios are shared with Hono.
import { setSubjectSuite } from "../../core/test/setSubject.http.helpers.ts";
import { BASE } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  setSubjectSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
