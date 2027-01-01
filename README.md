# restact-js

**restact-js adds [REST:ACT](https://github.com/restact/restact) to an existing JavaScript
or TypeScript app.** It lets people add features while the app is running. You decide who
can upload code, what it can do and how long it can run.

Suppose your board game club keeps a list of games on its website. Every Thursday someone
counts heads and checks the player counts on the boxes. _There are five of us tonight. What can we play?_

With permission from the club, a member can write a filter or ask an agent to write one.
They save it on the server alongside the list of games. Now the club has two URLs.

```http
GET /restact/act/shelf                  → the games we own
GET /restact/act/shelf:fits?input=5     → the ones we can play tonight
```

The first URL returns the whole shelf. The second runs the filter, a small program
REST:ACT calls a **verb**. By default it runs with the permissions of whoever calls it.
Next Thursday, change the player count in the link to get a fresh list.

The server works with Hono, Express or a Fetch handler and runs uploaded JavaScript in a
WebAssembly sandbox. You can run the club example from a checkout or
[install the npm packages](docs/mounting.md#install-the-packages) in an existing app.

[Try it locally](#try-it) · [Add it to your app](#add-it-to-your-app) · [Write a verb](docs/authoring-verbs.md) · [Connect an agent](docs/agents.md) · [All documentation](docs/README.md)

## Try it

You’ll need Git, Node 22.18 or later, pnpm 12 and curl. Start by cloning the repository.

```sh
git clone https://github.com/restact/restact-js.git
cd restact-js
```

If you use mise, run `mise install` here for the pinned toolchain.
Then build the packages and start the Hono example.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-hono-node start
```

The [example server](examples/hono-node/src/server.ts) prints a `TOKEN=...` line.
**Copy that whole line into a second terminal** and press Enter. Keep the token to yourself.
It lets you write to this local server for an hour, or until you stop it. In that same
terminal, set the base URL.

```sh
BASE=http://127.0.0.1:8787/restact
```

### Create the shelf

Put three games on the shelf. A new object is yours alone, so `$policy` lets everyone read this one. The server echoes
the games you put there.

```sh
curl -sS -X PUT "$BASE/act/shelf" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{
    "$policy": {"read":["public"]},
    "games": [
      {"title":"Kites", "min":2, "max":6},
      {"title":"Red Moon", "min":2, "max":4},
      {"title":"Night Ferry", "min":5, "max":8}
    ]
  }'
```

### Add the filter

Name the function `fits`. Everything inside `--data` is the program you’re installing.
`obj.get("games")` reads the shelf each time someone calls it.

```sh
curl -sS "$BASE/act/modules?verb=shelf:fits&kind=function&exec=public" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) {
    const n = Number(input);
    return obj.get("games").filter(g => g.min <= n && n <= g.max).map(g => g.title);
  }'
```

The server returns a description of `shelf:fits`. By default, only you can run a new verb.
Here, `exec=public` lets everyone run the filter while you keep control of the code. Try the new URL as a visitor, with no token.

```sh
curl -sS "$BASE/act/shelf:fits?input=5"
```

```json
["Kites", "Night Ferry"]
```

One person cancels. Change `input=5` to `input=4` and run that last command again,
or [open the link on the Hono server](http://127.0.0.1:8787/restact/act/shelf:fits?input=4).
You should see Kites and Red Moon. Night Ferry needs at least five players.

Leave the server running and [continue the walkthrough](docs/getting-started.md).
You’ll record the game you played, then change the filter to skip it next week.
Ctrl-C clears the in-memory store. If a request failed, [check the status code](docs/getting-started.md#when-the-first-call-fails).

## A mutable web

In early online worlds like LambdaMOO, the people who spent time in a place could
build it. If you made a room, you could teach the door to knock, leave a message,
or let your friends in. The next person who visited would find your changes there.

REST:ACT gives people a similar say in how a site works. A volunteer who works the
Saturday shift could add a way to swap shifts. A reader could teach a shared library
to pick a book for a train ride. And if an agent figures out how to answer a question
you ask every week, you can save the code for anyone on the site to use.

The [protocol](https://github.com/restact/restact/blob/main/concepts.md) describes
how different servers handle objects and verbs. With restact-js, you choose which parts of
your app people can change. [See how the club page uses the filter](docs/getting-started.md#put-the-filter-on-a-page).

## Add it to your app

In your app’s directory, run the command for your framework.

```sh
# Hono on Node
npm install @restact/core @restact/runner @restact/hono @hono/node-server
# Express
npm install @restact/core @restact/runner @restact/express
```

[Build a core](docs/mounting.md#build-the-core) with your authentication provider,
a store and a runner. Then choose the line for your framework.

```ts
// Hono, with restact from @restact/hono
app.all("/restact/*", restact(core));

// Express, with restact from @restact/express
app.use("/restact", restact(core));
```

| Where you’re working  | Start here                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hono 4 or 5           | [Run the Node example](examples/hono-node/README.md) · [Mount with `app.all`](packages/hono/README.md)                                                             |
| Express 4 or 5        | [Run the Node example](examples/express-node/README.md) · [Mount before body parsers](packages/express/README.md)                                                  |
| Process pool on Linux | [Run the process pool example](examples/process-pool-node/README.md) · [The process executor](docs/process-executor.md)                                            |
| Direct HTTP handlers  | [Shared setup](docs/mounting.md#serve-the-core-directly) · [Deno](docs/mounting.md#deno) · [Bun](docs/mounting.md#bun) · [Node `http`](docs/mounting.md#node-http) |
| Cloudflare Workers    | [Hono with D1](packages/hono/README.md#cloudflare-workers) · [Dynamic Workers](packages/runner/README.md#hosted-cloudflare)                                        |
| Persistent storage    | [SQLite](packages/store-sql/README.md#sqlite) · [Postgres](packages/store-sql/README.md#postgres) · [Cloudflare D1](packages/store-sql/README.md#cloudflare-d1)    |
| Your app’s own data   | [Native verbs or your own store](docs/existing-data.md)                                                                                                            |
| Agents                | [Find and call a verb over MCP](docs/agents.md) · [Describe inputs and outputs](packages/core/README.md#verb-schemas)                                              |

## What happens when someone else calls your code?

Try [one verb with two callers](examples/two-principal-node/README.md). Alice and Bob ask
for the same list of notes. Each sees their own private note and the one they share.
The verb never checks their names.

The host checks access to each object and limits what the program can reach. A **function**
runs on `GET` and can’t write. An **action** runs on `POST` and can make changes. The
[JavaScript guide](docs/authoring-verbs.md) shows how to write both.

## Runtimes

The [goal for the first release](docs/decisions/0023-executor-family.md#context) is to
let people upload their own verbs on every supported server runtime. Here’s what you
can run today and what’s still in the works.

| Runtime                   | What you can run today                                                                                                                                                                                                                                                                                                               | What’s next                                                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node                      | [Worker threads](packages/runner/README.md#node-worker-pool) can stop a verb at its deadline. On Linux, the [process pool](packages/runner/README.md#node-on-linux-process-pool) runs verbs in sandboxed child processes, for tenants who don’t trust each other. [Which hosts it runs on](docs/process-executor.md#choose-by-host). | Open: [processes that outlast a call at Yama scope 0](https://github.com/restact/restact-js/issues/909) and [bubblewrap on ARM](https://github.com/restact/restact-js/issues/859). [Isolation evidence](docs/isolation-evidence.md) lists the test results and what was not tested. |
| Deno and Bun              | The [pool](packages/runner/README.md#the-pool-on-deno-and-bun) stops a child process when a verb reaches its deadline, and verbs can call other verbs.                                                                                                                                                                               | No open work. Each slot uses a process. If verbs call other verbs, allow enough memory for the full chain. See the [pool's sizing](packages/runner/README.md#the-pool-on-deno-and-bun).                                                                                             |
| Hosted Cloudflare Workers | [Dynamic Workers](packages/runner/README.md#hosted-cloudflare) takes user uploads and lets verbs call other verbs. A hostile verb can run late, up to about twice its limit plus 2.3 s.                                                                                                                                              | [Shipping the wasm cores as binary modules](https://github.com/restact/restact-js/issues/927), to lower the executor's memory use, is a follow-up.                                                                                                                                  |
| Self-hosted workerd       | The [external executor](docs/external-executor.md) runs user uploads in a process pool on the same machine, on Linux.                                                                                                                                                                                                                | An executor on [another machine](https://github.com/restact/restact-js/issues/607) comes after the first release.                                                                                                                                                                   |

For user uploads from people who don’t trust each other, use `createProcessPool` from `@restact/runner/process` on Node
on Linux, or the [external executor](docs/external-executor.md) on self-hosted workerd. `createPool` does not contain a
verb that escapes the engine. For other uploads, use `createPool` from `@restact/runner/node` on Node, Deno or Bun.
Uploads on hosted Cloudflare go to [Dynamic Workers](packages/runner/README.md#hosted-cloudflare);
[what each driver contains](packages/runner/README.md#which-driver-does-what).
The pool supports [composition](packages/core/README.md#composition) on Node, Deno and Bun.
In-process runners are for code you control. Set [`trustedVerbs: true`](packages/core/README.md#trusted-verbs)
only if that’s true of **every** verb the store can return.

If you’re hosting customers who don’t trust each other, review the
[isolation for shared hosts](packages/runner/README.md#isolation-for-shared-hosts), the
[process executor guide](docs/process-executor.md) and the [security policy](SECURITY.md). Stopping a runaway verb is only one part of keeping
other customers’ requests running. The project hasn’t had an independent security audit.

## Beyond the first release

The club page still needs a button click to get fresh results. With the planned event subscriptions, it could
[update as soon as the shelf changes](https://github.com/restact/restact-js/issues/534).
A verb could [ask a language model](https://github.com/restact/restact-js/issues/341)
to explain a recommendation, using a provider and budget the host controls.

There’s also a [Medusa integration](https://github.com/restact/restact-js/issues/6)
planned so merchants can add verbs to a store. There’s no target date for these features yet.

## Explore the implementation

Browse [all documentation](docs/README.md) or [see what’s changed](CHANGELOG.md#010).

- [Core reference](packages/core/README.md) covers discovery, permissions, deployment and invocation.
  It also covers [presentation verbs](packages/core/README.md#presentation-verbs) for clients that
  render views, [HTTP handlers](packages/core/README.md#http-verbs) and [native verbs](packages/core/README.md#native-verbs).
- [Runner reference](packages/runner/README.md) covers JavaScript, [WebAssembly components](packages/runner/README.md#wasm-verbs)
  and isolation across runtimes.
- [Design decisions](docs/decisions/README.md) and [conformance tests](packages/hono/README.md#conformance-run)
  explain how this implementation follows the experimental [REST:ACT drafts](https://github.com/restact/restact).
  [restactd](https://github.com/restact/restactd) is the standalone Rust reference server.

Contributions are welcome, especially examples of things you’ve wanted to change on a site you use.
See [Contributing](CONTRIBUTING.md) to run the checks or send a patch.
[Report vulnerabilities privately](SECURITY.md#report-a-vulnerability).

[Apache 2.0](LICENSE)
