// ADR 0039 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { accessorsSuite, BASE } from "../../core/test/accessors.http.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

accessorsSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
