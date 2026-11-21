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
});

const app = new Hono();
app.all("/restact/*", restact(core));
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
BASE=http://localhost:8787/restact
TOKEN=<the token the server printed>
```

Deploy a JavaScript function. A route is `<object>:<verb>`; here the object is `demo` and the verb `greet`:

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
```

```json
{
  "route": "demo:greet",
  "verb": {
    "name": "greet",
    "kind": "function",
    "capabilities": {
      "interfaces": ["rest-act:plugin/compose", "rest-act:plugin/host", "rest-act:plugin/object"]
    }
  },
  "owner": "dev-user"
}
```

That answers `201`. Call it with `?input=`. A function is a `GET`, and its input arrives as a string:

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

```text
hello, world
```

Write an object and read it back:

```sh
curl -sS -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"title":"first note"}' "$BASE/v1/notes/1"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/notes/1"
```

```json
{ "title": "first note" }
```

The `PUT` answers `201` and the `GET` `200`, each with the stored body. The discovery document, which lists what the
server supports and the verbs you may call, is at `$BASE/.well-known/restact`. A route with a `{id}` wildcard needs
`curl -g` or `%7Bid%7D`, or curl reads the braces as a glob.
