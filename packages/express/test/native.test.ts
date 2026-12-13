// ADR 0040 native verbs through Express 4 and 5 (shared suite: packages/core/test/nativeHttp.suite.ts).
import { BASE, nativeSuite } from "../../core/test/nativeHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  nativeSuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return listen(app);
    },
  });
}
