// An answer the core gives before a request body has arrived in full. @hono/node-server drains the rest for at most
// 500 ms and then destroys the socket, so the answer must tell a keep-alive client not to send its next request on
// that connection (#400).
import assert from "node:assert/strict";
import http2 from "node:http2";
import { connect } from "node:net";
import { after, describe, it } from "node:test";
import { BASE, listen, rig } from "./harness.ts";

// The head of the first response on a fresh connection, after writing `head` and then `body` in full.
function firstHead(port: number, head: string[], body: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`${head.join("\r\n")}\r\n\r\n`);
      if (body.length) sock.write(body);
    });
    sock.setEncoding("latin1");
    sock.on("data", (s: string) => {
      got += s;
      const end = got.indexOf("\r\n\r\n");
      if (end >= 0) {
        sock.destroy();
        resolve(got.slice(0, end));
      }
    });
    // The server may reset a connection whose body it left unread; the head has arrived by then or the test fails.
    sock.on("error", () => {});
    sock.on("close", () =>
      reject(new Error(`closed before a response head: ${JSON.stringify(got)}`)),
    );
    sock.setTimeout(5000, () => sock.destroy());
  });
}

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
    const body = new Uint8Array(2 * 1024 * 1024).fill(0x20);
    const head = await firstHead(srv.port, put("big/one", body.length), body);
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
    const app2 = await listen(h2.app, http2.createServer);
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
