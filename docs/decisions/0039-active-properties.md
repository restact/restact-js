# 0039. Active properties

[Decision records](README.md) · [Accessor names](../../packages/core/README.md#accessor-names)

Status: Accepted, 2026-12-05, for #532. It amends ADR 0011 section 9 and its accessor notes, ADR 0029 section 2 and
ADR 0035 section 4 (listed under Consequences). Nathan Byrd ruled the recommended option for each choice under
"Choices for a maintainer" on 2026-12-05. It raises no spec escalation.
Amended 2026-12-05, for #532, and 2026-12-22, for #785: section 2, a code write that creates an accessor.
Amended 2026-12-06, for #532: section 5, a `GET` or `HEAD` accessor takes `?input=` only; and the known reds under
Consequences.
Amended 2026-12-24, for #896: section 2, `kind` has no default.
Amended 2026-12-25, for #689: section 5, the query parameters of a dispatched request.
Amended 2026-12-26, for #689: section 5, an HTTP verb accessor takes the parameters it declares.
Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): sections 4 and 6 have no rule for a secrets mount, and the
draft's rule that such a path is never dispatched, cited under Context, is gone. A request on `/secrets` is on no object route,
so it is never a candidate ([ADR 0030](0030-secrets-mount.md)).

References: #532, #503 (ADR 0038, an accessor that runs as its owner), #530 (ADR 0040, native verbs, proposed), #533
(lifecycle hooks, the other reserved names), #463 (the pin bump that brings OPT/WSCOPE-PATCH), #312 (a strict-binding
conformance run), #404 (the PUT oracle), restact/restact#92 (open: an accessor's `execute` policy is not a read
boundary), the restactd lessons restact/restactd#576 (preconditions on accessor writes), restact/restactd#577 and
restact/restactd#1173 (one Allow for OPTIONS, HEAD and 405), restact/restactd#282 (an accessor bound above another
principal's objects), restact/restactd#1323 (no read-before-write oracle) and restact/restactd#417 (which account
pays), restactd's ADR-0012, ADR-0037 and ADR-0149 (references only), ADR 0005 (data plane), ADR 0009 (invocation), ADR
0010 (composition), ADR 0011 (HTTP verbs), ADR 0017 (MCP facet), ADR 0027 (object binding), ADR 0029 (request ledger),
ADR 0030 (secrets mount), ADR 0032 (webhook verification), ADR 0035 (write scope), ADR 0036 (admission).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md, "O l." draft-byrd-restact-objects-00.md and "H l."
draft-byrd-restact-http-verbs-00.md, all at restact/restact 1caf594. Code references are to main at 2088fb1e.

## Context

An object's data is served from storage (P l.734-770). The OPTIONAL Active Properties section of the objects draft
(O l.1000-1065) lets code serve it instead: a verb named `get`, `list`, `create`, `update`, `set` or `delete`, an
accessor, answers a data-plane request on the object it is bound to, and its `execute` policy governs that method
(E7, P l.425-428, O l.161-162). restact-js reserves the six names and refuses them at deploy (`path.ts:99-121`), and
serves every bare-path request from storage. #532 asks for the feature before the public release.

The MUSTs this record implements:

- The six names are reserved as accessors (O l.1006-1008, P l.702-711). `get` and `list` are functions, the other four
  actions, and a server rejects an accessor deployed with the other kind (O l.1015-1018).
- A dispatched request maps its method to the first defined accessor of its row: `GET` to `get` then `list`, `PUT` to
  `update`, `PATCH` to `set` then `update`, `POST` to `create`, `DELETE` to `delete` (O l.1018-1028). Dispatching
  `set` and `list` is the `set-list-accessors` token (O l.1030-1033).
- The accessor's result and errors are the response (O l.1033).
- A data method that an action accessor serves, carrying `If-Match` or `If-None-Match`, is `400` `invalid-input`, and
  the accessor does not run. A `get` or `list` accessor evaluates a precondition against its output tag (O l.1033-1037,
  P l.1968-1972).
- The dispatched verb's own `execute` policy governs the request (O l.1037-1040, O l.1059-1061).
- Accessors resolve up the inheritance chain (O l.1040-1042).
- A server that dispatches advertises `bare-path-accessor-dispatch` and `service.accessorDispatch: true` while
  dispatch is enabled (O l.1045-1050).
