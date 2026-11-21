# Getting started

This guide takes you from a checkout to a running REST:ACT endpoint: mount the core, deploy a function, call it,
write an object and restrict who can read it. Every command below was run against the example server, and the output
shown is what it printed. A token or an `ETag` is different on every run.

None of the packages is on npm yet, so everything runs from a checkout of this repository. You need Node 22 and
pnpm 12 (`mise install` reads the versions from `mise.toml`) and `curl`.

## Install and start the server

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

```text
listening on http://127.0.0.1:8787/restact
TOKEN=eyJhbGciOiJIUzI1NiJ9...
```

[`examples/hono-node`](../examples/hono-node/src/server.ts) is a Hono app with one mount line. It builds a core from
a runner (the Node worker pool, which runs verbs on worker threads), the in-memory stores and a bearer provider, and
serves it at `/restact`. It binds loopback only. For development it makes an HS256 key when it starts and signs its
own token with [`jose`](https://github.com/panva/jose), so it needs no identity provider; the token stops working when
the process ends. In production you give `bearerProvider` your issuer and its key set (see
[Authentication outcomes](../packages/core/README.md#authentication-outcomes)). There is an Express version in
[`examples/express-node`](../examples/express-node/README.md), and the next sections work against either.

In another terminal, set the base URL and paste the token the server printed:

```sh
BASE=http://127.0.0.1:8787/restact
TOKEN=<the token the server printed>
```

Without a token a caller is anonymous. Anonymous callers can read but not deploy or write:

```sh
curl -sS -i -X PUT -H 'Content-Type: application/json' --data '{"a":1}' "$BASE/v1/anon/1"
```

```text
HTTP/1.1 401 Unauthorized
content-type: application/problem+json
www-authenticate: Bearer

{"type":"about:blank","title":"Unauthorized","status":401,"restact_code":"unauthorized"}
```

## Deploy a function

A route is `<object>:<verb>`. Here the object is `demo` and the verb is `greet`. A `function` is safe and cacheable
and is called with `GET`; the source is JavaScript with an `invoke` function that takes the input as a string:

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
```

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"function","capabilities":{"interfaces":["rest-act:plugin/compose","rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
```

`201` created it; deploying the same route again replaces it with `200`. You own the verb, because you deployed it.
The deploy parameters are listed in the core README under
[Deploy parameters](../packages/core/README.md#deploy-parameters).

## Call it

Pass the input in `?input=`:

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

```text
hello, world
```

An action, deployed with `kind=action`, is called with `POST` and takes its input from the body instead.

## Write an object

Objects live at `$BASE/v1/<path>`. A `PUT` creates one, and you become its owner:

```sh
curl -sS -i -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"title":"first note"}' "$BASE/v1/notes/1"
```

```text
HTTP/1.1 201 Created
content-type: application/json
etag: "5d3a66946de6607f4508f77297d9054cbc712d4f1a7ee1aeb0490de530837d73"
Content-Length: 22

{"title":"first note"}
```

Read it back. By default anyone may read an object and only its owner may write it, so this works without a token
too:

```sh
curl -sS "$BASE/v1/notes/1"
```

```text
{"title":"first note"}
```

## Set a policy

A policy names who may `read`, `write` and `delete` an object. You set it with a `$policy` member in a `PUT`, and
only the owner may. Restrict reading to the owner:

```sh
curl -sS -i -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"$policy":{"read":"owner"}}' "$BASE/v1/notes/1"
```

```text
HTTP/1.1 204 No Content
```

A `PUT` whose only member is `$policy` changes the policy and keeps the object's other members. An anonymous caller
now gets the answer for an object that is not there:

```sh
curl -sS -i "$BASE/v1/notes/1"
```

```text
HTTP/1.1 404 Not Found
content-type: application/problem+json
cache-control: private
vary: authorization
Content-Length: 82

{"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found"}
```

You still read it:

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/notes/1"
```

```text
{"title":"first note"}
```

The matchers (`public`, `owner`, `sub:<id>`, `role:<r>`, `group:<g>`, `scope:<s>` and `claim:<k>=<v>`) and the
defaults are in the core README under [The policy profile](../packages/core/README.md#the-policy-profile) and
[Setting a policy](../packages/core/README.md#setting-a-policy).

Stop the server with Ctrl-C.

## Mounting

This section is here and not in the core README because the choice of host comes up when you set a server up, and the
README is a list of rules, not a place to follow along.

`@restact/core` has no HTTP server in it. `core.fetch(request, host, target)` takes a standard `Request` and returns
a `Response`, so any host that gives you a `Request` can serve it. The Hono and Express packages are thin adapters
that do the same thing. The three arguments:

- `request` is the `Request`, unread.
- `host` is whatever your principal provider wants to look at. `bearerProvider` reads nothing from it, so `{}` is
  enough; an adapter passes the framework's context.
- `target` is the request-target as the server received it, or `null`. The core refuses a `.` or `..` segment and a
  `\` in the path, but URL parsing removes dot segments before a `Request` exists, so a server that has the raw
  target passes it, and one that only has a `Request` passes `null` and the core reads the `Request`'s own `url`.
  Deno and workerd hand over `url` as received, so `null` still catches those paths there. Bun normalizes the URL
  first, so with `null` the core serves the path as Bun normalized it. Node's `req.url` is the raw target, so Node
  passes it. [Dot segments](../packages/core/README.md#dot-segments) has the detail.

The snippets share one module. Put these files in a new directory, `examples/hono-node/mount`, which already has
the packages they import. The first file builds the core, the same one as in the example, and the runner is a
parameter because each host takes a different one:

```ts
// core.ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import type { Runner } from "@restact/runner";
import { SignJWT } from "jose";

// For local development only: a fresh key on every start, so a printed token dies with the process.
const key = crypto.getRandomValues(new Uint8Array(32));

export function makeCore(runner: Runner) {
  return createCore({
    basePath: "/restact",
    runner,
    ...memoryStore(),
    etagKey: crypto.getRandomValues(new Uint8Array(32)),
    principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
  });
}

export const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
```

Deno and Bun run the in-process runner from `@restact/runner`, which has no `node:` imports. Both servers bind
loopback. Start each in its own terminal from `examples/hono-node/mount`, after generating the runner files once with
`node ../../../packages/runner/scripts/ensure-gen.ts`.

### Deno

```ts
// deno.ts
import { createRunner } from "@restact/runner";
import { makeCore, token } from "./core.ts";

const core = makeCore(createRunner());
// Deno hands over the URL as received, so there is no separate target.
Deno.serve({ hostname: "127.0.0.1", port: 8789 }, (req) => core.fetch(req, {}, null));
console.log(`TOKEN=${token}`);
```

```sh
deno run --allow-net=127.0.0.1 --allow-read=../../../packages/runner/gen --allow-env=JCO_DEBUG deno.ts
```

### Bun

```ts
// bun.ts
import { createRunner } from "@restact/runner";
import { makeCore, token } from "./core.ts";

const core = makeCore(createRunner());
Bun.serve({ hostname: "127.0.0.1", port: 8790, fetch: (req) => core.fetch(req, {}, null) });
console.log(`TOKEN=${token}`);
```

```sh
bun bun.ts
```

### Node `http`

Node hands you an `IncomingMessage`, not a `Request`, so you convert it, and convert the `Response` back. This is the
smallest form that is correct for the core's purposes: it keeps repeated header lines, streams the body in, and passes
`req.url` as the target. It does not handle a client that aborts mid-body or HTTP/2; the Express adapter is the
maintained version of this code, and `@hono/node-server` another.

```ts
// node.ts
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createPool } from "@restact/runner/node";
import { makeCore, token } from "./core.ts";

const core = makeCore(createPool({ size: 2 }));

createServer(async (req, res) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headersDistinct))
    for (const v of value ?? []) headers.append(name, v);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const request = new Request(`http://${req.headers.host ?? "127.0.0.1"}${req.url}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    duplex: "half",
  } as RequestInit);
  const response = await core.fetch(request, req, req.url ?? null);
  res.writeHead(response.status, [...response.headers].flat());
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(8791, "127.0.0.1");
console.log(`TOKEN=${token}`);
```

```sh
node node.ts
```

The Node server uses the worker pool, as the example does. On Node 22 `node node.ts` strips the types itself.

### Calling each one

Each prints `TOKEN=...` when it is ready. Deno and Bun also log a warning that the in-process runner cannot preempt a
verb that never calls an import; run untrusted verbs on the Node pool. Set `BASE` to the server's port (8789 for
Deno, 8790 for Bun, 8791 for Node) and `TOKEN` to its token, then deploy and call the same function as above:

```sh
BASE=http://127.0.0.1:8789/restact   # Deno; the others differ only in the port
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

Deno and Bun printed this. The in-process runner has no `compose` import, so it is missing from the capabilities:

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"function","capabilities":{"interfaces":["rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
hello, world
```

Node `http` printed the same output as the Hono example, with `compose` listed:

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"function","capabilities":{"interfaces":["rest-act:plugin/compose","rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
hello, world
```

A `PUT` to an object through the Node server also answered `201` with the body it stored. Stop each server with
Ctrl-C.

## Where next

- [`packages/core`](../packages/core/README.md) is the reference for every rule the core applies.
- [`packages/runner`](../packages/runner/README.md) covers the runners and their limits.
- [`packages/store-sql`](../packages/store-sql/README.md) keeps data in SQL instead of memory.
- [`packages/hono`](../packages/hono/README.md) and [`packages/express`](../packages/express/README.md) cover their
  mount rules.
