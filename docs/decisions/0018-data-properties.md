# 0018. Declared data properties

[Decision records](README.md) · [Declared data properties](../../packages/core/README.md#declared-data-properties)

Status: Accepted, 2026-11-19, for #131. Implemented in P1 to P5, 2026-11-20.
Rulings on Q1 to Q9 under "Rulings" (Nathan, 2026-11-19). It amends ADR 0005 (`PUT` semantics, core-owned store
keys), ADR 0013 (the order of checks for an object write) and ADR 0014 (`properties`).

Amended by ADR 0022 (2026-11-25), section 4: section 6's failed read is `504`, not `503`, once the request deadline has
passed.

Amended by ADR 0025 (2026-11-25): section 7 step 3 changes as ADR 0013 section 6 does.

Amended by ADR 0033 (2026-11-30), for #166: section 7 step 14 gains the owner quota check.

Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): the longest object key the core sends at the default cap is 1034 bytes, `/@secrets/` and a
1024-byte name ([ADR 0030](0030-secrets-mount.md) section 2). A declared property has no part in a secret.

Amended by [ADR 0035](0035-write-scope.md) (2026-12-04), for #323: section 7 gains a step 5a after the path and name check and before the value check. A write whose target is outside the request's write scope is a catchable `forbidden` and reads no store. The target is the object's path, or the declaring pattern for a `shared` name.

Amended 2026-11-29 by [ADR 0027](0027-object-binding.md): that record settles #185 (object-binding modes and the
root-scope gate) before the release. Where this record places #185 after the release (the follow-up line under
"Consequences" and ruling Q1), read it as settled by ADR 0027. #186 (multi-tenant verb authors and `props`) stays after
the release. The rulings below stand as recorded.

## Context

The Objects draft's `data-properties` feature lets an object declare named properties with a scope, a write-once
flag, value inheritance, a default and a per-property `acl` (O l.978-1060), and its `put-null-removes` feature gives a
`null` member of a data-plane `PUT` the meaning of a removal (O l.1062-1122). restact-js implements neither. ADR 0013
records that every property is undeclared today: instance scope, never `final`, governed by the object's policy alone
(O l.1044-1046). Two of #43's cases need a declared property and moved here from #101 (ADR 0013 "Rulings").

Line numbers are to the drafts at restact/restact main 7459e88 (2026-11-19): `l.` for the core draft and `O l.` for
the Objects draft. The task named 254f20b; main has moved since. The data-properties section changed in three places:
`props` now has a defined wire shape (O l.1052-1060), `"$owner": null` is refused by the core draft on every server
(O l.1101-1105), and a `set` then `remove` buffered at a free path writes nothing (O l.1115-1119). ADR 0013 cites
254f20b. A verb, an object value and a request are untrusted. Host code, the stores and the host's configuration
among it, is trusted.

The requirements this record implements:

- Scope. An `instance` value is stored on the concrete object; a `shared` value is stored once for the declaration,
  and every instance reads and updates it (O l.991-996). A `shared` property is state of its declaration, not of an
  object: its writes are gated by its `acl` and `final` alone, and a read through an object path also needs that
  object's `read` (O l.1036-1037). A `remove` of a `shared` name skips the existence step (O l.788-789). `set-at`,
  `set-at-if` and `remove-at` refuse `shared` names (O l.534, O l.537-538, O l.607-608).
- `final`. A write to a set value, and a removal of a set value, MUST fail `property-final` (409) and change nothing,
  whatever value is offered (O l.998-1004).
- `inherit` and `default`. A read of an existing object that stores no value takes the nearest ancestor's stored
  value, then the `default`; with `inherit` false an absent value reads absent (O l.1006-1010). Neither applies to an
  object that does not exist, and an invocation's own buffered writes count toward existence (O l.1010-1016).
  Inheritance MUST be applied identically on the data plane and through the `object` capability, and an inherited
  value reaches a principal only if it could read the value on the holding ancestor directly (O l.1018-1024).
- `acl`. A read needs the object's `read` and the property's `read`; a write needs the object's `write` and the
  property's `write`; a property ACL MUST NOT admit a principal the object's policy refuses (O l.1026-1036). The
  defaults are `read: [public]`, `write: [owner]` (O l.1028-1029). A denied read behaves as absent; a denied write
  MUST fail `forbidden`, or as for an absent object to a caller who may not read the object, and MUST NOT mutate
  (O l.1037-1039). An `acl` naming an unknown action MUST be rejected (O l.1040-1042). `readers:` MUST be rejected in a
  rule for a single property (l.1580-1584).
- A write refused under `final` or `acl` MUST abort the invocation, discarding any other state changes it made
  (O l.1046-1048). Concurrent writers of a `shared` property MUST NOT lose updates (O l.1048-1050).
- Declarations are submitted as the server defines: derived from a schema, or through a `props` verb property with a
  fixed wire shape (O l.1052-1060). The core draft leaves data-property inheritance and overriding
  implementation-defined (l.885-888).
- `put-null-removes`: a `null` member removes the property and is authorized exactly as a write of that member, with
  authority decided before `final` or a precondition (O l.1062-1071). A `PUT` mixing sets and removals is one write; a
  `null` for an unset property changes nothing but the `PUT` still needs write authority; an all-`null` `PUT` at a free
  path creates an empty object; a removal never deletes the object (O l.1073-1081). `"$policy": null` removes the
  object's own policy with the authority writing `$policy` needs (O l.1083-1099). `"$owner": null` is `400`, as is a
  `null` for any other `$` name (O l.1101-1105).
