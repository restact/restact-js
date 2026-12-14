# Getting started

This guide takes you from a checkout to a running REST:ACT endpoint: mount the core, create an object, deploy a function, call it,
write an object and restrict who can read it. Every command below was run against the example server, and the output
shown is what it printed. Response headers such as `Date` are left out, and a token or an `ETag` differs on every
run.

None of the packages is on npm yet, so everything runs from a checkout of this repository. You need Node 22.18 or
later, pnpm 12 (`mise install` reads the versions from `mise.toml`) and `curl`.

## Install and start the server

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

```text
$ node ../../packages/runner/scripts/ensure-gen.ts && node src/server.ts
listening on http://127.0.0.1:8787/restact
TOKEN=<a JWT, signed with a key made for this run>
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
vary: authorization
www-authenticate: Bearer
Content-Length: 88

{"type":"about:blank","title":"Unauthorized","status":401,"restact_code":"unauthorized"}
```

## Create the object

A verb binds to an object, so the object has to exist before the verb is deployed. A core with a principal provider
enforces this by default (see [Object binding](../packages/core/README.md#object-binding)). Create `demo`, an empty object you own:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{}' "$BASE/v1/demo"
```

```text
201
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
Without the `demo` object the deploy is `409` `object-binding`.
The deploy parameters are listed in the core README under
[Deploy parameters](../packages/core/README.md#deploy-parameters). To describe the verb's input and output for callers
and agents, declare them as JSON Schema with `input_schema` and `output_schema` ([Verb schemas](../packages/core/README.md#verb-schemas)).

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

The core does not serve a policy back: reading an object's policy is an optional feature it does not offer.

Stop the server with Ctrl-C.

## Mounting

`@restact/core` has no HTTP server in it. `core.fetch(request, host, target)` takes a standard `Request` and returns
a `Response`, so any host that gives you a `Request` can serve it. The Hono and Express packages are thin adapters
that do the same thing. The three arguments:

- `request` is the `Request`, unread.
- `host` is whatever your principal provider wants to look at. `bearerProvider` reads nothing from it, so `{}` is
  enough; an adapter passes the framework's context.
- `target` is the request-target as the server received it, or `null` when you have only the `Request`. The core
  refuses a path with a `.` or `..` segment, and URL parsing removes those before a `Request` exists, so pass the raw
  target when you have it. Node does (`req.url`); Deno and Bun pass `null`. Deno hands the core the URL as received,
  so the check still works there; Bun normalizes the URL first, so the core serves the path as Bun normalized it.
  [Dot segments](../packages/core/README.md#dot-segments) says what each runtime hands over.

The snippets share one module. Put these files in a new directory, `examples/hono-node/mount`, which already has
the packages they import. The first file builds the core, the same one as in the example, and the runner and
`trustedVerbs` are parameters because each host takes a different pair:

```ts
// core.ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { SignJWT } from "jose";

// For local development only: a fresh key on every start, so a printed token dies with the process.
const key = crypto.getRandomValues(new Uint8Array(32));

export function makeCore(
  runner: Parameters<typeof createCore>[0]["runner"],
  options: { trustedVerbs?: boolean } = {},
) {
  return createCore({
    basePath: "/restact",
    runner,
    // Says every verb the store can return is your own code. createCore requires it for a runner that cannot always
    // stop a verb at its deadline.
    trustedVerbs: options.trustedVerbs ?? false,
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

Deno and Bun use the in-process runner from `@restact/runner`, which has no `node:` imports. On those runtimes
it cannot always stop a verb at its deadline (see [Runtimes](../README.md#runtimes)), so they pass `trustedVerbs: true`. For
verbs you do not control, `createPool` from `@restact/runner/node` preempts there too; on Deno it needs `--allow-run`. These servers bind loopback, and only the holder of the printed token can deploy, so every verb
is yours. Start each in its own terminal from `examples/hono-node/mount`, after `pnpm build` at the root.

### Deno

```ts
// deno.ts
import { createRunner } from "@restact/runner";
import { makeCore, token } from "./core.ts";

const core = makeCore(createRunner(), { trustedVerbs: true });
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

const core = makeCore(createRunner(), { trustedVerbs: true });
Bun.serve({ hostname: "127.0.0.1", port: 8790, fetch: (req) => core.fetch(req, {}, null) });
console.log(`TOKEN=${token}`);
```

```sh
bun bun.ts
```

### Node `http`

Node hands you an `IncomingMessage`, not a `Request`, so you convert it, and convert the `Response` back. This form
keeps repeated header lines, streams the body in, passes `req.url` as the target and answers `400` for a request
Fetch cannot represent. It differs from the Express adapter in these ways:

- `TRACE` gets `400` here, where Express answers `405`.
- The response is buffered, not piped.
- The scheme is always `http`. Behind `https.createServer` it must come from `req.socket.encrypted`, or the core's
  cross-site check sees the wrong origin.
- There is no HTTP/2.

For production use the [Express adapter](../packages/express/README.md).

```ts
// node.ts
import { createServer } from "node:http";
import { problem } from "@restact/core";
import { createPool } from "@restact/runner/node";
import { makeCore, token } from "./core.ts";

const core = makeCore(createPool({ size: 2 }));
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

The Node server uses the worker pool, as the example does. On Node 22 `node node.ts` strips the types itself.

### Calling each one

Each prints `TOKEN=...` when it is ready. Trusting the code does not bound the input: on Deno and Bun a verb given a
large input can still hold the thread past its deadline and block every other request
([Trusted verbs](../packages/core/README.md#trusted-verbs)). The Node server's pool ends such a call at the deadline. Set
`BASE` to the server's port (8789 for Deno, 8790 for Bun, 8791 for Node) and `TOKEN` to its token, then deploy and
call the same function as above:

```sh
BASE=http://127.0.0.1:8789/restact   # Deno; the others differ only in the port
curl -sS -o /dev/null -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{}' "$BASE/v1/demo"
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

Deno and Bun printed this:

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"function","capabilities":{"interfaces":["rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
hello, world
```

Node `http` printed the same, except that its `capabilities` also list `rest-act:plugin/compose`: on the Node worker
pool a verb can call other verbs, and in process it cannot (see [Composition](../packages/core/README.md#composition)).
Stop each server with Ctrl-C.

## When the first call fails

Start the example server again if you stopped it. With a bearer provider configured, the secure defaults are on, and a first run can meet four of them. Each of the first
three answers with a `detail` that names the fix; the fourth is thrown by `createCore` before the server starts.

| What you see                                                                                                  | Cause                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `409` `object-binding`, "no object exists at /demo; create it first with PUT /restact/v1/demo"                | The verb binds to an object that does not exist yet. A caller who may not read the object gets the same answer.                                                                                                                                  | `PUT $BASE/v1/demo` with `{}`, then deploy again. See [Create the object](#create-the-object).                                                                                                                                                    |
| `403` `forbidden`, "a verb at root scope reaches every object, so only an operator may define or replace one" | The route has no object (`:ping`) or starts with `{id}`, and the caller is not the operator.                                                                                                                                                     | Deploy under an object path such as `demo:ping`, or have the host's `operator` function accept this caller. A route that starts with `{id}` needs an object path even for the operator, since strict binding answers it `409`.                    |
| `403` `forbidden`, "the request's host is not in this server's hosts list"                                    | The request reached the server through a name that is not in `hosts`. The default is `localhost`, `127.0.0.1` and `[::1]`. A LAN address, a container name or a tunnel is outside it.                                                            | Add the name clients use to `hosts` in `createCore`, or call the server by `localhost`. See [Host allowlist](../packages/core/README.md#host-allowlist).                                                                                          |
| `TypeError` from `createCore`: "the runner cannot preempt a running verb"                                     | The runner cannot always stop a verb that outruns its deadline, and `trustedVerbs` is not `true`. An in-process runner stops a JavaScript loop but not every native builtin call, and `createRunner` reports `preempts: false` on every runtime. | Use the pool (`createPool` from `@restact/runner/node`; on Deno it needs `--allow-run`). With the in-process runner or another runner, set `trustedVerbs: true` only when every verb the store can return is your own. See [Mounting](#mounting). |

Against the example server, with the printed token, the first and third rows reproduce as shown. The `409` is a deploy
to an object that was not created:

```sh
curl -sS -i -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return input; }' "$BASE/v1/modules?verb=nope:greet&kind=function"
```

```text
HTTP/1.1 409 Conflict
cache-control: private
content-type: application/problem+json
vary: authorization
Content-Length: 172

{"type":"about:blank","title":"object-binding","status":409,"restact_code":"object-binding","detail":"no object exists at /nope; create it first with PUT /restact/v1/nope"}
```

The `403` for the host comes from any name outside `hosts`; `curl` sends the `Host` you give it:

```sh
curl -sS -i -H 'Host: 192.168.1.5' "$BASE/.well-known/restact"
```

```text
HTTP/1.1 403 Forbidden
content-type: application/problem+json
Content-Length: 207

{"type":"about:blank","title":"Forbidden","status":403,"restact_code":"forbidden","detail":"the request's host is not in this server's hosts list; add the name clients use to the hosts option of createCore"}
```

The root-scope `403` does not reproduce against this server: its `operator` function admits `dev-user`, the subject
of the only token it prints, and an anonymous caller is refused `401` before the scope is checked. The
[two-principal example](../examples/two-principal-node/README.md) shows it for a second caller. The `TypeError` needs
a runner that does not preempt, which the pool on Node is not; the [Mounting](#mounting) section has the setup for Deno
and Bun.

## Where next

- [Authoring JavaScript verbs](authoring-verbs.md) lists the globals a verb can call, its errors and its limits.
  [Editor types for JavaScript verbs](../packages/core/README.md#editor-types-for-javascript-verbs) gives a `tsconfig.json` and the
  `restact.d.ts` that matches the pinned runner.
- [`packages/core`](../packages/core/README.md) is the reference for every rule the core applies.
- [`packages/runner`](../packages/runner/README.md) covers the runners and their limits.
- [`packages/store-sql`](../packages/store-sql/README.md) keeps data in SQL instead of memory.
- [`packages/hono`](../packages/hono/README.md) and [`packages/express`](../packages/express/README.md) cover their
  mount rules.
