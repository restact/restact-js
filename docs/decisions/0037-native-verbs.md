# 0037. Native verbs

Status: Accepted, 2026-12-05, approved by Nathan Byrd (#530). Section "Rulings" records his rulings on its three
choices. One MUST of the draft needs a spec change before a native verb conforms, filed as stackumi/restact#261 (section
"Spec escalation").

References: #530, #1 (the middleware tracker), stackumi/restact#261 (server-provided verbs), stackumi/restactd ADR-0052
(a reference, not an authority), stackumi/restactd#1545 (explicit edge kinds), stackumi/restactd#1407 (a late native
success answered `200`), stackumi/restactd#1972 (shadowing parity), stackumi/restactd#1973 (limits and attested-code
parity), ADR 0004 (core and HTTP seam), ADR 0007 (invocation trees), ADR 0009 (invocation), ADR 0010 (composition), ADR
0013 (object imports), ADR 0019 (trusted verbs), ADR 0021 (indexed route lookup), ADR 0022 (request deadline), ADR 0023
(executor family), ADR 0025 (effective grants), ADR 0027 (object binding), ADR 0028 (caller identity), ADR 0029 (request
ledger), ADR 0031 (verb object query), ADR 0033 (owner quota), ADR 0035 (write scope), ADR 0036 (admission).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md and "O l." draft-byrd-restact-objects-00.md, both at
stackumi/restact 1caf594. Code references are to main at 2088fb1.

## Example

A social platform registers a feed query as a native function, and a default ranking that a user's upload may replace on
the user's own timeline (illustrative):

```ts
import { createCore, VerbError } from "@restact/core";

const core = createCore({
  // runner, objects, verbs, principal: as today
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
        const posts = await db.candidatesFor(ctx.principal.sub, { signal: ctx.signal }).catch((e) => {
          // An outage the caller may retry; any other failure stays a 500 with a fixed detail.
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

Alice deploys her own ranking script at `users/alice/timeline:rank` with `calls=feed:candidates`. Under strict object
binding she may: she owns `users/alice/timeline`, and the platform registered the default with `shadow: "allow"`. A `GET
/v1/users/alice/timeline:rank` then runs her script, which composes `feed:candidates` as the caller, and every other
user's timeline still runs the native default. On the wire both native verbs look like uploaded functions: the same
discovery entry, `meta`, method rules, caching fields and problem documents. The one difference is the `503`
`unavailable` with `Retry-After: 5` that `feed:candidates` answers while its database is unreachable, which only server
code can raise (ruling C3).

## Context

An embedding application cannot expose its own functions as verbs. `core.invoke` calls a verb from host code, and an
uploaded verb reaches nothing of the host but the ObjectStore (ADR 0031). #530 asks for native verbs: host-registered
JavaScript handlers that resolve, authorize, run as the caller, take an admission slot, honor the deadline, compose and
are discovered like any verb, and look the same as any other verb on the wire. Nathan Byrd ruled it pre-release on
2026-12-05.

The draft has room for them. The root-scope rule "does not refuse a verb that a server installs itself outside any
request, at startup for example" (P l.1916-1918), and object binding governs deployment and deletion, not invocation (O
l.314-318). Everything else the draft says about a verb is behaviour a caller observes, and this record maps each part
onto code the core already runs: resolution (P l.866-893), the method taxonomy and function purity (P l.772-810),
execution identity (P l.1736-1739), composition rules 1 to 5 (P l.1432-1484), the codes only the server attests (P
l.2124-2145) and discovery (P l.2222-2256). One MUST does not fit host code, and it is escalated below.

The core already has the shape this needs. `frameBody` (invoke.ts:495) resolves, authorizes, admits, reads the input and
measures the deadline before it calls a driver at invoke.ts:806-867. `objectImport` (invoke.ts:767) is a set of host
closures that enforce every object rule and commit at the frame's end. `composeImport` (invoke.ts:194) brings each child
call back to the main thread on the pool (ADR 0010 section 4). A native verb is a second thing to call at that one
point.

restactd's ADR-0052 makes the same choice for Rust host functions. Four of its rules are not copied:

- A native success that arrives after the deadline is answered `200` (stackumi/restactd#1407). Here it is `504` (section
  5).
- A native verb's edge kinds follow from its own kind (stackumi/restactd#1545). Here the host states each one (section
  7).
- An upload replaces a native verb at its own key, or wins over it at a more specific pattern, for every native verb.
  Here both are refused unless the host opts in to the second (sections 9 and 10, ruling C1). stackumi/restactd#1972
  tracks parity.
- Every code a native handler returns is attested as the server's own, `quota` and `timeout` included, and native verbs
  are read as outside the limits MUST with no spec text. Here a handler raises `unavailable` alone (ruling C3), and the
  limits gap is a spec change (ruling C2). stackumi/restactd#1973 tracks parity.

## Decision

### 1. The option

`CoreOptions` gains one member (illustrative):

```ts
nativeVerbs?: readonly NativeVerb[];

