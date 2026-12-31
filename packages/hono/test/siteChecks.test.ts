// ADR 0049 through Hono (shared suite: packages/core/test/siteChecksHttp.suite.ts).
import { Hono } from "hono";
import {
  rankingOnThePool,
  type SiteChecksAdapter,
  siteChecksSuite,
} from "../../core/test/siteChecksHttp.suite.ts";
import { restact } from "../src/index.ts";
import { BASE, listen } from "./harness.ts";

const adapter: SiteChecksAdapter = {
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
};
siteChecksSuite(adapter);
rankingOnThePool(adapter);
