import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type express from "express";
import { BASE, deploy, type Fetch, listen, MAJORS, raw, rig, until } from "./harness.ts";

const DISCOVERY = `${BASE}/.well-known/restact`;
const lineCount = (head: string, field: string) =>
  head.split("\r\n").filter((l) => l.toLowerCase().startsWith(`${field}:`)).length;

// ADR 0004: the adapter writes the core's Response itself, never through res.send/json (no ETag, no 304 of
// Express's own), keeps each Set-Cookie line, unions Vary, and lets the core's same-named fields win.
for (const [name, ex] of MAJORS) {
  describe(`${name}: response path`, () => {
    const withStub = async (stub: Fetch, pre?: (app: express.Express) => void) => {
      const r = rig(ex, "base", { stub, pre });
      return { r, s: await listen(r.app) };
    };
    const get = (port: number, method = "GET", extra: string[] = []) =>
      raw(port, [
        `${method} ${DISCOVERY} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        ...extra,
        "Connection: close",
      ]);

    it("two Set-Cookie fields arrive as two lines", async () => {
      const { r, s } = await withStub(() => {
        const h = new Headers({ "content-type": "text/plain" });
        h.append("set-cookie", "a=1; Path=/");
        h.append("set-cookie", "b=2; Path=/");
        return Promise.resolve(new Response("x", { headers: h }));
      });
      try {
        const res = await get(s.port);
        assert.equal(r.fetched.length, 1, "the stub core was reached");
        assert.equal(lineCount(res.head, "set-cookie"), 2, res.head);
      } finally {
        await s.close();
      }
    });

    it("Vary from earlier middleware and from the core are merged, not replaced", async () => {
      const { s } = await withStub(
        () => Promise.resolve(new Response("x", { headers: { vary: "Authorization" } })),
        (app) =>
          app.use((_req, res, next) => {
            res.setHeader("Vary", "Origin");
            next();
          }),
      );
      try {
        const res = await get(s.port);
        const vary = /^vary: (.*)$/im.exec(res.head)?.[1] ?? "";
        const tokens = vary.split(",").map((t) => t.trim().toLowerCase());
        assert.ok(tokens.includes("origin") && tokens.includes("authorization"), res.head);
        assert.equal(lineCount(res.head, "vary"), 1, "a single Vary line");
      } finally {
        await s.close();
      }
    });

    it("a same-named header set by earlier middleware loses to the core's; others stay", async () => {
      const { s } = await withStub(
        () =>
          Promise.resolve(
            new Response("{}", {
              headers: { "cache-control": "no-store", "content-type": "application/json" },
            }),
          ),
        (app) =>
          app.use((_req, res, next) => {
            res.setHeader("Cache-Control", "public");
            res.setHeader("Content-Type", "text/plain");
            res.setHeader("X-Host-Mw", "kept");
            next();
          }),
      );
      try {
        const res = await get(s.port);
        assert.match(res.head, /^cache-control: no-store\s*$/im);
        assert.doesNotMatch(res.head, /public/i);
        assert.match(res.head, /^content-type: application\/json\s*$/im);
        assert.match(res.head, /^x-host-mw: kept\s*$/im);
      } finally {
        await s.close();
      }
    });

    it("an action's 200 has no ETag; a function's has the core's ETag and its If-None-Match is the core's 304", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        await deploy(s.origin, "a:echo");
        await deploy(s.origin, "f:echo", "function");
        const act = await fetch(`${s.origin}${BASE}/act/a:echo`, { method: "POST", body: "x" });
        assert.equal(act.status, 200);
        assert.equal(act.headers.get("etag"), null, "Express's own ETag was not added");

        const url = `${s.origin}${BASE}/act/f:echo`;
        const fn = await fetch(url);
        assert.equal(fn.status, 200);
        const direct = await r.real.fetch(new Request(url), {}, `${BASE}/act/f:echo`);
        assert.ok(fn.headers.get("etag"));
        assert.equal(fn.headers.get("etag"), direct.headers.get("etag"));
        const cond = await fetch(url, {
          headers: { "if-none-match": fn.headers.get("etag") ?? "" },
        });
        assert.equal(cond.status, 304);
      } finally {
        await s.close();
      }
    });

    it("HEAD on discovery has GET's status and fields and no body bytes on the wire", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const g = await get(s.port);
        const h = await get(s.port, "HEAD");
        assert.equal(h.status, g.status);
        assert.equal(h.body, "", "no body bytes after HEAD's field section");
        const field = (head: string, f: string) =>
          new RegExp(`^${f}: (.*)$`, "im").exec(head)?.[1]?.trim();
        assert.equal(field(h.head, "content-type"), field(g.head, "content-type"));
        assert.ok(field(g.head, "content-type"), "the core's content-type is present");
        assert.equal(r.fetched.length, 2);
      } finally {
        await s.close();
      }
    });

    it("a body stream of three delayed chunks arrives whole", async () => {
      const enc = new TextEncoder();
      const { s } = await withStub(() => {
        const body = new ReadableStream<Uint8Array>({
          async start(c) {
            for (const part of ["a", "b", "c"]) {
              await new Promise((r) => setTimeout(r, 30));
              c.enqueue(enc.encode(part));
            }
            c.close();
          },
        });
        return Promise.resolve(new Response(body, { headers: { "content-type": "text/plain" } }));
      });
      try {
        const res = await fetch(`${s.origin}${DISCOVERY}`);
        assert.equal(await res.text(), "abc");
      } finally {
        await s.close();
      }
    });

    it("a stream that errors after one chunk ends the connection without a terminating chunk", async () => {
      const enc = new TextEncoder();
      const { s } = await withStub(() => {
        const body = new ReadableStream<Uint8Array>({
          async start(c) {
            c.enqueue(enc.encode("hello"));
            await new Promise((r) => setTimeout(r, 50));
            c.error(new Error("verb output failed"));
          },
        });
        return Promise.resolve(new Response(body, { headers: { "content-type": "text/plain" } }));
      });
      try {
        const res = await get(s.port);
        assert.match(res.body, /hello/);
        assert.equal(
          res.wire.endsWith("0\r\n\r\n"),
          false,
          "a truncated body must not look complete",
        );
      } finally {
        await s.close();
      }
    });

    it("a client that disconnects mid-stream cancels the stream", async () => {
      let cancelled = false;
      const enc = new TextEncoder();
      const { s } = await withStub(() => {
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 20));
            c.enqueue(enc.encode("tick"));
          },
          cancel() {
            cancelled = true;
          },
        });
        return Promise.resolve(new Response(body, { headers: { "content-type": "text/plain" } }));
      });
      try {
        const ac = new AbortController();
        const res = await fetch(`${s.origin}${DISCOVERY}`, { signal: ac.signal });
        const reader = res.body?.getReader();
        await reader?.read();
        ac.abort();
        await until(() => cancelled, "the stream to be cancelled");
      } finally {
        await s.close();
      }
    });

    // Express 4 does not catch a rejected handler promise, so the adapter must route it to next(err) itself.
    it("a rejecting core reaches the app's error middleware with no unhandledRejection", async () => {
      const unhandled: unknown[] = [];
      const on = (e: unknown) => unhandled.push(e);
      process.on("unhandledRejection", on);
      const { r, s } = await withStub(() => Promise.reject(new Error("core exploded")));
      try {
        const res = await get(s.port);
        assert.equal(r.fetched.length, 1, "the stub core was reached");
        assert.equal(res.status, 599, res.head);
        assert.equal(r.errors.length, 1);
        assert.match(String(r.errors[0]), /core exploded/);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", on);
        await s.close();
      }
    });
  });
}
