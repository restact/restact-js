import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Core, problem } from "@restact/core";

// Structural, so consumers need no @types/express.
export type ExpressRequest = IncomingMessage & {
  originalUrl: string;
  body?: unknown;
  rawBody?: unknown;
};

const SETUP =
  "The request body was already read or parsed before the REST:ACT adapter. Mount the adapter before body " +
  "parsers, or mount express.raw({ type: () => true, inflate: false, limit }) on the base path.";

// The Express adapter of ADR 0004: mounted at the core's basePath, e.g. app.use("/restact", restact(core)).
export function restact(
  core: Core<ExpressRequest>,
): (req: ExpressRequest, res: ServerResponse, next: (err?: unknown) => void) => void {
  return (req, res, next) => {
    handle(core, req, res)
      .finally(() => {
        if (!req.readableEnded && !req.destroyed) discard(req);
      })
      .catch(next);
  };
}

async function handle(core: Core<ExpressRequest>, req: ExpressRequest, res: ServerResponse) {
  const target = req.originalUrl;
  // Scheme and Host come from the socket and the Host field only, never req.host or X-Forwarded-*, so no
  // forwarding field steers the core's hosts check or its links.
  const host = req.headers.host;
  let url: URL | null = null;
  if (/^https?:\/\//i.test(target)) url = URL.parse(target);
  else if (target.startsWith("/") && host) {
    const scheme = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
    url = URL.parse(`${scheme}://${host}${target}`);
  }
  const headers = new Headers();
  try {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i] as string, req.rawHeaders[i + 1] as string);
    }
  } catch {
    url = null;
  }
  if (!url) return write(res, problem(400, "invalid-input"));

  let body: BodyInit | null = null;
  if (!["GET", "HEAD", "TRACE"].includes(req.method ?? "")) {
    const enc = req.headers["content-encoding"]?.toLowerCase();
    // Bytes a parser decoded are not the bytes sent, so a Content-Encoding rules a Buffer out.
    const buf = [req.body, req.rawBody].find((b) => Buffer.isBuffer(b));
    if (buf ? enc && enc !== "identity" : req.readableDidRead) {
      return write(res, problem(500, "internal", {}, { detail: SETUP }));
    }
    body = (buf as Uint8Array<ArrayBuffer> | undefined) ?? stream(req);
  }

  let request: Request;
  try {
    // undici refuses TRACE, so it is built as GET and reports its method, as @hono/node-server does; the core
    // answers 405.
    request = new Request(url, {
      method: req.method === "TRACE" ? "GET" : req.method,
      headers,
      body,
      duplex: "half",
    } as RequestInit);
    if (req.method === "TRACE") Object.defineProperty(request, "method", { value: "TRACE" });
  } catch {
    return write(res, problem(400, "invalid-input"));
  }
  const response = await core.fetch(request, req, target);
  await write(res, response);
}

// On every exit the rest of an unread body is discarded after the response, so a client that stops uploading on an
// early answer (415, 413) still gets it. Capped, so it cannot hold the server reading an unbounded upload.
const DISCARD_MS = 500;
const DISCARD_BYTES = 64 * 1024 * 1024;

function discard(req: IncomingMessage): void {
  // Drops the wrapper's own data listener, as Node's _dump does; discard then counts and drains.
  req.removeAllListeners("data");
  let n = 0;
  const stop = () => {
    clearTimeout(timer);
    req.off("data", count).off("end", stop).off("error", stop);
  };
  const cut = () => {
    stop();
    // Ending req lets finalhandler (no error middleware) answer; Node then aborts the incomplete request and
    // destroys the socket. destroySoon covers a req that something paused, which never emits end.
    req.push(null);
    setImmediate(() => req.socket.destroySoon());
  };
  const count = (d: Uint8Array) => {
    n += d.length;
    if (n > DISCARD_BYTES) cut();
  };
  const timer = setTimeout(cut, DISCARD_MS);
  timer.unref();
  req.on("data", count).on("end", stop).on("error", stop).resume();
}

// A cancel (the core's 415 and oversize paths) must not destroy req: that would close the socket before the
// Problem is sent. The rest of the body is discarded instead.
function stream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let open = true;
  const done = (f: () => void) => {
    if (!open) return;
    open = false;
    f();
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      // A parser that skipped an empty body can leave the stream ended before any listener is attached.
      if (req.readableEnded) return done(() => c.close());
      req.pause();
      req.on("data", (d: Uint8Array) => {
        if (!open) return;
        c.enqueue(d);
        if ((c.desiredSize ?? 1) <= 0) req.pause();
      });
      req.on("end", () => done(() => c.close()));
      req.on("error", (e) => done(() => c.error(e)));
      req.on("close", () => done(() => c.error(new Error("request closed"))));
    },
    pull: () => void req.resume(),
    cancel() {
      open = false;
      req.resume();
    },
  });
}

async function write(res: ServerResponse, response: Response): Promise<void> {
  const vary = res.getHeader("vary");
  res.statusCode = response.status;
  // setHeaders replaces same-named fields, so host middleware cannot weaken the core's Cache-Control or CSP, and
  // keeps each Set-Cookie line. Vary is the union, so a cache keeps the Vary: Origin that cors sets.
  res.setHeaders(response.headers);
  if (vary) {
    const all = [[vary].flat().join(","), response.headers.get("vary") ?? ""].join(",").split(",");
    const seen = new Set<string>();
    const union = all.map((v) => v.trim());
    res.setHeader(
      "vary",
      union.filter((v) => v && !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase())).join(", "),
    );
  }
  // Never res.send: its ETag and freshness check would answer 304 where the core must not (ADR 0011).
  if (!response.body) return void res.end();
  try {
    await pipeline(Readable.fromWeb(response.body as never), res);
  } catch {
    res.destroy();
  }
}
