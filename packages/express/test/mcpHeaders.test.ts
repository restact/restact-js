// The header rules of MCP revision 2026-07-28 through Express 4 and 5 (shared suite: packages/core/test/mcpHeaders.suite.ts).
import { BASE, mcpHeaderSuite, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  mcpHeaderSuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return overHttp(await listen(app));
    },
  });
}
