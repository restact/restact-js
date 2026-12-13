# @restact/hono

Mounts a `@restact/core` instance in a [Hono](https://hono.dev) app. `restact(core)` is a Hono handler that passes
the request to `core.fetch`; it holds no protocol logic.

```ts
import { Hono } from "hono";
import { createCore, memoryStore } from "@restact/core";
import { restact } from "@restact/hono";

// `runner` and `principal` as in the root README.
const { objects, verbs, artifacts } = memoryStore();
const core = createCore({
  basePath: "/restact",
  runner,
  objects,
  verbs,
  artifacts,
  principal,
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one store
});
const app = new Hono();
// Mounted at the base the core was given; a path outside it is the core's 404.
app.all("/restact/*", restact(core));
```

On Cloudflare Workers there is no `process.env` without `nodejs_compat`. Secrets arrive as bindings on `c.env`, which
exist only inside a request, so build the core on the first request and keep it for the life of the isolate. Set the key
with `wrangler secret put ETAG_KEY`. A Worker also needs a store that outlives an isolate; `memoryStore` does not. Use
[`@restact/store-sql/d1`](../store-sql/README.md#cloudflare-d1) with a D1 binding, as below. A Worker runs the runner in
process (the example's `runner` is the in-process one from the [runner README](../runner/README.md#any-runtime)), which
cannot preempt a verb, so the core needs `trustedVerbs: true`. The option asserts that every verb in the table is the
operator's own code, so the operator must control who writes it, from another host too. A Worker never preempts: its
clock does not advance during a run, so `wall_ms` does not end a script there, and the platform's CPU limit ends
a runaway one, with no `504`. For a wasm verb `wall_ms` caps the fuel, which bounds a run; only the platform's CPU
limit ends a compile or an escaped verb. Untrusted verbs belong on the pool (`createPool`); a hosted Cloudflare driver is
exported as `@restact/runner/workerd`; it reports `preempts: false` until the hosted contract job passes, so a Worker
still sets `trustedVerbs: true`
(ADR 0026, #314; see the [runner README](../runner/README.md#hosted-cloudflare)). See
[ADR 0019](../../docs/decisions/0019-trusted-verbs.md).

```ts
import { d1Store, type D1Like } from "@restact/store-sql/d1";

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
```

## Mount rule

Mount the handler at the core's `basePath`, with ``app.all(`${basePath}/*`, handler)``. The core removes the base path
itself and answers `404` for a path outside it, so a handler mounted at `*` is safe but answers every path.

A verb's output and `GET …:verb/code` carry the core's Content-Security-Policy, which stops that content running
script on your origin. Hono runs a middleware's code after `await next()` once the handler has answered, and by default
`secureHeaders` replaces a header the response already has. One with a `contentSecurityPolicy` whose path covers the
mount (no path, `"*"`, the base path, or a parent app's `use` before `app.route`) replaces the core's policy (checked on
hono 4.13.16, 4.13.18 and 4.13.19). Register header middleware on your own paths, which works on every version:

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
  (2.1.6 and later, GHSA-jpvv-r467-5p4w), before the adapter runs. A `Host` it lets
  through that the URL parser then refuses, such as `1.2.3.999`, is the core's `400` `invalid-input`.
- When the core answers an HTTP/1.1 request before its body has fully arrived, such as a `413` for an oversized upload,
  the adapter adds `Connection: close`, and Node closes the connection once the answer is written. Otherwise
  `@hono/node-server` may destroy the socket up to 500 ms later, under a keep-alive client's next request
  (RFC 9112 §9.6). A client still uploading must read the early answer, as curl, `fetch` and most HTTP clients do; one
  that only writes, such as Python's `http.client`, sees a broken pipe. HTTP/2 answers carry no `Connection` field.

## Runtimes

The adapter has no `node:` import. It runs on Node through `@hono/node-server`, and on Deno, Bun and workerd, where
the core reads the request's `url`. `hono` and `@restact/core` are peer dependencies.

## Conformance run

`pnpm conformance` (from the repository root) serves the core through this adapter on Node and runs restactd's
`restact-conformance` against it in three passes: `--profile core`; the full profile narrowed to the `OPT/HTTPV-` and
`OPT/WEBHOOK-` checks (HTTP Verbs, the MCP facet and webhook verification) and `OBJ/READ-TIER-GET`, against a core with
`httpVerbs` and `webhooks` on; and the full profile narrowed to the accessor checks (`OPT/ACCESSOR-`,
`OPT/QINPUT-ACCESSOR-01` and `OPT/FNCOND-ACCESSOR-01`), against a core with `accessors: { implicitBinding: "allow" }`
([ADR 0039](../../docs/decisions/0039-active-properties.md)). It exits 0 only when every run matches its expected-red
list in `test/conformance/expected.ts`: an unlisted failure, a listed check that stopped failing, a pass count other
than `EXPECTED_PASSES`, `HTTPV_PASSES` or `ACCESSOR_PASSES`, a skip count other than `EXPECTED_SKIPS`, `HTTPV_SKIPS` or
`ACCESSOR_SKIPS`, or a harness fault each fail it. Design:
[ADR 0008](../../docs/decisions/0008-conformance-ci.md).

The harness runs the core with `objectBinding: "strict"`, the default under authentication. The runner creates the objects its deploying checks hang from, and the harness creates the ones its own port deploys need.

Configure exactly one binary, or it exits 2 with a message. Both modes need `RESTACT_CONFORMANCE_FIXTURES`. CI mode
uses the pinned restactd nightly asset (`RESTACT_CONFORMANCE_TAG`, `RESTACT_CONFORMANCE_ASSET` and
`RESTACT_CONFORMANCE_SHA256` in `.github/workflows/ci.yml`), a Linux x86_64 binary with the real fixtures. Extract it as
below and point at its parts with absolute paths:

```sh
RESTACT_CONFORMANCE_BIN=/abs/dir/bin/restact-conformance \
RESTACT_CONFORMANCE_FIXTURES=/abs/dir/share/restact-conformance/fixtures \
pnpm conformance
```

Local mode, on any OS, runs a restactd checkout's debug binary built at `f2a47b411d0ccf4d205bb2072960d6fe494ebaa8`, the
commit the pinned nightly was built from (a pin bump moves it with the tag), against the real fixtures of the same
asset. Download the asset, check its sha256 against `RESTACT_CONFORMANCE_SHA256` and extract it; the binary inside is
Linux x86_64 and only its fixtures are used:

```sh
RESTACT_CONFORMANCE_TAG=nightly-20261205
RESTACT_CONFORMANCE_ASSET=restact-conformance-v0.0.0-nightly.20261205-x86_64-unknown-linux-gnu.tar.gz
RESTACT_CONFORMANCE_SHA256=b1c28e37c8f4fac71ab42960ae7f2bfcfd10ab3eaccaddbd328d1216f3ee80be
fx="$(mktemp -d)" && (cd "$fx" \
  && gh release download "$RESTACT_CONFORMANCE_TAG" -R restact/restactd -p "$RESTACT_CONFORMANCE_ASSET" \
  && echo "$RESTACT_CONFORMANCE_SHA256  $RESTACT_CONFORMANCE_ASSET" | shasum -a 256 -c - \
  && mkdir asset \
  && tar -xzf "$RESTACT_CONFORMANCE_ASSET" -C asset --strip-components=1)
(cd /abs/path/to/restactd && git checkout f2a47b411d0ccf4d205bb2072960d6fe494ebaa8 \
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
