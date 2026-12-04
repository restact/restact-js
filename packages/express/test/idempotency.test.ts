// ADR 0029 slice L3 through Express 4 and 5 (shared suite: packages/core/test/idempotencyHttp.suite.ts).
import { BASE, idempotencySuite } from "../../core/test/idempotencyHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  idempotencySuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return listen(app);
    },
  });
}
