// ADR 0027 sections 7 and 8 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { BASE, strictHttpSuite } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

strictHttpSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
