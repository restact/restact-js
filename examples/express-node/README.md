# Run REST:ACT in Express

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

This [Express server](src/server.ts) mounts REST:ACT under `/restact`. It uses Node
worker threads for uploaded code and an in-memory store. Everything runs locally.

## Run

You’ll need Node 22.18+, pnpm 12, curl and [a local checkout](../../README.md#try-it).
Run these commands from the repository root. If you’ve already built the checkout,
run just the last one.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-express-node start
```

Paste the printed `TOKEN=...` line into a second terminal and press Enter. Express
uses port **8788**. Send a discovery request to check that Express is routing requests to REST:ACT.

```sh
BASE=http://127.0.0.1:8788/restact
curl -sS "$BASE/.well-known/restact"
```

You should see a `service` object and an empty `verbs` list. Keep this `BASE` and
[create the club’s game shelf](../../README.md#create-the-shelf). Once you’ve added
the filter, try it with four players on the Express port.

```sh
curl -sS "$BASE/act/shelf:fits?input=4"
```

```json
["Kites", "Red Moon"]
```

## Where the middleware goes

```ts
const app = express();
app.use("/restact", restact(core));
app.listen(8788, "127.0.0.1");
```

If you add `app.use(express.json())`, put it after the REST:ACT mount. Otherwise
discovery can still work while the first PUT fails because Express already consumed
the body. The [adapter guide](../../packages/express/README.md#request-bodies) covers
apps that need to run a parser earlier.

The token grants operator access to `dev-user` and expires after one hour. Ctrl-C
discards it and all your changes. To keep them, [configure a real issuer](../../docs/mounting.md#build-the-core)
and [switch to SQLite](../../packages/store-sql/README.md#sqlite) or another durable store.
