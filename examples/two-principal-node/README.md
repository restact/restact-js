# Two principals on the in-process runner

A core on `createRunner` from `@restact/runner/node` that is called directly with `core.fetch`, with no HTTP server.
Two callers, alice and bob, invoke the same verb. The walkthrough in [`src/example.ts`](src/example.ts) shows three
things:

- **Each caller sees only what its policy admits.** Both seed a note that only its owner may read. The operator deploys
  one verb that queries `notes/`, and the verb runs as the caller, so alice's answer holds her note and bob's holds his.
- **The verb's grants sit under the host's ceiling.** The core is built with `grants: { compose: "deny" }`, and
  discovery lists the verb with the `object` import and no `compose`.
- **The namespace owner decides which code runs under its objects.** Bob cannot deploy a verb under `notes/alice`
  (the answer is the one an object he may not read gets), alice can, and bob cannot replace the verb at root scope,
  where only the operator may deploy.

The in-process runner cannot stop a verb that spins, so the core sets `trustedVerbs: true`: every verb here is the
example's own. A host that takes verbs from callers uses the Node pool instead.

## Run

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-two-principal-node start
pnpm --filter @restact/example-two-principal-node test
```

## Output

```text
alice PUT  /v1/notes/alice
      201
bob   PUT  /v1/notes/bob
      201
ops   POST /v1/modules?verb=:mine&kind=function
      201  deployed :mine
alice GET  /v1/notes:mine
      200  ["notes/alice"]
bob   GET  /v1/notes:mine
      200  ["notes/bob"]
alice GET  /.well-known/restact
      200  :mine has host, object
bob   POST /v1/modules?verb=notes/alice:peek&kind=function
      409  object-binding: no object exists at /notes/alice; create it first
alice POST /v1/modules?verb=notes/alice:peek&kind=function
      201  deployed notes/alice:peek
bob   POST /v1/modules?verb=:mine&kind=function
      403  forbidden: a verb at root scope reaches every object; only an operator may define or replace one
```

The example signs its own tokens with a key made at start, so it needs no identity provider. See the
[core README](../../packages/core/README.md) for [object policy](../../packages/core/README.md#object-data-and-policy),
the [grant ceiling](../../packages/core/README.md#grant-ceiling) and [object binding](../../packages/core/README.md#object-binding).
