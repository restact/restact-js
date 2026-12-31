// What MCP revision 2026-07-28 requires of /mcp through Hono (shared suite: packages/core/test/mcpRevision.suite.ts).
import { Hono } from "hono";
import { BASE, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { mcpRevisionSuite } from "../../core/test/mcpRevision.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

mcpRevisionSuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return overHttp(await listen(app));
  },
});
