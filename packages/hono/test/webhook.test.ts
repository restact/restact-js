// ADR 0032 slice V4 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { BASE, webhookHttpSuite } from "../../core/test/webhookHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

webhookHttpSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
