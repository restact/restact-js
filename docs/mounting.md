# Add REST:ACT to a web app

[Documentation](README.md) · [Project overview](../README.md)

Mount REST:ACT at `/restact` and keep the rest of your app’s URLs as they are.
Your app accepts the connection. The REST:ACT core authenticates the request,
finds the object or verb and returns a Fetch `Response` for your app to send back.

- **Try a working server.** The [Hono](../examples/hono-node/README.md) and
  [Express](../examples/express-node/README.md) examples provide local credentials.
- **Use your own Node app.** Install the packages below, [build the core](#build-the-core),
  add the middleware for [Hono](#hono) or [Express](#express) and [check the mount](#check-the-mount).
  If you bundle the server, [keep the runner external](#bundle-the-server).
- **Call from a page on another site.** [Allow calls from another origin](#allow-calls-from-another-origin).
- **Use another runtime.** Start with the shared setup for [Deno, Bun or Node HTTP](#serve-the-core-directly)
  or the [D1 guide](../packages/hono/README.md#cloudflare-workers) for Cloudflare Workers.

## Use the packages outside this checkout

The packages aren’t on npm yet. To try them in another project, build and pack them locally.
Run this in the repository root in a POSIX shell.

```sh
pnpm install --frozen-lockfile
pnpm build
PACKS=$(mktemp -d)
for package in core runner hono express store-sql; do
  (cd "packages/$package" && pnpm pack --pack-destination "$PACKS")
done
echo "$PACKS"
```

In the same shell, change to your app’s directory. Run the line for your framework.
These examples assume an ESM project with the framework already installed. Hono on Node
also needs `@hono/node-server`.

```sh
# Hono
pnpm add "$PACKS"/restact-core-*.tgz "$PACKS"/restact-runner-*.tgz "$PACKS"/restact-hono-*.tgz
# Express
pnpm add "$PACKS"/restact-core-*.tgz "$PACKS"/restact-runner-*.tgz "$PACKS"/restact-express-*.tgz
```

For a direct Fetch handler, install just the core and runner. For SQL, include
`"$PACKS"/restact-store-sql-*.tgz`. Package managers can record local paths in your
manifest. Keep the tarballs somewhere stable if you plan to reinstall or share the app.

## Build the core

This Node module assumes you’ve [installed the packages](#use-the-packages-outside-this-checkout)
and your app already issues JWTs (for cookie sessions, see [Cookie sessions](#cookie-sessions)).
Save it as `restact.ts` and replace the issuer, audience, signing algorithm and key URL with your
provider’s values. Set `ETAG_KEY` to a secret of at least 32 bytes. Keep it stable across restarts and share
it across instances using the same store so clients can rely on their entity tags.

```ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";

const principal = bearerProvider({
  issuer: "https://issuer.example",
  audience: "restact",
  algorithms: ["ES256"],
  jwksUrl: new URL("https://issuer.example/jwks.json"),
});

export const runner = createPool({ size: 4 }); // each caller runs at most size - 1 calls at once
export const core = createCore({
  basePath: "/restact",
  principal,
  runner,
  ...memoryStore(),
  etagKey: process.env.ETAG_KEY,
  // hosts: ["app.example"], // hostnames the mount is served on
  // origins: ["https://app.example"], // cross-origin writes are refused except from these
  // operator: (p) => p.sub === "user-1", // who may deploy a verb at root scope
  // identity: { pairwiseKey: Buffer.from(process.env.PAIRWISE_KEY ?? "", "base64") }, // verbs may ask who called
});
```

For uploads from people who do not trust each other, use the [process pool](../packages/runner/README.md#node-on-linux-process-pool) on Linux in place of `createPool`.

Create the core once for the app. Creating it inside the handler would give each request a
new, empty store. Call `await runner.close()` when the app shuts down.

- **Identity.** The [bearer provider](../packages/core/README.md#the-bearer-provider)
  verifies tokens. Requests without one are anonymous. By default an authenticated caller
  can create an object and attach verbs to it. Only grant [operator access](../packages/core/README.md#root-scope-and-the-operator)
  to someone who should be able to install a verb across the whole site.
- **Execution.** The Node pool can interrupt uploaded code. Review [admission limits](../packages/core/README.md#admission)
  when choosing how many calls your app should handle at once. For calls the core sends, each
  caller, and all anonymous traffic together as one caller, runs at most `size` - 1 calls at
  once: three at the default `size` of 4, and one at `size: 2`. See the [runner README](../packages/runner/README.md#the-pool-and-its-queue).
- **Deployment options.** The starter leaves these settings commented out. Use your own values.
  [Who may do what](access.md#what-the-host-decides) lists the ones that decide access.
  - `hosts` defaults to `localhost`, `127.0.0.1` and `[::1]`. Other hosts get `403`.
    Your [host allowlist](../packages/core/README.md#host-allowlist) replaces the defaults.
    To avoid a local `403`, include the loopback name you use, such as `localhost`.
  - `origins` lists the [other origins whose pages may call the mount](#allow-calls-from-another-origin).
  - `operator` decides who can install a verb at [root scope](../packages/core/README.md#root-scope-and-the-operator).
    It sees only the subject.
  - `identity` lets verbs ask [who called](../packages/core/README.md#caller-identity).
    Its `pairwiseKey` must be at least 32 bytes or `createCore` throws. Set `PAIRWISE_KEY`
    to the base64 encoding of at least 32 random bytes. Give every instance the same value.
- **Who may do what.** `createCore` takes more functions that the starter leaves out.
  - `trustedAuthor` decides [whose verbs may run for others](../packages/core/README.md#whose-verbs-may-run-for-others).
    Without it a verb runs with its caller's authority, whoever wrote it.
  - `refuseSubject` [refuses a person](../packages/core/README.md#refusing-a-person): their own requests, and the verbs
    that run as them.
  - `mayCreate` decides who can [create an object](../packages/core/README.md#who-may-create-an-object), and at which
    paths. Without it any authenticated caller can.
- **Storage.** Swap `memoryStore()` for [SQLite, Postgres or D1](../packages/store-sql/README.md)
  to keep objects, code and compiled artifacts. Existing app data stays separate unless you
  [connect it](existing-data.md) through host-written verbs or a store of your own.

### Cookie sessions

An app that keeps users signed in with a session cookie writes its own provider. This one
reads a cookie named `sid` and asks the app's session lookup what it holds.

<!-- snippet: examples/session-provider-node/src/session-provider.ts -->
```ts
import type { PrincipalProvider } from "@restact/core";

export type Session = { userId: string; roles: string[]; tenant: string };

// No sid cookie is the anonymous caller. An unknown sid, or more than one, is refused.
export function sessionProvider(
  lookup: (id: string) => Promise<Session | undefined>,
): PrincipalProvider {
  return {
    configured: true,
    identityFields: ["Cookie"],
    challenge: 'Session realm="app.example"',
    async authenticate(request) {
      const header = request.headers.get("cookie") ?? "";
      const sids = [...header.matchAll(/(?:^|;\s*)sid=([^;]*)/g)].map((m) => m[1]);
      if (sids.length > 1) return { refuse: "unauthorized" };
      const sid = sids[0];
      if (sid === undefined) {
        return { principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() } };
      }
      const session = await lookup(sid);
      if (!session) return { refuse: "unauthorized" };
      return {
        principal: {
          sub: session.userId,
          roles: session.roles,
          groups: [],
          scopes: [],
          claims: new Map([["tenant", session.tenant]]), // claims must be a Map
        },
      };
    },
  };
}
```

Save the block as `session-provider.ts` next to `restact.ts`. In the starter, import it, use it in place
of `bearerProvider(...)` and drop the `bearerProvider` import:

```ts
import { sessionProvider } from "./session-provider.ts";

const principal = sessionProvider(async (id) => findSession(id));
```

Supply your own session lookup as `findSession`. A request without a `sid` cookie is anonymous.
An unknown session or more than one `sid` cookie gets `401`. See
[authentication outcomes](../packages/core/README.md#authentication-outcomes).

A provider returns a `Principal` whose `claims` is a `Map` and whose `sub` is a non-empty string or `null`.
The provider's other members tell the core how to treat it:

- `configured: true` says the provider identifies callers. The anonymous principal may then read what policy
  admits, but its deploys, verb-property writes and data-plane writes are refused with `401` and the challenge.
  Object binding defaults to [strict](../packages/core/README.md#object-binding), admission counts each caller
  separately, and deploying a verb at root scope is for the operator. With `false`, none of these apply.
- `identityFields` names the request fields the provider reads. Answers that depend on the caller, object
  reads included, carry `Vary` for them, so a cache does not hand one cookie's answer to another.
- `challenge` is the `WWW-Authenticate` value on a `401`. `createCore` throws if it is not a non-empty, legal
  header value. If `authenticate` answers a failed sign-in with a challenge of its own, set the optional
  `invalidChallenge` to the same value. The `401` for a person
  [`refuseSubject` refuses](../packages/core/README.md#refusing-a-person) then looks the same as a failed sign-in.

A browser attaches the cookie on its own, so the core refuses an unsafe
[cross-site request](../packages/core/README.md#cross-site-requests) with `403` before it asks the provider.
`origins` is an exception list: name only origins you control, because each can write as the signed-in user.
List your own public origin when a proxy ends TLS in front of the app, since a same-origin write from a browser
that sends no `Sec-Fetch-Site` is otherwise refused. Set the cookie with `Secure`, `HttpOnly` and
`SameSite=Lax`. To keep a sibling subdomain from planting a cookie, name it `__Host-sid`, which a browser
accepts only with `Secure`, `Path=/` and no `Domain` attribute, and change `sid=` in the provider's pattern to
`__Host-sid=`. The provider refuses a request that carries the cookie twice.

The tested version of this provider and the starter is
[examples/session-provider-node](../examples/session-provider-node/README.md).

## Hono

After [building the core](#build-the-core), add this to a module with your existing Hono `app`, next to `restact.ts`.

```ts
import { restact } from "@restact/hono";
import { core } from "./restact.ts";

app.all("/restact/*", restact(core));
```

Keep the request body unread. Check that header middleware preserves the core’s
[Content Security Policy](../packages/hono/README.md#mount-rule), then [check the mount](#check-the-mount).

For Workers, use [the D1 setup](../packages/hono/README.md#cloudflare-workers) for
your own verbs. For user uploads, use [Dynamic Workers](../packages/runner/README.md#hosted-cloudflare) on hosted
Cloudflare.

## Express

After [building the core](#build-the-core), register the middleware before `express.json()` or any other body parser.

```ts
import { restact } from "@restact/express";
import { core } from "./restact.ts";

app.use("/restact", restact(core));
```

For a router under `/api`, give the core the full `basePath: "/api/restact"` and mount
the middleware at `/restact` on that router. See [request bodies](../packages/express/README.md#request-bodies)
if your app can’t change middleware order.

## Allow calls from another origin

A browser needs CORS headers to let a page read a response from another origin.
`core.fetch` doesn’t send those headers. List the page’s origin in `origins` when
you [build the core](#build-the-core), then register `restactCors` on the same
path before the core. Here’s the setup for Hono.

```ts
import { restact, restactCors } from "@restact/hono";

app.use("/restact/*", restactCors(core));
app.all("/restact/*", restact(core));
```

Use the same order in Express.

```ts
import { restact, restactCors } from "@restact/express";

app.use("/restact", restactCors(core));
app.use("/restact", restact(core));
```

An application that allows cross-origin calls must use `restactCors` or send the lists in
[`core.cors`](../packages/core/README.md#cross-origin-scripts) itself. The lists depend on the features the core
advertises, so take them from the core rather than copying them. `origins` is one list for reads and writes, so
a listed origin can write as whoever its page authenticates. With an empty list no origin is allowed.
`restactCors` never sends `Access-Control-Allow-Credentials`. Put a rate limiter and Hono’s `bodyLimit` between the two lines so their error responses
also carry CORS headers. Put body parsers after both lines. A parser between them consumes
the body before the core can read it, so a JSON `PUT` gets `500`. If a parser must run first in Express, use the
`express.raw` line under [request bodies](../packages/express/README.md#request-bodies).

Keep any other CORS middleware off the mount, including one registered for the whole application. `hono/cors`
and the `cors` package answer every `OPTIONS` with an empty `204`, which hides the core's own `OPTIONS` answer
and its `Allow`, and both allow any origin when given no options. Register them on your own paths instead.

If the core is built on the first request, as on Cloudflare Workers, see
[cross-origin calls on Workers](../packages/hono/README.md#cross-origin-calls).

### Without an adapter

When you call `core.fetch` yourself, as on [Deno](#deno) or [Bun](#bun), answer the preflight with
`core.cors.preflight` and add the fields to every other response.

```ts
import { core } from "./core.ts";

const { origins, exposeHeaders, preflight } = core.cors;

export async function handle(request: Request): Promise<Response> {
  const early = preflight(request);
  if (early) return early;
  const answer = await core.fetch(request, {}, null);
  const response = new Response(answer.body, answer);
  response.headers.append("Vary", "Origin");
  const origin = request.headers.get("origin");
  if (origin !== null && origins.includes(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Access-Control-Expose-Headers", exposeHeaders.join(", "));
  }
  return response;
}
```

Pass `handle` to `Deno.serve` or as `fetch` to `Bun.serve`.

### Add a field or credentials

`restactCors` takes no options. To allow a further request field, or to send credentials, write your own handler
from `core.cors` as above and use it in place of `restactCors`. In Express, `preflight` still takes a Fetch
`Request`, so build one from `req`, with its method, its headers and a URL made of the socket's scheme,
`req.headers.host` and `req.originalUrl`; do not take the host from `req.host` or an `X-Forwarded-*` field. Build
it only for `OPTIONS`, and call `next()` if `new Request` throws, as it does on a malformed `Host`. Write the answer
to `res`, and set the other fields on `res` before `next()`. For example, a request field that your verbs read
through [`httpVerbs.requestHeaders`](../packages/core/README.md#cross-origin-scripts), such as `X-Client-Version`, is
not in the lists. Add it to the preflight answer:

```ts
early.headers.set(
  "Access-Control-Allow-Headers",
  [...core.cors.allowHeaders, "X-Client-Version"].join(", "),
);
```

The REST:ACT draft says a server should not send `Access-Control-Allow-Credentials`, because a client presents a
bearer credential that the page attaches itself. If you send it, set it on the preflight answer and on every
response to a listed origin, and name only origins you control. CORS is not authorization: the core
authenticates each request and applies `origins` whatever your handler sends.

## Check the mount

Use your app’s port. The example below uses the Hono default from this repo.

```sh
BASE=http://127.0.0.1:8787/restact
curl -sS "$BASE/.well-known/restact"
```

Look for `service.features` and `verbs`. An empty list of verbs is fine. To try a write,
set `TOKEN` to a JWT from your issuer and [create the shelf](../README.md#create-the-shelf) using
your app’s `BASE`.

Before going beyond loopback, set [`hosts`](../packages/core/README.md#host-allowlist)
to the names the server receives. Behind a proxy, check [public URLs](../packages/core/README.md#base-path)
and [browser origins](../packages/core/README.md#cross-site-requests) separately.

## Bundle the server

Keep `@restact/runner` out of the bundle. The Node pool reads its worker entry and its
`gen/*.wasm` files beside its own module, so a bundle that inlines the package leaves
them behind. Install the package in the deployed server's `node_modules` and ship that
directory with the server.

```js
// build.mjs
import { build } from "esbuild";

await build({
  entryPoints: ["server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: "dist/server.mjs",
  external: ["@restact/runner"],
});
```

For an Express app, use `packages: "external"` in place of the `external` line and ship all of `node_modules`. Your own
source files are still bundled. Express is CommonJS, and an ESM bundle that inlines it stops at start with
`Dynamic require of "tty" is not supported` (Express 5) or the same error for `"path"` (Express 4).

To keep `@restact/runner` external in the other tools:

| Tool     | Setting                                                                              | Needed                                                                                      |
| -------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| esbuild  | `external: ["@restact/runner"]`, or `--external:@restact/runner` on the command line | By default, since esbuild bundles dependencies                                              |
| tsup     | `external: ["@restact/runner"]`                                                      | Only if `noExternal` names the package; tsup leaves `dependencies` external                 |
| Vite SSR | `ssr: { external: ["@restact/runner"] }`                                             | Only if `ssr.noExternal` names the package; `vite build --ssr` leaves dependencies external |
| Next.js  | `serverExternalPackages: ["@restact/runner"]` in `next.config`                       | Set it; Next.js bundles route handlers                                                      |

When the package's files are not found, `createPool` and `createRunner` from
`@restact/runner/node` throw at construction. `createRunner` checks only the wasm, since
it needs no worker. On Deno and Bun, `createPool` checks the child entry instead of a
worker. `createProcessPool` from `@restact/runner/process` and `startExecutorServer` from
`@restact/runner/process/server` reject with the same error, also when the directory
they run from is not the package's own. The error reads:

```text
the runner package's files were not found: <path>. A bundler probably inlined @restact/runner,
which reads files of its own beside its modules. Keep the package external: esbuild and
tsup `external: ["@restact/runner"]`, Vite `ssr.external: ["@restact/runner"]`, Next.js
`serverExternalPackages: ["@restact/runner"]`.
```

`<path>` is a missing file, the bundle file ("this module was bundled into ...") or, for a
CommonJS bundle where `import.meta.url` is not defined, "the runner's own location is
unknown". On Node, CI checks an external, an inlined ESM and an inlined CommonJS bundle
with `pnpm smoke:bundle`. The compiled-executable limit on Deno and Bun is in the
[runner README](../packages/runner/README.md#the-pool-on-deno-and-bun).

## Serve the core directly

The adapters call `core.fetch(request, host, target)`. Pass the unread Fetch request, any
context your identity provider needs (`{}` for bearer tokens) and the raw request target
if available. URL parsing can erase `..` before the core sees it. Node exposes the raw
target as `req.url`. Deno preserves the original URL and Bun normalizes it. See
[dot segments](../packages/core/README.md#dot-segments).

For a local test, [install and build the checkout](../README.md#try-it). Stop before
the command that starts Hono. From the repository root, make a directory where the
examples can use the Hono project’s dependencies.

```sh
mkdir -p examples/hono-node/mount
cd examples/hono-node/mount
```

Save this shared file as `core.ts`. It creates a fresh signing key and a one-hour token for
local use. All three examples use the pool so you can try uploaded verbs.

```ts
// core.ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";
import { SignJWT } from "jose";

const key = crypto.getRandomValues(new Uint8Array(32));
export const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2, maxWorkers: 2 }),
  ...memoryStore(),
  etagKey: crypto.getRandomValues(new Uint8Array(32)),
  principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
});

export const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
```

Choose [Deno](#deno), [Bun](#bun) or [Node HTTP](#node-http). Save that server
alongside `core.ts` and run its start command from the same directory. On Deno and Bun the pool starts
a child process per active slot. Use a runtime with WebAssembly promise integration (JSPI)
enabled by default, such as the versions in [mise.toml](../mise.toml). The pool advertises
[composition](../packages/core/README.md#composition) on every runtime; on Deno and Bun a tree of verbs holds one
process per frame (see [the pool's sizing](../packages/runner/README.md#the-pool-on-deno-and-bun)).

### Deno

Save `deno.ts` beside [the shared `core.ts`](#serve-the-core-directly). After starting it,
[check the server](#call-your-server) on port 8789.

```ts
// deno.ts
import { core, token } from "./core.ts";

Deno.serve({ hostname: "127.0.0.1", port: 8789 }, (req) => core.fetch(req, {}, null));
console.log(`TOKEN=${token}`);
```

The pool needs permission to launch Deno itself. Grant this only to a host app you trust,
since that app could launch a process with broader permissions. See
[pool permissions](../packages/runner/README.md#the-pool-on-deno-and-bun).

```sh
deno run --allow-net=127.0.0.1 --allow-read=../../../packages/runner \
  --allow-run="$(deno eval 'console.log(Deno.execPath())')" deno.ts
```

### Bun

Save `bun.ts` beside [the shared `core.ts`](#serve-the-core-directly). After starting it,
[check the server](#call-your-server) on port 8790.

```ts
// bun.ts
import { core, token } from "./core.ts";

Bun.serve({ hostname: "127.0.0.1", port: 8790, fetch: (req) => core.fetch(req, {}, null) });
console.log(`TOKEN=${token}`);
```

```sh
bun bun.ts
```

### Node `http`

Save `node.ts` beside [the shared `core.ts`](#serve-the-core-directly). After starting it,
[check the server](#call-your-server) on port 8791.

Node supplies an `IncomingMessage`. This local HTTP/1 example converts it to a Fetch
request, preserves repeated headers and buffers the response. It assumes plain HTTP.
For HTTPS, derive the scheme from the socket so the cross-site check sees the right
origin. Fetch rejects `TRACE` here with a `400`. The [Express adapter](../packages/express/README.md)
handles TLS, streams responses and forwards `TRACE` to the core for a `405`.

```ts
// node.ts
import { createServer } from "node:http";
import { problem } from "@restact/core";
import { core, token } from "./core.ts";

// Node 22 has ReadableStream.from; the DOM typings do not declare it yet.
const streamFrom = (
  ReadableStream as unknown as { from(s: AsyncIterable<unknown>): ReadableStream }
).from;

createServer(async (req, res) => {
  const target = req.url ?? "";
  let response: Response;
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headersDistinct))
      for (const v of value ?? []) headers.append(name, v);
    // An absolute-form target is the URL itself; an origin-form one needs a Host.
    const url = /^https?:\/\//i.test(target)
      ? target
      : req.headers.host
        ? `http://${req.headers.host}${target}`
        : "";
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? streamFrom(req) : undefined,
      duplex: "half",
    } as RequestInit);
    response = await core.fetch(request, req, target);
  } catch {
    // A URL or method Fetch refuses (TRACE), or a client that went away mid-body.
    response = problem(400, "invalid-input");
  }
  res.writeHead(response.status, [...response.headers].flat());
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(8791, "127.0.0.1");
console.log(`TOKEN=${token}`);
```

```sh
node node.ts
```

### Call your server

In another terminal paste the printed `TOKEN=...` line, then copy the matching
assignment for your server.

| Server    | Shell command                        |
| --------- | ------------------------------------ |
| Deno      | `BASE=http://127.0.0.1:8789/restact` |
| Bun       | `BASE=http://127.0.0.1:8790/restact` |
| Node HTTP | `BASE=http://127.0.0.1:8791/restact` |

Check discovery on that server.

```sh
curl -sS "$BASE/.well-known/restact"
```

Keep that `BASE` when you [create the shelf and upload the filter](../README.md#create-the-shelf).
All three servers should return `["Kites","Night Ferry"]` for five players.
