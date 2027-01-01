# restact-js documentation

Use [restact-js](../README.md) to let people add features to your app by uploading
small programs called verbs. To see one in action, try the game club example below.
If you already have a server, [write a verb](#write-a-verb). To host one,
[add REST:ACT to your site](#add-restact-to-a-site) or consult the [package reference](#reference).

## Try it locally

1. [Start the example and add a filter](../README.md#try-it). You’ll give a club’s
   board game shelf a URL that answers “What can five of us play?”
2. [Record a game and change the rule](getting-started.md#remember-what-you-played).
   Keep the first server running. You’ll add an action, update the filter and
   [see what happens when the shelf goes private](getting-started.md#set-a-policy).
3. [Put the filter on a page](getting-started.md#put-the-filter-on-a-page) or
   [let an agent call it over MCP](agents.md). Each example starts a fresh server
   and walks you through rebuilding the shelf.

If you’re stuck, [look up the response code](getting-started.md#when-the-first-call-fails).
To explore permissions without starting a server, run [one verb with two callers](../examples/two-principal-node/README.md).
[Who may do what](access.md) explains the rules and shows how to share with one person or a group.

## Write a verb

[Write your first JavaScript file](authoring-verbs.md#a-first-verb) using either
example server. The guide covers [inputs](authoring-verbs.md#the-entry-point),
[return values](authoring-verbs.md#what-a-return-value-becomes),
[what a script can call](authoring-verbs.md#globals) and [errors](authoring-verbs.md#errors).

For a client that needs to discover your verb, see [descriptions and schemas](../packages/core/README.md#verb-schemas).
For a compiled language, see [WebAssembly components](../packages/core/README.md#webassembly-components).

## Add REST:ACT to a site

Check [runtime support and release plans](../README.md#runtimes) before choosing where
to run other people’s code. For an existing Node app, start with
[npm installation and authentication](mounting.md#install-the-packages). Use the table to find the setup for your framework or runtime.

| Host                   | Setup                                                           | Integration details                                                                    |
| ---------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Hono on Node           | [Hono server](../examples/hono-node/README.md)                  | [Routing and response headers](../packages/hono/README.md#mount-rule)                  |
| Express on Node        | [Express server](../examples/express-node/README.md)            | [Router paths and body parsers](../packages/express/README.md#mount-rule)              |
| Hono on Linux, sandbox | [Process pool server](../examples/process-pool-node/README.md)  | [The process executor](process-executor.md)                                            |
| Deno, Bun or Node HTTP | [Set up the shared module](mounting.md#serve-the-core-directly) | [Deno](mounting.md#deno) · [Bun](mounting.md#bun) · [Node HTTP](mounting.md#node-http) |
| Cloudflare Workers     | [Hono with D1](../packages/hono/README.md#cloudflare-workers)   | [Dynamic Workers and current limits](../packages/runner/README.md#hosted-cloudflare)   |

Once your server responds to discovery, decide where to store your data.
Use [SQLite](../packages/store-sql/README.md#sqlite), [Postgres](../packages/store-sql/README.md#postgres)
or [D1](../packages/store-sql/README.md#cloudflare-d1) for persistent storage. If your app already has a database,
see how to [use your existing data](existing-data.md).

## Reference

- [Core](../packages/core/README.md) covers HTTP requests, discovery, policies and invocation.
- [Runner](../packages/runner/README.md) covers execution, resource limits and isolation.
- [Process executor](process-executor.md) explains which hosts can run the Linux process pool and why it might refuse to start.
- [Isolation evidence](isolation-evidence.md) lists what the process pool's tests showed, at which versions, and what was not tested.
- [When a verb runs out of time](when-time-runs-out.md) says what is stopped, what is saved and what the caller gets.
- [External executor](external-executor.md) explains how to connect the front end to the execution server and diagnose startup failures.
- [Hono](../packages/hono/README.md) and [Express](../packages/express/README.md) cover the adapters.
- [SQL storage](../packages/store-sql/README.md) covers schemas, migrations and storage guarantees.
- The [REST:ACT concepts](https://github.com/restact/restact/blob/main/concepts.md) explain
  the model behind the [protocol drafts](https://github.com/restact/restact).
  [restactd](https://github.com/restact/restactd) is the standalone reference server.

## Work on restact-js

Read the [contribution guide](../CONTRIBUTING.md), [code of conduct](../CODE_OF_CONDUCT.md)
and [security policy](../SECURITY.md). The [changelog](../CHANGELOG.md) tracks changes
and the [decision records](decisions/README.md) explain the design.

For testing, see [protocol conformance](../packages/hono/README.md#conformance-run),
[runner contracts](../packages/runner/README.md#driver-contract-suite),
[WebAssembly fixtures](../packages/runner/test/fixtures/wasm/README.md) and the
[hosted Cloudflare test kit](../packages/runner/test/hosted/README.md).
