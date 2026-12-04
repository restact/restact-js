import type { Core } from "@restact/core";
import type { Context } from "hono";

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
    // An answer sent before the HTTP/1.1 body has arrived in full: @hono/node-server drains the rest for at most 500 ms
    // and then destroys the socket, so a keep-alive client must not send its next request on it (RFC 9112 section 9.6).
    if (incoming?.httpVersionMajor === 1 && incoming.complete === false) {
      const closing = new Response(res.body, res);
      closing.headers.set("connection", "close");
      return closing;
    }
    return res;
  };
}
