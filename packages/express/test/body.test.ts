import assert from "node:assert/strict";
import { connect } from "node:net";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import type express from "express";
import { restact } from "../src/index.ts";
import { BASE, deploy, exchange, listen, MAJORS, problemCode, raw, rig } from "./harness.ts";

type Req = express.Request & { rawBody?: unknown };
const ECHO = `${BASE}/v1/a:echo`;
const MIB = 1024 * 1024;

// Writes a request whose declared body never completes (16 B sent, optionally dripped) and reports when the status
// line arrived and when the server closed, within `ms`; -1 means it did not. Bounded, so a test never waits out
// requestTimeout.
function stall(port: number, host: string, drip: boolean, ms = 2500) {
  return new Promise<{ status: number; statusAt: number; closeAt: number }>((resolve) => {
    const t0 = Date.now();
    const out = { status: 0, statusAt: -1, closeAt: -1 };
    let got = "";
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(
        `POST ${BASE}/.well-known/restact HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${MIB}\r\n\r\n`,
      );
      sock.write(Buffer.alloc(16));
    });
    // A drip keeps requestTimeout and a quiet-socket idle timeout from ending the request for the adapter.
    const iv = drip ? setInterval(() => sock.write(Buffer.alloc(100)), 50) : undefined;
    sock.on("error", () => {});
    sock.on("data", (d) => {
      got += d.toString("latin1");
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      if (m && out.statusAt < 0)
        Object.assign(out, { status: Number(m[1]), statusAt: Date.now() - t0 });
    });
    const finish = () => {
      clearInterval(iv);
      sock.destroy();
      resolve(out);
    };
    sock.on("close", () => {
      out.closeAt = Date.now() - t0;
      finish();
    });
    setTimeout(finish, ms);
  });
}

