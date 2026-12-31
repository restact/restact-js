// #323 Restact-Write-Scope through Express 4 and 5 (shared suite: packages/core/test/writeScopeHttp.suite.ts).
import { BASE, writeScopeSuite } from "../../core/test/writeScopeHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  writeScopeSuite({
    name,
    varyOrigin: true,
    serve: async (core, o) => {
      const app = ex();
      // Host middleware that already set Vary, so the union is what the test observes.
      if (o?.varyOrigin) {
        app.use((_req, res, next) => {
          res.setHeader("Vary", "Origin");
          next();
        });
      }
      app.use(BASE, restact(core));
      return listen(app);
    },
  });
}
