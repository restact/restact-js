# 0027. Object binding

[Decision records](README.md) · [Object binding](../../packages/core/README.md#object-binding)

Status: Accepted by Nathan, 2026-11-29, for #244 (settles #185); implemented in #313. Proposed 2026-11-28. Amended
2026-11-29 for #291 and #293: sections 5 and 14 describe the seams as current state. It encodes Nathan's rulings of
2026-11-24 on #244 and #185, Nathan's rulings of 2026-11-28 on each choice below, and two rulings of 2026-11-29 on
removal (choices 6 and 11).

Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): a secret is no object and has no verb anchored at it ([ADR 0030](0030-secrets-mount.md)), so the
exceptions for a secrets mount in the removal rules are gone. Only a store without `deleteBound` departs from the draft.

Amended by ADR 0033 (2026-11-30), for #166: the ancestor claim's place in the order of refusals; the owner's quota check follows it.

References: #185, #244, #304 (a prefix index for the memory store's guard), #305 (an audit helper for a store switched
to `strict`), restact/restact#205, #206 and #207 (spec questions 1 to 3), restact/restactd#1834 (its binding gate).

Draft citations: "l." is draft-byrd-restact-protocol-00.md and "O l." is draft-byrd-restact-objects-00.md, both at
restact/restact 9dffc3a. Code references are to main at 32d93d6.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: section 7's cascade refuses at a native anchor. A
`DELETE` of an object at which a native verb is anchored is refused with the cascade's own answer, `403` to a reader
and `404` to a non-reader, and nothing is removed (ADR 0040 section 11).

