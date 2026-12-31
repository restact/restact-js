// ADR 0048 through Express 4 and 5 (shared suite: packages/core/test/corsHttp.suite.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { corsSuite } from "../../core/test/corsHttp.suite.ts";
// A namespace import, so that a missing restactCors fails the tests that mount it and not the whole file.
import * as adapter from "../src/index.ts";
import { BASE, exchange, listen, MAJORS, problemCode, raw } from "./harness.ts";

const OK = "https://app.example";
const asks = [`Origin: ${OK}`, "Access-Control-Request-Method: PUT"];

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

for (const [name, ex] of MAJORS) {
  describe(`restactCors and the request as sent (${name})`, () => {
    async function boot() {
      // Not the rig's core, which lists no origin.
      const m = memoryStore();
      const core = createCore({
        basePath: BASE,
        runner: { preempts: true, invoke: () => Promise.reject(new Error("no verb runs here")) },
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: {
          configured: true,
          identityFields: ["authorization"],
          challenge: "Bearer",
          authenticate: () => Promise.reject(new Error("a preflight needs no caller")),
        },
        origins: [OK],
      });
      const app = ex();
      app.use(BASE, adapter.restactCors(core));
      app.use(BASE, adapter.restact(core));
      return listen(app);
    }

    // Node drains an unread body by itself but never gives up on it, so only discard's bound closes this socket. The
    // 3 s limit is under Node's 5 s keep-alive timeout, which would close it as well.
    it("closes the socket of a preflight whose body never finishes", async () => {
      const s = await boot();
      try {
        const res = await raw(
          s.port,
          [
            `OPTIONS ${BASE}/act/pets HTTP/1.1`,
            `Host: 127.0.0.1:${s.port}`,
            ...asks,
            "Content-Length: 1000",
          ],
          "abc",
          3000,
        );
        assert.equal(res.status, 204, res.head);
        assert.match(res.head, /^access-control-allow-methods:/im);
        assert.match(res.head, /^connection: close/im);
      } finally {
        await s.close();
      }
    });

    it("keeps the connection of a preflight with no body", async () => {
      const s = await boot();
      try {
        const ask = [
          `OPTIONS ${BASE}/act/pets HTTP/1.1`,
          `Host: 127.0.0.1:${s.port}`,
          ...asks,
          "",
          "",
        ].join("\r\n");
        const out = await exchange(s.port, [ask, ask]);
        for (const x of out) {
          assert.equal(x.status, 204, x.head);
          assert.doesNotMatch(x.head, /^connection: close/im);
        }
      } finally {
        await s.close();
      }
    });

    it("leaves a target that no Request can be built from to the adapter's 400", async () => {
      const s = await boot();
      try {
        const send = (userinfo: string) =>
          raw(s.port, [
            `OPTIONS http://${userinfo}127.0.0.1:${s.port}${BASE}/act/pets HTTP/1.1`,
            `Host: 127.0.0.1:${s.port}`,
            ...asks,
            "Connection: close",
          ]);
        // The control: without userinfo the same absolute-form target is the helper's preflight.
        assert.equal((await send("")).status, 204);
        const res = await send("u:p@");
        assert.equal(res.status, 400, res.head);
        assert.equal(problemCode(res.body), "invalid-input");
      } finally {
        await s.close();
      }
    });
  });
}
