import type { Core } from "@restact/core";
import type { Context, MiddlewareHandler } from "hono";

type Incoming = { url?: unknown; complete?: unknown; httpVersionMajor?: unknown };

// ADR 0004: mounted at the core's basePath, e.g. app.all("/restact/*", restact(core)).
export function restact(core: Core<Context>): (c: Context) => Promise<Response> {
  return async (c) => {
    // @hono/node-server's raw request target, trusted only for the request it came with: a re-dispatch with the same
    // env, or a workerd binding named `incoming`, leaves the core to read the Request's own url (ADR 0004).
    const incoming = (c.env as { incoming?: Incoming } | undefined)?.incoming;
    const raw = incoming?.url;
    const own = c.req.raw.url;
    const target =
      typeof raw === "string" && URL.parse(raw, own)?.pathname === URL.parse(own)?.pathname
        ? raw
        : null;
    const res = await core.fetch(c.req.raw, c, target);
    return closeUnread(c, res);
  };
}

// An answer sent before the HTTP/1.1 body has arrived in full: @hono/node-server may destroy the socket up to 500 ms
// later, under a keep-alive client's next request, so close it once the answer is written (RFC 9112 section 9.6).
// HTTP/2 refuses connection-specific fields and has no such reuse.
function closeUnread(c: Context, res: Response): Response {
  const incoming = (c.env as { incoming?: Incoming } | undefined)?.incoming;
  if (incoming?.httpVersionMajor !== 1 || incoming.complete !== false) return res;
  const closing = new Response(res.body, res);
  closing.headers.set("connection", "close");
  return closing;
}

// ADR 0048, mounted in front of the core: app.use("/restact/*", restactCors(core)).
export function restactCors(core: Pick<Core, "cors">): MiddlewareHandler {
  const { origins, exposeHeaders, preflight } = core.cors;
  const allowed = new Set(origins);
  const expose = exposeHeaders.join(", ");
  return async (c, next) => {
    const answer = preflight(c.req.raw);
    if (answer) {
      // Node marks a request without a body complete only after its request event returns.
      await null;
      return closeUnread(c, answer);
    }
    await next();
    // After next(), since a Vary set before it replaces the core's. c.header copies a response with immutable headers.
    const vary = c.res.headers.get("vary") ?? "";
    if (!vary.split(",").some((name) => name.trim().toLowerCase() === "origin")) {
      c.header("vary", "Origin", { append: true });
    }
    const origin = c.req.header("origin");
    if (origin === undefined || !allowed.has(origin)) return;
    c.header("access-control-allow-origin", origin);
    c.header("access-control-expose-headers", expose);
  };
}
