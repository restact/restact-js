// What MCP revision 2026-07-28 requires of /mcp through Express 4 and 5 (shared suite: packages/core/test/mcpRevision.suite.ts).
import { BASE, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { mcpRevisionSuite } from "../../core/test/mcpRevision.suite.ts";
import { restact } from "../src/index.ts";
import { listen, MAJORS } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  mcpRevisionSuite({
    name,
    serve: async (core) => {
      const app = ex();
      app.use(BASE, restact(core));
      return overHttp(await listen(app));
    },
  });
}
