import type { Core } from "@restact/core";
import type { Context } from "hono";

// RFC 9112 §3.2: Host is one uri-host [ ":" port ]. The core does not export its Problem Details builder.
const HOST =
  /^(?:\[(?:[0-9A-Fa-f:.]+|v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+)\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::[0-9]*)?$/;

const invalidHost = () =>
  new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Invalid input",
      status: 400,
      restact_code: "invalid-input",
    }),
    { status: 400, headers: { "content-type": "application/problem+json" } },
  );

// ADR 0004: mounted at the core's basePath, e.g. app.all("/restact/*", restact(core)).
export function restact(core: Core<Context>): (c: Context) => Promise<Response> {
  return (c) => {
    const host = c.req.raw.headers.get("host");
    // No Host field (app.request(), HTTP/2) passes to the core; a present but malformed one is refused before the
    // principal.
    if (host !== null && !HOST.test(host)) return Promise.resolve(invalidHost());
    // @hono/node-server's raw request target; elsewhere the Request's own url, which Deno hands over unparsed, so the
    // core still sees a dot segment there (ADR 0004).
    const target = (c.env as { incoming?: { url?: unknown } } | undefined)?.incoming?.url;
    return core.fetch(c.req.raw, c, typeof target === "string" ? target : c.req.raw.url);
  };
}
