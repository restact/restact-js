// An unknown query parameter through Hono (shared suite: packages/core/test/unknownQueryHttp.suite.ts).
import { Hono } from "hono";
import { BASE } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { unknownQuerySuite } from "../../core/test/unknownQueryHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

unknownQuerySuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
