import assert from "node:assert/strict";
import { connect } from "node:net";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import type express from "express";
import { restact } from "../src/index.ts";
import {
  BASE,
  deploy,
  exchange,
  listen,
  MAJORS,
  problemCode,
  raw,
  rig,
  stalled,
} from "./harness.ts";

type Req = express.Request & { rawBody?: unknown };
const ECHO = `${BASE}/act/a:echo`;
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
        const res = await fetch(`${s.origin}${BASE}/act/pets/fido`, {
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
      const { r, s } = await setup((app) => app.use(ex.json()));
      try {
        // express.json() answers the JSON PUT of an anchor with 500, so the anchor is made in the store.
        await r.seedAnchor("/a");
        await deploy(s.origin, "a:echo", "action", BASE, false);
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
        const put = await fetch(`${s.origin}${BASE}/act/pets/fido`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: '{"name":"Fido"}',
        });
        assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
        const got = await fetch(`${s.origin}${BASE}/act/pets/fido`);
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
        const res = await fetch(`${s.origin}${BASE}/act/pets/fido`, {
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
      const { r, s } = await setup((app) => app.use(ex.json()));
      try {
        await r.seedAnchor("/a");
        await deploy(s.origin, "a:echo", "action", BASE, false);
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
      ["an unknown verb 404", "POST", `${BASE}/act/nope:verb`, 404],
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
          `PUT ${BASE}/act/pets/big HTTP/1.1`,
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

    // Express's finalhandler answers only once the request ends. The adapter never fakes that end, so a client
    // still uploading past the discard bound gets a closed socket, not a 500 (Nathan, 2026-11-14).
    const rejecting = (pre?: (app: express.Express) => void) => {
      const app = ex();
      pre?.(app);
      app.use(BASE, restact({ fetch: () => Promise.reject(new Error("boom")) } as never));
      return app;
    };

    it("a core.fetch rejection on a dripped upload closes the socket within 2 s", {
      timeout: 6000,
    }, async () => {
      const s = await listen(rejecting());
      try {
        const r = await stall(s.port, `127.0.0.1:${s.port}`, true);
        assert.ok(r.closeAt >= 0 && r.closeAt < 2000, `closed at ${r.closeAt} ms`);
      } finally {
        await s.close();
      }
    });

    it("a core.fetch rejection on a fast 4 MiB upload is finalhandler's 500", async () => {
      const s = await listen(rejecting());
      try {
        const r = await fetch(`${s.origin}${BASE}/.well-known/restact`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(4 * MIB),
        });
        assert.equal(r.status, 500);
      } finally {
        await s.close();
      }
    });

    it("an error handler reading a stalled body never sees it end as complete", {
      timeout: 6000,
    }, async () => {
      let ended = false;
      const app = rejecting();
      app.use(
        (_e: unknown, req: express.Request, res: express.Response, _n: express.NextFunction) => {
          req.on("end", () => {
            ended = true;
          });
          req.resume();
          res.status(500).end();
        },
      );
      const s = await listen(app);
      try {
        await stall(s.port, `127.0.0.1:${s.port}`, false);
        assert.equal(ended, false);
      } finally {
        await s.close();
      }
    });

    it("an error handler after a delayed rejection reads the whole chunked body", {
      timeout: 6000,
    }, async () => {
      let read = -1;
      const app = ex();
      app.use(
        BASE,
        restact({
          fetch: () => new Promise((_, rej) => setTimeout(() => rej(new Error("boom")), 50)),
        } as never),
      );
      app.use(
        (_e: unknown, req: express.Request, res: express.Response, _n: express.NextFunction) => {
          let n = 0;
          req.on("data", (d: Buffer) => {
            n += d.length;
          });
          req.on("end", () => {
            read = n;
            res.status(500).end();
          });
        },
      );
      const s = await listen(app);
      try {
        const body = new ReadableStream({
          async start(c) {
            c.enqueue(new Uint8Array(10));
            await new Promise((r) => setTimeout(r, 20));
            c.enqueue(new Uint8Array(10));
            c.close();
          },
        });
        const r = await fetch(`${s.origin}${BASE}/.well-known/restact`, {
          method: "POST",
          body,
          duplex: "half",
        } as RequestInit);
        assert.equal(r.status, 500);
        assert.equal(read, 20);
      } finally {
        await s.close();
      }
    });

    it("a request aborted before the adapter runs settles the core's body read", {
      timeout: 6000,
    }, async () => {
      let settled: string | undefined;
      const app = ex();
      app.use((_q, _r, n) => setTimeout(n, 200));
      app.use(
        BASE,
        restact({
          fetch: (q: Request) =>
            q.arrayBuffer().then(
              () => {
                settled = "resolved";
                return new Response(null, { status: 204 });
              },
              () => {
                settled = "rejected";
                return new Response(null, { status: 400 });
              },
            ),
        } as never),
      );
      const s = await listen(app);
      try {
        const sock = connect(s.port, "127.0.0.1", () => {
          sock.write(
            `POST ${BASE}/.well-known/restact HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\nabc`,
          );
          setTimeout(() => sock.destroy(), 20);
        });
        sock.on("error", () => {});
        const t0 = Date.now();
        while (!settled && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 20));
        assert.equal(settled, "rejected");
      } finally {
        await s.close();
      }
    });

    it("a data listener mounted before the adapter keeps counting after the response", {
      timeout: 6000,
    }, async () => {
      let n = 0;
      const { s } = await setup((app) =>
        app.use((req, _r, next) => {
          req.on("data", (d: Buffer) => {
            n += d.length;
          });
          next();
        }),
      );
      try {
        const sock = connect(s.port, "127.0.0.1", () => {
          sock.write(
            `POST ${BASE}/.well-known/restact HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nContent-Length: 116\r\n\r\n`,
          );
          sock.write(Buffer.alloc(16));
        });
        sock.on("error", () => {});
        await new Promise<void>((r) => sock.once("data", () => r()));
        sock.write(Buffer.alloc(100));
        const t0 = Date.now();
        while (n < 116 && Date.now() - t0 < 1000) await new Promise((r) => setTimeout(r, 20));
        sock.destroy();
        assert.equal(n, 116);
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

// The request deadline (#240) bounds a body the adapter streams lazily into the core. Real timers and a
// 100 ms deadline; the only assertion is that an answer comes (408 or 504), so load cannot flip it. The exact 408 for a
// slow body lives in bodyDeadline408.test.ts.
for (const [label, ex] of MAJORS) {
  describe(`the request deadline through the Express adapter, ${label}`, () => {
    it("answers a body that never finishes", async () => {
      const r = rig(ex, "base", { requestTimeoutMs: 100 });
      const s = await listen(r.app);
      try {
        const { status } = await stalled(s.port, "PUT", `${BASE}/act/pets/fido`);
        assert.ok(status === 408 || status === 504, `status ${status}, 0 means no answer`);
      } finally {
        await s.close();
      }
    });
  });
}
