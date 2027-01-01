# @restact/core

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

This is the part of REST:ACT that answers HTTP requests. Give it a way to identify the
caller, a place to keep objects and verbs, and a runner for uploaded code. Your app can
call `core.fetch` directly or use the [Hono](../hono/README.md) or [Express](../express/README.md)
adapter. The core has no Node imports and also runs on Deno, Bun and workerd.

New here? [Try the shelf example](../../README.md#try-it) or [build a core for your app](../../docs/mounting.md#build-the-core).
This page is the reference for the pre-release API.

| Task                   | Where to look                                                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serve requests         | [Create a core](#creating-a-core) · [Base path](#base-path) · [Hosts](#host-allowlist) · [Origins](#cross-site-requests) · [CORS](#cross-origin-scripts) · [Authentication](#authentication-outcomes)                         |
| Decide who can do what | [Object policies](#object-data-and-policy) · [Object binding](#object-binding) · [Caller identity](#caller-identity) · [Runs as owner](#runs-as-owner) · [Write scope](#write-scope)                                          |
| Manage code            | [Deploy parameters](#deploy-parameters) · [Schemas](#verb-schemas) · [Editor types](#editor-types-for-javascript-verbs) · [WebAssembly](#webassembly-components) · [Verb properties](#verb-properties)                        |
| Run a verb             | [Resolution and invocation](#verbs-resolution-and-invocation) · [Composition](#composition) · [Call from host code](#invoking-from-host-code) · [Logs](#verb-logs)                                                            |
| Extend the app         | [MCP](#mcp) · [Views](#presentation-verbs) · [HTTP verbs](#http-verbs) · [Accessors](#accessor-names) · [Native verbs](#native-verbs) · [Site checks](#site-checks) · [Webhooks](#webhook-verification) · [Secrets](#secrets) |
| Operate a server       | [Trusted verbs](#trusted-verbs) · [Grants](#grant-ceiling) · [Admission](#admission) · [Owner quotas](#owner-quota) · [Stores](#stores) · [Retries](#partial-commits-and-retries) · [Idempotency](#idempotency-key)           |

## Discovery document

Start a client with `GET <base>/.well-known/restact`. The response has two parts.

- `service` describes this server. Check `service.features` before relying on an optional feature.
- `verbs` lists verbs the caller owns or may read or execute, less those that
  [`trustedAuthor`](#whose-verbs-may-run-for-others) refuses to the caller. A listing alone doesn’t grant
  permission to run one. The [agent walkthrough](../../docs/agents.md) uses this same list over MCP.

The server marks discovery responses `Cache-Control: private`, even for anonymous callers.
Discovery and credential-dependent refusals vary on `Authorization` and the identity fields
the provider uses.

### Service fields

`version` is `"0.1.0"`, the companion extension version. `consistency` comes from the object
store. With a writable verb store, `acceptedSourceLanguages` includes `text/javascript`
and lists `application/wasm` first when both the runner and artifact store support components.

`defaultCapabilities` reports `networkAccess: "none"`, `maxDurationSeconds: 2`,
`maxMemoryBytes: 25165824` and `maxInputBytes: 12582912`. It declares no compute limit.
The runner also applies its own [limits](../runner/README.md#limits-and-memory).

### Feature tokens

| When the server advertises them           | Tokens in `service.features`                                                                                                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Always                                    | `query-input`, `invocation-write-scope`, `host-api-root`, `presentation-verbs`                                                                                                      |
| Writable object store                     | `conditional-requests`, `data-plane`, `atomic-conditional`, `typed-values`, `object-policy`, `data-properties`, `put-null-removes`, `property-inheritance`, `delete-refuse-cascade` |
| Verbs can read objects                    | `object-data-read`, `object-self-path`                                                                                                                                              |
| Reads plus a store with `scan`            | `verb-object-query`                                                                                                                                                                 |
| Full object access                        | `object-data-access`, `object-cas`, `object-remove`, `object-delete`                                                                                                                |
| Writable verb store                       | `code-management`, `verb-reference-deployment`, `source-languages`, `verb-owned-by-caller`, `verb-private-default`, `verb-schemas`                                                  |
| Authentication and a measuring runner     | [`invocation-compute-units`](#invocation-compute-units)                                                                                                                             |
| Composition granted                       | `composition`                                                                                                                                                                       |
| Strict binding                            | `object-binding`, plus `ancestor-creation-guard` with authentication                                                                                                                |
| `identity` enabled                        | `caller-identity`, `identity-subject-kind`, `caller-groups`, plus `identity-real` with real identity disclosure and `object-set-subject` with full object access                    |
| `accessors` enabled                       | `active-properties`, `set-list-accessors`, `bare-path-accessor-dispatch`                                                                                                            |
| `httpVerbs`, `webhooks` or `mcp`          | In turn `verb-http-handler` with `verb-relative-location` and `verb-http-query`, `webhook-verification` or `mcp-facet`                                                              |
| `secrets`, `idempotency` or `runsAsOwner` | Respectively `secrets-management` (only with a `backend`), `idempotency-key` or `runs-as-owner`                                                                                     |

See [grant ceiling](#grant-ceiling) for how the runner, stores and host options determine
which interfaces a verb gets.

### ownedByCaller

A discovery entry for a verb the caller wholly owns, with the token advertised:

```json
{
  "route": "animals/dogs/fido:noise",
  "verb": { "name": "noise", "kind": "action", "capabilities": { "interfaces": [] } },
  "ownedByCaller": true
}
```

`ownedByCaller` is `true` when the caller owns the verb, the owner made the latest code write, and the owner made the
latest declarations write. A code or declarations write by another principal, or an anonymous write, makes it `false`.
A full deploy by the owner restores both writers; a code PUT by the owner restores the code writer only, and a code
PUT by anyone else that changes a derived declaration (a component's imports, a script's dropped memory limit) leaves
the declarations writer unset. A policy write does not count, and the anonymous caller always reads `false`. The
writers are recorded on deploy and on a code PUT that overrides an inherited verb. A code PUT over an existing
definition records the code writer and keeps the declarations writer unless it changes a derived declaration; see [ADR 0034](../../docs/decisions/0034-owned-by-caller-writers.md).
With the token advertised, each entry in `verbs` and each MCP `list_verbs` entry carries the member beside `route` and
`verb`. Without it, the member is absent.

## Creating a core

This Node example calls discovery directly. For a listening server and local credentials,
see the [mounting guide](../../docs/mounting.md). Replace the example issuer details before
verifying real tokens. A custom runner must implement `invoke`.

```ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";

const runner = createPool();
const { objects, verbs, artifacts } = memoryStore();

const core = createCore({
  basePath: "/restact",
  runner,
  objects,
  verbs,
  artifacts,
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one store
  principal: bearerProvider({
    issuer: "https://issuer.example",
    audience: "restact",
    algorithms: ["ES256"],
    jwksUrl: new URL("https://issuer.example/jwks.json"),
  }),
});

const res = await core.fetch(
  new Request("http://localhost/restact/.well-known/restact"),
  {},
  "/restact/.well-known/restact",
);
console.log(res.status); // 200, as the anonymous principal
await runner.close(); // when the host shuts down
```

The second argument of `core.fetch` is the adapter's host value (Hono's context, Express's `req`). The core passes it
to the principal provider and reads nothing from it. The third argument is the raw request
target, or `null` if the runtime exposes only a Fetch request. See [dot segments](#dot-segments).

### Request deadline

`requestTimeoutMs` bounds one request. It is an integer number of milliseconds from 1 to 2147483647, and the default is
45000. Any other value throws a `TypeError` at construction. No value turns the deadline off: a host that wants no
practical bound sets the maximum. Raising it above 45 s gives a build no longer:
the Node pool ends one 45 s after it was asked for, at the latest.

The time counts from the call to `fetch`, before the Host check, and runs across the principal provider, the route
lookup, the body read, the artifact build, the verb's run and the commit. A request that is not finished when the time
is up answers `504` (`timeout`) with the detail "the request ran out of time; writes it started may have landed". If
the time runs out while the request body is still being read, the answer is `408` (`timeout`) with no detail: every
path reads its body before its first write, so a `408` tells the caller that the request wrote nothing and a retry is
safe.
The default is the 30 s `wall_ms` ceiling, the 10 s a build may run on the pool and 5 s for authentication, lookup, the body
and the commit, so a verb at the ceiling keeps its whole wall after a build that did not wait for a worker.
[ADR 0022](../../docs/decisions/0022-request-deadline.md) gives the reasoning.

The core makes one `AbortSignal` for the request and aborts it at the deadline with a `TimeoutError`, or when the
request answers first with an `AbortError`, which ends a store call that an import a verb did not wait for still has in
flight. A store or driver that listens for the abort removes its listener when its call settles, so a request's end does
not reach the next call on a shared connection. A composed call gets a signal of its own, which also aborts when the core
sees that the call that composed it has ended. The core hands the signal to every store method it calls, except a shared
build's (it belongs to no request, #240), and to the runner's `invoke`, `validate` and `compile` of a deploy, so a store or driver can stop early. One that ignores the signal stays
correct: its call finishes, the core has stopped waiting, and the result is dropped.

The core decides by its own clock,
never by the signal. The principal provider's `authenticate` gets no signal; the core stops waiting for it at the
deadline, and the bundled bearer provider's key fetch has its own 5 s bound. A client that disconnects does not abort
the signal.

Once the deadline has passed the core starts no further store write for the request, except to settle the claim of its
[idempotency key](#idempotency-key) or signed delivery. It does that before it answers, for at most 5 s. A write already
issued is not rolled back (see [Partial commits and retries](#partial-commits-and-retries)). A body that an adapter read
before it called `core.fetch`, such as Express's `express.raw`, is read outside the deadline.

## Admission

The core bounds how many verb calls, and how many bytes they hold, each caller may have at once. Without a bound one
caller could hold every executor while every other caller's calls queued until their deadlines. The option is on by
default and `false` turns it off:

```ts
createCore({
  // ...
  admission: {
    maxBytes: 268435456, // the server's total, 256 MiB
    caller: { calls: 8, bytes: 67108864 }, // one verified caller, 64 MiB
    anonymous: { calls: 8, bytes: 134217728 }, // all anonymous callers together, 128 MiB
  },
});
```

`calls` is the verb calls a caller holds at once, composed calls included; `bytes` is what they hold; `maxBytes` is
the server's total. A member left out takes the figure above. Every figure is a whole number, `calls` is at least 1 and
each byte figure at least 16 MiB. A wrong type throws a `TypeError` and a number out of range a `RangeError`, and so
does a `caller.bytes` or `anonymous.bytes` above `maxBytes`.

A call is charged to its root caller's verified subject, whoever owns the verb and however deep the call sits in a tree;
anonymous callers share one bucket. The bucket applies only when a principal provider is configured: on an open host
there are no callers to tell apart, so only `maxBytes` counts. A call holds one slot from the moment it is admitted until
it settles. It also holds its input, and a component its artifact too. Outputs, object values and log lines are not
counted, and object reads and writes are not admitted.

A signed webhook delivery is charged twice. Its body read is charged to the sender, which is the anonymous bucket since
providers send no credential, and the read is admitted before its first byte, after the `Content-Length` bound of
step 1. Once the signature verifies, its run is charged to the verb owner's webhook account, a key apart from the
owner's own with a share of a caller's size, in a tree of its own, which the verified bytes enter before the replay
claim, and the read's slot is then released. A delivery refused before that holds a slot of the bucket only until its
answer and spends nothing of the owner's.

A refusal at the webhook account's limit is `429` `quota` naming that account,
or `503` when the server is full, "nothing ran" with `Retry-After: 1`; it takes no claim and charges no account, so a
resend later runs. The delivery's composed calls charge the webhook account as any tree's charge its key, and the run
keeps the anonymous principal's authority, or the owner's attenuated authority when the verb runs as its owner.

The
owner's own calls and its deliveries' runs count against separate shares, so a burst of deliveries is refused `429` at
the webhook share and never refuses the owner's own calls at the owner's share. Both still draw on the shared `maxBytes`
and the executor queue. The owner writes the signing key, so an identified principal that deploys a verify-gated verb
can hold both shares at once, twice a caller's calls and bytes.

A deploy is admitted the same way, charged to the deployer: it holds one slot and its body's bytes from before the body
is read until its validate or compile and its write settle, and a refusal stores nothing. A cold build of a component
is charged to the call that leads it, for the component's size while the build runs, and to no call that waits on it.

| Situation                                                      | Answer                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| a caller is at its `calls` or `bytes`                          | `429` `quota`, "nothing ran", `Retry-After: 1`                            |
| the server is at `maxBytes`                                    | `503` `unavailable`, "nothing ran", `Retry-After: 1`                      |
| a call that cannot fit its share or `maxBytes`, even when idle | `413` `payload-too-large`, "nothing ran", no `Retry-After`                |
| a composed call past the limit                                 | the parent gets `quota` or `unavailable`; see [Composition](#composition) |

The refusal comes at once, with no queue, before the request body is read, and after the refusals that run nothing
(`404`, `403`, `405`, `501` and the anonymous `401`). A declared `Content-Length` that cannot fit is refused unread;
a body with none is charged as it arrives and the read stops at the first chunk that does not fit. A caller over both
limits is told about its own. Over `core.invoke` and `/mcp` tool calls the same answers carry no `Retry-After`, and the
`detail` is the signal. The details name no principal and no figure.

**Sizing.** The pool runs `size` calls at once, and at most `size` - 1 of them for one caller: one
verified caller, or every anonymous caller together. The worker pool's default `size` is 4, so one caller, or all
anonymous traffic together, runs three calls at once. **The process pool's default is 2, so there one caller runs one
call at a time.** A busy public host should raise `size`. A call from a second caller runs beside one caller's calls, and a free place goes to the caller whose
last call started longest ago. A cold component build runs outside the share, so a caller's concurrent first calls to
cold verbs can hold every place for one compile.

Size `size` for throughput:
a host whose traffic is mostly one caller, or mostly anonymous, runs `size` - 1 calls at once, so it sets `size` one
above the calls it wants to run. `maxWorkers`, or `maxProcesses` for the process executor, only lets a composing
tree's waiting parents go beyond `size`; keep it above `calls` so one caller's deepest tree leaves an executor for
another (the defaults, `maxWorkers` 9 against `calls` 8, do). The share is per caller, not per person: a caller with several identities, or
anonymous callers beside an identified one, holds places for each, and two such callers can fill a default pool until
one call ends.

A host with `admission: false` keeps the share for plain calls, but one caller's composing tree can
then hold every executor, so it sizes `maxWorkers` at about 8 per concurrent tree. On an open host (no principal provider) the calls carry no tenant and
the pool keeps first-in, first-out order with no share.

The counts live in one core. N processes, or N cores, each admit their own limits, so divide the figures by N for a
bound over the deployment. On Cloudflare the count is advisory, since each request may reach another isolate. The core
frees each slot itself when its frame settles, and as a backstop 2 s after the request deadline, whatever a runner does.

## Trusted verbs

A runner that does not report `preempts: true` cannot end a verb that is inside a native builtin call when the deadline
passes, so `createCore` throws a `TypeError` for it unless the host vouches for the code:

```ts
createCore({
  // ...
  runner: createRunner(), // in process: preempts is false
  trustedVerbs: true, // every verb this store can return is the operator's own code
});
```

Trusting the code does not bound a caller's input. In process, a native builtin call sized by the input runs past the
deadline and blocks every other request: `text.includes(q)` over a 1,010,019-byte input with a 300 ms deadline took
29 to 75 s in process and about 300 ms on the pool (measured on one laptop, idle and under load).

A wasm verb's memory ceiling belongs to the runner, not the core: `createRunner({ wasmMaxMemoryBytes })` and
`createPool({ wasmMaxMemoryBytes })` take an integer from 65,536 to 536,870,912 bytes (defaults 16 MiB in process, 512
MiB on the pool; a bad value is a `RangeError` at construction). A deploy's `mem_mb` clamps to the configured ceiling
and discovery shows it. A runner instance peaks at just under four times the ceiling while a verb grows, plus about 64
MiB of its own, so size it as 4 x ceiling + 64 MiB of runner linear memory per concurrent wasm run (the worker's heap
and frame buffers come on top); the [runner README](../runner/README.md#the-memory-ceiling-option) has a worked example
and ADR 0015 section 5 the reasoning.

For uploads from users or agents, use `createPool` from `@restact/runner/node` on
Node, Deno or Bun. The pool stops running verbs at the deadline. On Deno and Bun it
uses child processes and needs JSPI. Deno also needs `--allow-run`. See
[pool requirements](../runner/README.md#the-pool-on-deno-and-bun). For shared hosts whose tenants do not trust each
other, use `createProcessPool` from `@restact/runner/process` (Node on Linux); see
[isolation for shared hosts](../runner/README.md#isolation-for-shared-hosts).

The in-process runner requires `trustedVerbs: true` everywhere. On hosted Cloudflare the
[Dynamic Workers driver](../runner/README.md#hosted-cloudflare) (`@restact/runner/workerd`) preempts, so it takes
untrusted verbs without the option; its bound on hostile code is weaker than the pool's. Under `wrangler dev` and on
self-hosted workerd it reports `preempts: false`, and the
[external executor](../../docs/external-executor.md) takes untrusted verbs there.

The rule is the same for a writable and a read-only verb store: a read-only store may still hold verbs that
another host wrote to the same table, and the core cannot see who wrote them. With a writable store,
`trustedVerbs: true` also says that everyone policy lets deploy is trusted. `trustedVerbs` must be a boolean when
present (any other value is a `TypeError`), and it is accepted and ignored with a preempting runner. It changes nothing
else: composition and discovery read `preempts`, not this option. An accepted opt-in logs nothing. The option does not
isolate tenants or authorize deployment. See [ADR 0019](../../docs/decisions/0019-trusted-verbs.md).

### The clamp and the refusal

A runner may report `fuelClamp: true`, for a driver that preempts but cannot end a wasm loop at the deadline, and
`preemptsReason`, a string saying why it does not report `preempts: true`. With `fuelClamp: true`, or when the runner
does not preempt, a wasm frame's fuel is held to the smaller of its record's value and 100,000,000 per second of the
verb's own wall limit. The core reads `fuelClamp` once, at construction, and a value that is not a boolean is a
`TypeError`. The refusal in [Trusted verbs](#trusted-verbs) ends with "The runner says: <reason>." when there is one,
cut to 300 characters with each character outside printable ASCII shown as `?`. See
[ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md).

## Grant ceiling

The host can keep every verb from composing or from reaching objects. This core is on the Node pool and no verb may
compose:

```ts
import { createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { createPool } from "@restact/runner/node";

const { objects, verbs, artifacts } = memoryStore();

const core = createCore({
  basePath: "/restact",
  runner: createPool(),
  objects,
  verbs,
  artifacts,
  etagKey: process.env.ETAG_KEY, // at least 32 bytes
  principal: bearerProvider({
    issuer: "https://issuer.example",
    audience: "restact",
    algorithms: ["ES256"],
    jwksUrl: new URL("https://issuer.example/jwks.json"),
  }),
  grants: { compose: "deny" }, // `object` is absent, so the stores decide it
});
```

Discovery lists no `composition` token and no verb's `interfaces` holds `rest-act:plugin/compose`. `calls` is `400`
naming `calls`, `requires=composition` is `501`, a script's compose call is `501` `unsupported-feature`, and a component
that imports `compose` is `403` `disallowed-import` at upload.

The option rules:

- `grants` is absent or a plain object, one whose prototype is `Object.prototype` or `null`. `undefined` is absent. Any
  other value is a `TypeError` ("createCore: grants must be a plain object"), `null`, an array and a `Map` included.
- The members are `compose` and `object`. Any other own key is a `TypeError` naming the key and the two members, so a
  misspelled kind never leaves a grant open. `redirects` is such a key: the operator's control over redirects is
  `httpVerbs.redirectOrigins`, and `httpVerbs` stays the ceiling for `request`, `response` and the request header names.
- Each member is `"allow"` or `"deny"`. `undefined` is absent and means `"allow"`. Anything else is a `TypeError` naming the
  member and the two values.
- `createCore` reads each member once and keeps a frozen copy, so a getter or a Proxy cannot answer differently later.
- Absent, `{}` and every member `"allow"` build the same core with the same discovery.

The ceiling only withholds. `"allow"` leaves the kind to what the runner and the stores can do. A deploy that states
`compose=allow` on a host that grants no compose, or `object=allow` on one that grants no object, is `400`
`invalid-input` naming the parameter, and nothing is deployed; see
[Grants and requirements](#grants-and-requirements). A deploy that leaves the flag out is accepted, and the verb gets
none of that kind. The ceiling and the tier are read from the host for every decision and are never stored in a record.

What the host can grant depends on the runner and the stores. For compose, the pool on every runtime grants it, and
no in-process runner does. For object, "in process,
with JSPI" is a `createRunner` that reports `asyncImports: true`: it awaits any store, as the pool does, and is the
default where the engine has `WebAssembly.Suspending` and `WebAssembly.promising` (Node 24 and later, Deno, Bun and
workerd). On Node 22, or with `createRunner({ asyncImports: false })`, the runner is the synchronous build:

| Runner                            | ObjectStore                          | VerbStore | Tier   |
| --------------------------------- | ------------------------------------ | --------- | ------ |
| the pool                          | writable, with `children`            | any       | `full` |
| the pool                          | writable, without `children`         | any       | `read` |
| the pool                          | read-only                            | any       | `read` |
| in process, with JSPI             | writable, with `children`            | any       | `full` |
| in process, with JSPI             | writable, without `children`         | any       | `read` |
| in process, with JSPI             | read-only                            | any       | `read` |
| in process, synchronous build     | writable, `sync`, with `children`    | `sync`    | `full` |
| in process, synchronous build     | writable, `sync`, with `children`    | async     | `read` |
| in process, synchronous build     | writable, `sync`, without `children` | any       | `read` |
| in process, synchronous build     | read-only, `sync`                    | any       | `read` |
| in process, synchronous build     | async, writable or read-only         | any       | `none` |
| any, with `grants.object: "deny"` | any                                  | any       | `none` |

The tokens follow the tier: `object-data-read` and `object-self-path` under `full` and `read`, and `object-data-access`,
`object-cas`, `object-remove` and `object-delete` under `full` alone. `verb-object-query` is advertised under `full` and `read` where the
ObjectStore has `scan`, and `object-set-subject` under `full` with the `identity` option. `composition` is advertised
when compose is granted. A verb that
`requires` a token the host does not advertise is `501`. A verb that writes can declare `requires=object-data-access`,
which a read-tier host refuses.

Under `read` a verb has the whole `object` interface and no write works:

| Functions                                                                                                                                                                               | Answer                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `path`, `get`, `getAt`                                                                                                                                                                  | as under `full`, for the caller                           |
| `set`, `setAt`, `setAtIf`, `updateAt`, `updateAtIf`, `setSubject`, `setSubjectAt`, `remove`, `removeAt`, `setBytes`, `setBytesAt`, `removeBytes`, `removeBytesAt`, `delete`, `deleteAt` | `forbidden`, catchable; uncaught, the frame answers `403` |
| `shape`, `shapeAt`                                                                                                                                                                      | an `object-shape` with three empty lists                  |
| `getBytes`, `getBytesAt`                                                                                                                                                                | none                                                      |
| `query`                                                                                                                                                                                 | as under `full` with the token, else no rows              |
| `querySelect`                                                                                                                                                                           | no rows                                                   |

A write is refused before any other check of the call, and the store sees none of them. A failed read in the same frame
still ends the invocation `503`, or `504` once the request deadline has passed (ADR 0022 section 4). Under `none` the
verb is given no object function, and a call gets the runner's `unsupported-feature`.

A component is judged by its record's `imports`:

- At upload, on `POST /act/modules` and `PUT …:verb/code`, an import of `compose` under a denying ceiling, or of `object`
  where the tier is `none`, is `403` `disallowed-import` naming the import. On a read-tier host, a function of `object`
  outside `path`, `get` and `get-at` is `403` `disallowed-import` naming each such function once, in the interface's
  order. Nothing is stored on a refusal.
- At run, for `object` it gets what a script gets, so a stored component on a read-tier host has the read tier whatever
  tier the host that wrote it had. For `compose`, in process, it gets the compose stub, which never runs a child (unless the ceiling
  denies compose, where its binding is `none` and the stand-in answers `501`): `403`
  `forbidden` where compose is withheld, `403` `not-declared` for a target that is not a declared edge, and `501` for a
  declared one. A component is given `request` and `response` only in an HTTP verb's frame on a core with `httpVerbs`, each only if its
  record imports it; any other call is the driver's `unsupported-feature`. On a core with
  `httpVerbs` a script that is not an HTTP verb traps there instead.
- Its `interfaces` are its imports, less compose where it is not granted and less either kind that its record withholds
  or, for object, the host does not grant. A component that imports compose in process lists no compose.

A stored record can come from another host, so every rule fails closed. A `grants` that is not a plain object withholds
compose and object. An own `compose` member withholds compose and an own `object` member withholds object, whatever its
value; the other kind is not affected.

On a core without `webhooks`, a stored `httpVerb` with a `verify` member is
`501` naming `webhook-verification` and is left out of discovery, and a stored HTTP verb on a core without `httpVerbs`
is `501` too. With `webhooks` set, the core advertises `webhook-verification`, lists a verify-gated verb in discovery
and runs it on a signed delivery to its own route (see [Webhook verification](#webhook-verification)).

A record whose `declarations` is null or not an object is malformed: `500` `internal` for a caller with authority, before
the two `501` holds; one whose `lang` and `imports` disagree is `500` after them. A record whose header getter throws is
a failed store read, `503` `unavailable`. Both are left out of discovery and the MCP tool listing, `meta` on them
answers `500` or `503`, and a deploy whose `calls` names one is refused with the same answer and writes nothing. `core.fetch`
does not reject on either. Invocation and a write-policy change on a record with a throwing getter answer `503`.

A record whose `owner` is neither a string nor null is malformed too and belongs to nobody: it is left out of discovery
and the MCP tool listing, and `meta`, `policy` and a deploy whose `calls` names it answer `500`. So do a deploy or code
write over it, which would keep the stored owner, and a code write that would override an inherited one.

A caller the
`write` policy or an owner-only rule refuses gets that refusal instead. The operator can remove one at the root scope;
elsewhere it is removed in the store. Invocation still runs it as the caller, with two exceptions: a verb that runs as its
owner answers `503`, and with a pairwise `identity` a signed-in call answers `500` where the verb is a script or imports
`identity`.

A redeploy (`POST /act/modules` over an existing record) or a code replacement (`PUT …:verb/code`) of a stored record that
carries `verify` is, on a core without `webhooks`, `501` `unsupported-feature` naming `webhook-verification`, and writes nothing. The check comes after
every authority decision (write policy, strict binding), so a caller refused earlier learns nothing of the record. A
record whose declarations cannot be read answers `503` `unavailable`. A redeploy or code replacement over a record whose
`declarations` is null or not an object proceeds, since it cannot carry `verify`. The redeploy writes the new
declarations, and a code replacement writes a plain action's declarations (`{ kind: "action" }`, plus the component's
`imports` for a component).

The design and the rows of the parity table are in [ADR 0025](../../docs/decisions/0025-effective-grants.md).

## Caller identity

Without the `identity` option a verb's `identity` calls reach the runner's stand-in and no identity feature is advertised.
With it, every script verb gets the `rest-act:plugin/identity` import, and a component gets it when it imports the
interface. The server advertises `caller-identity`, `identity-subject-kind` and `caller-groups`.

```ts
const core = createCore({
  // ...
  identity: {
    pairwiseKey: Buffer.from(process.env.PAIRWISE_KEY ?? "", "base64"), // at least 32 bytes, shared by every instance
    claims: ["tenant"], // claim names a verb may read; none by default
  },
});
```

| Member                 | Meaning                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `pairwiseKey`          | A `Uint8Array` of at least 32 bytes. Required unless `discloseRealIdentity` is `true`. Never generated.       |
| `discloseRealIdentity` | `true` gives verbs the real subject and every claim, and advertises `identity-real`. Default `false`.         |
| `claims`               | Claim names a verb may read while not disclosing. `sub` and `act` are refused. Not allowed beside disclosure. |

`createCore` throws a `TypeError` naming the member for a bad value, including a `claims` array with an own accessor element. It copies the key, imports the copy once as a
non-extractable HMAC key and overwrites the copy, so a later change to your buffer changes nothing and no verb or log can
read the key back.

What a verb sees:

- `subject()` is the pairwise subject of the caller for the verb's owner: HMAC-SHA-256 of the owner and the caller's
  `sub` under your key, as 43 characters of base64url. It is the same across requests, instances and restarts, and
  differs between owners, so two owners cannot link a caller. It is none for an anonymous caller. With disclosure it is
  the real `sub`.
- `subjectKind()` is `"pairwise"` or `"real"`; `isAnonymous()`, `roles()`, `scopes()` and `groups()` are the caller's.
- `claim(name)` answers a listed name the caller carries, and none otherwise. Listing a claim such as `email` hands it to
  every verb author. With disclosure, every claim answers except `act`.
- In a composed tree each frame reads the identifier for its own verb's owner.
- `invoker` and `actor` are not supplied. A component that imports either is refused `403` `disallowed-import` naming
  the method.

### Writing the caller's subject

`object.setSubject(name)` and `object.setSubjectAt(path, name)` store the caller's real `sub` as text under `name`,
so a verb can record who acted without ever reading the real subject in pairwise mode. They exist for script verbs and
components under the `full` object grant while `identity` is configured, and the server then advertises `object-set-subject`.
Without `identity` they answer `unsupported-feature`; under the `read` grant they answer `forbidden`.

A call is checked in this order. A withheld `object` grant is `forbidden`. A `function` verb is
`forbidden-side-effect`. In pairwise mode a signed-in caller must have consented, or the call is `forbidden` with
nothing read or written: consent is given when the verb and every verb above it in the composed tree is owned by the
caller, or when the caller's token carries the `identity:disclose` scope and has the principal's full authority. A
delegated (`act`) credential never has the scope's effect. With `discloseRealIdentity` no consent is needed, since
the verb reads the real subject anyway. The write then follows the rules of `set` or `setAt`: names, paths, reserved
namespaces, `shared` scope, authority, `final`, the size cap, and buffering until the frame commits. An anonymous
caller has no subject: the call is refused as a `set` is on a core with a provider, and `forbidden` without one, with
nothing written.

Replacing `pairwiseKey` changes every identifier a verb has read, so treat it as a secret you rotate on purpose. Instances
that share a store must share it, as they share `etagKey`. The design is in [ADR 0028](../../docs/decisions/0028-caller-identity.md).

What a host sees when its provider's principal is refused is under [Authentication outcomes](#authentication-outcomes).

## Problem Details

`problem(status, code, headers?, extra?)` builds the `application/problem+json` `Response` the core uses for its own
refusals. Adapters use it for the refusals they make before a request reaches `fetch`, so those bodies match the
core's.

## Base path

`basePath` is the path prefix the server is mounted at: empty, or one or more `/segment`s with no trailing `/` and no
`.` or `..` segment. `createCore` throws on anything else. The prefix comes from this option only, never from a
request header field such as `X-Forwarded-Prefix`. A request is inside the base only at a segment boundary: under
`/restact`, `/restact/act/x` is inside and `/restactx/act/x` is not. A request outside the base is answered `404`
(`not-found`) before any principal or store is consulted, and discovery is not answered at the origin's
`/.well-known/restact` under a prefix.

`publicBasePath` is the prefix clients use, for every URI reference the core writes. Today that is the `Content-Location`
of a verb property read through an ancestor's definition, the `uri` of an MCP binary resource, a verb's relative
[`Location`](#http-verbs) and the value of [`apiRoot()`](#the-path-of-the-api-root). It takes the same grammar as `basePath`
(`createCore` throws on anything else) and defaults to `basePath`. Set it when a proxy removes the prefix before the
request arrives:
with `basePath: ""` and `publicBasePath: "/restact"`, a client at `/restact/act/a/b:v/code` reaches the core as
`/act/a/b:v/code` and is told `/restact/act/a:v/code`. `basePath` still decides routing, discovery and `/mcp`. Like
`basePath`, it is configuration only and is never read from a request header field. A `Location` that an HTTP
verb writes as a path is sent without the prefix added, so the verb must include it.

`publicOrigin` is the scheme and authority written into every absolute URI the core emits, ahead of
`publicBasePath`; today that is the `uri` of an MCP binary resource. It is the origin alone: `http` or `https`, and
equal to `new URL(value).origin`, so no path, query, fragment, trailing `/`, userinfo, upper case or default port. It
also refuses `*` in the host, an empty label and port 0, and accepts a single trailing dot. `createCore` throws a
`TypeError` naming it otherwise. It is not checked against `hosts` and defaults to the request URL's origin. Set it
when a proxy rewrites `Host` or ends TLS. Behind a proxy that also strips the prefix, set both: with
`publicOrigin: "https://api.example.com"` and `publicBasePath: "/restact"`, the `uri` starts
`https://api.example.com/restact/`. When the path is unchanged, `publicOrigin` alone suffices. Routing, the `hosts`
check, the cross-site check and the requests the MCP facet builds for itself keep the request URL. It is configuration
only; `Forwarded`, `X-Forwarded-Host` and `X-Forwarded-Proto` are never read.

## Dot segments

URL parsing removes `.` and `..` segments, `%2e` forms included, so a parsed `Request` cannot show them. The third
argument of `core.fetch(request, host, target)` is the request-target as the server received it, and it is required:
pass `null` where the runtime has no target. The core answers `400` (`invalid-input`) when the target's path, or with
`null` the `Request`'s own `url`, has a `.` or `..` segment, literal or percent-encoded, or a `\`, right after the
`hosts` check. A `\` is not a `pchar`, but URL parsing turns it into `/` for `http` and `https`. Tab, CR and LF are
removed first, as URL parsing does.

On Node the target is `req.originalUrl` (Express) or the incoming request's `url`.
Deno and workerd hand over `url` as received, so `null` still catches a dot segment and a `\` there; where the runtime
parsed it (Bun), the core serves the path as the runtime normalized it. The smokes assert this: `..` and `\` get
`400` on Deno and workerd and `200` on Bun, where Bun normalizes before the core sees the URL. A Worker on
`workers.dev` got `url` as sent too, over HTTP/1.1 and HTTP/2, in a check by hand; no smoke covers it, and a
custom-domain zone with Cloudflare's URL normalization is not checked.

A proxy or router in
front of such a runtime that admits, refuses or routes requests by path should decide on the normalized path, or
refuse a `.` or `..` segment (literal or percent-encoded) and a `\`, or it can admit one path while the core serves
another ("Paths a platform normalizes" in the security considerations of the [protocol draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-protocol-00.md)).

## Host allowlist

Before it parses the URL, the core answers `400` (`invalid-input`) to a request whose `Host` field is not exactly one
`uri-host [ ":" port ]` (RFC 9112 §3.2), an empty value (RFC 9112 §3.3) and the `, `-joined value of repeated lines
included. An IP literal must parse as an IPv6 address. A request with no `Host` field (HTTP/2, HTTP/1.0, a `Request`
built in code) is decided by its URL. The allowlist reads the URL's host, never the field. A provider that needs the
host reads the URL's, not the `Host` field, which can name another host.

The core answers `403` (`forbidden`) to a request whose host is not in `hosts`, before it checks the base path or
authenticates. The default is `localhost`, `127.0.0.1` and `[::1]`. Entries are lowercased, then must be a DNS name or
an IP literal, an IPv6 literal in brackets and compressed, with no port, scheme, path, userinfo or wildcard. The port of
the request is ignored, and matching is exact: there is no suffix match and no trailing-dot stripping. `hosts: ["*"]`
turns the check off, and must stand alone. `createCore` throws on an entry it cannot hold to this form, and when
`hosts` is not a non-empty array. A request whose URL does not parse, which a runtime can hand over from a `Host` it
did not validate, is `400` (`invalid-input`) before any of this.

## Cross-site requests

An unsafe request (any method but `GET`, `HEAD`, `OPTIONS` and `TRACE`) that is cross-origin is answered `403`
(`forbidden`) before the principal provider is asked, whichever provider is configured. A request is cross-origin
when `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`; without that field, when `Origin` is `null`
or its scheme, host and port differ from the request URL's. A request with neither field is not cross-origin, and
an `Authorization` field proves nothing. `origins` lists origins whose requests are allowed through; it is empty by
default. Each entry must equal `new URL(entry).origin` (scheme and host lowercase, no path, no trailing slash, no
default port) and is not `"null"`; `createCore` throws otherwise. Behind a proxy that ends TLS, the request URL
is `http:` while a browser's `Origin` is `https:`, so a browser that sends no `Sec-Fetch-Site` is refused on a
same-origin write unless the public origin is listed in `origins`. Setting `publicOrigin` does not change this check.

`origins` decides which requests are accepted. Once the application sends `core.cors`, for example through
`restactCors`, pages on those origins can also read the answers, so an origin listed only for its writes gains
that too. See [Cross-origin scripts](#cross-origin-scripts).

The application that mounts the core is trusted. Under a base path its pages share the core's origin, so this check
does not apply to them: script injected into a host page can call the mount with the user's credential. A host that
serves content it does not control on the same origin gives that content the same reach.

## Cross-origin scripts

`fetch` sends no CORS field. The application that mounts the core answers the preflight and sets the response
fields, and `core.cors` gives it what to send
([ADR 0048](../../docs/decisions/0048-cors-lists.md)). The Hono and Express adapters wrap it as `restactCors`
([mounting guide](../../docs/mounting.md#allow-calls-from-another-origin)).

| Member          | What it holds                                                                                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `origins`       | The `origins` option. No other origin is allowed.                                                                                                                                                                                                              |
| `allowMethods`  | `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`, whatever the core serves.                                                                                                                                                                                      |
| `allowHeaders`  | The request fields of the [CORS Header Fields registry](https://github.com/restact/restact/blob/main/registries/cors-header-fields.md) that bind every server or a token in `service.features`.                                                                |
| `exposeHeaders` | The response fields of the registry, chosen the same way. The list is the same for every path and verb.                                                                                                                                                        |
| `preflight`     | `(request) => Response \| null`. A `204` for an `OPTIONS` with `Origin` and `Access-Control-Request-Method` whose origin is listed and whose `Host` the core accepts, without authentication and on every path. `null` otherwise: pass the request to `fetch`. |

`cors` and its arrays are frozen. The fields that a verb declared in `httpVerbs.requestHeaders` are not in
`allowHeaders`.

## Authentication outcomes

The provider is asked once per request and its answer never falls back to the anonymous principal.

- A valid principal is served.
- `refuse` is `401` with `WWW-Authenticate`: the refusal's own challenge, or the provider's.
- A provider that throws or rejects is `503` (`unavailable`), with no detail from the error. On a verb call or a
  `POST /mcp` the `detail` says [nothing ran](#when-a-5xx-says-the-verb-ran), with `Retry-After: 1`.
- A malformed principal, a `refuse` with an unknown reason, or a `refuse` whose challenge is empty, not a string or
  not a legal header value, is `500` (`internal`). A `sub` that holds U+0000 or a lone surrogate is malformed.

`createCore` throws when the provider's `challenge`, or its optional `invalidChallenge`, is not a non-empty, legal
header value, or when `principal` is a Promise (`await bearerProvider(...)` first). The principal is copied and frozen after validation. The core drops the
`act` claim from `claims`, whatever its value, for a custom provider and for a principal passed to `invoke`, before it
uses the principal; a structured `act` is not a `500`. A provider must not derive `sub`, `roles`, `groups` or `scopes`
from `act`.

### Refusing a person

`refuseSubject` stops somebody whose account the host has closed or suspended:

```ts
const core = createCore({
  basePath: "/restact",
  runner,
  ...memoryStore(),
  principal, // refuseSubject needs a configured provider
  refuseSubject: (sub) => suspended.has(sub),
});
```

- `true` refuses the subject, and `false` lets it go on. The function may return a promise.
- The core asks it with the subject of each request that signs in. A refused request is `401` with
  `WWW-Authenticate`, as for a credential that fails verification: the core sends the provider's `invalidChallenge`,
  which `bearerProvider` sets, or its `challenge` when it has none. It never continues as anonymous. An anonymous
  request is not asked about. A custom provider that sends its own challenge for a bad credential sets
  `invalidChallenge` to the same value; otherwise a refused person can tell their `401` from the one for a bad
  credential.
- The core asks it with the owner's subject before a verb [runs as its owner](#runs-as-owner), whoever calls the verb
  and however the call arrives, a webhook delivery included. It asks again before each verb that such a verb calls with
  the owner's authority. A refused owner's verb does not run: `503` `unavailable`.
- A throw, a rejection, any other value, or no answer before the request's deadline is `503` `unavailable` in both
  places, and the host gets a line in `console.warn`.
- The core asks each time and keeps no answer, so a change holds from the next request or call. A verb that is already
  running is not stopped.
- Nothing is deleted. A refused person's verbs that run as their caller still run for others, and the rest runs again
  when the function stops refusing.
- The core sees the subject of a delegated request and not its actor. A provider that accepts delegated credentials
  refuses a refused actor itself.
- The principal that a host passes to `core.invoke` is the host's own choice and is not asked about.
- A non-function, or the option without a configured provider, throws a `TypeError` at construction.

A provider can refuse a sign-in too, but it is never asked about the owner of a verb that somebody else calls. See
[ADR 0051](../../docs/decisions/0051-refuse-subject.md).

### What the host sees

The caller's response says nothing about the cause, so the core tells the host process. A provider that returns
`claims: {}` where a `Map` is required answers `500` `internal` to the caller and prints this through `console.warn`:

```text
restact: the provider's principal was refused: claims must be a Map
```

The line names the member and the rule. It never holds a value from the principal, the provider's answer, a thrown
error or the request. A provider that throws or rejects answers `503` and prints
`restact: the provider's authenticate threw or rejected; its error is not logged`, so a host that wants the error logs
it in its provider. Each distinct line prints at most once per 60 seconds per core; the next one after that ends with
` dropped=<n>` when `n` were left out. The response to the caller does not change.

A line is `restact: `, a subject, `: ` and a rule. The subject is `the provider's principal was refused` for the
principal, `the provider's answer was refused` for the answer as a whole, and
`the principal passed to invoke was refused` for `core.invoke`. The rules:

| Rule                                                | When                                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `it must be an object`                              | the answer or the principal is null, a primitive, a function or absent                           |
| `refuse must be "unauthorized"`                     | `refuse` is present with any other value                                                         |
| `challenge must be a non-empty string when present` | the refusal's `challenge` is present and not a non-empty string                                  |
| `challenge must be a legal header field value`      | the `401` cannot carry it: a NUL, CR or LF inside it, or a non-Latin-1 character                 |
| `sub must be a string or null`                      | `sub` has another type, `undefined` included                                                     |
| `sub must not be empty`                             | `sub` is `""`                                                                                    |
| `sub must hold no U+0000 and no lone surrogate`     | `sub` holds either                                                                               |
| `roles must be an array`                            | likewise `groups` and `scopes`                                                                   |
| `roles must hold only strings`                      | likewise `groups` and `scopes`; an empty slot is not a string                                    |
| `claims must be a Map`                              | `claims` is not a `Map` of this realm                                                            |
| `claims keys must be strings`                       | a key is not a string                                                                            |
| `claims values other than act must be strings`      | a value under any key but `act` is not a string                                                  |
| `<member> threw when read`                          | reading `refuse`, `challenge`, `principal`, `sub`, `roles`, `groups`, `scopes` or `claims` threw |

The design and the alternatives are in [ADR 0006](../../docs/decisions/0006-principal-provider.md).

### The bearer provider

`bearerProvider` verifies a JWT with `jose` and needs the issuer, the audience, an algorithm allowlist (never `none`)
and either a `key` or a `jwksUrl`, not both; it throws without them. A `Uint8Array` key takes only `HS*` algorithms.
Every HMAC key, bytes or `CryptoKey`, must be at least as long as the hash output (RFC 7518 §3.2: 32, 48 or 64 bytes),
and an RSA key at least 2048 bits. A `CryptoKey` must be public or secret with the `verify` usage and takes only its own
algorithm (an `Ed25519` key takes `EdDSA` or `Ed25519`; `Ed448` is not supported by `jose`).

A JWK with an `alg` must
list only that algorithm, and one with a `use` must say `sig`. A JWK is imported once for each allowlisted algorithm and
checked the same way, so a config that cannot verify an algorithm it lists fails at construction. With `jwksUrl` or a
`Uint8Array` or `CryptoKey` key the call returns the provider; with a JWK `key` it returns a `Promise` of it.

A JWKS
timeout, a network error, a non-200 response or an invalid key set is `503`; an unknown `kid` is `401`. No
`Authorization` field is the anonymous principal. Any field it cannot verify is a `401`: another scheme, an empty or
malformed token, a repeated field, a failed signature, an expired token, or an `aud` that contains `restact-delegated`
(which is also refused as the provider's own `audience`). To run without an identity provider, the repository
[README](../../README.md) generates an HS256 key at start and signs its own token.

### Mapping claims

Identity providers name roles, groups and scopes differently, and `claims` maps them. This accepts a Keycloak token
(`realm_access.roles`), with scopes from the default `scope` string:

```ts
bearerProvider({
  issuer: "https://idp.example.com/realms/acme",
  audience: "my-api",
  algorithms: ["RS256"],
  jwksUrl: new URL("https://idp.example.com/realms/acme/protocol/openid-connect/certs"),
  claims: { roles: ["realm_access", "roles"] },
});
```

An Okta token carries scopes in `scp` as an array (Entra ID sends `scp` as a space-delimited string, which the same
mapping reads):

```ts
bearerProvider({
  issuer: "https://acme.okta.com/oauth2/default",
  audience: "my-api",
  algorithms: ["RS256"],
  jwksUrl: new URL("https://acme.okta.com/oauth2/default/v1/keys"),
  claims: { scopes: "scp" },
});
```

A string names one top-level claim exactly, dots included (`"cognito:groups"`, `"https://example.com/roles"`). An array
is a nested path. A claim named through `claims.scopes`, including `"scope"` itself, may be an array; with no `scopes`
mapping the `scope` claim must be a string. Each array element is one scope, and an element containing whitespace
is `401`. A mapping replaces the default name, so the top-level `roles` claim is
ignored once `roles` is mapped. A missing claim is an empty list; a claim of the wrong form, or a path through a value
that is not an object, is `401`. Construction throws on a `claims` that is not a plain object, an unknown key, an empty
string, an empty array, or a segment that is not a non-empty string; a value of `undefined` is absent.

The `act` claim (RFC 8693 actor) never reaches the principal. A token with an `act` of any type authenticates as its
`sub`, with the roles, groups, scopes and other claims it has without `act`, and no token is refused because of it. This
core advertises no extension that gives `act` a meaning (the draft names `delegated-tokens`), so `act` confers no
identity and no authority. A token that names an actor carries its subject's full authority here, so accept such tokens
only when that is intended (see "Authentication", and "Tokens that name an actor" in the security considerations, of the
[protocol draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-protocol-00.md)). Construction throws on a `claims` mapping that
reads it: the string `"act"`, or an array whose first segment is `"act"`. A nested `act` under another claim
(`["realm", "act"]`) and names such as `actor`, `act2` and `may_act` are ordinary claims.

## Object data and policy

[Who may do what](../../docs/access.md) explains access from the start, with recipes for sharing. This section is the
reference.

Objects are served at `<basePath>/act/<path>` with `GET`, `HEAD`, `PUT`, `DELETE` and `OPTIONS`; `PATCH` and `POST` are
`405`. `PUT` is a member-wise merge: the members the body names are written, the members it leaves out are kept, and a
`null` member removes its property (an unset one is a no-op, and a removal never deletes the object). A `PUT` without
`$policy` keeps the stored policy, and `"$policy": null` removes it (owner only); a `PUT` whose only member is `$policy`
or its removal is handled below. A `null` for `$owner` or any other `$` name is `400`.

The `If-Match` and
`If-None-Match` of a `PUT` or `DELETE` are compared against the caller's tag, the one a `GET` by that caller returns. A
caller who may write the object but not read it as written gets `200` (`201` on a create) with the members it sent and
no `ETag`. The creator owns the object, and ownership never changes.

The `ETag` is a strong tag: the hex HMAC-SHA-256 of
the object path, the RFC 8785 form of the members, the stored `$owner` and the stored `$policy`. It changes when any of
them changes and reveals nothing about owner or policy beyond that.

The key is the `etagKey` option, a string (its UTF-8
bytes) or a `Uint8Array` of at least 32 bytes; `createCore` throws a `TypeError` for any other key. Instances that serve
one store must share the key, and each store should have its own. Without the option, and with a writable object store,
`createCore` logs a warning once. The core then draws a random key on its first tag, so tags change on restart: an old
`If-Match` gets `412` and an `If-None-Match` gets a full re-read. Each Cloudflare Workers isolate is its own instance,
so the random default gives each isolate its own tags; set `etagKey` there.

### Query parameters on an object path

An object path that no accessor serves takes no query parameter but the [`_cascade`](#refuse-the-cascade) of a `DELETE`.
Any other is `400` `invalid-input`, with the name, cut at 64 characters, in the `detail` and in an `errors` entry, and
nothing changes. The value is never repeated.

- `access_token`, and a name starting with `_` that the protocol doesn't define, get the same answer whatever is at the
  path, on every method but `OPTIONS`. Only an anonymous write (`401`) and a write outside its
  [write scope](#write-scope) (`403`) are refused before it. Send a credential in the `Authorization` header.
- Any other name is refused once the caller may make the request, before `If-Match` and `If-None-Match` are evaluated. A
  caller who may not read the object, or may not write it, gets the `404` or `403` it gets without the parameter. A `PUT`
  to an object the caller may not read gets the `400` that a free path gives. `PATCH` and `POST` stay `405`.
- Where an [accessor](#bare-path-dispatch) serves the request, the rule is that of a
  [verb's route](#query-parameters-on-a-verbs-route): `get` and `list` take `input`, and an accessor that is an HTTP verb
  also takes what it declares in `request_query`.

### Size and path limits

`maxObjectBytes` (default 1 MiB) caps a request body, the object a `PUT` leaves after the merge, and an object's policy
as it is stored (the UTF-8 length of its JSON); any of these over it is `413` (`object-too-large`). It also caps a verb's
code, and a verb's policy after a `PUT` of the policy merges into the stored one or after a deploy with `exec` sets the
`execute` rule of an existing verb's policy; those are `413` (`payload-too-large`), and nothing is written. A policy
that a write keeps or removes is not measured.
`maxShapeChildren` (default 1000) caps the child keys one `shape` or `shapeAt` call examines, readable or not;
`createCore` throws a `TypeError` unless it is a positive integer.

`queryExaminedLimit` (default and minimum 10,000) caps the records one verb [`query`](#query) call examines: every object
the scan returns, reserved keys and objects the caller may not read among them, and every ancestor record read for
inheritance. `createCore` throws a `TypeError` for a value below 10,000 or one that is not an integer.

`maxPathBytes` (default 1024) caps an object path or a verb pattern in UTF-8 bytes, measured without its leading
slash. The answer depends on the entry point, and none of them reaches a store first:

- A path in the request URL over the cap is `400` (`invalid-input`, detail `path is longer than <n> bytes`, never the
  path), refused before authentication.
- On `POST /act/modules`, an over-long `verb` gets that same answer after authentication, because the route refuses an
  anonymous caller before it reads any parameter. An over-long `calls` edge is `400` (`invalid-input`) with the
  list's own detail, `parameter calls must be a list of at most 256 concrete routes`.
- On a verb route in the request URL, the pattern and the part after the verb (the segments after the verb segment)
  are each measured against `maxPathBytes`, and the verb name against 256 bytes, all before a second verb is
  answered `501`. An over-long name is `400` (`invalid-input`, detail `verb name is longer than 256 bytes`).
- A composed call to a target over the cap is `403` (`not-declared`), even if a stored record declares the edge.
- `core.invoke` returns `{ ok: false, status: 400, code: "invalid-input" }`.
- The object import gives its existing malformed-path answer.

The default is restactd's cap, so a path within the cap on one implementation is within it on the other. At the default
a store sees object keys of at most 1034 bytes (the core's own `/@secrets/<name>` records are the longest) and
patterns of at most 1024. A verb name is capped at 256 bytes, fixed; that limit is this implementation's own.
`createCore` throws a `TypeError` unless the option is a positive integer. A host that raises it past what its store can
index gets `503` for the longer keys.

A path is refused `400` if a segment, after percent-decoding, begins with `@` or is `.` or `..`, or is empty; `a%2Fb`
decodes to `/a/b`, two segments.

A path, verb route (`?verb=`, `calls`, a `PUT` of `:code`) or compose target that holds U+0000 or a lone surrogate is
refused before any store call. The data plane, `?verb=`, `calls`, `:code` and a `core.invoke` route answer `400`
`invalid-input`, a compose target `403` `not-declared`, and a path a verb names is not client-addressable (no read, no
write). The MCP tools `get_object`, `call_function` and `call_action` answer such a path with an `isError` result
carrying `400` `invalid-input`.

### Characters of a new path

The core checks the decoded path when creating an object, including a write from a verb. It checks the
object part of a route on deployment, on `PUT …:verb/code` and in each declared `calls` entry. The
same rule applies to native verb registrations and their declared calls. Check both in your host
configuration before upgrading. A restricted route in either makes `createCore` throw a `TypeError` at startup.

- An ordinary space (U+0020) is allowed inside a segment. A segment cannot start or end with one.
- The core refuses other spaces, line and paragraph separators, controls and format characters
  (Unicode categories Zs, Zl, Zp, Cc and Cf), default ignorable code points and the Braille blank (U+2800).
- A joiner (U+200C or U+200D) or variation selector is allowed immediately after a non-ASCII
  code point outside those groups. A joiner can also follow an allowed selector. U+FE0F is allowed
  between an ASCII digit, `#` or `*` and U+20E3 in a keycap.

The runtime supplies the Unicode properties. Names remain distinct by code point, with no normalization.
A refusal is `400 invalid-input` over HTTP. A verb can catch `invalid-input` from a write. If it lets
the error out, the call answers `422`. The detail explains the rule without quoting the path. A caller
denied both read and write gets the same answer as at an absent path.

**Upgrading an existing store.** No migration is required. Existing objects keep their permissions
for reads, listings, writes and deletes. Stored verbs still run, including through stored call edges,
and can be listed, read, given a new policy or deleted. They take no new code on a restricted route.
Choose a permitted name before moving or deleting a record you need to recreate.

### Owner quota

`ownerQuota` caps what one owner holds: `objects` and `objectBytes` (the UTF-8 bytes of the objects' data, measured as
`maxObjectBytes` measures it, policies left out), and `verbs` and `verbBytes` (the bytes of the verbs' stored code). Each
is a whole number from 0 to `Number.MAX_SAFE_INTEGER`, `0` included, and an absent member is no cap. The object is read
once, so changing it later changes nothing. A member it does not name, or a value that is not a whole number, makes
`createCore` throw a `TypeError`.

```ts
const core = createCore({
  // ...
  ownerQuota: {
    objects: 10_000,
    objectBytes: 256 * 1024 * 1024,
    verbs: 200,
    verbBytes: 8 * 1024 * 1024,
  },
});
```

The owner is the one recorded when the object or verb was created: the creator, whoever writes it later. A write that
would take its owner past a cap is `429` (`quota`) with no `Retry-After`, because stored data does not expire and waiting
never lets the same write through. The body is the usual Problem Details, and `errors` holds one entry for each cap the
write would cross, saying what frees room. It carries no figure and no owner. A write that does not grow what the owner
holds is never refused, so an owner over a cap, because the cap was lowered, can still replace, shrink and delete. A
`429` never replaces a `401`, `403`, `404`, `409`, `412` or `413`, and a caller who may not read an existing object gets
the answer a free path would give, which is `429` when its own figure is full.

What is counted:

- A `PUT` that creates an object adds one object and its bytes. A `PUT` that replaces one adds only the growth, charged
  to the stored owner even when someone else writes it. A policy-only `PUT` and a `DELETE` never read the owner's usage.
- A verb's `set`, `setAt`, `setAtIf`, `remove` and `removeAt` are charged the same way, the caller owning what it
  creates. A verb sees a refused one as the code `quota`; one it does not catch reaches the caller as the `429`. Writes a
  verb holds until it returns are checked at the commit, one at a time, so a refusal stops the commit as any other does.
  A held write that would create an object is also checked at the call, right after the
  [ancestor-creation guard](#the-ancestor-creation-guard), counted with the writes the run already holds in the order
  they commit. Refused there, it is a catchable `quota` and nothing is held. So a create that would pass a cap only
  until a later delete or a smaller value frees the room is refused at the write; delete first and create after where
  the commit order allows it. A write to an object the caller may neither read nor write is checked at the call the same
  way.
  A verb's `delete` and `deleteAt` are never refused for the quota and take the object off its owner's figures. In the
  check at the call, a delete held until the verb returns drops the writes held for its path and, for the caller's own
  stored object, gives back its room at the path's place in the commit order.
- A deploy that creates a verb adds one verb and the length of its code, and a redeploy adds the difference. The built
  artifact is not counted: its size follows the component's.
- The core's own `/@shared` records are not counted.

The caps are soft. The core reads the owner's usage before a write that grows it and writes after, so concurrent writes
for one owner can each pass the check and the owner can end over a cap by up to the number of those writes in flight.
Exact caps need a store commit that checks and writes together
([#264](https://github.com/restact/restact-js/issues/264)). Each growing write reads once before it is stored, so a
commit of several paths reads for each one, and the read goes through the request deadline like any store call. The
checks at the call add reads; several of them may share one, as
[ADR 0033](../../docs/decisions/0033-owner-quota.md#8-where-the-check-sits-and-the-deadline) describes.

Without authentication every caller is anonymous, and all of them share one owner's caps, so one caller can use them up
for everyone. Per-caller caps need a principal provider. The caps are not advertised in discovery.

Each store needs `usage` for the caps set on it: `createCore` throws a `TypeError` when `objects` or `objectBytes` is set
and a writable object store has none, and the same for `verbs` or `verbBytes` and the verb store. `memoryStore()` has
both, and `@restact/store-sql` answers from its owner indexes. [ADR 0033](../../docs/decisions/0033-owner-quota.md) has the
reasoning.

### The policy profile

[Who can be named](../../docs/access.md#who-can-be-named) explains the entries.

Policy is the simple profile ("The simple (MOO-style) profile" in the
[protocol draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-protocol-00.md)): `read`, `write` and
`delete`, each a matcher or a list of them (any one admits), set through `$policy` on a `PUT`. A `$policy` must name
`read`; an omitted `write` or `delete` is the owner's. Matchers are `public`, `owner`, `sub:<id>`, `role:<r>`,
`group:<g>`, `scope:<s>` and `claim:<k>=<v>` (the claim's RFC 8785 text for a number or boolean). A list is never empty:
`["owner"]` admits nobody else. There are no deny rules and the core does not advertise `policy-deny-rules`, and it
applies no inheritance, so `inherit` takes only `false`.

A `$policy` that omits `read`, or holds an empty list, an unknown matcher (`prop:` and `readers:` included), an
`inherit` other than `false`, a `deny` member or any other member is `400` `invalid-input`, and nothing of the request
is stored. The `detail` names the list or member at fault and never repeats a matcher. `PUT …:verb/policy` refuses an
empty list, an unknown matcher and an unknown member (`inherit` included) the same way. Its body is a patch, so it may
omit any action. An empty list in a native verb's `policy` or in a data property's `acl` makes `createCore` throw a
`TypeError`.

The matcher `claim:act=<v>` is accepted in a written policy and in a stored one, and it matches no caller, because the
`act` claim is never on a principal. The other matchers in the same list keep working. The same holds for a verb
policy and for data-property access lists.
A stored policy the core cannot parse, with a member outside the profile, a stored `deny`, or a present `null`
or non-profile value, is `503`. In an object's stored policy an empty list is the owner's alone, as an omitted one is,
and `inherit` is ignored. In a verb's stored policy an empty `execute` or `write` admits nobody, the owner included, and
an empty `read` admits nobody but the owner, who may always read the verb.

### An object without a policy

An object that stores no `$policy` is its recorded owner's: only the owner reads, writes or deletes it, and its answers
to `GET` and `HEAD` carry `Cache-Control: private`. To let everyone read it, the owner sends `{"$policy":{"read":["public"]}}`.
`"$policy": null` returns an object to this default. Where no owner is recorded, which includes what an anonymous caller
creates, everyone reads it. A core without a principal provider records no owner, so there everyone reads, writes and
deletes. An object a verb creates is private in the same way, to the principal the verb runs as, and a verb cannot
set `$policy`.

The default is the same for `GET`, `HEAD`, `PUT`, `DELETE`, the MCP `get_object` tool and every `obj` call in a verb.
To another caller the object is hidden. `GET`, `HEAD` and `DELETE` answer `404`, whatever precondition they carry. A
`PUT` is refused as a free path refuses it, and is `404` where a free path would take it with `201`. A failed precondition
on a `PUT` is `412`, and an anonymous write is `401`. In a verb, a read finds nothing, and a write is refused as at a
free path, or as `not-found` where a free path would take it. The default also covers
[property inheritance](#declared-data-properties): an ancestor without a policy hands its values only to its own owner. A secret
whose record stores none is readable by its owner alone, so [webhook verification](#webhook-verification) accepts
it only for a verb of that owner. With your own lookup (`secrets.resolve`), that function decides and no object policy is
read. A webhook delivery that does not run as its owner reads nothing from that owner's objects
without a policy, and a [site check](#site-checks) reads one only where the request's caller is its owner. A store of your
own that returns an owner and no policy serves a private object. Its `owner` must be a string or `null`: with no policy
stored, anything else is `503`.

### Setting a policy

Only the owner may set `$policy`; the creator at a free path is the owner. A `PUT` whose only member is `$policy` or
`"$policy": null` is the owner's `manage` action: it needs no `read` or `write` grant, keeps the stored members, and
answers `204` with no body and no `ETag`; `If-Match` and `If-None-Match` still apply. A non-owner who may read the
object gets `403`, one who may not gets the answer a free path gives, and nothing is written. A `$policy` replaces the
stored policy as a whole, and `"$policy": null` removes it. Ownership is fixed: `$owner` may only restate the
owner (a `$owner` that is not a string is `403`, `null` is `400`, and any other name than the owner's is `403`), and an
`owner` member in `$policy` is `400` like any other unknown member. The core does not serve a policy back: reading an
object's policy is an optional feature it does not offer.

### Reads the caller may not make

A caller who may not read an object gets the answer the same request gets at an absent path. That is usually `404`,
and `403` only where a free path answers `403` too, such as a `$owner` that names someone else. A request the caller
is authorized to make proceeds whether or not it may read: `PUT` needs `write`, `DELETE` needs `delete`.

### Request bodies and preconditions

A non-empty `PUT` body needs exactly one `Content-Type`, and it must be `application/json`, `text/json` or a `+json`
type, with no `charset` other than `utf-8`. Any other type or charset, a list of types, or no `Content-Type` is
`415` (`invalid-input`) before any store call. The core does not advertise `binary-values`.

Preconditions follow RFC 9110. `GET` and `HEAD` answer `412` to an `If-Match` that does not match. `PUT` at an absent
path with `If-Match` is `412`; `DELETE` there is `404` whatever it carries. A caller who may not read has no
representation to name, so for it `If-Match` never matches (`412`, nothing written) and an `If-None-Match` tag never
matches; `If-None-Match: *` is judged against existence. A write that loses the compare-and-swap is tried up to three
times, each decided from a fresh read, then answered `409` (`conflict`). A successful `PUT` from a caller who may not
read the object as written carries no `ETag`, since the tag would name a representation that caller cannot see
("Refusing a caller who may not read" in the [protocol draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-protocol-00.md)).

A request body that nests JSON containers deeper than 64 (the top level is 1), or holds a lone surrogate in a string or
member name, is `400` before anything is stored. `identityFields` of a provider must be legal header field names
(RFC 9110 tokens); `createCore` throws on any other entry.

## Object binding

A verb is bound to the object at its pattern. With a principal provider configured, `createCore` enforces that
binding by default: a verb deploys only on an object that exists and that the deployer owns.

```ts
const core = createCore({
  basePath: "/restact",
  runner,
  ...memoryStore(),
  principal, // a configured provider, so objectBinding defaults to "strict"
  operator: (principal) => principal.sub === "ops@example.com", // may deploy at root scope
});
```

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke() { return 1; }' "$BASE/act/modules?verb=demo:one&kind=function"   # 409 object-binding
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data '{}' "$BASE/act/demo"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke() { return 1; }' "$BASE/act/modules?verb=demo:one&kind=function"   # 201
```

See [the object binding decision](../../docs/decisions/0027-object-binding.md) for the rules and their rationale.

### Options

- `objectBinding` is `"implicit"` or `"strict"`; any other value throws a `TypeError`. Absent, it is `"strict"` when the
  provider is configured and `"implicit"` otherwise. `strict` without authentication is accepted: every caller is the
  anonymous principal, so the check reduces to "the anchor exists".
- An explicit `"implicit"` with a configured provider logs one `console.warn` at construction. Under `implicit`, any
  principal who may deploy can bind a verb above another principal's objects.
- `operator` is a synchronous function of a principal. A non-function throws a `TypeError`. It is read only when the
  provider is configured, and without it nobody may deploy at root scope.

Under `strict`, discovery reports `service.objectBinding: "strict"` and the feature `object-binding`, plus
`ancestor-creation-guard` when the provider is configured. Under `implicit` it reports neither.

### Root scope and the operator

A pattern is at root scope when it is `""` (`:ping`) or begins with `{id}` (`{id}:ping`, `{id}/x:ping`). Such a verb
reaches every object. On a configured provider, in both modes, `POST /act/modules` and `PUT …:verb/code` at root scope
are `403` `forbidden` for anyone but an operator, whether or not a verb is defined there. The refusal reads nothing
stored and comes after the anonymous `401`. Invocation, reads, `PUT …:verb/policy` and `DELETE …:verb/code` are not
gated this way.

An operator removes a root-scope verb with `DELETE …:verb/code` without owning it, which is how a verb left by a former
operator is cleaned up.

`operator` receives a frozen copy of the principal with its subject alone: `roles`, `groups`, `scopes` and `claims` are
empty, so it cannot admit by role. It runs at most once per request, and a throw or any return other than `true` means
no. It is never asked for the anonymous principal, and never for a principal that arrived with a reduced credential:
the core marks a principal whose provider output carried no `act` claim as holding full authority, and only a marked
principal reaches `operator`. A host provider that accepts a reduced credential must signal it with an `act` claim.

### Who may create an object

By default any signed-in caller may create an object at a free path. `mayCreate` limits that:

```ts
const core = createCore({
  basePath: "/restact",
  runner,
  ...memoryStore(),
  principal, // mayCreate needs a configured provider
  mayCreate: (principal, path) => principal.roles.includes("editor") || path.startsWith("/drafts/"),
});
```

- The core asks it before it creates any object, below a stored one too: for a `PUT`, for a verb's write, for a native
  verb's write and for a call through `/mcp`. A write that is held until its verb ends is asked at the call and again
  at the commit. A write to a stored object is not asked, unless the caller may neither read nor write that object: then
  it is asked and answered as a free path is.
- It is a synchronous function. Only `true` admits. Any other value, a promise or a throw refuses. A non-function, or the
  option without a configured provider, throws a `TypeError` at construction.
- `principal` is a copy of the principal the write runs as, with its roles, groups, scopes and claims. A verb that
  [runs as its owner](#runs-as-owner) has the owner's subject alone. A delegated request is judged as the person it acts
  for. An anonymous caller creates nothing and is never asked about.
- `path` is the object's path with a leading `/`, such as `/drafts/1`. Creating a [secret](#secrets) at
  `/secrets/drafts/1` asks with the same `/drafts/1`.
- The refusal is `403` `forbidden`, and a verb gets `forbidden`, which it can catch.
- Under `strict` binding a verb needs an object that its deployer owns, so this limits deploys at new paths too. Under
  `implicit` a deploy creates no object and is not asked about.
- The core's own shared records are not asked about, and neither is a record that the host writes to its store.

See [ADR 0050](../../docs/decisions/0050-may-create.md).

### Whose verbs may run for others

By default a verb runs with the authority of whoever calls it, so a signed-in person who calls somebody else's verb lets
that code read and write what they may. `trustedAuthor` limits that to authors the host trusts:

```ts
const core = createCore({
  basePath: "/restact",
  runner,
  ...memoryStore(),
  principal, // trustedAuthor needs a configured provider
  trustedAuthor: (sub) => sub !== null && staff.has(sub),
});
```

With it, a verb runs only when one of these is true:

- It is a native verb, or it [runs as its owner](#runs-as-owner).
- It would run as nobody: the caller is anonymous, or the call is a webhook delivery to a verb that runs as its caller.
- It is granted neither `object` nor `compose`, so it can do nothing with the caller's authority.
- The person it would run as owns it and saved its current code.
- Its owner saved its current code with a full, not delegated, credential, and `trustedAuthor` answers `true` for the owner.
- It has no owner and no recorded writer, and `trustedAuthor` answers `true` for `null`.

Any other call is `403` `forbidden`, and nothing of the verb runs. A composed call gets `forbidden`, which the calling
verb can catch.

- The core asks about each verb in a call, after its `execute` check: a direct call, a composed call, an accessor, a call
  through `/mcp` and `core.invoke`. A refused accessor does not fall back to the stored data.
- Discovery, the MCP list and `shape` leave out a verb that the caller would be refused. Its owner still sees it.
- A deploy, or a write of a verb's code, is not refused. When the stored verb would be refused to signed-in callers other
  than its owner, the answer says so in `warnings`, with what to change.
- When somebody else saves the code of a verb with `object` or `compose`, it is refused to every signed-in caller, its
  owner included. The owner ends that by saving it again: it then runs for the owner, and for others if the owner is
  trusted.
- It is a synchronous function. Only `true` trusts. Any other value, a promise or a throw does not. A non-function, or the
  option without a configured provider, throws a `TypeError` at construction.
- It holds for the whole path tree and says nothing about who may deploy.
- It does not cover what a caller types into a verb, or what a trusted author's code does.

See [ADR 0052](../../docs/decisions/0052-trusted-author.md).

### The anchor

The anchor of a pattern is its deepest concrete ancestor: the literal segments before the first `{id}`.

| Pattern           | Anchor      |
| ----------------- | ----------- |
| `a/b`             | `/a/b`      |
| `counters/{id}`   | `/counters` |
| `counters/{id}/x` | `/counters` |
| `ws/1/{id}/{id}`  | `/ws/1`     |
| `""`              | none        |
| `{id}`, `{id}/x`  | none        |

Under `strict`, a define, a replace or a `policy` write needs its anchor to exist, to be owned by the caller and to
admit the caller's `write`. An anchor the caller may not read, such as another owner's object with no `$policy`,
answers like an absent one. A pattern that begins with `{id}` is `409` `object-binding`, because it has no anchor. A
`PUT /a/b/c:verb/code` writes the definition on the exact pattern `a/b/c`, so it is anchored at `/a/b/c` whatever
definition it shadows. Resolution and invocation never read the anchor.

Removal needs less: `DELETE …:verb/code` needs the verb's own owner check and the anchor's `write` rule, not ownership
of the anchor, and a code delete at a `{id}`-first pattern skips the binding step and goes to the owner check.

### Refusals

| Case                                                   | Answer                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| Root scope, caller is not an operator                  | `403` `forbidden`                                          |
| `{id}`-first pattern (not a code delete)               | `409` `object-binding`                                     |
| Anchor absent                                          | `409` `object-binding`, naming the anchor                  |
| Anchor the caller may read but may not bind or remove  | `403` `forbidden`, naming the anchor and the right needed  |
| Anchor the caller may not read                         | the absent answer: `409` `object-binding`, identical       |
| Create that `mayCreate` does not admit                 | `403` `forbidden`                                          |
| Create above another principal's objects               | `409` `ancestor-claim`                                     |
| Object `DELETE` while a verb there runs as its owner   | `409` `object-binding`, with `restact_blocking_verbs`      |
| Object `DELETE` with `_cascade=refuse`, any verb there | `409` `object-binding`, with `restact_blocking_verbs`      |
| A read of the anchor, the cascade or the guard fails   | `503` `unavailable`, `504` past the deadline; never a pass |

A caller who holds `delete` on an object but may not read it gets the absent body after the cascade's listing reads,
so that answer takes a little longer than a plain absent one.

The binding answer comes after every refusal that depends on nothing stored (a component that does not compile,
source that does not parse, a body over the cap) and before every check on stored state. The call-graph check for
`calls` runs after the authority decisions, so a redeploy by a caller without the verb's `write` is `403` in both modes.

### The cascade

Under `strict`, an object `DELETE` also removes every definition anchored at the object. The caller must own each of
them and the object's `write` rule must admit the caller; otherwise the answer is `403` to a reader and `404` to a
non-reader, and nothing is removed. The verbs and the object go in one step, and a deploy that lands before it makes the
cascade start again with everything still in place. On a store without [`deleteBound`](#store-members) the verbs go one
by one, then the object. Under `implicit` a `DELETE` removes data only.

A verb's [`delete`](#deleting-an-object) never removes a verb: any anchored one refuses it.

A verb that [runs as its owner](#runs-as-owner) never goes with the object. While one is anchored there, the `DELETE` is
`409` `object-binding` and removes nothing:

```json
{ "status": 409, "restact_code": "object-binding", "restact_blocking_verbs": ["pets/fido:guard"] }
```

`restact_blocking_verbs` names at most 16 of them, in the form discovery uses for `route`. Delete each listed verb with
`DELETE …:verb/code`, then the object, and repeat if the answer lists more. The refusal comes after `403`, `404` and
`412`, so only a caller who may remove every one of the verbs sees the list. A stored record that carries `runsAs` counts
on a host without the option too, where discovery omits it. If such a verb is deployed while the `DELETE` runs, the
answer is the same `409` and nothing is removed, except that on a store without [`deleteBound`](#store-members) ordinary
verbs may already be gone.

#### Refuse the cascade

A client that may delete data and not code asks that no verb go with the object:

```http
DELETE /restact/act/pets/fido?_cascade=refuse
```

While any verb is anchored at the object, the answer is `409` `object-binding` and nothing is removed.
`restact_blocking_verbs` then names every kind of verb there, at most 16, and not only those that run as their owner. With
no verb there the object goes, `204`. A verb deployed during the request is refused in the same way, or its deploy finds no
object. This holds on every store, with or without `deleteBound`.

- Every other refusal comes first and is the one the `DELETE` gets without the parameter: `401`, `403`, `404`, and `412`
  for an `If-Match` that fails. The caller must own every verb there to get the `409`, so it names no verb that is
  hidden from them.
- An inherited verb is anchored at its ancestor. It is not listed and does not block.
- Under `implicit` binding, and where a [`delete` accessor](#accessor-names) serves the request, a `DELETE` removes no verb
  and the parameter changes nothing. The accessor is not told of it.
- `refuse` is the only value, and may be repeated. Another value, or two different ones, is `400` `invalid-input` naming
  `_cascade`, decided before authentication. So is the parameter on any other method of an object path, on a verb and on a
  verb property. `OPTIONS` ignores it.

The core advertises `delete-refuse-cascade` while the object store is writable. Check for the token before you send the
parameter: a server without it may ignore the parameter and delete the verbs.

### The ancestor-creation guard

Under `strict` with a configured provider, creating an object is `409` `ancestor-claim` when an object strictly below
the path has another owner (an `owner` of `null` counts as another), or when more than 1000 objects lie below. The
detail is one fixed sentence that names no object or owner. The guard covers the data-plane `PUT` and the creates a
verb makes through the [object import](#the-object-import): an unbuffered `setAt` to another path gets the refusal as
that write's error. A held write that would create an object runs the guard when it is made, where the refusal is that
write's catchable error and nothing is held, and again at the commit, where the frame answers `409` if another
principal's object has appeared below since. So an HTTP verb that deletes another owner's object cannot create above it
in the same call: the delete is not committed yet. It takes two calls. There is no operator exemption. The core's own
`/@shared` records are outside the guard.

### Store members

Under `strict` a writable store pair needs four optional members, and `createCore` throws a `TypeError` that names the
missing one and the opt-out `objectBinding: "implicit"`:

| Member                                    | On            | Used for                                                                                                   |
| ----------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------- |
| `putBound(rec, ifVersion, anchor, opts?)` | `VerbStore`   | one atomic write of a verb and the anchor's new version; `false` on a loss                                 |
| `anchors`                                 | `VerbStore`   | the `ObjectStore` `putBound` versions and `deleteBound` deletes from; it must be the `objects` store given |
| `anchored(path, cursor?, opts?)`          | `VerbStore`   | the headers anchored at a path, in pages, for the cascade                                                  |
| `foreignBelow(path, owner, limit, opts?)` | `ObjectStore` | `"none"`, `"found"` or `"bound"`, reading at most `limit + 1` records                                      |

A `VerbStore` may also have `deleteBound(anchor, opts?)`: one atomic delete of the object at `anchor.path`, only at
`anchor.version`, with every verb anchored there. It answers `false` on a loss and then removes nothing. Under `strict` the
core calls it for an object `DELETE` in place of `deleteObject` and `VerbStore.delete`, so a store pair that wraps either of
those wraps `deleteBound` too, or leaves it out. A `DELETE` with `_cascade=refuse` has no verb to remove and calls
`deleteObject`.

`memoryStore()` and `@restact/store-sql` implement all five; `@restact/core/contract` tests them. On `memoryStore` the
guard reads the keys below the new path; one more than eight segments deep reads the keys below its eighth-segment
ancestor. The index behind this takes up to a few KiB for each object, which `usage` does not count. The store-sql costs are in its [README](../store-sql/README.md#object-binding).

A deploy bumps its anchor's version, so a data-plane write that races it can lose its compare-and-set and retry, and a
busy anchor can make a deploy `409` `conflict` after three attempts. Entity tags do not change.

### Switching a store to strict

Switching a store that already holds verbs from `implicit` to `strict` checks nothing in it. A verb on an absent anchor
waits for its anchor to be created. A verb on an object that another principal owns keeps running there, and the
object's owner can remove neither the verb (that needs the verb owner's authority) nor the object (the cascade refuses)
until the store is cleaned under `implicit`. An audit helper is tracked in
[#305](https://github.com/restact/restact-js/issues/305), and the spec question is
[restact/restact#207](https://github.com/restact/restact/issues/207).

## Verbs: deploy and properties

Send source in the body of `POST <base>/act/modules`. The query string names the route
and describes how the verb should run. For a working example, [install the shelf filter](../../README.md#add-the-filter).

```http
POST /restact/act/modules?verb=shelf:fits&kind=function
Content-Type: text/javascript
```

With [strict binding](#object-binding), create the object first. For `shelf:fits` that’s
`shelf`. For `pets/{id}:feed` it’s `pets`.

- **201 Created** means you now own the verb, and only you can read, run or replace it.
  `exec=public` lets everyone run it. Its source stays yours alone until you open `read` with
  a [`PUT …:verb/policy`](#verb-properties). Keep secrets out of it all the same. With no
  authentication configured, every caller is the same anonymous owner and may do all three.
- **200 OK** means you replaced an existing verb. Its write policy determines who can
  replace it. The owner and policy stay in place. Only the owner can change `execute`
  with `exec`. Anyone else who sends `exec` gets `400`.

Every upload names its `kind`, a replacement included. One that leaves it out gets `400`
`invalid-input` naming the parameter and its two values, and nothing is deployed.

To create a verb and never replace one, send `If-None-Match: *`:

```http
POST /restact/act/modules?verb=shelf:fits&kind=function
Content-Type: text/javascript
If-None-Match: *
```

If `shelf:fits` is already defined, the answer is `412` `precondition-failed` and nothing
changes. A definition that `shelf` only inherits doesn't count. A caller who couldn't replace
the verb gets that refusal instead (`401`, `403` or `409`). Of several such uploads at once,
one creates the verb. An upload takes no other precondition: another `If-None-Match` value,
or any `If-Match`, is `400` `invalid-input`, for a new verb too, and nothing is stored. It is
decided at the same point as the `412`, so a caller who may not write the verb gets that refusal.
The core doesn't advertise `verb-conditional-requests`, which also covers entity tags and
`If-Match` on the verb properties.

To replace just the program, use [`PUT …:verb/code`](#verb-properties). A `PUT` on the verb's
own address is refused, `405` with `Allow` or `404` where there is no verb, and the `detail`
names both requests. A read-only registry serves neither, so it sends no such `detail`.

### Presentation verbs

A [presentation verb](https://github.com/restact/restact/blob/main/draft-byrd-restact-presentation-00.md)
returns a description of a view for a client to render. The core serves the document.
It ships no renderer.

Deploy a function with `produces=application/vnd.restact.ui%2Bjson`. The `%2B` encodes
the literal plus in `application/vnd.restact.ui+json`. Discovery, `meta` and the MCP
verb listing show `"role": "view"` when the stored kind is `function`, the declared
`produces` matches that type (ignoring case and media type parameters), and the name
is neither an accessor nor a lifecycle hook.

The core computes the role and ignores any stored `role`. An action already in the store
never gets a view role. A new action, including an HTTP action, gets `400 invalid-input`
if it declares this type in `produces` or `http_produces`. The error names the parameter and the server stores nothing.

### Deploy parameters

Use each parameter at most once. An unknown or repeated parameter gets `400`. Check
[discovery](#discovery-document) for options that depend on a server feature.

| Parameter                                                                | What to send                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `verb`                                                                   | Required route, for example `shelf:fits` or `pets/{id}:feed`.                      |
| `kind`                                                                   | Required. `function` for GET or `action` for POST.                                 |
| `exec`                                                                   | `public` or `owner`, who may invoke the verb. A new verb starts as `owner`.        |
| `produces`                                                               | One response media type. Use a legal header value (ASCII 0x20–0x7E and tab).       |
| `lang`                                                                   | Source media type. Must agree with `Content-Type`; required when that is absent.   |
| `description`                                                            | Up to 4096 characters for callers and agents.                                      |
| `input_schema`, `output_schema`                                          | [JSON Schema declarations](#verb-schemas) for clients.                             |
| `wall_ms`                                                                | Positive integer milliseconds. The server caps it at 30,000.                       |
| `mem_mb`                                                                 | Positive integer MiB. See the language limits below.                               |
| `fuel`                                                                   | Positive integer compute budget for WebAssembly components. JavaScript gets `501`. |
| `requires`                                                               | Comma-separated feature tokens the server must support.                            |
| `object`, `compose`                                                      | `allow` or `deny`. `allow` is `400` where the [host grants none](#grant-ceiling).  |
| `event`, `llm`, `webhook`                                                | `deny` only. This core has none of the three, so `allow` gets `400`.               |
| `calls`                                                                  | Routes the verb may call. Requires [composition](#composition).                    |
| `runs_as`                                                                | `caller` or `owner`. Requires [`runsAsOwner`](#runs-as-owner).                     |
| `http`, `request_headers`, `request_query`, `http_produces`, `redirects` | Require [HTTP verbs](#http-verbs).                                                 |
| `verify`, `verify_secret`                                                | Require [webhook verification](#webhook-verification).                             |

A verb without `produces` answers the default of its current code: `application/json` for a script and
`application/octet-stream` for a [component](#webassembly-components). The deploy answer, discovery, `meta` and the MCP
verb listing show the script default and leave `produces` out for a component. The default is never stored, so it follows
the code: after a `PUT …:verb/code` that replaces a script with a component, a verb that declares no `produces` answers
`application/octet-stream`. A redeploy without `produces` drops an earlier declared type. A returned string is sent as it is, not
JSON-encoded, so a verb that returns text sets `produces=text/plain`, and a verb that returns bytes sets its own type.
A [native verb](#native-verbs) that declares none answers `application/octet-stream`.

#### Routes and encoding

Query parameters use form encoding. A raw `+` means a space, so write a literal plus
as `%2B`. The core decodes each value once. For example, `verb=a%5Cb%3Ax` and the path
`/a%5Cb:x` name the same verb on the object `a\b`. Both `a/:x` and `a:x` name `x` on `a`.
A malformed escape such as `%zz` stays literal. Invalid UTF-8 after decoding gives
`400 invalid-input` naming the parameter.

The names `get`, `list`, `set`, `create`, `update` and `delete` require
[accessors](#accessor-names). Lifecycle hook names (`on...`) stay reserved. A refused
name gives `400` naming `verb`. An accessor with a redirect grant other than `none`
gets a refusal naming `redirects`.

#### Grants and requirements

`allow` stores no extra grant. The host still decides what the verb can use.
With `object=deny`, `obj.path()` and reads return no value, and writes fail with
`forbidden`. Discovery shows the resulting interfaces and no `grants`; [`meta`](#verb-metadata) also lists the
capabilities the verb is granted.

A request that denies every capability the verb does not need works here and on any
other REST:ACT server:

```sh
curl -X POST -H 'content-type: text/javascript' \
  --data 'function invoke() { return 1; }' \
  "$BASE/act/modules?verb=demo:one&kind=function&compose=deny&object=deny&event=deny&llm=deny&webhook=deny"
```

The core has no `event`, `llm` or `webhook` capability. It accepts `deny` for each and
stores nothing, because there is nothing to withhold. `allow` for one of them is
`400` `invalid-input` naming the parameter, and nothing is deployed: a verb that needs
the capability cannot work on this server.

The same answer meets `compose=allow` on a host that grants no compose (a
[`grants` ceiling](#grant-ceiling) that denies it, or a runner that cannot run a child,
as in process) and `object=allow` on a host that grants no object (a ceiling that denies
it, or a runner and stores over which no read binds). Leave the flag out, or send
`deny`, to deploy there. On a host with the read tier `object=allow` deploys and the
verb gets the read tier.

The answer to a deploy is the verb's [`meta`](#verb-metadata) plus `imports`, the capabilities in `grants` as the
interface ids `capabilities.interfaces` uses. `imports` is
`["rest-act:plugin/compose", "rest-act:plugin/object"]` on a host that grants both and
`[]` for the request above. The answer of a `PUT …:verb/code` has the same members.

A redeploy that leaves a flag out keeps what the verb's record holds. A verb deployed
with `object=deny` stays without `object` until a redeploy says `object=allow`.
Replacing the code alone changes no grant.

Use lower kebab-case tokens in `requires`. An invalid entry, including an empty entry
in a list, gives `400`. The core removes duplicates, sorts the tokens and returns
`501` for the first unsupported token in that order.

#### JavaScript limits and validation

Send UTF-8 JavaScript. An unsupported language or charset gets `415`, invalid UTF-8
source gets `400`, and source over 256 KiB gets `413`. Code and policy bodies also
have the [`maxObjectBytes` limit](#size-and-path-limits).

The core caps the JavaScript heap at 24 MiB. Both bundled runners report `heapCap`
and receive the stored limit as `heapBytes` on every call. A runner without `heapCap`
answers `501` on deployment or invocation with a lower limit. Replacing a component
with a script also gets `501` if the component carries fuel, a memory limit below
1 MiB, or a limit below 24 MiB on a runner without `heapCap`.

If the runner implements `validate(source)`, the core calls it after the deployment
checks and before storing code. A failure leaves the store unchanged.

| Validation result                            | Response                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Syntax error                                 | `422 invalid-source` with the parser’s message, including line and column where available |
| Memory limit                                 | `422 invalid-source` with “the runtime ran out of memory parsing the source”              |
| Other failure, exception or rejected promise | `503`                                                                                     |
| Runner has no `validate`                     | The core stores the script without parsing it.                                            |

A source nested deeper than the parser's stack gives the memory-limit row on every driver, never the syntax-error row:
the runner reports that overflow as a syntax error, and `@restact/runner` maps it to `memory-limit`.

#### WebAssembly limits and validation

A component (`application/wasm`) requires a runner with `wasmVerbs` and an `artifacts`
store. Without both, deployment gets `501`. The body limit is the smaller of
`maxObjectBytes` and the driver’s `maxComponentBytes`. The core checks the component
and its imports before storing anything. It caps stored fuel at 1e11 and memory at
512 MiB. See [WebAssembly components](#webassembly-components) for driver-specific limits.

A component with `http=true` runs in mode `0x03` with the frame’s `request` and
`response`. After checking authorization, `PUT …:verb/code` rejects a component
importing either interface if the verb, its own or inherited, lacks that declaration.
The response is `400` naming `http`. With no verb to edit or override it is `404`.

### Verb schemas

A deploy can declare what a verb's input and output look like, as JSON Schema. The core advertises `verb-schemas` while
the VerbStore is writable. This deploys the action `greet`, which reads a JSON body, with a description and both
schemas (`--url-query` needs curl 7.87 or later and percent-encodes each value). `BASE` and `TOKEN` are as in
[Getting started](../../docs/getting-started.md), and the object `demo` must exist (`PUT $BASE/act/demo` with body
`{}`):

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) { return { greeting: "hello, " + JSON.parse(input).name }; }' \
  --url-query 'verb=demo:greet' --url-query 'kind=action' \
  --url-query 'description=Greets one name.' \
  --url-query 'input_schema={"type":"object","properties":{"name":{"type":"string","minLength":1,"description":"The name to greet."}},"required":["name"]}' \
  --url-query 'output_schema={"type":"object","properties":{"greeting":{"type":"string"}},"required":["greeting"]}' \
  "$BASE/act/modules"
```

The answer is `201`. `POST $BASE/act/demo:greet` with the body `{"name":"world"}` then answers `{"greeting":"hello, world"}`.

`GET …:verb/meta` describes the verb:

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/act/demo:greet/meta"
```

```text
{"route":"demo:greet","verb":{"name":"greet","kind":"action","produces":"application/json","description":"Greets one name.","inputSchema":{"type":"object","properties":{"name":{"type":"string","minLength":1,"description":"The name to greet."}},"required":["name"]},"outputSchema":{"type":"object","properties":{"greeting":{"type":"string"}},"required":["greeting"]},"capabilities":{"interfaces":["rest-act:plugin/compose","rest-act:plugin/host","rest-act:plugin/object"]}},"owner":"dev-user","grants":["compose","object"]}
```

See [Verb metadata](#verb-metadata) for the members. The verb's discovery entry (`GET $BASE/.well-known/restact`) and
its entry in the MCP `list_verbs` tool carry the same `route` and `verb`, plus [`ownedByCaller`](#ownedbycaller) where
the token is advertised, and no `owner` or `grants`:

```json
{
  "route": "demo:greet",
  "verb": {
    "name": "greet",
    "kind": "action",
    "produces": "application/json",
    "description": "Greets one name.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "name": { "type": "string", "minLength": 1, "description": "The name to greet." }
      },
      "required": ["name"]
    },
    "outputSchema": {
      "type": "object",
      "properties": { "greeting": { "type": "string" } },
      "required": ["greeting"]
    },
    "capabilities": {
      "interfaces": ["rest-act:plugin/compose", "rest-act:plugin/host", "rest-act:plugin/object"]
    }
  },
  "ownedByCaller": true
}
```

A schema is documentation. The core validates no invocation and no response against it, it changes nothing about
authorization or invocation, and a verb still treats its input as untrusted. A schema is written by whoever deployed the
verb and is shown to every caller who may see the verb, so a client that gives one to a model attributes it to the
deployer and treats it, every `title` and `description` inside it included, as untrusted input.

What a value may be:

- `input_schema` and `output_schema` each take the schema's JSON text, an object or a boolean, and an empty value
  declares none. Each is at most 8192 bytes once decoded and nests at most 60 levels.
- JSON Schema draft 2020-12. A `$schema` member is accepted at the root only, and only as
  `https://json-schema.org/draft/2020-12/schema`. `$ref` is `#` or `#/` and a JSON Pointer to a subschema of the same
  document, such as `{"$ref": "#/$defs/name"}`. A `/` inside a name is written `~1`, and a character outside a URI
  fragment is percent-encoded; `%2F` is refused.
- Refused: `$id`, `$anchor`, `$dynamicAnchor`, `$dynamicRef`, `$vocabulary`, the keywords of earlier drafts
  (`definitions`, `dependencies`, `additionalItems`, `id`, `$recursiveAnchor`, `$recursiveRef`), a repeated member name,
  an unpaired surrogate, a number outside binary64, a keyword whose value its meta-schema refuses, and any cycle made
  only of `$ref`, such as a `$ref` that points at itself or two `$defs` entries that refer to each other.
- The identifier rule: an identifier (`$id`, `$anchor`, `$dynamicAnchor`) nested at any depth under a member that is
  neither a schema keyword nor a data keyword, such as `x-meta`, is refused. An identifier is accepted inside the
  data keywords `const`, `default`, `enum` and `examples`, and as a name under `properties` or in `dependentRequired`.
- A refusal is `400` `invalid-input` that deploys nothing. Its detail names the parameter and the JSON Pointer of the
  offending node:

  ```text
  parameter input_schema is refused at /$ref: $ref must be # or a JSON Pointer to a subschema of this document
  ```

- Every deploy declares both again, so a replacement that leaves one out clears it. `PUT …:verb/code`, a policy write
  and a component repin keep them. A verb may declare `requires=verb-schemas`.
- The core stores the parsed value and writes it back with `JSON.stringify`, so whitespace, string escapes and number
  spelling may differ from what was sent, and an integer beyond 2^53−1 reads back as its nearest binary64. The MCP `list_verbs`
  result still carries such a schema in `structuredContent`.

A raw `+` in a query value reads as a space, so a `+` in a schema (a `pattern` such as `a+b`) is written `%2B`.
`--url-query` does this for you; with a hand-built URL, `encodeURIComponent` does.

Both schemas travel in the request URL, which a runtime limits before the core sees the request. Compact JSON
percent-encodes to about twice its size, so a schema near the core's 8192-byte bound can exceed it. Node's HTTP server
(under Hono's Node server and Express) answers `431` to a request line and header block over 16 KiB, unless the server
is started with a larger `maxHeaderSize`, and Cloudflare Workers documents a 16 KB URL limit and may answer `414` or
`431`. A deployment whose request target is at most 8000 bytes, each schema at most 4096 bytes as sent and nested at most
32 levels is never refused for its schemas' size or depth, which is the floor the draft sets. [ADR
0041](../../docs/decisions/0041-verb-schemas.md) has the full rules, the bounds and the reasons for them.

### Editor types for JavaScript verbs

restactd publishes hand-written types for the globals the runner installs in a verb script: `obj`, `caller`, `log`,
`apiRoot`, `compose`, `composeLimited`, `console`, `request`, `response`, `llm` and `publish`. Download
[`restact.d.ts`](https://raw.githubusercontent.com/restact/restactd/a05aa521ba71d8e00f79fd38694896edbdbb0ea6/sdk/js/restact.d.ts)
([view](https://github.com/restact/restactd/blob/a05aa521ba71d8e00f79fd38694896edbdbb0ea6/sdk/js/restact.d.ts)) into a verb project, with a `tsconfig.json` that keeps browser and Node names out of reach:

```json
{
  "compilerOptions": {
    "lib": ["ES2023"],
    "types": [],
    "allowJs": true,
    "checkJs": true,
    "noEmit": true,
    "strict": true
  },
  "include": ["restact.d.ts", "verbs/*.js"]
}
```

`verbs/whoami.js` then type-checks with `tsc -p .`, and `obj.get(1)` in the same file is a type error:

```js
/** @param {string} name */
function invoke(name) {
  return caller.isAnonymous() ? "anonymous" : (obj.get(name) ?? caller.subject());
}
```

That link is the copy at restactd commit `a05aa52`, the commit [`@restact/runner`](../runner/README.md#provenance)
pins in `packages/runner/vendor/js_runner.json`, so it matches the runner this host runs. The file on restactd's `main`
may describe runner behaviour newer than the pinned runner's.

The file declares every host global the runner can install, including three this host does not supply. A call to `publish`,
`llm.complete` or `composeLimited` type-checks and then throws at run time: the script sees an `Error` whose message
carries the code `unsupported-feature` and a text such as `event.publish is not supplied`, and it can
catch it. Uncaught, the call ends `501` `unsupported-feature` with that text as the `detail`. `caller.invoker()` and
`caller.actor()` end the call with `501` even inside `try`/`catch`; [Not supplied](../../docs/authoring-verbs.md#not-supplied)
lists these and the `obj` functions it does not supply. Any `caller` call ends `501` `unsupported-feature` unless the [`identity`](#caller-identity) option is
configured.

The file also declares `request` and `response` for a verb deployed with `http=true`, which this host supports (see
[HTTP verbs](#http-verbs)).

### WebAssembly components

A component runs through the driver's `invoke` under the same checks as a script. For a pin the record lists, the core
reads the artifact from the `artifacts` store under `<sha256(component)>-<pin>` (`503` if the store throws); on a miss
it recompiles, and the build must hash to the hash the record lists for this runner's pin or the call is `500` and
nothing is stored or run. The run frame always expects that hash, so a planted artifact is refused (`500`).

The verb is
given only the `compose` and `object` interfaces its record imports, and `request` and `response` only in an HTTP verb's
frame whose record imports them, each as the host grants it (see [Grant ceiling](#grant-ceiling)). `compose=deny` is
`403` `forbidden` on the pool. In process, a compose call from a component is
the compose stub's answer (see the [grant ceiling](#grant-ceiling)).

Memory is 32 MiB unless the record stores another
value, clamped between 64 KiB and the driver's ceiling (16 MiB in process, 512 MiB on the pool); a component that
replaces a script gets the 32 MiB default. Fuel is the stored `maxComputeUnits` or 1e11; a runner that cannot preempt
also caps it at 1e8 per second of the verb's wall limit. Discovery shows the same `maxMemoryBytes`, and the same
`maxComputeUnits` only on a core that does not compose: a composing core (the pool) omits it, since each frame
gets its own fuel and a tree can spend more than its root's (restactd's per-frame mode and rule H19).

A runner's `maxOutputBytes`, the largest output it returns, is shown in a component's `capabilities` when it is a
positive safe integer. An output over that cap ends the call `507` `memory-limit`. A script verb does not show the
member.

A component record
on a core without a driver or an `artifacts` store is `501`. Nothing on the request changes any of this.

A component's imports are checked at deploy in this order, before any store call, except item 2's `400` for a
`PUT`, or for a `POST` that may keep a stored declaration, which is decided after the record read and the authority check. Each refusal names the first entry it
refuses, as the component declares it ([ADR 0015](../../docs/decisions/0015-wasm-verbs.md), section 3 step 4). H15, H16
and H19 are rules of restactd's
[wasm-runner host contract](https://github.com/restact/restactd/blob/a05aa521ba71d8e00f79fd38694896edbdbb0ea6/docs/reference/wasm-runner.md).

1. An import outside `wasi:` and the `rest-act:plugin/` interfaces `types`, `host`, `compose`, `object`, `request`,
   `response` and, while the [`identity`](#caller-identity) option is configured, `identity` is `403`
   `disallowed-import`, so `event`, `llm` and `webhook` are refused. So is an import of
   `compose` under a `grants` ceiling that denies it, and of `object` where the host grants none.
2. An import of `request` or `response` is `403` `disallowed-import` on a core without `verb-http-handler`, with no
   store read. On a core with it, the import is `400` naming the `http` parameter for a `POST` without `http=true` (no
   store read, unless it may keep a declaration as below), and for a `PUT …:verb/code` over a verb, its own or inherited, without the declaration (H16). A
   `POST` with `http=true` is accepted, and so is one that keeps a [verify-gated](#webhook-verification) verb's
   declaration. With `webhooks` configured, a `POST` that sends neither `http` nor `verify` is judged after the store
   read and the authority decision, as the `PUT` is.
3. On a host that grants only the read tier of `object`, a function of it outside `path`, `get` and `get-at` is `403`
   `disallowed-import` naming each one once, before H15's check below. Then every function entry outside `wasi:` is
   `403` `disallowed-import` unless restact-js implements it (H15): `log` and `api-root` on
   `host`, `invoke` on `compose`, and `path`, `get`, `get-at`, `set`, `set-at`, `set-at-if`, `remove`, `remove-at`,
   `shape`, `shape-at`, `delete` and `delete-at` on `object` (and `query`, where `verb-object-query` is advertised), `method`, `header`,
   `query` and `query-all` on `request`, `subject`, `subject-kind`, `is-anonymous`, `roles`, `scopes`, `groups` and `claim` on
   `identity` while `identity` is configured, and `set-status`, `set-header` and `set-content-type` on `response`. A
   `request` or `response` entry counts only when its interface is imported. `types` has none. `set-subject` and
   `set-subject-at` on `object` are implemented while `object-set-subject` is advertised. `get-bytes`, `set-bytes`
   and `remove-bytes` on `object` and their `-at` forms, `query` on `object` where
   the token is not advertised, and `invoker` and `actor` on `identity`, are refused at deploy. A component's
   `interfaces` in discovery and `meta` are its imports less any kind the host does not grant or its record withholds.

The driver's `compile` returns the entries as `functions`, each `<import>#<function>`; a driver result without it is
`500`, so a core never reads a missing list as no methods.

The record's `artifactHashes` lists one trusted hash per runner pin, each from that pin's own compiler. A call on a pin
the record does not list never reads the `artifacts` store: it builds the component, puts the artifact, adds its entry
with one conditional write through the `VerbStore` (owner, policy and code unchanged) and runs with the build's hash. A
call on a listed pin does not write the record. See
[ADR 0015](../../docs/decisions/0015-wasm-verbs.md), section 6, and [Upgrading the runner](#upgrading-the-runner) below.

On Cloudflare Workers a wasm deploy needs the paid plan: compiling a 64 KiB component took 292 ms in the calibration's
workerd column, against the free plan's 10 ms of CPU. A KV namespace works as the `ArtifactStore`. See ADR 0015,
section 8.

#### Upgrading the runner

A `@restact/runner` that vendors a new compiler and runner pair has a new pin (`runner.wasmVerbs.pin`). Replicas on up
to four pins can share one `VerbStore` and one `ArtifactStore`. Every replica sharing a store must run a
`@restact/core` that reads and writes `artifactHashes`; a record without it lists no pin. To roll out a new pin:

1. Upgrade one replica whose `VerbStore` is writable, and keep a writable replica on the old pin.
2. Call each component verb on the upgraded replica, over HTTP or with `core.invoke`. A call that passes the authority,
   `requires` and input checks builds the component, stores the artifact and lists the pin before the verb runs, so it
   does not matter what the verb answers. The call runs the verb, side effects included.
3. Upgrade the read-only replicas. There, a verb whose record does not list the replica's pin answers `500`, with
   nothing compiled.
4. Upgrade the other writable replicas, the one kept on the old pin last.

A deploy replaces the list with the deploying core's pin alone. After a deploy during the rollout, a read-only replica
on another pin answers `500` for that verb until a writable replica on that pin runs it. For the same reason, do not
list a pin by redeploying while read-only replicas run on another one.

- The first call on a pin builds the component. Later calls on that pin, in any process, run the stored artifact and do
  not write the record. First calls that overlap in different processes each build. A call whose record write fails or
  loses a race leaves the pin unlisted, and the next call on that pin builds and writes again.
- A listed pin whose artifact is missing builds again and stores the artifact, with no record write. Share the
  `ArtifactStore` across replicas, or each store needs its own build.
- Concurrent calls in one core share one build per component and pin; a deploy's compile is separate. Create the core
  once per process or isolate: cores created per request share no build.
- A root call waits for a build until the smaller of 30 s and the request deadline, whatever its wall limit, and then
  runs under the smaller of its wall limit and the time left. A composed child waits until its tree's deadline. The
  caller's own artifact put and record write count against the wait. A caller that stops waiting answers `503`, and
  so does one whose build times out. A wait that ends because the request deadline passed answers `504`, as does a
  composed child whose tree deadline has passed before the artifact step, or after the build. The pool ends a build
  that has run for 10 s, or 45 s after it was asked for; in process nothing does.
- A shared build belongs to no request. Its compile gets no signal, and its bookkeeping writes (the artifact put and
  each waiting caller's record write) get none and are not stopped by the deadline of the request that started them,
  so a build that every caller gave up on can still be stored. A driver may implement `WasmVerbDriver.hold(build)`
  to keep the initiating request alive after its response. The core calls it once per shared build. The promise
  settles after the compile and the leader's writes finish, or 30 seconds from compile start, whichever comes first.
  Releasing the hold does not cancel the writes.
- A record lists at most four pins, in the order they were added. A fifth drops the first, however often it is used.
  Five live pins keep rebuilding, and a read-only replica on a dropped pin answers `500` until a writable replica on
  that pin runs the verb.
- A custom `VerbStore` must keep `artifactHashes` through `put` and `get` and leave it off the headers `list` returns;
  `@restact/core/contract`'s verb store suite checks both. A store that drops it makes every call compile and write.
- A custom `VerbStore` must also keep the string fields `codeBy` and `declBy`, and the member `codeFullAuthority`,
  through `put` and `get`, and put them on the headers `list` and `candidates` return. A put replaces them and does
  not merge. A store that drops `codeBy` or `declBy` makes `ownedByCaller` read `false` for every owner
  ([ownedByCaller](#ownedbycaller)). A store that drops `codeFullAuthority` makes every composed child below a switch
  `403` `delegation-bound`. With [`trustedAuthor`](#whose-verbs-may-run-for-others) set, a store that drops `codeBy`
  gets every owned verb with `object` or `compose` refused to all signed-in callers, and one that drops
  `codeFullAuthority` gets them refused to everyone but the owner. Dropped only from the headers, they hide verbs that
  would run. Where `trustedAuthor` answers `true` for `null`, a store that drops `codeBy` also lets a verb without an
  owner run for others after somebody has replaced its code.
- A custom `VerbStore` must also keep the member `callOwners` (edge key to owner subject) through `put` and `get`,
  as it keeps `codeBy`; `list` and `candidates` do not carry it. A store that drops it makes every composed child of
  another owner below a switch `503` `unavailable`, and saving the caller again does not end it, since the store
  drops the pins each time ([Runs as owner](#runs-as-owner)).
- The `ArtifactStore` has no delete, so entries for an old pin stay until the store drops them. `memoryStore` drops
  the least recently used once its total passes `maxArtifactBytes` ([Stores](#stores)); the SQL store's sweep is
  [#173](https://github.com/restact/restact-js/issues/173).

### The object import

A verb reaches objects through the `object` import: `path`, `get`, `getAt`, `set`, `setAt`, `setAtIf`, `remove`,
`removeAt`, `delete` and `deleteAt` ([below](#deleting-an-object)). Every call is decided for the caller's principal by the data plane's policy, so a verb never exceeds what
the caller could do with `GET`, `PUT` and `DELETE`.

A verb's `set` and a `setAt` of its own bound path wait in a per-frame buffer
that `get` and `getAt` read back (`query` and `shape` do not) and that commits as one conditional write, decided again, when the verb returns successfully; a
`setAt` of another path commits at the call (an HTTP verb holds it, below), and `setAtIf`, a compare-and-set of one
property that reads committed state and never the buffer, always commits at the call. A caller who may write but not
read never has `expected` compared: its `setAtIf` is `precondition-failed` whatever `expected` is. A write refused
(a write outside the request's [write scope](#write-scope) included) returns a catchable `forbidden`, `unauthorized`, `not-found`, `invalid-input`, `precondition-failed`,
`object-too-large`, `conflict` (the third lost race) or `unavailable`; a function's write is `forbidden-side-effect`, a
write under `object=deny`, or on the read tier, is `forbidden`, and an HTTP verb's `setAtIf` is
`unsupported-consistency`.

`remove` and `removeAt` delete one property: removing an unset property succeeds and changes
nothing, a path with no object stored is `not-found`, and a `remove` of the verb's own object is buffered like `set`
and, with no object stored and only removals left, commits nothing. The writes are supplied under the full tier of
[Grant ceiling](#grant-ceiling): a writable store with `children`, on the pool, in process where the runner has JSPI, or,
on the synchronous build, a `sync` store beside a `sync` VerbStore.

On a store that cannot give it, the verb has the read
tier: `path`, `get` and `getAt` work and every write is `forbidden`. On the synchronous build over an async store the
verb has no object function.

A caller who may neither read nor
write gets what the same call gets at a path holding no object, so a refusal reveals nothing stored. The size cap
`maxObjectBytes` applies to the text a verb sends and to the members after the write, and a removal is never refused for
size.

An HTTP verb's writes, to its bound object and to other paths, are held per path and commit only when the status
is below `400`, the bound path first and then the others in the order written; `get` and `getAt` of a path read its held
writes, and [`query`](#query) and `shape` do not. Two objects do not commit as one: if a later commit is refused, the earlier ones stay and the caller gets the
refusal's status, not the verb's.

A frame holds a bounded amount: held writes to other paths share a budget of `maxObjectBytes` (names and values, a
removal counting by its name, and every entry a fixed 32 bytes more) over at most 64 paths, and the bound path's held
removals have a budget of their own; a call past a limit is a catchable `object-too-large`. The commit checks the
frame's deadline before each of the other paths, not before a `shared` record or the bound path, and stops with `504`
once it has passed. It starts no further write once the request deadline has passed. In an HTTP verb a `setAtIf` is
`unsupported-consistency` and a path that does not parse is `unsupported-feature`, both with no store call (a delete of
such a path is `forbidden`).

Under the full tier, `getBytes` and `getBytesAt` answer none (no object
holds a binary value until `binary-values`, #344), and `setSubject` and `setSubjectAt` are supplied only while
[`identity`](#caller-identity) is configured (see [Writing the caller's subject](#writing-the-callers-subject)); without
it they are not supplied (`501`, the runner's), as is `query` where the store has no `scan`. The read tier forbids the
two setters and answers the rest as the ceiling section's table says. A component that imports `get-bytes` or
`get-bytes-at` (or `query`, without `verb-object-query`) is refused at upload as `disallowed-import` with `403` (H15 on
the full tier; on the read tier the ceiling's own rule, see [Grant ceiling](#grant-ceiling)).

A component may import
`set-subject` and `set-subject-at` while `object-set-subject` is advertised; without it, or under the read tier, the
import is refused.

`shape()` and `shapeAt(path)` return `{ properties, children, verbs }` for the caller, from committed state.
`properties` are exactly the names a `getAt` of the path by the caller returns a value for: the readable own members,
inherited values and set `shared` values, in `GET` order, for an object stored at the path that the caller may read.
`children` are the direct child paths (no leading `/`) the caller may read, from the ObjectStore's `children`; the
core examines at most `maxShapeChildren` keys per call, readable
or not, and lists the readable ones among them. `verbs` are the names of the verbs invokable on the object that
discovery lists to the caller.

A caller who may not read an object gets the shape of a path with none: no properties,
the same children and verbs. An invalid path, `object=deny` and `shape()` of a verb with no bound path give the empty
shape. A store failure, or a stored policy that does not parse, ends the invocation `503` `unavailable`, or `504` once
the request deadline has passed (ADR 0022 section 4), even where the verb catches it, and no later write or composed
call runs.

Where a [declared property](#declared-data-properties) governs a name, the imports apply its rules. A write that a
property `acl` refuses, or that `final` refuses (`property-final`, `409`), ends the frame: later object writes and
composed calls are refused with the same code, the frame's buffers are discarded, and the invocation answers that
status whatever the verb returns. Writes the verb already committed with an earlier `setAt` stay. A refusal by the
object's own policy is not one of these and stays catchable.

The tokens `object-data-read` and `object-self-path` are advertised wherever a verb can read, and `object-data-access`,
`object-cas`, `object-remove` and `object-delete` only under the full tier, where `shape` and `shapeAt` are served; the tier table is in
[Grant ceiling](#grant-ceiling). Each verb's `capabilities.interfaces` lists `rest-act:plugin/object` where the host
grants it, unless the verb was deployed with `object=deny`. See [ADR
0013](../../docs/decisions/0013-object-imports.md) and [ADR 0014](../../docs/decisions/0014-object-shape.md).

#### Deleting an object

`delete()` removes the verb's bound object and `deleteAt(path)` another; both return nothing. They are supplied under the
full tier, to actions, and the token is `object-delete`. A delete needs what a `DELETE` of the object needs, its `delete`
rule, and falls inside the request's write scope. Property `acl`s, `final` and the owner quota are not consulted. A
refusal is catchable and leaves the frame's other writes in place: `forbidden` to a reader without `delete`, `not-found` to
a non-reader or where no object is, `conflict` after the third lost race, `unavailable` on a store failure. A delete
removes no verb. Under `strict` binding, an object with any verb anchored at it, whoever owns it and a native one
included, is `object-binding` (`409`); a record under a `{id}` pattern anchors none.

A delete made at the call keeps its path closed for the frame, so each frame has a budget of `maxObjectBytes` for those
paths (the path's bytes and 32 more for each). A delete past it is a catchable `object-too-large` and removes nothing; the
authority and binding refusals above come first. A delete that then fails does not give its share back.

`delete()`, and `deleteAt` of the bound path, wait with the bound object's writes, drop what was buffered for it, and are
decided again when the verb returns; a refusal then is the invocation's answer. `deleteAt` of another path deletes at the
call and stays if the verb then fails. An HTTP verb holds it with its other writes, inside the same 64 paths.

If a held delete of a stored object finds at the commit that no object is stored, or that the caller may neither read nor
delete it, the invocation answers `409` `conflict`, the same in both cases. So two calls that each delete one object
cannot both succeed, and a clean-up verb can get `409` for an object that is already gone. A delete that only dropped
buffered writes to a free path removes nothing and is not refused.

After a delete, `get` and `getAt` of the path read nothing, `delete` and `remove` of it are `not-found`, and a write of one
of its own properties is `conflict`, "the object was deleted earlier in this call", for the rest of the frame. A
`shared` name can still be written. `query` and `shape` read committed state.

### Query

`query(prefix, orderBy, descending, predicate, limit, cursor)` reads one page of the objects under a path prefix, for
the caller the verb runs as. It is supplied under the `full` and `read` tiers where the core advertises
`verb-object-query` (the store has `scan`; [ADR 0031](../../docs/decisions/0031-verb-object-query.md)). A withheld
`object` grant gives a page with no rows and no cursor whatever the arguments, and reads no store.

- **Prefix.** Empty (every client-addressable object) or a string ending in `/` that an object path can begin with:
  no empty segment, no `.` or `..` segment, no segment beginning with `@`, no `:`, U+0000 or lone surrogate. A
  segment may hold `{` or `}`, as a stored path may, and `getAt`, `setAt` and the other calls that take a path accept it
  too. Length is no reason to refuse a prefix: one too long for any path within `maxPathBytes` to lie under it gives a
  page with no rows and reads no store. A row's `path` with `/` added is always a well-formed prefix. One leading `/`
  is read as absent: `/ws/1/` is the prefix `ws/1/` and `/` alone is
  the empty prefix, while `//ws/1/` is malformed. `ws/1/` finds the objects below `ws/1` and not `ws/1` itself,
  compared code point by code point and case-sensitive.
- **Malformed prefix.** Any other prefix ends the invocation `422`
  (`invalid-input`, "the query prefix must be empty or end in /, and be a prefix an object path can begin with")
  before any store read. Buffered writes are dropped and the answer holds whatever the verb does after, as for the bound
  refusal below. The detail never holds the prefix. A cursor that does not decode, with a well-formed prefix, answers a
  page with no rows and no cursor and reads nothing.
- **Rows.** An object is a row when its `read` policy admits the caller and the stored object gives `getAt` a value for
  at least one name. The row's properties are the names `shapeAt` lists, each with the value `getAt` gives for the
  stored object (inherited values and defaults included, `shared` names with a set value included), sorted by name. The
  authority decision is the one `getAt` makes. A row is built from committed state. The invocation's own buffered writes
  (to the bound object, an HTTP verb's held writes and buffered `shared` writes) do not show in a row or move its place
  in the order, and a path that only the buffer holds is not a row: a page built partly from in-flight rows has no
  coherent order or cursor. `get` and `getAt` see those writes. A write that commits at the call (`setAt` to another
  path in a verb that is not an HTTP verb, and every `setAtIf`) is committed state and shows. A key with a segment
  beginning with `@` is never a row.
- **Order.** With no `orderBy` the path orders. With a name, the row's readable value of that name does: strings (an
  absent, unreadable, `$`/`@` or JSON null value counts as `""`) first by code point, then numbers numerically, `false` before
  `true`, arrays, then objects (the last two compare equal), and the path breaks every tie by code point.
  `descending` reverses the whole order, ties included. Each row's `orderValue` is the value it was ordered on.
- **Predicate.** One `[name, literal]` pair. A readable string matches byte for byte; any other readable value matches
  when its RFC 8785 form equals the literal parsed as JSON. A literal that does not parse matches strings only, and an
  unreadable, reserved or absent name never matches.
- **Limit.** `limit` is clamped to 1 to 100; `0`, or no limit, gives 100. A page also stops before a row that would take it past 4 MiB
  and always holds one row when one remains.
- **Cursor.** The cursor names the last row returned (or, in ascending path order, the last readable object examined,
  matching or not), as `{ orderValue, path }` with `orderValue` a type tag and the value (`s:`, `n:`, `b:`, `a:`, `o:`).
  A page with no cursor means nothing remains; a page may be short with a cursor. A cursor a verb made up moves the
  start of the order and shows nothing a walk from the start would not.
- **The bound.** One call examines at most `queryExaminedLimit` records, ancestor reads included; a row whose reads
  cross the bound is not returned. Path order streams, descending too where the store has `scanDescending`, and, past
  the bound after at least one readable object, returns a short page with a cursor. Every other order reads the whole
  prefix and keeps the page's smallest rows, so it refuses when the prefix holds more than the bound; path order refuses
  when the bound is reached before any readable object. A store without `scanDescending` also reads a descending path
  order whole. The refusal ends the invocation `501` (`unsupported-feature`, "the query examines more objects than this
  server orders in one call"): buffered writes are dropped and the answer holds whatever the verb does after, as for an
  ACL refusal. A verb pages a large collection in path order or narrows the prefix.
- **Store failure.** A failed scan or read gives the verb a page with no rows and ends the invocation `503` (`504` past
  the request deadline). A page from the store that is out of order, repeats a key or holds a key outside the prefix is
  a failure.

### Partial commits and retries

A verb's writes do not commit as one unit, and a retry runs the verb again against whatever the first attempt left.
What is written, and when, is in [The object import](#the-object-import). In short:

- Outside an HTTP verb, a `setAt`, `removeAt` or `deleteAt` of another path and every `setAtIf` commit at the call. A later trap or
  refusal does not undo them.
- The rest wait in buffers and commit only when the verb returns successfully (below `400`, for an HTTP verb); a trap
  discards them. The [`shared`](#declared-data-properties) records come first, one record per declaring pattern in the
  order the verb first wrote them, each at the version the frame first saw. Then comes the bound object, and in an HTTP
  verb the other held paths after it. A write that loses a race on the bound object is decided again and is `409` only on
  the third loss. A held delete is decided again too, and is `409` at once if the object is gone by then, or the caller
  may neither read nor delete it ([Deleting an object](#deleting-an-object)). A `shared` value set in the same call is already written.
- The commit stops at the first refusal: a record another request moved (`409` `conflict`), a held delete whose object
  is gone or that the caller may neither read nor delete (also `409` `conflict`), a policy that changed against the
  caller, an owner quota (`429` `quota`), a store failure (`503`), the request deadline (`504`), or the frame's deadline
  (`504`), checked only before each of an HTTP verb's other paths, not before a `shared` record or the bound path. Every
  earlier write stays written, the later ones are not attempted, and the caller gets the refusal's status with the
  verb's own body dropped.

That makes a read-modify-write unsafe to replay. Say a verb adds one to an `adoptions` counter declared `shared` on the
root pattern and then sets a `shared` name declared on `shelters/{id}`. The two live in different records. If the
second record loses a race, the counter record is already written, the caller sees `409`, and a retry that succeeds
counts the adoption twice. A
verb that appends to a list or keeps a running total has the same problem, and so does one that reads `n` and calls
`setAtIf` with `n + 1` and an `expected` of `n`: the replay reads the new `n` and increments again.

A `set` that succeeds is not a lock either, even on a [`final`](#declared-data-properties) property. The value waits in
the buffer, so two requests that overlap can both `set` an unset `claimed` and go on. The second is `409` when it
commits, after any `setAt` of another path it made has landed. To let one request through, claim with
`obj.setAtIf(path, "claimed", value, null)` before the other write and stop on `precondition-failed`. An HTTP verb
has no `setAtIf` and needs none for this: it commits the bound object first, so when the claim is a `set` on that object
and is refused, its writes to other paths are not made.

A verb makes itself safe to retry. [`Idempotency-Key`](#idempotency-key) covers a lost response when the host sets
`idempotency`, and it frees the key on every failure, so it does not cover a partial commit. A store commit that spans
objects ([#264](https://github.com/restact/restact-js/issues/264)) may come later. What a verb can do:

- Write an absolute value that the request determines, not one computed from the stored value. Setting `status` to
  `"adopted"`, or `adopted-by` to the caller's subject, gives the same record on every replay.
- Pass a `setAtIf` an `expected` that the request supplies. It compares committed state and, on a mismatch, is
  `precondition-failed` and writes nothing, so a replay of the same request is refused once the first attempt's write
  landed. It is `unsupported-consistency` in an HTTP verb.
- Store a request key beside a computed update. For the counter above, declare a second `shared` name on the root
  pattern, say `adoption-keys`, holding a list. The caller sends a key that names the request and is the same on every
  attempt. The verb refuses a key over a fixed number of bytes, `get`s the list and, only when the key is not in it,
  `set`s `adoptions` one higher and `set`s the list with the key added, dropping the oldest past a fixed length. Both
  names live in one record, which commits as one write at the version the frame first saw, so the key is stored
  exactly when the count is. A retry after the `409` above finds its key, leaves the counter alone and writes the
  `shelters/{id}` record. Of two requests that read the record at once and write it, the second to commit is `409`, so
  neither overwrites the other's count or key.

The key guards only its own record. An update in another `shared` record needs a key list of its own. The bound
object, whose buffered values are written over newer state when it loses a race, and a `setAt` that commits at the
call need one of the first two forms, or the count and the keys in one property written by `setAtIf` with the value
read as its `expected`. The verb must be able to read the list: `get` answers none to a caller who may not read the
bound object or whom the list's `read` acl refuses, and that caller's verb counts again and replaces the list with its
own key.

A retry counts again once later requests have pushed its key out. The list shares the record's
`maxObjectBytes` with the pattern's other `shared` names, and a verb that catches a refused `set` and returns can
store the count without the key. The core does not check the key: two requests sent with one key, by one caller or
two, count once, so use a key no other caller can guess. A retry gets a fresh response, not the first attempt's.

#### When the request deadline passes

A `504` (`timeout`) from the [request deadline](#creating-a-core) has the same contract as a refused commit. Writes
the request started may have landed: for a verb, those the list above names up to the point the deadline stopped the
commit; for the data plane and deploy, the record write. The core does not roll them back. The problem document says
so in a fixed detail, "the request ran out of time; writes it started may have landed", and the same sentence goes
with every `504` the deadline causes, whichever step it hit.

A `408` from the same deadline, while the body was being read, says the opposite: nothing was written. A `504` tells
the caller that the time ran out and nothing more. It does not say whether any write landed, how many, or
which, and `detail` is for people, not for parsing. A caller that gets one re-reads before it repeats an action that
is unsafe to replay, and retries with the explicit-idempotency forms above: an absolute value, an `expected` the
request supplies, or a request key stored beside the update. A verb that returns after the deadline with nothing to
commit answers as it finished, a true answer that wrote nothing.

### Invocation compute units

When discovery lists `invocation-compute-units`, send `Prefer: restact-compute-units` on an HTTP
verb call, including a call through an accessor. A fresh success can include
`Restact-Compute-Units: 42`. The decimal total counts each invocation once, including repeated
calls to the same verb. The unit belongs to this server. The [package runner](../runner/README.md#script-compute-units)
counts QuickJS interrupt ticks. Each frame still has its own limit.

The caller must own every definition that ran or be a direct [operator](#object-binding).
The core checks the original caller even when a verb runs as its owner. An owner's delegated
credential (a custom provider signals it with `act`) must also pass the code replacement check
for every definition, and gets no report if any frame runs as its owner. The
[bearer provider](#the-bearer-provider) rejects the `restact-delegated` audience.

A missing field leaves usage unknown. The core withholds it for errors, replays, verified
webhooks, any failed or unmeasured frame (including a caught trap, native handler or Wasm
component), and any input replaced by a site check. Site checks themselves add no ticks.
Reports replace the answer's cache directives with `Cache-Control: no-store`, including on
HEAD, redirects and a matching 304. The body and validators are unchanged. The core adds the
report after the idempotency record is stored. Neither `core.invoke` nor MCP returns it.

A custom `VerbRunner` opts in with `computeUnits: true`. Supply a nonnegative safe integer
`computeUnits` on each successful script outcome for that frame alone, excluding time or work
spent in children. Omit it if the measurement is incomplete. Never pass through a guest claim
or substitute a configured limit. Discovery also requires a configured principal provider.

### Composition

Use the pool of `@restact/runner/node` for verbs that call other verbs. It composes on Node, Deno and Bun; on Deno and
Bun each frame holds a child process, so a tree costs memory (see [the pool's
sizing](../runner/README.md#the-pool-on-deno-and-bun)).

`composition` is advertised when the runner has `asyncImports` and `preempts` both `true` and does not report `composes:
false`, which is the pool of `@restact/runner/node` on every runtime. A runner without either field gets none, as does a runner that reports `composes: false`. In process (`createRunner`, on any runtime) the
core advertises no composition and a verb cannot compose on any store in this version: `calls` is `400` naming `calls`,
`requires=composition` is `501` naming `requires`, and a compose call from a script is the runner's `501`
`unsupported-feature`, for a declared edge too. A component's compose call in process
is the compose stub's: `403` `forbidden` or `not-declared`, else `501` `unsupported-feature`, unless the ceiling denies
compose, where the binding is `none` and the stand-in answers `501`.

For a script, `grants: { compose: "deny" }` gives
the pool the same answers. The store makes no difference either way: on the pool a verb composes over a
synchronous or an async store, and in process it composes over neither until the
preemption conditions of [ADR 0010](../../docs/decisions/0010-composition.md) hold, JSPI or not.

Where it is advertised, `calls=<route>,<route>` declares the verbs the code may compose. The raw value is split on `,`
before each entry is form-decoded once, so a `,` inside a route is written `%2C` and the separator is a raw `,`. An
entry is a concrete route in the form a composed call names it: a verb name, no empty, `.`, `..` or
`@`-prefixed segment, no `{` or `}` (the literal `{id}` included) and no `*`. Entries are never decoded again, equal
entries merge, an empty value declares none, and more than 256 entries, or any bad one, is `400` naming `calls`.

The
deploy stores `callGraph: [{ verb, kind }]` sorted by `verb`, which discovery and `meta` serve. An edge of an action
takes the kind of the definition its route resolves to when the verb is deployed (`function`, else `action`); every
edge of a function is `function`, and a function with an edge to a deployed action is `400` `invalid-call-graph`,
checked after every other `400`, `415` and `501`. Replacing the code keeps the graph; a redeploy re-declares it.

`compose=allow` stores nothing; redeploying with it lifts a stored `deny`, and a redeploy without the flag keeps one.
`compose=deny` withholds compose from the verb on a host that grants it: each compose call it makes is `403`
`forbidden`, checked before the declared edge. Discovery shows no `grants`, and [`meta`](#verb-metadata) lists the
capability names. Each verb carries `capabilities.interfaces`, computed when the core answers (a stored `interfaces` is
replaced), sorted: `rest-act:plugin/host` always, `rest-act:plugin/compose` while `composition` is advertised and the
grant is not withheld (a component lists it on the same terms and only when it imports it), and
`rest-act:plugin/request` and `rest-act:plugin/response` for an HTTP verb while `verb-http-handler` is advertised. A
call to a route that is not a declared edge is `403` `not-declared`.

A composed call runs the child as the tree's principal, through the same path as a root and on the same runner. A call
is refused in this order, each with a fixed message that never echoes the target: not a declared edge `403`
`not-declared`; the frame's 17th admitted call `508` `composition-cycle`; input over 12 MiB `413`; target not found
`404` (a store failure `503`); a function composing an action, or an action over a `function` edge reaching an action,
`403` `forbidden-side-effect`; no `execute` on the child `403` (`401` with the challenge when anonymous); an
unadvertised `requires` token `501`; the target already on the call chain, or a child at depth 8, `508`
`composition-cycle`; no time left `504` `timeout`. The limits are 8 frames (depths 0 to 7) and 16 admitted calls per
frame, fixed in the core and not advertised. The tree shares the root's deadline (`wall_ms`, at most 30 s), and a child
runs under the smaller of its own limit and the time left.

The request deadline caps a frame's `wall_ms`: a frame runs under the smaller of its `wall_ms` and the time the request
has left, so with `requestTimeoutMs` below 30000 a verb's effective wall is shorter than the `wall_ms` discovery
shows. The tree's deadline is never later than the request's. A frame that ends at the request's deadline answers `504`
`timeout` with the request's detail sentence. A frame whose own wall ends first, a child's included, answers `504`
`timeout` without it.

The parent receives the child's output, or a refusal `{ code, message }` settled at the child's boundary: a child's
own `out-of-stock` stays `422`, its `trap` is `500`, and a code only the server attests that it returned itself (such
as `timeout`) is `422` `invalid-input` before the parent sees it. A refusal the parent returns unchanged answers as the
child's status; a parent that catches it and returns output answers `200` (whether a child's trap should end the tree is
restact/restact#147). A child's script or trap failure, or a `handle` return whose shape is wrong (`invalid-verb-response`), gives the parent its code and the fixed text, never the runtime's
message or position. If the parent passes the refusal up, the answer carries `restact_failure` for the child, to a
caller who may replace the child's code ([When a verb fails](#when-a-verb-fails-while-it-runs)).

Where two children of
one frame fail with the same code, the member describes the later one. Child log lines reach the sink with `{ route, depth }` of the child, and `core.invoke`'s `onLog`
receives every frame's lines, up to the tree budget (see Verb logs).

A full pool queues the child under its deadline, so it ends `504` or, with `maxQueue` waiting, `503`. When only one worker is free, a queued child of a tree already running takes it before a new call. When no executor can free, because each holds a parent waiting on a queued child, the pool refuses one such child `unavailable` at once, and its parent may catch it ([the pool and its queue](../runner/README.md#the-pool-and-its-queue)). Size the pool's `size` and `maxWorkers` as [Admission](#admission) says.

Every frame of a tree counts as one call against its root caller's `calls` limit, so a `calls` below 8 caps the depth
of a chain: with `calls: 4`, a chain whose fifth frame is called gets `429` (`quota`) at that frame, where the depth
limit of 8 would answer `508` only at a ninth. The refusal reaches the parent as a catchable `quota`; a parent that
passes it up answers `429` with "the verb may have written" and no `Retry-After`.

`core.invoke` of a route with an unescaped brace (`a/{id}:v`) is `400`.

### Verb properties

[Which list decides](../../docs/access.md#which-list-decides) says who may read and change them.

Verb properties, at `<base>/act/<path>:<verb>/<property>`:

| Property | Methods                        | Notes                                                                                        |
| -------- | ------------------------------ | -------------------------------------------------------------------------------------------- |
| `code`   | `GET`, `HEAD`, `PUT`, `DELETE` | `PUT` edits the definition or overrides an inherited one, else `404`; `DELETE` is owner-only |
| `policy` | `GET`, `HEAD`, `PUT`           | `PUT` is owner-only; omitted actions keep their value                                        |
| `meta`   | `GET`, `HEAD`                  | the verb's discovery entry, its owner and its grants (see [Verb metadata](#verb-metadata))   |

No property takes a query parameter. A request with one, `access_token` included, is `400` `invalid-input`, with the first
parameter named in the `detail` and in an `errors` entry, and nothing changes. This is decided before authentication, so
the answer doesn't show whether the verb exists, and it comes before the `405` of a method the property lacks. `OPTIONS`
ignores the query.

`PUT …:verb/code` does one of three things:

- **Edit.** A definition exists at the exact path. Only its code changes: the record's declarations stay, `produces`
  included, and its `write` rule decides who may do it.
- **Override.** None exists there, but the verb is inherited. The answer is `201` and the caller owns the new
  definition. It keeps the inherited kind, limits, calls, `produces`, `http` declaration, required features, schemas,
  description, withheld grants, and `read` and `execute` rules, in which `owner` now means the new owner. Its `write` is
  the owner alone. The caller must be allowed to define a verb there and to read the inherited code, or gets the answer a
  `GET` of the code gives. `write` on the inherited verb isn't needed, and that verb doesn't change. Each call's kind and
  owner are recorded again, so a function whose callee has become an action is `400` `invalid-call-graph`.
- **Neither.** `404` `not-found`, and nothing is stored. The `detail` says to create a new name with
  [`POST /act/modules`](#verbs-deploy-and-properties).

An override is `409` `conflict` when the inherited verb runs as its owner, verifies webhooks or holds a redirect grant. A
deployment has to ask for each of those, so the `detail` names `POST /act/modules`.

`GET` is open to whoever the verb's `read` action admits, and to its owner. It never reads the object at the
verb's path: a refused caller gets `403` (`401` with the challenge when anonymous) whether or not an object is stored
there. An unparseable stored verb policy is `503`.
`GET …/code` carries the output header fields
described below. A registry without `put` and `delete` is read-only: writes are `405` with `Allow`. `HEAD` answers as
`GET` does, under the same authorization and without a body, and `Allow` on these paths names it beside `GET`.

#### Verb metadata

`GET <base>/act/<path>:<verb>/meta` answers one JSON object ([example](#verb-schemas)):

- `route` and `verb` are those of the verb's discovery entry, as given to a caller who may read its declarations.
- `owner` is the subject of the verb's owner, and is left out for a record that has none.
- `grants` lists the gated capabilities the verb is granted, by grant flag name: `compose`, then `object`. It is
  always present, and `[]` for a verb granted neither.
- Every caller who may read `meta` gets the same bytes, so `ownedByCaller`, which depends on the caller, is not in it.
- The core does not send the draft's optional `sourceMediaType` and `limits` members.

### Accessor names

`accessors: true` lets a verb be deployed, declared in `calls` and invoked under `get`, `list`, `set`, `create`,
`update` or `delete`, and discovery then lists the features `active-properties`, `set-list-accessors` and `bare-path-accessor-dispatch`, with `service.accessorDispatch: true`. The
default is off, and then the six names stay refused everywhere and every bare object path is served from storage.

- `get` and `list` must be deployed as `kind=function`, the other four as `kind=action`. A mismatch is `400`
  naming `kind`, as an upload without `kind` is under any name. The check runs before any store read.
- A redirect grant on an accessor name is `400` naming `redirects`.
- An accessor answers no `3xx`, `201` only from `create`, and `204` only from `create`, `update`, `set` and
  `delete`. Any other status is `500` `invalid-verb-response`. A record already stored at an accessor name is held
  to this rule whether or not the option is on.
- A `PUT …/code` creates an accessor only by overriding an inherited one, and the override keeps its kind.
- With a configured principal provider and implicit binding, `createCore` throws, because any deployer could then bind
  an accessor above another principal's objects. Set `objectBinding: "strict"`, or name the opt-out with
  `accessors: { implicitBinding: "allow" }`, which also turns the option on. Any other value throws a `TypeError`.

```ts
createCore({ /* ... */ accessors: true });
```

#### Bare-path dispatch

With the option on, a request to an object path runs the accessor its method maps to. The first name of the row that
resolves on the path wins, by the same rule as an invocation (deepest pattern, then the more literal one). When none
resolves the request is served from storage as it is with the option off.

| Method        | Accessors tried, in order |
| ------------- | ------------------------- |
| `GET`, `HEAD` | `get`, `list`             |
| `PUT`         | `update`                  |
| `PATCH`       | `set`, `update`           |
| `POST`        | `create`                  |
| `DELETE`      | `delete`                  |

- The accessor runs as the caller and answers as an explicit invocation does: the `execute` check (`401` with the
  challenge for the anonymous caller, `403` otherwise, never passing over to a less specific accessor), admission
  charged to the caller, the deadline. `path()` reads the requested object. A verify-gated accessor answers `403`.
- `GET` and `HEAD` take their input from `?input=` only. A request that announces content (a `Content-Length` other
  than `0`, or `Transfer-Encoding`) is `400` `invalid-input` before the frame. An accessor takes another query
  parameter only if it is an HTTP verb that declares it in `request_query`
  (see [Query parameters on a verb's route](#query-parameters-on-a-verbs-route)). `If-None-Match` and `If-Match` are evaluated against the output's
  tag. `HEAD` runs the function and sends `GET`'s header fields without a body.
- `PUT`, `PATCH`, `POST` and `DELETE` pass the content as it arrived, with its media type. `If-Match` or
  `If-None-Match` is `400` before the body is read. The stored `PUT`'s rules do not run. `Idempotency-Key` is
  ignored.
- Under a write scope, `PUT`, `PATCH` and `DELETE` to a path outside it are `403` before the body is read. `POST`
  names no target, so only the accessor's own writes are checked.
- `OPTIONS` and every `405` on an object path carry one `Allow`, in the order `GET, HEAD, PUT, PATCH, POST, DELETE,
  OPTIONS`. It lists storage's methods and adds `PUT` when `update` resolves, `PATCH` when `set` or `update` does,
  `POST` when `create` does and `DELETE` when `delete` does. It reads definitions only, so every caller gets the same
  value, and a store failure is `503`.
- Dispatch reads the verb index on every bare-path request, up to six reads for a `PATCH` with no accessor on a read-only store (the option off makes none), and keeps no resolution between requests. A
  verb deployed or removed changes the next request's answer.
- A stored record at an accessor name whose kind is not the name's kind is `500` and does not run.
- An accessor is neither a read boundary nor a write boundary. The object's `read` policy governs the MCP facet's
  `get_object`, `query` and other verbs' object imports whatever `get` returns, and another verb's object import
  writes the object under the object policy whatever `update` validates. The accessor's `execute` policy governs every invocation of the accessor, whether dispatched from the bare path, called
  as `GET /x:get` or composed; it does not govern the stored object, which the object policy still governs ([ADR 0039](../../docs/decisions/0039-active-properties.md) section 12).

## The path of the API root

Every uploaded verb can call `apiRoot()`, for the links it writes into its output. It returns `publicBasePath` (else `basePath`)
followed by `/act`, such as `/restact/act`, and `/act` with the empty prefix. The value has no scheme, authority or
trailing slash. A link is the value and an object or verb path, joined as text: `apiRoot() + "/orders/17"`.

The value is the server's and never the request's, so every frame reads the same one: a function or an action, a script
or a component, an HTTP verb or not, a route entry, a composed call, a webhook delivery, an MCP call and `core.invoke`. It takes no
grant and no option, and `httpVerbs` is not needed. The core advertises `host-api-root`, which a verb may name in
`requires`. A component imports it as `api-root` of the `host` interface.

A relative [`Location`](#http-verbs) follows the URL the caller used, so a verb that an object inherits and that names a
fixed object writes `apiRoot()` plus a path in a `Location` too.

## HTTP verbs

A verb deployed with `http=true` reads the request header fields it declared, reads the query parameters it declared
with `request.query()` and `request.queryAll()`, and sets its own status, four response header fields and a content
type. The feature is off unless `createCore` gets `httpVerbs`:

```ts
createCore({
  // ...
  runner, // createPool() from @restact/runner/node, or createRunner() with trustedVerbs: true; both have httpFrames
  httpVerbs: {
    requestHeaders: ["x-my-signature"], // added to the reference ceiling
    redirectOrigins: ["https://partner.example"], // https origins for the listed-origins grant; empty by default
  },
});
```

```sh
# Deploy a function that echoes one declared field, then call it. BASE is the server's base URL and TOKEN a bearer
# token that may deploy. The object `a` must exist first, unless the server's object binding is implicit.
BASE=http://localhost:8787
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data '{}' "$BASE/act/a"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function handle(i) { return { body: String(request.header("x-github-event")) }; }' \
  "$BASE/act/modules?verb=a:event&kind=function&http=true&exec=public&produces=text/plain&request_headers=x-github-event"
curl -H 'X-GitHub-Event: push' "$BASE/act/a:event"   # 200, body "push"
```

`handle` returns the answer as `{ status?, headers?, body? }`. An action that returns
`{ status: 201, headers: { Location: "/pets/1" }, body: "made" }` answers `201` with that `Location`.

Without the option the core advertises neither `verb-http-handler` nor `service.httpVerbs`, the deploy parameters
below are `400` unrecognized parameters, and a stored HTTP verb is `501` on invocation and left out of discovery. So is
a stored one whose `httpVerb` has a `verify` member, which needs `webhook-verification`; a core without `webhooks` never advertises it, and
a redeploy or code replacement of such a record is `501` too (while `webhooks` is unset). `httpVerb` in discovery and `meta` is what the frame
enforces: a stored redirect grant that is not one of the three shows `none`. On a host without `httpVerbs`, `meta` omits
`httpVerb`.
`createCore` throws a `TypeError` when the option is set and `runner.httpFrames` is not `true`; both drivers of
[`@restact/runner`](../runner/README.md#api) at the current pin set it.

Deploy parameters of an HTTP verb (stored as `declarations.httpVerb`, shown in discovery and `meta`):

| Parameter         | Value                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------- |
| `http`            | `true` or `false`, exactly                                                             |
| `request_headers` | comma-separated field names the verb may read, at most 16; each must be in the ceiling |
| `request_query`   | comma-separated query parameter names a request may carry, at most 16, and `*`         |
| `http_produces`   | comma-separated extra media types the verb may set, at most 16                         |
| `redirects`       | `none` (default), `same-origin` or `listed-origins` (the host's `redirectOrigins`)     |

`httpVerb.produces` lists the types the verb may set: the verb's `produces`, then the `http_produces` types not already
listed. When the verb declares no `produces`, a script's list
starts with `application/json`, so the verb may set `application/octet-stream` only when `http_produces` lists it, and
a component's list starts with `application/octet-stream`.

A replacement of a [verify-gated](#webhook-verification) verb that omits `verify` and `http` rebuilds the list: the
replacement's `produces`, or the default above when it sends none, followed by the `http_produces` types the verb was
deployed with. A type is listed once, ignoring case and media type parameters.

`request_headers`, `request_query`, `http_produces` and `redirects` without `http=true` are `400`. `http_produces`, and
`produces` of an HTTP verb, may not name `application/problem+json`, `application/problem+xml` or `text/event-stream`,
including on a replacement that keeps a webhook gate. An HTTP verb's `calls` edges are recorded as a function's; an edge
to a deployed action is `400` `invalid-call-graph`.

The ceiling is the reference default (`accept`, `accept-language`, `content-type`, the GitHub, Stripe, Slack and
Standard Webhooks signature and delivery fields; the list is `DEFAULT_CEILING` in `src/http.ts`) plus `requestHeaders`.
`service.httpVerbs.requestHeaders` lists it, lowercase and sorted. A name on the fixed deny (credentials, the proxy
token fields, connection-specific fields, `idempotency-key`, `restact-write-scope`) or in the principal provider's `identityFields` makes `createCore` throw when
it is in `requestHeaders`, and leaves the default ceiling quietly. A deploy that declares a name outside the ceiling is
`400` naming `request_headers`; `authorization` is refused the same way.

At the root of a request the verb reads its declared fields, after `execute` and `requires` and before the input. Every
declared name is checked first: `501` when the ceiling has since dropped it, or when it became an identity or deny
field, whatever the values. A value with a byte other than visible ASCII, space or tab is `400`. A field sent on more
than one field line reaches the verb as the Fetch API combines the lines, joined with `, `, on every runtime
("Values" under "Request access" in the [HTTP verbs draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-http-verbs-00.md); the Express adapter joins `req.rawHeaders` the same way, see
[ADR 0011](../../docs/decisions/0011-http-verbs.md) section 5). There is no `400` for it, and a verb that needs the
lines apart cannot have them.

On a core with `httpVerbs`, a verb that is not an HTTP verb holds neither `request` nor `response`: a call of
`request.method()`, `request.header()`, `request.query()`, `request.queryAll()` or any setter ends
the invocation with `500` `trap` and the detail "the verb is not an HTTP verb; deploy it with http=true". The verb's
`catch` does not run, and this wins over a later timeout. In an HTTP verb, `request.header()` of a name it did not
declare throws `invalid-input` ("the field is not declared in request_headers"); the verb can catch it, and uncaught it
answers `422` `invalid-input` with that detail. A refused setter answers `500` `invalid-verb-response` even when the
verb catches the throw. A verb that returns `invalid-verb-response` or `signature-invalid` itself is `422`
`invalid-input`.

This function declares one query parameter and reads it, with the same `BASE` and `TOKEN` as above:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function handle() { return { body: JSON.stringify({ first: request.query("tag"), all: request.queryAll("tag") }) }; }' \
  "$BASE/act/modules?verb=a:search&kind=function&http=true&exec=public&produces=application/json&request_query=tag"
curl "$BASE/act/a:search?tag=red&tag=blue"   # 200 {"first":"red","all":["red","blue"]}
curl "$BASE/act/a:search"                    # 200 {"first":null,"all":[]}
curl "$BASE/act/a:search?page=2"             # 400 invalid-input, page is not declared
```

A name in `request_query` is 1 to 64 characters from `A-Z a-z 0-9 . _ ~ -`, compared case-sensitively; `input`,
`access_token` and names starting with `_` are reserved. Entries are not trimmed, an empty entry is `400`, a repeated
name is kept once, and the limit of 16 counts the names as written, not `*`. A request may carry a declared name, any
number of times; another is `400` `invalid-input` naming it, unless `*` is declared, which drops it. A declared value
that is not UTF-8 is `400`.

The verb reads `request.query(name)` (the first value) and `request.queryAll(name)`; a name
it did not declare, `*` included, throws `invalid-input`. `httpVerb.requestQuery` in discovery and `meta` lists the
names in the order declared, `*` last when declared, and is `[]` when the verb declares none.

A composed call, an MCP
call and `core.invoke` carry none. An [accessor](#bare-path-dispatch) that a bare object path dispatched to reads the
parameters it declared from that request. A redeploy without `request_query` declares none, `PUT …:verb/code` keeps it,
and a [verify-gated](#webhook-verification) verb may not declare any, `*` included, because no scheme signs the query. A
function that may send `text/html` and declares no `*` is deployed with a warning in `warnings`: a shared link that
gains a tracking parameter would be refused.

A `Location` is a path on the server's origin (`/restact/act/orders/17`), a reference relative to the request URL
(`orders/17`) or, under `listed-origins`, an `https` URL on a listed origin. The core advertises
`verb-relative-location` with `verb-http-handler`. A relative reference is resolved as a client would resolve it, with
`publicBasePath` (else `basePath`) as the prefix, and the response carries the resulting path, query and fragment:
from `orders:place` under `/restact`, `orders/17` is sent as `/restact/act/orders/17`. A first segment holding `:` is
refused, so write `./orders:view`. The URL the caller used decides, so an inherited verb called at `/a/b/c:w` resolves
`x` to `/a/b/x`, wherever it is defined. A composed call, an MCP call and `core.invoke` resolve against the route of the verb
itself, with no query. A relative reference is admitted wherever a path is: on a `201`, and on a `302` or `303` under a
redirect grant. It is at most 2048 bytes as the verb wrote it; the request's own path and query do not count.

The response rules are in `src/http.ts`: baseline statuses per kind (`302` from a function and `303` from an action,
each only under a redirect grant), `Location`, `Content-Disposition` (an empty file name is dropped, pending
restact/restact#149; a file name is refused when it is over 255 bytes or holds `/ \ " %`, a Cc, Cf, Cn, Co, Zl or Zp
character, or a Zs character other than U+0020), `Cache-Control` (functions only, `no-store` and `must-revalidate`) and
`Content-Language` as the only fields, a content type matching a declared type, and 8192 bytes of fields. A refusal is
`500` `invalid-verb-response` whose detail names the rule and never repeats the value. The verb's fields go out with
`nosniff` and the `Content-Security-Policy`.

A function's answer carries `Cache-Control: private, no-cache` (a directive
the verb set is appended) and `Vary` at every status the verb sets and on the `304`, and an entity tag on a `200`; the
core's own `412` is `Cache-Control: private`. An action's answer is `Cache-Control: no-store`. A status of 400 or more
is the verb's own answer, body included.

A composed call and `core.invoke` see no request fields; an HTTP verb composes
functions only, and as a child its `4xx` reaches the parent as the matching code (`the verb answered NNN`).
`core.invoke` returns `status` on `ok: true` for an HTTP verb.

CORS stays the host's, and the core sends no CORS field. With `httpVerbs`,
[`core.cors.exposeHeaders`](#cross-origin-scripts) holds `Content-Disposition` and `Location` among the rest. A host
must not vary that list by verb ("Caching and validators" in the [HTTP verbs draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-http-verbs-00.md)).

A script of an HTTP verb on a core with `httpVerbs` gets the frame's `request` and `response`. Any other script on such a
core gets imports that end the invocation as above. On a core without the option, `request.method()` ends the call
`501` `unsupported-feature`, and `request.header()`, `request.query()`, `request.queryAll()` and the setters throw a
catchable `unsupported-feature`. The runner calls `handle` only for an HTTP verb; a verb that does not define it, or any other verb, runs
`invoke`, which can call `response.setStatus`, `response.setHeader` and `response.setContentType` itself.
The design is in [ADR 0011](../../docs/decisions/0011-http-verbs.md); the black-box tests are
`packages/hono/test/httpVerbs.test.ts`.

## Declared data properties

[How the rules work together](../../docs/access.md#how-the-rules-work-together) shows where these fit.

```ts
const core = createCore({
  basePath: "/restact",
  runner,
  objects,
  verbs,
  artifacts,
  dataProperties: [
    // A pet that has no color of its own shows its shelter's.
    { pattern: "shelters/{id}/pets/{id}", name: "color", inherit: true, default: "unknown" },
    // Set once, then refused.
    { pattern: "shelters/{id}/pets/{id}", name: "chip", final: true },
    // One counter for every pet; only role admin may write it.
    {
      pattern: "shelters/{id}/pets/{id}",
      name: "adoptions",
      scope: "shared",
      acl: { write: ["role:admin"] },
    },
  ],
});
```

`dataProperties` lists declarations the host configures; no request can add one. Each has a `pattern` (a verb pattern:
literal segments and `{id}`, no leading `/`) and a `name`, and may have `scope` (`instance`, the default, or
`shared`), `final`, `inherit`, `default`, `type` and `acl` with `read` and `write` lists of the object-policy
matchers. `createCore` throws a `TypeError` naming the entry for a member outside that list, so a misspelt `acl`
cannot leave a property public. It also throws for a `default` without `inherit`, `inherit` on a `shared`
declaration, an `acl` that uses `readers:` or `prop:` or holds an empty list, two entries with one `pattern` and `name`, and a `shared`
entry that overlaps another entry of its name. `type` is advisory and not checked.

For a name on a path, the nearest level that declares it governs: the path itself, then each ancestor in turn. Every
entry that matches at that level applies. A read or write must be admitted by the `acl` of each, and the property is
`final` if any of them says so. `inherit` and `default` come from the most specific one, chosen as verb resolution
chooses a verb. So with `notes/{id}` and `notes/1` both declaring `color`, the first one's `acl` still holds on
`notes/1`. Two entries overlap when they declare one name, have the same number of segments and can match one path;
`createCore` prints a warning that names each such pair. An entry without an `acl` counts with its defaults, so a
`notes/{id}` that only sets `final` also limits writes on `notes/1` to the owner. A name with no declaration keeps the
object's policy alone.

- An omitted `acl.read` is public and an omitted `acl.write` is `owner`, for every scope. A property `acl` narrows the
  object's policy and never widens it: a caller needs both. A verb's write of a `shared` property is the exception: the
  declaration's `acl` alone decides it. The object's rule is asked first, so on an object with no
  `$policy` a public `acl.read` shows the property to nobody but [its owner](#an-object-without-a-policy). `owner` matches the object's `$owner`, or the caller at a
  path that holds no object. In a `shared` acl `owner` matches no one, so a `shared` property that anyone should write
  names its writers.
- `GET` leaves out the members whose `read` refuses the caller and adds the inherited ones. `PUT` merges and `null`
  removes; a `PUT` that names a property whose `write` refuses the caller is `403`. A `shared` name is left out of
  `GET` and is `403` in a `PUT`.
- An `inherit` property that an object does not hold, or holds where the caller may not read it, takes the value of
  the nearest ancestor object that holds one the caller may read, so an ancestor with no `$policy` hands its values
  only to its own owner. With none, it takes `default` where that is
  declared. An object that does not exist inherits nothing. A fault on any ancestor is `503`.
- A `final` property that is set can be neither changed nor removed: `409` `property-final`. Removing one that is not
  set succeeds.
- The values of the `shared` properties of one pattern live in one object-store record at `/@shared/<pattern>`
  (`/@shared` for the root pattern). Clients and verbs cannot name that key; a path segment that starts with `@` is
  `400`. A verb reads and writes them with `get`, `set`, `remove`, and `setAt` or `removeAt` of its own bound path;
  `setAtIf` and a `shared` name at another path are `forbidden`. A shared read needs an object stored at the path
  that the caller may read, and is none otherwise.
- A frame buffers its `shared` writes and commits them when the verb returns, each at the version the frame first saw.
  If another invocation moved a record meanwhile, the frame ends `409` `conflict` and the output is dropped, so of two
  concurrent read-modify-writes of one counter one commits and the other fails. The names of one pattern share a record,
  so writers of different names on it can conflict. Records that committed before the conflict stay written. A frame
  reads each shared record once, so a later `get`, `shape` or `query` in it does not see another invocation's commit to
  that record, a composed child's included.
- Discovery advertises `data-properties`, `put-null-removes` and `property-inheritance` with the writable data plane.
  It does not advertise `property-defaults`; a `default` is served all the same.
- The core has no `props` verb property: `GET <path>:verb/props` is `404`, and declarations come from this option
  only. Declaring them from a verb's author is the post-release work in
  [#186](https://github.com/restact/restact-js/issues/186), after the release. [#185](https://github.com/restact/restact-js/issues/185),
  which it waited on, is settled by [ADR 0027](../../docs/decisions/0027-object-binding.md).

The rules are in [ADR 0018](../../docs/decisions/0018-data-properties.md).

## Secrets

`secrets` takes one of two forms. With a `backend`, the core serves write-only secrets at `<base>/secrets`, as this section
describes. With `resolve`, the host looks secrets up itself and `/secrets` is `404`; see
[Your own secret lookup](#your-own-secret-lookup).

```sh
# BASE is the server's base URL and TOKEN a bearer token.
curl -sS -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"value":"example-key"}' "$BASE/secrets/ws/w1/openai"
# 201 {"version":"<22 characters>","connectors":[],"verifiers":[]}
```

```ts
import { createCore, memorySecrets } from "@restact/core";

createCore({
  // ...
  secrets: { backend: memorySecrets() },
});
```

The value goes to the backend and nowhere else: not to the object store, an answer, a log, the request ledger or a verb. The
object store keeps a record of the secret's metadata, which no object path, verb, query or tool can name. A secret and an
object at the same path have nothing to do with each other.

`createCore` throws a `TypeError` for a `backend` without `put`, `resolve` or `delete`, for `mounts`, and for an object store that
cannot write or has no `scan`. Discovery advertises `secrets-management` exactly while a `backend` is set. Without one every
request on `/secrets` is `404` `not-found` and its body is not read.

### Requests on secrets

| Request                       | Answer                                                                |
| ----------------------------- | --------------------------------------------------------------------- |
| `PUT /secrets/<name>`         | `201` for a new secret, else `200`, with the metadata and its `ETag`  |
| `GET`, `HEAD /secrets/<name>` | `200` with the metadata, never the value; `304` for `If-None-Match`   |
| `DELETE /secrets/<name>`      | `204` once every value the secret had and then its record are removed |
| `GET`, `HEAD /secrets`        | the secrets the caller may read                                       |
| `OPTIONS` on both             | `204` with `Allow`                                                    |

A name is an object path such as `ws/w1/openai`: printable ASCII without a space or any of `: ? # % \ { }`, with no empty, `.` or
`..` segment and none that begins with `@`. Any other name is `400` `invalid-input` for every method, and any other method is `405`.

A `PUT` body is one JSON object. Members it does not name keep their values:

| Member       | On `PUT`                                                | On `GET`                       |
| ------------ | ------------------------------------------------------- | ------------------------------ |
| `value`      | the secret, a string                                    | never shown                    |
| `version`    | `400`; the core sets it                                 | a string, once a value was set |
| `connectors` | an array of object paths                                | an array, `[]` when unset      |
| `verifiers`  | an array of `{ "route", "owner" }` objects              | an array, `[]` when unset      |
| `$policy`    | [a policy](#the-policy-profile), which must name `read` | never shown                    |
| `$owner`     | the owner's own subject, which changes nothing          | never shown                    |

One leading `/` of a connector's path or a verifier's route is dropped. Clear a list with `[]`. `null`, another member, a member
named twice and a wrong type are `400` and store nothing. A body that is not JSON by its `Content-Type` is `415`, one over
`maxObjectBytes` is `413` `payload-too-large`, and a record that would grow past it is `413` `object-too-large`. No refusal
repeats any part of the body.

The largest `value` is the one that still fits in the request body: `maxObjectBytes` less the 12 bytes of `{"value":""}`, so
1,048,564 bytes of UTF-8 by default. Characters that JSON escapes, and other members in the body, leave less room. A longer value
is `413` `payload-too-large`, whether or not the caller may write the secret.

`version` is opaque: compare it for equality only. It changes with every value and never repeats, for a deleted secret's name
either. A secret created without a `value` has none until its first.

`If-Match` and `If-None-Match` work as on an object, and `If-None-Match: *` creates only. `Idempotency-Key` and
`Prefer: respond-async` are ignored. These are `400` before authentication, whether or not the secret exists: a query parameter
other than the listing's own (the answer names it and never its value) and a [`Restact-Write-Scope`](#write-scope) field. A
secret in a query string is refused, but a proxy in front of the server may already have logged the URL.

### Who may use a secret

A secret is born with `{ "read": ["owner"], "write": ["owner"], "delete": ["owner"] }`. A creating `$policy` that lets any other
matcher in is `400`. The owner shares the secret with a later `PUT` of `$policy`, and nobody else can change it.

- `read` lets a principal see the metadata, find the secret in the listing, and use it. It never shows the value.
- `write` admits a change of the value and the two lists. A writer who may not read gets `{"version":"..."}` for a new value,
  `{}` otherwise, and no `ETag`.
- A secret the caller may not read answers as an absent one. An anonymous `PUT` or `DELETE` is `401` where authentication is on, and
  a delegated credential that sends a `value` is `403` `delegation-bound`.
- A create asks [`mayCreate`](#who-may-create-an-object) as creating an object at the same path does, and runs the
  [ancestor-creation guard](#the-ancestor-creation-guard) over the objects below the name. A record counts
  toward its owner's [object quota](#owner-quota), without the value.

### Listing secrets

`GET /secrets?prefix=ws/w1/&pageSize=50&pageToken=...` answers
`{"secrets":[{"name":"ws/w1/openai","version":"...","connectors":[],"verifiers":[]}],"nextPageToken":"..."}`, in name order. All
three parameters are optional. `prefix` is empty or ends in `/`; `pageSize` is a positive integer, 1000 at most and by default; and
a token works only for the prefix and the caller it was issued to. Nothing says that other secrets exist. The core reads past
those the caller may not see until the page is full, so on a store with very many of them a listing can reach the request
deadline.

### The secrets backend

A `SecretsBackend` has three methods, each taking the request's `AbortSignal` as `opts.signal`:

- `put(ref, value, opts?)` stores a string under `ref`, which is `{ path, version }`: the name with a leading `/` and the version
  the core made for that one value. Key values by both.
- `resolve(ref, opts?)` returns the string, or `undefined` for an absent ref. Only features inside the core call it.
- `delete(ref, opts?)` removes the value. An absent ref counts as deleted.

A backend must be able to return a value of the largest size the server accepts, which is just under `maxObjectBytes`. If yours
holds less, lower `maxObjectBytes`, which also lowers the cap on objects.

`memorySecrets()` keeps values in the process heap and loses them on restart. Use it for development and tests.
`secretsBackendContract(test, name, make)` in `@restact/core/contract` runs the rules against a host's own backend.

What a failure leaves:

- A `PUT` whose value the backend refuses is `503` `unavailable` (`504` past the request deadline) and changes nothing.
- A rotation stores the new value, updates the record, and then removes the old value. If that removal fails, the `PUT` still
  succeeds; the record remembers the old version, and a later rotation or the `DELETE` removes it.
- A `DELETE` the backend fails is `503`. The record stays and reads as before, a retry completes, and until then the secret
  cannot be used. A `PUT` with a new value puts it back in use. A `PUT` without one is `409` `conflict`.
- A `PUT` whose record write fails is `503`, and the write may still have landed: read `version` to learn which value is in use.
- A crash, a create whose record write fails, or a write that outlives the deadline can leave a value no record names. It is
  never used, and the host's backend sweeps it.

A backend's error text is dropped: it reaches no answer and no log line. The design is in
[ADR 0030](../../docs/decisions/0030-secrets-mount.md).

## Runs as owner

[How the rules work together](../../docs/access.md#how-the-rules-work-together) compares this with a verb that acts for its
caller.

```ts
const core = createCore({
  // ...
  runsAsOwner: true,
});
```

`runsAsOwner` is a boolean; any other value throws a `TypeError`. Absent or `false`, the core does not advertise
`runs-as-owner` and `runs_as` is a `400` unrecognized parameter. With `true`, the core advertises `runs-as-owner`
and recognizes `runs_as` on `POST /act/modules`. Turning it on lets every principal that may deploy lend its own
authority to its code, and lets every caller that code's `execute` policy admits borrow it. A verb never learns which
caller invoked it; the host sees the caller only in `core.executorContext` (see [Executor context](#executor-context)).

Deploy a verb that runs as its owner with `runs_as=owner`; the call that follows needs no credential of the owner:

```sh
curl -sS -X POST -H "Authorization: Bearer $ALICE" -H 'Content-Type: text/javascript' \
  --data-binary @view.js "$BASE/act/modules?verb=alice/notes:view&kind=action&exec=public&runs_as=owner"
curl -sS -X POST -H "Authorization: Bearer $BOB" "$BASE/act/alice/notes:view"
```

`view.js` can then write `alice/notes`, which only Alice may write, whichever caller its `execute` policy admits runs
it. The example sends `exec=public`, so Bob may call it, and the deploy response carries the warning described below.
Without `exec` a new verb admits only Alice and carries no warning.

`runs_as` is `owner` or `caller`; any other value, the empty one included, is `400` `invalid-input` naming
`runs_as` with the detail "parameter runs_as must be owner or caller". `owner` stores `runsAs: "owner"` and
`runsAsBy`, the deployer's subject, in the record's declarations. `caller` stores neither. A replacement that omits
`runs_as` re-declares the verb as running as its caller, as it re-declares every other declaration; only `verify` is
kept. In order:

1. The value is checked before any store read. `runs_as=owner` from the anonymous principal is `400` naming
   `runs_as`. From a principal whose credential carried an `act` claim it is `403` `delegation-bound`, since such
   a credential holds less than its subject's authority.
2. On a replacement, after the `write` check, a deployer that is not the record's owner is `403` `forbidden` with the
   detail "this verb runs as its owner; only its owner may replace it" when the stored record runs as its owner or the
   request sets `runs_as=owner`. A `write` grantee still replaces a verb that runs as its caller. `PUT …:verb/code`
   follows the same rule and keeps both members; `PUT …:verb/policy` is the owner's already and keeps them. After
   those checks, a delegated credential's `PUT …:verb/code` or `PUT …:verb/policy` on a verb whose stored record
   runs as its owner is `403` `delegation-bound`, even from the owner's own delegated credential, and nothing is
   written. The details are "a delegated credential may not replace the code of a verb that runs as its owner" and
   "a delegated credential may not change the policy of a verb that runs as its owner". A delegated write on a verb
   that runs as its caller is unchanged. A delegated `PUT …:verb/policy` on a held record (a host without the option) is
   also `403` `delegation-bound`.
3. With `webhooks`, `verify=none` on a verb whose stored record runs as its owner needs `runs_as` in the request.
   Without it the deployment is `400` naming `runs_as`.

A deployment that leaves a record running as its owner with an `execute` policy that admits the anonymous principal
carries the warning "anyone may run this verb as its owner" in `warnings`. A new verb deployed without `exec=public`
does not.

Discovery, `meta` and `list_verbs` show `runsAs: "owner"` on such a verb and never `runsAsBy`. A verb that runs as
its caller has no `runsAs` member.

Without the option, a stored record that carries `runsAs` is held. A caller that `execute` admits gets `501`
`unsupported-feature` with the detail "the stored verb needs runs-as-owner, which this server does not run", and one
it refuses gets `403`. Discovery omits the record, and a replacement or `PUT …:verb/code` is `501`, except that a
delegated `PUT …:verb/policy` is `403` `delegation-bound`. `DELETE …:verb/code` still removes it.

### What a call of such a verb does

The `execute` policy is evaluated against the real caller. After that the frame runs as the owner's attenuated
principal: the owner's subject with no roles, groups, scopes or claims. Reads, writes and object ACLs are judged for
that principal, and an object the frame creates at a free path records the owner as its `$owner`. The identity import
shows the owner's view (its pairwise identifier, not anonymous, no roles, scopes, groups or claims), and `setSubject`
writes the owner's subject. This holds for an HTTP root, `call_function`, `call_action` and `core.invoke`.

With [`refuseSubject`](#refusing-a-person), the core asks about the owner after the `execute` check and before the
verb runs. While the host refuses the owner, the call is `503` `unavailable` with the detail "a verb in this request runs
as its owner, and this server runs nothing as that owner now". A composed call gets `unavailable`. For a webhook
delivery the question comes after its signature verifies. A delivery refused this way claims nothing, so the sender's
next try is judged again.

Admission, the `Idempotency-Key` scope and the executor context stay with the real caller: the call is admitted
against the caller's key, the key is claimed under the caller's subject, and `core.executorContext` reports the
caller with `runsAs: "owner"`.

Storage follows the object's `$owner`, not the caller. An object the frame creates is held against the owner's
`ownerQuota` objects and bytes, and a write to an existing object against that object's `$owner`, so a caller can grow
its verb owner's stored objects and bytes through the owner's code. Compute stays with the caller, or with the owner's
webhook account for a delivery (see [ADR 0038 section 9](../../docs/decisions/0038-runs-as-owner.md)).

A composed child is checked against the calling frame's principal, then switches itself if it runs as its own owner.
A child that runs as its owner below a frame of another owner is off the own chain, so its `setSubject` needs
consent.

Below a switch, a composed child that does not switch itself runs only if its owner wrote its code with full
authority. A child whose `codeBy` is absent or is not its owner is `503` `unavailable` with the detail "a composed
verb's code was not written by its owner, so it cannot run with lent authority now". A child whose record does not
carry `codeFullAuthority: true` is `403` `delegation-bound` with the detail "a composed verb's code was not written
with its owner's full authority, so it cannot run with lent authority; its owner saving it again ends this". A
delegated credential's code write leaves the member off, and so does a record written before it existed. Nothing of
the child runs, and its parent gets the refusal as the call's error.

The store records `codeFullAuthority` beside
`codeBy` in the same write, and a policy write or an artifact repin keeps it. The `503` (`codeBy`) clears when the
owner writes the code again. The `403` (`codeFullAuthority`) clears only when the owner writes it with their own
full-authority credential, by a deploy or a `PUT` of its `:code`. A native verb is exempt from both checks because
its registry is frozen at construction, but an upload that shadows a native verb is a stored record and is checked.

Below a switch, a composed child that does not switch itself also runs only if its owner is the principal the call is
made with (the switched owner) or the owner the calling verb's record pinned for that edge. A deploy records, in the
record's `callOwners`, the owner of the definition each declared edge reached, and a `PUT` of the verb's `:code`
records them again, so saving a verb is its owner choosing what its edges reach now. A verb that someone else deploys at
a declared route later, or that answers an edge which reached nothing when the caller was saved, is `503` `unavailable`
with the detail "a verb in this request would run with lent authority, but the verb it reaches belongs to another
principal that neither lends this authority nor was chosen by the calling verb's owner", with no `Retry-After`, and
nothing of it runs; the parent gets the refusal as the call's error.

A root that lets it out adds the usual clause that
the verb may have written. The check comes before the code-writer check above. A pinned library's own `callOwners` apply when it composes in
turn, so the pins chain through exact edges to its callees.

A native verb is exempt from this check as from the other two,
and a native caller pins no one. A record saved before the member existed
pins no one, so its foreign callees are refused until its owner saves it again. The member is shown nowhere, and the
option makes no difference to whether it is recorded
([ADR 0043](../../docs/decisions/0043-lent-reach.md)).

A stored record whose `runsAsBy` or `codeBy` is not its owner, or whose owner is null, is `503` `unavailable` with the
detail "this verb cannot run as its owner now", and nothing runs. A host that shares the store without the feature can
keep the declarations through a grantee's code replacement, and that grantee's code never runs with the owner's
authority. A `runsAs` value other than `owner` is `500`. Without the option, `meta` of a held record omits
`runsAs`.

Under `Restact-Write-Scope`, a frame whose verb runs as its owner is refused when that owner is not the request's
authenticated subject. The refusal is `403` `forbidden` with the detail "this verb runs as another principal,
outside the request's write scope". It comes before admission, the identity computation and the body read, so nothing
runs and nothing is charged.

For a verify-gated root the delivery preflight comes first: the declared-length `413`,
the route `403` and the admitted body read (ADR 0032 section 5; ADR 0038 section 7). No signature check, ledger
claim, webhook-account charge or identity HMAC precedes the refusal. At a root it is the response, with the
`Restact-Write-Scope` echo; for a composed child it is the error of the parent's call, which the parent can catch.

An anonymous caller owns no such verb, so every scoped call of one is refused to it, including a delivery whose sender
adds the field. A frame that runs as its
owner when the owner is the scoping caller runs, and its writes are checked against the scope like any other
frame's. `core.invoke` sets no scope.

A verified webhook delivery of a verb that runs as its owner runs as that owner's attenuated principal. The `execute`
policy is still evaluated against the principal the request authenticated as, and the run and its composed children
stay charged to the owner's webhook account. The "Below a switch" and "A stored record whose" paragraphs apply at the
delivery's root, `core.executorContext` reports `runsAs: "owner"`, and the delivery writes where its owner may. A
delivery of a verb that runs as its caller stays anonymous.

## Webhook verification

```ts
const core = createCore({
  // ...
  httpVerbs: {},
  secrets: { backend },
  webhooks: { ledger: store.ledger }, // a durable RequestLedger
});
```

`webhooks` turns on the deploy parameters `verify` and `verify_secret`, which declare a verb as a signed-delivery receiver.
The core then advertises `webhook-verification` and `service.httpVerbs.webhookSchemes` (the four schemes, sorted), lists
a gated verb in discovery and `list_verbs` with `verify: { scheme }`, and serves deliveries. Without the option a gated
verb answers `501` and is not listed.

The keys come from the core's own [secrets](#secrets), as above, or from [your own lookup](#your-own-secret-lookup). With
the core's own, the secret's owner stores the key and the routes allowed to verify with it in one request.

```sh
# BASE is the server's base URL and TOKEN is alice's bearer token.
curl -sS -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"value":"an-example-webhook-key","verifiers":[{"route":"repos/site/hooks:push","owner":"alice"}]}' \
  "$BASE/secrets/ws/w1/github"
```

`verifiers` lists `{ "route", "owner" }` pairs: a verb route and the subject that deploys it. The deploy then names the
secret as `verify_secret=ws/w1/github`.

Options:

- `ledger`: a [request ledger](#the-request-ledger) whose `durable` is `true`. `memoryLedger()` is refused, since a
  replay record a restart forgets would run a captured delivery again.
- `maxBytes`: an integer from 1 to 12 MiB (the default) for the content a delivery may carry.
- `deliveriesPerDay`: a safe integer of at least 1 (default 65536), the owner's account of deliveries per UTC day.
- `caps`: the caps of a delivery's ledger claim, checked like `idempotency.caps` (a plain object; members `ownerCount`,
  `ownerBytes`, `totalCount`, `totalBytes`, each a positive safe integer). The defaults are 16384, 16 MiB, 65536 and
  256 MiB. `totalCount` is sized to the cost of a claim and `ownerCount` is a quarter of it, so one owner cannot fill
  the total; a `github` entry lives 72 hours, so an owner's sustained `github` deliveries are held to about 5,461 a day
  (16384 over three days) and the whole host's to about 21,845 a day (65536 over three days), and a host with more
  traffic raises both. Each kind counts only its own
  entries: deliveries never fill `idempotency.caps`, and keyed requests never fill these. A delivery reserves no bytes
  and stores no result, so the byte members never refuse one.
- `audit`: a function that receives the record of each refusal that carries a listed reason (see [Audit](#audit)).
- A core with `webhooks` starts the ledger's `sweep` from a delivery, at most once a minute and without waiting for it.

A failed re-read of a key after a cached key did not match answers `403` `does not match`, as a mismatch; a failed first
read of a key stays `503`.

`createCore` throws a `TypeError` naming the cause when `webhooks` is not an object, `httpVerbs` or `secrets` (in either form) is absent,
the ledger is missing or not durable, or a member is out of range.

Deploy parameters, recognized only while `webhooks` is set (otherwise they are `400` unrecognized parameters):
`verify=<github|slack|standard-webhooks|stripe>` with `verify_secret=<reference>`, or `verify=none` to clear the gate.
The reference may be written with or without its leading `/`; it is stored with it.
A deployment that sets `verify` is checked in this order, and nothing is written on a refusal:

1. `400` `invalid-input` naming the rule: `http=true` and `verify_secret` are present, the verb is an action at a
   concrete route, `redirects` is `none`, `request_query` declares nothing, `execute` admits everyone (a new verb
   needs `exec=public`; the signature check is the sender's authentication), the deployer is not anonymous, and the
   scheme is one the core implements.
2. The deploy authority of [Verbs: deploy and properties](#verbs-deploy-and-properties).
3. `403` `forbidden` unless the deployer owns the verb, when the deployment sets `verify`, replaces a gated verb or sets
   `verify=none`.
4. `403` with the first that applies: `secret-denied` (the deployer may not read it, or it does not exist), `secret-not-bound` (the reference's `verifiers` member does not list
   this route and the deployer) or `secret-too-short` (the key is under 16 bytes, or a `standard-webhooks` key that does
   not decode). A secrets backend that fails is `503` and nothing deploys, and so does a reference whose stored `$policy`
   does not parse (it is `503` `unavailable`, not `secret-denied`), on a redeploy and a code replacement too.
   With your own lookup, its answer decides instead. A `verify_secret` that is no secret name is `400`.

A replacement that omits `verify` keeps the scheme, the reference and the HTTP declaration (its `produces` list is
[rebuilt](#http-verbs)), is checked as an HTTP verb (its imports and its `calls`) and checks items 1 and 4 again, so an owner who removes the route from `verifiers` stops the
next redeploy. `PUT …:verb/policy` checks item 1 too, on the stored verb and its new policy. A stored verb that
fails it was written by another server. When its kind, its redirect grant or its query parameters fail, redeploy it, then
change its policy.
When the reference lists more than one route the deploy answer carries a `warnings` array with the shared-secret warning.
The answer of a replacement or a `PUT …:verb/code` that keeps the gate carries `kept`, an array naming the kept
declarations (`http`, `verify`, `verify_secret`; `http` is left out when the redeploy sets it), and never the reference or the key.

A delivery field of a `stripe` or `standard-webhooks` scheme with a byte outside visible ASCII, space and tab
(`0x20` to `0x7e` and `0x09`) is `malformed-header`, wherever it appears, ignored elements included.
`meta` shows `httpVerb.verify` as `{ scheme }` and never the reference. The four `secret-*` codes are the server's alone
while `webhooks` is set, so a verb that returns one gets `422` `invalid-input`.

### Your own secret lookup

A host that already keeps its keys in a vault or a table gives `secrets` a `resolve` function instead of a backend:

```ts
const core = createCore({
  // ...
  httpVerbs: {},
  secrets: {
    async resolve({ name, principal, use }, { signal }) {
      const key = await vault.find(name, { signal }); // your store
      if (!key || key.owner !== principal.sub) return { refuse: "denied" };
      if (use.kind !== "webhook" || !key.routes.includes(use.route)) return { refuse: "not-bound" };
      return { value: key.value };
    },
  },
  webhooks: { ledger: store.ledger },
});
```

`resolve` makes both decisions: whether the principal may use the secret, and whether the secret is meant for this use.
The core checks neither for you, so a function that returns a value for every name lets anyone who may deploy a verb
verify with any key.

- `name` is what the deployer sent as `verify_secret`, less one leading `/`. It is a path of printable ASCII without
  `:`, `?`, `#`, `%`, `\`, `{` or `}`, with no empty, `.` or `..` segment and none that starts with `@`. Any other name
  is `400` `invalid-input` naming `verify_secret`, and the function is not called.
- `principal` is the deployer, with roles, groups, scopes and claims, when a verb is deployed or replaced. At a delivery
  it is the verb's owner with the subject alone.
- `use` is `{ kind: "webhook", route, owner }`: the verb's route as discovery writes it and the verb's owner. A later
  version can add a kind, so refuse one you do not know.
- `signal` aborts at the request deadline.

| `resolve`                                                     | A deploy                 | A delivery (always `503`), audited as |
| ------------------------------------------------------------- | ------------------------ | ------------------------------------- |
| `{ refuse: "denied" }`, also for a secret that does not exist | `403` `secret-denied`    | `secret-denied`                       |
| `{ refuse: "not-bound" }`                                     | `403` `secret-not-bound` | `not-bound`                           |
| `{ value }` under 16 bytes, or one the scheme cannot decode   | `403` `secret-too-short` | `key-too-short`                       |
| throws, rejects, or answers anything without a string `value` | `503` `unavailable`      | `secret-unavailable`                  |

The deploy that is refused writes nothing. If you do not want to say which reason applied, answer `"denied"`.

The core calls `resolve` for every deploy that sets or keeps `verify` and for every delivery that has well-formed, timely
signature fields, forged ones included. It keeps neither the value nor the decision, so a permission you withdraw or a
key you rotate counts from the next delivery. Cache inside the function if your store is slow or bills per read.

What `resolve` throws is dropped and never logged or returned, since its text may quote the key: log failures yourself.
The value reaches no answer, audit record, log line or stored record, and no verb.

With `resolve`, `secrets-management` is not advertised and `/secrets` is `404`. `createCore` throws a `TypeError` when
`resolve` is not a function or stands beside `backend`. The design is in [ADR 0030](../../docs/decisions/0030-secrets-mount.md).

### Deliveries

A `POST` to a gated verb's own route passes these steps in order, after the method checks, and a refusal at one step
reaches none after it. Under [admission](#admission) the body read is charged to the sender's bucket from after
step 1's length check, and the run to the verb owner from after step 6:

1. Size: a `Content-Length` over `maxBytes`, or a body that passes it while read, is `413`.
2. Route: a path other than the record's own pattern is `403` `forbidden`, "this verb accepts only signed deliveries at
   its own route".
3. The execute policy and the checks that follow authority on any verb (`500`, `501`). A scheme field the verb declares in
   `request_headers` is judged by name here but its value at step 4, so a bad byte is `malformed-header`, not `400`.
4. The scheme's fields: `403` `signature-invalid` with `missing-header`, `malformed-header`, `stale-timestamp` or
   `future-timestamp`.
5. The key: one `503` `unavailable` for every cause on the receiver's side.
6. The signature: `403` `signature-invalid`, "does not match". A signed delivery whose URL carries a query parameter is
   then `400` `invalid-input` naming it, with no claim taken: no scheme signs the query. To tell sources apart, give each
   its own route. `access_token` and a name starting with `_` are refused before step 1.
7. Replay: the delivery claims an identity on the ledger (kind `webhook`, scope a digest of the route, the reference and
   the MAC). A duplicate in flight is `409` `request-in-flight` with `Retry-After: 1`, a
   finished one is `200` with an empty body and `Restact-Webhook-Replay: 1` and does not run, and a full ledger is
   `503`.
   Admission charges the run to the owner here: at its limit the delivery is `429` `quota` or `503`, with no claim
   taken.
8. The owner's account: past `deliveriesPerDay` is `429` `quota` and the claim is released.
9. The verb runs as the anonymous principal, whatever credential the request carried, on the verified bytes. A verb
   that runs as its owner runs as that owner's attenuated principal instead (see [Runs as owner](#runs-as-owner)).
   `Idempotency-Key` is never read.

The claim is accepted when the verb answered below `400` and its writes committed, and released when no write can have
landed (an error return, a status of `400` or more, a trap, a limit, or a commit refused before its first store write), so
the sender's retry runs again. Where a write may have landed and the commit did not complete, it is accepted, and a
redelivery is answered as a replay. A delivery of a verb that runs as its caller runs as the anonymous caller and
relaxes nothing, so on a host with authentication configured its verb may not write objects: the write is refused `401`
`unauthorized`, as an anonymous caller's is, and the claim is released. A delivery of a verb that runs as its owner runs
as the owner and may write where the owner may. Such a verb's `execute` policy admits the anonymous principal, so any
valid signature can trigger it. Where no authentication is configured, the object's `$policy` decides
what the anonymous principal may write.

A composed call and `core.invoke` to a gated verb are `403` `forbidden` with the step 2 detail, and the MCP
`call_action` tool answers as a request with no signature fields: `403` `signature-invalid` (`missing-header`) unless an
earlier step refuses first. A gated verb is always an action, so `call_function` is `405`.

A [site check](#http-responses) that refuses the response, fails or is late releases the claim too, and the sender gets
`422`, `500` or `504`. A provider may then deliver again, and the verb runs again. A rule that always refuses does that on
every redelivery, each charged to the owner's account. A delivery verb whose answer the provider does not read can
answer `204` with no body and no header fields, which leaves a check nothing from the verb to search.

### Audit

A refusal that carries one of the reasons below produces one record, `{ route, scheme, reason }`: the verb's route as
stored (`<pattern>:<verb>`), its scheme (`unknown` when the stored `verify` member cannot be read) and one reason:

- `too-large`, `wrong-route`, `missing-header`, `malformed-header`, `stale-timestamp`, `future-timestamp`: steps 1, 2
  and 4.
- `owner-changed`, `not-bound`, `secret-denied`, `secret-unavailable`, `key-too-short`: the key at step 5. A `not-bound`
  for a verb whose stored `verify` member cannot be read has scheme `unknown` and comes before step 1.
- `mismatch`, or `rate-limited` for a mismatch within 10 seconds of a key refresh, or of a mismatch under a key just
  read (a first load whose own delivery verified starts no window): step 6.
- `replay`, `in-flight`, `guard-full`, `quota`: steps 7 and 8.

An accepted delivery is not audited. Nor are the answers that have no listed reason, among them an admission refusal, a
body that could not be read, a request timeout, a ledger or charge store failure, a wrong method, step 3's refusals (the
execute policy and the `400`, `500`, `501` and `503` checks that follow it) and the `403` of a composed call or
`core.invoke`. An operator who alerts on the hook has to watch those elsewhere. The record never holds a key, a
signature, the key's length or a body, and neither does a response or a console line.

With `audit` set, the function gets every record, uncoalesced. A function that throws or returns a promise that rejects
is caught and the record goes to the console as if there were no function. The core calls the function synchronously, so
a slow synchronous one delays the answer; it does not wait for a returned promise. `route` is the stored text, unescaped:
a pattern may hold control and format characters, so escape it before you print it.

Without `audit`, the core prints `restact: webhook delivery refused: route=<route> scheme=<scheme> reason=<reason>` with
`console.warn`. The first line for a route and reason goes out at once. Later ones in the same second are held, and the
newest prints when the second ends, with ` dropped=<n>` added when n, the number left out, is above 0, so forged
deliveries cannot flood the log. In the line, each byte of the route outside visible ASCII, and `%`, is
percent-encoded. A console that throws is ignored. A held line does not keep the process alive.

## Native verbs

A native verb is a verb whose code is a function in the host process. The host registers it with the `nativeVerbs`
option when it creates the core. It is a server-provided verb in the protocol draft: it runs as server code, not in the
runner, and it is addressed, authorized, discovered and composed as an uploaded verb is. [ADR 0040](../../docs/decisions/0040-native-verbs.md)
has the full design.

```ts
import { createCore, VerbError } from "@restact/core";

const core = createCore({
  // runner, objects, verbs, principal: as above
  nativeVerbs: [
    {
      route: "feed:candidates",
      kind: "function",
      owner: "platform",
      policy: { execute: "public" },
      produces: "application/json",
      wallMs: 5000,
      async handler(ctx) {
        if (ctx.principal.sub === null) throw new VerbError("forbidden", "sign in to read a feed");
        // Scoped to the caller: only posts this caller may read.
        const posts = await db
          .candidatesFor(ctx.principal.sub, { signal: ctx.signal })
          .catch((e) => {
            // An outage the caller may retry. Any other failure becomes a 500 with a fixed detail.
            throw db.isUnreachable(e) ? ctx.unavailable(5) : e;
          });
        return new TextEncoder().encode(JSON.stringify(posts));
      },
    },
    {
      route: "users/{id}/timeline:rank",
      kind: "function",
      owner: "platform",
      policy: { execute: "public" },
      produces: "application/json",
      calls: [{ route: "feed:candidates", kind: "function" }],
      shadow: "allow",
      handler: (ctx) => ctx.compose("feed:candidates"),
    },
  ],
});
```

`GET /act/feed:candidates` runs the first handler. A user who owns `users/alice/timeline` can deploy a script at
`users/alice/timeline:rank` because the second verb has `shadow: "allow"`. That script wins on Alice's timeline, and
every other user's timeline still runs the native default.

### Registration

`createCore` reads the list once and throws a `TypeError` naming the entry and member for anything it does not accept,
including an unknown member. The registry is frozen: nothing adds, replaces or removes a native verb later. Each entry has
these members.

- `route`: the discovery form, such as `:search` or `users/{id}/timeline:rank`. It must parse as the `verb` parameter of
  a deploy does.
- `kind`: `"function"` or `"action"`. There is no default, because purity follows from it.
- `owner`: the subject recorded as the verb's owner.
- `policy`: `execute`, and optionally `read`, which defaults to `execute`. A native verb is listed only to callers it
  runs for and to its owner. `write` cannot be set.
- `produces`, `description`, `calls`: as the deploy parameters of the same names. `calls` lists the edges the handler may
  compose, each with a stated kind.
- `wallMs`: the wall-clock limit, 2000 ms when absent. It must be a positive integer, and a value above 30000 is
  clamped to 30000.
- `maxConcurrent`: how many calls of this verb may have an unsettled handler at once, from 1 to 4096, default 64. A call
  past the cap is refused `503`, on every path the pattern matches.
- `shadow`: `"deny"` (the default) or `"allow"`.
- `handler`: `(ctx) => Uint8Array | Promise<Uint8Array>`.

### The context

The core calls `handler(ctx)` once per invocation.

- `principal`: a frozen copy of the calling frame's principal. It is the real subject, never the pairwise view. Below a
  runs-as-owner switch the frame's principal is the lent owner's attenuated principal, not the original caller's.
- `input`: the input bytes, as an uploaded verb receives them.
- `path` and `ids`: the object path the call names, and the segments the `{id}` positions matched.
- `signal`: aborts when the frame ends, however it ends.
- `compose(route, input?)`: calls a verb declared in `calls`, as the calling frame, and resolves to its output bytes. `input`
  is a `Uint8Array` of at most 12 MiB and defaults to no bytes. Any other `input` rejects with a `TypeError` before the
  call takes its turn. A refusal rejects with a `VerbError`. Where the core does
  not advertise composition, in process, the call rejects `501` `unsupported-feature`.
- `objects`: the object import an uploaded verb gets, with every function returning a promise. Policy, property ACLs,
  the write scope, the owner quota and function purity hold as they do for a script. A [`query`](#query) with a
  malformed prefix, a value that is not a string included, rejects with `invalid-input`, and the invocation answers
  `422` even if the handler catches it.
- `log(line, level?)`: an entry on the tree's log sink.
- `unavailable(retryAfterSeconds?)`: returns the error to throw when a backend the handler needs cannot serve. The value
  is an integer from 1 to 30, and 1 when absent. Any other value throws a `TypeError`.

`compose` and every `objects` call share one queue per invocation and run one at a time, in the order the handler made
them. A call made after the handler has returned is refused.

### Outcomes

The handler returns bytes of at most 12 MiB for a `200`. A larger result is `500`, and a result that is not a
`Uint8Array` is `500`. A `VerbError` the handler constructs reaches the caller with the code's usual status:
`forbidden`, `not-found`, `conflict` and `invalid-input` keep `403`, `404`, `409` and `422`. A code only the server
attests (`unavailable`, `quota`, `timeout`, `request-in-flight`) built by hand becomes `422` `invalid-input`, as does a
malformed code. Any other code is the verb's own and is `422`. Any other throw is `500` with a fixed detail,
and its text is sent and logged nowhere, so catch and log it in the handler. A refusal from a context function passes
through unchanged. The error from `ctx.unavailable` is `503` `unavailable`.

A native function's `503` carries `Retry-After` while the tree has made no write through the core and no native action
has run. A native action's `503` never carries it, because the core cannot see what an action wrote to the host's state.

### Discovery and writes

A native verb appears in discovery and in the MCP `list_verbs` listing with the shape of an uploaded verb's entry, to the
callers its policy admits for `read` or `execute` and to its owner. A stored header at a native key is not listed. The
entry has no `maxMemoryBytes`, no `requiresFeatures` and `ownedByCaller: false`. `GET …:verb/code` answers `404`
after the read decision, with the detail "the verb has no code representation", and `policy` shows an empty `write`
list.

A write at a native key is `403` `forbidden` with the detail "the verb at this route is provided by the server and
cannot be written": `POST /act/modules?verb=`, `PUT` and `DELETE` of `:verb/code`, and `PUT` of `:verb/policy`. The
operator's root-scope removal does not reach it.

With `shadow: "deny"`, a deploy or code replacement of a more specific definition for the same verb name is `403`
`forbidden` with the detail "a server-provided verb covers this route". A definition is refused when its verb name
equals the native verb's and the two patterns agree segment by segment over their common length, where a segment agrees
when the two are equal or either is `{id}`. It must also be deeper than the native pattern, or at the same depth with the
literal at the first segment where one pattern has a literal and the other `{id}`. A removal is never refused. A stored
definition that already won when the core starts keeps winning, and can be removed but not replaced. List the verb names
a host already stores before it registers a native verb under one with `deny`.

Under `strict` object binding, a `DELETE` of an object that anchors a native verb is refused as the cascade refuses an
unowned verb (`403` to a reader, `404` to anyone else), because no caller may delete a native verb. A native verb is not
deployed, so the existence test for its anchor does not run. A host under `strict` creates each native verb's anchor
object at startup, and the object cannot be deleted while the native verb is registered.

### Server-provided verbs and their limits

Discovery does not mark a native verb. A host whose clients need to tell them apart lists its native verbs in its own
documentation. The core enforces these limits on a native verb:

- A wall-clock limit, `wallMs`, within the request's deadline. At the limit the caller is answered `504` and the
  handler's later outcome is dropped, but its code runs on until it returns.
- The `maxConcurrent` cap on unsettled handlers, and the 12 MiB output cap.
- Every check on `ctx.objects` and `ctx.compose` that a script faces.

The core sets no memory limit and no compute limit on a handler, and the descriptor shows neither. A native verb can keep
running beside a verb it composed. The core runs no two invocations of uploaded code in one tree at once.

### Rules for handler authors

A handler is trusted server code. The core cannot see the host's own state, so these rules are the author's.

1. Do only what the caller could do directly. Scope every query and every effect to `ctx.principal`.
2. Treat `ctx.input` as untrusted, including when an uploaded verb composed the native one.
3. A function has no side effect anywhere, the host's state included. The core refuses a function's `ctx.objects` writes
   and action edges, and nothing else.
4. Pass `ctx.signal` to every query and fetch, and return when it aborts. A write to the host's state after the `504`
   may still land. A call holds one of its verb's `maxConcurrent` places until its handler settles, after a `504` too,
   so set `maxConcurrent` above the call rate times the handler's time.
5. Never block the thread. A synchronous loop holds every request the runtime serves.
6. Output can reach untrusted code, since a composing uploaded verb receives it. Under pairwise identity, never return
   the caller's real subject and never pass it in a composed call's input.
7. Throw the error `ctx.unavailable(seconds)` returns when a backend cannot serve. A function's `Retry-After` hint rests
   on rule 3: a function that wrote to the host's state would turn the client's retry into a second write. An action's
   `503` never carries `Retry-After`.
8. Make host writes idempotent across runs of one request, including overlapping runs. A `504` releases the
   `Idempotency-Key` claim, so a retry under the same key can run while the first handler still runs. Write
   conditionally, or key each write on a value the input carries.
9. Never call `core.invoke` from a handler. It opens a new tree with a fresh deadline, which the protocol forbids for a
   sub-invocation. Call `ctx.compose`.
10. Use `ctx.objects` for restact objects. A direct object store write skips the ACL, the write scope, the owner quota and
    the binding rules.
11. Await every `ctx.compose` and `ctx.objects` call before returning. A call still pending when the handler returns
    still runs, and its refusal becomes the answer.
12. Choose an `owner` subject that no principal provider issues to a person, since `owner` matchers and `meta` read it.

Native verbs add no authority to uploaded code. An uploaded verb reaches a native verb only over an edge it declared, as
the tree's principal, with input it chose. Uploaded verbs still need a preempting runner or `trustedVerbs: true`
([Trusted verbs](#trusted-verbs)). A core whose verbs are all native still needs a `runner`. The in-process runner with
`trustedVerbs: true` is safe beside a verb store with no write methods only. A native frame is never owned by the
caller, so under pairwise identity `ctx.objects.setSubject` is refused `403` without the caller's consent.

## Site checks

A site check is a rule your application registers when it creates the core. It decides which answers leave an address,
whoever uploaded the verb or wrote the object there. No deploy, code edit or policy change alters it. This one refuses a
word in every kind of answer the site sends: from a function or an [action](#actions), a raised error, an
[HTTP response](#http-responses) and a [stored object](#stored-objects). One check on `/` covers the site.

```ts
import { createCore, type SiteResult } from "@restact/core";

const banned = /\b(?:casino|jackpot)\b/i;

function noBannedWords({ strings }: SiteResult) {
  // No text to search (not UTF-8, or another charset): this site refuses it.
  return strings !== null && !strings.some((text) => banned.test(text.normalize("NFKC")));
}

const core = createCore({
  // runner, objects, verbs, principal: as above
  siteChecks: [{ under: "/", check: noBannedWords }],
});
```

The next three use `prepare`, which returns the rule for one call's answer. Here `club/rules:pick` may answer only up to
five distinct IDs from a fixed list. `club/rules:suggest` has a list for each caller: only the subject `bo` may be
offered `night-ferry`.

```ts
const shelf = new Set(["kites", "red-moon", "night-ferry"]);

const upToFive = (allowed: ReadonlySet<string>) => (ids: unknown) =>
  Array.isArray(ids) &&
  ids.length <= 5 &&
  new Set(ids).size === ids.length &&
  ids.every((id) => allowed.has(id));

const fixedList = () => ({ accept: upToFive(shelf) });

const forEveryone = new Set(["kites", "red-moon"]);

const listByCaller = ({ caller }: { caller: { sub?: unknown } }) => ({
  accept: upToFive(caller.sub === "bo" ? shelf : forEveryone),
});
```

`clubEvening` reads tonight's games from the object `lineup`, which only `admin` writes, hands them to the verb as its
input and accepts an answer that fits two hours.

```ts
import type { SitePrepareCall } from "@restact/core";

type Game = { id: string; minutes: number };

// IDs and durations only; null for a malformed row or a repeated ID.
function gameRows(value: unknown): Game[] | null {
  if (!Array.isArray(value)) return null;
  const games = new Map<string, Game>();
  for (const row of value) {
    const { id, minutes } = row ?? {};
    if (typeof id !== "string" || !Number.isInteger(minutes) || games.has(id)) return null;
    games.set(id, { id, minutes });
  }
  return [...games.values()];
}

async function clubEvening({ read }: SitePrepareCall) {
  const games = gameRows(await read({ path: "lineup", member: "games", owner: "admin" }));
  if (games === null) return null;
  const minutes = new Map(games.map((g) => [g.id, g.minutes]));
  return {
    maxBytes: 512,
    input: games,
    accept(ids: unknown) {
      return (
        Array.isArray(ids) &&
        ids.length <= 5 &&
        new Set(ids).size === ids.length &&
        ids.every((id) => minutes.has(id)) &&
        ids.reduce((sum, id) => sum + (minutes.get(id) ?? 0), 0) <= 120
      );
    },
  };
}

const club = createCore({
  // runner, objects, verbs, principal: as above
  siteChecks: [
    { route: "club/rules:pick", prepare: fixedList },
    { route: "club/rules:suggest", prepare: listByCaller },
    { route: "club/rules:plan", prepare: clubEvening },
  ],
});
```

The rules shared with other REST:ACT servers are in the
[usage constraints contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#shared-contract-for-embedding-applications):
what each hook is for, the order they run in and what counts as a result. The choices this host makes are in
[ADR 0049](../../docs/decisions/0049-site-checks.md). This version has `check` and `prepare`. It has no `filter`.

### A check that asks a model

A `check` or a predicate may answer with a promise. This check asks a model about the text of an answer or a stored
object.

```ts
import type { SiteResult } from "@restact/core";

// Your call to the model. It answers "allow" or "block" and stops when `signal` aborts.
declare function askModel(text: string, signal: AbortSignal): Promise<string>;

const verdicts = new Map<string, boolean>(); // by content, oldest first
let asking = 0;

async function modelCheck({ strings, signal }: SiteResult) {
  if (strings === null) return false;
  const text = JSON.stringify(strings);
  if (text.length > 16_000) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const key = new Uint8Array(digest).join(".");
  const known = verdicts.get(key);
  if (known !== undefined) return known;
  if (asking >= 4) return false; // too many calls open: refuse
  asking++;
  try {
    const answer = await askModel(text, signal);
    if (answer !== "allow" && answer !== "block") return false;
    verdicts.set(key, answer === "allow");
    if (verdicts.size > 10_000) verdicts.delete(verdicts.keys().next().value as string);
    return answer === "allow";
  } finally {
    asking--;
  }
}

const moderated = createCore({
  // runner, objects, verbs, principal: as above
  siteCheckTimeMs: 10_000,
  siteChecks: [{ under: "/", check: modelCheck }],
});
```

An unknown answer, a text too long to send or a fifth call at once is refused with `422` and not remembered, so a later
call asks again. If `askModel` throws or rejects before the time limit, the caller gets `500` and the log gets the
exception. After the limit it is `504`.

**A read or write of a stored object takes no [admission](#admission) slot, so nothing in the server limits how many checks
run at once.** A check that pays per call must remember its verdicts and limit its own model calls. A site owner can add outside
limits, such as a rate limit in front of the server.

At its limit a check should refuse at once, as this one does, and not queue. A waiting check keeps the parsed answer in
memory, about 19 MB for a 1 MiB object of small members, so a few hundred queued reads or writes can end the process. If
your check has to wait, limit in front of the server how many requests for objects it serves at once.

The four places here are shared, so one busy caller can fill them and everyone else's new answers are refused until one
is free. Count per `caller` as well if that matters on your site. A model call that ignores `signal` and never ends
keeps its place until the process restarts.

The text comes from whoever uploaded the verb or wrote the object, and it may tell the model to answer "allow". Send it
as data, apart from your instructions, and put rules that must always hold in a plain check beside this one.

- **Time.** The hooks share the verb's time limit. `siteCheckTimeMs`, from 0 (the default) to 30000, lets a `check` or
  a predicate run that much past it. It gives the verb and `prepare` nothing more. It never passes the request deadline
  or the time a parent has left. A [stored object](#stored-objects) has no verb limit. Whoever uploads a parent verb
  sets the parent's limit, so a composed call can be late although the same check is quick enough when the address is
  called directly.
- **`signal`.** A check's `signal` aborts when judging reaches its time limit, and also once the answer is judged, so pass
  it to whatever the check calls. The `signal` given to `prepare` ends with preparation. A predicate gets its own as the
  second argument, `accept(value, { signal })`.
- **A check that hangs.** The caller gets `504` and the log gets one line that names the entry. A verb call keeps its
  [admission](#admission) slot until then, and by default all anonymous callers together share 8.

### What a scope covers

Each entry has one scope and one hook.

- `route: "club/rules:pick"` covers `:pick` at `club/rules` and at every address below it, whether or not a verb is stored
  there. A `:get` route also covers the plain reads of those objects, including one that a `:list` accessor answers.
- `under: "club/rules"` covers every verb and object at `club/rules` and below, native verbs included. `under: "/"` is the
  whole site.

The address that counts is the one called, so inherited code and calls through composition, MCP and `core.invoke` are
covered too. An answer from a covered verb route or object path carries `Cache-Control: private` unless it sets its own, so
shared caches no longer keep a public object there. This holds for a path whose check skips `objects` too. An answer given
before the address is served, such as a `401`, is not marked.

`createCore` throws a `TypeError` for a scope it cannot honor:

- `{id}` or `*`, since a scope is one path and never a pattern.
- A percent escape, such as `club/%72ules`.
- A control character, a backslash, `?` or `#`.
- A space at the start or end of a path segment or verb name.
- An invisible character, such as a zero-width space or a no-break space, which pasted text can carry. Some real names hold
  one, such as a Persian word or a joined emoji. Cover such an address with a parent scope.
- A `route` that is not a concrete verb route, or an `under` that is not `/` or an object path.

It also throws for `filter`, for `prepare` with `under` or with `skip`, and for a second `prepare` on one route.

### Stored objects

A `check` also judges reads of the stored objects in its scope. Anyone who may write one member of an object can therefore
make the whole object unreadable by storing refused content in it. They gain no read and no write. This check lets the
subject `admin` read such an object so that it can be repaired.

```ts
const repairable = (result: SiteResult) =>
  (result.kind === "object" && result.caller.sub === "admin") || noBannedWords(result);
```

- A plain read, `HEAD`, MCP `get_object` and the response to a write are judged. The result has kind `"object"` and route
  `<path>:get`, and holds the whole representation this caller would get, after authorization. For a writer who may not
  read the object, that is the members they sent.
- A verb that reads an object through the host is not checked for that read. Its own answer is.
- A refused read is `422` with no `ETag`, never a `304`.
- A write is judged after it has landed. If the judgement refuses, fails or is late, the write stands: `201` for a new
  object or `204` for an existing one, no body and no `ETag`, and a log line with the path. **A client must accept a `PUT`
  answer without a body.**
- Judging has 2 seconds plus `siteCheckTimeMs`, within the request deadline.
- Reads and writes take no admission slot. See [A check that asks a model](#a-check-that-asks-a-model) if your check pays per call.
- A stored value that is not strict JSON for a hook cannot be read at a checked path: one with more than 64 levels,
  counting the object itself, or with a lone surrogate.

### HTTP responses

A `check` judges the response of an [HTTP verb](#http-verbs), whether the verb is a function or an action. Its `kind` is
`"response"`, and it has two members of its own.

- `status` is the status that will be sent.
- `headers` maps lower-case names to the values the verb set, after the server's own checks. A forced `attachment` shows in
  `content-disposition`. The content type is in `mediaType`, not here. `cache-control` holds the verb's directives without
  the ones the server adds.
- `strings` holds the body's text, then the header values, then the decoded name of an encoded file name (`filename*`). A
  percent-encoded `Location` is not decoded. Text in a parameter of the type a verb sets, such as
  `text/html; note=word`, is only in `mediaType`, so a word check should search that too.
- An answer with no body has no `value`.

For a body that is not UTF-8 text, `strings` is `null`, so the header text is only in `headers`. A check that lets such
content through must look at `headers` itself. The word check in the first example refuses it.

An answer of `400` or more that the verb wrote is judged too, and a refusal is `422` whatever status the verb set. A
refused, failed or late answer writes nothing and sends none of the verb's headers. For a signed delivery, see
[Deliveries](#deliveries).

### Actions

An action's answer has kind `"action"` and is judged before the action's writes are committed. A refused, failed or late
answer drops what the call still holds: its writes to its own object and to shared properties. These stay, and the answer
does not say so:

- Writes to other objects, such as by `setAt` or `removeAt`.
- Every `setAtIf`.
- What a child action that finished wrote.
- What a native handler did outside its context, such as an email it sent.

An [HTTP verb](#http-responses) of kind action writes nothing when its response is refused.

An action that returns nothing is judged with no `value`. A check that reads `value` must allow for that. Otherwise it
refuses every action without an answer, and those actions lose their writes.

A refusal releases the [`Idempotency-Key`](#idempotency-key) claim, so a retry runs the action again, and whatever stayed
the first time happens again. A replay of an approved answer is not judged, so a rule you tighten later does not reach it.

### What is outside the checks

The [contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#what-a-check-sees) leaves these out:

- Source code, descriptions, schemas and other verb metadata, discovery, generated API documents and the routes your
  application adds. An uploader writes some of that text, so control who can read it.
- What is saved. A check limits what leaves an address, not what a write stores or what a caller sends as input.
- The runtime's message in `restact_failure`, which only a caller who may replace the code receives.

A check can name kinds in `skip` to leave them unchecked on purpose: `errors`, `objects`, `responses` or `actions`.
Whoever can write or deploy under the scope can then send content of that kind past the check, so a name left from an
earlier version keeps the gap until you remove it. A function's answer cannot be skipped.

A check is as good as its rule. The word check above misses a word that HTML tags split or one shown in an image.

### What a check receives

A `check` returns `true` or `false`, or a promise of one. Its argument is frozen.

| Member               | What it holds                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `kind`               | `"function"`, `"action"`, `"object"`, `"response"` or `"error"`.                                    |
| `route`              | The called route, or `<path>:get` for a stored object.                                              |
| `caller`             | A copy of the request's principal, with the real subject, whatever the verb or a parent runs as.    |
| `bytes`, `mediaType` | The hook's own copy of the answer, and the type it is sent with. For an error, its message as text. |
| `value`              | The parsed answer, for a JSON type. Absent for an action or HTTP response with no body.             |
| `status`, `headers`  | For an [HTTP response](#http-responses).                                                            |
| `strings`            | The decoded JSON strings and member names, or the text. An error gives its code and message.        |
| `code`, `message`    | For an error.                                                                                       |
| `signal`             | Aborts at the time limit of judging, and once the answer is judged.                                 |

`strings` is `null` when the answer is not UTF-8 text or names another charset. Decide what your hook does then: a
word check that returns `true` lets those bytes through. `value` and `strings` are frozen, so copy before you sort
(`[...value].sort()`).

### Preparation

A `prepare` hook receives `route`, `caller`, `signal` and `read`, and may be `async`. It returns `null` to refuse the
call, or `{ accept, input?, maxBytes? }`. `accept(value, { signal })` returns `true` or `false`, or a promise of one,
for the parsed answer and never sees an error.

The target must be an uploaded function that is not an HTTP verb, does not run as its owner and declares
`application/json`, alone or with an unquoted `charset=utf-8`. Any other parameter is refused too, since callers receive the
type and `accept` never sees it. Anything else at the address, a native verb included, answers `422` before the input is read.

A `:get` route can be prepared too. A read that storage would answer is then `422` and the hook is not called. An eligible
`:get` accessor, or an eligible `:list` one that answers a bare read, is prepared like any function. A write's response
leaves its representation out, and nothing is logged.

`read({ path, member, owner })` returns a copy of one stored member of one object. It may be called once, while the
hook is preparing. It uses the **original caller's** permissions, not those of the verb or a parent. The object must be
owned by `owner`, and the member must be stored on that object and readable by the caller. Inherited values, defaults and
shared properties count as missing.

A failed read decides the answer, even if the hook catches the rejection or never awaits it. All such refusals look the
same, so a mistyped `owner` is a `422` that names nothing and logs nothing. Check it first when every call is refused.
A second call to `read`, or a malformed argument, is a mistake in the hook and answers `500` with a line in the log.

`input` replaces the caller's input, as JSON. Without it the verb gets what the caller sent. `maxBytes` refuses a larger
answer before it is parsed. When several `prepare` hooks cover a call, the closest one that gives an input wins and
the smallest `maxBytes` applies.

### Outcomes

| When                                                                                              | Status and code           |
| ------------------------------------------------------------------------------------------------- | ------------------------- |
| A `check` or `accept` returns `false`, a JSON answer is not strict JSON, or it is over `maxBytes` | `422` `result-refused`    |
| The target cannot be prepared, `prepare` returns `null`, or `read` finds nothing it may return    | `422` `result-refused`    |
| A read from storage where a `prepare` covers `:get`                                               | `422` `result-refused`    |
| A hook throws, rejects or gives the wrong type, `read` is misused, or `input` is not JSON         | `500` `internal`          |
| A covered verb's answer or HTTP response is over 12 MiB                                           | `500` `internal`          |
| `input` is larger than the server's input limit                                                   | `413` `payload-too-large` |
| The store fails during `read`                                                                     | `503` `unavailable`       |
| Preparation or the verb passes the verb's time limit, or judging is not done in time              | `504` `timeout`           |
| The server refuses or ends the call itself (authorization, a limit, a trap)                       | Unchanged, and unjudged   |

For the response to a write, see [Stored objects](#stored-objects).

A verb's raised error keeps its status and code if the checks accept it. On a `prepare` route it also gets fixed text:
`invalid-input`, `forbidden`, `not-found` and `conflict` keep their code, and any other code the verb chose becomes `422`
`invalid-input`. A refusal the server raised and the verb passed on keeps its status and code
([ADR 0049 section 8](../../docs/decisions/0049-site-checks.md#8-raised-errors)).

A `result-refused` answer names neither the rule nor the value. While any site check is registered, a verb that raises
that code itself gets `422` `invalid-input`.

### Rules for hook authors

1. Only `true` accepts. Hooks run one after another and their times add up, and the first refusal ends the step.
2. Keep synchronous work bounded. A hook that blocks cannot be interrupted, and it stops every request on the thread.
3. Preparation, the verb and the checks share the verb's time limit, so a slow read leaves the verb less.
4. The uploaded verb reads the replacement input. Keep the caller's subject and claims out of it.
5. A covered verb's answer, an HTTP response included, is held to 12 MiB. Parsing a large JSON answer blocks the
   thread: 12 MiB of small objects took 1.4 s on a laptop. Set `maxBytes` where you expect small answers.

## Verbs: resolution and invocation

`GET`, `HEAD` or `POST` on `<base>/act/<path>:<verb>` runs the verb. A function takes `GET` and `HEAD`, with the input
in `?input=` (form-decoded to bytes; repeated, invalid UTF-8, a non-zero `Content-Length` or any
`Transfer-Encoding` is `400`); an action takes `POST`, with the input in the body. Any other method on a route that
resolves is `405` with `Allow`;
`OPTIONS` is `204`; an unresolved route is `404` for every method.

The core resolves over the request's path: the deepest pattern that matches wins (`{id}` matches any one segment), and
at the same depth the more literal pattern wins. Resolution ignores policy: a more specific definition the caller may
not execute is `401`/`403`, never skipped. Reads of `:verb/code`, `/meta` and `/policy` resolve the same way and name
an ancestor's definition in `Content-Location`; writes keep targeting the exact pattern. On these property paths a
segment that decodes to `{id}` names the wildcard however it was sent, so `PUT /pets/%7Bid%7D:feed/code` replaces the
code of `pets/{id}:feed`, which serves every pet. A client that builds a verb-property path from a name it did not
choose refuses the name `{id}`.

The verb's stored `execute` policy decides, then `requires` (`501` for an unadvertised token), then the 12 MiB input cap
(`413`). The runner's deadline is the verb's `wall_ms`, 2000 ms when it declares none. A success is `200` with the
output and the verb's `produces` as `Content-Type` (the default of its code when it declares none; see
[deploy parameters](#deploy-parameters)), plus
`X-Content-Type-Options: nosniff` and a `Content-Security-Policy` that allows no script; a script-capable type other
than `text/html` is also sent with `Content-Disposition: attachment`. Every answer to a function's `GET` or `HEAD`
is `Cache-Control: private` and varies on `Authorization` and the provider's identity fields. A function's output
carries a weak `ETag`, with `If-None-Match` (`304`) and `If-Match` (`412`) evaluated after the run.

A runner
outcome is settled by the table in ADR 0009: a code only the server attests is never passed on from a verb. Every
problem the core builds on a verb path carries `restact_verb`: `:v` on the bare path, `:v/code`, `:v/meta` or
`:v/policy` on a property path. A verb's own `application/problem+json` output is its result and is passed on unchanged.

### Query parameters on a verb's route

A function takes `input` and an action takes no query parameter. An [HTTP verb](#http-verbs) of either kind also takes
the names it declares in `request_query`, and with `*` there the core drops every other name instead of refusing it,
`input` on an action and the reserved names excepted. A refused name is `400` `invalid-input` and the verb does
not run. The name, cut at 64 characters, is in the `detail` and in an `errors` entry; the value is never repeated.

```http
GET /restact/act/shelf:fits?players=5

400 {"restact_code":"invalid-input","detail":"unrecognized query parameter players",
     "errors":[{"detail":"unrecognized query parameter players","source":{"parameter":"players"}}], …}
```

- `access_token`, and a name starting with `_` that the protocol doesn't define, are refused on `GET`, `HEAD` and `POST`
  before the verb is looked up, so the answer is the same for every caller and at a route with no verb. A credential that
  fails is still `401` first.
- Any other name, `input` on an action included, is refused once the caller may run the verb and
  [admission](#admission) has taken the call. Without `execute`, at a route with no verb, with the wrong method or over a
  limit, the answer is the one the request gets without the parameter.
- The refusal comes before the body is read and before an `Idempotency-Key` is claimed, so a repeat that adds a parameter
  the verb does not take is `400` and not a replay.
- `OPTIONS` reads no query. The MCP facet, composed calls and `core.invoke` have none.

### When a verb fails while it runs

A verb that throws an error without a code of its own, or whose async entry point never settles, is `422`
`script-error` with the detail "the verb's script failed". A component that traps is `500` `trap` with the detail "the
verb's code faulted while it ran". An HTTP `handle` whose return value has the wrong shape, such as a non-object or an unexpected key, is `500` `invalid-verb-response`
with the detail "the verb returned a response the server cannot send". Every caller reads the same `detail`. A caller who may replace the failed verb's code
also gets the runtime's message in `restact_failure`:

```json
{
  "type": "about:blank",
  "title": "script-error",
  "status": 422,
  "restact_code": "script-error",
  "detail": "the verb's script failed",
  "restact_failure": {
    "message": "Error: Pick a game on the shelf\n    at invoke (eval_script:3:17)\n",
    "source": { "name": "shelf:played" },
    "line": 3,
    "column": 17
  },
  "restact_verb": ":played"
}
```

The core checks the request principal's authority for `PUT …:verb/code` on that definition. The
[character rule for new code](#characters-of-a-new-path) leaves these permissions unchanged on stored routes.
If the verb ran on lent authority ([Runs as owner](#runs-as-owner)), only its owner with full authority
reads the member. No one else gets any part of the message or the position, and a read-only verb store gives the member
to no caller. A check that fails or runs out of time leaves the member off.

`message` is the runtime's text, unedited. `source.name` is the failed verb's route, a pattern verb named by its
pattern. `source`, `line` and `column` are absent when the message ends in no script stack, always so for a component
trap or a malformed `handle` response, and the pool's 4,096-byte cap on a message can cut the stack off. An empty message sends no member. The core writes
the message to no log.

An error a verb raises with a code of its own reaches every caller with its code and text
([authoring verbs](../../docs/authoring-verbs.md#errors)). See [ADR 0045](../../docs/decisions/0045-failure-detail.md).

### When a 5xx says the verb ran

A client tells two kinds of 5xx apart by the problem `detail`, which is a cause, then `; `, then a clause.

Nothing ran, so the request can be retried: the core refused the call before the runner was handed the verb, or the
runner refused it for want of an executor. A principal provider that fails on a verb
route or `POST /mcp` is the first kind. An [admission](#admission) refusal is the same: `429` for the caller's own limit
and `503` for the server's, each with `Retry-After: 1`. A composed call that admission refused and its parent passed up
is "the verb may have written", since the root had begun.

The [workerd driver's optional daily caps](../runner/README.md#hosted-cloudflare) can also refuse a call or deploy
with 429 `quota`. A root refusal says nothing ran and gives `Retry-After` of 1 to 30 seconds over HTTP. A parent
passing on a child's refusal says the verb may have written and gives no retry hint. The deployment-wide breaker
and failures to check a budget still give 503 `unavailable`.

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 2
Content-Type: application/problem+json

{"type":"about:blank","title":"Service unavailable","status":503,"restact_code":"unavailable",
 "detail":"the verb runner is unavailable; nothing ran, so the request can be retried"}
```

The verb may have written, so check state before retrying: every other 503 (a parent that passes up a child's refusal
included), a 500 from a lost executor, and every 504.

```http
HTTP/1.1 500 Internal Server Error
Content-Type: application/problem+json

{"type":"about:blank","title":"Internal error","status":500,"restact_code":"internal",
 "detail":"the verb runner failed during the call; the verb may have written, so check state before retrying"}
```

Among these 5xx answers `Retry-After` is sent only on a "nothing ran" 503, as whole seconds from 1 to 30. A runner that
gives `retryAfterMs` on an `unavailable` it minted (the pool does during a failed-start backoff) sets it, rounded up; otherwise it is 1.
A 503 that needs the operator (`the verb runner needs its operator; nothing ran`) carries none, and neither does a code
an executor claimed. A runner whose integrity check fails answers `500` with `the verb runner failed its integrity
check; the operator must reinstall it`. In a `/mcp` tool result and from `core.invoke` the `detail` is the only signal; there is no
`Retry-After` member. The request deadline's `504` keeps its own sentence, which says writes may have landed.

No text of a runner's message reaches a client in the `503`, the `500` `host-error` and the `504` answers. Without the `idempotency` option restact-js ignores `Idempotency-Key`, and with it
a `504` frees the key ([Idempotency-Key](#idempotency-key)). Either way a client checks state before it retries the
second kind, and an agent harness's automatic tool retries stay off against it.

### Idempotency-Key

A host that honors the header passes a ledger:

```ts
import { createCore } from "@restact/core";
import { sqliteStore } from "@restact/store-sql";

const store = sqliteStore(db);
const core = createCore({
  // ...
  objects: store.objects,
  verbs: store.verbs,
  idempotency: { ledger: store.ledger }, // retentionMs, maxResultBytes and caps take their defaults
});
```

A client then sends the same key on a retry:

```http
POST /restact/shelters/s1/adopt HTTP/1.1
Authorization: Bearer <token>
Idempotency-Key: adopt-a7-at-s1
Content-Type: application/json

{"animal":"a7"}
```

The first request runs the verb. A repeat of it within the retention window gets the stored answer, with the same
status, header fields and body, and the verb does not run. [ADR 0029](../../docs/decisions/0029-request-ledger.md) is the
reasoning. With `idempotency`, discovery advertises the feature `idempotency-key`; without it the core ignores the
header and does not advertise the feature.

Options, each checked by `createCore`, which throws a `TypeError` that names the member:

| Member           | Meaning                                                                                       | Default                      | Range                          |
| ---------------- | --------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------ |
| `ledger`         | a `RequestLedger` with `claim`, `accept`, `release` and `charge` (and `sweep`, if it has one) | required                     | an object with those functions |
| `retentionMs`    | how long a stored result answers a repeat                                                     | 86400000 (24 h)              | integer, 1000 to 604800000     |
| `maxResultBytes` | the largest answer that is stored                                                             | 1048576 (1 MiB)              | integer, 1 to the input cap    |
| `caps`           | `ownerCount`, `ownerBytes`, `totalCount`, `totalBytes`                                        | 1024; 16 MiB; 65536; 256 MiB | positive safe integers         |

`caps` is a plain object. A name other than the four, including one inherited from a prototype, throws. Every claim
reserves `maxResultBytes` against its owner's byte cap until its result is stored, and counts one entry against the
total; `totalBytes` counts stored results at their real size, a claim is refused while less than `maxResultBytes` of it
is free, and a result that no longer fits is not stored, so a retry of that request runs again. A ledger that sets its
own `maxResultBytes` caps the option: `createCore` throws when the option, the default included, is above it. The D1
store's ledger sets one (see [`@restact/store-sql`](../store-sql#the-request-ledger)).

The request is its method, `Content-Type`, body and, on an HTTP verb, the declared query parameters it carries, names
and values in order. A parameter that `*` drops is not part of it. So a key reused with a changed declared value is
`422`, as with a changed body.

**Where the key is honored.** On a `POST` to an action route, from a signed-in caller, whether the verb is a plain action
or an HTTP verb of kind action. The scope is the caller's subject, the request's route and the key, so another caller or
another route with the same key is a different request.

**Where it is ignored**, with no answer of its own: an anonymous caller, `GET` and `HEAD`, a verify-gated verb, deploy,
verb property writes, the data plane, `/mcp`, [`/secrets`](#secrets), `core.invoke` and every composed call.

**The key.** It is 1 to 256 visible ASCII characters (space included). Any other value, including one that holds `, `
because a Fetch runtime joined two header lines, is `400` `invalid-input` and the verb does not run. The key is compared
as received, so `"abc"` and `abc` are two keys.

**The answers**, for a keyed request that reaches the ledger:

| Situation                                                                                | Answer                                                                           |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| a new key                                                                                | the verb runs, as it would without a key                                         |
| the key is repeated with the same request and the first finished                         | the stored answer; the verb does not run                                         |
| the key is repeated while the first request is still running                             | `409` `request-in-flight`, at once, with `Retry-After: 1`                        |
| the key is repeated with another method, content type, body or declared query parameters | `422` `invalid-input`                                                            |
| the ledger is full for the caller or in total, or the store fails                        | `503` `unavailable`, "nothing ran", with `Retry-After: 1`; the verb does not run |
| the store holds a finished entry with no result                                          | the same `503`; the verb does not run                                            |

A client may repeat a request answered `request-in-flight`, and must not repeat it before the time `Retry-After` gives.
A `409` `conflict` is the verb's own or a write conflict and says nothing about an earlier attempt, so a client does not
retry it on the ground that one may still be running. Only the server attests `request-in-flight`: a verb that returns
it gets `422` `invalid-input`.

The caller's current `execute` grant is checked before a replay, so a caller whose grant was revoked gets the refusal it
would get without a key.

**What is stored.** Only a committed success: a plain action's `200`, and an HTTP verb's status below `400` whose writes
all committed. Every other outcome frees the key: the verb's own error, an HTTP verb's status of `400` or more, a trap, a
limit and a refusal. So does a `504`, which says writes may have landed. A client that retries after a `504` runs the verb
again, as it would without a key, so the verb keeps its own retry safety
([Partial commits and retries](#partial-commits-and-retries)). An answer larger than `maxResultBytes` is not stored and
its key is freed at once: the key guards results up to that size, and the first request's answer is unaffected.
A release that fails leaves the claim to lapse after the request deadline, the wall ceiling and 60 s, and a repeat is `409`
`request-in-flight` until then.

**Instances.** Every instance needs the same ledger. With a ledger per process, a repeat that reaches another instance
runs again, and the core cannot see that. Put one database behind them, as with `etagKey`.

**The sweep.** A keyed request that reaches the ledger starts `ledger.sweep(now, 1000)` at most once per 60 s per core, when
the ledger has `sweep`. The core does not wait for it and ignores its errors, and the call has a 5 s bound. A host that
wants expired rows gone whatever its traffic sweeps on a schedule too. On Cloudflare Workers nothing keeps that sweep
alive once the response is sent, so a Worker host sweeps from a Cron Trigger (see
[the store-sql README](../store-sql#the-request-ledger)).

**The header and verbs.** `idempotency-key` is on the fixed deny of request headers. `createCore` throws if
`httpVerbs.requestHeaders` lists it, and a stored verb that declares it in `request_headers` answers `501`.

**The write scope.** A replay carries the write scope of the original: the stored answer holds the `Restact-Write-Scope`
field when the original had one, and the replay sends it and lists it in `Vary`. The scope is not part of the request's
identity, so a repeat with another scope, or none, replays. A malformed field is `400` before any claim.

The conformance check `REC/IDEM-01` is an expected pass.

### Write scope

[How the rules work together](../../docs/access.md#how-the-rules-work-together) shows where this fits.

A caller bounds what a verb can write for one request with the `Restact-Write-Scope` field. The field names up to 16
object paths, as written after `/act/` with no leading `/`, or the token `none`. A member sent with one leading `/`
is read as the member without it, and the response field never carries the `/`; `"//shelters/s1"`, `"/"` and `""`
are `400` `invalid-input`:

```sh
# BASE is the server's base URL and TOKEN a bearer token. The verb may write under shelters/s1 and nowhere else.
curl -si -X POST "$BASE/act/shelters/s1:adopt" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H 'Restact-Write-Scope: "shelters/s1"' -d '{"animal":"a7"}'
# HTTP/1.1 200 OK
# restact-write-scope: "shelters/s1"
# The response's Vary field also lists Restact-Write-Scope.
```

A write the verb makes with the caller's authority whose target is outside every member is refused `403` `forbidden`.
A member covers the object at that path and everything below it. `none` covers nothing, so the invocation writes
nothing. The refusal is decided from the target path and the scope alone, before the core reads anything stored at the
target, so it reveals nothing about what exists. A verb that catches the catchable `forbidden` of its call carries on;
one that lets it out answers `403`. Every write through the [object import](#the-object-import) is checked (`set`,
`setAt`, `setAtIf`, `setSubject`, `setSubjectAt`, `remove`, `removeAt`, `delete`, `deleteAt`, and a creation), after the path and name check and
before the value check. For a `shared` name the target is the object the property is declared on. A scope never admits a
write that policy refuses.

The scope belongs to the request and covers its whole invocation tree: a composed child runs under its parent's scope
and no verb can read, widen or replace it. A `PUT` or `DELETE` on an object path under a scope is checked the same way
(`PATCH` and `POST` stay `405`), after the anonymous refusal and before the body is read. `core.invoke` runs with no
scope.

**Where the field is read.** On a verb invocation (any method on a verb route with no property) and on an object path.
Any other request that carries it is `400` `invalid-input`: discovery, deploy (`/act/modules`), a verb property, `<base>/act`,
an unknown path, and `/mcp` when the facet is off. The `400` comes before authentication and has a fixed detail that
names no member.

**The value.** A list of 1 to 16 quoted strings with no parameters, separated by commas, or the token `none` alone. Each
member is an object path with every segment concrete and no verb. It is percent-decoded once and must name an object a
client can address at `<base>/act/<member>`, so the member `a%20b` is the object `a b`. A member that holds `*`, `{` or
`}` after decoding, `modules`, a 17th member, a parameter, an empty value or any other token is `400` `invalid-input` and
nothing runs.

**The echo.** A response to a request that applied a scope carries the field with the members as received, and lists
`Restact-Write-Scope` in `Vary`. The `400` for a bad field carries neither. A response with no field in it was not
bounded, which is how a client tells that an intermediary removed the field. The field is in both lists of
[`core.cors`](#cross-origin-scripts), for a host that serves browsers cross-origin.

**MCP.** Only a `tools/call` of `call_function` or `call_action` reads the field, from the HTTP request of `/mcp`, and
it scopes that call as above. On any other tool the field is a `400` tool error, and on any other message or HTTP
method, an HTTP `400`. A malformed value on either is a `400` tool error with no echo. The
[revision and header checks](#mcp) of `/mcp` and the JSON-RPC check of `arguments` (`-32602` when it is not an object)
come first, even when the field is malformed; nothing runs and nothing is echoed. A valid field on a property route or
on `modules` answers a `404` tool error with the echo, where HTTP answers `400`.

**What it does not bound.** Reads, the caller's compute, and what a verb does with data it may read, including copying
it inside the scope. A verb can catch the refusal and answer `200`. Every frame runs as the caller, or as its owner when
that owner is the scoping caller, so every frame is bound; verbs do not publish events or call connectors here, so
nothing else needs a check. See [ADR 0035](../../docs/decisions/0035-write-scope.md).

### Invoking from host code

`core.invoke(route, input, { principal, onLog? })` runs a verb for host code (`a/b:v` or `:v`, never decoded) through
the same path, so it refuses exactly as HTTP does for that principal. It returns
`{ ok: true, output, contentType, status? }` (`status` for an HTTP verb) or
`{ ok: false, status, code, detail?, failure? }`. `failure` is the
[`restact_failure`](#when-a-verb-fails-while-it-runs) object, present only when `principal` may replace the failed
verb's code. The
runner gets the `compose`, `object`, `request` and `response` imports and nothing else. The call is admitted as an
HTTP call is, charged to `principal`, and refused `{ ok: false, status: 429, code: "quota", detail }` (or `503`) with no
`Retry-After`.

`core.invoke` fixes its own request deadline at entry, from the same `requestTimeoutMs`, so host code that calls a
verb gets the same bound and the same write rule as HTTP. A call that runs out of time returns
`{ ok: false, status: 504, code: "timeout", detail }`, with the detail sentence of
[Creating a core](#creating-a-core).

A malformed `principal` returns `{ ok: false, status: 500, code: "internal" }` and prints the rules of
[What the host sees](#what-the-host-sees) under `restact: the principal passed to invoke was refused: ...`.

### Executor context

The core gives each runner call a `correlationId` (a UUID from `crypto.randomUUID()`) in the call options of
`invoke`, `validate`, `compile` and the component driver's `invoke`. The runner's `onEvent` events carry it, and
`core.executorContext(id)` maps it back to `{ route, depth, owner, caller, runsAs? }`: the verb's route (`a/b:v`), its
depth in the composition tree (0 for the root), the verb's owner, the request's subject (the real caller, also in a
frame that runs as its owner) and `runsAs: "owner"` for such a frame, or `undefined` for an id the core does not know.
A verified webhook delivery of a verb that runs as its caller runs as anonymous, so its frame has no `runsAs`; a
delivery of a verb that runs as its owner reports `runsAs: "owner"`. During a deploy's own validate or compile the owner
is `null`, because the stored record is read after validation; once it is read, the id maps to the stored owner (the
deployer, for a new verb).

Live calls and the last 256 settled ones are known. It never returns a credential or a
request body.

A component's rebuild is shared by every caller waiting on it, so its id names the verb and has
`caller: null`.
With a principal provider the same calls also carry `tree: { token, tenant, nested? }`, which tells a runner whose call it is (the tenant is a hash of the caller key, never the subject) so it can share its places between callers; a cold build runs nested under its leader's tree.

```ts
const pool = createPool({
  onEvent: (e) =>
    console.warn(
      e.kind,
      e.classification,
      e.correlationId && core.executorContext(e.correlationId),
    ),
});
```

### Verb logs

A verb's log lines go to `createCore`'s `log` option, or to `onLog` for one `core.invoke` call, as
`(entry, { route, depth })`. `entry.line` is the runner's JSON string literal. `route` is the invoked route with
every byte outside 0x21-0x7E, and `%`, percent-encoded, so a caller's path cannot add a line or a terminal escape
to a log. `depth` is 0 until composition. A sink that throws does not change the answer. Log lines never enter a
response.

One invocation tree, composed frames included, delivers at most `maxTreeLogLines` lines (default 256) and
`maxTreeLogBytes` UTF-8 bytes of `entry.line` (default 262144), `log` and `stderr` entries alike. The first entry
that does not fit closes the budget: it and every later entry of that tree are dropped. If anything was dropped,
the sink then gets one last entry from the core before `core.invoke` or the response resolves, with
`stream: "dropped"`, `truncated: false`, the root's `{ route, depth: 0 }` and `dropped: { lines, bytes }`. A verb
cannot produce that stream. Each option must be a positive integer or `createCore` throws a `TypeError`. The
runner's cap of 64 lines of 4 KiB per frame still applies. See [ADR 0007](../../docs/decisions/0007-invocation-trees.md).

## MCP

[Try an MCP exchange with curl](../../docs/agents.md) to see how a client discovers and calls an uploaded function.

`mcp: true` serves the [MCP facet](../../docs/decisions/0017-mcp-facet.md) at `<base>/mcp` and adds `mcp-facet` to the
discovery `features`. It is off by default; with it off, `<base>/mcp` is a path the core does not serve.

```ts
createCore({
  // ...
  mcp: true, // or { maxRequestBytes: 8 * 1024 * 1024 }
});
```

```sh
# BASE is the server's base URL (for example http://localhost:3000/restact) and TOKEN a bearer token.
curl -s "$BASE/mcp" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'
curl -s "$BASE/mcp" -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_verbs","arguments":{}}}'
```

The endpoint is stateless JSON-RPC over `POST`: one JSON response per request, no session. Any other method is `405`.
Every `POST` is authenticated once, from its header fields, before its body is read, with the same provider as the
equivalent HTTP request. A request with no credential is the anonymous caller, so `initialize`, `ping`,
`tools/list` and `server/discover` need none. A credential the provider refuses is an HTTP `401` with the provider's challenge, for every message and
before any byte of the body is read, and not a tool error. Once authenticated, a refusal of a tool call comes back as a
tool error (`isError: true`) whose structured content is the Problem Details object HTTP would have sent. The
principal provider sees the `POST <base>/mcp` request for every message, so a provider that scopes authority by path
or method must refuse at `/mcp` (for instance, a credential carrying less than full authority is refused);
`bearerProvider` is not affected. A tool error for a failed verb carries
[`restact_failure`](#when-a-verb-fails-while-it-runs) when that principal may replace the verb's code.

Every message is [admitted](#admission) before its body is read and holds one call and its body's bytes, charged to the
caller's share (the anonymous bucket for a request with no credential), until it is answered. A full share is an HTTP
`429` with `Retry-After: 1`, or `503` when the server is full, before any message is read. A `call_function` or
`call_action` runs in that frame, so a chain of 8 fits `calls: 8`. A caller at its limit is refused `tools/list` and
`get_object` too, which HTTP serves.

The six tools are the same for every caller:

| Tool            | Arguments                          | Returns                                                                                                                                 |
| --------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `call_function` | `route`, optional `input` (object) | the function's output, run as a `GET` would run it                                                                                      |
| `call_action`   | `route`, optional `input` (object) | the action's output, run as a `POST` would run it                                                                                       |
| `get_operation` | `name`                             | `404` `not-found`, as `GET <base>/operations/<id>` here                                                                                 |
| `list_verbs`    | none                               | `{ "verbs": [...] }`, the discovery document's `verbs` for the caller, with each verb's `description`, `inputSchema` and `outputSchema` |
| `list_objects`  | `prefix`, `pageSize`, `pageToken`  | `501 unsupported-feature` until the core has object listing                                                                             |
| `get_object`    | `path`                             | the object, as `GET` on its path; a path naming a verb is `400`                                                                         |

Each input schema admits only the arguments listed. Every tool but `call_action` carries the annotation
`readOnlyHint: true`. `call_action` carries neither `readOnlyHint: true` nor `destructiveHint`, so a client reads it at
MCP's default.

`call_function` on an action, or `call_action` on a function, is a tool error with `405` `method-not-allowed` whose
`detail` names the other tool. As over HTTP, this is decided once the route resolves and before the `execute` policy,
so nothing runs.

The `name` of `get_operation` is `operations/<id>`; any other shape is `400` `invalid-input`. A well-formed name is `404`
for every caller, because this server starts no asynchronous operation. A call of either call tool runs to its end
within the request deadline and answers the verb's own result ([ADR 0047](../../docs/decisions/0047-mcp-six-tools.md)).

`tools/list` is the same whatever verbs are deployed. A verb's `description`, `inputSchema` and `outputSchema` in a
`list_verbs` result were written by its deployer and reach the model only as data in that result, so a client treats
them as untrusted input ([Verb schemas](#verb-schemas), [ADR 0017](../../docs/decisions/0017-mcp-facet.md)).

`route` and `path` are not percent-decoded: a `%` in one names a `%` in the object. A JSON result is
`structuredContent` (any JSON value under revision `2026-07-28`, only an object under the older ones) and its raw
bytes are always the text item. Non-JSON UTF-8 is a text item; other bytes are an `image`, `audio` or embedded
resource item, base64 encoded.

An HTTP verb called through `call_function` or `call_action` sees a synthetic request with no header fields and no
query; a relative `Location` resolves against the URL of the verb's own route. Its result is
`{ status, location?, body? }` as structured content, never the bare body, with
`_meta["restact/http-response"]` holding `status`, `location` and `contentType`. A status of `400` or more is a tool
error.

Revisions `2025-06-18`, `2025-11-25` and `2026-07-28` are supported. A request that names no revision is read as
`2025-06-18`. `initialize` belongs to the older two: it answers the one the client asks for, and `2025-11-25` to a
client that asks for `2026-07-28` or a revision the core does not know.

A request names `2026-07-28` in the `MCP-Protocol-Version` header or in
`params._meta["io.modelcontextprotocol/protocolVersion"]`. It must then carry the header fields of that revision, each
equal to the body, and its `_meta` must hold the client's capabilities, `{}` for none:

```sh
curl -s "$BASE/mcp" -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: list_verbs' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_verbs","arguments":{},
       "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

| Header                 | Equals                  | Required on   |
| ---------------------- | ----------------------- | ------------- |
| `MCP-Protocol-Version` | the revision in `_meta` | every request |
| `Mcp-Method`           | `method`                | every request |
| `Mcp-Name`             | `params.name`           | `tools/call`  |

Values are compared exactly, case included. A tool name that is not plain ASCII, or that starts or ends with a space, is
sent as `=?base64?<Base64 of its UTF-8>?=`, and the core decodes it before it compares.

| Request                                                                                        | Answer                                                              |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| one of these headers is missing, sent twice, malformed or differs                              | HTTP `400`, JSON-RPC `-32020` (`HeaderMismatch`) naming the header  |
| the header names `2026-07-28` and `_meta` holds no revision                                    | HTTP `400`, JSON-RPC `-32602`                                       |
| `_meta["io.modelcontextprotocol/clientCapabilities"]` is missing or not an object              | HTTP `400`, JSON-RPC `-32602`                                       |
| a method that `2026-07-28` does not have or the core does not serve                            | HTTP `404`, JSON-RPC `-32601`                                       |
| the header or `_meta` names a revision outside the three, on a request other than `initialize` | HTTP `400`, JSON-RPC `-32022` with `data.supported` and `requested` |
| the header names such a revision, on `initialize` or a notification                            | HTTP `400` `invalid-input` as Problem Details                       |

These checks come after authentication and before the tool, its arguments and `Restact-Write-Scope` are looked at, so a
refused request runs nothing. The `404` is the exception in order: it follows the refusal of a `Restact-Write-Scope` on a
request that is not a `tools/call`. A gateway that routes or filters by `Mcp-Method` or `Mcp-Name` must also refuse requests
whose `MCP-Protocol-Version` is older or absent: under the older revisions the core doesn't compare the headers.
Notifications need no headers.

Under `2026-07-28` the core serves `server/discover`, `tools/list` and `tools/call`. There is no handshake: a client may
call a tool with its first request, or ask `server/discover` for the supported revisions, the capabilities
(`{ "tools": {} }`) and the server's name and version. `server/discover` is authenticated as every method is, answers
every caller the same and says nothing about verbs or objects. `initialize` and `ping` are `404` with `-32601`; under the
older revisions an unknown method is `-32601` at HTTP `200`.

Every `2026-07-28` result has `resultType: "complete"`. The answers to `server/discover` and `tools/list` also carry
`ttlMs: 300000` and `cacheScope: "public"`: they are the same for every caller and change only when the server runs
another version of the core, so a client or a shared gateway may reuse one for five minutes. A tool result carries no
cache hint, `list_verbs` and `get_object` included, because it depends on the caller. Do not add one in a gateway.

`call_function` and `call_action` honor `Restact-Write-Scope` ([Write scope](#write-scope)); every other tool answers
`400` to it.

`maxRequestBytes` caps the request body, 4 MiB by default. A declared length over the cap is `413`
(`payload-too-large`) as an HTTP response after authentication and before any byte is read, and so is a body without
one that reaches the cap, not a tool error. This leaves a gap: verb input between 4 MiB and the 12 MiB HTTP limit works
over HTTP and is refused over MCP. Raise `maxRequestBytes` to close it; the bytes are charged to the caller's share as
they arrive.

Every cross-origin request to `/mcp` is `403` (`forbidden`), safe methods included, unless its origin is in
`origins`. A browser MCP client served from another origin needs that origin in the core's
[`origins`](#cross-site-requests) and an application that sends [`core.cors`](#cross-origin-scripts), for example
through `restactCors`. While `mcp` is on, `allowHeaders` holds the request fields such a client sends:
`MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`.

## Stores

`memoryStore()` returns an `objects`, a `verbs` and an `artifacts` store that live in memory, are synchronous and
write with atomic conditional checks. A store without atomic conditional writes is read-only: if an `ObjectStore` or
`VerbStore` declares `atomicConditional: false` and still has write methods, `createCore` logs one warning naming
the store, and the core will not write to it. A store with no write methods and `atomicConditional: false` is
read-only by intent and gets no warning.

`ObjectStore` has an optional `scan(prefix, after, limit, opts?)` for host-store authors: the stored objects whose key
begins with `prefix` (a key form ending in `/`) and sorts after `after`, in code-point order, at most `limit` of them,
with `more` true while further items may remain (the next page can be empty). Each item is a copy, and a malformed
prefix, `after` or `limit` throws a `TypeError`.

A store that sets `scanDescending: true` also honours
`opts.descending`: the keys before `after` (undefined starts at the top), in descending order. The core passes the
option only to a store with the flag, and a store that sets it but answers ascending rows fails the call as a malformed
page does. `memoryStore()` and `@restact/store-sql` implement both. The `objectStoreContract` suite checks any store
that has `scan` in its plain variant (`guard: true` skips those cases), and `{ scan: true }` makes a store without it
fail them; `{ scanDescending: true }` does the same for the flag and the descending cases. A host store without it
keeps working but does not get `verb-object-query` ([ADR 0031](../../docs/decisions/0031-verb-object-query.md)).

`ObjectStore` and `VerbStore` each have an optional `usage(owner, opts?)` for [`ownerQuota`](#owner-quota). The object
store's answers `{ objects, bytes }` and the verb store's `{ verbs, bytes }`, for the records whose stored `owner` is
`owner` (`null` is the anonymous owner): the count, and the UTF-8 bytes of the objects' `JSON.stringify(members)` or of
the verbs' stored code. The core's `/@shared` records are not counted. The figures are plain numbers, `0` for an owner
with nothing, and the contract suites hold a store to them.

Every method of `ObjectStore`, `VerbStore` and `ArtifactStore` takes a trailing optional `opts` of
`{ signal?: AbortSignal }`. The core passes the request's signal, and `undefined` for an optional parameter it skips,
such as a cursor. A store written with fewer parameters still type-checks, a store that ignores the signal stays
correct, and one that honors it may reject once the signal aborts. `memoryStore()` ignores it. A shared build's
bookkeeping writes get none ([Upgrading the runner](#upgrading-the-runner)).

`memoryStore({ maxArtifactBytes })` caps the total bytes of its artifact cache, 64 MiB by default; it is the total,
not a per-artifact limit. When a put takes the total over the cap, the least recently used artifacts are dropped
(a get or a put makes one most recently used). A dropped artifact costs one recompile on the next call. An artifact
larger than the cap is not cached and is rebuilt on every call, so keep the cap above the largest artifact. A value
that is not a positive integer throws a `TypeError` when the store is made.

`memoryStore()` keeps nothing across restarts. [`@restact/store-sql`](../store-sql/README.md) is the persistent store, with
objects, verbs and artifacts in SQLite, Postgres or Cloudflare D1. See the
[storage roadmap](../store-sql/README.md#scope) for planned adapters and databases under consideration.

### The request ledger

`RequestLedger` is the store seam that records a request by key so a repeat can be recognised (ADR 0029). It is the
base of [`Idempotency-Key`](#idempotency-key), which a core honors when `idempotency.ledger` is set, and of the webhook
replay guard.

- `claim(c)` is one atomic step per (`kind`, `scope`) and answers `claimed`, `in-flight`, `done` (with the stored result,
  if any), `mismatch` (both fingerprints present and different) or `full`. An entry past `retainUntil`, and a claim past
  `leaseUntil`, is absent. A refused claim records and discards nothing.
- `accept` turns a claim into a done entry with an optional result (`status`, `headers`, `body`); `release` removes a
  claim. Both take `now`, act only on a live claim held by `holder` and answer `false` otherwise. `accept` also takes
  the `caps` (the same object the claim carried) and answers `false`, and removes the claim, when the result would take
  the stored total past `caps.totalBytes`. A result larger than the claim's `reserveBytes` can take the owner past its
  byte cap, so the caller keeps a result within its reservation.
- `charge(owner, window, bound)` counts one and answers `true` while the count is below `bound` and the owner has no two
  windows newer than `window`; a closed window answers `false` and counts nothing. The window is an integer from the
  caller's own clock, never from a request.
- `sweep(now, limit)` is optional and deletes expired entries and windows that `charge` refuses. A ledger whose `charge`
  can run beside a sweep keeps one more window, as store-sql does
  ([ADR 0029](../../docs/decisions/0029-request-ledger.md) section 7). It never changes what `claim` or `charge`
  answers, so correctness never depends on it.
- `maxResultBytes` is optional: the largest result, counted as the core's option counts it (the body plus the
  headers as JSON text, escapes included), that one entry can store. A ledger on a
  backend with a row limit sets it, so a host learns at `createCore` and not from a failed `accept`, which would hold
  the key until its lease ends.
- The caller passes every time (`now`, `leaseUntil`, `retainUntil`), so a ledger reads no clock. The caps
  (`ownerCount`, `ownerBytes`, `totalCount`, `totalBytes`) count live entries, with one difference: a claim reserves
  `reserveBytes` against the owner's byte cap until `accept` replaces it with the result's size, but counts only one
  entry against the total, and `totalBytes` counts stored results at their real size. A claim is refused while the
  stored total has less than `reserveBytes` free. A claim with `reserveBytes` 0 is decided by the count caps alone,
  so a caller that stores a result must reserve for it.

`memoryLedger()` is a ledger in process memory with `durable: false`; it drops dead entries as claims and charges arrive, so
its size follows the live set. It copies result bytes on the way in and out. The
durable ledger is `sqlStore(...).ledger` in [`@restact/store-sql`](../store-sql#the-request-ledger). A host on more than
one instance must give every instance one shared ledger. `requestLedgerContract` in `@restact/core/contract` is the suite
for any implementation.

### The store contract suites

`@restact/core/contract` ships one suite per store interface. A host runs them against its own store with its test
runner's `describe` and `it`. The object and verb suites expect a writable store with atomic conditional writes, so a
store that is read-only by intent does not run them:

```ts
import { describe, it } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  requestLedgerContract,
  verbStoreContract,
} from "@restact/core/contract";

objectStoreContract({ describe, it }, "my objects", () => myObjectStore());
verbStoreContract({ describe, it }, "my verbs", () => myVerbStore());
artifactStoreContract({ describe, it }, "my artifacts", () => myArtifactStore());
requestLedgerContract({ describe, it }, "my ledger", () => myRequestLedger());
```

`make` returns a fresh, empty store on each call. This repository runs the suites under `node:test`; vitest has the same
`describe` and `it` shape. A store may return any `Uint8Array` for an artifact, a Node `Buffer` included. The subpath
imports `node:assert`, so the runtime must provide it; the main entry does not.
The race cases prove atomicity only when the store's calls can interleave. A store with real concurrency must run
them against a real server or over several connections, because a single in-process connection serializes the calls
and passes them whether or not the store is atomic.
The paging cases walk as few as 2 rows. A store that pages must be built in `make` with a page size of 1, or a case
whose rows fit in one page passes without ever sending a cursor.
A store without `children` passes the `children` cases without running them: `TestApi` has no skip, so they are
reported as passed.

`VerbStore.list(verb?, cursor?)` returns a page, `{ items, next? }`, and the core reads every page. A store may return
everything in one page, as `memoryStore` does. `next` is set while more remain, and a page is never empty while it is.
Every header present for the whole walk appears exactly once across the pages, in an order stable across pages. A
cursor is opaque: it is passed back unchanged and only with the `verb` it came from. It names a position by key, never
an offset, so a header deleted or created between page reads cannot make the walk skip or repeat another. The core
reads `list` in full for discovery and for the deploy `calls` check, so a database store pages it by key.

`VerbStore.candidates(path, name?)` is required. It is the route lookup: an invocation calls it once and then `get`, and
`shape` and `shapeAt` call it once with no name. `path` is a concrete path with no leading slash (`""` is the root).
The store returns every header whose pattern matches `path`, with `name` when one is given. A pattern matches when it is
no deeper than `path` and each of its segments equals the path's segment byte for byte or is exactly `{id}`; the root
pattern `""` matches every path.

The answer is one array in any order, with no paging. Headers are copies without
code: they omit `lang`, `code` and `artifactHashes`, and `verbStoreContract` checks that. Extra headers are allowed, so a
small store may filter its own `list`; a missing match is a contract violation,
because the core would run a less specific definition in its place. A `sync` store answers with a value, not a promise.

The method takes no principal: the core chooses the winner (the deepest pattern, then the more literal one) before it
evaluates authority. A throw, a rejection or an answer that is not an array is `503` for an invocation, and so is any
entry that is not an object with a string `name` and a string `pattern`, whatever the entry's name. The core reads
those fields once, so a class instance with getters is fine.

For `shape` and `shapeAt` each of these ends in the
lost-store answer. A path segment
that is the text `{id}` matches a `{id}` pattern segment once, so return that header once.

```ts
import type { VerbHeader, VerbStore } from "@restact/core";

// A small catalog kept in memory: `candidates` filters it with the contract's match rule.
const headers: VerbHeader[] = [];
const matches = (pattern: string, path: string) => {
  const p = pattern === "" ? [] : pattern.split("/");
  const s = path === "" ? [] : path.split("/");
  return p.length <= s.length && p.every((seg, i) => seg === "{id}" || seg === s[i]);
};
const candidates: VerbStore["candidates"] = (path, name) =>
  structuredClone(
    headers.filter((h) => matches(h.pattern, path) && (name === undefined || h.name === name)),
  );
```

A database store should answer from an index on the pattern, so the reads depend on the definitions that can match the
path and not on how many share a name. See [ADR 0021](../../docs/decisions/0021-indexed-route-lookup.md).

`getAccess` is optional. A store without it makes a non-reader's refusal read the whole object, so the refusal takes
longer the larger the stored object. That timing signal is a known limit; a store that can read owner and policy
without the members, such as a SQL table with columns for them, should implement it. `memoryStore()` does.

`children` is optional. `children(path, cursor)` pages the direct children of `path` that have stored data (keys of the
form `/a/b`, each once across pages, in an order stable across pages). A store without it cannot serve `shape` or
`shapeAt`, and the core then advertises none of the four object tokens. `maxShapeChildren` bounds how many keys one
call examines; see [Object data and policy](#object-data-and-policy).
