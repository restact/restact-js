// ADR 0048 through Hono (shared suite: packages/core/test/corsHttp.suite.ts).
import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, describe, it } from "node:test";
import { Hono } from "hono";
import { createCore, memoryStore } from "../../core/src/index.ts";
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

const OK = "https://app.example";

// The head of the first response, read without waiting for the server to close the connection.
function firstHead(port: number, lines: string[], tail: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(`${lines.join("\r\n")}\r\n\r\n${tail}`),
    );
    sock.setEncoding("latin1");
    sock.on("data", (s: string) => {
      got += s;
      const end = got.indexOf("\r\n\r\n");
      if (end >= 0) {
        sock.destroy();
        resolve(got.slice(0, end));
      }
    });
    sock.on("error", () => {});
    sock.on("close", () =>
      reject(new Error(`closed before a response head: ${JSON.stringify(got)}`)),
    );
    sock.setTimeout(5000, () => sock.destroy());
  });
}

// @hono/node-server destroys the socket of an unfinished body shortly after the answer, as in unreadBody.test.ts.
describe("a preflight answered by restactCors and its request body", async () => {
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
  const app = new Hono();
  app.use(`${BASE}/*`, adapter.restactCors(core));
  app.all(`${BASE}/*`, adapter.restact(core));
  const srv = await listen(app);
  after(() => srv.close());

  const preflight = [
    `OPTIONS ${BASE}/act/pets HTTP/1.1`,
    "Host: 127.0.0.1",
    `Origin: ${OK}`,
    "Access-Control-Request-Method: PUT",
  ];

  // The helper's own answer, so that a 204 from elsewhere does not pass.
  function assertPreflight(head: string) {
    assert.match(head, /^HTTP\/1\.1 204 /);
    const fields = new Map(
      head
        .split("\r\n")
        .slice(1)
        .map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]),
    );
    assert.equal(fields.get("access-control-allow-origin"), OK, head);
    for (const [name, list] of [
      ["access-control-allow-methods", core.cors.allowMethods],
      ["access-control-allow-headers", core.cors.allowHeaders],
      ["access-control-expose-headers", core.cors.exposeHeaders],
    ] as const) {
      assert.equal(fields.get(name), list.join(", "), head);
    }
    assert.match(fields.get("vary") ?? "", /\borigin\b/i, head);
  }

  it("says connection: close when the body has not arrived in full", async () => {
    const head = await firstHead(srv.port, [...preflight, "Content-Length: 1000"], "abc");
    assertPreflight(head);
    assert.match(head, /\r\nconnection: close(\r\n|$)/i, head);
  });

  it("keeps the connection when there is no body", async () => {
    const head = await firstHead(srv.port, preflight, "");
    assertPreflight(head);
    assert.doesNotMatch(head, /\r\nconnection: close/i, head);
  });
});