- `set-at-if`: where a `get-at` would withhold the property for want of read authority, including the property's read
  `acl`, the server MUST NOT compare `expected` and MUST fail `precondition-failed` after the write-authority decision
  and before `final` (O l.535-557, O l.887-890).
- The core draft: a `PUT` is a full replace or a member-wise merge, and the server documents which (l.720-724); a `PUT`
  is one write, refused whole (l.739-742); a refusal that depends on nothing stored is unchanged by the non-reader rule
  (l.1013-1018); authority is decided before a precondition, a write-once check or the size limit (l.1005-1011); an
  entity tag covers the caller-readable member map with `$owner` and `$policy` (l.1750-1754).

## Decision

### 1. Declarations are host configuration

- `CoreOptions` gains `dataProperties`, a list of declarations. Each names a `pattern` (a verb pattern: literal
  segments and `{id}`, no leading `/`, `""` for the root), a `name`, and the draft's `scope`, `final`, `type`,
  `default`, `inherit` and `acl` with its `read` and `write` lists (Q1). An illustrative shape, not the implementation:

  ```ts
  // illustrative
  dataProperties?: readonly {
    pattern: string;
    name: string;
    scope?: "instance" | "shared";
    final?: boolean;
    inherit?: boolean;
    default?: Json;
    type?: string;
    acl?: { read?: string | readonly string[]; write?: string | readonly string[] };
  }[];
  ```

- `createCore` validates the list and throws a `TypeError` naming the entry's index for: a pattern the verb grammar
  refuses or longer than `maxPathBytes`; a `name` that is empty, begins with `$` or `@`, or is longer than
  `maxObjectBytes`; a `scope` other than the two; a non-boolean `final` or `inherit`; `inherit` on a `shared`
  declaration (O l.1016-1018); a `default` that is `null`, breaks the number rule or nests past depth 64; a `default`
  without `inherit`, since it would never be read (Q9); an `acl` member other than `read` and `write`; an `acl` list
  the object-policy parser refuses, or one holding `readers:` or `prop:` (this server does not advertise
  `prop-matchers`); a non-string `type`; a member other than `pattern` and the draft's declaration members, so a
  misspelt `acl` or `final` cannot fall back to public access (as the draft refuses for `props`, O l.1057-1060); two
  entries with one `pattern` and `name`. `type` is advisory and not checked. The parsed list is frozen at construction.
- The core does not expose `props`. `…:v/props` stays an unknown verb property, answered `404` as today (`verbPath`
  in `verbs.ts`).

### 2. Which declaration governs a name

The declaration in effect for a name on a concrete path is found as verb resolution finds a verb (l.844-873), with the
property name in place of the verb name: walk from the path itself up to the root; at the first level where some
declaration's pattern matches, take the most specific (a literal over `{id}` at the first segment where they differ).
`bestHead` in `path.ts` already does this for verb headers; it becomes generic over `{ pattern, name }`. The result
depends only on the configuration, never on stored data or the caller. The pattern of the declaration in effect is
its definition object (O l.993-995).

A name with no declaration in effect is undeclared: instance scope, never `final`, `acl` `read: [public]`,
`write: [public]`, so the object's policy alone decides (O l.1044-1046).

### 3. Evaluating a property ACL

- A property's `read` and `write` lists are parsed with the object-policy matchers (`policy.ts`) and evaluated for the
  caller's principal, the runs-as-caller principal of a frame (O l.1027-1028). The object-level decision (`decide` in
  `objects.ts`) is made first and is unchanged. The property decision is the conjunction of the two, so no declaration
  admits a principal the object's policy refuses (O l.1035-1036).
- For an `instance` or undeclared name, `owner` matches the object's `$owner`, or the caller at a path that holds no
  object, where the caller would be the owner (first-writer-owns, ADR 0005).
- For a `shared` name, `owner` matches no principal (Q5). The default `write: [owner]` therefore admits no one, and a
  `shared` declaration that should be written names its writers.
- For an inherited value, the child's declaration is evaluated with the holding ancestor's `$owner` (O l.1021-1024).

### 4. Data-plane reads

`GET` of an object builds its representation for the caller, and `PUT` reuses the same builder (section 5).

1. `getObject`, a store failure `503`, absent `404`, the object `read` decision refused `404`: unchanged (ADR 0005).
2. The own members: every stored member except a name whose declaration in effect is `shared` (section 8) and a name
   whose declaration's `read` refuses the caller (O l.1037-1038).
3. For each `instance` declaration in effect with `inherit` whose name step 2 did not give the caller, the inherited
   value. A stored member the caller may not read counts as absent (O l.1037), so whether the object stores a hidden
   value never shows in what the caller inherits (O l.1020; ruling, Nathan, 2026-11-19).
   The walk reads each strict ancestor once, nearest first, with `getObject`, and resolves every such name in the same
   walk. An ancestor H holds a usable value for the name when H's own members, built by step 2 for the caller at H,
   include it, and the child's declaration's `read` admits the caller with H's `$owner`. An ancestor that fails either
   test is skipped and the walk goes on (Q3 in "Spec questions"). The first usable value is the property's value; with
   none, the declaration's `default` when the child's `read` admits the caller with the object's own `$owner`. A store
   failure or an unparseable policy on any ancestor ends the request `503`: the walk never passes a fault to a farther
   holder.
