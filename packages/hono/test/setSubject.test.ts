// ADR 0028 section 8 through the Hono adapter; the scenarios are shared with Express.
import { Hono } from "hono";
import { setSubjectSuite } from "../../core/test/setSubject.http.helpers.ts";
import { BASE } from "../../core/test/strictHttp.helpers.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

setSubjectSuite("hono", async (core) => {
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  return listen(app);
});
