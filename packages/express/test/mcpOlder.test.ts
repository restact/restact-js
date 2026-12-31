// The recorded answers to the older MCP revisions through Express 4 and 5 (shared suite: packages/core/test/mcpOlder.suite.ts).
import { BASE, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { mcpOlderSuite } from "../../core/test/mcpOlder.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  mcpOlderSuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return overHttp(await listen(app));
    },
  });
}
