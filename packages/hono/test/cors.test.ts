// ADR 0048 through Hono (shared suite: packages/core/test/corsHttp.suite.ts).
import { Hono } from "hono";
import { corsSuite } from "../../core/test/corsHttp.suite.ts";
// A namespace import, so that a missing restactCors fails the tests that mount it and not the whole file.
import * as adapter from "../src/index.ts";
import { BASE, listen, raw } from "./harness.ts";

corsSuite({
  name: "hono",
  raw,
  serve: async (core, { helper }) => {
    const app = new Hono();
    app.onError((_e, c) => c.text("app error handler", 500));
    if (helper) app.use(`${BASE}/*`, adapter.restactCors(core));
    app.use(`${BASE}/*`, async (c, next) => {
      if (c.req.path.endsWith("/limited")) return c.text("slow down", 429);
      if (c.req.path.endsWith("/boom")) throw new Error("boom");
      return next();
    });
    app.all(`${BASE}/*`, adapter.restact(core));
    return listen(app);
  },
});
