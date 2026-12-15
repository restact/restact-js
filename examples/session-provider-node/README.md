# A provider for cookie sessions

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

The [mounting guide](../../docs/mounting.md#cookie-sessions) shows the provider in
[src/session-provider.ts](src/session-provider.ts) and the starter in [src/restact.ts](src/restact.ts).
This example keeps both under test, so the guide and the code cannot drift apart.

The provider reads the `sid` cookie. No cookie is the anonymous caller, a cookie the
app’s lookup does not know is refused with `401`, a request that carries `sid` more than once
is refused with `401`, and a known session becomes a principal with its roles and a `tenant` claim.

## Run

The tests call `core.fetch` directly, so you won’t need a listening server. [Clone the repository](../../README.md#try-it),
then run these commands from its root with Node 22.18+ and pnpm 12.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-session-provider-node test
```

The example has no start script. If you import `src/restact.ts` outside the tests, set
`ETAG_KEY` (at least 32 bytes) and `PAIRWISE_KEY` (base64 of at least 32 bytes) first. Without `PAIRWISE_KEY`
`createCore` throws; without `ETAG_KEY` it warns and uses a random key.

`test/docs.test.ts` fails when the provider block or the starter’s commented options in
[docs/mounting.md](../../docs/mounting.md#build-the-core) differ from the files here. CI runs it in the lint job on every pull request, docs-only ones included.
