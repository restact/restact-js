// The recorded answers to the older MCP revisions through Hono (shared suite: packages/core/test/mcpOlder.suite.ts).
import { Hono } from "hono";
import { BASE, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { mcpOlderSuite } from "../../core/test/mcpOlder.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

mcpOlderSuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return overHttp(await listen(app));
  },
});
