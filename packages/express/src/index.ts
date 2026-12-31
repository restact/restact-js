import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Core, problem } from "@restact/core";
import { discard } from "./discard.ts";

// Structural, so consumers need no @types/express.
export type ExpressRequest = IncomingMessage & {
  originalUrl: string;
  body?: unknown;
  rawBody?: unknown;
};

type VaryResponse = ServerResponse & { vary(field: string): void };

const SETUP =
  "The request body was already read or parsed before the REST:ACT adapter. Mount the adapter before body " +
  "parsers, or mount express.raw({ type: () => true, inflate: false, limit }) on the base path.";

// The Express adapter of ADR 0004: mounted at the core's basePath, e.g. app.use("/restact", restact(core)).
export function restact(
  core: Core<ExpressRequest>,
): (req: ExpressRequest, res: ServerResponse, next: (err?: unknown) => void) => void {
  return (req, res, next) => {
    const body = { detach: () => {} };
    const settle = async (err?: unknown) => {
      // The wrapper's listener pauses req, so it goes first: finalhandler and the discard both need req flowing.
      body.detach();
      if (err !== undefined) {
        await arrival(req);
        closeUnread(req, res);
        next(err);
      }
      if (!req.readableEnded && !req.destroyed) discard(req);
    };
    handle(core, req, res, body).then(() => settle(), settle);
  };
}

// ADR 0048, mounted in front of the adapter: app.use("/restact", restactCors(core)). The fields are set before next(),
// so an error page has them too.
export function restactCors(
  core: Pick<Core, "cors">,
): (req: ExpressRequest, res: ServerResponse, next: (err?: unknown) => void) => void {
  const { origins, exposeHeaders, preflight } = core.cors;
  const allowed = new Set(origins);
  const expose = exposeHeaders.join(", ");
  return (req, res, next) => {
    if (req.method === "OPTIONS") {
      const { url, headers } = incoming(req);
      let request: Request | null = null;
      // A request that cannot be built goes on to the adapter, which answers its 400.
      try {
        if (url) request = new Request(url, { method: "OPTIONS", headers });
      } catch {}
      const answer = request && preflight(request);
      if (answer) {
        write(res, answer).then(() => {
          if (!req.readableEnded && !req.destroyed) discard(req);
        }, next);
        return;
      }
    }
    (res as VaryResponse).vary("Origin");
    const origin = req.headers.origin;
    if (origin !== undefined && allowed.has(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-expose-headers", expose);
    }
    next();
  };
}

function incoming(req: ExpressRequest): { url: URL | null; headers: Headers } {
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
  return { url, headers };
}

async function handle(
  core: Core<ExpressRequest>,
  req: ExpressRequest,
  res: ServerResponse,
  wrapped: { detach: () => void },
) {
  const target = req.originalUrl;
  const { url, headers } = incoming(req);
  if (!url) return write(res, problem(400, "invalid-input"));

  let body: BodyInit | null = null;
  if (!["GET", "HEAD", "TRACE"].includes(req.method ?? "")) {
    const enc = req.headers["content-encoding"]?.toLowerCase();
    // Bytes a parser decoded are not the bytes sent, so a Content-Encoding rules a Buffer out.
    const buf = [req.body, req.rawBody].find((b) => Buffer.isBuffer(b));
    if (buf ? enc && enc !== "identity" : req.readableDidRead) {
      return write(res, problem(500, "internal", {}, { detail: SETUP }));
    }
    body = (buf as Uint8Array<ArrayBuffer> | undefined) ?? stream(req, wrapped);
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

// A cancel (the core's 415 and oversize paths) must not destroy req: that would close the socket before the
// Problem is sent. The rest of the body is discarded instead. `detach` removes only this wrapper's listeners.
function stream(req: IncomingMessage, wrapped: { detach: () => void }): ReadableStream<Uint8Array> {
  let open = true;
  const done = (f: () => void) => {
    if (!open) return;
    open = false;
    f();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        // A parser that skipped an empty body can leave the stream ended before any listener is attached.
        if (req.readableEnded) return done(() => c.close());
        // A request aborted while earlier middleware waited emits nothing more.
        if (req.destroyed) return done(() => c.error(req.errored ?? new Error("request closed")));
        const data = (d: Uint8Array) => {
          if (!open) return;
          c.enqueue(d);
          if ((c.desiredSize ?? 1) <= 0) req.pause();
        };
        const end = () => done(() => c.close());
        const error = (e: Error) => done(() => c.error(e));
        const close = () => done(() => c.error(new Error("request closed")));
        req.pause();
        req.on("data", data).on("end", end).on("error", error).on("close", close);
        wrapped.detach = () => {
          req.off("data", data).off("end", end).off("error", error).off("close", close);
          done(() => c.error(new Error("request body detached")));
        };
      },
      pull: () => void req.resume(),
      cancel() {
        open = false;
        req.resume();
      },
    },
    // Pulls only when the core reads, so a body the core never read reaches the next handler whole.
    { highWaterMark: 0 },
  );
}

// Node parses a body that came with its head, and marks a request without one complete, only after the request event and
// its microtasks. One turn of the event loop keeps those connections.
async function arrival(req: IncomingMessage): Promise<void> {
  if (!req.complete) await new Promise<void>((r) => setImmediate(r));
}

// An answer sent before the HTTP/1.1 body has arrived in full: discard may destroy the socket up to 500 ms later, under
// a keep-alive client's next request, so Node closes it once the answer is written (RFC 9112 section 9.6). HTTP/2
// refuses connection-specific fields. Call it after `arrival`.
function closeUnread(req: IncomingMessage, res: ServerResponse): void {
  if (res.headersSent || req.httpVersionMajor !== 1 || req.complete) return;
  res.setHeader("connection", "close");
}

async function write(res: ServerResponse, response: Response): Promise<void> {
  await arrival(res.req);
  const vary = res.getHeader("vary");
  res.statusCode = response.status;
  // setHeaders replaces same-named fields, so host middleware cannot weaken the core's Cache-Control or CSP, and
  // keeps each Set-Cookie line. Vary is the union, so a cache keeps the Vary: Origin that restactCors sets.
  res.setHeaders(response.headers);
  // Express's res.vary appends without duplicates, case-insensitively.
  if (vary) (res as VaryResponse).vary([vary].flat().join(", "));
  closeUnread(res.req, res);
  // Never res.send: its ETag and freshness check would answer 304 where the core must not (ADR 0011).
  if (!response.body) return void res.end();
  try {
    await pipeline(Readable.fromWeb(response.body as never), res);
  } catch {
    res.destroy();
  }
}
