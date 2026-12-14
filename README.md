# restact-js

restact-js is a TypeScript implementation of a [REST:ACT](https://github.com/restact/restact) server. REST:ACT lets a
client upload a small program, called a verb, to a path in the server's object tree, and lets clients call it with an
ordinary HTTP request: `GET` for a function, which has no side effects, and `POST` for an action, which may change
data. restact-js gives you a core that you mount in a Hono or Express app, and it runs each verb in a sandboxed
JavaScript runner, by default with the caller's permissions, under a deadline and a memory limit.

None of the packages is on npm yet, so the examples run from a checkout of this repository. You need Node 22.18 or
later, pnpm 12 and `curl`; `mise install` reads the pinned versions from `mise.toml`.

## Try it

Build the packages and start the example server:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

It listens on `http://127.0.0.1:8787/restact` and prints a bearer token. In another terminal, create an object, deploy
a function on it and call the function:

```sh
BASE=http://127.0.0.1:8787/restact
TOKEN=<the token the server printed>
curl -sS -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{}' "$BASE/v1/demo"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/javascript' --data 'function invoke(input) { return "hello, " + input; }' \
  "$BASE/v1/modules?verb=demo:greet&kind=function"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/v1/demo:greet?input=world"
```

```text
201
201
hello, world
```

Each `201` says the object or the verb was created. Any other status comes with a JSON body that says what went wrong,
and [When the first call fails](docs/getting-started.md#when-the-first-call-fails) lists the usual ones.

The verb is the JavaScript in the second request: an `invoke` function that takes the input as a string and returns
the output. The route `demo:greet` names the verb `greet` on the object `demo`. A verb is deployed on an object that
exists, so the first request creates `demo`.

## Add it to your app

The example server is [`examples/hono-node/src/server.ts`](examples/hono-node/src/server.ts). It signs its own token so
that it runs without an identity provider. With your own issuer, the lines that add REST:ACT to a Hono app are these:

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { restact } from "@restact/hono";
import { createPool } from "@restact/runner/node";

const core = createCore({
  basePath: "/restact",
  runner: createPool({ size: 2 }), // runs verbs on Node worker threads
  ...memoryStore(), // objects, verbs and compiled artifacts, in memory
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, the same on every instance that serves one store
  principal: bearerProvider({
    issuer: "https://issuer.example",
    audience: "restact",
    algorithms: ["ES256"],
    jwksUrl: new URL("https://issuer.example/jwks.json"),
  }),
  operator: (principal) => principal.sub === "ops@example.com", // may deploy a verb that reaches every object
});

const app = new Hono();
app.all("/restact/*", restact(core));
serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" });
```

Without `etagKey` the core logs a warning and its entity tags change when the process restarts.

`core.fetch` takes a standard `Request` and returns a `Response`, so the core runs wherever you can get a `Request`.
[`@restact/express`](packages/express/README.md) mounts it in Express, and
[Mounting](docs/getting-started.md#mounting) shows Deno, Bun and Node's own `http` module. Every `createCore` option
is in the [core README](packages/core/README.md#creating-a-core).

## Where to go next

- [Getting started](docs/getting-started.md) walks through objects, policies, verbs and the errors a first run can
  meet.
- [Authoring JavaScript verbs](docs/authoring-verbs.md) lists what a verb's script can call, its errors and its limits.
- [`examples/two-principal-node`](examples/two-principal-node) runs a core with two callers and shows which data each
  caller's policies admit. [`examples/express-node`](examples/express-node/README.md) is the Express version of the
  example server.
- The package READMEs are the reference:
  - [`@restact/core`](packages/core/README.md) is the server as a function from `Request` to `Response`: the object
    data plane, deploy, discovery, invocation and composition, and every rule they apply.
  - [`@restact/runner`](packages/runner/README.md) checks verb source and runs it, in process or on a pool of Node
    worker threads.
  - [`@restact/hono`](packages/hono/README.md) and [`@restact/express`](packages/express/README.md) mount a core in
    Hono or Express.
  - [`@restact/store-sql`](packages/store-sql/README.md) keeps objects, verbs and artifacts in SQLite, Postgres or
    Cloudflare D1 instead of memory.
- [Design records](docs/decisions/README.md) explain why the code works the way it does.

## Runtimes

The core runs on Node, Deno, Bun and workerd. What a verb can do depends on the runner you give it:

- Untrusted-code preemption: the runner ends a verb at its deadline whatever the verb is doing. Without it,
  `createCore` throws unless you pass `trustedVerbs: true`, which says that every verb the store can return is your
  own code ([Trusted verbs](packages/core/README.md#trusted-verbs)).
- Composition: a verb can call other verbs ([Composition](packages/core/README.md#composition)).
- Async stores: a verb can read and write objects in a store that answers with promises, such as Postgres or D1
  through `@restact/store-sql` ([Grant ceiling](packages/core/README.md#grant-ceiling)).

| Runtime | Driver                                                 | Untrusted-code preemption | Composition | Async stores              |
| ------- | ------------------------------------------------------ | ------------------------- | ----------- | ------------------------- |
| Node    | `createPool` from `@restact/runner/node`               | yes                       | yes         | yes                       |
| Node    | `createRunner` from `@restact/runner/node`, in process | no [^in-process]          | no          | Node 24 and later [^sync] |
| Deno    | `createPool` from `@restact/runner/node` [^pool]       | yes                       | no [^pool]  | yes                       |
| Deno    | `createRunner` from `@restact/runner`, in process      | no [^in-process]          | no          | yes                       |
| Bun     | `createPool` from `@restact/runner/node` [^pool]       | yes                       | no [^pool]  | yes                       |
| Bun     | `createRunner` from `@restact/runner`, in process      | no [^in-process]          | no          | yes                       |
| workerd | `createRunner` from `@restact/runner`, in process      | no [^workerd]             | no          | yes                       |
| workerd | `createWorkerdDriver` from `@restact/runner/workerd`   | no [^driver]              | no          | yes                       |

[^in-process]: In process, the deadline ends a JavaScript loop, but a few native builtins do not check it, and a long call into one runs past the deadline and holds the thread.

[^sync]: Node 22 lacks the WebAssembly feature the runner needs to wait on a promise, so the runner uses a synchronous build there. A verb on it reads objects only from a store that answers synchronously, such as `memoryStore()` or SQLite, and writes objects only when the verb store answers synchronously too.

[^pool]: On Deno and Bun each pool slot is a child process that is killed at the deadline, so a Deno host needs `--allow-run` for its own binary, and a slot is a whole process, so lower `maxWorkers` (default 9) on a small host. The engine needs JSPI (Bun 1.4 or later, or a Deno with JSPI on by default); without it `createPool` throws at construction. The core advertises composition on the Node pool only, by a maintainer ruling, so a verb cannot compose there; [#614](https://github.com/restact/restact-js/issues/614) tracks the ruling for Deno and Bun. See [the pool on Deno and Bun](packages/runner/README.md#the-pool-on-deno-and-bun).

[^workerd]: workerd's clock does not advance while a verb runs synchronously, so the deadline does not fire. The platform's CPU limit ends a runaway verb instead, and the caller gets no `504`.

[^driver]: The Dynamic Workers driver runs verbs in Workers apart from yours, on Cloudflare. In this version it reports that it cannot preempt, so `createCore` needs `trustedVerbs: true`. The [runner README](packages/runner/README.md#hosted-cloudflare) shows how to deploy it.

The [runner README](packages/runner/README.md#runtime-matrix) has the limits each driver applies and how CI tests it.

## Status

Private and pre-release. Nothing is published on npm, and the packages have no stable public API yet.

What works today:

- The part of REST:ACT every server implements, which the specification calls the core profile: objects and their
  policies, deploying and calling verbs, and the discovery document. It works over any object store and verb store, and
  any principal provider, the function that tells the core who the caller is. `memoryStore()` and a JWT bearer
  provider ship with the core, and [`@restact/store-sql`](packages/store-sql/README.md) adds SQLite, Postgres and
  Cloudflare D1.
- JavaScript verbs, and [WebAssembly component verbs](packages/core/README.md#webassembly-components) when the runner
  has `wasmVerbs` and `createCore` gets an `artifacts` store.
- Optional features that a `createCore` option turns on: [HTTP verbs](packages/core/README.md#http-verbs)
  (`httpVerbs`), an [MCP endpoint](packages/core/README.md#mcp) (`mcp`), a write-only
  [secrets mount](packages/core/README.md#secrets-mount) (`secrets`), [active properties](packages/core/README.md#accessor-names)
  (`accessors`), [caller identity](packages/core/README.md#caller-identity) (`identity`) and
  [native verbs](packages/core/README.md#native-verbs) (`nativeVerbs`), which are verbs the host writes in its own code.
- [Verb schemas](packages/core/README.md#verb-schemas): a deploy can declare a JSON Schema for a verb's input and
  output, which discovery and the MCP `list_verbs` tool show. The core never validates against them.
- The `Restact-Write-Scope` request field, which limits the objects one call may write
  ([Write scope](packages/core/README.md#write-scope)).
- CI runs restactd's conformance suite against the core
  ([Conformance run](packages/hono/README.md#conformance-run)).

Not there yet: composition anywhere but the pool on Node (see [Runtimes](#runtimes)), and binary object values in verbs,
so `getBytes` and `getBytesAt` return nothing ([The object import](packages/core/README.md#the-object-import)).

## Develop

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and [SECURITY.md](SECURITY.md) to report a
vulnerability.

## Licence

[Apache-2.0](LICENSE).