// ADR 0004 "Request bodies": the core gets only the bytes the caller sent; anything a body parser
// consumed, decoded or parsed is the 500 setup error, never re-serialised and never read as empty.
for (const [name, ex] of MAJORS) {
  describe(`${name}: request bodies`, () => {
    const setup = async (pre?: (app: express.Express) => void) => {
      const r = rig(ex, "base", { pre });
      const s = await listen(r.app);
      return { r, s };
    };
    const post = (origin: string, body: BodyInit, headers: Record<string, string>, path = ECHO) =>
      fetch(`${origin}${path}`, { method: "POST", headers, body });

    it("express.json() before the adapter: a JSON body is the 500 internal setup error, naming the fix", async () => {
      const { r, s } = await setup((app) => app.use(ex.json()));
      try {
        const res = await fetch(`${s.origin}${BASE}/v1/pets/fido`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: '{"name":"Fido"}',
        });
        assert.equal(res.status, 500);
        const body = (await res.json()) as { restact_code?: string; detail?: string };
        assert.equal(body.restact_code, "internal");
        assert.match(body.detail ?? "", /before body parsers|express\.raw/i);
        assert.equal(r.hosts.length, 0, "refused before the provider ran");
        assert.equal(r.fetched.length, 0, "refused before core.fetch");
      } finally {
        await s.close();
      }
    });

    it("the same parser leaves an octet-stream body alone, and the verb gets the bytes", async () => {
      const { s } = await setup((app) => app.use(ex.json()));
      try {
        await deploy(s.origin, "a:echo");
        const bytes = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x7b]);
        const res = await post(s.origin, bytes, { "content-type": "application/octet-stream" });
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
      } finally {
        await s.close();
      }
    });

    it("express.raw({ type: () => true, inflate: false }) on the base passes the bytes unchanged", async () => {
      const { s } = await setup((app) =>
        app.use(BASE, ex.raw({ type: () => true, inflate: false, limit: "16mb" })),
      );
      try {
        await deploy(s.origin, "a:echo");
        const bytes = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
        const res = await post(s.origin, bytes, { "content-type": "application/octet-stream" });
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
      } finally {
        await s.close();
      }
    });

    // Negative: an inflating parser hands over decoded bytes, which are not "only bytes as sent" (ADR 0011 §12).
    it("express.raw with its default inflate and a gzip body is the 500, and the decoded bytes never reach the verb", async () => {
      const { r, s } = await setup((app) => app.use(BASE, ex.raw({ type: () => true })));
      try {
        const res = await post(s.origin, gzipSync("secret"), {
          "content-type": "application/octet-stream",
          "content-encoding": "gzip",
        });
        assert.equal(res.status, 500);
        assert.equal(problemCode(await res.text()), "internal");
        assert.equal(r.fetched.length, 0);
      } finally {
        await s.close();
      }
    });

    it("a json parser's verify hook that sets req.rawBody lets the raw bytes through", async () => {
      const { s } = await setup((app) =>
        app.use(
          ex.json({
            verify: (req, _res, buf) => {
              (req as Req).rawBody = buf;
            },
          }),
        ),
      );
      try {
        const put = await fetch(`${s.origin}${BASE}/v1/pets/fido`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: '{"name":"Fido"}',
        });
        assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
        const got = await fetch(`${s.origin}${BASE}/v1/pets/fido`);
        assert.equal(((await got.json()) as { name?: string }).name, "Fido");
      } finally {
        await s.close();
      }
    });

    it("req.rawBody is not trusted when the request has a Content-Encoding", async () => {
      const { r, s } = await setup((app) =>
        app.use(
          ex.json({
            verify: (req, _res, buf) => {
              (req as Req).rawBody = buf;
            },
          }),
        ),
      );
      try {
        const res = await fetch(`${s.origin}${BASE}/v1/pets/fido`, {
          method: "PUT",
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
          body: gzipSync('{"name":"Fido"}'),
        });
        assert.equal(res.status, 500);
        assert.equal(r.fetched.length, 0);
      } finally {
        await s.close();
      }
    });

    it("express.text() leaves a string body, which is the 500", async () => {
      const { r, s } = await setup((app) => app.use(ex.text()));
      try {
        const res = await post(s.origin, "hello", { "content-type": "text/plain" });
        assert.equal(res.status, 500);
        assert.equal(r.fetched.length, 0);
      } finally {
        await s.close();
      }
    });

    // express.json() ends a zero-length stream without reading data (and body-parser 1 sets req.body to {}): an
    // empty body, not a consumed one.
    it("Content-Length: 0 after express.json() is an empty body, not a 500", async () => {
      const { s } = await setup((app) => app.use(ex.json()));
      try {
        await deploy(s.origin, "a:echo");
        const res = await raw(s.port, [
          `POST ${ECHO} HTTP/1.1`,
          `Host: 127.0.0.1:${s.port}`,
          "Content-Type: application/json",
          "Content-Length: 0",
          "Connection: close",
        ]);
        assert.equal(res.status, 200, res.head);
      } finally {
        await s.close();
      }
    });

    // A refusal that never reads the body must still answer; a drain that waits for `end` on a paused req hangs.
    for (const [what, method, path, status] of [
      ["discovery 405", "POST", `${BASE}/.well-known/restact`, 405],
      ["an unknown verb 404", "POST", `${BASE}/v1/nope:verb`, 404],
    ] as const) {
      it(`a 16-byte body to ${what} is answered promptly`, async () => {
        const { r, s } = await setup();
        try {
          const res = await raw(
            s.port,
            [
              `${method} ${path} HTTP/1.1`,
              `Host: 127.0.0.1:${s.port}`,
              "Content-Type: application/json",
              "Content-Length: 16",
              "Connection: close",
            ],
            "0123456789abcdef",
            500,
          );
          assert.equal(res.status, status, res.head);
          assert.equal(r.fetched.length, 1, "the request reached core.fetch");
        } finally {
          await s.close();
        }
      });
    }

    // The core cancels its reader on 415; the whole body must be discarded and the connection stay usable, which a
    // follow-up GET on the same keep-alive socket proves (a leftover body byte would corrupt it).
    it("a non-JSON 1 MiB object PUT is the core's 415 and the keep-alive socket still serves a GET", async () => {
      const { s } = await setup();
      try {
        const head = [
          `PUT ${BASE}/v1/pets/big HTTP/1.1`,
          `Host: 127.0.0.1:${s.port}`,
          "Content-Type: application/octet-stream",
          `Content-Length: ${MIB}`,
        ].join("\r\n");
        const get = `GET ${BASE}/.well-known/restact HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\n\r\n`;
        const [put, next] = await exchange(s.port, [
          Buffer.concat([Buffer.from(`${head}\r\n\r\n`), Buffer.alloc(MIB)]),
          get,
        ]);
        assert.equal(put?.status, 415);
        assert.equal(problemCode(put?.body ?? ""), "invalid-input");
        assert.equal(next?.status, 200);
      } finally {
        await s.close();
      }
    });

    // The body left unread after any answer is discarded with a cap, so a stalled upload cannot hold the socket.
    it("a 405 on a stalled 1 MiB upload still closes the socket within 2 s", {
      timeout: 6000,
    }, async () => {
      const { s } = await setup();
      try {
        const r = await stall(s.port, `127.0.0.1:${s.port}`, false);
        assert.equal(r.status, 405);
        assert.ok(r.closeAt >= 0 && r.closeAt < 2000, `closed at ${r.closeAt} ms`);
      } finally {
        await s.close();
      }
    });

    it("a core.fetch rejection with no error middleware still answers within 2 s", {
      timeout: 6000,
    }, async () => {
      // Express's finalhandler waits for the request to end, so the adapter must not leave req paused.
      const app = ex();
      app.use(BASE, restact({ fetch: () => Promise.reject(new Error("boom")) } as never));
      const s = await listen(app);
      try {
        const r = await stall(s.port, `127.0.0.1:${s.port}`, true);
        assert.ok(r.statusAt >= 0 && r.statusAt < 2000, `status ${r.status} at ${r.statusAt} ms`);
        assert.equal(r.status, 500);
      } finally {
        await s.close();
      }
    });

    it("the adapter's own 400 on a dripped upload closes the socket within 2 s", {
      timeout: 6000,
    }, async () => {
      const { s } = await setup();
      try {
        const r = await stall(s.port, "a b", true);
        assert.equal(r.status, 400);
        assert.ok(r.closeAt >= 0 && r.closeAt < 2000, `closed at ${r.closeAt} ms`);
      } finally {
        await s.close();
      }
    });

    it("a verb input over 12 MiB is 413 payload-too-large and the keep-alive socket still serves a GET", async () => {
      const { s } = await setup();
      try {
        await deploy(s.origin, "a:echo");
        const n = 12 * MIB + 1;
        const head = `POST ${ECHO} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${n}\r\n\r\n`;
        const get = `GET ${BASE}/.well-known/restact HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\n\r\n`;
        const [big, next] = await exchange(s.port, [
          Buffer.concat([Buffer.from(head), Buffer.alloc(n)]),
          get,
        ]);
        assert.equal(big?.status, 413);
        assert.equal(problemCode(big?.body ?? ""), "payload-too-large");
        assert.equal(next?.status, 200);
      } finally {
        await s.close();
      }
    });
  });
}
