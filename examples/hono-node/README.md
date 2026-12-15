# Run REST:ACT in Hono

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

The [whole server](src/server.ts) fits in one file. It listens on loopback, signs a local
token and keeps everything in memory. You can try uploading a verb without setting up a
database or an identity provider.

## Run

You’ll need Node 22.18+, pnpm 12, curl and [a local checkout](../../README.md#try-it).
Run these commands from the repository root. If you’ve already built the checkout,
run just the last one.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

Copy the printed `TOKEN=...` line into a second terminal and press Enter. Then check
what the server offers.

```sh
BASE=http://127.0.0.1:8787/restact
curl -sS "$BASE/.well-known/restact"
```

Look for `service.features` and an empty `verbs` list. [Create a shelf and give it a
filter](../../README.md#create-the-shelf), then repeat the discovery request. You’ll
see `shelf:fits` in the list. The server learned a new route without restarting Hono.

## How the mount works

```ts
const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" });
```

The wildcard sends every method under `/restact` to the core. The core knows that
prefix as its `basePath`, so discovery lives at `/restact/.well-known/restact`.
Try adding `app.get("/", (c) => c.text("Club home"))` before `serve`. Your page and
the verbs now share an origin.

Ctrl-C clears the demo store. The token expires after one hour or on restart.
It grants operator access to `dev-user`, so keep it local. When adapting this example,
[use your own issuer](../../docs/mounting.md#build-the-core) and check
[how Hono middleware handles headers](../../packages/hono/README.md#mount-rule).