type NativeVerb = {
  route: string; // discovery form; {id} segments allowed: "users/{id}/timeline:rank", ":search"
  kind: "function" | "action";
  owner: string; // the subject recorded as the verb's owner
  policy: { execute: string | readonly string[]; read?: string | readonly string[] };
  produces?: string;
  description?: string;
  wallMs?: number;
  calls?: readonly { route: string; kind: "function" | "action" }[];
  shadow?: "deny" | "allow"; // section 10; default "deny"
  handler: (ctx: NativeContext) => Uint8Array | Promise<Uint8Array>;
};
```

`createCore` reads the list once and throws a `TypeError` that names the entry's index and member when:

- the option is not an array, an entry is not a plain object, or an entry has a member not listed above. A misspelled
  member throws rather than being ignored, as a `grants` key does (ADR 0025 section 1). Each member is read once into a
  frozen copy, so a getter or a Proxy cannot answer differently later.
- `route` fails the parse of the `verb` parameter of `POST /v1/modules` (`parseRoute`, with `maxPathBytes`), or two
  entries name one route after normalization (`a/:x` and `a:x`). A route a deploy would refuse is refused here.
- `kind` is absent or not one of the two strings. It has no default, because purity follows from it.
- `owner` is not a non-empty string.
- `policy.execute` is absent, `policy` has a member other than `execute` and `read`, or a value fails the verb policy
  parser for a written policy (`parseVerbWritten`, policy.ts). `read` defaults to `public`, the born policy's (P
  l.1196-1199). `write` cannot be set (section 9).
- `produces` or `description` fails the check the deploy applies to the parameter of the same name.
- `wallMs` is not a positive integer. A value over 30000 is clamped, as `wall_ms` is (ADR 0009 section 4).
- `calls` has more than 256 entries, an entry's `route` fails the parse of a `calls` entry (ADR 0010 section 1:
  concrete, no brace, no `*`), an entry's `kind` is absent or not one of the two strings, one route appears twice, or a
  function declares an `action` edge (P l.1473-1478).
- `shadow` is not one of its two strings, or `handler` is not a function.

A route at root scope (`:search`) and a pattern that begins with `{id}` are accepted, under strict binding too. The
root-scope rule governs requests only (P l.1916-1918), and the existence test of strict binding governs deployment (O
l.240-246, O l.314-315).

The registry is built once and frozen. Nothing adds, replaces or removes a native verb after construction.

### 2. The handler and its context

The core calls `handler(ctx)` once per invocation (illustrative):

```ts
type NativeContext = {
  readonly principal: Principal;
  readonly input: Uint8Array;
  readonly path: readonly string[];
  readonly ids: readonly string[];
  readonly signal: AbortSignal;
  compose(route: string, input?: Uint8Array): Promise<Uint8Array>;
  readonly objects: NativeObjects;
  log(line: string, level?: string): void;
  unavailable(retryAfterSeconds?: number): VerbError;
};
```

Each member, and why it is there:

- `principal`: the frame's principal, frozen: the provider's for an HTTP root, `core.invoke`'s validated copy, or a
  composed call's tree principal (ADR 0007). The verb runs as the caller (P l.1736-1739), and the handler needs the
  subject to scope its own queries. It is the real subject, never the pairwise view of ADR 0028: the handler is server
  code, and the server authenticated the caller.
- `input`: the frame's input bytes, as an uploaded verb receives them (a function's `?input=` value, an action's body, a
  parent's argument). The core keeps no reference once the handler has it.
- `path`: the segments of the object the call names, the verb's `this` (P l.869-871), in the form the object import's
  bound path takes: decoded for an HTTP request, as written for `core.invoke` and a composed call (ADR 0009 section 3).
  The root is `[]`.
- `ids`: the segments that the definition's `{id}` positions matched, in order, so a handler bound at
  `users/{id}/timeline` reads the user without parsing its own pattern. It is empty for a pattern without `{id}`.
- `signal`: aborts at the frame's end, whatever ended it (section 5). It is the one way the core can ask host I/O to
  stop.
- `compose`: section 7.
- `objects`: the frame's object import (ADR 0013, ADR 0014, ADR 0031), built by the same `objectImport` call the frame
  makes for an uploaded verb, each function returning a promise. Its names are the import's: `get`, `getAt`, `set`,
  `setAt`, `setAtIf`, `remove`, `removeAt`, `shape`, `shapeAt`, `query`, and `setSubject` and `setSubjectAt` while
  identity is configured. A value crosses as a JSON value, a string as text, converted to and from the import's tagged
  form (`wire`, objectImport.ts:96). The tier is the frame's effective grant: under `read` every write rejects `403`
  `forbidden`, as the read tier answers a script, and under `none` every call rejects `501` `unsupported-feature`.
  Policy, data-property ACLs, the write scope (ADR 0035), the owner quota (ADR 0033), function purity
  (objectImport.ts:541), the ancestor-creation guard and the commit at the frame's end therefore hold for a native verb
  with no second implementation.
- `log`: an entry on the tree's log sink, inside the tree's budget, bound to the frame's route and depth (ADR 0007), so
  `core.invoke`'s `onLog` sees a native frame beside the others.
- `unavailable`: returns a `VerbError` whose code is `unavailable` and whose message is the fixed cause "a service the
  verb depends on is unavailable", for the handler to throw when a backend it needs cannot serve (ruling C3). The core
  adds the instance to the frame's set with its answer (section 6). `retryAfterSeconds` is the handler's estimate of
  when the backend returns: an integer from 1 to 30, the range of every `Retry-After` the core sends (texts.ts:31), and
  1 when absent. Any other value, a non-number or a numeric string included, makes the call throw a `TypeError`, so a
  value derived from data an attacker controls (an upstream's header field, an object value) either passes the bound or
  fails closed (section 6). It is the one code only the server attests that a handler can raise.

Left out: the stores (the host holds them already, and a handle through the context would skip every check `objects`
makes); the request's method, header fields and `Accept` (an uploaded verb that is not an HTTP verb sees none, so a
native verb that answered on them would differ on the wire); the write scope; the deadline as a number (the signal
carries it); and a publish function (no events capability is served).

`@restact/core` exports `VerbError` and no other error class. The `503` comes from the context and not from an export
because the frame's set is already the one rule that decides which `VerbError` carries an answer (section 6). An
instance attests only in the frame whose context made it, so one made at module load, or kept from an earlier request,
attests nothing. The check is by identity in that set and not by class, so it holds where a process loads two copies of
`@restact/core`. Cost: helper code deep in a host's data layer cannot raise the `503` without the context; it throws its
own error, and the handler maps it, as the example does.

Once the frame's answer is decided, the context is revoked. `compose` and every `objects` function reject with a
`VerbError` whose code is `timeout` and whose message says the invocation has ended; no store is read and no child runs.
`log` drops the line. `unavailable` still returns its error, which section 5 drops with the rest of the handler's late
outcome.

### 3. Resolution

`resolve` (invoke.ts:150) takes its candidates from two places:

1. The VerbStore's `candidates` answer, read as today: a throw, a non-array or a malformed header is `503` (ADR 0021). A
   stored header at a native key, the same pattern and name, is dropped.
2. The registry's headers whose pattern matches the path by the same rule (P l.881-893): no deeper than the path, each
   segment equal or `{id}`, the root pattern matching every path, and the root pattern alone for `/:v` (P l.878-879).
   They are found in memory, with no store call.

`bestHead` picks one winner from the union before any authority check: the walk dominates, and specificity breaks ties
at one depth (P l.884-893). A native winner is returned as the registry's frozen record, with no `verbs.get`. The store
is read even when a native verb matches, because a deeper or more specific stored definition wins over it, and a failed
read stays `503`.

The record a native verb resolves to holds the declarations `{ kind, produces?, description?, callGraph?, capabilities?:
{ maxDurationSeconds } }`, its `owner`, the policy `{ read, execute, write: [] }`, and an empty `lang` and `code`, which
no deploy can write and no response shows. `maxDurationSeconds` is present only when `wallMs` was given, as a deploy
stores it only for `wall_ms`.

`frameBody` runs a handler only for a record object the registry built, found through a `WeakMap` from that object to
its handler. No stored field marks a native verb, so no record a store returns can reach a handler.

At a native key the native verb is the definition. A stored record at the same key, which only a store written around
the core or before the registration can hold, is never resolved, listed or served; the host removes it through its
store.

### 4. Where the branch sits, and the checks around it

Every step of ADR 0009 section 2 and ADR 0010 section 2 runs as it does for an uploaded verb, in the same order and with
the same answers, up to the driver call. `frameBody` branches where it would call `ctx.runner.invoke`
(invoke.ts:806-867). For an HTTP root the order is:

1. For `GET` and `HEAD`, the `input` and content refusals (`400`), before any store read.
2. Resolution (`404`, `503`), section 3.
3. The method against the kind (`405`, and `204` to `OPTIONS`).
4. For `POST`, the `input` parameter and the preconditions (`400`).
5. `execute` on the native policy for the principal (invoke.ts:558): `401` with the challenge to the anonymous principal
   on a server with authentication, `403` otherwise, never the absent answer (P l.877-878).
6. The declarations, HTTP-verb and `verify` holds, and `requiresFeatures`. A native record passes each: its declarations
   are an object with no `httpVerb`, no `verify` and no `requiresFeatures`.
7. The effective grants (invoke.ts:614), from the native record and the host's grants. They decide the tier of
   `ctx.objects` and whether `ctx.compose` can run a child.
8. For a child, the cycle, depth and time-left step (invoke.ts:653), after the compose import's earlier checks (section
   7).
9. A declared `Content-Length` over 12 MiB: `413`.
10. The admission slot (ADR 0036 sections 9 to 11). Every native call holds one, as every verb call does.
11. The input read, charged to the slot (`413` over the cap).
12. The `Idempotency-Key` claim for a signed-in `POST` to an action (ADR 0029).
13. The frame's deadline, the smaller of the wall limit and what the tree has left (invoke.ts:758); none left is `504`.

The native branch then:

14. builds no identity import, since the handler has the principal, and begins no executor, since no driver call is made
    and no correlation id names the frame;
15. builds the object import as at invoke.ts:767, with the native record, the frame's grants and refusal record, the
    bound path, the principal, the frame's end and an own chain of `false` (section 12);
16. marks the frame as called, calls the handler, and waits for its outcome or the frame's end (section 5);
17. answers by section 6: the object import's lost-read or ended-frame answer first (invoke.ts:881), then the handler's
    outcome. A success commits the frame's writes (invoke.ts:921), and a commit past the tree's end answers `504`, as
    for an uploaded verb.

What follows `frameBody` is unchanged: `produces` and the success header fields, `X-Content-Type-Options` and the CSP, a
function's entity tag and preconditions, `Cache-Control` and `Vary`, the write-scope echo, the idempotency record, the
`restact_verb` tag and the root texts of ADR 0023 section 5. `core.invoke` and the MCP facet's `invoke_verb` reach the
branch through the same `runVerb`.

### 5. The deadline

The frame's end is measured immediately before the handler is called. When it passes, or the request's signal aborts
first:

- the context is revoked, and `ctx.signal` aborts with a `TimeoutError` reason;
- the frame answers `504` at once: the request deadline's `504` with its fixed detail when the request deadline passed
  (ADR 0022), and otherwise `504` `timeout`, which a root labels "may have written" because the handler was called (ADR
  0023 section 5);
- the handler's later outcome is dropped. A later value never reaches the response, an entity tag or an idempotency
  record, and a later rejection is caught, so it is never unhandled.

This is what P l.1411-1415 asks of a server that cannot end a verb at the instant a limit passes: the status is sent at
the limit, no host call the verb starts after the limit takes effect, and a call already running may complete. Writes
through `ctx.objects` to the bound object are buffered and dropped. A write made at the call (`setAt` to another path,
any `setAtIf`) that was already running may land, which the `504`'s detail says. A native verb never answers `200` after
its limit, unlike stackumi/restactd#1407.

A handler that never settles costs its frame nothing past the end: the frame answers, its admission slot is released
(ADR 0036 R3), and the core keeps no reference to the pending promise. What the handler's own closures hold stays in the
host's heap until the host's code lets go of it. The core cannot stop host JavaScript, and a handler that blocks the
thread synchronously delays every answer on that thread, this frame's `504` included; on workerd only the platform's CPU
limit ends it. Both are host code failing, and section 12 says what the docs tell handler authors.

### 6. Outcomes

The object import's lost-read or ended-frame answer (ADR 0013 section 5, ADR 0018 section 9) outranks every row, as it
does for an uploaded verb.

| What the handler does | The frame's answer |
| --- | --- |
| Resolves to a `Uint8Array`, a subclass included, before the frame's end | the bytes, copied once; the frame's writes commit; `200` with `produces`, or the commit's refusal |
| Resolves to anything else | `500` `internal` with a fixed detail; nothing commits |
| Throws or rejects with a `VerbError` it constructed | `settle` with `minted: false`, the rules for an uploaded verb's own code (ADR 0009 section 5): `forbidden`, `not-found`, `conflict` and `invalid-input` keep `403`, `404`, `409` and `422`; a code only the server attests, `unavailable`, `quota` and `timeout` among them, is `422` `invalid-input` naming it (P l.2124-2145); a malformed code is `422` `invalid-input`; any other code is the verb's own, `422`; nothing commits |
| Throws or rejects with a `VerbError` a context function rejected with, unchanged | that refusal's recorded answer: its status, code, detail and `errors` (ADR 0010 section 5) |
| Throws or rejects with the error `ctx.unavailable(n)` returned in this frame, unchanged | `503` `unavailable` with `Retry-After: n` and the fixed cause, followed at a root by the clause "the verb may have written, so check state before retrying"; nothing commits |
| Throws or rejects with anything else, a synchronous throw included | `500` `internal` with a fixed detail; nothing of the value is sent or logged |
| Has not settled at the frame's end | section 5 |

`VerbError` is a class that `@restact/core` exports: `new VerbError(code, message)`, with read-only `code` and
`message`. The context's functions reject with `VerbError` instances that the core makes and adds to the frame's set,
`ctx.unavailable` returns one, and only an instance in that set carries a recorded answer. A handler that builds its own
`VerbError` with a code only the server attests is settled as its own code, `422` `invalid-input` naming it, exactly as
a script that returns one is. That holds for `unavailable` built by hand, and for `quota` and `timeout` always: the
owner quota and the deadline track those conditions, and only they raise them (ruling C3). An error `ctx.unavailable`
made in another frame is settled the same way.

The handler's `503` is a refusal the core raises in the tree (P l.2134-2136, section "Spec escalation" E2). Its detail
is fixed, because a backend failure's message is where host internals live, as for the `500` below. At a root the detail
carries the clause "the verb may have written": the handler ran, and although its `ctx.objects` writes are dropped, its
host writes and a composed child's committed writes may have landed. Its `Retry-After` is the handler's estimate of when
its backend returns, not a claim that nothing ran, so it is the one exception to ADR 0023 section 5, where `Retry-After`
goes only on a "nothing ran" `unavailable`.

At a child the answer goes to the parent as any refusal does (ADR 0010 section 5), and the parent's record entry keeps
the hint in a field the core sets, as a child's quota refusal keeps its `errors` (ADR 0033 section 6). The hint is never
read from a header field or from text a verb returns. A parent that passes the refusal up unchanged, an uploaded verb
returning the same code and message or a native parent rethrowing the `ctx.compose` rejection, gives the root the same
`503` with the same `Retry-After`. Two such refusals in one frame share a record key, and the later one's hint is kept,
as the record keeps the later entry for any key. `core.invoke` and the MCP facet carry the status, code and detail and
no `Retry-After` member, as for every `503` (ADR 0023 ruling 31).

An uncaught exception is `500` here and `422` `script-error` for a script. A script's exception is its author's failure
and its message is the author's text. A handler's exception is the server's own failure (`internal`, P l.2108), and its
message may hold host internals such as query text.

### 7. Composition

A native verb's `callGraph` is its `calls`, each edge's kind stated by the host (stackumi/restactd#1545), sorted by
`verb` in the companion schema's `callEdge` shape. The kinds are recorded at construction, the only write a native
record has, and the compose import's checks enforce them at run time, unchanged (ADR 0010 sections 1 and 2): `403`
`not-declared` before any store read; the 17th admitted call `508`; input over 12 MiB `413`; resolution `404` or `503`;
`403` `forbidden-side-effect` when the target is an action and the native verb is a function or the edge is recorded as
a function call (P l.1473-1484); `execute` for the tree's principal; `requiresFeatures`; the cycle and the depth of 8
(`508`); no time left (`504`).

`ctx.compose(route, input)` calls the frame's compose import with `remainingMs` set to the frame's end less now, so the
child runs under the smaller of its own wall limit and what the native frame has left. It runs as the tree's principal,
inside the tree's fan-out, depth, cycle check and log budget. `input` defaults to no bytes. The result is the child's
output bytes, or a rejection with the recorded refusal.

A native frame's compose calls run one at a time, in the order they were made, each starting after the previous one
settled, under the frame's end. restact-js meets rule 3 with per-invocation caps (P l.1453-1466, ADR 0010 section 3),
which needs a tree's invocations to run one at a time. An uploaded parent is held in `Atomics.wait` while its child runs
(ADR 0010 section 4), and the queue holds a native parent to the same shape.

Where composition is advertised (`runner.asyncImports && runner.preempts`, core.ts:465; the Node pool today):

- An uploaded verb composes a native verb. Its call reaches the main thread, the core resolves the native verb and runs
  steps 2 to 17 of section 4 for the child, and the parent's worker waits. The child's refusal reaches the parent as any
  child's does.
- A native verb composes an uploaded verb. The child runs on the pool through the runner call.
- A native verb composes a native verb. Both run on the main thread.

Where it is not (in process on every runtime, ADR 0010 amendment of 2026-11-29), a registration with `calls` is accepted
and its `callGraph` is shown, as an in-process core shows a stored record's call graph. Every `ctx.compose` call rejects
`501` `unsupported-feature` before any check, as a script's compose call is answered there (ADR 0025 section 3). No
uploaded verb can compose there, so none reaches a native verb.

The `calls` check of `POST /v1/modules` resolves each edge against the stored headers and the native ones, with a stored
header at a native key dropped. An uploaded action's edge to a native function records `function`, and an uploaded
function's edge to a native action is `400` `invalid-call-graph` (P l.1476-1479).

`capabilities.interfaces` lists `rest-act:plugin/compose` by the predicate it uses for a script (ADR 0010 section 7):
while composition is advertised. A native record withholds nothing.

### 8. Discovery, properties and the MCP facet

A native verb's descriptor is built by the code that builds an uploaded verb's (`entryOf`, `metaOf` and `descriptor`,
verbs.ts:244-335) over its record, so it has the same shape: `route`; `verb` with `name` and `kind`, and `produces`,
`description` and `callGraph` where declared; `capabilities` with `maxDurationSeconds` where `wallMs` was given and
`interfaces` by the script branch of `effectiveGrants` (`host`, `compose`, `identity` and `object` under their usual
conditions). The draft requires `route`, `name` and `kind` and lets the rest appear where declared (P l.2226-2228, P
l.2253). It carries:

- no `sourceMediaType`. restact-js emits none for any verb: the objects draft defines it only for `verb-history` (O
  l.409-424), which is not advertised. No media type is invented for a native verb, so none needs a registry entry.
- no `maxMemoryBytes`, since the core sets no memory limit on host code (section "Spec escalation").
- no `requiresFeatures`, and `ownedByCaller` false, since the record names no writer of code or declarations (ADR 0034).

The listing (`verbEntries`, verbs.ts:375) is the stored headers, less any at a native key, followed by the native
headers in registration order, each shown only to a caller its policy admits for `read` or `execute`, or to its owner (P
l.2236-2238). The order carries no meaning. The MCP facet's `list_verbs` reads the same listing, and `invoke_verb` runs
through `facetInvoke`, so `mcp.ts` does not change.

The verb properties (`read`, verbs.ts:1543):

- `meta`: the descriptor and `owner`.
- `policy`: `{ owner, read, execute, write: [] }`. An empty list is an allow rule with no matchers (P l.1669-1672).
- `code`: after the read decision (`401` or `403` as today), `404` `not-found` with a fixed detail saying the verb has
  no code representation. A server need not serve `GET …/code` (P l.840-843), and `404` says the target has no current
  representation. `OPTIONS` is unchanged.

`service` does not change: no feature token and no member. A core with no native verb serves byte-identical answers.

### 9. Writes at a native key

Every write that names a native key, the same pattern and name, is refused `403` `forbidden` with a fixed detail, and
the store is not read:

- `POST /v1/modules?verb=<key>`: after the anonymous refusal, the parameter checks and the route parse, and after
  `refuseRootScope` and `refuseUnanchorable` (verbs.ts:1042), so the draft's own answers keep their place (P
  l.1883-1895, O l.256-258); before every other parameter and the body.
- `PUT …:verb/code`: after the same two (verbs.ts:1359), before the media type and the body.
- `DELETE …:verb/code` and `PUT …:verb/policy`: right after the anonymous refusal (verbs.ts:1339), before the media type
  and the body. The operator's removal at root scope (ADR 0027 choice 3) does not reach a native key.
- `register` (verbs.ts:491) refuses a native key before its store read, so a write path added later cannot write one.

The grounds are the draft's: a replacement is authorized against the existing verb's `write` action (P l.1208-1212), a
native verb's `write` admits no principal (section 8), and no write changes an owner (P l.1699-1718). The anonymous
caller on a server with authentication gets `401` first (P l.1626-1631).

### 10. Shadowing by a more specific definition

Resolution lets a definition at another pattern win over a native verb on some paths: a deeper pattern, or one of the
same depth that is more specific (P l.884-893). Writing such a definition is how a client overrides onto an object (P
l.898-899).

With `shadow: "deny"`, the default, a request that would define or replace such a definition is refused `403`
`forbidden`, through `POST /v1/modules` and `PUT …:verb/code`. A pattern `q` with name `v` is refused when a native verb
with name `v` and `shadow: "deny"` has a pattern `n` other than `q`, the two agree segment by segment over their common
length (equal, or either `{id}`), and `q` is deeper than `n`, or of the same depth and holding the literal at the first
segment where one holds a literal and the other `{id}`. The test reads the route and the registry alone. It sits after
the refusals section 9 places on these paths and before the media type and the body, and its detail names no native
route. It never refuses a removal, as the root-scope rule never does (P l.1897-1899).

With `shadow: "allow"`, such a definition is admitted under every other rule (authentication, root scope, object
binding, the existing verb's policy, the owner quota) and wins where resolution says it does. A write at the native key
itself is refused either way (section 9).

A stored definition that already wins over a `deny` native verb when the core starts keeps winning where resolution
says, since resolution may not pass it over (P l.884-893). It can be removed and not replaced. The docs tell a host to
list a verb name before it registers a native verb under that name with `deny`.

Ruling C1 chose this rule. restactd lets every upload shadow a native verb; stackumi/restactd#1972 tracks parity.

### 11. Strict object binding

Object binding governs deployment and deletion (O l.314-315). A native verb is not deployed, so the existence test and
the anchor's authority test (O l.240-246, O l.263-271) do not run for it. Deletion does:

- An object `DELETE` under `strict` removes the verbs anchored at the object, and is refused unless the caller may
  delete each one (O l.302-313, ADR 0027 section 7). No caller may delete a native verb (section 9), so a `DELETE` of an
  object at which a native verb is anchored (its pattern's deepest concrete ancestor, ADR 0027 section 3) is refused
  with the cascade's own answer, `403` to a reader and `404` to a non-reader, and nothing is removed. `anchoredVerbs`
  (objects.ts:227) consults the registry before the store listing.
- The docs tell a host under `strict` to create each native verb's anchor object at startup, and that the object cannot
  be deleted while the native verb is registered.

### 12. Trust

A handler is trusted host code, part of the server. Native verbs add no authority to uploaded code: an uploaded verb
reaches a native verb only over an edge it declared, as the tree's principal, with input it chose, and it gets back
bytes.

- ADR 0019 is unchanged. Uploaded verbs still need a preempting runner or `trustedVerbs: true`. A core whose only verbs
  are native still needs a `runner`; the in-process runner with `trustedVerbs: true` and a VerbStore that holds nothing
  serves it.
- A native frame never counts as owned by the caller, whatever its owner subject, so the own chain of ADR 0028 section 8
  breaks at it.

The core README gains a section "Native verbs" that tells handler authors:

1. A native verb may do only what its caller could do directly (P l.1736-1739, and rule 2 at P l.1442-1443 for a
   composed one). Scope every query and every effect to `ctx.principal`. The core enforces this for `ctx.objects` and
   `ctx.compose` and cannot see the host's own state.
2. `ctx.input` is untrusted, whether it came from the caller or from the uploaded verb that composed the native one.
3. A function has no observable side effect anywhere, the host's own state included (P l.787-792). The core refuses a
   function's `ctx.objects` writes and action edges, and nothing else.
4. Pass `ctx.signal` to every query and fetch, and return when it aborts. The caller is answered `504` at the limit, and
   a write to the host's state after that may still land.
5. Never block the thread. A synchronous loop holds every request the runtime serves, and on the pool every composed
   call waits on the main thread.
6. Output may reach untrusted code: a native verb's bytes go to the uploaded verb that composed it. Under pairwise
   identity (ADR 0028), never return the caller's real subject, and never pass it in a composed call's input.
7. Throw `VerbError` for an outcome the caller should see, and the error `ctx.unavailable(seconds)` returns when a
   backend the handler needs cannot serve. A `VerbError` built with `unavailable`, `quota`, `timeout` or another code
   only the server attests reaches the caller as `422` `invalid-input`. Any other throw is `500` with a fixed detail and
   is reported nowhere, so catch and log it in the handler.
8. Use `ctx.objects` for restact objects. A direct ObjectStore write skips the ACL, the write scope, the owner quota and
   the binding rules.
9. Choose an `owner` subject that no principal provider issues to a person, since `owner` matchers and `meta` read it.
10. A `504`, and a retry under the same `Idempotency-Key` after one, can run the handler again, so make host writes
    idempotent.
11. Under strict binding, create the anchor objects at startup (section 11).

While stackumi/restact#261 is open, the section also carries the statement that section "Spec escalation" gives.

## Spec escalation

Both points below are filed as stackumi/restact#261. Native verbs land before it does (ruling C2).

E1. Limits for a verb that is server code.

P l.1404-1405: "A server MUST enforce, per invocation, at minimum a wall-clock time limit and a memory limit, and MUST
terminate a verb that exceeds either." A native verb meets the wall-clock half in every way the protocol observes, since
section 5 is the behaviour of P l.1411-1415. The core cannot terminate host JavaScript and cannot set a memory limit on
it. Two other passages lean on the same MUST: rule 3's per-invocation cap needs every running invocation terminated at
the tree's deadline, or ended by a limit armed before it started (P l.1458-1466), and
`defaultCapabilities.maxMemoryBytes` (P l.2224-2225, P l.2248-2252) describes every verb that does not override it,
native ones included.

There is no local fix. Running a handler where it can be terminated, a worker or a process, takes away the host state it
exists to reach.

The text filed in #261, a paragraph of {{limits}} after l.1415 (illustrative):

> **Server-provided verbs.** A server MAY provide verbs whose implementation is part of the server rather than code
> deployed to it. Such an implementation is server code: the memory and compute limits of this section, and the
> per-invocation cap of {{composition}} rule 3, govern code the server runs in its sandbox and do not apply to it. At
> the wall-clock limit the server ends its invocation as it ends a verb it cannot stop at the instant a limit passes: it
> answers `504` (`timeout`) at the limit, no host call the invocation starts after the limit takes effect, and the
> server discards any result the invocation produces later. A server-provided verb otherwise obeys every rule this
> document places on a verb, including {{resolution}}, {{taxonomy}}, {{exec-identity}}, {{composition}} and
> {{discovery}}.

E2. Codes only the server attests, from server code.

P l.2132-2134 forbids answering with a code only the server attests that a verb returns, unless the server itself raised
a refusal with that code in the same tree. P l.2142-2143 places a source-only language's runtime inside the server, and
the paragraph says nothing of a verb whose implementation is server code. restact-js reads the error `ctx.unavailable`
returns as a refusal the core raises: the core constructs it, records it in the frame and answers it, as it raises the
refusal of a capability call (P l.2134-2136). A code a handler builds itself stays the verb's own. #261 proposes a
sentence for the attested-codes paragraph that makes the reading explicit (illustrative):

> (attested codes) A refusal that a server-provided verb raises is the server's own, and the server MAY answer with its
> code. A server SHOULD NOT let such a verb raise a code whose condition a separate part of the server tracks, such as
> `quota` or `timeout`, unless that part raised it.

Until #261 lands, the "Native verbs" section of the core README states:

- A native verb's handler is host code that the core cannot stop or measure. At the wall limit the caller is answered
  `504` and the handler's later outcome is dropped, but its code runs on until it returns. The core sets no memory limit
  and no compute limit on it, the per-invocation cap of composition rule 3 does not stop it, and
  `defaultCapabilities.maxMemoryBytes` does not describe it.
- This is a gap against P l.1404-1405, which asks for a memory limit and the termination of every verb.
  stackumi/restact#261 is the spec change that covers it, and a core with no native verb has no gap.
- The one code only the server attests that a handler can raise is `unavailable`, through `ctx.unavailable`. restact-js
  reads it as the core's own refusal under P l.2124-2145, and #261 proposes the text that says so.

## Rulings

Nathan Byrd ruled on the three choices on 2026-12-05 (#530).

C1. Shadowing: may an upload take a native verb's paths?

- (a) restactd's rule. An upload at the native key replaces it, and an upload at a deeper or more specific pattern wins,
  for every native verb.
- (b) Never. The native key and every shadowing pattern are refused, with no opt-out.
- (c) The native key never; a shadowing pattern is refused unless the host registers the native verb with `shadow:
  "allow"` (sections 9 and 10).
- (d) Both forms, per native verb.

Ruling: (c), sections 9 and 10. Untrusted is the default, with a named opt-out. The social-platform use needs only the
specific form: Alice's `users/alice/timeline:rank` over the platform's `users/{id}/timeline:rank`. A shadow at the
native key replaces the host's code for every caller, which the host can already do by changing its registration. Cost:
a host that wants restactd's same-key override cannot have it; a definition that shadowed a `deny` native verb before it
was registered can be removed but not replaced; and the `403` tells a deployer that some server-provided verb covers the
route. restactd applies (a); stackumi/restactd#1972 tracks parity.

C2. The limits escalation (E1).

- (a) File the spec change and land native verbs now. The core README states the gap until the change lands.
- (b) Hold native verbs until the spec change is accepted.
- (c) Read native verbs as outside "verb" in P l.1404-1405, with no spec text.

Ruling: (a). The change is filed as stackumi/restact#261, and section "Spec escalation" gives what the core README
states until it lands. The gap exists only for a host that registers a native verb, every conformance cell runs with
none, and the core already behaves as the proposed text asks. Cost: until #261 lands, a host that registers a native
verb runs code that P l.1404-1405 does not cover. Option (c) is a local reading of a MUST. restactd reads the MUST as
(c) today; stackumi/restactd#1973 tracks its alignment with #261.

C3. Codes only the server attests, from a handler.

- (a) None in this record. A handler's codes settle as an uploaded verb's do, and a failure of the host's own backend is
  a plain throw, `500` `internal` (section 6).
- (b) A second error class that answers `503` `unavailable` with `Retry-After`, trusted because the handler is server
  code.

Ruling: a narrowed (b). A handler answers `503` `unavailable` with `Retry-After` by throwing the error
`ctx.unavailable(seconds)` returns (sections 2 and 6), and the core treats it as a refusal it raised in the tree (P
l.2124-2145, section "Spec escalation" E2). The handler gives the `Retry-After` value, an integer from 1 to 30, and any
other value fails closed as a `500`. `quota` and `timeout` stay with the core: a handler cannot raise them, and a
`VerbError` it builds with either code is `422` `invalid-input` naming the code, as before. Cost: native and uploaded
verbs differ on the wire in this one answer, which only server code can give; a handler must reach its context to raise
it; a longer outage is announced 30 s at a time; and the `503` is an exception to ADR 0023 section 5's rule for
`Retry-After`. restactd attests every code a native handler returns; stackumi/restactd#1973 tracks parity.

## Threat model

An attacker who controls an uploaded verb that composes a native verb gains what the caller could get by invoking that
native verb directly, with input the attacker chose. The call needs a declared edge (`not-declared` otherwise); it runs
as the tree's principal, which no verb can name or forge; it counts toward the tree's fan-out, depth, deadline and
admission; and it returns bytes. No host object crosses into the worker. A native function is refused an action edge at
construction and an action target at run time. If a handler acts beyond its caller's authority, the attacker gets that
too. That is a host bug, and item 1 of section 12 is the rule the docs give against it.

A deployer who wants a native verb's paths cannot write the native key: section 9 refuses it `403`, whoever asks, the
operator included. It cannot define a deeper or more specific definition of the same name unless the host registered the
native verb with `shadow: "allow"` (section 10). With that opt-in, the definition still needs every authority a deploy
needs, so under strict binding it covers only objects the deployer may write, and a caller who invokes a route on
another principal's object runs that object's verb, as for any upload. The refusal's detail names no native route.

An attacker who controls the request reaches a native verb through every check an uploaded verb has: the method,
`execute`, the input size, admission and the deadline. It can make a handler run up to its wall limit per call, within
its admission slots. A handler that ignores its signal keeps its own work alive after the `504`; that costs the host,
and grants the caller no authority.

An attacker who controls an object value reaches a handler only as data: through `ctx.objects`, where every read is the
caller's, or through the host's own store, which the handler reads as it chooses. A value is untrusted input to a
handler, as it is to a script.

A store that holds a record at a native key, or a record whose fields copy a native record's, never reaches a handler:
the branch reads the registry's own record objects, never a stored field (section 3).

A handler still running after its frame ended cannot act through the protocol. Its context is revoked at the frame's
end, its buffered writes are dropped, and no child starts. A handler cannot forge a server refusal: only the `VerbError`
instances the core issued in the frame carry a recorded answer, so a `timeout` or `quota` the handler builds is `422`
`invalid-input`, as a script's is.

A handler can raise one code only the server attests, `unavailable`, and only through `ctx.unavailable` (ruling C3). Its
error attests only in the frame whose context made it, so an instance kept past its frame, or a `VerbError` the handler
builds with code `unavailable`, is `422` `invalid-input`. An uploaded verb never holds a context. It can pass a native
child's `503` up unchanged, as it can pass up any refusal raised in its tree (P l.2134-2136), and it cannot change the
retry hint, which travels in the core's record entry and never in text the verb returns. Returning `unavailable` with
the fixed cause when no child raised it is `422` `invalid-input`. The hint is an integer from 1 to 30, so a handler that
derives it from data an attacker controls delays a client by at most 30 s, and a value out of range is a `500` with no
`Retry-After`. The `503` grants no authority: nothing of the frame commits, and the clause tells a client that the verb
may have written, so a retry of an action checks state first, as after any refusal passed up once a child ran.

Under strict binding a native verb's anchor cannot be deleted, so no caller removes a native verb through the cascade
(section 11).

Host code is trusted. A handler can skip every rule the core enforces by using its own stores. The design keeps each
rule on every path the core controls, and the docs state the rest.

## Runtimes

Native verbs live in `@restact/core` and use `setTimeout`, `AbortController`, `WeakMap` and `WeakSet`, with no Node API,
no `AsyncLocalStorage` and no `worker_threads`. A handler runs on the core's own thread on every runtime: Node with the
pool or in process, Deno, Bun and workerd, the Dynamic Workers driver included.

- Node with the pool: every section, composition included.
- Node in process, Deno, Bun and workerd: every section but composition, which is not advertised in process (ADR 0010);
  `ctx.compose` answers `501` (section 7). Where another driver advertises composition (ADR 0023's Runtimes table),
  section 7 applies there unchanged.
- workerd: a handler that blocks synchronously is ended only by the platform's CPU limit, which ends the request with no
  `504` (ADR 0019).

The Hono and Express adapters wrap a `Core` (packages/hono/src/index.ts:7, packages/express/src/index.ts:19) and do not
change. No dependency is added. The runtime smoke (packages/core/test/smoke/checks.ts) gains a native verb, so Deno, Bun
and workerd run one.

## Alternatives considered

- A `core.registerNativeVerb()` method that adds a verb after construction. Discovery and resolution could disagree
  within one request, the registry would need locking against frames in flight, and a bad registration would throw at a
  call site rather than at startup. It lost to the `createCore` option. Cost: a host that changes its native verbs
  builds a new core.
- A native verb as a VerbStore record that carries a marker, as restactd's `sourceMediaType: application/x-native` does.
  A store write, including one around the core or by another host on a shared table, could create or imitate a native
  verb, and the marker would put an unregistered media type on the wire. It lost to an in-memory registry and records
  checked by identity.
- A `VerbRunner` that runs host functions keyed by source. The pool would send the call to a worker that holds no host
  state, and every value would pass through the frame encoding. It lost.
- A wider context: store handles, request header fields, `Accept`, a publish function. The first skips the checks
  `objects` makes, the second and third would make a native verb answer differently from an uploaded one on the wire,
  and no events are served. They lost.
- The pairwise identity view in place of the real principal. The handler is server code that already holds the
  provider's answer, and the scoping it exists for needs the real subject. It lost.
- An uncaught exception answered `422` `script-error`, as for a script. It would send host internals in the detail and
  present the server's failure as the verb's. It lost to `500` `internal` with a fixed detail.
- Answering `200` to a success that arrives after the limit (stackumi/restactd#1407), or waiting for the handler past
  the limit. Either sends the wrong status, or the right one late, against P l.1411-1414. They lost to `504` at the
  limit.
- Holding the admission slot until the handler settles, so a caller cannot pile up handlers that ignore the signal. A
  handler that never settles would hold its slot for ever, and enough of them would fill the server's total for every
  caller; ADR 0036 R3 releases a frame on the core's own lifecycle. It lost.
- Concurrent compose calls from a native frame. They would run several invocations of one tree at once, which the
  per-invocation caps of rule 3 rule out. It lost to the queue.
- Edge kinds fixed by the native verb's own kind, as restactd fixes them. A native action could not declare a function
  edge, so it would lose the stale-edge refusal of rule 5 (stackumi/restactd#1545). It lost to stated kinds.
- Refusing a registration with `calls` where composition is not advertised. One registration list would then not
  construct on every runtime. It lost to accepting it and answering `501`, the in-process rule for a stored call graph.
- `GET …:verb/code` answered `200` with an empty body, or `405`. The first needs a media type for "no code"; the second
  contradicts `OPTIONS`, which answers without resolving the verb. They lost to `404`.
- `405` or `409` for a write at a native key. The draft authorizes a replacement against the existing verb's `write`
  action (P l.1208-1212), whose refusal is `403`. They lost.
- The native policy's empty `write` alone, with no dedicated refusal. The operator's removal at root scope skips the
  verb's `write` check (ADR 0027 choice 3), and a later write path might skip it too. It lost to a refusal on each path
  and in `register`.
- A default `execute` of `public`. A host that left the member out would open the verb to anonymous callers. It lost to
  a required member.
- An optional `owner`, read as no owner. In restact-js a `null` owner is the anonymous identity, which the `owner`
  matcher admits (policy.ts:8, P l.1574). It lost to a required subject.
- Passing over, at resolution, a stored definition that would win over a `deny` native verb. Resolution must pick the
  most specific deployed definition (P l.884-893). It lost to refusing such a definition at deploy.
- An exported factory or class for the `503` (`unavailable()` or `UnavailableError` from `@restact/core`) in place of a
  context member. An instance would attest by a module-level registry or by `instanceof`. The first attests an instance
  made at module load or kept from another request, and misses where a process loads two copies of the package; the
  second also admits an object made with `Object.create` that no constructor checked. It lost to `ctx.unavailable`,
  which puts the `503` under the frame's set, the rule every other recorded refusal of a native frame follows. Cost:
  helper code without the context cannot raise it.
- A detail the handler chooses for the `503`. A backend failure's message is where host internals live, which is why the
  `500` detail is fixed. It lost to a fixed cause; the handler logs the reason through `ctx.log`.
- A fixed `Retry-After` of 1 s. The handler knows its backend's failover window or an upstream's own hint, and 1 s
  invites retries against a backend that is down for longer. It lost to a handler value within the core's range.
- Clamping an out-of-range or non-integer `Retry-After` into range. It would send the attested answer on a value that is
  a host bug or hostile upstream data, and hide the bug. It lost to a `TypeError` at the call, which fails closed as a
  `500`.
- restactd's rule, where every code a handler returns is the server's own, `quota` and `timeout` included
  (stackumi/restactd#1973). A handler could answer `429` `quota` or `504` `timeout` that the owner quota and the
  deadline never raised, and a client would act on a budget that does not exist. It lost to `unavailable` alone.
- No `Retry-After` on a native child's `503` that a parent passes up, as ADR 0023 section 5 has it for a driver's
  refusal. The hint describes the backend, not whether anything ran, and the clause already says the verb may have
  written. It lost to keeping the hint at every depth.

## Consequences

- `@restact/core` exports `VerbError` and the types `NativeVerb`, `NativeContext` and `NativeObjects`, and `CoreOptions`
  gains `nativeVerbs`. `NativeContext.unavailable` is the only way host code raises a code only the server attests.
- `ObjectsCtx`, and so `VerbsCtx`, carries the registry.
- ADR 0009's single invocation path gains a branch at the driver call, ADR 0010's compose import serves a native parent
  and carries a handler's retry hint, ADR 0021's resolution reads a second source, ADR 0023 section 5 gains the
  handler's `Retry-After` as its one exception, and ADR 0027's cascade refuses at a native anchor. Each gets an
  amendment line (section "Slices").
- No feature token, no discovery member and no conformance cell change. A core with no native verb answers byte for byte
  as before.
- Until stackumi/restact#261 lands, a native verb's code is not stopped at its limit and has no memory limit, and the
  core README says so (section "Spec escalation").

## Follow-ups

Out of scope here. Each is filed as a stackumi/restact-js issue and linked from #530.

- A native HTTP verb (ADR 0011).
- A native verb as an accessor or a lifecycle hook.
- Native verbs under `verb-history`, if that feature is ever advertised.

## Tests

Black-box tests drive both adapters through one suite, `packages/core/test/nativeHttp.suite.ts`, run from
`packages/hono/test/native.test.ts` and `packages/express/test/native.test.ts`, as the write-scope suite is. Unit tests
are `packages/core/test/native*.test.ts`. Every test is written first and fails before its slice's implementation.

Slice 1, construction (`nativeOption.test.ts`):

- `createCore` throws a `TypeError` that names the index and member for: an option that is not an array; an entry that
  is not a plain object; an unknown member (`handlr`); a route the deploy refuses (an accessor name, an empty segment, a
  path over `maxPathBytes`); two entries with one route after normalization (`a/:x` and `a:x`); a missing or unknown
  `kind`; a missing or empty `owner`; a missing `policy.execute`; a `policy.write`; an unknown or `readers:` matcher; an
  illegal `produces`; a `wallMs` of `0`, `1.5` or `"100"`; 257 `calls`; a `calls` route holding `{id}` or `*`; a
  repeated `calls` route; a function with an `action` edge; an unknown `shadow`; a `handler` that is not a function.
- A member getter that answers differently on a second read does not change the registered verb.
- `wallMs: 60000` runs under a 30000 ms limit.
- `:search` and `{id}:x` construct under strict binding with authentication.

Slice 1, invocation (`nativeInvoke.test.ts`, through `core.invoke` with a stub runner that records its calls):

- The handler receives the frozen principal, the input bytes, a live signal, and `path` and `ids`:
  `users/alice/timeline/x:rank` against `users/{id}/timeline:rank` gives `["users","alice","timeline","x"]` and
  `["alice"]`; `:v` gives `[]` and `[]`.
- The runner is never called for a native verb.
- With a stored record at the native key, the handler runs and the stored code never reaches the runner.
- A stored record at another key whose fields copy a native record's (empty `lang`, the same declarations) runs on the
  runner, and no handler is called.
- A stored definition at `users/alice/timeline:rank` wins over the native `users/{id}/timeline:rank` for
  `users/alice/timeline:rank`; a stored `users:rank` loses to a native `users/{id}:rank` on `users/bob:rank`.
- A VerbStore whose `candidates` throws answers `503` even where a native verb matches.
- With `owner: "platform"` and `execute: "owner"`, the anonymous principal is refused and a principal whose `sub` is
  `platform` runs it.

Slice 1, the deadline (`nativeDeadline.test.ts`, with short walls):

- A handler that never settles is answered `504` `timeout` at its wall limit, within a stated tolerance, and the
  caller's admission slot is free afterwards (a second call at a per-caller limit of 1 is admitted).
- A handler that resolves after its wall: `504`, and the late bytes reach no response and no idempotency record.
- A handler that rejects after its wall: `504`, and no unhandled rejection is reported.
- `ctx.signal` aborts at the wall, and when the request deadline passes; the request deadline's `504` carries its fixed
  detail.
- After the `504`, `ctx.objects.set` and `ctx.objects.get` reject and a counting store sees no call, `ctx.compose`
  rejects and runs no child, and `ctx.log` delivers nothing.
- A `set` on the bound object by a handler that then hangs stores nothing.

Slice 1, outcomes (`nativeSettle.test.ts`):

- A `Uint8Array` and a subclass of it: `200` with those bytes; changing the returned array after it resolved does not
  change the body.
- A string, `null`, an `ArrayBuffer` and a number: `500` `internal` with the fixed detail.
- `VerbError("conflict", "m")`: `409` `conflict` with detail `m`. `VerbError("out-of-stock", "m")`: `422`
  `out-of-stock`. `VerbError("quota", "m")`, `VerbError("timeout", "m")` and `VerbError("unavailable", "m")`: `422`
  `invalid-input` naming the code, with no `Retry-After`. `VerbError("Bad Code", "m")`: `422` `invalid-input`.
- `throw new Error("SELECT secret FROM t")`, a synchronous throw, `throw "x"` and `throw undefined`: `500` `internal`
  with the fixed detail, and the text is in neither the body nor the log sink.
- A `ctx.objects` refusal (a property ACL's `forbidden`) rethrown unchanged gets its recorded answer; the same code
  rebuilt as a new `VerbError` is settled as the verb's own.
- A failed `ctx.objects.get` (the store throws) that the handler catches before returning bytes: `503`.
- `throw ctx.unavailable(5)` through `core.invoke`: `{ ok: false, status: 503, code: "unavailable" }` with the fixed
  cause in `detail`, and a `set` the handler made first stores nothing.
- `ctx.unavailable(0)`, `(31)`, `(1.5)`, `(-1)`, `(NaN)`, `(Infinity)`, `("5")` and `(null)` each throw a `TypeError` at
  the call; a handler that lets it propagate is `500` `internal` with the fixed detail.
- An error from `ctx.unavailable(5)` that the host keeps and a later call's handler throws: `422` `invalid-input` naming
  `unavailable`.

Slice 1, objects and logs (`nativeObjects.test.ts`):

- A native action's `set` commits at the frame's end and reads back as the same value through the data plane and through
  a script verb's `get`.
- A native function's `set` rejects `403` `forbidden-side-effect` and stores nothing.
- Under `grants: { object: "deny" }` every `objects` call rejects `501` `unsupported-feature`; on a read-only
  ObjectStore, writes reject `403` `forbidden`.
- A write outside the request's `Restact-Write-Scope` rejects `403` `forbidden`. A write past `ownerQuota` rejects `429`
  `quota`, and rethrown it answers `429` with its `errors`.
- `ctx.log` lines reach `core.invoke`'s `onLog` with the frame's route and depth, inside the tree budget.

Slice 1, over HTTP (`nativeHttp.suite.ts`, Hono and Express):

- `GET …:fn?input=x` on a native function: `200`, `Content-Type` from `produces`, `X-Content-Type-Options: nosniff`, the
  CSP, `Cache-Control: private, no-cache`, `Vary` with `Authorization` and a weak `ETag`; `If-None-Match` with that tag:
  `304`.
- `POST` to a native function: `405` with `Allow: GET, HEAD, OPTIONS`. `GET` to a native action: `405` with `Allow:
  POST, OPTIONS`. `OPTIONS`: `204`.
- An anonymous `POST` to a native action with `execute: "owner"` on a server with authentication: `401` with the
  challenge; signed in as another subject: `403`.
- Every refusal carries `restact_verb`.
- An `Idempotency-Key` replay of a native action returns the first answer, and the handler runs once.
- A native verb at its wall: `504` with the "may have written" detail.
- A native action that throws `ctx.unavailable(5)`: `503` `unavailable`, `Retry-After: 5`, `restact_verb`, and the
  detail "a service the verb depends on is unavailable; the verb may have written, so check state before retrying".
  `ctx.unavailable()` gives `Retry-After: 1`. Under an `Idempotency-Key` the claim is released, and a retry runs the
  handler again.
- A native function whose handler throws `VerbError("quota", "m")` or `VerbError("timeout", "m")`: `422` `invalid-input`
  naming the code, with no `Retry-After`. One whose `ctx.unavailable(31)` call throws: `500`, with no `Retry-After`.
- For `403`, `404`, `405`, `409`, `422`, `500` and `504`, a native verb's problem document equals, byte for byte, the
  one a script with the same route and declarations gives for the same outcome.

Slice 1, runtimes (the smoke): on Deno, Bun and workerd, a core with the in-process runner, `trustedVerbs: true` and two
native functions answers `GET` with the first one's bytes, and answers the second one, whose promise never settles,
`504`.

Slice 2, composition (`nativeCompose.test.ts`, on the pool and on a stub driver):

- An uploaded action with `calls=feed:candidates` composes a native function. The child runs as the root's principal,
  with the parent's input bytes, and its output reaches the parent.
- The same call without the edge: `403` `not-declared`, and the handler is not called.
- A native function with a `function` edge to a route that resolves to an action: `403` `forbidden-side-effect`, and the
  child does not run.
- A native action composes an uploaded action over an `action` edge; over a `function` edge the same target is `403`
  `forbidden-side-effect`.
- A native verb that composes itself, and a chain of nine: `508` `composition-cycle`. The 17th call of one native frame:
  `508`.
- Two `ctx.compose` calls made together run one after the other: the second child's runner call starts after the first
  child settles.
- A native child that hangs: the parent sees `504` `timeout` at the child's limit and can still return its own bytes.
- A native parent's child is given a deadline no later than the native frame's end.
- In process (`preempts: false`): a registration with `calls` constructs, every `ctx.compose` call rejects `501`
  `unsupported-feature`, the declared edge included, discovery shows the `callGraph`, and `interfaces` lists no compose.
- An uploaded action deployed with an edge to a native function records `kind: "function"`; an uploaded function with an
  edge to a native action is `400` `invalid-call-graph`.
- An uploaded action composes a native function that throws `ctx.unavailable(7)`. The parent sees code `unavailable`
  with the fixed cause; returning that pair, the root answers `503` `unavailable` with `Retry-After: 7` and the "may
  have written" clause.
- An uploaded action that returns code `unavailable` with the fixed cause when no child raised it: `422` `invalid-input`
  naming the code, with no `Retry-After`.
- A native parent that rethrows the `ctx.compose` rejection from that child unchanged: `503` with `Retry-After: 7`. An
  uploaded parent whose two native children raise `ctx.unavailable(3)` and then `ctx.unavailable(9)`, and which passes
  the refusal up: `Retry-After: 9`.
- A native child that throws `VerbError("quota", "m")` or `VerbError("timeout", "m")`: its parent sees `422`
  `invalid-input` naming the code, and a root it passes that up to answers `422`, with no `Retry-After`.

Slice 2, discovery and properties (`nativeDiscovery.test.ts`, and the MCP cases in `nativeMcp.test.ts`):

- A native verb, and a script deployed on another core with the same route, kind, `produces`, `description`, `wall_ms`,
  `calls`, owner and policy, give equal discovery entries and equal `meta`, apart from `ownedByCaller` when the caller
  is the owner.
- A stored header at a native key is not listed. A native verb with `read: "owner"` and `execute: "owner"` is listed to
  its owner subject and to no one else.
- `GET …:verb/policy` shows `write: []`. `GET …:verb/code` is `404` to a caller who may read the verb and `403` to one
  who may not.
- A core with `nativeVerbs: []` serves the same discovery document, byte for byte, as a core without the option.
- MCP `list_verbs` lists the native verb, `invoke_verb` runs it, and its refusal is a tool error tagged as HTTP's is.

Slice 2, writes, shadowing and the cascade (`nativeHttp.suite.ts`, and `nativeDataPlane.test.ts` for the store-call
counts):

- `POST /v1/modules?verb=<key>`, `PUT …/code`, `DELETE …/code` and `PUT …/policy` at a native key: `403` `forbidden`
  signed in, the operator at root scope included; `401` anonymous on a server with authentication; the VerbStore sees no
  `get`, `put` or `delete`; and a body over the cap is still answered `403`, unread.
- At a root-scope native key, a signed-in caller who is not the operator gets the root-scope rule's `403` detail, not
  the native one.
- With `shadow: "deny"` on `users/{id}/timeline:rank`: a deploy at `users/alice/timeline:rank` is `403`, at
  `users/{id}/timeline/x:rank` `403`, at `users/{id}:rank` admitted, and at `posts/{id}/timeline:rank` admitted; `PUT
  …/code` answers the same; a stored shadow that predates the registration can be deleted, and its replacement is
  refused.
- With `shadow: "allow"`, under strict binding: the owner of `users/alice/timeline` deploys `users/alice/timeline:rank`
  (`201`); `GET users/alice/timeline:rank` runs the script and `GET users/bob/timeline:rank` the native default; a
  caller who does not own the anchor is refused by binding as today.
- Under strict binding, `DELETE /v1/feed` with a native verb anchored at `feed` is `403` to a reader and `404` to a
  non-reader, and nothing is removed; with no native verb anchored there, the cascade is unchanged.

## Slices

Two implementer dispatches of about 150 turns each, on one branch, merged as one PR. Slice 1 alone would accept deploys
at native keys and shadowing uploads, which section 10's default refuses, so the option ships with slice 2. Each slice
starts with test-engineer writing its tests above, failing.

1. Registration, resolution, the invoke branch, the deadline and outcomes: sections 1 to 6, `ctx.unavailable` at a root
   (ruling C3), and the own chain of section 12. Files: `packages/core/src/native.ts` (new: the option check, the
   registry and its path matching, the native record, the context, `VerbError`, the call and its race),
   `packages/core/src/types.ts`, `packages/core/src/core.ts`, `packages/core/src/invoke.ts` (`resolve`, `frameBody`),
   `packages/core/src/settle.ts` (the retry hint on a recorded refusal), `packages/core/src/texts.ts` (the fixed cause,
   and `clientAnswer` sending a recorded hint), `packages/core/src/index.ts`, and `packages/core/src/objects.ts` for the
   context field. In this slice `ctx.compose` rejects `501` `unsupported-feature` everywhere. Tests: the slice 1 lists,
   and the runtime smoke.
2. Composition, discovery and MCP, writes at a native key, shadowing and the strict cascade: sections 7 to 11, and a
   handler's `503` passed up through a composed call (section 6). Files: `packages/core/src/invoke.ts` (`composeImport`
   for a native parent, the queue, and the hint copied from a native child's answer), `packages/core/src/native.ts`,
   `packages/core/src/verbs.ts` (`verbEntries`, `read`, `modules`, `verbPath`, `register`, the `calls` kind lookup),
   `packages/core/src/verbList.ts` (native headers merged into a listing), `packages/core/src/objects.ts`
   (`anchoredVerbs`), and the "Native verbs" section of `packages/core/README.md` (section 12, and the statement of
   section "Spec escalation"). Tests: the slice 2 lists.

Then code-reviewer, then docs-keeper: amendment lines in ADRs 0009, 0010, 0021, 0023 and 0027.