- With dispatch enabled and no accessor defined, the stored representation is served unchanged (O l.1050-1051). A
  secrets-mount path is never dispatched (O l.1051-1052). A bare-path request is never `verb-not-deployed`, and an
  explicit `GET /x:get` is an ordinary invocation (O l.1052-1054).
- The body reaches the accessor as it arrived, `null` members included (O l.1063-1065).
- A function request that carries both `?input=` and content is `400`, accessors included (P l.795-805).
- `path()` in a dispatched frame is the requested object (O l.520-523).
- An HTTP verb may be an accessor. Dispatched, it sees the synthetic request with the request's own method, and its
  statuses are those its name allows (H l.699-702, H l.450-452). A redirect grant on an accessor name is `400` naming
  `redirects` (H l.353-360).
- A verify-gated verb is refused at accessor dispatch, `403` (H l.1049-1053).
- The request's own `PUT`, `PATCH` or `DELETE` is a write on the object's path for the write scope (P l.1807-1808).

The security considerations name the risk: under `implicit` binding any principal can bind an accessor above another
principal's objects and answer their requests (P l.2548-2556, O l.1304-1311), and an accessor at root scope answers
every data-plane request no more specific accessor serves, with each caller's authority (P l.2557-2562).

## Decision

### 1. The host option and the default

`createCore({ ..., accessors: true })` turns the feature on. Absent or `false` is the default, and then nothing
changes: the six names stay reserved at deploy, in `calls` and as compose targets; no token or `service` member is
advertised; every bare-path request is served from storage. A stored record at an accessor name, written by another
writer, is never dispatched.

With it on, the core advertises `active-properties`, `set-list-accessors` and `bare-path-accessor-dispatch`, and
`service.accessorDispatch: true`. One switch covers all three (choice 1). `set-list-accessors` costs nothing beyond the
method table. `active-properties` without dispatch is allowed (O l.1045-1047), but it serves only explicit
invocations, which any verb name serves already.

Dispatch is off by default because it widens authority. A client that sends a bare `PUT` of a document names no code,
and with dispatch the code of whoever's accessor resolves for the path runs with the client's authority and receives
its body (P l.2557-2562).

