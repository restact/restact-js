# Hono on Node

A Hono app that serves a REST:ACT endpoint at `/restact`, with verbs running on the Node worker pool and objects,
verbs and artifacts held in memory. The whole server is [`src/server.ts`](src/server.ts); the lines that add the
endpoint to an existing app are `createCore` and the one that mounts it:

```ts
const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2 }),
  ...memoryStore(),
  etagKey: crypto.getRandomValues(new Uint8Array(32)),
  principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
  operator: (principal) => principal.sub === "dev-user", // may deploy at root scope, such as `:ping`
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" });
```

## Run

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

The server listens on port 8787 and prints a bearer token. The example signs its own token, so it needs no identity
provider: it makes an HS256 key when it starts, and the token stops working when the process ends. Without a token a
caller is anonymous and may read but not deploy or write. In production, give `bearerProvider` your issuer and its
key set instead (see the [core README](../../packages/core/README.md)).

## Try it

In another terminal, set the base URL and paste the printed token:

```sh
BASE=http://127.0.0.1:8787/restact
TOKEN=<the token the server printed>
```

A verb binds to an object, so the object has to exist before the verb is deployed. A core with a principal provider
enforces this by default (see [Object binding](../../packages/core/README.md#object-binding)). Create `demo`, an empty object you own:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{}' "$BASE/v1/demo"
```

```text
201
```

Deploy a JavaScript function. A route is `<object>:<verb>`; here the object is `demo` and the verb `greet`:

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
```

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"function","capabilities":{"interfaces":["rest-act:plugin/compose","rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
```

Without the `demo` object the deploy is `409` `object-binding`. Call the verb with `?input=`. A function is a `GET`, and
its input arrives as a string:

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

```text
hello, world
```

A verb with no object, at root scope, reaches every object, so only an operator may deploy one. The server's
`operator` function admits `dev-user`, the subject of the printed token:

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke() { return "pong"; }' "$BASE/v1/modules?verb=:ping&kind=function"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/notes/1:ping"
```

```text
{"route":":ping","verb":{"name":"ping","kind":"function","capabilities":{"interfaces":["rest-act:plugin/compose","rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user"}
pong
```

Write an object and read it back. The `PUT` prints only its status:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"title":"first note"}' "$BASE/v1/notes/1"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/notes/1"
```

```text
201
{"title":"first note"}
```

The discovery document, which lists what the server supports and the verbs you may call, is at
`$BASE/.well-known/restact`.
