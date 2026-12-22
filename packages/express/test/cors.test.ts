// ADR 0048 through Express 4 and 5 (shared suite: packages/core/test/corsHttp.suite.ts).
import { corsSuite } from "../../core/test/corsHttp.suite.ts";
// A namespace import, so that a missing restactCors fails the tests that mount it and not the whole file.
import * as adapter from "../src/index.ts";
import { BASE, listen, MAJORS, raw } from "./harness.ts";

for (const [name, ex] of MAJORS) {
  corsSuite({
    name,
    raw: (port, lines) => raw(port, lines),
    serve: async (core, { helper }) => {
      const app = ex();
      if (helper) app.use(BASE, adapter.restactCors(core));
      app.use(BASE, (req, res, next) => {
        if (req.path.endsWith("/limited")) res.status(429).send("slow down");
        else if (req.path.endsWith("/boom")) throw new Error("boom");
        else next();
      });
      app.use(BASE, adapter.restact(core));
      // Quiet, and it leaves the fields already set on the response, as Express's own final handler does.
      app.use(
        (_e: unknown, _req: unknown, res: { status(n: number): { end(): void } }, _n: unknown) =>
          res.status(500).end(),
      );
      return listen(app);
    },
  });
}