4. The entity tag is computed, as today, by `ctx.etag` over the member map the caller receives, inherited and default
   values included, with the object's own `$owner` and `$policy` (l.1750-1754). A change to a member the caller may not
   read does not change the caller's tag. The `If-Match` and `If-None-Match` of a `PUT` or `DELETE` compare against
   the same tag, built for the requesting principal.
5. `Cache-Control: private` and `Vary` are sent when the object's `read` is not public, as today, and also whenever any
   declaration is in effect at the path, since the representation can then differ by caller.

An object that does not exist yields neither inherited values nor defaults (O l.1010-1013); step 1 has already answered
`404`.

### 5. Data-plane `PUT`: a member-wise merge with removals

`PUT` becomes a member-wise merge (Q2): the members the body names are written, the members it leaves out are kept, and
a `null` member removes its property. This supersedes the full-replace bullet of ADR 0005, and the core README states
it (l.720-724). A `PUT` whose only member is `$policy` still writes the policy alone and answers `204` (l.933-935).

The body:

- `readPut` returns the members to set, the names to remove, the `$policy` to write or a flag that removes it, and the
  `$owner` restatements. `"$owner": null` and a `null` for any other `$` name are `400` (`invalid-input`); an `@` name
  is `400` as today. `"$policy": null` sets the removal flag. A name both set and removed cannot occur, since a JSON
  object with a duplicate name is already `400`.
- A member or `null` whose declaration in effect is `shared` is `403` (`forbidden`) after the body is parsed and before
  any store call (section 8). It depends on configuration alone, so the non-reader rule does not change it
  (l.1013-1018).

The order, after the refusals that read no store (ADR 0005 step 1):

1. The access read (`getAccess`, else `getObject`). A store failure: `503`.
2. Authority. `$policy` or its removal needs the owner (l.925-931). Every other named member, set or removed, needs the
   object's `write` and the member's `write` (section 3). The authority covers every named member whether or not it is
   set, so a refusal never depends on presence (O l.1074-1075). A caller who may read the object and lacks authority
   gets `403`. One who may not read it gets the answer the same `PUT` gets at a path holding no object (l.989-1004),
   computed from the body with the caller as owner: `403` where a member `acl` refuses the caller there, else as
   ADR 0005 step 3 (`412` for `If-Match`, `413` for a body over the cap, else `404`).
3. A precondition, against the caller's tag (section 4), which needs the members (`membersAt`) and, where an `inherit`
   declaration is in effect, the ancestor walk. A caller who may not read the object: `If-Match` always fails `412`
   (l.978-987).
4. `final`: a named member, set or removed, whose declaration is `final` and that the stored members hold gives `409`
   (`property-final`). A removal of an unset `final` member passes and changes nothing (O l.1001-1002).
5. Size: the merged members over `maxObjectBytes` give `413` (`object-too-large`).
6. `putObject(path, next, version or null)`, where `next` holds the stored owner (or the caller on a create), the merged
   members, and the body's `$policy`, else the stored policy unless the removal flag is set. A lost race is decided
   again from step 1, as today.

At a path holding no object, a `PUT` whose members are all `null` creates an empty object, and `"$policy": null` is
treated as absent (O l.1076-1078, O l.1096-1099). A removal never deletes the object (O l.1078-1079). The core keeps
no requirement that an object carry a policy of its own, so a policy removal is never refused for that reason
(O l.1088-1091).

The answer is `201` on a create and `200` on an update, with the representation a `GET` by the same caller would get
after the write (section 4) and its tag, when the written policy admits the caller to read; otherwise the members the
body set and no tag, so a kept member the caller may not read is never echoed (l.978-987); a `PUT` of `$policy` alone,
or of its removal alone, answers `204` with no body. The size and the tag now depend on the stored members, so every
`PUT` past authority reads them (`membersAt`); ADR 0005 chose full replace to avoid that read.

### 6. Object-import reads

`get` and `getAt` read as the data plane does (section 4), one property at a time: the object's `read`, then the
property's `read`, then, for an unstored `inherit` property of an existing object, the ancestor walk and the default.
A refused read, an absent value and a non-existent object all return none (O l.515-517, O l.527-529). A read of the
bound path applies the frame's buffer, and a buffered set on a free path counts toward existence, so the frame's reads
of its own new object inherit (O l.1014-1016). A failure on any read, an ancestor's included, is the frame's `503`,
or `504` once the request deadline has passed (ADR 0022 section 4), whatever the verb does (ADR 0013 section 5). A
`shared` name reads the declaration's state (section 8).

`shape` and `shapeAt` list in `properties` exactly the names a `getAt` of the path by the caller would return a value
for, from committed state: the representation of section 4 and the `shared` names in effect with a set value the
caller may read, for an object stored at the path that the caller may read. This amends ADR 0014 section 1.

### 7. Object-import writes: the order of checks

