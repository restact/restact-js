# 0040. Native verbs

[Decision records](README.md) · [Native verbs](../../packages/core/README.md#native-verbs)

Status: Accepted, 2026-12-05, approved by Nathan Byrd (#530). Section "Rulings" records his rulings on its three
choices. The review of #535 limited ruling C3's `Retry-After` to native functions, and he confirmed the review's rulings
by merging #535 on 2026-12-07 (recorded on #530). The draft covers native verbs as server-provided verbs since
restact/restact#280 merged on 2026-12-09 (section "Server-provided verbs in the draft").
Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: "the tree's principal" in sections 2 and 6 reads
"the calling frame's principal". Below a runs-as-owner switch that is the lent owner's attenuated principal, so a native
handler's `ctx.principal` and its `compose` calls carry it. A native verb never switches, and it is exempt from ADR
0038 section 6's writer check.
Amended 2026-12-15, for [#593](https://github.com/restact/restact-js/issues/593), with ruling 36 of ADR 0023 (Nathan
Byrd, 2026-12-15): section 7 no longer says a late grandchild can start on the pool in the gap between two timers or
join a live tree on workerd. Both drivers end a frame's descendants with it and refuse a frame composed after its
composer's end, and a child ends no later than its parent's end, lost or otherwise. The core ends a child on a second
driver when it sees its composer's end ([#646](https://github.com/restact/restact-js/issues/646)).
Amended 2026-12-15, for [#614](https://github.com/restact/restact-js/issues/614) (Nathan Byrd): section 7 and Runtimes
say the pool on Deno and Bun reports `composes: false`. It reports `composes: true`, the core advertises `composition`
there, and section 7 applies there unchanged (ADR 0010, amendment of 2026-12-15). `composes: false` remains a host's own
runner's report, and the stub driver that the tests name stands in for one.
Amendment by [ADR 0043](0043-lent-reach.md) (2026-12-15), for #634, accepted by Nathan Byrd 2026-12-15: a
native verb is exempt from the lent-reach check too, and a native frame's records pin no owner, so a verb it composes
below a switch reaches only the lender's own.
Amended 2026-12-22, for [#696](https://github.com/restact/restact-js/issues/696): while `secrets` is set the name `seal`
is the server's at every path, so `createCore` throws a `TypeError` for a native verb named `seal` rather than shadow
it, and no verb of the name is deployed or resolved.
Amended 2026-12-24, for [#897](https://github.com/restact/restact-js/issues/897): an uploaded verb is born owner-only, not
`public` ([ADR 0009](0009-invocation.md), amendment of 2026-12-24). Native verbs do not change: `policy.execute` is
still required and `read` still defaults to it (section 1 and Alternatives).
Amended 2026-12-26, for [#703](https://github.com/restact/restact-js/issues/703): section 2, `objects` has `delete` and
`deleteAt` (ADR 0013, amendment of 2026-12-26).
Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): `seal` is an ordinary name, and a native verb may use it ([ADR 0030](0030-secrets-mount.md)).

References: #530, #1 (the middleware tracker), restact/restact#261 and restact/restact#280 (server-provided verbs),
restact/restactd ADR-0052 (a reference, not an authority), restact/restactd#1545 (explicit edge kinds),
restact/restactd#1407 (a late native success answered `200`), restact/restactd#1972 (shadowing parity),
restact/restactd#1973 (limits and attested-code parity), ADR 0004 (core and HTTP seam), ADR 0007 (invocation trees), ADR
0009 (invocation), ADR 0010 (composition), ADR 0013 (object imports), ADR 0019 (trusted verbs), ADR 0021 (indexed route
lookup), ADR 0022 (request deadline), ADR 0023 (executor family), ADR 0025 (effective grants), ADR 0026 (Dynamic
Workers executor), ADR 0027 (object binding), ADR 0028 (caller identity), ADR 0029 (request ledger), ADR 0031 (verb
object query), ADR 0033 (owner quota), ADR 0035 (write scope), ADR 0036 (admission), ADR 0037 (presentation verbs).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md and "O l." draft-byrd-restact-objects-00.md, both at
restact/restact 1caf594. "P2 l." is the protocol draft at restact/restact ca5e19d, which includes restact/restact#280.
Code references are to main at 6bbae40.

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
        const posts = await db
          .candidatesFor(ctx.principal.sub, { signal: ctx.signal })
          .catch((e) => {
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
/act/users/alice/timeline:rank` then runs her script, which composes `feed:candidates` as the caller, and every other
user's timeline still runs the native default. On the wire both native verbs look like uploaded functions: the same
discovery entry, `meta`, method rules, caching fields and problem documents. The one difference is the `503`
`unavailable` with `Retry-After: 5` that `feed:candidates` answers while its database is unreachable, which only server
code can raise (ruling C3).

## Context

An embedding application cannot expose its own functions as verbs. `core.invoke` calls a verb from host code, and an
uploaded verb reaches nothing of the host but the ObjectStore (ADR 0031). #530 asks for native verbs: host-registered
JavaScript handlers that resolve, authorize, run as the caller, take an admission slot, honour the deadline, compose and
are discovered like any verb, and look the same as any other verb on the wire. Nathan Byrd ruled it pre-release on
2026-12-05.

The draft has room for them. The root-scope rule "does not refuse a verb that a server installs itself outside any
request, at startup for example" (P l.1916-1918), and object binding governs deployment and deletion, not invocation (O
l.314-318). Everything else the draft says about a verb is behaviour a caller observes, and this record maps each part
onto code the core already runs: resolution (P l.866-893), the method taxonomy and function purity (P l.772-810),
execution identity (P l.1736-1739), composition rules 1 to 5 (P l.1432-1484), the codes only the server attests (P
l.2124-2145) and discovery (P l.2222-2256). The draft's limits for code deployed to a server do not fit host code, and
its paragraph on server-provided verbs says what applies instead (P2 l.1485-1501, section "Server-provided verbs in the
draft").

The core already has the shape this needs. `frameBody` (invoke.ts:495) resolves, authorizes, admits, reads the input and
measures the deadline before it calls a driver at invoke.ts:806-867. `objectImport` (invoke.ts:767) is a set of host
closures that enforce every object rule and commit at the frame's end. `composeImport` (invoke.ts:194) brings each child
call back to the main thread on the pool (ADR 0010 section 4). A native verb is a second thing to call at that one
point.

restactd's ADR-0052 makes the same choice for Rust host functions. Four of its rules are not copied:

- A native success that arrives after the deadline is answered `200` (restact/restactd#1407). Here it is `504` (section
  5).
- A native verb's edge kinds follow from its own kind (restact/restactd#1545). Here the host states each one (section
  7).
- An upload replaces a native verb at its own key, or wins over it at a more specific pattern, for every native verb.
  Here both are refused unless the host opts in to the second (sections 9 and 10, ruling C1). restact/restactd#1972
  tracks parity.
- Every code a native handler returns is attested as the server's own, `quota` and `timeout` included, and native verbs
  are read as outside the limits MUST with no spec text. Here a handler raises `unavailable` alone (ruling C3), and the
  limits are the draft's text for server-provided verbs (ruling C2). restact/restactd#1973 tracks parity.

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
  maxConcurrent?: number; // section 5; default 64
  handler: (ctx: NativeContext) => Uint8Array | Promise<Uint8Array>;
};
```

`createCore` reads the list once and throws a `TypeError` that names the entry's index and member when:

- the option is not an array, an entry is not a plain object, or an entry has a member not listed above. A misspelled
  member throws rather than being ignored, as a `grants` key does (ADR 0025 section 1). Each member is read once into a
  frozen copy, so a getter or a Proxy cannot answer differently later.
- `route` fails the parse of the `verb` parameter of `POST /act/modules` (`parseRoute`, with `maxPathBytes`), or two
  entries name one route after normalization (`a/:x` and `a:x`). A route a deploy would refuse is refused here.
- `kind` is absent or not one of the two strings. It has no default, because purity follows from it.
- `owner` is not a non-empty string.
- `policy.execute` is absent, `policy` has a member other than `execute` and `read`, or a value fails the verb policy
  parser for a written policy (`parseVerbWritten`, policy.ts). `read` defaults to the value of `execute`, so a native
  verb is listed only to the callers it runs for and to its owner. The born policy's `public` (P l.1196-1199) would list
  a role-restricted native verb, with its description, call graph and owner, to anonymous callers. `write` cannot be set
  (section 9).
  Amended 2026-12-24 (#897): the born policy is `owner`. As a default for `read` it would hide the verb from the callers
  it runs for, so the default stays `execute`'s value.
- `produces` or `description` fails the check the deploy applies to the parameter of the same name, or an action's
  `produces` has the essence `application/vnd.restact.ui+json`, which the deploy refuses on an action
  (verbs.ts:1103-1111, ADR 0037).
- `wallMs` is not a positive integer. A value over 30000 is clamped, as `wall_ms` is (ADR 0009 section 4).
- `calls` has more than 256 entries, an entry's `route` fails the parse of a `calls` entry (ADR 0010 section 1:
  concrete, no brace, no `*`), an entry's `kind` is absent or not one of the two strings, one route appears twice, or a
  function declares an `action` edge (P l.1473-1478).
- `shadow` is not one of its two strings, `maxConcurrent` is not an integer from 1 to 4096, or `handler` is not a
  function.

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

- `principal`: the frame's principal: the provider's for an HTTP root, `core.invoke`'s validated copy, or a composed
  call's tree principal (ADR 0007). The handler gets a frozen copy whose `claims` is a new `Map` with the same entries.
  The core freezes its own principal but not its `claims` map (core.ts:155-173), so handing that object out would let a
  handler change the claims a composed child reads. The verb runs as the caller (P l.1736-1739), and the handler needs
  the subject to scope its own queries. It is the real subject, never the pairwise view of ADR 0028: the handler is
  server code, and the server authenticated the caller.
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
  makes for an uploaded verb, each function returning a promise and running through the frame's queue (below). Its names
  are the import's: `get`, `getAt`, `set`, `setAt`, `setAtIf`, `remove`, `removeAt`, `delete`, `deleteAt`, `shape`, `shapeAt`, `query`, and
  `setSubject` and `setSubjectAt` while identity is configured. A value crosses as a JSON value, a string as text,
  converted to and from the import's tagged form (`wire`, objectImport.ts:96). The tier is the frame's effective grant:
  under `read` every write rejects `403` `forbidden`, as the read tier answers a script, and under `none` every call
  rejects `501` `unsupported-feature`. Policy, data-property ACLs, the write scope (ADR 0035), the owner quota (ADR
  0033), function purity (objectImport.ts:541), the ancestor-creation guard and the commit at the frame's end therefore
  hold for a native verb with no second implementation.
- `objects.query`: the import's positional call, prefix, order-by, descending, predicate, limit and cursor (ADR 0031),
  resolving to a `NativeQueryPage`, `{ objects, cursor? }`. Each row is `{ path, properties, orderValue }`. `properties`
  is the import's list of `[name, value]` pairs, sorted by name, with each value converted as `get` converts it.
  `orderValue` is the value the row was ordered on, converted the same way: the order-by property's value, the path as
  text when order-by is absent, and `""` when the row has no such property (O l.705-716). `cursor` is the import's own
  and opaque: the handler passes it back unchanged for the next page. One it alters is parsed as a script's is, so it
  names another place among the rows the gate admits or reads a page with no rows. Where the host grant has no `query`
  (a store without `scan`, ADR 0031 section 7), the call resolves under `read` to a page with no rows and no cursor,
  as for a script, and under `full` rejects `501` `unsupported-feature` with the fixed detail `NATIVE_NO_QUERY`,
  "object queries are not available here", where a script's call ends its invocation `501`. An empty page there would
  tell the handler that no objects exist.
- `log`: an entry on the tree's log sink, inside the tree's budget, bound to the frame's route and depth (ADR 0007), so
  `core.invoke`'s `onLog` sees a native frame beside the others.
- `unavailable`: returns a `VerbError` whose code is `unavailable` and whose message is the fixed cause
  `NATIVE_UNAVAILABLE`, "a service the verb depends on is unavailable", for the handler to throw when a backend it needs
  cannot serve (ruling C3). The core adds the instance to the frame's set with its answer (section 6).
  `retryAfterSeconds` is the handler's estimate of when the backend returns: an integer from 1 to 30, the range of every
  `Retry-After` the core sends (texts.ts:31), and 1 when absent. Any other value, a non-number or a numeric string
  included, makes the call throw a `TypeError`, so a value derived from data an attacker controls (an upstream's header
  field, an object value) either passes the bound or fails closed (section 6). It is the one code only the server
  attests that a handler can raise, and only a native function's `503` carries the estimate to the client (section 6).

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

`ctx.compose` and every `ctx.objects` function go through one queue per frame. A call starts once the call before it has
settled, in the order the handler made them, so `Promise.all` over several calls runs them one at a time. The object
import keeps per-frame state that assumes one call at a time (objectImport.ts:164-209: the bound buffer, the held
writes, the first-seen versions, the byte counts and the ended state), and the compose import counts its 16 calls per
invocation in call order (invoke.ts:260). The queue keeps both exact.

The frame reads the handler's outcome only once the handler has settled and the queue has drained, and never past the
frame's end (section 5). A call still queued or running when the handler settled is one the handler did not see. If the
core refuses it, its recorded answer is the frame's answer, ahead of the handler's outcome, and the calls queued after
it are rejected without running. A handler that returns bytes while a `set` is pending therefore answers that `set`'s
refusal, never `200`. The core marks every promise a context function returns as handled when it makes it, so a refusal
the handler never awaits reaches the caller as the frame's answer and is never also an unhandled rejection.

The context is revoked in two steps. Once the handler has settled, a new call to `compose` or to an `objects` function
rejects with a `VerbError` whose code is `timeout` and whose message is the fixed text `REVOKED`, "the invocation has
ended", and the calls made before it still run. Once the frame's answer is decided, every call still queued rejects the
same way: no store is read and no child runs. `log` then drops the line, and `unavailable` still returns its error,
which section 5 drops with the rest of the handler's late outcome. A `REVOKED` rejection is a context function's promise
like any other, marked as handled, so a call the handler makes from a timer and never awaits raises no unhandled
rejection.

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
8. For a child, the cycle, depth and time-left checks (invoke.ts:289-294), which the frame runs through the compose
   import's `admit` hook (invoke.ts:653), after the compose import's earlier checks (section 7).
9. A declared `Content-Length` over 12 MiB: `413`.
10. The admission slot (ADR 0036 sections 9 to 11). Every native call holds one, as every verb call does.
11. The input read, charged to the slot (`413` over the cap).
12. The `Idempotency-Key` claim for a signed-in `POST` to an action (ADR 0029).
13. A native root that can run a child first computes its tree's tenant (section 7), since the digest may await, as a
    driver root computes its tenant before its deadline. A digest that fails answers `500` `internal`, the answer a
    host fault gets before anything runs, and no handler is called. Then the frame's deadline, the smaller of the wall
    limit and what the tree has left (invoke.ts:758); none left is `504`. A native frame also answers here when
    `dl.expired()` reports the request deadline passed (deadline.ts:58-59), with the request deadline's `504` and its
    fixed detail (`treeTimeout`, invoke.ts:138-139). The request's signal can abort a moment before the clock reads
    `at`, so the subtraction alone could pass a frame whose request signal has aborted.
    From the deadline's measure through step 16 nothing awaits, so a handler is never called with an aborted request
    signal.

The native branch then:

14. computes no identity view and builds no identity import, at a root or a child: the handler has the real principal
    (section 2), so the pairwise HMAC an uploaded frame computes after its admit hook (`frameView`, ADR 0028 section 4)
    never runs for it. It begins no executor, since no driver call is made and no correlation id names the frame, and
    computes no tenant digest beyond step 13's;
15. builds the object import as at invoke.ts:767, with the native record, the frame's grants and refusal record, the
    bound path, the principal, the frame's end, an own chain of `false` (section 12) and the tree's write count (section
    6);
16. builds the context and its signal (section 2), then checks the verb's `maxConcurrent` cap and, below it, takes a
    place, measures the frame's end, marks the frame as called and calls the handler, with no `await` from the check to
    the call (section 5). The context and the signal exist before the take, so nothing that can throw sits between the
    take and the call, and every place taken is a handler called. At the cap it answers `503`, calls nothing and hands
    the context to no one;
17. waits until the handler has settled and the frame's queue has drained, or until the frame's end (sections 2 and 5);
18. answers by section 6: the object import's lost-read or ended-frame answer first (invoke.ts:881), then the refusal of
    a call the handler did not see (section 2), then the handler's outcome. A success commits the frame's writes
    (invoke.ts:921), and a commit past the tree's end answers `504`, as for an uploaded verb.

What follows `frameBody` is unchanged: `produces` and the success header fields, `X-Content-Type-Options` and the CSP, a
function's entity tag and preconditions, `Cache-Control` and `Vary`, the write-scope echo, the idempotency record, the
`restact_verb` tag and the root texts of ADR 0023 section 5, which `clientAnswer` extends with the native `503` of
section 6. `core.invoke` and the MCP facet's `invoke_verb` reach the branch through the same `runVerb`.

### 5. The deadline

The frame's end is measured immediately before the handler is called. When it passes, or the request's signal aborts
first:

- the context is revoked, and `ctx.signal` aborts with a `TimeoutError` reason;
- the frame answers `504`: the request deadline's `504` with its fixed detail when the request deadline passed (ADR
  0022), and otherwise `504` `timeout`, which a root labels "may have written" because the handler was called (ADR 0023
  section 5). A root answers at once, and so does a child whose frame has no `ctx.compose` call running. A child whose
  frame has one answers its parent once that call has settled (section 7);
- the handler's later outcome is dropped. A later value never reaches the response, an entity tag or an idempotency
  record, and a later rejection is caught, so it is never unhandled, and neither is a rejection of a context function's
  promise (section 2).

This is what P l.1411-1415 asks of a server that cannot end a verb at the instant a limit passes: the status is sent at
the limit, no host call the verb starts after the limit takes effect, and a call already running may complete. Writes
through `ctx.objects` to the bound object are buffered and dropped. A write made at the call (`setAt` to another path,
any `setAtIf`) that was already running may land, which the `504`'s detail says. A native verb never answers `200` after
its limit, unlike restact/restactd#1407.

A handler that never settles costs its frame nothing past the end but its place under the verb's cap (below): the frame
answers, its admission slot is released (ADR 0036 R3), and the core keeps no reference to the pending promise. What the
handler's own closures hold stays in the host's heap until the host's code lets go of it. The core cannot stop host
JavaScript, and a handler that blocks the thread synchronously delays every answer on that thread, this frame's `504`
included; on workerd only the platform's CPU limit ends it. Both are host code failing, and section 12 says what the
docs tell handler authors.

The slot is released when the frame answers, so admission does not bound handlers that ignore their signal, and a caller
could pile them up one wall limit at a time. Each native verb therefore has a fixed number of places, its
`maxConcurrent`, and every call to it whose handler has not settled holds one, whether the handler is running in its
frame or late, still running after its frame answered at a `504` or when the request ended. A place is taken only when
the handler is about to be called, and given back exactly once, when the handler settles:

- A call takes a place at step 16 of section 4, after admission, the input read, the `Idempotency-Key` claim and the
  frame's deadline, immediately before its handler is called. The check, the take and the call are one synchronous
  step, with no `await` between them, so calls that reach it in one tick cannot pass the cap together, and nothing can
  answer the frame between the take and the call. A call that is being admitted, reading its body or waiting on the
  ledger holds no place. Admission bounds that phase where the host has it on (ADR 0036), and the request deadline ends
  it (ADR 0022).
- At the cap the call is refused before its handler is called, with `503` `unavailable`, the fixed cause `NATIVE_FULL`,
  "the verb is running as many calls as the server allows". It runs nothing and takes no place, and its admission slot
  is released when the frame answers, as on any refusal (ADR 0036 R3). The refusal has the shape of admission's own
  (admit.ts:190-204). A parent that composed the verb sees the cause alone. A root answers `NATIVE_FULL` joined to
  `NOTHING_RAN`, built where it refuses and marked as answered, as admission's root refusal is (invoke.ts:657-662), so
  `withKind`, which labels a root's `503` before a driver call (invoke.ts:337-343), adds no second clause and no
  `Retry-After: 1`.
- The refusal comes after the `Idempotency-Key` claim and gives the claim back: every outcome but a committed success
  releases it (invoke.ts:1122-1124, ADR 0029 section 4), so the same key sent again runs the verb once a place is free.
  The claim cannot move after the take, because it waits on the ledger, and a place held across that wait would be held
  by a call whose handler may never run. ADR 0029 section 3 puts the claim after every check that refuses without
  running; the cap's check follows it, and section "Consequences" gives the amendment line.
- The place is given back when the handler settles: when it returns or throws, or when the promise it returned resolves
  or rejects, however late, after its frame's `504` included. A call refused at the cap took no place and gives none
  back. No refusal sits between the take and the call, so every frame that takes a place calls its handler, a composed
  child included.

No `Retry-After` is sent, because the core cannot know when, or whether, a handler that ignores its signal settles. A
parent that passes the child's refusal up gives the root `NATIVE_FULL` joined to `MAY_HAVE_WRITTEN` with no
`Retry-After`, the join `clientAnswer` already makes for any `503` `unavailable` passed up (texts.ts:49-53, ADR 0023
section 5). `NATIVE_FULL` is the cause alone, with no clause, so the passed-up answer never says "nothing ran" beside
"may have written". The swap `clientAnswer` makes for `OPERATOR` (texts.ts:52) was the other way to get there, and
section "Alternatives considered" says why it lost.

The cap is the registration's `maxConcurrent`, an integer from 1 to 4096, and 64 when absent. The host sets it per
native verb in its `nativeVerbs` entry; there is no core-wide value. The count belongs to the entry, so every path its
pattern matches shares it: calls on `users/alice:rank` and `users/bob:rank` take places from the one count of
`users/{id}:rank`. A verb holds, on average, its call rate times the time one handler takes, so the default serves 640
calls a second at 100 ms each, or 64 a second at 1 s each, before the cap refuses a call. Bursts hold more than the
average, so a host sets the cap above that product, and raises it for a busier or slower verb.

The bound holds on every host: an open one, one with `admission: false`, and one with any number of accounts, since
every call whose handler is called takes a place, whatever its admission key. A verb's handlers, running and late
together, hold at most `maxConcurrent` times one handler's footprint in the host's heap. The count lives in one core, so
a host that runs several cores, an isolate each on workerd or a process each behind a balancer, has that bound per core.
A handler that honours its signal gives its place back moments after its frame's `504`.

Cost: the cap refuses healthy calls too. A verb whose calls arrive faster than the host sized it for answers `503` while
every handler honours its signal, and the fix is a larger `maxConcurrent`. The count is per entry, not per caller. A
caller who can make a handler hang, with input that stalls its backend, fills the cap one wall limit at a time, since a
late handler keeps its place after its slot is released, and denies the verb to every caller until the handlers settle.
A handler that never settles holds its place for the life of the core. The fix for that is in the host's code: pass
`ctx.signal` to the backend. A caller who only stalls its request bodies holds admission slots and no place. Because the
check comes last, a call refused at the cap has already been admitted and read its input, up to 12 MiB, and with an
`Idempotency-Key` it has claimed the key. The refusal releases the claim, and the release finishes before the core
returns the `503` (invoke.ts:1122-1124), so the same key sent after the `503` is claimed afresh and meets the cap check
again. A release that fails or passes its 5-second bound leaves the claim to lapse at its lease, and until then a repeat
with that key is `409` (ADR 0029 section 4).

### 6. Outcomes

The object import's lost-read or ended-frame answer (ADR 0013 section 5, ADR 0018 section 9) outranks every outcome
below, as it does for an uploaded verb, and the refusal of a call the handler did not see (section 2) comes next.

What the handler does, and the frame's answer:

- It resolves to a `Uint8Array`, a subclass included, of at most `MAX_INPUT` bytes (12 MiB, invoke.ts:79), before the
  frame's end: the bytes, copied once; the frame's writes commit; `200` with `produces`, or the commit's refusal.
- It resolves to a `Uint8Array` over `MAX_INPUT`: `500` `internal` with the fixed detail `NATIVE_TOO_LARGE`, "the verb's
  output is larger than the server allows"; nothing commits. ADR 0036 section 12 leaves outputs out of admission because
  each has its own cap, and a native child's bytes enter its parent's worker, so the cap is the one a composed call's
  input has.
- It resolves to anything else: `500` `internal` with the fixed detail `NATIVE_FAILED`, "the verb failed"; nothing
  commits.
- It throws or rejects with a `VerbError` it constructed: `settle` with `minted: false`, the rules for an uploaded
  verb's own code (ADR 0009 section 5). `forbidden`, `not-found`, `conflict` and `invalid-input` keep `403`, `404`,
  `409` and `422`; a code only the server attests, `unavailable`, `quota` and `timeout` among them, is `422`
  `invalid-input` naming it (P l.2124-2145); a malformed code is `422` `invalid-input`; any other code is the verb's
  own, `422`. Nothing commits.
- It throws or rejects with a `VerbError` a context function rejected with, unchanged: that refusal's recorded answer,
  with its status, code, detail and `errors` (ADR 0010 section 5).
- It throws or rejects with the error `ctx.unavailable(n)` returned in this frame, unchanged: `503` `unavailable` with
  the fixed cause `NATIVE_UNAVAILABLE`, and at a root `Retry-After: n` only from a native function, while the tree's
  write count is 0 (below). Nothing commits.
- It throws or rejects with anything else, a synchronous throw included: `500` `internal` with `NATIVE_FAILED`. Nothing
  of the value is sent or logged, and nothing commits.
- It has not settled at the frame's end: section 5.

`VerbError` is a class that `@restact/core` exports: `new VerbError(code, message)`, with read-only `code` and
`message`. The context's functions reject with `VerbError` instances that the core makes and adds to the frame's set,
`ctx.unavailable` returns one, and only an instance in that set carries a recorded answer. A handler that builds its own
`VerbError` with a code only the server attests is settled as its own code, `422` `invalid-input` naming it, exactly as
a script that returns one is. That holds for `unavailable` built by hand, and for `quota` and `timeout` always: the
owner quota and the deadline track those conditions, and only they raise them (ruling C3). An error `ctx.unavailable`
made in another frame is settled the same way.

The handler's `503` is a refusal the server raises in the tree: a server-provided verb is part of the server, and a
refusal it raises is the server's own (P2 l.2219-2221, section "Server-provided verbs in the draft"). Its cause is
fixed, `NATIVE_UNAVAILABLE`, "a service the verb depends on is unavailable", because a backend failure's message is
where host internals live, as for the `500` below.

Whether the root sends the handler's `Retry-After` depends on the whole tree. The tree carries one write count on its
`Place` (invoke.ts:180-187, ADR 0010 section 3), shared by every frame in it:

- Each frame's object import adds one when a store write's call starts, and takes it back when the store answers a
  version conflict. This is the counter `put` keeps for its frame (objectImport.ts:667-684), which `mayHaveLanded` reads
  (objectImport.ts:975) and a webhook delivery's claim already uses (invoke.ts:924).
- A native action's frame adds one when its handler is called, whatever it then answers, the error its own
  `ctx.unavailable` returned included. Its handler ran, and the core cannot see what it wrote to the host's state. A
  native function adds nothing, since a function has no side effect (P l.787-792).

`clientAnswer` (texts.ts:45-60) answers a handler's `503` at a root with `Retry-After: n` and the detail
`NATIVE_UNAVAILABLE` joined by `withClause` (texts.ts:29) to `NOTHING_WRITTEN`, "nothing was written, so the request can
be retried", only while the count is 0. Otherwise the detail joins `MAY_HAVE_WRITTEN` and no `Retry-After` is sent. A
write anywhere in the tree withholds the hint: a `503` releases the `Idempotency-Key` claim (ADR 0029 section 4), so a
client that retried on the hint after a write would run that write again. A native action's own `503` therefore never
carries `Retry-After`, and its detail joins `MAY_HAVE_WRITTEN`. `NOTHING_WRITTEN` ends as `NOTHING_RAN` does, so a
client that tells ADR 0023's two kinds of answer apart by the clause reads it as the kind it may retry.

The hint and `NOTHING_WRITTEN` rest on what the core saw and on function purity (P l.787-792). The core sees every write
through a frame's object import and every native action that ran. A native function that writes to the host's state
breaks the draft's rule, and the core cannot see that write (section 12, item 3).

ADR 0023 section 5 sends `Retry-After` only on a "nothing ran" answer, with ruling 31's `retryAfterMs` as the only
source of the seconds, and ADR 0036 sections 5 and 10 answer every refusal a parent passes up as "may have written",
with none. A native function's `503` is sent after the root ran, can be passed up, and carries seconds the handler gave.
Both records keep their reason, that no `Retry-After` goes on an answer after which a write may have landed, and gain
the amendment lines that section "Consequences" gives.

At a child the answer goes to the parent as any refusal does (ADR 0010 section 5), and the parent's record entry keeps
the hint in a field the core sets, as a child's quota refusal keeps its `errors` (ADR 0033 section 6). A child frame
answers its parent with a problem built from the status, code, detail and `errors` alone (`settledAnswer` at a child),
so the hint crosses beside that answer: the child tags the answer object with the hint in a `WeakMap` the core holds,
as it tags answers that ran nothing (`ranOrNot`), and the parent's compose import copies the tag into its record entry.
Every child frame does this, native or uploaded, at every depth, so a hint passed up through several parents reaches
the root. The hint is never read from a header field or from text a verb returns. A parent that passes the refusal up
unchanged, an uploaded verb returning the same code and message or a native parent rethrowing the `ctx.compose`
rejection, gives the root the same `503`, with the hint while the tree's count is 0. Two such refusals in one frame
share a record key, and the later one's hint is kept, as the record keeps the later entry for any key. `core.invoke`
and the MCP facet carry the status, code and detail and no `Retry-After` member, as for every `503` (ADR 0023 ruling
31).

An uncaught exception is `500` here and `422` `script-error` for a script. A script's exception is its author's failure
and its message is the author's text. A handler's exception is the server's own failure (`internal`, P l.2108), and its
message may hold host internals such as query text.

Since 2026-12-23 a site check judges a handler's function and action output and raised errors too ([ADR 0049](0049-site-checks.md)).

### 7. Composition

A native verb's `callGraph` is its `calls`, each edge's kind stated by the host (restact/restactd#1545), sorted by
`verb` in the companion schema's `callEdge` shape. The kinds are recorded at construction, the only write a native
record has, and the compose import's checks enforce them at run time, unchanged (ADR 0010 sections 1 and 2): `403`
`not-declared` before any store read; the 17th admitted call `508`; input over 12 MiB `413`; resolution `404` or `503`;
`403` `forbidden-side-effect` when the target is an action and the native verb is a function or the edge is recorded as
a function call (P l.1473-1484); `execute` for the tree's principal; `requiresFeatures`; the cycle and the depth of 8
(`508`); no time left (`504`).

`ctx.compose(route, input)` waits its turn in the frame's queue (section 2), then calls the frame's compose import with
`remainingMs` set to the frame's end less now, so the child runs under the smaller of its own wall limit and what the
native frame has left. It runs as the tree's principal, inside the tree's fan-out, depth, cycle check and log budget.
`input` defaults to no bytes. An `input` that is not a `Uint8Array` (a string, a plain object, an array) rejects with a
`TypeError` before the call takes its turn, and a `Uint8Array` is measured by its real byte length, never by `.length`.
The result is the child's output bytes, or a rejection with the recorded refusal.

A native frame has at most one child running, since its context calls run one at a time. The handler itself is not held.
It need not await `ctx.compose`, and a handler that does not keeps running beside its child; while it does, the tree is
not running one invocation at a time.

A child of a native frame is placed as any composed child is: one level deeper, with the tree's ancestors, pairwise
cache, write count, admission cell, and its place's tenant and driver tree (below). Its own chain is `false`, since the
chain breaks at a native frame (section 12), so neither the child nor any frame below it is owned by the caller, whoever
owns it.

The caller tree is the `tree` option every driver call carries, `{ token, tenant?, nested? }` (ADR 0023, amendment
of 2026-12-04). The pool's scheduler shares its running places per caller key by it (ADR 0036, amendment of
2026-12-10), and the workerd front holds its slots per tenant by it (ADR 0026). A driver tree is the driver calls that
carry one token: the call that opens it carries no `nested` mark, and every call below that frame carries the same token
with `nested: true`. A native frame makes no driver call, but its uploaded children do, so the core gives them trees:

- A native root that can run a child computes the tenant before its deadline (section 4, step 13): `tenantOf` of the
  root's verified principal, as for a driver root: `anon` for the anonymous principal, the domain-separated digest for
  a subject, and absent on a host with no principal provider (ADR 0036 R2). A native root can run a child when its
  effective `compose` grant is `full` and its `calls` has an edge. Any other native root computes nothing, since
  every `ctx.compose` call it makes is refused before a child runs. A native root mints no token and begins no
  executor, so no operator event names a frame that makes no driver call.
- An uploaded frame with no uploaded frame above it opens a driver tree, as a driver root does. Its token is its own
  call id, the fresh `crypto.randomUUID()` that `executors.begin` gives it (ruling 32's id rule), its tenant is the
  root's, and its call carries no `nested` mark. Each uploaded child of a native root, or of a chain of native frames
  from the root, therefore opens a driver tree with a new token, one child after another.
- An uploaded frame with an uploaded frame above it joins the driver tree the highest of those opened, with
  `nested: true`. That frame holds an executor or a front slot while it runs or waits on its child, so its driver
  already counts the tree. `ctx.compose` hands the child the tenant and the driver tree its own place carries, as an
  uploaded parent's compose import does, so a native frame below an uploaded frame passes that frame's tree through.
- `nested` is therefore `true` on a driver call exactly when an uploaded frame sits above it in its tree. The place
  carries the mark; it is not derived from the depth. No token, tenant or mark is read from a request, an object value,
  a verb's output or compose arguments.

Without the tree, an uploaded child of a native root would join the pool's keyless group, which has no cap, and on
workerd it would take the anonymous tenant's slots. A caller could then run past its key's share through native verbs
that compose, and spend the anonymous bucket's slots on a signed-in tree. With `nested` derived from the depth, the
same child would be nested in a tree no driver counts. The scheduler never holds a nested call to its key's cap, so the
share would not apply, and the workerd front answers a nested call whose token names no live tree `unavailable`
(front.ts:547-552), so no native root could compose an uploaded verb there.

No token opens two driver trees. The workerd front keeps no memory of settled tokens: it answers a nested call whose
token names no live tree `unavailable` with nothing run (ADR 0026, amendment of 2026-12-06; front.ts:547-552). An
uploaded child of a native frame can end early, by the loss of its session, a CPU kill or its driver's timer firing
about 1 ms before the core's, while its own compose call to an uploaded grandchild is still in the core. The native
frame's queue then moves on, and its next uploaded child opens a new driver tree. The late grandchild carries the ended
child's token, so it is never taken into the next child's tree, and it never runs beside the next child (P2
l.1494-1497).

Both drivers also end a frame's descendants with it (ADR 0023 ruling 36; ADR 0023 and ADR 0026, Amendments, 2026-12-15).
When an uploaded child settles, the grandchild frames of its token that started after it end inside that settle, before
the child's outcome is delivered. A nested frame is refused `unavailable`, nothing ran, while a settled frame of its
token still has its compose import running, and a nested frame's outcome is held until its own import has returned. On
workerd the live-root check and the refusal apply to the token's session; on the pool the scheduler applies them to the
token's jobs it holds. A late grandchild is so ended or refused, never admitted beside the next child and never counted
against the key's share as a tree of its own.

Below an uploaded frame the driver tree is that frame's, and it lives while that frame waits. A frame composed after one
of its ancestors has settled meets the same rules, as when an uploaded parent composes its children in turn (ADR 0010
section 4, ADR 0026 section 3). The core ends a child on a second driver of the same tree when it sees the end of the
frame that composed it, which for a nested frame is when its compose import's `signal` aborts
([#646](https://github.com/restact/restact-js/issues/646)); rule 3 holds there through the held outcome above. A native
frame that is a child answers only after its running child, by its own held `504` below.

No driver call waits on a share its own request holds. A call that opens a driver tree has only native frames above
it, which hold no executor and no slot, and their earlier children have answered: a native frame runs one context call
at a time, and no child starts after its answer is decided (section 2). The only place of its key that its own request
can hold while it waits is that of a late grandchild on a second driver of the tree
([#646](https://github.com/restact/restact-js/issues/646)), which waits on nothing in the request and ends at its
composer's deadline at the latest. On one driver a late grandchild ends inside its composer's settle or is refused (ADR
0023 rules E and R), so it holds no place. A call below an uploaded frame is nested and never waits on its key's share
(scheduler.ts:433-441), so a native frame between an uploaded parent and an uploaded grandchild never leaves the
grandchild waiting on the place its own ancestor holds.

Cost: an uploaded child of a native root waits on its key's share as a root call does, up to one run (the wall limit,
at most 30 s) while the key's other trees hold the share, and the wait is time from the native frame's deadline. A
native root that composes several uploaded children may wait before each, and each child is a tree of its own to the
scheduler and to the front, admitted and counted as a driver root is. A native root that can compose pays the tenant
digest even when its handler composes nothing; the digest is memoized per caller key, as for a driver root.

restact-js meets rule 3 by giving each invocation its own fixed compute cap in place of one compute budget for the tree
(P l.1459-1469, ADR 0010 section 3). That option asks the server to run the tree's invocations one at a time, so that a
caller makes no progress while its callee runs (P l.1460-1461). An uploaded parent meets it: it waits in `Atomics.wait`
while its child runs (ADR 0010 section 4). A native parent does not, and the core cannot make it: the core cannot stop
host JavaScript or tell whether a handler is making progress, and a README rule would make the guarantee rest on every
host's code.

What the core keeps is that no two invocations of uploaded code in one tree run at once. An uploaded parent waits on its
child. A native frame starts one context call at a time and reads its handler's outcome only once that queue has drained
(section 2), so it answers only after its running child has answered. At the frame's end its running child's deadline
has passed too, since `remainingMs` keeps it no later than the native frame's end, but the child may not have answered
yet: its driver ends it on a timer of its own, which on the pool is `expire` (packages/runner/src/scheduler.ts:955-965),
terminating the worker. A native frame that is a child therefore hands its `504` to its parent only once its running
`ctx.compose` call has settled, so an uploaded parent cannot resume while an uploaded grandchild still runs. A native
grandchild answers by the same rule. The wait is the gap between two timers set for one instant and, while an uploaded
child's outcome is held for its compose import (ADR 0023 rule H), the time until that import returns. A running
`ctx.objects` call does not hold the `504`, since it runs no invocation, and a root answers at once, since no parent
waits to resume. Each invocation of uploaded code still runs under its own cap, and the tree's one deadline still binds
every frame.

The draft allows the native part. A server that uses rule 3's per-invocation cap does not count a server-provided verb
in that option's conditions: such a verb may keep running while a verb it composed runs, provided the server never runs
two invocations of code deployed to it in one tree at once (P2 l.1494-1497). The queue and the held `504` above keep
that proviso.

Native composition follows the `composition` feature and has no condition of its own. The core advertises the feature
where the host grant is `compose: "full"`, which `hostGrants` derives from a runner whose `asyncImports` and `preempts`
are true and whose `composes` is not `false` (grants.ts, ADR 0025 section 2). The Node pool advertises it. The pool on
Deno and Bun preempts with child-process slots, so untrusted verbs run there without `trustedVerbs`, but it reports
`composes: false` until a maintainer ruling lists composition there
([#614](https://github.com/restact/restact-js/issues/614); ADR 0023, amendments of 2026-12-09 and 2026-12-13); once it
advertises composition, this section applies there unchanged. Where composition is advertised:

- An uploaded verb composes a native verb. Its call reaches the main thread, the core resolves the native verb and runs
  steps 2 to 18 of section 4 for the child, and the parent's worker waits. The child's refusal reaches the parent as any
  child's does.
- A native verb composes an uploaded verb. The child runs on the pool through the runner call.
- A native verb composes a native verb. Both run on the main thread.

Where it is not (in process on every runtime, ADR 0010 amendment of 2026-11-29, and the pool on Deno and Bun while it
reports `composes: false`), a registration with `calls` is accepted and its `callGraph` is shown, as an in-process core
shows a stored record's call graph. Every `ctx.compose` call rejects `501` `unsupported-feature` before any check, as a
script's compose call is answered there (ADR 0025 section 3). No uploaded verb can compose there, so none reaches a
native verb.

The `calls` check of `POST /act/modules` resolves each edge against the stored headers and the native ones, with a stored
header at a native key dropped. An uploaded action's edge to a native function records `function`, and an uploaded
function's edge to a native action is `400` `invalid-call-graph` (P l.1476-1479).

`capabilities.interfaces` lists `rest-act:plugin/compose` by the predicate it uses for a script (ADR 0010 section 7, the
script branch of `effectiveGrants` at grants.ts:222-235): while composition is advertised. A native record withholds
nothing.

### 8. Discovery, properties and the MCP facet

A native verb's descriptor is built by the code that builds an uploaded verb's (`entryOf`, `metaOf` and `descriptor`,
verbs.ts:246-351) over its record, so it has the same shape: `route`; `verb` with `name` and `kind`, and `produces`,
`description` and `callGraph` where declared; `capabilities` with `maxDurationSeconds` where `wallMs` was given and
`interfaces` by the script branch of `effectiveGrants` (`host`, `compose`, `identity` and `object` under their usual
conditions). The draft requires `route`, `name` and `kind` and lets the rest appear where declared (P l.2226-2228, P
l.2253). A native function that produces the UI media type carries `role: "view"`, as a stored one does
(verbs.ts:290-296, ADR 0037). It carries:

- no `sourceMediaType`. restact-js emits none for any verb: the objects draft defines it only for `verb-history` (O
  l.409-424), which is not advertised. No media type is invented for a native verb, so none needs a registry entry.
- no `maxMemoryBytes`, since the core sets no memory limit on host code. The memory and compute members of
  `defaultCapabilities` do not describe a server-provided verb (P2 l.1489-1490, P2 l.2304-2306).
- no `requiresFeatures`, and `ownedByCaller` false, since the record names no writer of code or declarations (ADR 0034).

The listing (`verbEntries`, verbs.ts:394) is the stored headers, less any at a native key, followed by the native
headers in registration order, each shown only to a caller its policy admits for `read` or `execute`, or to its owner (P
l.2236-2238). The order carries no meaning. The MCP facet's `list_verbs` reads the same listing, and `invoke_verb` runs
through `facetInvoke`, so `mcp.ts` does not change.

The verb properties (`read`, verbs.ts:1571):

- `meta`: the descriptor and `owner`.
- `policy`: `{ owner, read, execute, write: [] }`. The empty `write` says that nobody may write the verb; no
  request may carry an empty list.
- `code`: after the read decision (`401` or `403` as today), `404` `not-found` with the fixed detail `NATIVE_NO_CODE`,
  "the verb has no code representation". A server need not serve `GET …:verb/code` (P l.840-843), and `404` says the
  target has no current representation. `OPTIONS` is unchanged.

`service` does not change: no feature token and no member. A core with no native verb serves byte-identical answers.

### 9. Writes at a native key

Every write that names a native key, the same pattern and name, is refused `403` `forbidden` with the fixed detail
`NATIVE_KEY`, "the verb at this route is provided by the server and cannot be written", and the store is not read:

- `POST /act/modules?verb=<key>`: after the anonymous refusal, the parameter checks and the route parse, and after
  `refuseRootScope` and `refuseUnanchorable` (verbs.ts:1061), so the draft's own answers keep their place (P
  l.1883-1895, O l.256-258); before every other parameter and the body.
- `PUT …:verb/code`: after the same two (verbs.ts:1387), before the media type and the body.
- `DELETE …:verb/code` and `PUT …:verb/policy`: right after the anonymous refusal (verbs.ts:1367), before the media type
  and the body. The operator's removal at root scope (ADR 0027 choice 3) does not reach a native key.
- `register` (verbs.ts:510) refuses a native key before its store read, so a write path added later cannot write one.

The grounds are the draft's: a replacement is authorized against the existing verb's `write` action (P l.1208-1212), a
native verb's `write` admits no principal (section 8), and no write changes an owner (P l.1699-1718). The anonymous
caller on a server with authentication gets `401` first (P l.1626-1631).

### 10. Shadowing by a more specific definition

Resolution lets a definition at another pattern win over a native verb on some paths: a deeper pattern, or one of the
same depth that is more specific (P l.884-893). Writing such a definition is how a client overrides onto an object (P
l.898-899).

With `shadow: "deny"`, the default, a request that would define or replace such a definition is refused `403`
`forbidden`, through `POST /act/modules` and `PUT …:verb/code`. A pattern `q` with name `v` is refused when a native verb
with name `v` and `shadow: "deny"` has a pattern `n` other than `q`, the two agree segment by segment over their common
length (equal, or either `{id}`), and `q` is deeper than `n`, or of the same depth and holding the literal at the first
segment where one holds a literal and the other `{id}`. The test reads the route and the registry alone. It sits after
the refusals section 9 places on these paths and before the media type and the body. Its detail is the fixed
`NATIVE_SHADOW`, "a server-provided verb covers this route", which names no native route. It never refuses a removal, as
the root-scope rule never does (P l.1897-1899).

With `shadow: "allow"`, such a definition is admitted under every other rule (authentication, root scope, object
binding, the existing verb's policy, the owner quota) and wins where resolution says it does. A write at the native key
itself is refused either way (section 9).

A stored definition that already wins over a `deny` native verb when the core starts keeps winning where resolution
says, since resolution may not pass it over (P l.884-893). It can be removed and not replaced. The docs tell a host to
list a verb name before it registers a native verb under that name with `deny`.

Ruling C1 chose this rule. restactd lets every upload shadow a native verb; restact/restactd#1972 tracks parity.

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
  are native still needs a `runner`. The in-process runner with `trustedVerbs: true` serves it only beside a VerbStore
  with no write methods, so that `verbsWritable` is false (core.ts:343-344) and no caller can upload code the runner
  cannot preempt. With a writable VerbStore, the same configuration would run any deployer's code unpreempted.
- A native frame never counts as owned by the caller, whatever its owner subject, so the own chain of ADR 0028 section 8
  breaks at it. Under pairwise identity, `ctx.objects.setSubject` in a native frame, and in every frame it composes, is
  refused `403` `forbidden` without the caller's consent (objectImport.ts:655-661).

The core README gains a section "Native verbs" that tells handler authors:

1. A native verb may do only what its caller could do directly (P l.1736-1739, and rule 2 at P l.1442-1443 for a
   composed one). Scope every query and every effect to `ctx.principal`. The core enforces this for `ctx.objects` and
   `ctx.compose` and cannot see the host's own state.
2. `ctx.input` is untrusted, whether it came from the caller or from the uploaded verb that composed the native one.
3. A function has no observable side effect anywhere, the host's own state included (P l.787-792). The core refuses a
   function's `ctx.objects` writes and action edges, and nothing else.
4. Pass `ctx.signal` to every query and fetch, and return when it aborts. The caller is answered `504` at the limit, and
   a write to the host's state after that may still land. A call holds one of its verb's `maxConcurrent` places only
   while its handler is unsettled: from the moment the handler is called until it settles, after its `504` too. At the
   cap every new call to the verb is refused `503`, on every path its pattern matches (section 5). Set `maxConcurrent`
   above the verb's call rate times its handler's time.
5. Never block the thread. A synchronous loop holds every request the runtime serves, and on the pool every composed
   call waits on the main thread.
6. Output may reach untrusted code: a native verb's bytes go to the uploaded verb that composed it. Under pairwise
   identity (ADR 0028), never return the caller's real subject, and never pass it in a composed call's input. An output
   over 12 MiB is `500`.
7. Throw `VerbError` for an outcome the caller should see, and the error `ctx.unavailable(seconds)` returns when a
   backend the handler needs cannot serve. A native function's `503` carries `Retry-After: seconds`, and tells the
   client it may retry, while no write through the core has started and no native action has run in the request's tree.
   A native action's `503` never does: the core cannot see what an action wrote to the host's state, so the client is
   told a write may have landed. The function's hint rests on item 3, since a function that writes to the host's state
   would turn the client's retry into a second write. A `VerbError` built with `unavailable`, `quota`, `timeout` or
   another code only the server attests reaches the caller as `422` `invalid-input`. Any other throw is `500` with a
   fixed detail and is reported nowhere, so catch and log it in the handler.
8. Use `ctx.objects` for restact objects. A direct ObjectStore write skips the ACL, the write scope, the owner quota and
   the binding rules.
9. Choose an `owner` subject that no principal provider issues to a person, since `owner` matchers and `meta` read it.
10. A `504` releases the `Idempotency-Key` claim (ADR 0029 section 4), so a retry under the same key runs the handler
    again, and it can run while the first call's handler is still running. ADR 0029 section 5 rests the claim's lease on
    "no frame of the request runs past it", which holds for the core's frames and not for a handler that ignores its
    signal. Make host writes idempotent across runs of one request, including runs that overlap: write conditionally, or
    key each write on a value the input carries.
11. Under strict binding, create the anchor objects at startup (section 11).
12. Never call `core.invoke` from a handler. It starts a new tree with a fresh deadline, which P l.1455-1456 forbids for
    a sub-invocation, and its own depth and cycle check, which rule 4 bounds per tree (P l.1470-1472). Call
    `ctx.compose`. The core cannot tell such a call from a host's own, since it uses no `AsyncLocalStorage` (section
    "Runtimes").
13. Await every `ctx.compose` and `ctx.objects` call before returning. The calls run one at a time. One still pending
    when the handler returns still runs, and if it is refused, its refusal is the answer; one made after the handler
    returns is refused (section 2).

The section also says which verbs are server-provided and the limits the core enforces on them, as the draft asks
(section "Server-provided verbs in the draft").

## Server-provided verbs in the draft

restact/restact#280, merged on 2026-12-09, closed restact/restact#261 with draft text for a verb whose implementation is
server code. The protocol draft calls it a server-provided verb, such as a verb that an application embedding the server
registers with it (P2 l.1485-1487). A native verb is one.

The draft's memory and compute limits, and the per-invocation cap that composition rule 3 permits, govern code the
server runs in its sandbox and do not apply to a server-provided verb (P2 l.1487-1490). The core summary and the opening
MUST of its resource limits ask for a memory limit and termination only for code deployed to the server (P2 l.317-319,
P2 l.1461-1463). The wall-clock limit applies: the invocation ends with `504` `timeout`, which the server SHOULD send at
the limit, no host call that it starts after the limit takes effect, and the server discards any result it produces
later (P2 l.1490-1494). Section 5 is that behaviour, and section 2's revoked context keeps host calls out after the
limit. The memory and compute members of `defaultCapabilities` describe the verbs deployed to the server (P2
l.1489-1490, P2 l.2304-2306), so a native descriptor carries no `maxMemoryBytes` (section 8).

A server that uses the per-invocation cap of composition rule 3 does not count a server-provided verb in that option's
conditions: such a verb may keep running while a verb it composed runs, provided the server never runs two invocations
of code deployed to it in one tree at once (P2 l.1494-1497). Section 7 keeps the proviso. A server-provided verb
otherwise obeys every rule the draft places on a verb, those of resolution, the method taxonomy, execution identity,
composition and discovery included (P2 l.1497-1499), and sections 3 to 8 map each onto the core.

A refusal that a server-provided verb raises is the server's own, and the server MAY answer with its code. A server
SHOULD NOT let such a verb raise a code whose condition a separate part of the server tracks, such as `quota` or
`timeout`, unless that part raised a refusal with that code in the same tree (P2 l.2219-2223). restact-js's rule is
narrower and conforms: a handler raises `unavailable` alone, through `ctx.unavailable`, and a `VerbError` it builds with
any code only the server attests, `unavailable` included, is `422` `invalid-input` (ruling C3, section 6). restactd lets
a native handler raise every code, `quota` and `timeout` included; restact/restactd#1973 tracks its alignment.

The draft defines no discovery member that marks a verb as server-provided, and a server SHOULD document which of its
verbs are server-provided and the limits it enforces on them (P2 l.1499-1501). A native verb's descriptor therefore has
the shape of an uploaded verb's (section 8). The "Native verbs" section of the core README, written in slice 2 beside
the rules of section 12, documents both:

- A host's server-provided verbs are the entries of its `nativeVerbs` option. Discovery does not mark them, so a host
  whose clients need to tell them apart lists them in its own documentation.
- A native verb's wall limit is its `wallMs`, at most 30000 ms, or 2000 ms when absent, as for a deploy without
  `wall_ms` (ADR 0009 section 4), within the tree's deadline. At that limit the caller is answered `504` and the
  handler's later outcome is dropped, but its code runs on until it returns (section 5). Its `maxConcurrent` cap bounds
  its unsettled handlers (section 5), and its output is capped at 12 MiB (section 6). The core sets no memory or compute
  limit on a handler, and `defaultCapabilities` does not describe it.
- A native verb can keep running beside a verb it composed. The core never runs two invocations of uploaded code in one
  tree at once (section 7).
- The one code only the server attests that a handler can raise is `unavailable`, through `ctx.unavailable` (ruling C3).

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
route. restactd applies (a); restact/restactd#1972 tracks parity.

C2. The limits escalation.

- (a) File the spec change and land native verbs before it is accepted.
- (b) Hold native verbs until the spec change is accepted.
- (c) Read native verbs as outside "verb" in P l.1404-1405, with no spec text.

Ruling: (a). The change was filed as restact/restact#261, and restact/restact#280 merged it on 2026-12-09, before any
native verb reached main, so no release carried the gap. The draft now bounds a server-provided verb as section 5
already does, and section "Server-provided verbs in the draft" gives its text. Option (c) was a local reading of a MUST.
restactd reads the MUST as (c) today; restact/restactd#1973 tracks its alignment with the draft.

C3. Codes only the server attests, from a handler.

- (a) None in this record. A handler's codes settle as an uploaded verb's do, and a failure of the host's own backend is
  a plain throw, `500` `internal` (section 6).
- (b) A second error class that answers `503` `unavailable` with `Retry-After`, trusted because the handler is server
  code.

Ruling: a narrowed (b). A handler answers `503` `unavailable`, with a `Retry-After` it gives, by throwing the error
`ctx.unavailable(seconds)` returns (sections 2 and 6), and the core treats it as a refusal it raised in the tree (P
l.2124-2145, section "Server-provided verbs in the draft"). The handler gives the `Retry-After` value, an integer from 1
to 30, and any other value fails closed as a `500`. `quota` and `timeout` stay with the core: a handler cannot raise
them, and a `VerbError` it builds with either code is `422` `invalid-input` naming the code, as before. Cost: native and
uploaded verbs differ on the wire in this one answer, which only server code can give; a handler must reach its context
to raise it; a longer outage is announced 30 s at a time; and the root sends the hint only for a native function, and
only while no write has started in the tree (section 6). restactd attests every code a native handler returns;
restact/restactd#1973 tracks parity.

The review of #535 limited the `Retry-After` to native functions, and Nathan Byrd confirmed the limit by merging #535 on
2026-12-07. A native action's handler may write to the host's state before it raises the `503`, and the core cannot see
that write. A `503` releases the `Idempotency-Key` claim (ADR 0029 section 4), so a client that retried on the hint
would run the action, and its write, again: a second debit for a payment. A README rule to raise the `503` before any
host write would rest the client's safety on every host's code. A function has no side effect (P l.787-792), so its hint
rests on what the core saw. Cost: a native action whose backend fails before it writes anything sends no hint, and its
client checks state before it retries, as after any "may have written" answer.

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
`execute`, the input size, admission, the deadline and the verb's cap. It can make a handler run up to its wall limit
per call while the call holds an admission slot. The slot is released at the `504`, so a handler that ignores its signal
keeps its work alive outside admission, but not outside its verb's cap: the handler keeps its place until it settles,
and a verb never has more than `maxConcurrent` handlers that have not settled, 64 by default, across every path its
pattern matches. That holds on an open host, with `admission: false` and across any number of accounts, so the host's
heap holds at most `maxConcurrent` times one handler's footprint for each native verb. A call takes its place
immediately before its handler is called, so a request whose body stalls, or that waits on the ledger, holds an
admission slot and no place, and stalled requests cannot fill the cap. At the cap the verb answers `503` to every new
call, and runs nothing for it, until a handler settles. That costs the host and the verb's other callers, and grants the
caller no authority.

An attacker who controls an object value reaches a handler only as data: through `ctx.objects`, where every read is the
caller's, or through the host's own store, which the handler reads as it chooses. A value is untrusted input to a
handler, as it is to a script.

A store that holds a record at a native key, or a record whose fields copy a native record's, never reaches a handler:
the branch reads the registry's own record objects, never a stored field (section 3).

A handler still running after its frame ended cannot act through the protocol. Its context is revoked at the frame's
end, its buffered writes are dropped, and no child starts. A handler cannot race its own context either: its calls run
one at a time, and a call it did not await is judged before the frame answers (section 2). A handler cannot forge a
server refusal: only the `VerbError` instances the core issued in the frame carry a recorded answer, so a `timeout` or
`quota` the handler builds is `422` `invalid-input`, as a script's is.

A handler can raise one code only the server attests, `unavailable`, and only through `ctx.unavailable` (ruling C3). Its
error attests only in the frame whose context made it, so an instance kept past its frame, or a `VerbError` the handler
builds with code `unavailable`, is `422` `invalid-input`. An uploaded verb never holds a context. It can pass a native
child's `503` up unchanged, as it can pass up any refusal raised in its tree (P l.2134-2136), and it cannot change the
retry hint, which travels in the core's record entry and never in text the verb returns. Returning `unavailable` with
the fixed cause when no child raised it is `422` `invalid-input`. The hint is an integer from 1 to 30, so a handler that
derives it from data an attacker controls delays a client by at most 30 s, and a value out of range is a `500` with no
`Retry-After`. The `503` grants no authority: nothing of the frame commits, and the root sends the hint, and tells the
client it may retry, only for a native function, and only while no write through the core has started and no native
action has run anywhere in the tree (section 6). A write elsewhere in the tree, a parent's `setAt` or a committed child,
withholds it, and so does a native action that ran, so a retry on the hint repeats no write the core made and no run of
an action. A native function that writes to the host's state breaks the draft's purity rule (P l.787-792), and a retry
on its hint can repeat that write. That is a host bug, and item 3 of section 12 is the rule the docs give against it.

No verb, object value or request chooses a tree's token, tenant or `nested` mark. A driver tree's token is the call
id `executors.begin` gives the uploaded frame that opens it, the tenant comes from the root's verified principal, and
the mark from whether an uploaded frame sits above the call; none is read from input, output, an object value or
compose arguments. No token opens two driver trees, so an uploaded child that ends while its own child's call is still
in the core cannot hand that call to a later sibling's tree: the workerd front refuses it, and on the pool it counts
against the caller's key as a tree of its own (section 7). An uploaded verb that a native verb composes is counted and
ordered under its root caller's key on the pool, and takes that caller's slots on workerd, so composing through native
verbs gains a caller no place past its share and spends no slot of the anonymous bucket. The mark decides only when a
driver call may start, never what it may do. A native frame computes no identity view, so a handler never holds a
pairwise subject; an uploaded frame below it computes its own view, as under an uploaded parent.

Under strict binding a native verb's anchor cannot be deleted, so no caller removes a native verb through the cascade
(section 11).

Host code is trusted. A handler can skip every rule the core enforces by using its own stores, or start a tree outside
its caller's deadline, depth and fan-out by calling `core.invoke` (section 12, item 12). The design keeps each rule on
every path the core controls, and the docs state the rest.

## Runtimes

Native verbs live in `@restact/core` and use `setTimeout`, `AbortController`, `WeakMap` and `WeakSet`, with no Node API,
no `AsyncLocalStorage` and no `worker_threads`. A handler runs on the core's own thread on every runtime: Node, Deno and
Bun with the pool or in process, and workerd, the Dynamic Workers driver included.

- Every section holds on every runtime. Section 7 follows the `composition` feature with no condition of its own, so
  `ctx.compose` composes where the core advertises composition and answers `501` elsewhere.
- The Node pool advertises composition. The pool on Deno and Bun preempts with child-process slots, so untrusted verbs
  run there without `trustedVerbs`, but it reports `composes: false` until a maintainer ruling lists composition there
  ([#614](https://github.com/restact/restact-js/issues/614); ADR 0023, amendments of 2026-12-09 and 2026-12-13), and in
  process no runtime advertises composition (ADR 0010). Where a driver advertises it later (ADR 0023's Runtimes table),
  section 7 applies there unchanged.
- workerd: a handler that blocks synchronously is ended only by the platform's CPU limit, which ends the request with no
  `504` (ADR 0019).
- The caller tree of section 7 reaches a driver only where composition is advertised: the Node pool's scheduler, and
  the workerd front once it advertises composition (ADR 0026), where a depth-derived `nested` would refuse every
  uploaded child of a native root. In process and on the pool on Deno and Bun no child runs, so a native root computes
  no tenant digest there.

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
- Answering `200` to a success that arrives after the limit (restact/restactd#1407), or waiting for the handler past
  the limit. Either sends the wrong status, or the right one late, against P l.1411-1414. They lost to `504` at the
  limit.
- Holding the admission slot until the handler settles, so a caller cannot pile up handlers that ignore the signal. A
  handler that never settles would hold its slot for ever, and enough of them would fill the server's total for every
  caller; ADR 0036 R3 releases a frame on the core's own lifecycle. It lost to releasing the slot and a per-verb cap on
  handlers that have not settled (section 5), under which a handler that never settles holds a place of its own verb
  only.
- Taking the place before admission, after `execute`, and giving it back when the frame answered if the handler was
  never called. A call held its place through admission, the input read and the `Idempotency-Key` claim, so 64 `POST`s
  whose bodies stall held every place of a verb at the default cap with no handler running, each for up to the request
  deadline (45 s by default, ADR 0022), and denied the verb to every caller. It also needed a second release path, for a
  frame answered before its handler was called. It lost to taking the place immediately before the call, in one
  synchronous step with the check (section 5). Cost: a call refused at the cap has already read its input and claimed
  its key.
- A check without a take before admission as well, so that a verb at its cap refuses before the read. It saves the read
  and the ledger round trip only while the verb is full, and adds a second refusal point whose order against admission
  and the claim the tests must cover. It lost to the one check before the call. Cost: at the cap, each refused call
  reads its input first, within admission's bounds.
- No cap, or one per caller key. With none, a verb whose backend ignores aborts grows the host's heap without bound. Per
  caller, an open host has no keys (ADR 0036 section 8), and many callers each under a per-caller cap still pile up host
  work without bound. They lost to a cap per verb. Cost: one caller can deny a verb to its other callers while its
  handlers hang (section 5).
- A count of late handlers alone, checked when a call starts and raised when a frame answers before its handler settles.
  Calls whose handlers honour their signal would run with no per-verb limit. But the check and the count happen apart: N
  calls that pass the check together can all go late, so the count could pass its cap by N, and only admission bounded
  N, to 8 per caller key at ADR 0036's default `caller.calls` (section 7), which a host can raise, and not at all on an
  open host or with `admission: false`. A verb's share of the heap would rest on the host's admission settings and not
  on its own cap. It lost to a hard cap on every handler that has not settled, taken in one synchronous step with its
  check. Cost: the hard cap refuses healthy calls past it, so a host sizes `maxConcurrent` from the verb's rate and
  latency.
- `NATIVE_FULL` ending with "nothing ran", and `clientAnswer` swapping it for its cause when a parent passes it up, as
  it swaps `OPERATOR` for `UNAVAILABLE` (texts.ts:52). It needs a second constant and a branch in `clientAnswer`. The
  cause alone needs neither: admission's refusals already take that shape (admit.ts:190-204), and the passed-up join of
  texts.ts:51-53 applies unchanged. It lost. Cost: a parent that composed the verb reads the cause without the words
  "nothing ran".
- `Retry-After` on the cap's `503`. The core cannot know when a handler that ignores its signal settles, so any value
  would be a guess. It lost to none.
- Concurrent context calls from a native frame, or a queue for `ctx.compose` alone. Concurrent compose calls would run
  several invocations of one tree at once, which rule 3's per-invocation caps rule out. Concurrent `objects` calls would
  race the object import's per-frame state: `Promise.all` over `set` calls would race the bound buffer's byte cap and
  the first-seen versions. They lost to one queue for every context call.
- Reading a handler's outcome as soon as it settles, with calls still pending. A refused write that the handler never
  saw would be lost, and the frame would answer `200`. It lost to reading after the queue drains.
- Requiring a native parent to await each `ctx.compose`, so that the tree runs one invocation at a time as rule 3's
  per-invocation option asks. The core cannot check it: host JavaScript runs as it runs, and the guarantee would rest on
  every host's code. It lost to one uploaded invocation at a time, kept by the queue, which the draft's proviso for
  server-provided verbs asks (P2 l.1494-1497, section 7).
- Edge kinds fixed by the native verb's own kind, as restactd fixes them. A native action could not declare a function
  edge, so it would lose the stale-edge refusal of rule 5 (restact/restactd#1545). It lost to stated kinds.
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
  (restact/restactd#1973). A handler could answer `429` `quota` or `504` `timeout` that the owner quota and the
  deadline never raised, and a client would act on a budget that does not exist. It lost to `unavailable` alone.
- The handler's hint at every depth, whatever the tree wrote. A `503` releases the `Idempotency-Key` claim (ADR 0029
  section 4), so a client that retried on the hint would run every write the tree made again, a double debit for a
  payment. It lost to the tree's write count (section 6).
- No `Retry-After` on any native `503` that reaches the root through a parent, as ADR 0036 section 10 has for a child's
  admission refusal. Where no write started in the tree, a retry repeats nothing the core wrote, and the hint is what
  the handler knows of its backend. It lost to the count. Cost: one counter on the tree, and a native action that ran
  counts as a write whatever it wrote.
- A native action's own `ctx.unavailable` left out of the count, so that its `503` carries the hint while nothing else
  in the tree wrote. The handler may write to the host's state before it raises the `503`, the core cannot see that
  write, and a client's safety on retry would rest on a README rule that every host's code keeps. It lost to counting
  every native action that ran (ruling C3). Cost: a native action whose backend fails before it writes sends no hint.
- A handler's output with no cap. A native child's bytes enter its parent's worker, and ADR 0036 section 12 counts no
  output toward admission because each has its own cap. It lost to `MAX_INPUT`, the cap a composed call's input already
  has.
- `read` defaulting to `public`, the born policy's. A role-restricted native verb would be listed, with its description,
  call graph and owner, to anonymous callers. It lost to `execute`'s value. (2026-12-24, #897: the born policy is now
  `owner`.)
- Handing the handler the core's principal. Its `claims` map is not frozen (core.ts:155-173), so a handler could change
  what a composed child reads. It lost to a copy.
- `ctx.objects.query` resolving to the import's page unconverted, its values in the tagged form. A handler would parse
  each value itself while `get` gives it a JSON value, and could mistake a tag for data. It lost to the page converted
  as `get` converts.
- `query` without `scan` answering the `none` tier's detail, "object access is not available here". The handler's
  other object calls work, so the detail names the wrong cause. It lost to `NATIVE_NO_QUERY`.
- A native frame with no caller tree, its uploaded children calling the driver with none. Each child would join the
  pool's keyless group, outside every key's share, and take the anonymous tenant's slots on workerd. It lost to the
  root's tree on every child (section 7).
- `nested` from the depth, as `optionOf` derives it for a tree of uploaded frames. An uploaded child of a native root
  would be nested in a tree no driver counts: the scheduler would never hold it to its key's cap, and the workerd front
  refuses it `unavailable`. It lost to marking a driver call nested only below an uploaded frame. Cost: the first
  uploaded child below native frames waits on its key's share.
- One token per native root, minted with `crypto.randomUUID()` and shared by each uploaded child that opens a driver
  tree in turn. A token would then open a tree more than once, and the workerd front, which keeps no memory of settled
  tokens, would take a late grandchild of an ended child into the next child's tree (section 7): two uploaded
  invocations of one tree would run at once, for as long as the grandchild has left, against P2 l.1494-1497. On the
  pool the late grandchild's hold on the token would let the next child pass its key's share (scheduler.ts:435-441).
  It lost to a token per driver tree, the call id of the uploaded frame that opens it.
- The native root beginning an executor to take its call id as that one token. It has the same flaw, and an executor
  event would name a frame that makes no driver call. It lost.
- A fresh token for every uploaded child of a native frame, below an uploaded frame too. Marked nested, the child's
  token names no live tree, and the workerd front refuses it `unavailable`. Unmarked, it waits on its key's share while
  its uploaded ancestor holds a place of that share, which at a share of 1 lasts until the deadline. It lost to a new
  token only where no uploaded frame sits above the call.
- One token per native root, with an uploaded child's answer to a native frame held until the child's running compose
  call has settled, so that no late grandchild is left when the next child opens the tree. The front's refusal would
  then rest on the core holding every such answer on every path, and an uploaded frame would answer a native parent by
  a rule it does not follow for an uploaded one. It lost to a token per driver tree, which keeps the front's rule that
  a token opens one tree as written.
- The tenant digest at the first `ctx.compose` call, so a native root that never composes pays nothing. The digest
  would await inside the frame's time, after its deadline was measured, and a failed digest would become a refusal the
  handler could catch and answer past. It lost to the digest before the deadline, only at a root that can run a child.
  Cost: a root that can compose and does not pays one digest per new caller key.
- The identity view computed for a native frame, as for an uploaded one. The handler has the real principal and no
  identity import to read a view through, so the HMAC would be work with no reader. It lost.

## Consequences

- `@restact/core` exports `VerbError` and the types `NativeVerb`, `NativeContext`, `NativeObjects` and
  `NativeQueryPage`, and `CoreOptions` gains `nativeVerbs`. `NativeContext.unavailable`, typed to return a `VerbError`,
  is the only way host code raises a code only the server attests.
- `ObjectsCtx`, and so `VerbsCtx`, carries the registry.
- `texts.ts` gains the fixed texts `NATIVE_UNAVAILABLE`, `NOTHING_WRITTEN`, `NATIVE_FAILED`, `NATIVE_TOO_LARGE`,
  `NATIVE_KEY`, `NATIVE_SHADOW`, `NATIVE_NO_CODE`, `REVOKED`, `NATIVE_FULL` and `NATIVE_NO_QUERY`, and `clientAnswer`
  reads the tree's write count.
- ADR 0009's single invocation path gains a branch at the driver call. ADR 0010's compose import serves a native parent
  and carries a handler's retry hint, and its `Place` carries the tree's write count. ADR 0021's resolution reads a
  second source, and ADR 0027's cascade refuses at a native anchor. Each gets an amendment line (section "Slices").
- ADR 0023, ADR 0026, ADR 0029 and ADR 0036 get these amendment lines, which docs-keeper adds under each record's
  status (section "Slices"):
  - ADR 0023: "Amended by ADR 0040 (2026-12-13), for #530: section 5. A native function's `503` `unavailable`, raised
    through `ctx.unavailable`, is not a "nothing ran" answer and still carries the handler's `Retry-After`, at the root
    and when a parent passes it up, while no write has started in the tree; its detail ends with `NOTHING_WRITTEN`.
    Ruling 31's `retryAfterMs` is no longer the only source of the seconds. A native action's `503` carries none. Ruling
    33's token changes (Nathan Byrd approved it on 2026-12-13): the core mints a token once per driver tree, not once
    per root call. A driver root opens one, and so does an uploaded frame whose ancestors are all native verbs, with its
    own call id as token and the root's tenant. One request can open several in turn, and no token opens two. A native
    root that can compose derives the tenant and mints no token. The `nested` flag changes with it: a driver call is
    `nested` only below an uploaded frame of its tree (ADR 0040 section 7)."
  - ADR 0026: "Amended by ADR 0040 (2026-12-13), for #530: section 3. A root frame on the front is the call that opens a
    driver tree, which below native verbs is not the request's root: an uploaded frame whose ancestors are all native
    verbs opens a tree with its own call id as token and the request root's tenant, so a native verb that composes
    uploaded verbs in turn opens one tree per child. No token opens two trees, so a nested frame whose token names no
    live tree is still a late frame of an ended tree, answered `unavailable` (ADR 0040 section 7)."
  - ADR 0029: "Amended by ADR 0040 (2026-12-13), for #530: sections 3 and 5. A native verb's `maxConcurrent` check
    follows the claim, immediately before the handler is called; its `503` runs nothing and releases the claim by
    section 4. A native verb's handler can run past its frame's end and past the lease, so "no frame of the request runs
    past it" holds for the core's frames and not for host code. The core README tells handler authors to make host
    writes idempotent across runs of one request that overlap (ADR 0040 section 12, item 10)."
  - ADR 0036: "Amended by ADR 0040 (2026-12-13), for #530: sections 5, 10 and 14. A native function's `ctx.unavailable`
    that a parent passes up keeps its `Retry-After`, with the detail `NOTHING_WRITTEN`, while the tree-wide write count
    is 0 (ADR 0040 section 6). Admission's own refusals of a child are passed up as written. Under R8 admission no
    longer follows every refusal that runs nothing, and a refused request can hold a claim: a native verb's
    `maxConcurrent` `503` comes after admission and the `Idempotency-Key` claim, and releases the claim (ADR 0040
    section 5)."
- No feature token, no discovery member and no conformance cell change. A core with no native verb answers byte for byte
  as before.
- A native verb's code is not stopped at its limit, has no memory or compute limit and can run beside a verb it
  composed, as the draft allows a server-provided verb (P2 l.1485-1501). The core README says so, and names the limits
  the core enforces (section "Server-provided verbs in the draft").

## Follow-ups

Out of scope here, each filed as a restact/restact-js issue and linked from #530:

- A native HTTP verb (ADR 0011): [#541](https://github.com/restact/restact-js/issues/541).
- A native verb as an accessor or a lifecycle hook: [#542](https://github.com/restact/restact-js/issues/542).
- Native verbs under `verb-history`, if that feature is ever advertised:
  [#543](https://github.com/restact/restact-js/issues/543).

## Tests

Black-box tests drive both adapters through one suite, `packages/core/test/nativeHttp.suite.ts`, run from
`packages/hono/test/native.test.ts` and `packages/express/test/native.test.ts`, as the write-scope suite is. Unit tests
are `packages/core/test/native*.test.ts`. Every test is written first and fails before its slice's implementation.

Slice 1, construction (`nativeOption.test.ts`):

- `createCore` throws a `TypeError` that names the index and member for: an option that is not an array; an entry that
  is not a plain object; an unknown member (`handlr`); a route the deploy refuses (an accessor name, an empty segment, a
  path over `maxPathBytes`); two entries with one route after normalization (`a/:x` and `a:x`); a missing or unknown
  `kind`; a missing or empty `owner`; a missing `policy.execute`; a `policy.write`; an unknown or `readers:` matcher; an
  illegal `produces`; an action whose `produces` is `application/vnd.restact.ui+json` or
  `Application/VND.restact.UI+json; charset=utf-8`; a `wallMs` of `0`, `1.5` or `"100"`; 257 `calls`; a `calls` route
  holding `{id}` or `*`; a repeated `calls` route; a function with an `action` edge; an unknown `shadow`; a
  `maxConcurrent` of `0`, `-1`, `1.5`, `4097` or `"64"`; a `handler` that is not a function.
- A function whose `produces` is the UI media type constructs.
- A member getter that answers differently on a second read does not change the registered verb.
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
- Under pairwise identity with disclosure off, a native action whose `owner` is the caller's subject:
  `ctx.objects.setSubject` rejects `403` `forbidden` and the store sees no write, while the caller's own uploaded
  action, called the same way, writes the subject.
- Under pairwise identity with disclosure off, through `core.invoke`: a counting `crypto.subtle.sign` sees no call for a
  native function, and one for an uploaded function called the same way. With a `crypto.subtle.digest` that rejects, a
  native function with no `calls` answers `200`: it computes no tenant digest.

Slice 1, the deadline and the cap (`nativeDeadline.test.ts`, with short walls):

- A handler that never settles, with `wallMs: 200`, is answered `504` `timeout` no earlier than 200 ms and within 450 ms
  of the call (a tolerance of 250 ms), and the caller's admission slot is free afterwards (a second call at a per-caller
  limit of 1 is admitted).
- A handler that resolves after its wall: `504`, and the late bytes reach no response and no idempotency record.
- A handler that rejects after its wall: `504`, and no unhandled rejection is reported.
- `ctx.signal` aborts at the wall, and when the request deadline passes; the request deadline's `504` carries its fixed
  detail.
- No test isolates step 13's `dl.expired()` check, because no call reaches it with an aborted request signal through the
  core's API: the last `await` before it either watches that signal (`dl.gate`, `readBytes` at objects.ts:470-479) or
  is already settled, so the request's timer cannot fire between it and the check. The live-signal case of the
  invocation tests covers what the check protects.
- After the `504`, `ctx.objects.set` and `ctx.objects.get` reject and a counting store sees no call, `ctx.compose`
  rejects and runs no child, and `ctx.log` delivers nothing.
- A `set` on the bound object by a handler that then hangs stores nothing.
- With `maxConcurrent: 2` and two calls whose handlers hang, ignoring their signal: a third call answers `503`
  `unavailable` with `NATIVE_FULL` joined to `NOTHING_RAN`, no `Retry-After` and `restact_verb`, both while the two
  handlers run and after their frames answered `504`. Its handler is not called, and its admission slot is released
  when it is answered. Another native verb is unaffected.
- The cap check, which the tests below end with: at `maxConcurrent: 2`, two calls whose handlers hang are both called,
  and a third answers `503` with `NATIVE_FULL`. A place that was not given back fails the first part. A place given
  back twice leaves the count below the number of unsettled handlers and fails the second.
- Each release path, run once at `maxConcurrent: 2` and followed by the cap check once its handler has settled: a
  handler that returns a `Uint8Array` synchronously (`200`); one that throws synchronously (`500` `NATIVE_FAILED`);
  one that resolves while its frame runs; one that rejects while its frame runs (`500` `NATIVE_FAILED`); one that
  resolves after its frame's `504`; and one that rejects after its frame's `504`, checked after the rejection.
- A call refused at the cap gives nothing back. With two hanging handlers and a third call refused, a fourth call is
  refused too; once one handler settles, exactly one more call's handler is called and the next is refused.
- Five calls started in one tick through `core.invoke`, with `maxConcurrent: 2` and handlers that hang: a counter the
  handlers raise on entry reads 2, and three calls answer `503` with `NATIVE_FULL`.
- With `maxConcurrent: 1`, a call refused before its handler is called takes no place: admission's `429` (the caller's
  one slot at `caller.calls: 1` held by a call to another verb), a chunked body over 12 MiB (`413`), and an
  `Idempotency-Key` that a stub ledger answers `in-flight` (`409`). After each, one call whose handler hangs is
  called and the next is refused.
- With `admission: false` and no `maxConcurrent`, 64 calls whose handlers hang are all called, and a 65th is refused.
  The same holds while 64 `POST`s whose chunked bodies sent one chunk and stalled are still being read, and none of
  their handlers has been called.
- A signed-in `POST` with an `Idempotency-Key` refused at the cap releases its claim before it is answered: the same
  key sent right after the `503`, while the verb is still full, answers `503` with `NATIVE_FULL`, not `409`, and sent
  again once a place is free, it runs the handler and answers `200`.
- The count is per entry. With `maxConcurrent: 2` on `users/{id}:rank` and hanging handlers on `users/alice:rank`
  and `users/bob:rank`, a call on `users/carol:rank` answers `503` with `NATIVE_FULL`.
- A handler that settles when its signal aborts: 20 calls in sequence at `maxConcurrent: 1`, each answered `504`, and
  none is refused.

Slice 1, outcomes (`nativeSettle.test.ts`):

- A `Uint8Array` and a subclass of it: `200` with those bytes; changing the returned array after it resolved does not
  change the body.
- A `Uint8Array` of exactly `MAX_INPUT` bytes: `200`. One byte longer: `500` `internal` with `NATIVE_TOO_LARGE`, and a
  `set` the handler made first stores nothing.
- A string, `null`, an `ArrayBuffer` and a number: `500` `internal` with `NATIVE_FAILED`.
- `VerbError("conflict", "m")`: `409` `conflict` with detail `m`. `VerbError("out-of-stock", "m")`: `422`
  `out-of-stock`. `VerbError("quota", "m")`, `VerbError("timeout", "m")` and `VerbError("unavailable", "m")`: `422`
  `invalid-input` naming the code, with no `Retry-After`. `VerbError("Bad Code", "m")`: `422` `invalid-input`.
- `throw new Error("SELECT secret FROM t")`, a synchronous throw, `throw "x"` and `throw undefined`: `500` `internal`
  with `NATIVE_FAILED`, and the text is in neither the body nor the log sink.
- A `ctx.objects` refusal (a property ACL's `forbidden`) rethrown unchanged gets its recorded answer. The same code
  rebuilt as a new `VerbError` gets the object import's ended-frame answer, the ACL's `403` `forbidden`, which outranks
  the handler's outcome (section 6, ADR 0018 section 9).
- A failed `ctx.objects.get` (the store throws) that the handler catches before returning bytes: `503`.
- `throw ctx.unavailable(5)` through `core.invoke` from a native function:
  `{ ok: false, status: 503, code: "unavailable" }` with `NATIVE_UNAVAILABLE` and `NOTHING_WRITTEN` in `detail`. From a
  native action that set its bound object first: `NATIVE_UNAVAILABLE` and `MAY_HAVE_WRITTEN` in `detail`, and the `set`
  stores nothing.
- `ctx.unavailable(0)`, `(31)`, `(1.5)`, `(-1)`, `(NaN)`, `(Infinity)`, `("5")` and `(null)` each throw a `TypeError` at
  the call; a handler that lets it propagate is `500` `internal` with `NATIVE_FAILED`.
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
- `Promise.all` over three `setAt` calls to other paths: a store that records overlapping `putObject` calls sees none,
  and the calls arrive in the order they were made.
- `Promise.all` over two `set` calls on the bound object, each under the store's `maxBytes` and together over it: the
  second in call order rejects `413` `object-too-large`; a handler that catches it and returns bytes answers `200`, and
  only the first value is stored.
- A native action that calls `ctx.objects.setAt` on a path the caller may read but not write, does not await it, and
  returns bytes: `403` `forbidden`, not `200`, nothing is stored, and no unhandled rejection is reported.
- A handler that returns while a `setAt` is queued and then calls `ctx.objects.get` from a timer without awaiting it:
  the `get` rejects with `REVOKED`, the store sees no read for it, the queued `setAt` still runs, and no unhandled
  rejection is reported.
- `ctx.objects.query` over three readable objects under one prefix, each with a numeric `rank` and a string `title`,
  ordered by `rank` with a limit of 2: two rows whose `properties` values equal what `ctx.objects.getAt` returns for
  each (a number as a number, a string as text), whose `orderValue` is the row's `rank` as a number, and a `cursor`
  that, passed back unchanged, reads the third row and no cursor. With no order-by, each `orderValue` is the row's
  path as text; ordered by a property one row lacks, that row's `orderValue` is `""`.
- On an ObjectStore without `scan`: with write methods, `query` rejects `501` `unsupported-feature` with
  `NATIVE_NO_QUERY`; without them (the read tier), it resolves to a page with no rows and no cursor.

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
- A native function that throws `ctx.unavailable(5)`: `503` `unavailable`, `Retry-After: 5`, `restact_verb`, and the
  detail `NATIVE_UNAVAILABLE` joined to `NOTHING_WRITTEN`. `ctx.unavailable()` gives `Retry-After: 1`.
- A native action that throws `ctx.unavailable(5)`: `503` `unavailable`, `restact_verb`, the detail `NATIVE_UNAVAILABLE`
  joined to `MAY_HAVE_WRITTEN`, and no `Retry-After`, whether it wrote nothing first, set its bound object (nothing is
  stored), called `setAt` on another path, or had its `setAtIf` answered as a version conflict. Under an
  `Idempotency-Key` the claim is released, and a retry runs the handler again.
- A native function whose handler throws `VerbError("quota", "m")` or `VerbError("timeout", "m")`: `422` `invalid-input`
  naming the code, with no `Retry-After`. One whose `ctx.unavailable(31)` call throws: `500`, with no `Retry-After`.
- For `403`, `404`, `405`, `409`, `422` and `504`, a native verb's problem document equals, byte for byte, the one a
  script with the same route and declarations gives for the same outcome.

Slice 1, runtimes (the smoke): on Deno, Bun and workerd, a core with the in-process runner, `trustedVerbs: true`, a
VerbStore with no write methods and two native functions answers `GET` with the first one's bytes, and answers the
second one, whose promise never settles, `504`.

Slice 2, composition (`nativeCompose.test.ts`, on the pool and on a stub driver):

- An uploaded action with `calls=feed:candidates` composes a native function. The child runs as the root's principal,
  with the parent's input bytes, and its output reaches the parent.
- The same call without the edge: `403` `not-declared`, and the handler is not called.
- A native function with a `function` edge to a route that resolves to an action: `403` `forbidden-side-effect`, and the
  child does not run.
- A native action composes an uploaded action over an `action` edge; over a `function` edge the same target is `403`
  `forbidden-side-effect`.
- A native verb that composes itself, and a chain of nine: `508` `composition-cycle`.
- Seventeen `ctx.compose` calls made together with `Promise.all`: sixteen children run, each child's runner call
  starting after the previous child settled, and the seventeenth rejects `508`.
- A native parent that returns bytes without awaiting its `ctx.compose`: the frame answers only after the child has
  answered, and when the call is refused, the parent's answer is that refusal.
- A native child that hangs: the parent sees `504` `timeout` at the child's limit and can still return its own bytes.
- A native child that hangs while its `ctx.compose` call to an uploaded function is running, on a stub driver that
  settles that call 50 ms after its deadline: the uploaded parent's compose call is answered `504` after that settle,
  not at the native child's end. A native child whose running context call is a `ctx.objects.get` that the store never
  answers: its parent is answered `504` at the child's end.
- A native parent's child is given a deadline no later than the native frame's end.
- A native child at its cap: its parent sees `503` `unavailable` with `NATIVE_FULL` alone, and a root that passes it up
  answers `503` with `NATIVE_FULL` joined to `MAY_HAVE_WRITTEN` and no `Retry-After`. The refused child gives
  nothing back: once the hanging handlers settle, slice 1's cap check on the child's verb passes.
- A native child whose handler hangs past its `504` and then rejects: once it has rejected, slice 1's cap check on the
  child's verb passes. No refusal sits between a frame's take and its handler call (section 5), so every child that
  takes a place calls its handler; no path refuses a child after its take, so none is tested.
- Under disclosure, a native parent that clears `ctx.principal.claims` and then composes an uploaded function that
  returns `claim("email")`: the child returns the provider's value.
- Under pairwise identity, an uploaded action the caller owns, composed by a native action the caller owns, and the same
  composed by a native action the platform owns: its `setSubject` is refused `403` `forbidden`. So is that of an
  uploaded action the caller owns, composed by another the caller owns, below a native root.
- In process (`preempts: false`), and on a stub driver with `preempts: true` and `composes: false`, as the pool on Deno
  and Bun reports: a registration with `calls` constructs, every `ctx.compose` call rejects `501` `unsupported-feature`,
  the declared edge included, discovery shows the `callGraph`, and `interfaces` lists no compose.
- An uploaded action deployed with an edge to a native function records `kind: "function"`; an uploaded function with an
  edge to a native action is `400` `invalid-call-graph`.
- An uploaded action composes a native function that throws `ctx.unavailable(7)`, and nothing in the tree writes. The
  parent sees code `unavailable` with `NATIVE_UNAVAILABLE`; returning that pair, the root answers `503` `unavailable`
  with `Retry-After: 7` and `NOTHING_WRITTEN`.
- An uploaded action that calls `setAt` on another path, which is not held, so its store write starts and the tree's
  count is 1 (a `setAt` on the bound path is held, objectImport.ts:629, and leaves the count at 0), and then passes up
  its native function child's `ctx.unavailable(7)`: `MAY_HAVE_WRITTEN` and no `Retry-After`.
- An uploaded action whose `setAtIf` meets a stub store whose `putObject` answers `false`, a version conflict, on every
  attempt, so the `setAtIf` is refused `409` `conflict` and the tree's count returns to 0 (objectImport.ts:676, 681,
  382), and which then passes up its native function child's `ctx.unavailable(7)`: `Retry-After: 7` and
  `NOTHING_WRITTEN`.
- An uploaded action that passes up its native action child's `ctx.unavailable(7)`, with no other write in the tree:
  `MAY_HAVE_WRITTEN` and no `Retry-After`.
- An uploaded action whose native action child returned bytes, or whose uploaded action child committed a write, and
  which then passes up a later native function child's `ctx.unavailable(7)`: `MAY_HAVE_WRITTEN` and no `Retry-After`.
- An uploaded action that returns code `unavailable` with the fixed cause when no child raised it: `422` `invalid-input`
  naming the code, with no `Retry-After`.
- A native function parent that rethrows the `ctx.compose` rejection from a native function child's `ctx.unavailable(7)`
  unchanged, with no write in the tree: `503` with `Retry-After: 7`. A native action parent that does the same: `503`
  with `MAY_HAVE_WRITTEN` and no `Retry-After`. An uploaded parent whose two native function children raise
  `ctx.unavailable(3)` and then `ctx.unavailable(9)`, and which passes the refusal up: `Retry-After: 9`.
- A native child that throws `VerbError("quota", "m")` or `VerbError("timeout", "m")`: its parent sees `422`
  `invalid-input` naming the code, and a root it passes that up to answers `422`, with no `Retry-After`.
- An uploaded function that composes an uploaded function that composes a native function throwing
  `ctx.unavailable(7)`, each parent returning the pair unchanged, with no write in the tree: `503` with
  `Retry-After: 7` and `NOTHING_WRITTEN`. The same with a native function in the middle that rethrows the
  `ctx.compose` rejection: `Retry-After: 7`. Each fails if a child's answer drops the hint.
- On a stub driver that records each call's `tree`, signed in as `alice` on a server with authentication: a native
  root with an edge composes an uploaded function, whose call carries `{ token, tenant, nested: false }`. The token
  passes the runner's tree parser and equals the call's `correlationId`, the child's own call id; the tenant equals
  `tenantOf(true, "alice")`, and a second request carries another token. The anonymous principal gives the tenant
  `anon`; a core with no principal provider gives a token and no tenant.
- A native root that composes two uploaded functions in sequence: each call carries its own `correlationId` as token,
  the two tokens differ, both carry the root's tenant and `nested: false`, and the second starts after the first has
  settled. It fails if the second call reuses the first one's token.
- A native root, a native child and an uploaded grandchild: the grandchild's call carries its own `correlationId` as
  token, the root's tenant and `nested: false`. An uploaded root, a native child and an uploaded grandchild: the
  grandchild's call carries the root's tree, whose token is the root's call id, with `nested: true`. A native root,
  an uploaded child and an uploaded grandchild: the grandchild's call carries the child's token with `nested: true`.
- A native root whose tenant digest fails, through a `crypto.subtle.digest` that rejects and a subject new to the memo:
  with an edge, `500` `internal`, its handler is not called, and the cap check passes afterwards. With no `calls`,
  and on a stub driver that reports `composes: false`, the handler runs and answers `200`.
- On a stub driver that applies the workerd front's tree rule (front.ts:547-552): a native root that composes two
  uploaded functions in sequence gets both children's bytes, and each child is admitted under the root caller's tenant.
  The stub also remembers every token that opened a tree and fails the test if one opens a second.
- A late grandchild, on the same stub, which records each call's `tree`: a native root composes uploaded C1 and then,
  once C1 has answered, uploaded C2. The stub starts C1's compose call to uploaded GC1 without awaiting it and answers
  C1 `unavailable` at once, as a lost session does; a store wrapper holds GC1's record read on a gate that the test
  opens once C2's call has reached the stub. GC1's call carries C1's token with `nested: true`, and C2's carries
  another token. The stub holds C2 open until GC1 is answered, answers GC1 `unavailable` with nothing run, and C2's
  bytes reach the root. It fails if C2 reuses C1's token, since GC1 would then join C2's live tree.
- The same late grandchild on the Node pool, at `size: 2` and `maxRunningPerKey: 1` with a principal provider and
  `wallMs: 300` on every verb except C2's, which is 3000: a driver wrapper answers C1 `unavailable` as above, giving GC1 a
  `remainingMs` of 2,000, passes every other call to the pool, and passes C2's on only once GC1's has reached the pool.
  GC1 spins until its wall ends it, holding an executor under C1's token. C2, a function that returns at once, settles
  only after GC1 has: its token is not GC1's, so it waits for the key's one place. The pool's job timer starts at
  submit (ADR 0023), so a queued call spends its wall while it waits, and C2's wall of 3000 outlasts GC1's spin. The test
  proves who runs first, not what a waiting call is given. It fails if C2 settles first, as it would if it carried C1's
  token. Safety: four pool calls, the pool's wall ends the spin, and the test has a 10 s timeout.
- No self-deadlock on the Node pool at `size: 2` and `maxRunningPerKey: 1` with a principal provider and
  `wallMs: 300` on every verb: an uploaded root that composes a native function that composes an uploaded function
  answers `200`, its grandchild nested in the root's tree and never waiting on the place the root holds; a native root
  that composes two uploaded functions in sequence answers `200`. Safety: four pool calls in all, each ends by its
  wall at the latest, and the test has a 10 s timeout.
- The late grandchild on the workerd driver, written now and skipped until ADR 0026's gate opens (`GATE_OPEN` is
  `false`): C1's session is lost while GC1's record read is held, the front answers GC1 `unavailable` with nothing run,
  and C2's bytes reach the root.
- On the Node pool at `size: 2` with a principal provider, admission on and `wallMs: 300` on the spinning verb: caller A
  starts a native root that composes an uploaded function that spins until its wall ends it. The test waits until that
  child has reached the pool and taken a worker, then A starts a second native root that composes a function that
  returns `qa` with a wall of 3000, and, once that child has reached the pool, caller B calls a plain uploaded
  function. B's call finishes while A's first child still spins, and the queued `qa` child finishes only after the
  spin: A's two roots share the one place, and the queued child's job timer runs from submit (ADR 0023), so its wall
  outlasts the spin's. Safety: six pool calls in all, warm-up
  calls included, the pool's wall ends the spin, and the test has a 10 s timeout.
- `ctx.compose` with an input that is not bytes: a string, a plain object with a `length`, and an array of numbers. Each
  call rejects with a `TypeError` before it takes its turn, and the child's handler is not called.
- `ctx.compose` with a `Uint8Array` subclass whose `length` getter reports 0 over a buffer of 12 MiB plus one byte. The
  cap reads the real byte length, the call rejects `payload-too-large` with the fixed input-size text, and the child's
  handler is not called.
- `ctx.compose` with a detached buffer, or a subclass whose `byteOffset` or `buffer` getter lies or throws: the call
  returns a rejected promise, never a synchronous throw, and the child's handler is not called.

Slice 2, discovery and properties (`nativeDiscovery.test.ts`, and the MCP cases in `nativeMcp.test.ts`):

- A native verb, and a script deployed on another core with the same route, kind, `produces`, `description`, `wall_ms`,
  `calls`, owner and policy, give equal discovery entries and equal `meta`, apart from `ownedByCaller` when the caller
  is the owner.
- `wallMs: 60000`: the discovery entry and `meta` show `capabilities.maxDurationSeconds: 30`.
- A native function that produces the UI media type is listed with `role: "view"`.
- A stored header at a native key is not listed. A native verb with `execute: "owner"` and no `read` is listed to its
  owner subject and to no one else, and its `GET …:verb/policy` shows `read` equal to `execute`.
- `GET …:verb/policy` shows `write: []`. `GET …:verb/code` is `404` with `NATIVE_NO_CODE` to a caller who may read the
  verb and `403` to one who may not.
- A core with `nativeVerbs: []` serves the same discovery document, byte for byte, as a core without the option.
- MCP `list_verbs` lists the native verb, `invoke_verb` runs it, and its refusal is a tool error tagged as HTTP's is.

Slice 2, writes, shadowing and the cascade (`nativeHttp.suite.ts`, and `nativeDataPlane.test.ts` for the store-call
counts):

- `POST /act/modules?verb=<key>`, `PUT …/code`, `DELETE …/code` and `PUT …/policy` at a native key: `403` `forbidden`
  with `NATIVE_KEY` signed in, the operator at root scope included; `401` anonymous on a server with authentication; the
  VerbStore sees no `get`, `put` or `delete`; and a body over the cap is still answered `403`, unread.
- At a root-scope native key, a signed-in caller who is not the operator gets the root-scope rule's `403` detail, not
  the native one.
- With `shadow: "deny"` on `users/{id}/timeline:rank`: a deploy at `users/alice/timeline:rank` is `403` with
  `NATIVE_SHADOW`, at `users/{id}/timeline/x:rank` `403`, at `users/{id}:rank` admitted, and at
  `posts/{id}/timeline:rank` admitted; `PUT …/code` answers the same; a stored shadow that predates the registration can
  be deleted, and its replacement is refused.
- With `shadow: "allow"`, under strict binding: the owner of `users/alice/timeline` deploys `users/alice/timeline:rank`
  (`201`); `GET users/alice/timeline:rank` runs the script and `GET users/bob/timeline:rank` the native default; a
  caller who does not own the anchor is refused by binding as today.
- Under strict binding, `DELETE /act/feed` with a native verb anchored at `feed` is `403` to a reader and `404` to a
  non-reader, and nothing is removed. A caller whom the object's own rule lets delete it but not read it gets `404` from
  the cascade, so the refusal does not confirm the object exists. With no native verb anchored there, the cascade is
  unchanged.

## Slices

Two implementer dispatches of about 150 turns each, on one branch, merged as one PR. Slice 1 alone would accept deploys
at native keys and shadowing uploads, which section 10's default refuses, so the option ships with slice 2. Each slice
starts with test-engineer writing its tests above, failing.

1. Registration, resolution, the invoke branch, the context's queue, the deadline, the `maxConcurrent` cap and outcomes
   with the output cap: sections 1 to 6, `ctx.unavailable` at a root with the tree's write count (ruling C3), and the
   own chain of section 12. Files: `packages/core/src/native.ts` (new: the option check, the registry and its path
   matching, the native record, the context and its queue, the query page converted as `get` converts, `VerbError`,
   each entry's count of unsettled handlers, the write count a native action adds, the call and its race),
   `packages/core/src/types.ts`, `packages/core/src/core.ts`, `packages/core/src/invoke.ts` (`resolve`, `frameBody`
   with no identity view and no tenant digest for a native frame, the write count on `Place`),
   `packages/core/src/objectImport.ts` (`put` feeding the tree's count), `packages/core/src/settle.ts` (the retry hint
   on a recorded refusal), `packages/core/src/texts.ts` (the fixed texts section "Consequences" names, and
   `clientAnswer` sending a recorded hint while the tree's count is 0), `packages/core/src/index.ts`, and
   `packages/core/src/objects.ts` for the context field. In this slice `ctx.compose` rejects `501` `unsupported-feature`
   everywhere, after its turn in the queue. Tests: the slice 1 lists, and the runtime smoke.
2. Composition, discovery and MCP, writes at a native key, shadowing and the strict cascade: sections 7 to 11, a
   handler's `503` passed up through a composed call (section 6), and a child frame's `504` held until its running
   `ctx.compose` call settles (section 7), and the own chain and caller tree of a native frame's children (section 7).
   Files: `packages/core/src/invoke.ts` (`composeImport` for a native parent, the tenant a native root derives, the
   driver tree an uploaded frame with only native frames above it opens with its own call id, the `nested` mark on
   `Place`, and the hint a child's answer carries to its parent's record), `packages/core/src/callTree.ts`
   (`optionOf` reading the place's mark), the comment at `packages/runner/src/workerd/front.ts:422-423` (a frame is
   nested only below an uploaded frame of its driver tree, and no token opens two trees),
   `packages/core/src/native.ts`, `packages/core/src/verbs.ts`
   (`verbEntries`, `read`, `modules`, `verbPath`, `register`, the `calls` kind lookup at verbs.ts:1219-1220),
   `packages/core/src/verbList.ts` (native headers merged into a listing), `packages/core/src/objects.ts`
   (`anchoredVerbs`), and the "Native verbs" section of `packages/core/README.md` (section 12, and the server-provided
   verbs and limits that section "Server-provided verbs in the draft" lists). Tests: the slice 2 lists.

Then code-reviewer, then docs-keeper: amendment lines in ADRs 0009, 0010, 0021, 0023, 0026, 0027, 0029 and 0036, those
in 0023, 0026, 0029 and 0036 as section "Consequences" words them.

## Amendment, 2026-12-24: the late grandchild runs on the workerd driver

For [#843](https://github.com/restact/restact-js/issues/843). ADR 0026's gate is open, so the late-grandchild test that the Tests section describes as
skipped now runs, against the real workerd front.
