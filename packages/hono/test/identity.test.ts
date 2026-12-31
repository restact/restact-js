// ADR 0028 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { identitySuite } from "../../core/test/identity.http.helpers.ts";
import { BASE } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

identitySuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
