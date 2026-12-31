# When a verb runs out of time

[Documentation](README.md) · [Project overview](../README.md)

This page is for an operator who lets other people upload verbs. It says what the server does when time runs out while a
verb is checked, compiled, waiting on an import or saving its writes, and which setup those answers hold for.

Two pools run uploaded verbs and share one scheduler, so the times and answers below are the same on both unless a line
says otherwise:

- the worker pool, `createPool` from `@restact/runner/node`;
- the process pool, `createProcessPool` from `@restact/runner/process`, on Node on Linux.

For tenants who do not trust each other, use the process pool: on Node, a verb that escapes the engine on the worker pool
is inside the app's own process. [What an escape keeps](process-executor.md#what-an-escape-keeps-under-bubblewrap) says
what the process pool's default sandbox leaves open.

## The setup

| Part              | Worker pool                                                                                                                                 | Process pool                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime           | Node 22.18 or later. [Deno and Bun](../packages/runner/README.md#the-pool-on-deno-and-bun) run it too                                       | Node 22.18 or later, on Linux. [Choose by host](process-executor.md#choose-by-host)                                                         |
| What runs a verb  | On Node, a worker thread in the app's process. On Deno and Bun, a child process                                                             | A child process for each job, inside bubblewrap, under a uid of its own or under [your own launcher](process-executor.md#your-own-launcher) |
| How it is stopped | The thread is terminated, or on Deno and Bun the process is killed                                                                          | The child is killed                                                                                                                         |
| Memory            | 24 MiB for the JavaScript heap, and a [ceiling for wasm](../packages/runner/README.md#the-memory-ceiling-option). No operating system limit | The same heap and a lower default wasm ceiling, inside an operating system limit for each process. [Sizing](process-executor.md#sizing)     |

The rest of the setup belongs to the core and is the same for both pools:

- **Store.** `memoryStore()` keeps nothing across restarts. To keep data, use
  [SQLite](../packages/store-sql/README.md#sqlite) or [Postgres](../packages/store-sql/README.md#postgres). Any other
  store needs atomic conditional writes, or the core [will not write to it](../packages/core/README.md#stores).
- **Who may deploy.** Configure a [principal provider](../packages/core/README.md#authentication-outcomes). Object
  binding is then strict: a verb goes only on an object that its deployer owns. Name an
  [`operator`](../packages/core/README.md#root-scope-and-the-operator) for verbs at root scope, which reach every object.
- **What a verb may do.** Lower the [grant ceiling](../packages/core/README.md#grant-ceiling) where verbs need less. A
  server that needs no composition sets `grants: { compose: "deny" }`.
- **How much one caller may hold.** Keep [admission](../packages/core/README.md#admission) on, and raise the pool's
  `size` on a public host. One signed-in caller runs at most `size` - 1 calls at once, each with the calls that it
  composes: three on the worker pool, whose default `size` is 4, and one on the process pool, whose default is 2.

[One verb, two callers](../examples/two-principal-node/README.md) runs this kind of setup on the worker pool with
`memoryStore()`. It shows what each caller can read and who can replace the code.

## The time limits

| Limit                    | Default | Set by                             | Counts                                                                                                                             |
| ------------------------ | ------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The request              | 45 s    | `requestTimeoutMs` of `createCore` | Everything from the call to `fetch` to the answer                                                                                  |
| A verb's run             | 2 s     | `wall_ms` at deploy, at most 30 s  | The worker pool's first load, the wait for a place in the pool, the run and its imports. Not the build of the verb's own component |
| A validate or a compile  | 10 s    | Fixed                              | The work itself, once it is on a worker or child that is up                                                                        |
| The same, with its waits | 45 s    | Fixed                              | The worker pool's first load, the queue, the start and the work                                                                    |

The shortest one that applies wins. A composed call gets no more time than its caller has left.

## Validation

A JavaScript upload is parsed on the pool before anything is saved. When the parse reaches its limit, the pool stops the
worker or child that ran it, and a parse still in the queue leaves the queue. The upload is answered `503`
`unavailable`, or `504` `timeout` if the request's own time is up. Nothing is saved in either case, and an earlier
version of the verb stays in place.

If the time runs out later, while a checked verb is being saved, the answer is `504` and the new version may be in place.
That holds for a component too. [Read the verb](../packages/core/README.md#verb-properties) before you deploy again.

## Compilation

A WebAssembly component is compiled on the pool, and who waits for it depends on when that happens.

**At deploy.** Expiry works as it does for validation: the compile is stopped, the answer is `503` or `504`, and nothing
is saved.

**At a call.** A server compiles a stored component again when it has no artifact for its runner, for example
[after an upgrade](../packages/core/README.md#upgrading-the-runner). Callers of that verb share one build, which belongs to
none of their requests. A caller waits at most 30 s and then gets `503`, or `504` when the request's time is up first. It
gets the `503` sooner if the build itself runs out of time. The verb did not run, though in a composed call its caller
already has. The build goes on without a caller that left, up to the pool's limits, and the server keeps a finished one
if its artifact store takes it.

## Asynchronous imports

A verb runs on the pool, but its imports, such as an object read or a composed call, run in the app's own process. When the
verb's time is up:

1. The pool stops the worker or child, even while the verb waits on an import. A verb still in the queue never runs. Both
   are a `504`.
2. No further import of that verb starts.
3. An import that had already started is not stopped by the pool. Its reply is dropped.

Once the request is answered, the core aborts the signal that it gave to each store call and starts no further store call
for the request, apart from a shared build's own writes. A write that has already reached the database can still land. The
SQL stores [do not cancel a statement that is running](../packages/store-sql/README.md#request-deadlines).

Before it answers, the core settles the claim of an [idempotency key](../packages/core/README.md#idempotency-key) or a
signed delivery. That happens even when the request's time is up, and can delay the answer by up to 5 s.

A composed call ends with the verb that made it. If that verb runs out of time, a child that is running is stopped and a
child in the queue never runs.

A child that runs out of time first gives its caller a `timeout`, which the caller may catch. The request goes on in that
case, so an object import that the child had started can still finish, and can even begin its write, after its caller has
the `timeout`.

## Commits

Which writes stay depends on when each one is saved.

| The write                                                                                                   | When the verb runs out of time                                      |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `setAt`, `setSubjectAt`, `removeAt` or `deleteAt` of another object, or any `setAtIf`, outside an HTTP verb | Saved at the call. A finished one stays, and one in flight may land |
| Any other write to the verb's own object, a `shared` property, or any other write of an HTTP verb           | Held until the verb succeeds, so it is dropped                      |

A composed verb saves its held writes when it returns. They stay if its caller later runs out of time.

A verb can also succeed with too little time left to save what it held:

- If the request's time is up before the first held write, none is made.
- If it runs out between two writes, the earlier ones stay and the later ones are not made. A write in flight may land.
- When an HTTP verb wrote to other objects, the verb's own limit counts too: the ones left when it passes are not saved.

The verb's own limit is not checked before a `shared` property or the verb's own object is saved, so those can be written
after it, while the request has time.

A verb whose held writes are cut short this way ends in a `504`, or a `timeout` that the caller of a composed verb may
catch. For a composed verb, the time that its caller had left must not be up when the saving starts. After that, the
request's time counts. No write spans two objects, and nothing is rolled back. A `504` from a verb that may write
therefore means "check, then retry": see
[partial commits and retries](../packages/core/README.md#partial-commits-and-retries) for verbs that are safe to run twice.

## After the stop

The stopped worker or child is not used again, and the pool starts a replacement. A place whose worker or child
cannot be shown to have ended is not given to another call. The [pool's events](../packages/runner/README.md#pool-events-and-counts)
report that, and the process pool's are listed in [its guide](process-executor.md#events).

A time limit does not bound everything a verb can use. What an escaped verb keeps under each preset is in the
[process executor guide](process-executor.md#what-an-escape-keeps-under-bubblewrap), and the project has had no independent
[security audit](../SECURITY.md).