This replaces the order of ADR 0013 section 6 for `set`, `setAt`, `setAtIf`, `remove` and `removeAt`. Each call returns
the error of the first step that fails.

1. The `object` grant: `forbidden`.
2. A function's frame: `forbidden-side-effect`.
3. A store that is not writable: `unsupported-feature`. Then, in an HTTP verb's frame, `setAtIf`:
   `unsupported-consistency`; then a path that does not parse: `unsupported-feature`.
4. The anonymous principal on a server with authentication configured: `unauthorized`.
5. The path and the name (ADR 0013 section 4): `forbidden`. Also `forbidden`: a `shared` name in `setAtIf`, and in
   `setAt` or `removeAt` naming a path other than the bound one (O l.534, O l.607-608). This reads configuration only.
6. The value and `expected`: `invalid-input`.
7. The access read of the target, or of the declaration's state for a `shared` name (section 8). A store failure or an
   unparseable policy: `unavailable`.
8. `remove` and `removeAt` of an `instance` or undeclared name: no object stored, with the frame's buffer applied:
   `not-found`. A `shared` name skips this step (O l.788-789).
9. Authority. An `instance` or undeclared name needs the object's `write` and the property's `write`; a `shared` name
   the property's `write` alone (O l.790-793). A `shared` name's authority needs no stored state, so it is decided
   before step 7's read of the record (core l.1005-1011: authority before a backend call). A refused caller who may read
   the object gets `forbidden`. One who may not gets the answer the same call gets at a free path (ADR 0013 section 8),
   which now evaluates the property's `write` with the caller as owner: `forbidden` where it refuses there. A `shared`
   refusal is `forbidden`, since it depends on no object.
10. `setAtIf` only: where an object is stored, the caller's read of the property, the object's `read` and the
    property's `read` on that object, both decided on the access read of step 7: `precondition-failed`, nothing
    written, whatever `expected` is (O l.541-557). This is #43's rule with the member `acl` added. An inherited value
    is never compared: `expected` is compared with the value the target stores.
11. The members at the access read's version; a moved version is a lost race, back to step 7.
12. `setAtIf` only: the comparison, `precondition-failed`.
13. `final`: a set or a removal of a property whose declaration is `final` and that is set, as the call sees it (the
    stored members with the frame's buffer for the bound path, or the declaration's state with the frame's shared
    buffer): `property-final` (409). A removal of an unset `final` property passes.
14. Size: `object-too-large`, as ADR 0013 step 13.

    Then the owner's quota, as ADR 0013 step 13 states it (ADR 0033): `quota`. Skipped for a removal.
15. The write: into the frame's buffer for the bound path, into the frame's shared buffer for a `shared` name, else
    `putObject` at the version read. A lost race goes back to step 7; the third is `conflict`.

Authority comes before every check on stored state, so a caller who lacks it learns neither presence nor `final`
(O l.800-801, l.1005-1011). A writer who may not read the property gets `precondition-failed` from every `setAtIf`
before `final` is looked at, which is #43's first case.

`property-final` joins the table of ADR 0013 section 9 with status 409 and one fixed sentence, and the settlement's
server-only codes, so a verb cannot attest it.

### 8. Shared state

- The values of the `shared` declarations on one pattern live in one record of the object store, keyed
  `/@shared/<pattern>` (`/@shared` for the root pattern). The core draft reserves `@`-prefixed names for internal
  storage, naming a `shared` property's state as its example, and a server refuses a client path with such a segment
  (l.597-602; ADR 0013 section 4 for a path a verb names), so no client and no verb reaches the key. The record is a
  `Stored` with owner `null`, no policy, and one member per set value. `maxObjectBytes` bounds it as it bounds an
  object (Q3).
- The record is not an object. No data-plane request reads or writes it: a `shared` name is left out of every `GET`
  representation and refused in a `PUT` (sections 4 and 5, Q4). Only `get`, `getAt`, `set`, `remove`, and `setAt` or
  `removeAt` naming the bound path, reach it.
- A read through an object path needs an object stored there whose `read` admits the caller, then the property's `read`
  with `owner` matching no one. At a path holding no object a shared read is none, as an instance read is, so whether an
  object the caller may not read exists never shows (core l.2172-2180; ruling, Nathan, 2026-11-20). A verb bound at a
  free path that reads a shared counter therefore reads none until an object is stored there; the frame's own buffered
  writes do not count.
- A frame's writes to `shared` names wait in a shared buffer per record key and commit when the verb returns, with the
  bound path's buffer (O l.1110-1113). The first time a frame reads or writes a record, it notes the version it saw, or
  that none existed. The commit writes each record with `putObject(key, next, that version or null)`. A version that
  moved since is `conflict` (409): the frame's answer, nothing more of its buffers commits, and the output is dropped
  (Q8). Records already written by that commit stay written, so a client that retries re-applies them. This is the
  optimistic concurrency of O l.1048-1050: of two concurrent read-modify-writes of one counter, one commits and the
  other fails, and no update is lost.
- All `shared` names on one pattern share one record, so concurrent writers of different names on it conflict with
  each other: a busy writer of one name can keep writers of another getting `409`.
- Shared records commit before the bound path's buffer, so a `conflict` leaves the frame's bound-object writes
  uncommitted. A bound commit refused after the shared commit (a policy changed against the caller during the verb)
  leaves the shared values written; at the `conditional` level that is the outcome O l.751-757 already allows.

