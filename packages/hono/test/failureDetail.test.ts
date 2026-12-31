// ADR 0045 through the Hono adapter; the scenario is shared with Express.
import { Hono } from "hono";
import { failureDetailSuite } from "../../core/test/failureDetail.http.helpers.ts";
import { restact } from "../src/index.ts";
import { BASE, listen } from "./harness.ts";

failureDetailSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
