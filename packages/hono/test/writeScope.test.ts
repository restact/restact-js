// #323 Restact-Write-Scope through Hono (shared suite: packages/core/test/writeScopeHttp.suite.ts).
import { Hono } from "hono";
import { BASE, writeScopeSuite } from "../../core/test/writeScopeHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

writeScopeSuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
});
