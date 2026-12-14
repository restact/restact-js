// ADR 0040 native verbs through Hono (shared suite: packages/core/test/nativeHttp.suite.ts).
import { Hono } from "hono";
import { BASE, nativeSuite } from "../../core/test/nativeHttp.suite.ts";
import { restact } from "../src/index.ts";
import { listen } from "./harness.ts";

nativeSuite({
  name: "hono",
  serve: async (core) => {
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    return listen(app);
  },
});
