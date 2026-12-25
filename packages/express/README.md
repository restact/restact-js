# @restact/express

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

Serve REST:ACT inside an [Express](https://expressjs.com) 4 or 5 app on Node.
The middleware converts the incoming request to a Fetch `Request`, calls `core.fetch`
and streams the response back. Your authentication provider can read the Express `req`.

[Run the local example](../../examples/express-node/README.md) or
[build `restact.ts` for your app](../../docs/mounting.md#build-the-core). Place this
file beside it. The order matters because REST:ACT needs the original request bytes.

```ts
import express from "express";
import { restact } from "@restact/express";
import { core } from "./restact.ts";

const app = express();
app.use("/restact", restact(core));
app.use(express.json()); // for the rest of the app
app.get("/", (_req, res) => res.send("Club home"));
app.listen(8788, "127.0.0.1");
```

Visit `/` for the home page and `/restact/.well-known/restact` for discovery. If discovery
works but an object PUT fails with `500 internal`, check [body parsers](#request-bodies) first.

## Mount rule

Give the core the full path a client requests. Express may split that path across routers.

| Express registration                                                  | Core `basePath`  |
| --------------------------------------------------------------------- | ---------------- |
| `app.use("/restact", restact(core))`                                  | `"/restact"`     |
| `app.use("/api", router)` and `router.use("/restact", restact(core))` | `"/api/restact"` |

The adapter handles every request it receives, including a `404` outside the base.
It never calls `next()` to fall through to another route. Give separate mounts their
own cores, stores and discovery documents.

## Cross-origin calls

`restactCors(core)` sends the CORS fields for the origins in the core's `origins`. Register it before the adapter,
on the same path:

```ts
app.use("/restact", restactCors(core));
app.use("/restact", restact(core));
```

It answers preflights itself and sets the fields before `next()`, so an error page has them too. See
[Allow calls from another origin](../../docs/mounting.md#allow-calls-from-another-origin) before you use it.

## Request bodies

Mount the adapter before body parsers. The core needs the bytes the caller sent, so the adapter uses, in this order:
the `Buffer` that `express.raw()` leaves in `req.body`; a `Buffer` in `req.rawBody` (for example from the `verify`
hook of `express.json()`); the request stream, when nothing has read it. A parsed body (`express.json()`,
`express.urlencoded()`, `express.text()`) is never re-serialised, and a stream that was read is never taken as empty:
the request gets `500` `internal`, with a detail naming the fix. A `Buffer` is also refused when the request has a
`Content-Encoding`, since a parser has decoded it.

If the app needs a body parser ahead of the core, mount this on the base:

```ts
app.use("/restact", express.raw({ type: () => true, inflate: false, limit: "16mb" }));
```

`type: () => true` reads every body whatever its `Content-Type`; `inflate: false` keeps the bytes as sent; `limit`
must be above 12 MiB and above the core's `maxObjectBytes`, so the core's own `413` answers. A body over that `limit`
gets body-parser's error, not Problem Details.

`GET`, `HEAD` and `TRACE` carry no body. When the core answers without reading the whole body (`415`, `413`, any
refusal, or an error passed to `next`), the adapter drains the rest once the handler settles, up to 64 MiB or 500 ms.
Past that it destroys the socket. A client still uploading has that long only while no answer has been written; an early
answer closes the connection sooner, as the next paragraph says. Express's final handler answers an error only once the request ends, so a client still
uploading at that point gets a closed connection instead of the `500`. An error handler that reads or waits on the body
works within the same bound. Middleware before the adapter that listens for `data` keeps receiving the body until an
early answer is sent.

An answer to an HTTP/1.1 request whose body has not fully arrived, such as a `413` for an oversized upload or an
answer from `restactCors`, carries `Connection: close`, and Node closes the connection once it is written. Otherwise the
drain could destroy the socket under a keep-alive client's next request (RFC 9112 §9.6). A client still uploading must
read the early answer, as curl, `fetch` and most HTTP clients do; one that only writes sees a broken pipe.

## Host and target

- The URL is the scheme, the `Host` field and `req.originalUrl`. The scheme is `https` when the socket is TLS.
  `req.protocol`, `req.host` and `X-Forwarded-*` are never read. Behind a proxy that rewrites `Host` or ends TLS, set
  `publicOrigin` on the core for the origin written into emitted URIs.
- An absolute-form target (`GET http://host/path`) is the URL itself, matched case-insensitively. The core checks
  the target's host against `hosts`, not against the `Host` field, so a target host outside `hosts` is `403`.
- The core gets `req.originalUrl` as `target`, so it sees dot segments and refuses them.
- A request the adapter cannot turn into a `Request` gets `400` `invalid-input` before the principal provider runs:
  no `Host` (HTTP/1.0) or an empty one, a URL that does not parse, or a header value Fetch refuses. Unlike
  `@hono/node-server`, an HTTP/1.0 request without `Host` is answered by the adapter. Node answers an HTTP/1.1
  request without `Host` with its own empty `400`.
- `TRACE` reaches the core as `TRACE` and is answered `405` with the resource's `Allow`.
- The principal provider receives the Express `req` as `host`.

## Response

The adapter sets the status and fields from the core's `Response` and streams the body. It never calls `res.send`,
`res.json` or `res.status().send`, whose `ETag` and freshness check could answer `304` where the core must not.
A field of another name that earlier middleware set stays. A same-named one is replaced, so middleware cannot weaken
the core's `Cache-Control`, `Content-Type` or Content-Security-Policy; `Vary` is the union of both values. A
`core.fetch` that rejects goes to `next(err)`. A failure while writing destroys the response.

## Runtimes and versions

Node 22 and 24, over `node:http` and `node:https` (HTTP/1.x). Express 4.22.3 and 5.3.0 are tested, both in the
test suite, under the peer range `^4.22.3 || ^5.3.0`. Bun, Deno and HTTP/2 are not tested. `express` and
`@restact/core` are peer dependencies, and the published types need no `@types/express`.

## HTTP verbs

Nothing in the adapter is specific to them. With `httpVerbs` on the core ([HTTP verbs](../core/README.md#http-verbs)),
the adapter hands the core a `Request` whose fields come from `req.rawHeaders`, each line appended to a `Headers`, so a
declared field sent on two lines arrives combined with `, ` and reaches the verb so (the core README has the rule). The
response write copies the status and every field the core built (`Location`, `Content-Disposition`, `Cache-Control`,
`Vary`, the entity tag) and the body, so a `201`, `302` or a verb's own `404` leaves as the core made it, except that
`Vary` is the union of the core's fields and any that middleware (`restactCors`, for one) already set. There is no Express test
with an HTTP verb; the hono black-box tests cover the core's answers.

## Conformance

The Express adapter is not under restact-conformance; its black-box tests are its gate
([ADR 0008](../../docs/decisions/0008-conformance-ci.md)). The conformance run covers the core through the Hono
adapter.
