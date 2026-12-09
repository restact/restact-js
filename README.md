# restact-js

New here? [Getting started](docs/getting-started.md) takes you from a checkout to a deployed verb.
Writing a verb? [Authoring JavaScript verbs](docs/authoring-verbs.md) lists what a script can call.

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";
import { restact } from "@restact/hono";
import { SignJWT } from "jose";

// A fresh key on every start, so a printed token stops working when the process ends.
const key = crypto.getRandomValues(new Uint8Array(32));

const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2 }),
  ...memoryStore(), // objects, verbs and artifacts, in memory
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one store
  principal: bearerProvider({ issuer: "local", audience: "restact", algorithms: ["HS256"], key }),
  operator: (principal) => principal.sub === "dev-user", // the only subject that may deploy at root scope
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787 });

const token = await new SignJWT()
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("local")
  .setAudience("restact")
  .setSubject("dev-user")
  .setExpirationTime("1h")
  .sign(key);
console.log(
  `curl -H 'Authorization: Bearer ${token}' http://localhost:8787/restact/.well-known/restact`,
);
```

`basePath` is the prefix the core routes on. Behind a proxy that removes the prefix, set `basePath: ""` and
`publicBasePath: "/restact"`: the core routes the stripped path and writes the public prefix into the URI references
it emits. Behind a proxy that rewrites `Host` or ends TLS, also set `publicOrigin` to the public scheme and authority.
See the [core README](packages/core/README.md#base-path).

A verb binds to an object that exists, so create the object, then deploy and call the verb (`$TOKEN` is the token the
example signs, and `$BASE` is `http://localhost:8787/restact`):

```sh
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data '{}' "$BASE/v1/demo"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return "hello, " + input; }' "$BASE/v1/modules?verb=demo:greet&kind=function"
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world" # hello, world
```

