// ADR 0049 through Express 4 and 5 (shared suite: packages/core/test/siteChecksHttp.suite.ts).
import {
  rankingOnThePool,
  type SiteChecksAdapter,
  siteChecksSuite,
} from "../../core/test/siteChecksHttp.suite.ts";
import { restact } from "../src/index.ts";
import { BASE, listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  const adapter: SiteChecksAdapter = {
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return listen(app);
    },
  };
  siteChecksSuite(adapter);
  rankingOnThePool(adapter);
}
