// ADR 0029 slice L3 through Hono (shared suite: packages/core/test/idempotencyHttp.suite.ts).
import { Hono } from "hono";
import {
  BASE,
  idempotencyOptionTests,
  idempotencySuite,
} from "../../core/test/idempotencyHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

idempotencySuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
});
idempotencyOptionTests();
