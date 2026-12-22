// ADR 0031 section 4 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { queryCommittedSuite } from "../../core/test/queryCommitted.http.helpers.ts";
import { BASE } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

queryCommittedSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
