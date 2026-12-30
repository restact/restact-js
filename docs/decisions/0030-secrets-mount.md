# 0030. The mediated secrets mount

[Decision records](README.md) · [Secrets mount](../../packages/core/README.md#secrets-mount)

Status: Accepted by Nathan, 2026-11-29, for #339. It encodes Nathan's rulings of 2026-11-29 on #339 (D9 and D10 of the gap plan).
Amended 2026-11-30, for #339: section 4 step 6 keeps the minted ref when the store write throws or outlives the deadline,
and deletes it only on a lost compare-and-set (Nathan's ruling).
Amended 2026-12-01 (Nathan), for #339: section 4 step 2 gives a non-reader at a mount path the free path's answer, and
step 4 follows the quota check.
Amended 2026-12-22 (Nathan Byrd), for [#696](https://github.com/restact/restact-js/issues/696), by the rulings on
[restact/restact#294](https://github.com/restact/restact/issues/294#issuecomment-7829500672) and [restact/restact#348](https://github.com/restact/restact/issues/348#issuecomment-7960169143): the value is written by the server verb `seal` and no
longer by a `PUT`, and the name `seal` is reserved while a mount is configured. See the amendment of 2026-12-22.
Amended 2026-12-23 (Nathan Byrd), for [#847](https://github.com/restact/restact-js/issues/847): a call of `seal` on a mount
path from a verb, an MCP tool or `core.invoke` is `403`, and a query parameter on `seal` is refused without looking at
the reference. See the amendment of 2026-12-23.
Amended 2026-12-24 (Nathan Byrd), for [#866](https://github.com/restact/restact-js/issues/866): in a mount pattern `{id}`
matches any segment but an empty one, so the root path is never a mount path.
Amended 2026-12-26, for [#703](https://github.com/restact/restact-js/issues/703): section 6, a verb's delete at a mount path.
Amended 2026-12-26 (Christopher Byrd and Nathan Byrd), for [#969](https://github.com/restact/restact-js/issues/969) and
[restact/restact#418](https://github.com/restact/restact/issues/418): section 6, a verb cannot delete on a mount path.
Amended 2026-12-27 (Nathan Byrd), for [#982](https://github.com/restact/restact-js/issues/982): the option takes a host's own
lookup in place of a mount. See the amendment of 2026-12-27.
Every choice below waits for a maintainer's review.

References: #339, #76 (the features that use a secret reference, ADR 0032), #132 (verb object query, ADR 0031),
restact/restactd ADR-0087 (its backend trait and mount).

Draft citations: "C l." is draft-byrd-restact-connectors-00.md, "O l." is draft-byrd-restact-objects-00.md and "l." is
draft-byrd-restact-protocol-00.md, all at restact/restact a417865. Code references are to main at 7be66fa.

## Context

What the draft requires of a server that advertises `secrets-management`:

- A mount is an operator-configured route pattern over the object grammar. A `PUT` on a mount path that carries a
  `value` member forwards the value to an external secrets backend and persists metadata only. No path on the server
  returns the value (C l.140-147). Serving a method by passing a member's value outside the server is extension point
  E7, and the object's own policy still governs the method (C l.134-136, l.425-429).
- The object at a mount path is an ordinary governed object. Two members are reserved: `value` is write-only, never
  persisted and never returned, and `version` is mediation-owned and refused on every client write. A non-JSON `PUT`
  on a mount path is refused. A `GET` serves metadata only. A reference created this way is born with an explicit
  owner-only `$policy` set in its creating write (C l.149-155).
- A backend that cannot be reached is `503` `unavailable`, with no fallback to storing the value (C l.157-159).
- `"value": null` is `400` `invalid-input`; `version` is refused on every client write, `null` included; a `PUT`
  carrying `value` with any `null` member is refused. Under `put-null-removes`, `"$policy": null` on a mount path is
  `422` `invalid-input` (C l.161-166).
- The server advertises `secrets-management`; without it a client treats `value` as ordinary data (C l.168-169).
- A verb's `set`, `set-at`, `set-at-if`, `remove` and `remove-at` refuse with `forbidden`, at the step that reads
  nothing stored, any member the server reserves at that path, such as `value` and `version` on a mount path
  (O l.789-796).

What main does:

- `put` in `objects.ts` merges the body's members into the stored ones, writes them with a compare-and-set on the
  access version (`retrying`, `ATTEMPTS` = 3), and echoes the written members in the response body. The entity tag
  is computed over the members the caller may read.
- A body that is not JSON is `415` `invalid-input` as soon as it is known to be non-empty (`readPut`), since the core
  does not advertise `binary-values`. `put-null-removes` is advertised (`core.ts`), so `"$policy": null` removes the
  policy today.
- Only the owner writes `$policy`; at a free path the caller would be the owner and may set it in the creating write.
- The object import refuses names in the `$` and `@` namespaces (`objectImport.ts`). Nothing else is reserved.
- The MCP facet has `get_object` and `list_objects` and no write tool (`mcp.ts`).
- No secrets code exists.

The rulings (Nathan, 2026-11-29, #339):

- D9: the host supplies a `SecretsBackend`; the package ships `memorySecrets()` for development. store-sql gets no
  secrets table.
- D10: the `secret-*` codes (`secret-not-bound`, `secret-not-mount`, `secret-denied`, `secret-too-short` and the
  rest) belong to the features that use a secret reference and move to #76. C l.253-286 lists them under
  `mediated-egress`, `llm-connector`, `webhook-connector` and `webhook-verification`. This record covers the mount
  itself: write-only values, owner-only birth and the reserved members.

## Decision

### 1. The `secrets` option

`CoreOptions` gains one member (illustrative):

```ts
// Illustrative only.
secrets?: { mounts: string[]; backend: SecretsBackend };
```

- `mounts` are definition patterns in the object grammar: concrete segments and `{id}` wildcard segments, the form
  verb routes use (ADR 0021). A path is a mount path when it has exactly as many segments as a pattern and every
  concrete segment matches. The draft's `{ws}` and `{name}` are illustrative; the core accepts `{id}` only. An
  ancestor or a descendant of a mount path is an ordinary path.
- `createCore` throws a `TypeError` when `secrets` is present and `mounts` is empty, a pattern does not parse, two
  patterns are equal, or `backend` lacks `put`, `resolve` or `delete`. The feature is never half on.
- Without `secrets` the feature does not exist: no token, no reserved member, and `value` is ordinary data everywhere.
- The mount patterns are not advertised (as restactd ADR-0087 D7). A client knows its own path convention.

### 2. The backend seam

```ts
// Illustrative only; the implementation owns the real signatures.
type SecretRef = { path: string; version: string };
interface SecretsBackend {
  put(ref: SecretRef, value: string, opts?: { signal?: AbortSignal }): Promise<void>;
  // Core-internal consumers only (#76). No route and no import reaches it.
  resolve(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  // Idempotent: an absent ref counts as deleted.
  delete(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<void>;
}
```

- A value is keyed by the reference's concrete object path and a version together. Each mediated write stores a new
  key, so two writers never overwrite each other's value, and a version planted in metadata can name at most another
  version of the same path, never another reference's value.
- `value` crosses the seam as a string. The mount refuses any other JSON type with `400` `invalid-input`, as
  restactd does (Nathan, 2026-11-29, question 3). A consumer that needs text, such as a webhook key, needs no
  type check of its own.
- `resolve` has no caller in this record. Its first consumer is #76, which reads the reference's metadata through the
  policy engine first and then resolves `{ path, version }`.
- Every call receives the request's `AbortSignal` (#240) and runs under the request deadline (ADR 0022).
- `memorySecrets()` lives in a new `packages/core/src/secrets.ts` and is exported from the core index. It keeps a map
  of strings in the core's own heap and is documented as development only and not persistent.
- A backend contract suite in `packages/core/src/contract` (beside the store contracts) states the seam: `put` then
  `resolve` returns an equal value, two versions of one path are independent, `delete` of an absent ref succeeds,
  `resolve` of an absent ref is `undefined`. A host runs it against its own backend.

### 3. Versions

The core mints the version: 128 random bits from `crypto.getRandomValues`, base64url without padding (22
characters). It is an opaque string. A client detects a rotation by a change of `version` or of the entity tag; the
version carries no order.

### 4. A `PUT` at a mount path

The mount rules add steps to `readPut` and `put`; every existing step keeps its place.

1. Body refusals that depend on nothing stored, beside the existing ones in `readPut` and before any store read:
   - a `value` member that is `null` or not a string: `400` `invalid-input`;
   - a `value` member together with any `null` member, `$policy` included: `400` `invalid-input`;
   - any `version` member, `null` included: `400` `invalid-input`, pending question 1;
   - `"$policy": null` without `value`: `422` `invalid-input`, where `put-null-removes` would otherwise remove it;
   - a non-JSON body: the existing `415` `invalid-input`, which already meets C l.153 because `binary-values` is not
     advertised. If #132's binary values are ever advertised, a mount path keeps refusing a binary write.
2. The existing authorization unchanged: the anonymous `401`, the `write` gate, the owner-only `$policy` and
   `$owner` rules, the non-reader answers, preconditions, `final` and the size caps. The `value` member counts
   toward the body cap as any member does. The non-reader answer at an existing mount path is the free path's, as the
   draft's non-reader rule requires: the section 5 birth refusal, then the size cap, then the ancestor-creation guard
   (`409` `ancestor-claim`) where it is on, then the owner quota, measured over the members a create would write
   (`version` included when the body carries `value`), and only then not-found. A caller who may not read an existing
   object therefore learns nothing from the refusal that an absent path would not tell.
3. The birth policy of section 5 for a creating write.
4. When the body carries `value`: the core mints a version and calls `backend.put({ path, version }, value)` after the
   owner quota check. A throw
   or a rejection is `503` `unavailable` (`504` past the request deadline, as `unavailable` answers), and nothing
   is written to the store.
5. The metadata write through the existing compare-and-set: the merged members without `value`, with `version` set
   to the minted one when the body carried `value` and kept otherwise. A `value` member already stored at the path
   (written before the mount was configured, or by a store this core did not write) is dropped by every write at a
   mount path.
6. A lost compare-and-set deletes the minted ref best effort and retries through `retrying`; each attempt mints a new
   version. A store write that throws, or outlives the deadline, is `503` (`504` past the deadline) and keeps the
   minted ref and the previous one: the outcome is unknown, so the row may name either. This can leave one
   unreferenced version in the backend, which the host's sweep removes. Amended 2026-11-30 (Nathan).
7. After the metadata write lands, the previous version's ref, if any, is deleted best effort. Its failure does not
   change the answer: the rotation has committed.
8. The response body and the entity tag are built from the metadata only. Both branches of today's echo (the
   represented members, and `body.members` for a writer who may not read the result) omit `value`.

A `PUT` without `value` is an ordinary write of the other members, such as the `connectors` and `verifiers` members
that #76 reads, or an owner's `$policy` grant. It leaves `version` and the backend unchanged.

A refused or failed request never echoes the body. Problem details carry fixed texts. A backend's error message never
reaches a response, a log line, a problem detail or a verb result, since a client library's message can quote the
request it failed to send; a diagnostic names the path and the operation only.

### 5. Owner-only birth

Every creating write at a mount path is born with an explicit owner-only policy in the same store write:

- A creating write that carries no `$policy` gets `{ "read": ["owner"], "write": ["owner"], "delete": ["owner"] }`
  written with it.
- A creating write whose `$policy` lets any matcher other than `owner` read, write or delete is refused with `400`
  `invalid-input` (SQ5), on every create at a mount path. restactd answers `400` for `$`-members alongside `value`. One
  that admits the owner alone stands.
- The rule covers a creating write with or without `value`, and a create by a verb's `set-at` or `set-at-if` at a
  mount path (section 7). The draft binds a reference "created this way"; covering every create leaves no object at a
  mount path that was ever more widely readable, whichever write made it.
- A `value` write onto an existing object at a mount path that has no `$policy` of its own writes the owner-only
  policy in the same write when the writer is the owner, and is refused otherwise: `403` `forbidden` to a reader and
  the absent answer to a non-reader. Such an object predates the mount or came from another writer; restactd ADR-0087
  D6 item 6 has the same rule, so that a planted object never holds a value under a policy its owner did not choose.
- After birth the owner widens or narrows the policy through the ordinary `$policy` write. A `read` grant lets
  another principal see the metadata and, under #76, use the reference; it never returns the value.

The stamp is written by the core, not supplied by the caller, so it is the caller's own authority: the caller owns the
new object and could have written that policy itself.

### 6. `GET`, listing and `DELETE`

- `GET` serves the metadata through the existing representation. At a mount path the representation never holds
  `value`, even one stored before the mount was configured, and takes `version` from the stored member alone, never
  from a declared property's `inherit` or `default` (ADR 0018). The entity tag is computed over what is shown.
- The object listing, MCP `get_object` and `list_objects` go through the same representation.
- `DELETE` keeps today's authorization and non-reader answers. It then deletes the backend ref of the stored version,
  and only then the metadata (the backend-first order is confirmed, Nathan, 2026-11-29) with the existing
  compare-and-set on the access version. A backend failure is `503`
  with nothing removed. A lost compare-and-set re-reads and repeats, deleting the newer version's ref. A store failure
  after the backend delete is `503`; the reference then names a deleted value until a retry, which completes because
  a backend delete of an absent ref succeeds. Under strict binding the backend ref goes first, then the
  object and its anchored verbs in one step (`deleteBound`, ADR 0027 section 7); a store without that member has the
  verbs removed before the ref. A verb that runs as its owner refuses that `DELETE`; one
  deployed while the backend delete runs refuses it after the value is gone. The object then stays, its reference names
  a deleted value, and a `DELETE` completes once that verb is deleted. With `_cascade=refuse` (ADR 0027 section 7) the same
  holds for any verb.
- A verb's `delete` or `delete-at` of a mount path is always `forbidden`, decided from the path alone before any store or
  backend call, so the reference and the backend value stay. A removed value cannot be restored if the invocation fails
  later, and a verb cannot call `seal` either. A client's `DELETE` is as above (ADR 0013, amendment of 2026-12-26).

### 7. Object imports

At a mount path:

- `set`, `setAt`, `setAtIf`, `remove` and `removeAt`, and `setSubject`, `setSubjectAt`, `setBytes` and `setBytesAt`
  when the core grows them, refuse the names `value` and `version` with `forbidden` at O step 3. The mount match
  reads only the path and the configuration, so the refusal is the same whether or not an object exists.
- A verb's create of another member at a mount path is stamped with the birth policy at commit, as in section 5.
- `get` and `getAt` of `value` return none, since nothing is stored, and a legacy stored `value` is withheld as on
  `GET`. `version` is readable under the object's `read` policy, so a verb can notice a rotation.
- `shape` and `shapeAt` never list `value`. ADR 0031's `query` rows never carry it, and its ordering treats `value`
  as absent at a mount path.

The checks sit in `objectImport.ts`, which runs in the core for every executor, so the pool, the process executor,
the Dynamic Workers executor and the in-process driver refuse alike.

### 8. Discovery

`secrets-management` is in `features` exactly while `secrets` is configured. Nothing else in discovery changes.

### 9. Files

New `packages/core/src/secrets.ts` (`memorySecrets`, mount matching) and a backend contract under
`packages/core/src/contract`; `types.ts` (the option and the backend types); `core.ts` (validation, token);
`objects.ts` (the steps of sections 4 to 6); `objectImport.ts` (section 7); the core index export; the core README.
No fenced file is touched (`invoke.ts`, `settle.ts`, `texts.ts`, the runner).

## Threat model

The attacker is an authenticated principal sending any request, the author of a verb that other principals invoke, a
writer of object members and `$policy` (including a shared store this core did not write), or the anonymous caller.

- Reading a value over HTTP or MCP. The value is never in the object store, so no `GET`, listing, MCP call or entity
  tag can carry it. The `PUT` echo and the tag are built from metadata. A tag over the value would let a caller test
  guesses by comparing tags; it is never computed.
- Reading a value from an error. Problem details are fixed texts; backend messages are dropped.
- Reading a value from a verb. No import returns it, a verb has no reference to the backend, and a legacy stored
  `value` is withheld on every read path.
- Planting or replacing a key from a verb. A verb cannot write `value` or `version` at a mount path, on any executor.
- Forging a rotation. No client or verb write sets `version`. A planted `version` in a store this core did not write
  names at most another version of the same path, so it cannot point a reference at another reference's value.
- Creating a reference that others can read. Every create at a mount path is born owner-only in the same write, and
  a broader creating policy is refused, so there is no instant of wider readability.
- Substituting a value in someone else's slot. Writing `value` needs the object's `write` policy, which is the
  owner's alone at birth. A value write onto an object with no own policy is admitted only for its owner.
- Racing two rotations or a rotation and a delete. Each write has its own backend key and the metadata write is a
  compare-and-set, so the metadata names exactly one value that was written; the loser's key is deleted best effort.
- A backend that hangs or fails. Each call is bounded by the request deadline and answers `503` or `504` with
  nothing stored; the core never falls back to the object store.
- A caller outside the mount gets ordinary semantics.

The mount only refuses requests and moves the `value` member out of the store. It grants no principal anything, so
no attacker gains more than the authority of the caller whose request runs.

## Runtimes

The core changes are plain TypeScript. `crypto.getRandomValues` is present on Node, Deno, Bun and workerd, so the
record holds on Node (the pool, the process executor and in process), Deno, Bun and workerd, including the Dynamic
Workers executor. `memorySecrets` runs everywhere. The backend is the host's, and its runtime is the host's concern:
a Workers secrets binding, a KMS client or a vault client. A verb on the pool, the process executor or a Dynamic
Worker has no reference to the core's heap, so it cannot reach `memorySecrets`; the in-process driver runs only
under `trustedVerbs` (ADR 0019). No dependency is added.

## Alternatives considered

- An encrypted secrets table in store-sql (D9 option b): an in-repo production backend, but key management and a
  crypto design of our own, at least one more M slice. Ruled out by D9.
- The value as a member in the object store (D9 option c): breaks "never persisted".
- A version the backend mints, or a decimal counter as restactd uses: two concurrent writers would read the same
  counter and write the same backend key, so the metadata could name the other writer's value. A counter is safe only
  with an atomic increment in the backend, which every host would have to build.
- One backend key per path, overwritten on rotation: a lost race leaves the backend holding the loser's value under
  metadata that names the winner, and a delete racing a rotation can orphan a value the next creator of the path
  inherits.
- Deleting the metadata first, then the backend value best effort (the gap plan's sketch): a backend failure then
  answers `204` and leaves the value in the backend with no reference to find it again. The chosen order answers
  `503` and a retry completes. Its cost is a window in which the reference names a deleted value, which a #76
  consumer answers as `secret-unresolvable`.
- Refusing every caller-supplied `$policy` on a creating write (restactd ADR-0087 D6 item 3): it keeps one birth
  posture, but refuses an explicit owner-only policy that C l.154 describes as the normal case.
- Accepting any creating `$policy`: a caller could create a world-readable reference, against C l.154.
- The mount body refusals after authorization (the gap plan's sketch): the refusals depend on nothing stored, so
  putting them with the other body refusals saves a store read and gives the same answer either way.
- Serving the mount through native accessor verbs (restactd ADR-0087 D4): the core does not dispatch data-plane
  methods to accessors, and the built-in path keeps one authorization path.
- A `ping` at construction, as restactd checks its backend at boot: `createCore` is synchronous, and a failing backend
  already answers `503` per request with nothing stored.

## Consequences

- A host that configures `secrets` brings its own production backend; `memorySecrets` loses every value on restart.
- A value is a JavaScript string in the core's heap while a request runs and cannot be zeroized; it lives until
  garbage collection.
- A crash, a failed best-effort delete, a store write that throws, or a store write that outlives the deadline, between
  a backend `put` and the end of the request, leaves an orphaned backend value that no reference names. No path returns
  it; the backend keeps it until a host-side sweep.
- A legacy `value` stored at a mount path before the mount was configured stays in the object store until the next
  write there, though no read path returns it. The core README tells an operator to rewrite or delete such objects.
- A value-less create at a mount path, and a verb's create there, get the owner-only policy, which narrows today's
  default (`read: [public]`) at those paths.
- `"$policy": null` at a mount path answers `422` instead of removing the policy.
- The conformance run gains nothing until the conformance suite covers `secrets-management`.

## Open questions

These are spec questions of the gap plan (section 6) and one new one. Each is filed in restact/restact (SQ4 as #232,
SQ5 as #233, the `value` type as #234); none is worked around here, and each recommendation can change with the
answer. restactd aligns in restact/restactd#1850.

1. SQ4. C l.149 and l.161 refuse a client `version` write but give no status or code. Proposed: `400`
   `invalid-input`, the code of the neighbouring `null`-member rule. restactd ADR-0087 R1 refuses it without naming a
   status in the record; Filed as restact/restact#232.
2. SQ5. C l.154, "born with an explicit owner-only `$policy` established in its creating write", does not say whether
   the server imposes the policy or refuses a creating write without it, nor whether it binds a create without
   `value` or a verb's create. Proposed: the server imposes it when the write carries none, refuses a broader one
   with `400` `invalid-input`, and applies the rule to every create at a mount path. Filed as restact/restact#233.
3. New. C l.149 does not say which JSON types `value` may hold, while `secret-not-utf8` (C l.286) implies a stored
   value can be other than text. Decided by Nathan on 2026-11-29: `value` is a JSON string only, and a mount refuses
   any other type with `400` `invalid-input`, as restactd does (section 2). Filed as restact/restact#234 for the
   draft to say so.
4. Version identifiers. restactd writes `version` as a decimal counter from "1"; this record mints random identifiers
   (section 3). Raised in restact/restact#232.

## Slices

Each slice starts with test-engineer writing failing tests, then ts-engineer, then code-reviewer. The work depends on
#162's change to `objectImport.ts` landing first and blocks #76's PR-9.

1. Backend seam. test-engineer: the backend contract suite of section 2, run on `memorySecrets`.
   ts-engineer: the types, `secrets.ts`, the contract module, the index export.
2. Option and discovery. test-engineer: each `TypeError` of section 1; mount matching (exact depth, `{id}`, an
   ancestor and a descendant are ordinary); `secrets-management` present with the option and absent without it.
   ts-engineer: `core.ts` and the matcher.
3. Data plane. test-engineer, over HTTP through Hono and Express and through MCP: each refusal of section 4 step 1
   with no store call; the birth policy (imposed, owner-only accepted, broader refused `400`, value-less create
   stamped, value write onto an unprotected object by its owner stamped and by another refused); a backend that
   throws gives `503` with the object store unchanged; a backend that hangs past the deadline gives `504`; a store
   wrapper that fails the compare-and-set once shows a fresh version and the loser's ref deleted; rotation deletes
   the old ref; a value-less `PUT` keeps `version`; `DELETE` order and its retry after a store failure; a legacy
   stored `value` withheld on `GET`, listing and MCP and dropped by the next write; a declared `version` default not
   shown. A planted value is then searched for in the raw object store, every response body and header, every problem
   detail and the captured log, and is never found. ts-engineer: `objects.ts`.
4. Object imports. test-engineer, on the pool and in process: `value` and `version` refused for every write import at
   a mount path, the same whether or not an object exists; another member's create stamped; `getAt` of `value` none
   and of `version` readable; `shapeAt` never lists `value`. ts-engineer: `objectImport.ts`.
5. Documentation (docs-keeper): this record's status, a core README section (the option, the backend contract,
   `memorySecrets` as development only, the legacy-value note, the orphan residual), the CHANGELOG under Unreleased,
   and the D10 note on #339 for the coordinator.

## Amendment, 2026-12-22: the seal verb (#696)

The rulings are on [restact/restact#294](https://github.com/restact/restact/issues/294#issuecomment-7829500672) and [restact/restact#348](https://github.com/restact/restact/issues/348#issuecomment-7960169143). The draft citations here are
draft-byrd-restact-connectors-00.md at restact/restact 0a74498. Where the sections above differ, this section is what
the code does, except where it is marked as amended on 2026-12-23.

A secret travels only as the input of `POST <mount path>:seal`, with the body `{"value", "ifVersion"?}`. A `PUT`
that names `value` had two meanings, a secret on a mount path and plain data elsewhere, so a client that missed the
mount stored a secret without an error. A verb that does not exist stores nothing. The request, its refusals and the
reserved name are described in the [core README](../../packages/core/README.md#secrets-mount).

- Context and section 1. The mount patterns are advertised, as the routes of the `seal` entries. `createCore` also
  throws a `TypeError` when `secrets` is set and a native verb is named `seal`.
- Section 3. `ifVersion` is compared with this version; `"0"` stands for an object with none.
- Section 4. The `value` steps are `seal`'s. A `PUT` that names `value`, of any type and beside any member, is `400`
  `invalid-input` before any store or backend call. `seal` answers `200` `{"version"}` for a create and a rotation,
  with no representation and no entity tag. It calls the same `put` for authorization, birth policy, quota, size and
  backend steps.
- Section 4, step 4. A `seal` with a query parameter is refused `400` here, after the authorization, the size caps and the
  quota and before the backend call. The core draft wants the refusal only after the server has authorized the request
  ("Query parameters"), and for `seal` that decision is made from the reference's own policy, inside `put`.
  Amended 2026-12-23: superseded. The parameter is refused before the body is read (amendment of 2026-12-23).
- Section 4, step 6. The `ifVersion` comparison and the compare-and-set read one access version, so no new store method
  is needed. A lost race under `ifVersion` has already forwarded its value; the retry answers `412` and the value is
  deleted best effort.
- Section 5. The `value` write onto an object with no policy of its own is `seal`'s.
- Section 7. `shape` does not list `seal`, and no verb can call it. Amended 2026-12-23: a composed call of it on a mount
  path is `403`.
- Section 8. Discovery lists one `seal` entry per mount pattern to a signed-in, undelegated caller while the object
  store is writable. MCP `list_verbs` has none.
- Section 9. `seal.ts` is added; `verbs.ts`, `invoke.ts` and `core.ts` route, reserve and list the name. The sentence
  "No fenced file is touched" no longer holds: `invoke.ts` resolves no verb named `seal` while a mount is configured.
  Amended 2026-12-23: `invoke.ts` also refuses a call of the name before it resolves a verb.
- Reserved name. While a mount is configured, no verb named `seal` is deployed, run, listed or read, on any path. An
  owner can still remove one stored earlier with `DELETE`. Without `secrets` it is an ordinary name.
- `/modules` is the deploy route and holds no object, so a mount pattern that matches it has no `seal` there: `404`.
- Threat model. A verb cannot call, shadow, deploy or see `seal`, and a stored `seal` is never resolved, so a secret
  sent to it reaches no code. Residuals: a secret sent to another verb name reaches that verb; a secret in a query
  string is refused but a proxy may have logged it; a lost race or a failed delete can leave an unreferenced value. A
  signed-in caller who sends a query parameter gets `404` where a reference it may not read exists and `400` at a free
  path, so it learns that the name is taken without a write. Without the parameter it learns the same by creating the
  object. The core draft's order requires both answers.
  Amended 2026-12-23: the residual about the query parameter is gone. That caller gets the same `400` at both paths.
- Consequences. The conformance run seeds its webhook keys through `seal` from restactd v0.1.0-rc.2 on, and its
  `OPT/SECRETS-` checks run against the mount ([ADR 0008](0008-conformance-ci.md), amendment line of 2026-12-26).
- Open questions 1 to 3 are answered by the draft.

Alternatives considered:

- A second write path for `seal`. Lost: it copies the authorization rules of `put`, and the two would drift.
- Splitting `put` into phases. Lost: a refactor of the most security-sensitive function for no change in behaviour.
- A `403` for a composed `seal`, as restactd answers. Lost: property reads would need a second check, and it tells a
  verb more. Resolving the name to nothing covers every caller of the resolver with one line.
  Amended 2026-12-23: the `403` is chosen (amendment of 2026-12-23).

## Amendment, 2026-12-23: how a refused `seal` call answers (#847)

Nathan Byrd's ruling is on [restact/restact#361](https://github.com/restact/restact/issues/361#issuecomment-8009080908),
and [restact/restact#369](https://github.com/restact/restact/pull/369) puts it in the drafts. Where the sections above
differ, this section is what the code does. The requests are described in the
[core README](../../packages/core/README.md#the-seal-verb).

**A call that is not `seal`'s own HTTP request.** While `secrets` is set, a composed call, MCP `call_function` or
`call_action`, and `core.invoke` answer a verb named `seal` in the same way:

- On a mount path: `403` `forbidden`, with the detail `seal is called only by its own HTTP request, never by a verb or a
  tool call`. The answer is the same for every caller, and both MCP tools give it in place of the `405` for the wrong
  kind.
- Off a mount path, and at `/modules` when a mount pattern matches it: `404` `not-found`.
- A composed call that composition refuses first keeps that code: `403` `not-declared` for an undeclared edge, `413` for an
  input over the limit, `508` past the frame's fan-out, and on a mount path `403` `forbidden-side-effect` where the call
  is a side effect for its parent (a function or an HTTP verb composes it, or the edge is declared `function`).

No stored verb named `seal` runs, the store and the backend are not touched, and the input reaches no code, log or
ledger. Property reads (`/code`, `/meta`, `/policy`) keep the `404`. The `403` tells a caller that the path is a mount
path. Discovery lists the mount patterns to a signed-in caller, and the HTTP answer of `:seal` already shows the same to
an anonymous one (`401` on a mount path, `404` off it).

The alternative turned down is resolving the name to nothing for every caller, which answers `404`. Discovery lists
`seal`, so `not-found` for a listed verb misleads the caller.

**A query parameter.** `serveSeal` refuses it, `400` `invalid-input`, after the refusals that read only the request and
its credential (the anonymous `401`, `delegation-bound` and the write scope among them) and before the body is read, any
store read and any backend call. The answer therefore tells nothing about the reference: it is the same at an existing
and at a free path, whoever may read it. It wins over every refusal of the body, size, policy, `ifVersion`, ancestor
claim and quota. The core draft lets an extension that fixes a server-provided verb's parameters have the others refused
before authorization ("Query parameters").

## Amendment, 2026-12-27: a host's own secret lookup (#982)

Nathan Byrd approved the direction in [restact/restact#434](https://github.com/restact/restact/issues/434), which separates
using a secret from managing one. Webhook verification needs only the first. Until now `webhooks` needed this mount, so a
host with a vault had to copy each key into a backend under a path and version the core chose.

`secrets` takes one of two forms:

- `{ mounts, backend }`: everything above, unchanged.
- `{ resolve }`: a function of the host. It receives the secret's name, the principal and the use (for a webhook, the
  verb's route and owner) and answers `{ value }` or `{ refuse: "denied" | "not-bound" }`. The core README has the
  [contract](../../packages/core/README.md#your-own-secret-lookup).

**One internal call.** `secretLookup.ts` defines it, and both forms implement it: the built-in one reads the record, checks
`read` in its policy, then its `verifiers` list, then asks the backend; the host's one asks the function.
`webhookDeploy.ts` and `webhookDelivery.ts` use only this call, so a later feature that uses a secret gets both forms.

**Rules of the host's form.**

- The host decides both questions, who and what for. The core has no record of the secret to check either against.
- The two forms exclude each other, and `createCore` throws a `TypeError` for both. A backend passed as the option itself is
  refused as well: it has a `resolve` of its own that takes another argument.
- Nothing is cached: no value, no refusal and no failure. The built-in form can cache a key because the record's `version`
  names it and the checks still run each time. A secret deleted and created again has another version, which the core
  mints at random, so a key kept for the old one is never used for it, whoever owns it. A host's answer has no such name, and its decision is in the answer.
  Deliveries that arrive together do not share a call either, since one answer would then serve several uses.
- What the function throws is dropped, as a backend's text is: it may quote the key. A malformed answer is a failure
  (`503`), and a refusal in a form the core does not know reads as `denied`.
- The name is checked before the function is called, with the grammar restact/restact#434 gives a secret's name. The same
  deployment is then valid on a server of either form, and a host never receives `..` or an escape to interpret.
- With this form no mount exists: no token, no reserved member, no `seal`.

**Threat model.** The function is host code and trusted, as the backend is. A deployer controls the name. A sender without
the key can cause one call per request that carries well-formed, timely signature fields, where the built-in form
answers most from its cache; admission (ADR 0036) bounds how many run at once, and a host whose lookup is slow or billed
puts a cache inside it. A value lives in the core's heap for one delivery and cannot be zeroized, as above; the
decoded key bytes are overwritten.

Alternatives considered:

- A `resolve` that returns only the value, with the core checking permission. Lost: the core has no policy to check, so
  every host key would be open to every deployer.
- Asking the host for a version, to cache under. Lost: it leaves the core holding a key after the host withdrew it, for a
  gain a host can have by caching inside the function.
- A thrown error as the refusal. Lost: an outage would then read as a denial.
