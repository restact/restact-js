// What the adapter's core sees when the client leaves: the request's signal, and the cancel of a body still streaming.
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { it } from "node:test";
import type { Core } from "@restact/core";
import { Hono } from "hono";
import { restact } from "../src/index.ts";
import { BASE, listen } from "./harness.ts";

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Serves `fetch` as a core, sends one GET, and leaves once `fetch` has run (and, for a stream, a byte has arrived). */
async function leave(fetch: (req: Request) => Promise<Response>, afterBytes: boolean) {
  const called = deferred();
  const core = {
    fetch: (req: Request) => {
      called.resolve();
      return fetch(req);
    },
  } as unknown as Core;
  const app = new Hono();
  app.all(`${BASE}/*`, restact(core));
  const srv = await listen(app);
  try {
    const sock = connect(srv.port, "127.0.0.1");
    sock.write(`GET ${BASE}/act/a HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\n\r\n`);
    await called.promise;
    if (afterBytes) await once(sock, "data");
    sock.destroy();
    await once(sock, "close");
  } finally {
    await srv.close();
  }
}

it("aborts the request's signal when the client leaves before the answer", {
  timeout: 10_000,
}, async () => {
  const aborted = deferred();
  await leave(async (req) => {
    req.signal.addEventListener("abort", () => aborted.resolve());
    await aborted.promise;
    return new Response("late");
  }, false);
  await aborted.promise;
});

it("cancels a streaming body when the client leaves", { timeout: 10_000 }, async () => {
  const cancelled = deferred();
  await leave(async () => {
    const body = new ReadableStream({
      start: (c) => c.enqueue(new TextEncoder().encode("first")),
      cancel: () => cancelled.resolve(),
    });
    return new Response(body, { headers: { "content-type": "application/octet-stream" } });
  }, true);
  await cancelled.promise;
});
