import type { Core } from "@restact/core";
import type { Context } from "hono";

// ADR 0004: mounted at the core's basePath, e.g. app.all("/restact/*", restact(core)).
export function restact(core: Core<Context>): (c: Context) => Promise<Response> {
  return async (c) => {
    // @hono/node-server's raw request target, trusted only for the request it came with: a re-dispatch with the same
    // env, or a workerd binding named `incoming`, leaves the core to read the Request's own url (ADR 0004).
    const raw = (c.env as { incoming?: { url?: unknown } } | undefined)?.incoming?.url;
    const own = c.req.raw.url;
    const target =
      typeof raw === "string" && URL.parse(raw, own)?.pathname === URL.parse(own)?.pathname
        ? raw
        : null;
    return core.fetch(c.req.raw, c, target);
  };
}
