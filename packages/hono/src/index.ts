import type { Core } from "@restact/core";
import type { Context } from "hono";

// RFC 9112 §3.2: Host is one uri-host [ ":" port ]. The core does not export its Problem Details builder.
const HOST =
  /^(?:\[(?:[0-9A-Fa-f:.]+|v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+)\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::[0-9]*)?$/;

const invalidHost = (head: boolean) =>
  new Response(
    head
      ? null
      : JSON.stringify({
          type: "about:blank",
          title: "Invalid input",
          status: 400,
          restact_code: "invalid-input",
        }),
    { status: 400, headers: { "content-type": "application/problem+json" } },
  );

// ADR 0004: mounted at the core's basePath, e.g. app.all("/restact/*", restact(core)).
export function restact(core: Core<Context>): (c: Context) => Promise<Response> {
  return async (c) => {
    const host = c.req.raw.headers.get("host");
    // No Host field (app.request(), HTTP/2) passes to the core; a present but malformed one is refused before the
    // principal. A HEAD answer carries no body (RFC 9110 §9.3.2).
    if (host !== null && !HOST.test(host)) return invalidHost(c.req.raw.method === "HEAD");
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
