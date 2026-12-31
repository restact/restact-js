// An answer sent before the request body has arrived in full. discard drains the rest for at most 500 ms and then
// destroys the socket, so the answer must tell a keep-alive client not to send its next request on that connection
// (#467; #400 for Hono).
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { BASE, exchange, listen, MAJORS, raw, rig } from "./harness.ts";

const MIB = 1024 * 1024;
const CLOSE = /^connection: close\r?$/im;

for (const [label, ex] of MAJORS) {
  describe(`an answer before the request body has arrived, ${label}`, async () => {
    const r = rig(ex, "base");
    const srv = await listen(r.app);
    after(() => srv.close());

    const put = (n: number, type = "application/json") => [
      `PUT ${BASE}/act/pets/one HTTP/1.1`,
      `Host: 127.0.0.1:${srv.port}`,
      `Content-Type: ${type}`,
      `Content-Length: ${n}`,
    ];

    // The upload stops after 3 bytes, so the server's own close is what ends the exchange. The header tells the client
    // not to send a second request on a connection that is about to close.
    it("a 415 to an unfinished upload says connection: close and closes the socket", async () => {
      const res = await raw(srv.port, put(MIB, "application/octet-stream"), "abc", 3000);
      assert.equal(res.status, 415, res.head);
      assert.match(res.head, CLOSE);
    });

    it("an app error handler's answer to an unfinished upload says it too", async () => {
      const failing = rig(ex, "base", { stub: () => Promise.reject(new Error("store down")) });
      const s = await listen(failing.app);
      try {
        const res = await raw(
          s.port,
          [
            `PUT ${BASE}/act/pets/one HTTP/1.1`,
            `Host: 127.0.0.1:${s.port}`,
            `Content-Length: ${MIB}`,
          ],
          "abc",
          3000,
        );
        assert.equal(res.status, 599, res.head);
        assert.match(res.head, CLOSE);
      } finally {
        await s.close();
      }
    });

    it("an app error handler's answer to a body that came with its head keeps the connection", async () => {
      const failing = rig(ex, "base", { stub: () => Promise.reject(new Error("store down")) });
      const s = await listen(failing.app);
      try {
        const req = `PUT ${BASE}/act/pets/one HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nContent-Length: 2\r\n\r\n{}`;
        for (const x of await exchange(s.port, [req, req])) {
          assert.equal(x.status, 599, x.head);
          assert.doesNotMatch(x.head, CLOSE);
        }
      } finally {
        await s.close();
      }
    });

    // Node marks a request without a body complete only after its request event, and the adapter's own 400 is ready
    // within it.
    it("a request with no body keeps the connection, on a refusal the adapter makes itself too", async () => {
      const host = `Host: 127.0.0.1:${srv.port}\r\n\r\n`;
      const get = `GET ${BASE}/.well-known/restact HTTP/1.1\r\n${host}`;
      const bad = `GET ${BASE}/act/pets HTTP/1.1\r\nHost: a b\r\n\r\n`;
      const out = await exchange(srv.port, [get, bad, get]);
      assert.deepEqual(
        out.map((x) => x.status),
        [200, 400, 200],
      );
      for (const x of out) assert.doesNotMatch(x.head, CLOSE);
    });
  });
}
