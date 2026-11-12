# @restact/hono

Mounts a `@restact/core` instance in a [Hono](https://hono.dev) app. `restact(core)` is a Hono handler that passes
the request to `core.fetch`; it holds no protocol logic.

```ts
import { Hono } from "hono";
import { createCore, memoryStore } from "@restact/core";
import { restact } from "@restact/hono";

const { objects, verbs, artifacts } = memoryStore();
const core = createCore({ basePath: "/restact", runner, objects, verbs, artifacts, principal });
const app = new Hono();
// Mounted at the base the core was given; a path outside it is the core's 404.
app.all("/restact/*", restact(core));
```

## Mount rule

Mount the handler at the core's `basePath`, with ``app.all(`${basePath}/*`, handler)``. The core removes the base path
itself and answers `404` for a path outside it, so a handler mounted at `*` is safe but answers every path.

## Host and target

- The handler refuses with `400` `invalid-input` a `Host` that is not exactly one `uri-host [ ":" port ]`
  (RFC 9112 §3.2), including the `, `-joined value `@hono/node-server` makes from repeated `Host` lines. It does so
  before the principal provider runs. A request with no `Host` field is passed on.
- `core.fetch` receives `c.req.raw` unread, the Hono context as `host`, and the request target as `target`.
  `@hono/node-server` gives the target (its incoming `url`), so the core sees dot segments that URL parsing removes.
  Elsewhere the target is `null` and the core reads the `Request`'s own `url`. Deno and workerd hand that over
  unparsed, so the core still refuses a dot segment there. Where the runtime parsed the URL first (Bun), the core
  serves the path as the runtime normalized it.
- `@hono/node-server` answers an empty `400` for a single malformed `Host` before the adapter runs. A `Host` it lets
  through that the URL parser then refuses, such as `1.2.3.999`, is the core's `400` `invalid-input`.

## Runtimes

The adapter has no `node:` import. It runs on Node through `@hono/node-server`, and on Deno, Bun and workerd, where
the core reads the request's `url`. `hono` and `@restact/core` are peer dependencies.
