// An answer the core gives before a request body has arrived in full. @hono/node-server drains the rest for at most
// 500 ms and then destroys the socket, so the answer must tell a keep-alive client not to send its next request on
// that connection (#400).
import assert from "node:assert/strict";
import http2 from "node:http2";
import { after, describe, it } from "node:test";
import { BASE, firstHead, listen, rig } from "./harness.ts";

const put = (path: string, n: number) => [
  `PUT ${BASE}/act/${path} HTTP/1.1`,
  "Host: 127.0.0.1",
  "Authorization: Bearer x",
  "Content-Type: application/json",
  `Content-Length: ${n}`,
];

describe("an answer before the request body has arrived", async () => {
  const { app } = rig();
  const srv = await listen(app);
  after(() => srv.close());

  it("a refusal that leaves most of a large body unread says connection: close", async () => {
    // Cross the 1 MiB object limit by one byte, then wait. Sending the rest
    // races the server closing the socket and can lose the response head.
    const MiB = 1024 * 1024;
    const prefix = new Uint8Array(MiB + 1).fill(0x20);
    const head = await firstHead(srv.port, put("big/one", 3 * MiB), prefix);
    assert.match(head, /^HTTP\/1\.1 413 /);
    assert.match(head, /\r\nconnection: close(\r\n|$)/i, head);
  });

  it("a write whose body the core reads keeps the connection", async () => {
    const body = new TextEncoder().encode('{"a":1}');
    const head = await firstHead(srv.port, put("small/one", body.length), body);
    assert.match(head, /^HTTP\/1\.1 20[01] /);
    assert.doesNotMatch(head, /\r\nconnection: close/i, head);
  });

  it("over HTTP/2 the same refusal arrives with no connection field", async () => {
    const h2 = rig();
    const app2 = await listen(h2.app, { createServer: http2.createServer });
    const client = http2.connect(app2.origin);
    try {
      const head = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
        const req = client.request({
          ":method": "PUT",
          ":path": `${BASE}/act/big/two`,
          authorization: "Bearer x",
          "content-type": "application/json",
        });
        req.on("response", resolve);
        req.on("error", reject);
        req.setTimeout(5000, () => req.destroy(new Error("no response within 5 s")));
        req.resume();
        req.end(new Uint8Array(2 * 1024 * 1024).fill(0x20));
      });
      assert.equal(Number(head[":status"]), 413);
      assert.equal(head.connection, undefined);
    } finally {
      client.close();
      await app2.close();
    }
  });

  it("a request with no body keeps the connection", async () => {
    const head = await firstHead(
      srv.port,
      [`GET ${BASE}/.well-known/restact HTTP/1.1`, "Host: 127.0.0.1"],
      new Uint8Array(),
    );
    assert.match(head, /^HTTP\/1\.1 200 /);
    assert.doesNotMatch(head, /\r\nconnection: close/i, head);
  });
});
