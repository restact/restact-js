// The header rules of MCP revision 2026-07-28 through Hono (shared suite: packages/core/test/mcpHeaders.suite.ts).
import { Hono } from "hono";
import { BASE, mcpHeaderSuite, overHttp } from "../../core/test/mcpHeaders.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

mcpHeaderSuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return overHttp(await listen(app));
  },
});