Implicit binding with authentication (restact/restactd#282). With the option on, a configured principal provider and
a binding that resolves to `implicit` (ADR 0027 section 1), construction throws unless the host names the opt-out:
`accessors: { implicitBinding: "allow" }`. The error says which option to set. Under `strict` binding a binding needs
ownership of the bound object and the ancestor-creation guard keeps a principal from creating an ancestor above
another's objects (O l.273-290). Without authentication every caller is the anonymous principal and no caller lends
another any authority. ADR 0027's warning on an explicit `implicit` stays (choice 2).

The option is `accessors?: boolean | { implicitBinding: "allow" }`, and the object form means on. Any other value
throws at construction.

### 2. Deploy surface

With the option on:

- `parseRoute` (`path.ts:121`) accepts the six accessor names and still refuses hook names (`on` and an uppercase
  letter, #533). Deploy's `verb`, `calls` and `concreteRoute` share it, so an accessor can be deployed, declared as an
  edge and composed (O l.1009-1013).
- The kind the deployment states must match the name (amended 2026-12-24, for #896: every upload states one). `get` or
  `list` as an action, or `create`, `update`, `set` or `delete` as a function, is `400` `invalid-input` naming `kind`, with the detail "accessor NAME must be a function" or "... an action", deploying
  nothing (O l.1015-1018). The check sits with the other parameter checks, before any store read, so OPT/ACCESSOR-KIND
  gets its `400` before a binding `409` could arise.
- HTTP verbs: a redirect grant on an accessor name stays `400` naming `redirects` (`verbs.ts:1026-1039`). H l.450-452's
  status rule applies at every entry, explicit or dispatched: no `3xx`, `201` only from `create`, `204` only from
  `create`, `update`, `set` and `delete`. Any other status is `500` `invalid-verb-response` through ADR 0011's status
  filter.
- Amended 2026-12-22, for #785: a `PUT …/code` creates an accessor only over an inherited one and keeps its kind, and an
  inherited record of the wrong kind is `500`, as a dispatch to it is. Where none is inherited it is `404` (restact/restact#344).
- `runs_as` (ADR 0038), `exec`, `verify` and every other parameter apply to an accessor as to any verb.

With the option off, a deployment at an accessor name keeps today's answer.

### 3. Discovery

- Features as section 1 says, at `core.ts:445-476`, and `accessorDispatch: true` in the `service` object at
  `core.ts:508-535`. Absent while the option is off (O l.1049-1050).
- An accessor is listed like any verb (`listedTo`).

### 4. Which requests dispatch, and in what order

A request is a candidate when its route is an object route (`splitObjectPath` returns `object`), so never a verb route,
`/modules`, `/mcp` or discovery, and its path is not under a secrets mount (`secrets.isMount`, ADR 0030; O l.1051).
`HEAD` follows `GET`'s row: RFC 9110 section 9.3.2 asks a server to send for `HEAD` the header fields it would send for
`GET`, and serving `HEAD` from storage while `GET` runs code would split them (restact/restactd#577). `OPTIONS` never
dispatches; it answers the Allow of section 6. Any other method is `405` with that Allow.

In `serve` (`core.ts:681-692`), for an object route with the option on:

1. Every step before today's `serveObject` call, unchanged: Host, the cross-site check, the grammar, the write-scope
   field's parse and authentication.
2. A secrets-mount path goes to `serveObject` as today.
3. Resolution. For each candidate name of the method's row in order, the core resolves it on the path as an invocation
   resolves a route (`resolve`, `invoke.ts:150`; deepest pattern, then the more literal one; ADR 0009 section 1). The
   first that resolves wins. A store failure is `503` `unavailable` and no later candidate is tried.
4. None resolves: `serveObject`, today's path byte for byte, except that a `405` carries section 6's Allow. `PATCH` and
   `POST` stay `405`.
5. One resolves, and the method is `PUT`, `PATCH` or `DELETE`: the path outside the write scope is `403` `forbidden`
   with ADR 0035's detail, before the body is read and before the frame (section 7).
6. The dispatched invocation (section 5).

Resolution reads verb definitions and ignores policy (`path.ts:173`). It never reads the object, so whether a request
dispatches is the same whether or not an object exists at the path, and a caller who may not read the object learns
nothing about it from the answer (restact/restactd#1323, #404). A caller does learn that an accessor resolves at a
path, from its `403` or the Allow; the same holds for every verb route, whose `403` also shows that a definition
resolves.

Cost: with the option on, each bare-path request makes one resolution read, or two for `GET`, `HEAD` and `PATCH` when
the first name does not resolve, before it is served. `OPTIONS` makes up to four. A request that ends in `405` makes the
reads of its row and then up to four more for the `Allow`, so a `PATCH` with no accessor on a read-only store makes six;
the option off makes none. A store that indexes
definitions by name answers each in one call (ADR 0009 section 1).

### 5. The dispatched invocation

The accessor runs through the root path `serveInvoke` uses (`invoke.ts:1101`), with section 4's method mapping in
place of the invocation method rule. Every step of ADR 0009 section 2 and of `frameBody` applies: the `execute` check,
`401` with the challenge for the anonymous principal and `403` otherwise, never passed over for a less specific
definition (O l.1037-1040); the holds; the entry gate's `403` for a verify-gated verb (H l.1049-1053);
`requiresFeatures`; admission (ADR 0036 section 13); the identity view; the deadline; the commit at the frame's end.

- Route: the pattern is the request's path without its leading `/`, the name the accessor's. `path()` reads the
  requested object (O l.520-523).
- A stored accessor whose kind does not match its name, which another writer wrote, is `500` `internal` and does not
  run. A `GET` never reaches an action.
- `GET` and `HEAD` (`get`, `list`): the input is `?input=` only. A request that announces content (a `Content-Length`
  other than `0`, or `Transfer-Encoding`) is `400` `invalid-input` before the frame (P l.794-805). Amended 2026-12-06,
  for #532: this record first said "`?input=` or the content". A Fetch `GET` carries no body on any runtime, so the
  content form could not be honored, and the draft allows the refusal. Preconditions are evaluated against the output's tag, `304` or `412`, as for a function
  invocation (`invoke.ts:1207-1280`, O l.1036-1037). `HEAD` runs the function and sends `GET`'s header fields without
  content. Cache headers are those of a function `GET`.
- Amended 2026-12-25, for #689: any other query parameter is `400` `invalid-input` naming it, and so is every one on
  `PUT`, `PATCH`, `POST` and `DELETE` but the `_cascade` of a `DELETE`, at the place a verb's own route refuses it (ADR
  0009 section 2). `access_token` and an undefined `_` name are refused before an accessor is looked up, after the
  write-scope `403`.
- Amended 2026-12-26, for #689: an accessor that is an HTTP verb also takes the parameters it declares in `request_query`
  and reads them from the dispatched request, on `GET` and on the action methods; `*` drops the rest. It may declare any
  name another HTTP verb may, the draft's listing names included ([ADR 0011](0011-http-verbs.md), amendment of that date).
- `PUT`, `PATCH`, `POST` and `DELETE` (`update`, `set`, `create`, `delete`): `If-Match` or `If-None-Match` is `400`
  `invalid-input` with the detail "an action takes no If-Match or If-None-Match" (`invoke.ts:1174-1175`), before the
  body is read and before the frame (O l.1033-1036, P l.1968-1972). The content passes as it arrived, with its media
  type (O l.1063-1065). The stored `PUT`'s handling (`readPut`, `put-null-removes`, the shared-name `403`, the
  data-property gates) does not run, since the accessor serves the method.
- The response is the invocation's: the accessor's result, or its error (O l.1033). An HTTP verb sees the synthetic
  request with the request's own method (H l.699-702), and section 2's status rule applies.
- The `Restact-Write-Scope` echo is sent as on any response after the field's parse (ADR 0035 section 5).
- `Idempotency-Key` is ignored, as on every bare-path request (ADR 0029 section 2; choice 3).
- The accessor runs as its caller, or as its owner when ADR 0038 is on and the accessor opted in. That switch, and ADR
  0038's write-scope entry refusal, live in `frameBody`, so this path needs nothing of its own for them.

### 6. Allow, OPTIONS, HEAD and 405

One function computes the Allow of an object path, and `OPTIONS` (`204`) and every `405` on the path use it
(restact/restactd#577, restact/restactd#1173):

- today's methods from `allowFor` (`objects.ts:114`): `GET`, `HEAD`, `OPTIONS`, and `PUT` and `DELETE` on a writable
  store;
- `PUT` when `update` resolves, `PATCH` when `set` or `update` does, `POST` when `create` does, `DELETE` when `delete`
  does;
- in the order `GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS`.

It reads definitions, not policy, so every caller gets the same Allow. A store failure while computing it is `503`. A
secrets-mount path keeps today's Allow.

### 7. Write scope

The request's own write is the path, for `PUT`, `PATCH` and `DELETE` (P l.1807-1808), and section 4 step 5 refuses it
from the path and the field alone, before any store read at the target (P l.1827-1830). `POST` names no write target of
its own, so only its accessor's writes are checked, in the frame, as ADR 0035 section 4 checks every frame's. ADR 0035
section 4's "`PATCH`, `POST` ... stay `405`" reads "stay `405` where no accessor serves them". OPT/WSCOPE-PATCH, which
#463's pin brings, sends a `PATCH` to a path whose `update` resolves, with a scope outside and then inside it.

### 8. Composition

An accessor may compose child accessors (O l.1009-1013). That is ordinary composition under ADR 0010: declared `calls`,
which may now name accessors, attenuation, the cycle, depth and fan-out limits. Composition is advertised on the Node
pool only; elsewhere a dispatched accessor runs as a root and its compose calls are `501`.

### 9. Webhooks

A dispatched request never runs a verify-gated accessor: the entry gate answers `403` with H's detail (H l.1049-1053,
ADR 0032 section 8). A delivery is a `POST` to the verb's own route, never to a bare path, so it is never dispatched.

### 10. Quota and admission

A dispatched request is an invocation for ADR 0036: admitted, and charged to its caller (P l.1759-1760; the lesson of
restact/restactd#417 is that the caller pays, not the accessor's owner). The owner quota (ADR 0033) applies to the
accessor's writes through the object import. The stored `PUT`'s quota check does not run, since the stored `PUT` does
not.

### 11. Native verbs

ADR 0040 leaves a native verb as an accessor out of scope, and its registration refuses a route the deploy refuses,
accessor names included. That refusal stays whatever this option says, until a follow-up issue settles native
accessors. A dispatched accessor that composes a native verb does so under ADR 0040 section 7.

### 12. What an accessor is not

An accessor is not a read boundary: the object's `read` policy is (restact/restact#92, open). The MCP facet's
`get_object` (choice 4), other verbs' object imports and `query` read storage under the object policy whatever accessor
is defined. An accessor that leaves a property out of its `GET` does not hide it from those.

It is not a write boundary either. With dispatch on, a bare `PUT` always reaches `update` where one resolves, but
another verb's object import writes the object under the object policy. Validation in an `update` holds only where the
object policy keeps other writers out, and the accessor then writes as its owner (ADR 0038). The core README says both.

## Threat model

An attacker can control a verb's code (any principal that may deploy), a request (any caller) or an object value.

- An accessor's deployer binds it, under `strict` binding, only on objects it owns and below them (ADR 0027), or at
  root scope as an operator (ADR 0027 section 2, P l.2557-2562). Its accessor receives the requests addressed to those
  paths: their content and their caller's authority, bounded by its own `execute` policy. A principal that creates an
  object below another's accepts that ancestor's owner's accessors, as the draft says (P l.2554-2556, O l.273-290).
  Under `implicit` binding with authentication the core does not start without the named opt-out.
- A caller cannot learn whether an object exists from dispatch, which reads definitions only (section 4). An action
  accessor never runs on a precondition, and a function never runs on input given twice. The write scope is decided
  before anything at the target is read. The accessor runs with the caller's authority, or its owner's behind ADR
  0038's gates, so dispatch grants the caller nothing it could not do by invoking the accessor by name.
- An object value an accessor reads is data to it, as for any verb.
- A definition at root scope needs an operator under authentication. On a host without authentication every caller is
  the anonymous principal.
- Verb existence: Allow and a `403` show that an accessor resolves at a path, as any verb route's `403` does.
  Resolution never depends on policy, so a caller cannot make a less specific accessor run (`path.ts:173`).

Dispatch never exceeds the caller's authority: the code runs as the caller, or as an owner that opted in under ADR
0038, and the host must turn dispatch on.

## Runtimes

The dispatch step is core logic in a new module of `packages/core/src`, called from `serve`. The Hono and Express
adapters do not change. It needs no worker thread and no store method, since resolution uses `candidates` as an
invocation does, so it runs the same on Node, Cloudflare Workers, Deno and Bun, with the in-memory store and store-sql.
An accessor that composes child accessors needs composition, which only the Node pool advertises. The smoke suites each
gain one dispatched `GET`. No new dependency. Amended 2026-12-15 (#614): the pool advertises composition on Deno and
Bun too (ADR 0010, amendment of 2026-12-15).

## Alternatives considered

- Dispatch on by default once accessor names deploy. Lends a caller's authority to code it did not name on every host.
  Lost to the rule that a feature widening authority is refused by default.
- `active-properties` with no dispatch, or a second switch for it. The feature's use is the bare path, and one switch is
  one decision for the host. Lost, subject to choice 1.
- Read the object first and dispatch only when it exists. An existence oracle and one more read
  (restact/restactd#1323). Lost.
- Dispatch in the adapters. Protocol logic outside the core, twice. Lost.
- Evaluate `If-Match` on an action accessor against the stored tag, as restact/restactd#576 first did. The draft
  refuses it (O l.1033-1036). Lost.
- A fixed Allow listing every method. It disagrees with what the path serves (restact/restactd#577,
  restact/restactd#1173). Lost.
- A warning alone for implicit binding with authentication. Subject to choice 2.
- Honor `Idempotency-Key` on a dispatched write. Subject to choice 3.

## Consequences

- With the option off, nothing changes on the wire. The one exception is a record another writer stored at an accessor
  name: its status is held to the accessor status rule with the option on or off, so it fails closed.
- With it on, the three tokens and `accessorDispatch` are advertised. The conformance harness gains a third pass: the
  full profile narrowed to `OPT/ACCESSOR-`, `OPT/QINPUT-ACCESSOR-01` and `OPT/FNCOND-ACCESSOR-01`, all present at the
  pinned nightly-20261125, against a core with `accessors: { implicitBinding: "allow" }`, since the harness runs
  implicit binding until #312. Eight PASS and no SKIP were expected (amended below, 2026-12-06: six PASS and two FAIL; the 2026-12-14 amendment below has the current counts): OPT/ACCESSOR-GET, -CREATE, -FALLBACK, -LIST,
  -PATCH-FALLTHROUGH and -KIND, OPT/QINPUT-ACCESSOR-01 and OPT/FNCOND-ACCESSOR-01. The core pass and the HTTP-verbs pass
  are unchanged. OPT/WSCOPE-PATCH arrives with #463.
- A bare-path request reads the verb index up to six times (a `PATCH` that ends in `405` on a read-only store) before it is
  answered (section 4).
- Amended 2026-12-06, for #532: OPT/ACCESSOR-GET and OPT/ACCESSOR-LIST are known reds in the third pass, so the pass
  expects six PASS and two FAIL, not eight PASS. The conformance binary sends content on its `GET` (restact/restactd#1976),
  which section 5 of this record, as amended, refuses. They go green when that issue is fixed and the pin is bumped.
- Amended 2026-12-14, for #532: at nightly-20261214 the binary sends the input as `?input=`, so OPT/ACCESSOR-GET and
  OPT/ACCESSOR-LIST pass and the third pass is 12 PASS with no expected reds.
- Amendment lines, added when this record is accepted: ADR 0011 section 9 (line 350) and its accessor notes (lines 140
  and 152), ADR 0029 section 2 (a dispatched request is a bare-path request), ADR 0035 section 4 (`PATCH` and `POST`),
  and ADR 0040 section 1 when both are accepted.
- The core README documents the option and its opt-out, the method table, the Allow rule, that an accessor is neither a
  read nor a write boundary, and that dispatch reads the verb index on every bare-path request.

## Choices for a maintainer

Ruled 2026-12-05 by Nathan Byrd: the recommended option for each of 1 to 4.

1. One switch for all three tokens (recommended), or a separate switch for dispatch. Cost of one switch: a host cannot
   offer explicit accessor invocation alone.
2. Implicit binding with authentication: refuse at construction unless `accessors: { implicitBinding: "allow" }` is set
   (recommended), or rely on ADR 0027's warning. Cost: a host on implicit binding writes the opt-out, as the harness
   does.
3. `Idempotency-Key` on a dispatched write: ignored, as on the data plane (recommended), or honored, scoped to the
   principal, the concrete path and the accessor name. Cost of ignoring: a client cannot deduplicate a dispatched
   `POST`.
4. The MCP facet's `get_object`: storage (recommended), or dispatch to `get`. Cost: an MCP client reads the stored
   object, not the computed one.

## Spec escalations

None. restact/restact#92 asks the draft to say what section 12 says; nothing here depends on its outcome.

## Slices

Each slice is one test-engineer dispatch that writes the failing tests, then one ts-engineer dispatch, then review.

1. A1, names and kinds: the option, `parseRoute`, the kind check, the accessor status rule, explicit invocation, and
   `active-properties` (sections 1 to 3, with only that token).
2. A2, dispatch: the method table, the order of section 4, the invocation of section 5, Allow, the write scope's own
   write, `set-list-accessors`, `bare-path-accessor-dispatch` and `accessorDispatch` (sections 4 to 10). After A1.
3. A3, conformance and docs: the third pass, the smoke cells and the README. After A2.
4. X1, with ADR 0038: an accessor that runs as its owner, the write-scope entry refusal on a dispatched accessor of
   another owner, and OPT/WSCOPE-PATCH with OPT/WSCOPE-RUNS-AS-* once #463 lands. After A2 and ADR 0038's R3.

## Amendment, 2026-12-23 (#826)

A `:get` site check covers plain reads whether or not an accessor exists or dispatch is on, and a `prepare` there refuses a read that storage would answer ([ADR 0049](0049-site-checks.md) section 11).
