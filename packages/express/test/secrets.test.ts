// Secrets management (ADR 0030) through the Express adapter, both majors; the scenarios are shared with Hono.
import { BASE, secretsHttpSuite } from "../../core/test/secrets.http.helpers.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  secretsHttpSuite(name, async (core) => {
    const app = ex();
    app.use(BASE, restact(core));
    return listen(app);
  });
}
