// A query parameter on a verb property through Hono (shared suite: packages/core/test/propertyQueryHttp.suite.ts).
import { Hono } from "hono";
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { propertyQuerySuite } from "../../core/test/propertyQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

propertyQuerySuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
