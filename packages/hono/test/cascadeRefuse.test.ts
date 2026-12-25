// DELETE ?_cascade=refuse through Hono (shared suite: packages/core/test/cascadeRefuseHttp.suite.ts).
import { Hono } from "hono";
import { BASE, cascadeRefuseSuite } from "../../core/test/cascadeRefuseHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

cascadeRefuseSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