Object binding is on by default when a provider is configured; [Object binding](packages/core/README.md#object-binding)
has the rules, and [Getting started](docs/getting-started.md) walks through the rest.

The example signs its own token with [`jose`](https://github.com/panva/jose), so it runs without an identity
provider. In production, give `bearerProvider` your issuer and its key set instead of a key, and drop the signing:

```ts
bearerProvider({
  issuer: "https://issuer.example",
  audience: "restact",
  algorithms: ["ES256"],
  jwksUrl: new URL("https://issuer.example/jwks.json"),
});
```

The [REST:ACT](https://github.com/restact/restact) core profile in TypeScript, as npm packages. None is on npm yet,
so the example runs from a checkout of this repository.

- [`@restact/runner`](packages/runner) loads the pinned `js_runner.wasm`, validates verb source and invokes it in
  process or on a Node worker pool.
- [`@restact/core`](packages/core) is the core profile as `fetch(Request)`: object data plane, deploy, discovery,
  invocation and composition.
- [`@restact/hono`](packages/hono) mounts a core in a Hono app and runs the conformance job.
- [`@restact/express`](packages/express) mounts a core in an Express 4 or 5 app on Node.
- [`@restact/store-sql`](packages/store-sql) keeps objects, verbs and artifacts in SQL, on SQLite, Postgres or
  Cloudflare D1. Durable Object SQL ([#161](https://github.com/restact/restact-js/issues/161)), MySQL
  ([#159](https://github.com/restact/restact-js/issues/159)) and Redis
  ([#160](https://github.com/restact/restact-js/issues/160)) are planned for after the first release.

[`examples/two-principal-node`](examples/two-principal-node) runs a core on the Node pool with two callers, one verb
and the data each caller's policies admit (a public note reaches both, but only its owner may bind a verb under it).

## Status

Private and pre-release. Nothing is published on npm, and the packages have no stable public API yet.

What exists: the runner (Node in process and pool; Deno, Bun and workerd in process, each with a smoke test), the core
on any `ObjectStore`, `VerbStore` and principal provider (`memoryStore()` and a JWT bearer provider ship), with HTTP
verbs (`verb-http-handler`) when `createCore` gets `httpVerbs`, uploaded WebAssembly components when the runner has
`wasmVerbs` and `createCore` gets an `artifacts` store (deployed and invoked, including as HTTP verbs, in mode `0x03`), an MCP endpoint
(`mcp-facet`) when `createCore` gets `mcp`, a write-only secrets mount (`secrets-management`) when it gets `secrets`, active properties (accessor verbs that serve an object path) when it gets `accessors` ([ADR 0039](docs/decisions/0039-active-properties.md)), the `Restact-Write-Scope` request field (`invocation-write-scope`, always advertised), which bounds the object writes of one verb invocation ([write scope](packages/core/README.md#write-scope)), the Hono and Express adapters, `@restact/store-sql` (objects, verbs and
artifacts in SQLite, Postgres and Cloudflare D1), and `pnpm conformance`, which runs restactd's
`restact-conformance` against the core in CI, in three passes: `--profile core`, the HTTP Verbs checks, and the accessor checks ([ADR 0039](docs/decisions/0039-active-properties.md)).
The expected-red list is in [ADR 0008](docs/decisions/0008-conformance-ci.md).
While verbs are writable, each discovery entry carries `ownedByCaller` (token `verb-owned-by-caller`); the rule is in the
[core README](packages/core/README.md#ownedbycaller) and [ADR 0034](docs/decisions/0034-owned-by-caller-writers.md).

Preemption: a runner in process cannot end a long native builtin call, and on workerd its clock does not advance during
a run, so `createCore` throws unless the runner preempts (the Node pool does) or the host sets `trustedVerbs: true`,
for a writable and a read-only verb store alike. Run untrusted verbs on the Node pool. The Dynamic Workers driver for
hosted Cloudflare ([ADR 0026](docs/decisions/0026-dynamic-workers-executor.md),
[#314](https://github.com/restact/restact-js/issues/314)) is exported as `@restact/runner/workerd`; it reports
`preempts: false` until the hosted contract job passes, so a Worker still sets `trustedVerbs: true`
([runner README](packages/runner/README.md#hosted-cloudflare)). See
[ADR 0019](docs/decisions/0019-trusted-verbs.md).

What is not there yet:

- Composition in process. A verb composes only on a driver that ends a tree at its deadline: the pool on Node,
  the process executor, Dynamic Workers on hosted Cloudflare, and a driver that preempts on Deno and Bun (ADR 0023). The
  Node pool ships today; the others land with #247, #314 and #263. The in-process driver, which runs trusted verbs only, does not compose on any
  runtime or store, and a deploy there that declares `calls` is refused: see
  [ADR 0010](docs/decisions/0010-composition.md) and its amendment of 2026-11-29.
- The object imports `getBytes` and `getBytesAt` answer none. `query` is supplied where the object store has `scan` (`memoryStore()` and `@restact/store-sql` do) and `verb-object-query` is advertised there; see [ADR 0031](docs/decisions/0031-verb-object-query.md).
  `setSubject` and `setSubjectAt` are supplied only with the core's `identity` option
  ([caller identity](packages/core/README.md#caller-identity)) and the full object tier; the read tier binds both to
  `forbidden`. In process, where the engine has JSPI (Node 24 and later, Deno, Bun, workerd), a verb reads and writes over any ObjectStore; on
  the synchronous build (Node 22, or `asyncImports: false`) it reads objects only from a `sync` ObjectStore. Writes (`set`, `setAt`, `setAtIf`,
  `remove`, `removeAt`),
  `shape` and the `object-data-access`, `object-cas` and `object-remove` tokens need
  the full tier: a writable store with `children` and, on the synchronous build, a `sync` VerbStore. Without it a verb has the read
  tier, and every write is `forbidden`. See the [grant ceiling](packages/core/README.md#grant-ceiling) and
  [ADR 0025](docs/decisions/0025-effective-grants.md).

Design records are in [docs/decisions](docs/decisions/README.md).

## Develop

The toolchain is pinned in `mise.toml` (Node 22.23.4, pnpm 12.15.0). From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

`pnpm conformance` runs restactd's conformance binary against the core; see
[packages/hono/README.md](packages/hono/README.md).

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and [SECURITY.md](SECURITY.md) to report a
vulnerability.

## Licence

[Apache-2.0](LICENSE).
