// Declared query parameters through Hono (shared suite: packages/core/test/httpQueryHttp.suite.ts).
import { Hono } from "hono";
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { httpQuerySuite } from "../../core/test/httpQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

httpQuerySuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
