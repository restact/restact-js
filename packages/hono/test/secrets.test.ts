// Secrets management (ADR 0030) through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { BASE, secretsHttpSuite } from "../../core/test/secrets.http.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

secretsHttpSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