### 9. A refusal under `acl` or `final` aborts the frame

A write refused because a property `acl` refused the caller (step 9, at the object or, for a caller who may not read
it, at the free path) or because of `final` (step 13) ends the frame (Q7). The core records the refusal as it records a
failed read (ADR 0013 section 5): every later object write and composed call is refused with the same code, the frame's
buffers are discarded, and the frame answers the refusal's status and code whatever the verb returns, after a failed
read and before every other outcome. A data-plane `PUT` is one request and is refused whole already.

A refusal by the object's own policy is not an `acl` refusal and stays catchable, as ADR 0013 decides. A write the verb
made at the call before the refusal (`setAt`, `setAtIf` or `removeAt` of another path; in an HTTP verb's frame `setAt` and
`removeAt` are held and `setAtIf` is refused) is already committed and stays, as at the `conditional` level any write at the call does (O l.753-757). A composed child's abort reaches its parent as
the child's failure through `compose`, which the parent may catch: the "invocation" of O l.1047 is the frame, as
`atomic-invocation` is a single verb invocation (l.1773-1777).

The bound path's commit decides each buffered write again on a fresh read (ADR 0013 section 7), now with steps 9 and
13. A `final` property that another invocation set during the verb therefore fails the commit `property-final`, so
write-once holds under concurrent first writes.

### 10. Discovery

The writable data-plane group of `core.ts` (`data-plane`, `atomic-conditional`, `typed-values`, `object-policy`) gains
`data-properties`, `put-null-removes` and `property-inheritance` (Q6). `default` values are served, but
`property-defaults` is not advertised until the draft ties it to a requirement (spec question 2). No object's
declarations are advertised (O l.983-984 makes that a MAY). A read-only store still applies the declarations to `GET`
and to the imports' reads.

### 11. Where the changes land

- `@restact/core`: a new `props.ts` (the configuration parse, resolution and the property ACL decision); `core.ts`
  (the option and the tokens); `types.ts` (the option's type); `policy.ts` (a property-ACL parser that refuses
  `readers:` and `prop:`, and `"$policy": null`); `path.ts` (`bestHead` generic); `objects.ts` (the representation
  builder with its inheritance walk, `GET`, `PUT` and the `DELETE` precondition; it stays there because it uses the
  data plane's decision and fault helpers); `objectImport.ts` (sections 6 to 9); `invoke.ts` (the abort's place among
  outcomes, the shared commit before the bound commit); `settle.ts` (`property-final`); `contract/objectStore.ts` (one
  case, section "Store contracts"); the core README.
- `@restact/runner`, `@restact/hono`, `@restact/express`, `@restact/store-sql`: no change.

## Store contracts

- The `ObjectStore` and `VerbStore` interfaces do not change. No new store method, no new column, no schema version.
- ADR 0005 says a store never sees a path the grammar refuses. That gains one exception: the core's own keys under
  `/@shared/`. The object contract suite gains a case: a key `/@shared/a/{id}` round-trips through `putObject`,
  `getObject` and `getAccess`, and `children("/a")` never lists it.
- The longest object key the core sends at the default cap grows from 1025 to 1033 bytes (`/@shared/` and a
  1024-byte pattern). The contract case "keeps the longest key the core sends" moves to 1033 bytes. ADR 0016 section 7
  shifts its object-key figures by 8 bytes; the Postgres index limit of about 2,400 bytes is unaffected.
- `@restact/store-sql` stores the record as any object: `members` is already JSON text, `parent` and `leaf` are
  computed from the key. Its schema stays at 1.

## Threat model

| Attacker controls   | Gains                                                    | Why it stays within the caller's authority                                                                                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code       | any path, name, value and `expected` within its deadline | each call is the data plane's object decision and the declaration's ACL for the frame's principal, so a property ACL only narrows; a `shared` name is reachable only from the bound path; an `acl` or `final` refusal ends the frame; a principal who may not read a property never has `expected` compared |
| a verb, as deployer | nothing new                                              | declarations are host configuration, so no deployer can narrow, freeze, hide or supply values on another principal's objects (O l.1177-1183)                                                                                                                                                                |
| an object value     | what a descendant's reader sees through inheritance      | an ancestor's value reaches a reader only when the reader could read it on the ancestor directly and the child's declaration admits it there; an ancestor that cannot be read fails the request `503`, never a farther value                                                                                |
| a request           | the members named in a `PUT`, `null` included            | every named member is authorized whether or not it is set; a `shared` name is refused before any store call; a non-reader gets the free-path answer computed from the body                                                                                                                                  |
| a concurrent writer | races with a write                                       | every write carries the version its decision read; `final` is checked again at the bound commit; a `shared` record commits only at the version the frame first saw                                                                                                                                          |

What remains disclosed:

- `property-final` tells a principal who may write a property and may not read it that the property is set, and nothing
  of its value. The draft accepts this (O l.1002-1004).
- Under merge, a writer who may not read an object learns from `413` roughly how large the stored object is. The draft
  accepts this (O l.1206-1215), and ADR 0013's Q3 ruling already did for the imports.
