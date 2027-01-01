# @restact/hono

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

Give REST:ACT one path in your [Hono](https://hono.dev) app. The handler sends the
unread request to `core.fetch` and makes Hono’s context available to your authentication
provider. Your other routes keep working as usual.

## Node

[Run the example](../../examples/hono-node/README.md) for a server with a local token.
For an existing app, [build `restact.ts`](../../docs/mounting.md#build-the-core) with your
issuer, then place this file beside it.

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { restact } from "@restact/hono";
import { core } from "./restact.ts";

const app = new Hono();
app.get("/", (c) => c.text("Club home"));
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" });
```

Check `/` for the home page and `/restact/.well-known/restact` for discovery. Register
the handler before middleware that reads the body. If you use `secureHeaders`, check the
[mount rule](#mount-rule) below.

## Cross-origin calls

`restactCors(core)` sends the CORS fields for the origins in the core's `origins`. Register it before the handler,
on the same path:

```ts
app.use("/restact/*", restactCors(core));
app.all("/restact/*", restact(core));
```

It answers preflights itself and sets the fields on other responses after `next()`. See
[Allow calls from another origin](../../docs/mounting.md#allow-calls-from-another-origin) before you use it.

In the [Workers example](#cloudflare-workers), the bindings arrive with the first request.
That request might be a preflight. Let either handler initialize the core and reuse
the same instance for both.

```ts
import type { Core } from "@restact/core";
import type { Context } from "hono";

let core: Core<Context> | undefined;
// options(env) stands for the object passed to createCore in the Workers example.
const build = (env: Env["Bindings"]) => (core ??= createCore(options(env)));

app.use("/restact/*", (c, next) => restactCors(build(c.env))(c, next));
app.all("/restact/*", (c) => restact(build(c.env))(c));
```

## Cloudflare Workers

This example uses the in-process runner for **operator-written verbs only**. The
runner can’t interrupt a running script on Workers. The platform’s CPU limit can end
a runaway request without a REST:ACT `504`.

For user uploads on hosted Cloudflare, run verbs in
[Dynamic Workers](../runner/README.md#hosted-cloudflare), which needs no
[trusted verbs](../core/README.md#trusted-verbs) there. That means switching runners and configuring the executor.

On self-hosted workerd, run them in the [external executor](../../docs/external-executor.md): a process pool on the
same Linux machine. Its guide shows a whole app on this adapter.

In your Hono Worker project, install the adapter, core, runner and D1 store.

```sh
npm install @restact/hono @restact/core @restact/runner @restact/store-sql
```

1. Bind a D1 database as `DB` and [apply the D1 migration](../store-sql/README.md#cloudflare-d1).
   Load your verbs through a separate, trusted deployment. The handler below exposes
   only the read methods of the verb store. Restrict all other writers to that database too.
2. Set a stable secret with `wrangler secret put ETAG_KEY`. Use at least 32 bytes.
3. Supply a [bearer provider](../core/README.md#the-bearer-provider) as `principal`
   and a [runner with precompiled modules](../runner/README.md#any-runtime) as `runner`.
   Replace the example hostname with your Worker’s hostname.

Bindings arrive on the first request. Build the handler then and reuse it for the life
of the isolate. This sketch assumes your app supplies the two exports in `./bindings`.

```ts
import { Hono } from "hono";
import { createCore } from "@restact/core";
import { restact } from "@restact/hono";
import { d1Store, type D1Like } from "@restact/store-sql/d1";
import { principal, runner } from "./bindings";

type Env = { Bindings: { ETAG_KEY: string; DB: D1Like } };
const app = new Hono<Env>();
let handler: ReturnType<typeof restact> | undefined;

app.all("/restact/*", (c) => {
  if (!handler) {
    // Run the `d1Schema()` statements as a migration before the first request.
    const { objects, verbs, artifacts } = d1Store(c.env.DB);
    handler = restact(
      createCore({
        basePath: "/restact",
        hosts: ["club.example"],
        maxObjectBytes: 960 * 1024,
        runner,
        // The in-process runner cannot preempt; the verbs in this table are the operator's own.
        trustedVerbs: true,
        objects,
        // Read-only by intent: no write methods, so this Worker cannot deploy verbs.
        verbs: {
          atomicConditional: false,
          list: verbs.list,
          candidates: verbs.candidates,
          get: verbs.get,
        },
        artifacts,
        principal,
        etagKey: c.env.ETAG_KEY,
      }),
    );
  }
  return handler(c);
});

export default app;
```

## Mount rule

Match the route to the core’s `basePath`. For `/restact`, use `app.all("/restact/*", handler)`.
A catch-all mount at `*` sends every path to the core, which answers `404` outside its base.

The core sets a Content-Security-Policy on a verb’s output and on `GET …:verb/code`.
It keeps that content from running scripts on your origin. Hono middleware can still
replace the policy after `await next()` returns.

By default, `secureHeaders` replaces existing headers. A `contentSecurityPolicy`
can override the core’s policy if the middleware runs without a path, at `"*"`,
at the base path or in a parent app’s `use` before `app.route`. We checked this on
Hono 4.13.16, 4.13.18 and 4.13.19. The following setup works across versions
by limiting the middleware to your own pages.

```ts
app.use("/app/*", secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"] } }));
app.all("/restact/*", restact(core));
```

From hono 4.13.19, `secureHeaders({ overwrite: false, … })` keeps a header the response already has, so it can cover
the mount too (honojs/hono#5634). Earlier versions ignore the option and still replace the core's policy.

## Host and target

- The handler passes `Host` to the core unchanged. `core.fetch` refuses with `400` `invalid-input` a `Host` that is
  not exactly one `uri-host [ ":" port ]`, whose IP literal is not an IPv6 address (the URL parser refuses an
  IPvFuture literal anyway), an empty value (RFC 9112 §3.3) and the `, `-joined value `@hono/node-server` and
  Bun make from repeated `Host` lines, before the principal provider runs. A request with no `Host` field, such as
  HTTP/2 or `app.request()`, is decided by its URL.
- `Forwarded` and `X-Forwarded-*` are never read. Behind a proxy that rewrites `Host` or ends TLS, set `publicOrigin` on
  the core for the origin written into emitted URIs.
- On Deno 2.9.7 and 2.9.8, an HTTP/1.1 request without `Host` arrives as `http://localhost:<port>` with no `Host` field,
  as an HTTP/2 request does, so it cannot be refused as RFC 9112 §3.2 requires, and the default `hosts` accept it (#56).
  The core's Deno smoke pins this in CI.
  Any caller can send `Host: localhost` anyway; list your real names in `hosts`, without the loopback names, to refuse
  it with `403`.
- `core.fetch` receives `c.req.raw` unread, the Hono context as `host`, and the request target as `target`.
  `@hono/node-server` gives the target (its incoming `url`), so the core sees dot segments that URL parsing removes.
  Elsewhere the target is `null` and the core reads the `Request`'s own `url`. Deno and workerd hand that over
  unparsed, so the core still refuses a dot segment there. The core also refuses a `\` in the path of whichever it
  reads, with the same `400`. Where the runtime parsed the URL first (Bun), the core
  serves the path as the runtime normalized it.
- `@hono/node-server` answers an empty `400` for a single malformed `Host`, and for a backslash in the request path
  (2.1.6 and later, GHSA-jpvv-r467-5p4w) or a percent-encoded dot segment there (2.1.13 and later), before the adapter
  runs, so those answers lack the core's `restact_code`. [An error handler](#refusals-by-the-node-server) adds it.
  A `Host` the server lets through and the URL parser then refuses, such as `1.2.3.999`, is the core's `400` `invalid-input`.
  See [Runtimes](#runtimes) for the version to serve with.
- When the core, or `restactCors` with a preflight answer, answers an HTTP/1.1 request before its body has fully
  arrived, such as a `413` for an oversized upload, the adapter adds `Connection: close`, and Node closes the
  connection once the answer is written. Otherwise `@hono/node-server` may destroy the socket up to 500 ms later, under a keep-alive client's next request
  (RFC 9112 §9.6). A client still uploading must read the early answer, as curl, `fetch` and most HTTP clients do; one
  that only writes, such as Python's `http.client`, sees a broken pipe. HTTP/2 answers carry no `Connection` field.

## Runtimes

The adapter has no `node:` import. It runs on Node through `@hono/node-server`, and on Deno, Bun and workerd, where
the core reads the request's `url`. `hono` and `@restact/core` are peer dependencies. The test
suite runs on Hono 4.13.28 and 5.0.6, under the peer range `^4.13.28 || ^5.0.5`, whose lower ends carry security fixes.

Serve with `@hono/node-server` 2.1.13 or later, which has
[security fixes](https://github.com/honojs/node-server/releases/tag/v2.1.13).

### Refusals by the Node server

`@hono/node-server` refuses some requests before your app runs: a malformed `Host`, a backslash in the path and a
percent-encoded dot segment there. `serve` answers them `400` with an empty body. REST:ACT wants the code
`invalid-input` in a problem body, and the conformance check `CORE/ADDR-04` fails without it. To send that body, create
the server yourself and pass an error handler:

```ts
import { createServer } from "node:http";
import { getRequestListener, RequestError } from "@hono/node-server";

const errorHandler = (error: unknown) => {
  if (error instanceof RequestError) {
    return Response.json(
      { type: "about:blank", title: "Invalid input", status: 400, restact_code: "invalid-input" },
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  }
  console.error(error);
  return new Response(null, { status: 500 });
};

const listener = getRequestListener(app.fetch, { errorHandler, hostname: "127.0.0.1" });
createServer(listener).listen(8787, "127.0.0.1");
```

This replaces the `serve` call. `hostname` is the host for an HTTP/1.0 request that names none, as in `serve`. The
handler gets the error and not the request, so your app's other paths answer such a request with the same body. It also
gets any error that escapes `app.fetch`, and must return a response for it: without one the client waits until it gives
up.

## Conformance run

Run `pnpm conformance` from the repository root after configuring the binary below.
The test harness serves the core through Hono on Node with `objectBinding: "strict"`,
the default under authentication. The runner and harness create the objects their verbs need.

The run uses Hono 4.13.28 on `@hono/node-server` 2.2.0 with
[the error handler above](#refusals-by-the-node-server), and its result is for those versions.

The three passes use restactd’s `restact-conformance`. Each link shows the recorded
output for the pinned version.

1. [Core](test/conformance/pinned-run.txt) runs `--profile core`.
2. [HTTP verbs, MCP, webhooks and secrets](test/conformance/pinned-run-http-verbs.txt) enables
   `httpVerbs`, `webhooks` and `secrets` and runs the full profile filtered to the checks of those
   features, the HTTP guest contract, the Presentation draft and the Objects draft (`HTTPV_ONLY` in
   [the expected results](test/conformance/expected.ts)).
3. [Accessors](test/conformance/pinned-run-accessors.txt) enables
   `accessors: { implicitBinding: "allow" }` and filters the full profile to
   `OPT/ACCESSOR-`, `OPT/QINPUT-ACCESSOR-01`, `OPT/FNCOND-ACCESSOR-01`, `OPT/WSCOPE-PATCH`,
   `OPT/WSCOPE-RUNS-AS-` and `OPT/PRES-VIEW-01`.
   See [the active properties decision](../../docs/decisions/0039-active-properties.md).

The command exits 0 only when all three runs match [the expected results](test/conformance/expected.ts).
Check the pass counts (`EXPECTED_PASSES`, `HTTPV_PASSES`, `ACCESSOR_PASSES`) and skip
counts (`EXPECTED_SKIPS`, `HTTPV_SKIPS`, `ACCESSOR_SKIPS`). An unexpected failure, a
known failure that now passes or a harness fault also fails the run.
[The conformance decision](../../docs/decisions/0008-conformance-ci.md) explains why.

The Deno and Bun pools support calls between verbs, so CI repeats the composition checks from all three passes on both runtimes.
With the same binary configuration, `pnpm conformance:deno` and `pnpm conformance:bun` run them from the repository
root, each on the named runtime, and exit 2 on any other. Each result must match the corresponding Node result.

With the same binary configuration, two commands run all three passes on Linux under bubblewrap.
Both start a real process pool and run its memory proof. Allow about 12 GiB of free memory and run one at a time.

- `pnpm conformance:process` serves the app on Node with the process pool.
- `pnpm conformance:external` serves the app in self-hosted workerd. The Worker calls the
  [external executor](../../docs/external-executor.md) over a Unix socket on the same machine.
  This requires `kernel.yama.ptrace_scope` set to 1, 2 or 3.

Configure exactly one binary, or it exits 2 with a message. Both modes need `RESTACT_CONFORMANCE_FIXTURES`. CI mode
uses the pinned restactd release asset (`RESTACT_CONFORMANCE_TAG`, `RESTACT_CONFORMANCE_ASSET` and
`RESTACT_CONFORMANCE_SHA256` in [the CI workflow](../../.github/workflows/ci.yml)), a Linux x86_64 binary with the real fixtures. Extract it as
below and point at its parts with absolute paths:

```sh
RESTACT_CONFORMANCE_BIN=/abs/dir/bin/restact-conformance \
RESTACT_CONFORMANCE_FIXTURES=/abs/dir/share/restact-conformance/fixtures \
pnpm conformance
```

Local mode, on any OS, runs a restactd checkout's debug binary built at `a05aa521ba71d8e00f79fd38694896edbdbb0ea6`, the
commit the pinned release was built from (a pin bump moves it with the tag), against the real fixtures of the same
asset. Download the asset, check its sha256 against `RESTACT_CONFORMANCE_SHA256` and extract it; the binary inside is
Linux x86_64 and only its fixtures are used:

```sh
RESTACT_CONFORMANCE_TAG=v0.1.0-rc.4
RESTACT_CONFORMANCE_ASSET=restact-conformance-v0.1.0-rc.4-x86_64-unknown-linux-gnu.tar.gz
RESTACT_CONFORMANCE_SHA256=3f2084528c993d341847c83218d7ab2528ff55cb2f323d6defa8d4cee17cee2d
fx="$(mktemp -d)" && (cd "$fx" \
  && gh release download "$RESTACT_CONFORMANCE_TAG" -R restact/restactd -p "$RESTACT_CONFORMANCE_ASSET" \
  && echo "$RESTACT_CONFORMANCE_SHA256  $RESTACT_CONFORMANCE_ASSET" | shasum -a 256 -c - \
  && mkdir asset \
  && tar -xzf "$RESTACT_CONFORMANCE_ASSET" -C asset --strip-components=1)
(cd /abs/path/to/restactd && git checkout a05aa521ba71d8e00f79fd38694896edbdbb0ea6 \
  && cargo build --locked -p restact-conformance)
# From the repository root:
RESTACTD_DIR=/abs/path/to/restactd \
RESTACT_CONFORMANCE_FIXTURES="$fx/asset/share/restact-conformance/fixtures" \
pnpm conformance
```

`shasum -a 256 -c` works on macOS and Linux; CI uses `sha256sum -c`. The tag, asset and sha256 are the values in
`ci.yml`.

All paths must be absolute. A binary from another restactd build gives other results, so the judge reports them as
problems. The expected-red list is data in `expected.ts`, and the unit tests in `test/conformance.test.ts` run in
`pnpm test` without the binary.
