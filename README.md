# restact-js

New here? [Getting started](docs/getting-started.md) takes you from a checkout to a deployed verb.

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

The [REST:ACT](https://github.com/stackumi/restact) core profile in TypeScript, as npm packages. None is on npm yet,
so the example runs from a checkout of this repository.

- [`@restact/runner`](packages/runner) loads the pinned `js_runner.wasm`, validates verb source and invokes it in
  process or on a Node worker pool.
- [`@restact/core`](packages/core) is the core profile as `fetch(Request)`: object data plane, deploy, discovery,
  invocation and composition.
- [`@restact/hono`](packages/hono) mounts a core in a Hono app and runs the conformance job.
- [`@restact/express`](packages/express) mounts a core in an Express 4 or 5 app on Node.
- [`@restact/store-sql`](packages/store-sql) keeps objects, verbs and artifacts in SQL, on SQLite, Postgres or
  Cloudflare D1. Durable Object SQL ([#161](https://github.com/stackumi/restact-js/issues/161)), MySQL
  ([#159](https://github.com/stackumi/restact-js/issues/159)) and Redis
  ([#160](https://github.com/stackumi/restact-js/issues/160)) are planned for after the first release.

## Status

Private and pre-release. Nothing is published on npm, and the packages have no stable public API yet.

What exists: the runner (Node in process and pool; Deno, Bun and workerd in process, each with a smoke test), the core
on any `ObjectStore`, `VerbStore` and principal provider (`memoryStore()` and a JWT bearer provider ship), with HTTP
verbs (`verb-http-handler`) when `createCore` gets `httpVerbs`, uploaded WebAssembly components when the runner has
`wasmVerbs` and `createCore` gets an `artifacts` store (deployed and invoked, including as HTTP verbs, in mode `0x03`), an MCP endpoint
(`mcp-facet`) when `createCore` gets `mcp`, a write-only secrets mount (`secrets-management`) when it gets `secrets`, the `Restact-Write-Scope` request field (`invocation-write-scope`, always advertised), which bounds the object writes of one verb invocation ([write scope](packages/core/README.md#write-scope)), the Hono and Express adapters, `@restact/store-sql` (objects, verbs and
artifacts in SQLite, Postgres and Cloudflare D1), and `pnpm conformance`, which runs restactd's
`restact-conformance` against the core in CI, once with `--profile core` and once for the HTTP Verbs checks.
The expected-red list is in [ADR 0008](docs/decisions/0008-conformance-ci.md).
While verbs are writable, each discovery entry carries `ownedByCaller` (token `verb-owned-by-caller`); the rule is in the
[core README](packages/core/README.md#ownedbycaller) and [ADR 0034](docs/decisions/0034-owned-by-caller-writers.md).

Preemption: a runner in process cannot end a long native builtin call, and on workerd its clock does not advance during
a run, so `createCore` throws unless the runner preempts (the Node pool does) or the host sets `trustedVerbs: true`,
for a writable and a read-only verb store alike. Run untrusted verbs on the Node pool. The Dynamic Workers driver for
hosted Cloudflare ([ADR 0026](docs/decisions/0026-dynamic-workers-executor.md),
[#314](https://github.com/stackumi/restact-js/issues/314)) is exported as `@restact/runner/workerd`; it reports
`preempts: false` until the hosted contract job passes, so a Worker still sets `trustedVerbs: true`
([runner README](packages/runner/README.md#hosted-cloudflare)).