Amended 2026-12-22, for #767: sections 7 and 12, a `DELETE` of an object is refused `409` `object-binding` while the
cascade would remove a verb that runs as its owner (restact/restact#357). Amended 2026-12-23, for #767, as Nathan Byrd
ruled on PR #769: sections 7 and 13, the optional store member `deleteBound` removes the verbs and the object together.

Amended 2026-12-24, for [#840](https://github.com/restact/restact-js/issues/840), which Nathan Byrd ruled goes in before the
release: sections 7, 11 and 12, a `DELETE` of an object with `_cascade=refuse` removes no verb (feature
`delete-refuse-cascade`, restact/restact#365).

Amended 2026-12-25, for [#689](https://github.com/restact/restact-js/issues/689): section 7, an object path refuses every
other query parameter.

Amended 2026-12-26, for [#703](https://github.com/restact/restact-js/issues/703): sections 7 and 12, a verb can delete an
object, which removes no verb.
Amended 2026-12-26, for [#969](https://github.com/restact/restact-js/issues/969): section 10, a held delete's answer at the
commit.

Amended 2026-12-27, for [#971](https://github.com/restact/restact-js/issues/971), as Nathan Byrd approved on 2026-12-26:
section 8, a held write that would create an object runs the ancestor-creation guard at the call as well as at the
commit. Until then it ran it at the commit only.

## Context

What the draft requires:

- A server advertises its object-binding mode as `service.objectBinding`, omitted for `implicit`, and MUST NOT
  advertise a mode it does not enforce (O l.226-229, l.2105-2108).
- Under `strict`, deploying a verb on an object that does not exist is refused `409` (O l.242-244). Existence is
  tested against the deepest concrete ancestor of the binding path; an unbound verb (`/:verb`) is exempt, and a path
  that begins with `{id}` is refused `409` `object-binding` (O l.245-261).
- Under a coupled mode the caller must be authorized to write the object, and a definition on an object another
  principal owns is refused `403`, or with the absent answer to a caller who may not read it. The rule covers
  `PUT …:verb/code` and `policy` writes too (O l.262-272, O l.975-976).
- A server with authentication configured whose mode is `strict` enforces the ancestor-creation rule and advertises
  `ancestor-creation-guard` (O l.273-302).
- Under a coupled mode an object `DELETE` removes the verbs bound exactly to it and every definition anchored at it,
  and refuses rather than remove anything unless the caller may delete every one of them (O l.304-314). The mode does
  not change invocation (O l.315-318), and resolution never reads object data (l.851-852).
- A server that supports `strict` and has authentication configured MUST default to `strict` unless its operator
  chooses otherwise, and SHOULD warn when that choice is `implicit` (l.325-326, l.357-363).
- On a server with authentication configured, only an operator subject may define, replace or roll back a verb at
  root scope, in every mode (l.327-328, l.1760-1805). An operator subject is named by configuration and recognized by
  its subject alone; the anonymous principal and an attenuated credential never are one (l.1738-1758). The refusal
  depends on nothing stored, follows an anonymous caller's `401` and precedes the coupled-mode `409` (l.1789-1795,
  O l.255-257). A server MAY let an operator subject remove a verb at root scope without its write authority
  (l.1797-1800). restact/restact#197, closed 2026-11-25, put the rule in the draft.
- The non-reader rule answers a refused act tied to an object the caller may not read as the same act at a free path,
  decides authority before any check on stored state, and gives a refusal that depends on nothing stored the same way
  whether or not the object exists (l.963-1027, in particular l.1007-1020).

What main does:

- `register` (`verbs.ts`) reads the verb record alone and writes with a compare-and-set on its version (ADR 0005).
  Nothing reads the object at the route.
- `serveModules` answers `405`, `401`, the parameter refusals, the body, the component compile or script parse and the
  call-graph resolution (a read of every header), then decides the replacement authority inside `register`.
- `PUT …:verb/code` creates a verb where none is defined on the exact pattern. No root-scope rule exists. Discovery
  omits `objectBinding`. An object `DELETE` removes data only.
- Stores compare and set one record at a time; no call spans an object and a verb. store-sql runs one statement per
  call (ADR 0016 section 2), and its `Driver` has no transaction.
- `fakeProvider` in the core tests and both adapter harnesses are `configured: true`, so a strict default reaches most
  deploy tests.

The rulings (Nathan, 2026-11-24, #244 and #185):

- `createCore({ objectBinding: "implicit" | "strict", operator })`. No `auto-create` at release; it can come later
  under the same option.
- `strict` is the default when the principal provider is configured, `implicit` otherwise. An authenticated host that
  sets `implicit` gets a warning.
- The root-scope gate applies in every mode whenever the provider is configured, through `operator(principal)`. With no
  `operator`, nobody may deploy at root scope.
- The binding check comes before validation and compilation where refusal ordering allows, the write is tied to the
  state the decision read, existing verb-owner protections stay, and discovery reports `objectBinding`.
- restactd's other strict behaviour is proposed and may be cut at review: the cascading delete, the ancestor-creation
  guard, `503` when the store cannot be read, and the absent-object answer.
- Every authenticated quickstart, example and test that deploys creates its object first; the conformance
  expectations move. Nothing is published, so this is a plain change with no shims.

#291 and #293 change the same deploy path, in one PR; section 14 names where they attach.

## Choices for review

Rulings (Nathan, 2026-11-28): every item below is accepted or kept as written, with these notes. Choice 2 adds the
full-authority rule of section 2. Choice 4 is A; restact/restact#205 asks the spec. Choice 11 waits on
restact/restact#206. Choice 13: the conformance pin moves to the newest nightly that passes, and every check it adds
is recorded, `OBJ/READ-TIER-*` included, with any new failure reported on its own.

Rulings (Nathan, 2026-11-29):

1. A code delete at a `{id}`-first pattern under `strict` skips the `{id}`-first `409` and goes to operator removal
   or the verb's owner check. Define, replace and `policy` write keep the `409`.
2. Removal, directly or by the cascade, needs the verb's own owner check and the anchor object's `write` rule, not
   ownership of the anchor (O l.262-264, O l.308-311). Define, replace and `policy` write keep ownership plus
   `write`. This narrows choice 6 for removal.

Each item can be accepted or cut. Items 7, 8 and 10 are MUSTs of the draft for a server that advertises `strict`
with authentication configured: cutting one means a spec change in restact/restact or not shipping `strict`, and the
strict default (l.360) binds a server that supports it.

1. Options and defaults as ruled (section 1). Recommend: accept.
2. The root-scope gate in every mode under authentication, through `operator`, which receives a copy of the principal
   with its subject alone (section 2). Recommend: accept. The alternative passes the whole principal: a host could
   then refuse a reduced-authority credential, and could also admit by role, which l.1746-1748 forbids and the core
   could not catch. The sub-only copy fails closed.
3. Operator removal at root scope: an operator's `DELETE …:verb/code` at root scope skips the verb's owner check
   (l.1797-1800, section 2). Recommend: accept. It is the only clean-up for a root-scope verb defined before
   authentication was configured or left by a former operator. Cost: an operator can remove anyone's root-scope verb.
4. Where the binding answer sits against the content refusals (section 5).
   A: after every refusal that depends on nothing stored, the component compile and the script parse included, and
   before every check on stored state. B: after the parameter refusals and before the body is read; restactd answers
   its gate before its compile result this way. Recommend A, which l.1015-1020 requires as written: a malformed body
   is refused the same way whether or not the object exists. B saves the body read and the compile for a refused
   caller and is one moved call; it needs spec question 1 ruled first. Cost of A: a caller the binding refuses still
   has its component compiled, the same work a deploy on its own object costs.
5. The write is tied to the decided state through new store members (`putBound`, `anchors`), required for `strict`;
   `createCore` refuses `strict` on a store pair without them and names `objectBinding: "implicit"` as the opt-out
   (section 6). Recommend: accept. Cost: a host with its own stores must implement an atomic two-record write to get
   the default. The alternative (ordered compare-and-set with a compensating delete) is in "Alternatives".
6. Binding authority for a define, a replace and a `policy` write is ownership of the anchor and the object's `write`
   decision together (O l.262-268, section 4). Removal needs the verb's owner check and the object's `write` decision,
   not ownership of the anchor (ruling 2 of 2026-11-29). Recommend: accept. restactd tests ownership alone.
7. The cascading object `DELETE` under `strict`, with a new `anchored` store member (section 7). Recommend: keep.
8. The ancestor-creation guard under `strict` with authentication, with a new `foreignBelow` store member, a bound of
   1000 records, no operator exemption, and core-owned `/@shared` records outside it (section 8). Recommend: keep.
9. `503` (`504` past the request deadline) when a read in the gate, the cascade or the guard fails, never the
   non-reader answer and never a pass (section 9). Recommend: keep; it is the core's existing rule.
10. The absent-object answer for a caller who may not read the anchor (section 10). Recommend: keep.
11. `DELETE …:verb/code` at an absent anchor under `strict` answers `409` `object-binding`, as restactd does
    (section 4). A code delete at a `{id}`-first pattern has no anchor and skips the binding step (ruling 1 of
    2026-11-29). Recommend: accept, pending spec question 2.
12. Call-graph resolution moves after every authority decision, in both modes (section 5). Recommend: accept. Under
    `implicit`, a redeploy by a caller without the verb's `write` that also names an action from a function now gets
    `403` instead of `400`. A parse failure (`422`, `503`) also comes before the call-graph `400` or `503`, in
    `implicit` mode too.
13. Tests, quickstarts and examples create the anchor first; root-scope deploys in tests use an operator; the
    conformance harness gets `RESTACT_TOKEN_OPERATOR` and an `operator`, and `RESTACT_CONFORMANCE_TAG` moves to a
    nightly that carries the root-scope checks (section 11). Recommend: accept, as ruled.

## Decision

### 1. Options and defaults

`CoreOptions` gains two members (illustrative):

    objectBinding?: "implicit" | "strict";
    operator?: (principal: Principal) => boolean;

- `createCore` throws a `TypeError` for an `objectBinding` other than the two strings and for an `operator` that is not
  a function.
- Absent `objectBinding` is `"strict"` when `principal.configured` is true and `"implicit"` otherwise.
- An explicit `"implicit"` with a configured provider logs one `console.warn` at construction that names the exposure
  (any principal who may deploy can bind a verb above another principal's objects) and the option that removes it.
- An explicit `"strict"` with no authentication is accepted. Every caller is then the anonymous principal, so the
  binding check reduces to "the anchor exists", the cascade applies, and the root-scope rule and the guard do not.
- `operator` is read only when the provider is configured. Without it nobody may deploy at root scope.
- `strict` checks the store pair at construction (section 6).

### 2. Root scope

A pattern is at root scope when it is `""` (the unbound root) or its first segment is `{id}` (l.1762-1768). The test
reads the parsed pattern: `parseRoute` and `splitObjectPath` decode, strip a leading `/` and fold `a/:x` into
`a:x` before it, so every spelling of one route reaches the same test.

A request is made by an operator when the provider is configured, `principal.sub` is not null, `operator` is
present, and `operator` returns exactly `true` for a frozen copy of the principal whose `roles`, `groups` and
`scopes` are empty and whose `claims` map is empty (l.1744-1748). A throw or any other return counts as false. The
predicate is synchronous and is called at most once per request.

An operator request also carries its principal's full authority (l.1749-1752). The predicate sees the subject alone
and cannot tell, so the mark is inverted: `markFullAuthority` (binding.ts) puts the principal object the core builds
from a provider's output into a module-private `WeakSet` when its claims carry no `act` claim. `isOperator`
requires the mark before it calls `operator`, so a copy, a spread, a hand-built principal or any reduced credential is
unmarked and is never an operator. Nothing the provider returns sets or clears the mark. A host provider that accepts
a reduced credential signals it with `act`. A reduced credential the core itself later accepts is marked the same
way.

On a configured provider, in both modes:

- `POST /act/modules` and `PUT …:verb/code` at root scope by anyone but an operator are refused `403` `forbidden`,
  whether or not a verb is defined there. The detail names the rule ("a verb at root scope reaches every object; only
  an operator may define or replace one") and never the operator's subject.
- Not gated: invocation, every read, `PUT …:verb/policy` and `DELETE …:verb/code` (l.1784-1787). restact-js serves
  neither rollback nor a `props` property; `dataProperties` is host configuration, which the rule does not govern
  (l.1804-1805).
- Choice 3: an operator's `DELETE …:verb/code` at root scope skips the binding step and the verb's owner check, and
  still answers `404` where no verb is defined on the exact pattern. A non-operator's code delete at root scope is
  decided by the verb's owner check alone, because a `{id}`-first pattern has no anchor and `""` is exempt.

### 3. The anchor

The anchor of a definition pattern is its deepest concrete ancestor (O l.245-251): the literal segments before the
first `{id}`, as an object path with a leading `/`.

| Pattern             | Anchor                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a/b`               | `/a/b`                                                                                                                                              |
| `counters/{id}`     | `/counters`                                                                                                                                         |
| `counters/{id}/x`   | `/counters`                                                                                                                                         |
| `ws/1/{id}/{id}`    | `/ws/1`                                                                                                                                             |
| `""` (unbound root) | none; exempt from binding, still under section 2                                                                                                    |
| `{id}`, `{id}/x`    | none; refused `409` under `strict` for a define, a replace and a `policy` write, after section 2's `403`; not refused for a code delete (section 4) |

- Binding belongs to the definition's pattern, never to the path a request invokes. A definition on `a` resolves for
  `/a/b/c` and is anchored at `/a`. `PUT /a/b/c:verb/code` writes the definition on the exact pattern `a/b/c`
  (l.877-879), so it is anchored at `/a/b/c` whatever definition it shadows.
- Resolution and invocation never read the anchor (l.851-852, O l.315-318).
- The anchor's owner is the `owner` of its `getAccess` record, fixed for the object's life (l.1670-1675). A record
  with `owner: null` matches no authenticated caller.

### 4. The binding decision

A new module, `packages/core/src/binding.ts`, holds what the HTTP path and the cascade share, so one answer holds
everywhere. Its exports are:

- `BindingConfig` and `Binding`, types: the resolved mode, `operator`, guard flag and verb store; the answer of a
  decision.
- `isRootScope`, `anchorOf` and `anchoredForm`: the root-scope test, the anchor of a pattern (`"/a/b"`) and its
  pattern form without the slash (`"a/b"`). A pattern with a leading slash is a bug in the caller and throws.
- `markFullAuthority` and `isOperator` (section 2).
- `refuseRootScope` and `refuseUnanchorable`: a refusal `Response` or `null`, called before the body is read.
- `bindingDecision(ctx, principal, pattern, op, verbOwner)`, where `op` is `"bind"` (the default: a define, a
  replace, a `policy` write) or `"remove"` (a code delete), and `verbOwner` is the stored verb's owner for a removal.

Under `strict`, for a pattern that is not `""`, `bindingDecision` runs these steps:

1. A pattern whose first segment is `{id}`: for `"bind"` it is refused `409` `object-binding`. For `"remove"` it
   passes with no anchor, and the verb's own owner check decides (ruling 1 of 2026-11-29).
2. The anchor's `getAccess` is read through the request deadline's gate. A throw or rejection answers `503`.
3. No record: `409` `object-binding`, with a detail that names the anchor path, which the request itself carries, and
   says to create the object first.
4. A stored policy that does not parse answers `503`.
5. For `"bind"`: the caller is the owner (`principal.sub === owner`) and the object's `write` decision admits the
   caller. For `"remove"`: the object's `write` decision admits the caller, and the caller may read the object or owns the
   verb (ruling 2); the verb's owner check follows. Either way the request proceeds, carrying the anchor's path and the version this read returned.
6. The caller may read the object: `403` `forbidden`. The detail for `"bind"` says only the owner of the anchor, with
   write access to it, may bind or change a verb there; for `"remove"` it says removing a verb there needs write
   access to the anchor.
7. Otherwise: step 3's answer, with the same status, body and header fields.

Choice 11: a code delete at an absent anchor gets step 3's `409`, as restactd answers. A verb on an absent anchor
then needs its anchor created before it can be removed; such a verb exists only in a store that held verbs before it
was switched to `strict`.

Under `implicit` no step runs. Section 2 runs in both modes.

### 5. Where the checks sit

In answer order, under choice 4A. "New" marks a step this record adds; the rest keep today's code and order.

`POST /act/modules` (`serveModules`):

1. `405` for another method or a store that is not writable.
2. `401` for the anonymous principal on a configured provider.
3. `400` for an unrecognized or repeated parameter, then for a missing or unparseable `verb`.
4. New: `403` at root scope for a caller who is not an operator (section 2).
5. New: `409` `object-binding` under `strict` for a pattern that begins with `{id}`.
6. The remaining parameter refusals, `400`, `415` and `501`, in today's order.
7. The body: `413` for a component over the cap, `400` for source that is not UTF-8.
8. The component compile (`400`, `403` `disallowed-import`, `500`, `503`, `504`) or the script parse (`422`, `503`).
9. Each attempt of `register` reads the verb record and, under `strict` for an anchored pattern, the anchor's access,
   then decides in this order:
   1. New: the binding decision (section 4).
   2. The replacement authority: the existing verb's `write` policy (`403`), and `exec` from a caller who is not
      the owner (`400`).
   3. Checks on the stored verb record (#291): a record that carries `verify` is `501` `unsupported-feature` naming
      `webhook-verification`; one whose declarations cannot be read is `503`.
   4. Moved (choice 12): the call-graph resolution, which reads the stored headers (`503`, `400`
      `invalid-call-graph`); a named record that is unreadable (`503`) or malformed (`500`) refuses the deploy (#293).
   5. `413` for source over the cap.
   6. The write: `putBound` under `strict` for an anchored pattern, `put` otherwise. A lost race starts the next
      attempt; the third loss answers `409` `conflict`.

`PUT …:verb/code` (`verbPath`): `405`; the route's `400`; `401`; new: section 2's `403`; new: the `{id}`-first
`409` under `strict`; `415` or `501` for the media type; the body; the compile or parse; then each attempt decides the
binding (new), the existing verb's `write` policy, the stored-record checks, `413`, an undeclared HTTP import (`400`)
and a script's inherited limits (`501`), and writes as above.

`PUT …:verb/policy`: `405`; `401`; `415`; the body's `400`; then each attempt answers `404` where no verb is defined on
the exact pattern, decides the binding (new, including the `{id}`-first `409`), then the owner and ownership checks
(`403`) and `413`, and writes with `put`.

`DELETE …:verb/code`: `405`; `401`; then each attempt answers `404` where no verb is defined on the exact pattern,
applies choice 3 (an operator at root scope goes straight to the delete), decides the binding as a removal (new: no
`{id}`-first `409`; the anchor's `write` rule, not ownership; an absent anchor is `409`), then the stored policy
(`503` when it does not parse) and the verb's owner check (`403`), and deletes with the record's version.

Why this order:

- The root-scope `403` and the `{id}`-first `409` depend on the route, the credential and configuration alone, so
  they are decided before any store call and before the body is read. The draft fixes `401` before the `403` and the
  `403` before the `409` (l.1791-1795, O l.255-257) and leaves their place among the other stateless refusals open.
- l.1015-1020 has a refusal that depends on nothing stored given the same way whether or not the object exists. A
  component that does not compile, source that does not parse and a body over the cap are such refusals, so they
  precede the binding answer. Choice 4B would answer the binding first; spec question 1 asks whether the draft allows
  it.
- l.1007-1014 has authority decided before any check on stored state. The call-graph resolution reads the stored
  verbs' kinds, so it follows the binding and replacement decisions (choice 12). It runs inside the attempt, so each
  retry resolves against fresh headers.
- The binding is decided inside the attempt because the write must carry the anchor version that decision read
  (section 6).

### 6. Tying the write to the decision

`VerbStore` gains two optional members (illustrative):

    // The ObjectStore whose records putBound reads and versions.
    readonly anchors?: ObjectStore;
    // In one atomic step: writes rec when the stored verb has ifVersion (null: none stored) and the object at
    // anchor.path has anchor.version, and gives that object a new version. false when either check fails.
    putBound?(rec, ifVersion, anchor: { path: string; version: string }, opts?): MaybePromise<string | false>;

- Under `strict`, a writable `VerbStore` must have `putBound` and `anchors === opts.objects`. Otherwise `createCore`
  throws a `TypeError` that names the missing member and the opt-out `objectBinding: "implicit"`. The identity test
  keeps a store pair from two backends, whose `putBound` would check the wrong object table, from passing.
- Every create and replace on an anchored pattern under `strict` writes with `putBound`, passing the anchor version
  its own attempt read. A `policy` write and a code delete use today's compare-and-set: they introduce no code, and a
  cascade that removed the verb makes their version stale.
- The new anchor version is what the cascade's last step tests (section 7): a deploy that lands after a cascade read
  the object makes that cascade's `deleteObject` fail, and the cascade starts again and lists the new verb.
- The bump changes the object's `version` and nothing else. Entity tags are computed from members, owner and policy
  (`etagMaker`), so they do not change.

### 7. Coupled delete

`VerbStore` gains one more optional member (illustrative):

    // The headers whose pattern's deepest concrete ancestor is path (pattern form, no leading slash), paged as list.
    anchored?(path: string, cursor?: string, opts?): MaybePromise<Page<VerbHeader>>;

Under `strict` a writable `ObjectStore` needs `anchored` on the `VerbStore`, checked at construction as in section 6.
Each attempt of an object `DELETE`:

1. Reads the object's access and decides its `delete` policy as today: `404` when absent, `403` to a reader, `404` to
   a non-reader.
2. Lists every page of `anchored`. Each entry is checked like a `candidates` answer (`checkedHeaders`); a failure or
   a malformed entry answers `503`.
3. Requires the caller to own every listed verb and the object's `write` rule to admit the caller: the authority
   `DELETE …:verb/code` requires (the verb's owner check plus the anchor's `write` rule, not ownership of the anchor).
   Otherwise `403` to a reader and `404` to a non-reader, with nothing removed. A `VerbStore` without `delete`
   refuses the same way when the list is not empty.
4. Evaluates a precondition, after authority, as today.
5. Refuses with `409` `object-binding`, removing nothing, when a listed record carries `runsAs` (ADR 0038 section 3).
   Such a verb lends its owner's authority, so it goes only by a request that names it. `restact_blocking_verbs` lists
   the route of each, at most 16. A record that cannot be read answers `503`.
6. Deletes the object, only at the version step 1 read, together with every verb anchored there, through `deleteBound`.
   A lost race removes nothing and starts the next attempt; the third loss answers `409` `conflict`.

`VerbStore` gains one optional member for step 6 (illustrative):

    // In one atomic step: deletes the object when it has anchor.version, with every verb anchored there. false: it
    // removes nothing.
    deleteBound?(anchor: { path: string; version: string }, opts?): MaybePromise<boolean>;

The object's version is the whole check. Every create and replace on an anchored pattern goes through `putBound` and gives
the object a new version, so a deploy that lands after step 1 makes the delete lose, and the retry decides on the new
listing. Two writes leave the version alone, a `policy` write and the entry a build adds to `artifactHashes`. Both keep
the declarations and the owner and are tied to the verb's version, so neither can add `runsAs` or bring back a removed
verb, and a verb they touched goes with the object. This holds while every core on the store pair runs `strict`; an
`implicit` one deploys with `put`.

A store without `deleteBound` gets two steps in place of step 6: each listed verb is deleted with the version it listed,
then the object with the version step 1 read, and a lost race in either starts the next attempt. Verbs go before the
object so that a failure or a crash part-way leaves the object in place with fewer verbs, every one of which the caller
was allowed to remove, and never leaves a verb on an absent object, which a later creator of that path would inherit
against l.1696-1698.

The draft asks for a refusal that removes nothing, a verb deployed during the request included. This host departs from
it in two cases, both when an owner-run verb lands during the `DELETE` and the retry answers the `409`:

- On a store without `deleteBound`, ordinary verbs an earlier attempt removed stay removed.
- At a secrets mount, on every store, the backend value may be gone. It is outside the store's transaction and is deleted
  before the object (ADR 0030 section 6).

**`_cascade=refuse` (#840).** A `DELETE` that carries it is refused at step 5 while any verb is listed, with every listed
verb in `restact_blocking_verbs`, at most 16. Steps 1 to 4 do not read the parameter, so each earlier refusal is the one
the request gets without it, and a caller who does not own every listed verb learns of none.

- With nothing listed, step 6 calls `deleteObject` at the version step 1 read, on every store, and never `deleteBound`.
  A deploy in between has moved that version, so the delete loses and the next attempt lists the verb. `deleteObject` can
  remove no verb, so the request removes none even where one was stored with `put`, which moves no version. No store
  member is added or changed.
- At a secrets mount the second exception above applies: the backend value goes first (ADR 0030 section 6), so a verb
  deployed during the backend delete gets the `409` with the value gone.
- The parameter is judged from the request alone, before authentication, as `Restact-Write-Scope` is. A value other than
  `refuse` is `400` `invalid-input`. The draft refuses "two different values", so `refuse` twice is accepted.
- On another method of an object path, on a verb and on a verb property the name is `400` too. The draft requires it on
  the first two. It does not say for a verb property; ignoring the parameter on `DELETE …:verb/code` would remove a verb
  for a client that asked for the opposite. `OPTIONS` reads no query. Amended 2026-12-25, for
  [#925](https://github.com/restact/restact-js/issues/925): the draft now requires the refusal on a verb property too, and
  any other name there is `400` as well (ADR 0009 section 1).
- Amended 2026-12-25, for [#689](https://github.com/restact/restact-js/issues/689), by the ruling on restact/restact#289
  (Nathan Byrd, 2026-12-17): any other name on an object path is `400` `invalid-input` naming it, and nothing changes. The
  core advertises no feature that defines `meta`, `raw`, `scope`, `after` or a listing's names, so those are refused too. A
  verb's route is ADR 0009 section 2.
  - `access_token` and a `_` name the draft does not define are refused from the request alone, before the object is read,
    on every method but `OPTIONS`. The `401` of an anonymous write and the write-scope `403` come before it.
  - Any other name is refused after the authority decision and before the preconditions, so a `DELETE` answers it
    between steps 3 and 4. The place is restactd's (its ADR-0216). A caller who may not make the
    request gets the answer it gets without the parameter. A `PUT` to an object the caller may not read is judged as the
    create it would be at a free path (ADR 0005, #404), and so gets the `400` a free path gives.
  - An accessor takes what its verb route takes (ADR 0039 section 5). At a secrets mount the backend is not called.
- An accessor has no interface that shows it the query, so it does not receive the parameter.

Under `implicit` a `DELETE` removes data only (O l.307-308).

**A verb's delete (#703).** `delete` and `delete-at` of the object import (ADR 0013, amendment of 2026-12-26) remove an
object and never a verb, so the cascade has no verb-tier path. Under `strict`, after the object's `delete` rule admits the
caller, any verb anchored at the object, a native one included and whoever owns it, refuses the call with `409`
`object-binding` and nothing is deleted. A record under a pattern (`notes/42` under `notes/{id}:archive`) anchors none.
The delete is `deleteObject` at the version the decision read, never `deleteBound`, so a deploy that lands meanwhile makes
it lose and be decided again on the new listing.

### 8. Ancestor-creation guard

`ObjectStore` gains one optional member (illustrative):

    // Whether an object strictly below path has an owner other than owner (null counts as other), reading at most
    // limit + 1 records: "bound" when the read stopped there.
    foreignBelow?(path: string, owner: string, limit: number, opts?): MaybePromise<"none" | "found" | "bound">;

Under `strict` with a configured provider, a writable `ObjectStore` needs `foreignBelow`, checked at construction.

- A creating write calls `foreignBelow(path, principal.sub, 1000)` after every other refusal that write can draw and
  immediately before `putObject` with `ifVersion: null` (O l.284-286). `"found"` and `"bound"` both answer `409`
  `ancestor-claim` with one fixed detail that names no object or owner and says that resubmitting will not succeed
  (O l.282-283, O l.286-288). A failure answers `503`.
- It covers the data-plane `PUT` at a free path and every create the object import makes. An unbuffered `setAt` to
  another path gets `ancestor-claim` at the write, and the verb sees it as that write's error.
- A held write (one the frame buffers until it returns) that would create an object, that is, one to a path with no
  stored object that is not a removal, runs the guard twice: at the call, on every such call, and again at the commit.
  The draft asks for the refusal at the write where the server can decide it there ("Ancestor creation").
  - At the call, `ancestor-claim` is that write's own error, which the verb can catch. Nothing is buffered, no path or
    byte budget is used, and the frame's other writes commit. It comes after the earlier refusals, the size checks, the
    frame's budgets and the anonymous refusal of a held write, and the owner's quota check follows it (ADR 0033 section
    8). A failed read is `unavailable`. A held removal runs no guard, and neither does a write to a stored object.
  - At the commit, an object that another principal created below the path after the call still refuses the create: the
    frame answers `409` `ancestor-claim` and is handled as the commit handles any refusal (ADR 0013, #225), so earlier
    commits stay (O l.291-293).
  - The reason is the non-reader rule (section 10). The core judges a write to an object the caller may neither read nor
    write at the call, with the refusals a create at a free path draws. If a free path met the guard only at the commit,
    the two paths could draw different refusals from one sequence of calls, and the caller would learn that the hidden
    object exists.
  - The cost is one more store read (`foreignBelow`) for each held write that would create.
  - One consequence: in one HTTP verb's frame, deleting another owner's object and then creating above it is
    `ancestor-claim` at the create, because the delete is not committed yet. It takes two calls.
- No operator exemption: the draft allows one (O l.293-298), and restact-js has no operator act on the data plane.
- Core-owned `/@shared/…` records (ADR 0018 Q3) are storage, not objects: no request names a path with an `@` segment.
  They are outside the guard, and the cascade never touches them.
- On `memoryStore` the guard reads the keys below the path through an index of each key's first eight ancestors (#304).
- The guard read and the create are two calls. A concurrent create below the new path by another principal can land
  between them, which ends as creating an object below an existing one, a case the rule leaves open (O l.298-299).

### 9. Store failures

Every read this record adds goes through the request deadline's gate and the core's existing fail-closed rule: a
throw, a rejection or a malformed answer is `503` `unavailable` (l.1996), or `504` once the deadline has passed. It is
never a pass and never the non-reader answer. That covers `getAccess` in the binding decision, `anchored`, the verb
policies the cascade parses, and `foreignBelow`. A stored `owner` that is neither a string nor null is malformed.

### 10. Answers to a caller who may not read

- A define, replace, `policy` write or code delete on an anchor the caller neither owns nor may read gets the absent
  anchor's `409` `object-binding` (section 4 step 7, O l.975-976), with an identical body and header fields.
- A cascade refused under section 7 step 3 gets `404` `not-found` (l.993), as does a refused `DELETE` today.
- Both answers come from one access read whatever is stored, so the response falls in one timing class apart from the
  authorization decision itself (l.1011-1013). One exception: a caller who holds `delete` on the object but may not
  read it gets the absent body after the anchored listing reads, so that caller's answer takes longer than a plain
  absent one.
- A code delete by a caller who may not read the anchor gets the absent-anchor answer whatever else it lacks, the
  write rule and the verb's ownership included.
- A reader gets `403` `forbidden`.
- A verb's delete answers a caller who may neither read nor delete the object `404` `not-found` at the call, with the
  body a free path gives. A held delete decided again at the commit answers that caller `409` `conflict`, as it does where
  no object is stored (ADR 0013, amendment of 2026-12-26). The anchored-verb refusal is decided only after the
  `delete` rule admits the caller.

### 11. Discovery, features and conformance

- Under `strict`, `service.objectBinding` is `"strict"` and `features` carries `object-binding`; with a configured
  provider it also carries `ancestor-creation-guard` (O l.142, O l.299-302). Under `implicit` both are absent.
- `delete-refuse-cascade` is advertised while the object store is writable, in both modes, since under `implicit` the
  parameter is accepted and changes nothing. A core with a read-only store refuses the parameter as an unknown one.
- The verbs list and the MCP listing do not change.
- The conformance harness keeps its bearer provider, so it runs `strict`. It mints `RESTACT_TOKEN_OPERATOR` for a
  dedicated subject and passes an `operator` that admits that subject alone. `RESTACT_CONFORMANCE_TAG` moves to a
  nightly that carries `AUTHZ/ROOT-SCOPE-DEFINE-403` and `AUTHZ/ROOT-SCOPE-REPLACE-403` (nightly-20261125 or later);
  the pass and skip counts, `REQUIRED_FEATURES` (with `object-binding` and `ancestor-creation-guard`) and
  `pinned-run.txt` move in the same change. A pin bump made first by #17 is reused.

### 12. Refusals

| Refusal                         | Status and code                                        | When                                                                                                       | Place                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous                       | `401` `unauthorized`                                   | configured provider                                                                                        | before every refusal below                                                                                                                  |
| Root scope                      | `403` `forbidden`                                      | configured provider, both modes, define or replace                                                         | after the route's `400`, before every other parameter check                                                                                 |
| `{id}`-first pattern            | `409` `object-binding`                                 | `strict`, not a code delete                                                                                | after the root-scope `403`; before the other parameter checks on a deploy or code write, after the `404` on a `policy` write or code delete |
| Absent anchor                   | `409` `object-binding`                                 | `strict`                                                                                                   | first check on stored state                                                                                                                 |
| Foreign anchor, readable        | `403` `forbidden`                                      | `strict`                                                                                                   | same place                                                                                                                                  |
| Foreign anchor, unreadable      | `409` `object-binding`, identical to the absent answer | `strict`                                                                                                   | same place                                                                                                                                  |
| Store failure                   | `503` `unavailable`, `504` past the deadline           | any read this record adds                                                                                  | where the read is                                                                                                                           |
| Cascade not authorized          | `403` to a reader, `404` `not-found` to a non-reader   | `strict` object `DELETE`: the caller does not own every anchored verb or the object's `write` rule refuses | after the object's `delete` policy, before a precondition                                                                                   |
| Cascade over an owner-run verb  | `409` `object-binding`, with `restact_blocking_verbs`  | `strict` object `DELETE`: an anchored verb runs as its owner                                               | after a precondition, before anything is removed                                                                                            |
| Cascade the request refuses     | `409` `object-binding`, with `restact_blocking_verbs`  | `strict` object `DELETE` with `_cascade=refuse`: any verb is anchored there                                | same place                                                                                                                                  |
| Verb's delete of a bound object | `409` `object-binding`                                 | `strict`, `delete` or `delete-at` from a verb: any verb is anchored there                                  | after the object's `delete` policy, before anything is removed                                                                              |
| Ancestor claim                  | `409` `ancestor-claim`                                 | `strict`, configured provider, a create                                                                    | after every other refusal of that write except the owner's quota, which follows it                                                          |
| Lost race, three times          | `409` `conflict`                                       | any attempt loop                                                                                           | after the third attempt                                                                                                                     |

The two `403` details for a foreign anchor the caller may read: a define, a replace or a `policy` write says only the
owner of the anchor, with write access to it, may bind or change a verb there; a code delete says removing a verb there
needs write access to the anchor. Both name the anchor path, which the request carries. The ancestor-claim `409`
carries one fixed detail that names no object or owner (section 8).

The order of refusals for a path with a `:verb` segment (l.668-683) is unchanged: grammar, `501` for a second verb,
then `401`; the steps above follow it.

### 13. Store costs

| Store                                                             | Reads per deploy attempt               | The tied write                                                                                                                                                                                                                      | Cascade listing                                                                                                                           | Guard                                                                 |
| ----------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `memoryStore`                                                     | `getAccess` and `get`, two map lookups | one synchronous step: compare both versions, write the record, set the object's version                                                                                                                                             | the existing segment trie (ADR 0021): the anchor node's records and the subtree of its `{id}` child, so the cost follows the anchored set | the keys below the path, by an index of eight ancestors               |
| store-sql, Postgres                                               | two primary-key reads                  | one statement: a data-modifying `WITH` that locks the anchor row at the decided version, writes the verb row (insert or update) where the lock returned a row, and bumps the anchor's version only if the verb write returned a row | one range scan of `verbs_pattern` over the pattern `P` and the patterns that begin with `P/{id}`                                          | one range scan of the primary key from `P/` to `P0` with `LIMIT 1001` |
| store-sql, SQLite (`node:sqlite`, `better-sqlite3`, `bun:sqlite`) | two primary-key reads                  | two statements in one `BEGIN IMMEDIATE` transaction on the sync connection, through a new optional `Driver.batch`                                                                                                                   | as Postgres                                                                                                                               | as Postgres                                                           |
| store-sql, D1                                                     | two primary-key reads                  | the same two statements in one `D1Like.batch`, which D1 runs atomically                                                                                                                                                             | as Postgres                                                                                                                               | as Postgres                                                           |
| A host's own stores                                               | as implemented                         | an atomic two-record write with its `ObjectStore`, or `objectBinding: "implicit"`                                                                                                                                                   | `anchored`                                                                                                                                | `foreignBelow`                                                        |

The two-statement form (illustrative): the first statement writes the verb row only where the anchor row still has the
decided version; the second sets the anchor's new version only where it still has the decided version and the verb
row now has the new verb version. When the first changes no row, the second changes none and the call returns false.
`Driver.batch` and `D1Like.batch` must run their statements atomically and isolated from other statements; a driver
or binding that cannot promise that omits `batch`, and its store then has no `putBound` and no `deleteBound`.
`deleteBound` has the same two forms. The `WITH` locks the object's row at the decided version first, as `putBound`
does, so the two queue on it, then deletes the verbs and the object. The `batch` deletes the verbs where the object still
has that version, then the object. On `memoryStore` it is one synchronous step.
No index or column is added, and store-sql's schema stays at 1. A Postgres pool needs no pinned client, since the tied
write is one statement.

Plus one `allHeaders` walk per attempt when `calls` is present, as today. An object `DELETE` under `strict` costs the
listing plus one `deleteBound`, or one `delete` per anchored verb and one for the object on a store without it; a create under `strict` with authentication costs one guard read.

### 14. Seams for #291 and #293

- #291: a redeploy or code replacement of a record that carries `verify` is refused `501` on this host, which does not
  advertise `webhook-verification`. The check reads the stored verb record, so it sits at section 5 step 9.3, after
  every authority decision: a caller who may not write learns nothing of the record's declarations. A getter that
  throws is `503`; a null or non-object `declarations` proceeds.
- #293: a deploy whose `calls` names a record whose header getter throws (`503`) or whose `declarations` is null or not
  an object (`500`) is refused with that answer and writes nothing. It sits in the call-graph resolution, step 9.4,
  after authority; a throw there is a refusal, never a rejection of `core.fetch`. Such records are also left out of
  discovery and the MCP listing, and `meta` answers for them as above (ADR 0025 section 7).
- A record from a shared store this core did not write reaches the binding decision as an `Access` (section 9) and
  the cascade as a header checked by `checkedHeaders`.

## Threat model

The attacker is an authenticated principal who sends any request with the credential it holds, the author of a verb
that other principals invoke, a writer of object members and `$policy` (including a shared store this core did not
write), or the anonymous caller.

- Root scope. A non-operator is refused, in every mode, whether or not a verb is defined there; the refusal reads
  nothing stored, so it reveals nothing. Operator status comes from configuration and the subject alone, never for
  the anonymous principal, and the predicate never sees a role, group, scope or claim it could be fooled into
  trusting.
- Binding on another principal's object. Refused: `403` to a reader, the absent answer to a non-reader. A
  `{id}`-first pattern, which would reach every top-level object, is refused to everyone under `strict`.
- Creating an ancestor above another principal's objects, then binding there. Refused by the guard; the bounded read
  answers exactly as a found one.
- Racing a delete and re-creation of an object to land a binding on the new owner's object. `putBound` fails when the
  anchor's version changed, and a cascade's last step fails when a deploy landed after it read the object.
- Deleting another principal's object to clear its path. The cascade needs the caller to own every anchored verb and
  the object's `write` rule to admit the caller, and only the anchor's owner can bind there, so a caller with no
  right to the object's verbs is refused with nothing removed.
- Probing existence. A non-reader gets the absent answer from one access read; content refusals precede the binding
  answer (choice 4A) and the root-scope and `{id}`-first refusals read nothing stored.
- A verb's author. A verb runs with the invoking caller's authority (l.1705-1712), so a definition reaches only what
  that caller may do. `strict` limits where an author can bind to objects the author owns. A principal who creates an
  object below someone else's accepts that ancestor owner's definitions; the draft says so (l.2301-2302).
- A verb's own writes. A create through the object import is under the guard with no exemption; a verb cannot deploy,
  and its delete of an object removes no verb (section 7).
- Object values. A malformed `Access` is `503`; `owner: null` passes no authenticated caller's binding check and is
  foreign to the guard.
- Cost. Under choice 4A a refused caller has its component compiled, the same work as a deploy on its own object.
  The guard reads at most 1001 records. The cascade lists only verbs the anchor's owner bound. The memory store's
  guard passes over the keys below the path, or below its eighth ancestor when the path is deeper.

The binding layer only refuses. It grants no principal anything, so no attacker gains more than the authority of the
caller whose request runs.

## Runtimes

The core changes are plain TypeScript with no runtime API, so they hold on Node (the pool and in process), Deno, Bun
and workerd. `memoryStore` runs everywhere. store-sql's tied write runs on `node:sqlite` and `better-sqlite3` (Node),
`bun:sqlite` (Bun), D1 (workerd) and Postgres through `pg` or `postgres.js` (Node, Deno, Bun). No Dynamic Workers
driver exists, and nothing here needs one. No dependency is added.

## Alternatives considered

- A separate owner-bound mode beside `strict`: ruled out on #244 for the draft's own mode.
- `auto-create` at release: ruled for later, under the same option.
- The binding answer before the body and the compile (choice 4B): l.1015-1020 as written. It stays one moved call if
  spec question 1 is ruled for it.
- An ordered compare-and-set without a new store member (write the verb, then bump the object with a compare-and-set,
  and delete the verb if the bump fails). It needs no interface change, but a crash or store failure between the
  write and the compensating delete, during a concurrent cascade, leaves a verb on an absent object, which the next
  creator of that path inherits against l.1696-1698.
- restactd's in-process object lock: instances that share a store (the `etagKey` note in `CoreOptions`) would not see
  each other's locks.
- A `list()` scan for the cascade: every object `DELETE` would cost the whole catalog, which any deployer can grow, the
  cost ADR 0021 removed from resolution.
- A walk of `children` for the guard: one store call per node, up to a thousand calls per create on an async driver.
- An invocation-time test of the anchor's owner: resolution would depend on stored data (l.851-852).
- The whole principal for `operator`: choice 2.
- Deleting the object before its verbs in the cascade: a failure part-way leaves verbs on an absent object.
- `implicit` as the default under authentication: l.360.

## Consequences

- An authenticated host is `strict` by default. A deploy needs its anchor first (`PUT /act/demo` before
  `demo:greet`), and a root-scope deploy needs an operator.
- A host with its own store pair and authentication fails construction until its stores implement `putBound`,
  `anchors`, `anchored` and `foreignBelow`, or it sets `objectBinding: "implicit"` and accepts the warning.
- A deploy bumps its anchor's version, so a data-plane write racing it on that object can lose its compare-and-set
  and retry; a busy anchor can make a deploy answer `409` `conflict` after three attempts. Entity tags do not change.
- An object `DELETE` under `strict` costs a listing plus one `deleteBound`, or one delete per anchored verb on a store
  without it. There a failure part-way leaves the object with some of its verbs removed, each one the caller was allowed
  to remove.
- A create under `strict` with authentication costs one bounded read, and a held create a second one (section 8);
  creating an object above more than 1000 objects is refused even when the caller owns them all.
- Switching a store that holds verbs from `implicit` to `strict` re-checks nothing. A verb on an absent anchor waits
  for its anchor. A verb on an object another principal owns keeps running there, and the object's owner can remove
  neither the verb (it needs the verb owner's authority) nor the object (the cascade is fail-closed) until that store
  is cleaned under `implicit`. The core README says so; #305 tracks an audit helper and restact/restact#207 asks
  the spec.
- Under `implicit` the only changes are the root-scope gate and choice 12.
- store-sql gains `Driver.batch` and `D1Like.batch`, both optional; its schema does not change.
- ADR 0018's text that places #185 after the release is corrected (see "Documentation").
- The conformance run gains the two root-scope passes, and its counts and required features move.

## Spec questions

Filed 2026-11-28; none is worked around here.

1. Whether a server may answer a coupled-mode refusal (the `409` `object-binding`, the `403` for a foreign anchor,
   the non-reader answer, restact/restact#205) before a refusal of the request content that depends on nothing stored
   (a component that does not compile, source that does not parse, a body over the cap). l.1015-1020 has the content
   refusal given the same way whether or not the object exists; restactd answers its binding gate first. Choice 4 waits
   on this.
2. Which answer a `DELETE …:verb/code` gets under `strict` when its anchor holds no object: O l.975-976 gives
   `409` `object-binding` to "a write to a verb's `code` or `policy` property", and l.993 gives a `DELETE` at a path
   with no object `404`. restactd answers `409`. Filed as restact/restact#206, which also asks whether removal at an
   absent anchor should skip the binding check.
3. What a server does with existing bindings when its mode becomes `strict`: verbs on absent anchors and on objects
   another principal owns. The draft defines the modes and is silent on a change of mode. Filed as
   restact/restact#207.

For restact/restactd, not the draft: its binding gate tests ownership alone (`object_binding_gate_decide`), while
O l.262-264 also requires the caller to be authorized to write the object. Filed as restact/restactd#1834.

## Tests

Tests come first (test-engineer), then the implementation. Each line names what it proves.

- Defaults and construction: the configured default, the warning on an explicit `implicit`, `strict` with no
  authentication, the `TypeError`s for bad options and for a store pair without the section 6 to 8 members or with
  `anchors` naming another store.
- Root scope: `:v`, `{id}:v` and `{id}/x:v` through both entry points, in both modes; anonymous `401` first; an
  operator passes; no `operator` refuses everyone; the predicate sees an empty `roles`, `groups`, `scopes` and
  `claims`; a throw refuses; `policy` writes and deletes are not gated; operator removal; nothing is written on a
  refusal.
- Binding with two principals: existing and missing anchors, inherited and `{id}` patterns, `PUT …:verb/code` shadowing
  an inherited definition, `policy` writes and code deletes; `403` to a reader and a byte-identical `409` to a
  non-reader; an owner without `write` refused; `owner: null` refused.
- Order: every stateless refusal of section 5 before the binding answer; the root-scope `403` before the `{id}`-first
  `409`; the call-graph `400` after authority in both modes.
- A concurrent change of the anchor: a store wrapper deletes and re-creates the anchor under another owner between
  the decision read and `putBound`; the deploy re-decides and nothing is bound.
- Cascade: exact and anchored definitions removed, other objects' verbs kept; the fail-closed refusal removes
  nothing; a deploy that lands after the listing makes the cascade start again, with every verb and the object still
  there on a store with `deleteBound`; `implicit` leaves verbs in place.
- Guard: a data-plane create, an unbuffered `setAt` (a catchable `ancestor-claim`), a held create at the call and at the
  commit, the bound, `/@shared` untouched, no guard without authentication or under `implicit`.
- `503` for a failing or malformed `getAccess`, `anchored` and `foreignBelow`, never a pass.
- Discovery: `objectBinding` and both tokens in each mode.
- Store contracts (`packages/core/src/contract`): `putBound` (either version stale is false and writes nothing; the
  bump changes the object's version alone), `deleteBound` where the store has it (a stale version or a racing `putBound`
  removes nothing), `anchored` (exact, `{id}`-descendants, not `ab` beside `a`, paging),
  `foreignBelow` (none, found, bound, `null` owners, `/ab` outside `/a`), run on `memoryStore` and every store-sql
  driver.
- Conformance: both root-scope checks pass with the operator token.

## Documentation

- ADR 0018: the "Alternatives considered" and "Consequences" text that places #185 after the release states that this
  record settles it before the release; #186 stays after the release. Its rulings stay as recorded, with a dated note.
- `packages/core/README.md`: an object-binding section (options, defaults, the warning, root scope and `operator`, the
  anchor, the cascade, the guard, the refusals of section 12, the store members, and the hazard of switching a store
  that holds verbs to `strict`), and the #186 line at its data
  properties section updated.
- The root README, both example READMEs and `examples/*/src/server.ts`: create the object before the deploy, and show
  `operator` for a root-scope verb.
- `packages/store-sql/README.md`: `Driver.batch`, `D1Like.batch` and the new store members with their costs.
- `docs/decisions/README.md` lists this record.