- A `GET` of an object with an `inherit` declaration in effect, and a `PUT` or `DELETE` of one with a precondition,
  costs one `getObject` per ancestor up to the nearest usable holder, so its time grows with the depth of the path and
  the size of the ancestors read. The path depth is at most `maxPathBytes / 2` segments;
  per-tenant quotas govern repeated requests (l.2115-2116).

## Runtimes

The changes are in the core and reach no runtime API. Configuration is in memory, so resolution is synchronous;
the ancestor walk and the shared record reads chain through `after`, so a `sync` store keeps every import
synchronous. The runtime matrix of ADR 0013 holds unchanged: Node with the pool on any store; Node in process, Deno,
Bun and workerd on a `sync` store; `path` alone elsewhere. No Dynamic Workers driver exists. The data-plane changes run
on every runtime.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process` on Node on Linux, is as Node with the pool: any store.

## Alternatives considered

- `props` as a verb property, as the reference host serves it. Resolution would need every declaring verb header on
  each data-plane request and each object call, which is a walk of `verbs.list()` on stores that page over every verb,
  or a new indexed `VerbStore` method and a store-sql column. Under the `implicit` binding mode any principal who may
  deploy at `{id}` could declare `final`, hidden or defaulted members across everyone's objects; the draft limits
  declaring only under the coupled modes (O l.1180-1183). Kept as a follow-up (Q1).
- Full replace kept. Once a `final` member is set, every `PUT` either restates it or omits it, and both are refused, so
  the object can no longer be written through the data plane. A member hidden by its read `acl` is erased by a reader's
  read-modify-write round trip. Authorizing the omitted members either refuses on presence, which a non-reader could
  probe, or needs `write` on every declared member.
- Full replace for undeclared members and merge for declared ones: neither of the two semantics the draft allows
  (l.720-724).
- Shared values stored on each instance: instances diverge and concurrent updates are lost.
- Shared values in the `VerbStore` record: there is no record without `props`, and each update would rewrite the code.
- A new `ObjectStore` method or a separate store for shared state: every store would need it, for state that fits an
  existing record.
- An inheritance walk that stops at the nearest holder even when the caller may not read it: the caller would then get
  absent where a farther or default value exists, which tells it that a nearer ancestor holds a value it may not read,
  more than direct reads tell it.
- A tag over every stored member: a change to a member the caller may not read would change its tag.
- An abort of the whole composition tree: the parent already handles a child's failure, and a tree-wide rollback needs
  the `transactional` level.
- Shared values in the instance representation of `GET` and writable by `PUT`: a `PUT` to any instance path, a free one
  included, would write state every instance shares, and a free path would gain an object.
- An undeclared `owner` for a `shared` ACL matched against the bound object's owner: the object need not exist, and the
  draft gates `shared` writes by the ACL alone.

## Consequences

- A host declares its data model in `createCore`. Changing it needs a restart; nothing in a request can change it.
- `PUT` merges. A client that relied on omission to remove members sends `null` for them. The README states the change.
  Every `PUT` past authority reads the stored members.
- Shared records outlive the declarations that wrote them: removing a declaration from the configuration leaves its
  record in the store, unread. `DELETE` of an instance never touches shared state.
- A `final` property is write-once for the life of its object; `DELETE` removes the object and the value with it, as the
  draft defines no rule for `DELETE`.
- A verb whose write is refused under `acl` or `final` cannot recover by catching the refusal.
- Two concurrent invocations that write one `shared` record: one commits, the other answers `409` (`conflict`). A
  client retries.
- The object contract suite and ADR 0016's key-length figures change by one case and 8 bytes.
- The conformance checks `OPT/DATAPROP-*` and `OPT/PUTNULL-FINAL` declare through `props`, so they cannot run here;
  they are outside `--profile core`. `OPT/PUTNULL-01` to `-05` can. `OPT/DATAPLANE-04` is in the Core document and
  skips at nightly-20261122 (restact/restactd#1767).
- Follow-up issues: #185 (object-binding modes and the root-scope gate) and #186 (multi-tenant verb authors and
  `props`), both post-release (Q1); the spec questions below, each filed in
  restact/restact once ruled.

## Spec questions

Candidate issues for restact/restact. None blocks this record; each choice above is the conservative reading.

1. What `owner` (and `prop:`) matches in a `shared` property's ACL. The draft calls `shared` state "state of its
   declaration, not of an object" (O l.1036-1037) and gives the ACL a `write: [owner]` default (O l.1028-1029), but
   names no owner for a declaration. The reference host uses the declaring verb's owner, which a server without `props`
   does not have.
2. `property-inheritance` and `property-defaults` are listed as tokens of the section (O l.150) and bound to no
   requirement. Nothing says what each covers, or whether `default` applies without `inherit`.
3. An unreadable nearest holder. O l.1006-1008 says "the nearest ancestor", and O l.1020-1024 says inheritance never
   reveals more than a direct read; only skipping an unreadable holder satisfies both. Whether the holder's own
   declaration also gates the value is unstated.
4. Which declaration governs a name: O l.993-995 cites "the resolution ancestor reached by the inheritance walk", which
   walks by verb name; for a property name the core draft says implementation-defined (l.885-888).
5. A full-replace `PUT` (l.720-724) cannot coexist with `final`, a hidden member or a `shared` member: omission is a
   removal the draft does not authorize (O l.998-1001 lists only `null`, `remove` and `remove-at`). Either a server
   with `data-properties` merges, or the draft defines omission.
6. Whether a `shared` value is part of an instance's data-plane representation and writable by its `PUT`.
7. Whether the entity tag's "caller-readable member map" (l.1750-1754) includes inherited and default values. Without
   them a conditional `GET` answers `304` after an inherited value changed.
8. "Discarding any other state changes it made" (O l.1046-1048) against a `set-at` that commits at the call and is not
   rolled back at `conditional` (O l.753-757), and whether "invocation" means the frame or the tree.
9. `remove-at` of the bound object is `remove` (O l.608-609); `set-at` of the bound object has no such sentence, which
   now decides whether it may write a `shared` name.

For restact/restactd, not the draft: its conformance `dp_props` sends `props` as a bare array and expects `204`, while
the draft now requires an object with a `dataProperties` member (O l.1054-1056).

## Rulings

Nathan, 2026-11-19, except where a line gives another date.

- Q1. Declarations are host configuration (`CoreOptions.dataProperties`), whose members are named as the draft's
  declaration so a later `props` source shares one validator and resolver. Long term, `props` and multi-tenant verb
  authors are the post-release spike #186, blocked by the binding-modes spike #185.
- Q2. `PUT` is a member-wise merge, superseding ADR 0005's full replace. restactd also merges.
- Q3. Shared state lives in the object store under core-owned keys `/@shared/<pattern>`, one record per pattern, with
  the contract exception and case of "Store contracts". The core draft names `@` storage for `shared` state as its
  example (l.597-602).
- Q4. `shared` names stay off the data plane: absent from `GET`, `403` in a `PUT`.
- Q5. `owner` in a `shared` ACL matches no principal.
- Q6. Advertise `data-properties`, `put-null-removes` and `property-inheritance` with the writable data plane, as
  restactd does. `property-defaults` waits for spec question 2.
- Q7. An `acl` or `final` refusal ends the frame, not the tree, and keeps writes already committed at the call.
- Q8. A shared record commits only at the version the frame first saw; a moved version is `409` `conflict`.
- Q9. A `default` without `inherit` is refused at construction.
- A shared read needs a stored object the caller may read, so it never tells a non-reader whether an object exists
  (Nathan, 2026-11-20; section 8).

## Tests

"stub" drives `core.fetch` or `core.invoke` with the stub runner of `object.helpers.ts`; "plane" drives `rig().call`
over the data plane; both pass `dataProperties` through `rig` and `objectRig`. "pool" runs JavaScript verbs on the real
runner.

Configuration and discovery (P1):

- construction: each refusal of section 1 throws a `TypeError` naming the index; a valid list constructs; the list is
  frozen, so mutating the caller's array afterwards changes nothing.
- resolution: on `a/b/c`, a declaration on `a/b` governs over one on `a`; `a/{id}` and `a/b` both match `a/b`, and
  `a/b` wins whatever the configuration order; `{id}/b` against `a/{id}` picks `a/{id}` (l.863-866); a root
  declaration governs a path nothing deeper declares.
- discovery lists the four tokens with a writable store and none of them with a read-only one.

Data-plane reads (P1):

- plane: a member whose `read` is `sub:alice` is in alice's `GET` and absent from bob's, and the two get different
  tags; changing it changes alice's tag and not bob's.
- plane: an `inherit` property absent on `a/b/c` reads `a/b`'s value, then `a`'s when `a/b` has none, then the
  `default`; a holder whose object `read` refuses bob is skipped for bob and not for alice; a holder whose declaration
  hides the name from bob is skipped; the child's `read: owner` evaluated with the holder's owner decides.
- plane: no inheritance for an object that does not exist (`404`); a store failure on an ancestor is `503`, as is an
  unparseable ancestor policy, and no farther value is returned.
- plane: a stored member whose name is declared `shared` is absent from `GET`; a response at a path with any
  declaration in effect is `private`; a conditional `GET` answers `304` until an inherited value changes.

Data-plane writes (P2):

- plane: merge: `{"b":2}` on `{"a":1}` gives `{"a":1,"b":2}`; `{"a":null}` removes `a`; `{"a":"9","b":null,"c":"3"}`
  is one write; a `null` for an unset member answers `200` and changes nothing else; an all-`null` `PUT` at a free path
  creates `{}` owned by the caller; removing the last member keeps the object and its owner.
- plane: `"$owner": null` and `"$x": null` are `400` with no store call; `"$policy": null` by the owner removes the
  policy and keeps the members (`204`), by a writer who is not the owner is `403`, by a non-reader the free-path
  answer; at a free path it creates `{}` with no policy.
- plane: a member `write: sub:alice`: bob, who may read, gets `403` and nothing changes; a bob who may not read gets
  the free-path answer, `403` only where the member `acl` refuses him at a free path too; authority is decided before a
  precondition and before `final` (`dataPlaneOrder.test.ts`).
- plane: `final` set: a restatement of the same value, a new value and a `null` are each `409` `property-final`, nothing
  changes; `final` unset: a set writes and a `null` passes; a writer who may not read gets `409` too.
- plane: a member named by a `shared` declaration is `403` with no store call, at a free path and on an existing object.
- plane: the merged members over the cap are `413` after authority; the `200` body equals the following `GET`, tag
  included; the full-replace cases of `dataPlane.test.ts` (l.193, l.419) and `nonReader.test.ts` (l.150) are rewritten
  to merge.

Object-import reads and #43 (b) (P3):

- stub: `get` and `getAt` of a member hidden by its `read` are none, as for an unset member and for an object the
  caller may not read; an `inherit` member reads as on the data plane for the same caller; after a buffered `set` on a
  free path the frame's `get` of an `inherit` member inherits.
- stub, #43 (b): a member `acl` `read: owner`, `write: public` on an object everyone may read and write: bob's
  `setAtIf` with `expected` equal to the stored value, wrong, and none each give `precondition-failed`, the value is
  unchanged, and no member is compared; alice's same calls compare.
- stub: `shape` and `shapeAt` list exactly the names `getAt` returns a value for, hidden members left out, inherited
  ones listed.

Object-import writes and #43 (a) (P4):

- stub: a member `write: sub:alice`: bob's `set` is `forbidden` and the frame answers `403` even when the verb catches
  it and returns; an earlier buffered `set` of another member is discarded; a later `setAt` is refused with the same
  code; an earlier `setAt` of another path stays.
- stub: a refusal by the object's policy stays catchable and does not end the frame (ADR 0013 unchanged).
- stub: `final` set: `set`, `setAt` and `remove` are `property-final` and end the frame; a second `set` in one frame
  after a first buffered `set` is `property-final`; two frames that set an unset `final` member at once: one commits,
  the other's commit is `property-final` (pool).
- stub, #43 (a): `final` and `read: owner` on `x`, set: bob, who may write and may not read, gets
  `precondition-failed` from `setAtIf` with `expected` equal, wrong and none, never `property-final`; alice, who may
  read, gets `property-final` for a matching `expected` and `precondition-failed` for a wrong one.
- stub: a non-reader without object `write` gets the free-path answer of ADR 0013 section 8, now `forbidden` where the
  member `acl` refuses at a free path; the answers are equal in code and message to that free-path call.
- stub: a verb that returns `property-final` itself is settled as a verb-returned server code (`422`).

Shared scope (P5):

- stub: a `shared` `count` set through `a/1` reads back through `a/2`; nothing is written under `/a/1` or `/a/2`, and
  one record is at `/@shared/a/{id}`; `remove` of it needs no object at the bound path.
- stub: `setAtIf` of a `shared` name, and `setAt` or `removeAt` of one at another path, are `forbidden` with no store
  call; `setAt` naming the bound path writes it.
- stub: the ACL alone gates a `shared` write: a caller the bound object's policy refuses writes when the ACL admits it;
  `owner` in the ACL admits no one, so the default `write` refuses everyone with `forbidden`, ending the frame.
- stub: a store that changes the record between the frame's first read and its commit makes the frame answer `409`
  `conflict` with its bound buffer uncommitted.
- pool: two concurrent bumps of one `shared` counter: one commits and the other is `409`; sequential bumps through two
  instances give 1 then 2.
- contract: the `/@shared` key case and the 1033-byte longest key, run by `memoryStore` and the store-sql backends.

## Dispatch

Each unit is test-engineer's failing tests, then ts-engineer, then code-reviewer, and lands green before the next that
depends on it. P2 and P3 may run in parallel after P1; P4 needs P3; P5 needs P4.

- P1, configuration, resolution, discovery, data-plane reads: `props.ts` (new), `core.ts`, `types.ts`, `policy.ts`,
  `path.ts`, `objects.ts` `get`. Tests: new `dataProps.test.ts` and `dataPlaneProps.test.ts`, `discovery.test.ts`.
- P2, data-plane `PUT`: `objects.ts` `readPut` and `put`, `policy.ts` (`"$policy": null`), the core README's `PUT`
  paragraph. Tests: new `putNull.test.ts`, `dataPlaneProps.test.ts`, `dataPlane.test.ts`, `dataPlaneOrder.test.ts`,
  `nonReader.test.ts`, `etag.test.ts`.
- P3, object-import reads, `shape`, `setAtIf`'s read gate: `objectImport.ts` `read`, `shapeOf`, step 10. Tests: new
  `objectProps.test.ts`, `objectCas.test.ts` (#43 b), `objectShape.test.ts`, `objectRead.test.ts`.
- P4, object-import writes for `instance` scope: `objectImport.ts` steps 9 and 13 and the abort, `invoke.ts`,
  `settle.ts`. Tests: `objectProps.test.ts`, `objectCas.test.ts` (#43 a), `objectWrite.test.ts`,
  `objectRemove.test.ts`, `objectCommit.test.ts`, `objectReal.test.ts`.
- P5, `shared` scope: `objectImport.ts` (the shared buffer and its commit), `invoke.ts` (commit order),
  `contract/objectStore.ts`. Tests: `objectProps.test.ts`, `objectCommit.test.ts`, `objectReal.test.ts`, the contract
  suite.
- P6, docs-keeper: the index row; pointers from ADR 0005 (merge, `/@shared` keys), ADR 0013 (section 6 replaced by
  this record's section 7), ADR 0014 (`properties`) and ADR 0016 section 7 (key lengths); the core README; the
  follow-up issues of "Consequences", including one for restactd's `dp_props` body.
