# restact-js

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";
import { restact } from "@restact/hono";

const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2 }),
  ...memoryStore(), // objects, verbs and artifacts, in memory
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one store
  principal: bearerProvider({
    issuer: "https://issuer.example",
    audience: "restact",
    algorithms: ["ES256"],
    jwksUrl: new URL("https://issuer.example/jwks.json"),
  }),
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787 }); // GET http://localhost:8787/restact/.well-known/restact
```

The [REST:ACT](https://github.com/stackumi/restact) core profile in TypeScript, as npm packages. None is on npm yet,
so the example runs from a checkout of this repository.

- [`@restact/runner`](packages/runner) loads the pinned `js_runner.wasm`, validates verb source and invokes it in
  process or on a Node worker pool.
- [`@restact/core`](packages/core) is the core profile as `fetch(Request)`: object data plane, deploy, discovery,
  invocation and composition.
- [`@restact/hono`](packages/hono) mounts a core in a Hono app and runs the conformance job.
- [`@restact/express`](packages/express) mounts a core in an Express 4 or 5 app on Node.

## Status

Private and pre-release. Nothing is published on npm, and the packages have no stable public API yet.

What exists: the runner (Node in process and pool; Deno, Bun and workerd in process, each with a smoke test), the
core on any `ObjectStore`, `VerbStore` and principal provider (`memoryStore()` and a JWT bearer provider ship), with
HTTP verbs (`verb-http-handler`) when `createCore` gets `httpVerbs`, uploaded WebAssembly components when the runner
has `wasmVerbs` and `createCore` gets an `artifacts` store (deployed and invoked, never as HTTP verbs), the Hono and Express adapters, and
`pnpm conformance`, which runs restactd's `restact-conformance --profile core` against the core in CI. The
expected-red list is in [ADR 0008](docs/decisions/0008-conformance-ci.md).

Preemption: a runner in process cannot interrupt a verb that never calls an import, and `createCore` logs a warning
when the verb store is writable and the runner does not preempt. Run untrusted verbs on the Node pool.

What is not there yet:

- Composition in process. A verb composes only on the Node pool, on any store. In process, a verb that declares `calls`
  is refused, because the runner's imports cannot be async there until JSPI (#15). An async store changes nothing:
  see [ADR 0010](docs/decisions/0010-composition.md).
- Object imports beyond reads and writes of one property: `shape`, `shapeAt`, `query`, `getBytes` and `getBytesAt` are
  not supplied, no `object-*` token is advertised, and an HTTP verb cannot write objects. In process, the imports that
  read and write need a `sync` store. See [ADR 0013](docs/decisions/0013-object-imports.md).
- Serving behind a proxy that strips the base path (#37) and discovery and links under a base path per the spec (#26).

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
