# 0013. Object imports

[Decision records](README.md) · [Object imports](../../packages/core/README.md#the-object-import)

Status: Accepted, 2026-11-14, for #101. Implemented in dispatches D1 to D4. Rulings under "Rulings" (Nathan,
2026-11-14 and 2026-11-15).

Amended by ADR 0018 section 7 (2026-11-20): the order of checks for an object write is replaced; abort is in section 9.
Amended 2026-12-26, for #703: section 1 supplies `delete` and `deleteAt` under the `full` grant (see "Amendment,
2026-12-26").
Amended 2026-12-26 (Christopher Byrd and Nathan Byrd), for [#969](https://github.com/restact/restact-js/issues/969): the
amendment for #703, a verb's delete on a secrets mount (restact/restact#418) and at the commit (restact/restact#408).
Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): the amendment for #703 has no step 6 and no rule for a secrets mount. No verb can name a
secret ([ADR 0030](0030-secrets-mount.md) section 8), so there is no path to refuse.
Amended 2026-11-23 (Nathan), for #225: an HTTP verb's writes to other paths are held, not refused (see the amendment).
Amended by ADR 0025 section 5 (2026-12-19, #729): `object=allow` is `400` naming `object` on a host that grants no
object, and an omitted flag still deploys there.

Amended by [ADR 0035](0035-write-scope.md) (2026-12-04), for #323: section 6 gains the write scope check, step 5a of ADR 0018 section 7, after the path and name check and before the value check.

Amended by ADR 0033 (2026-11-30), for #166: step 13 of section 6 gains the owner quota check, section 8's free-path
answer can be `quota`, and the code table gains a `quota` row (`429`).

Amended 2026-12-04, for #404: section 8 computes a non-reader's answer with the free path's reads (the guard's probe and
the caller's own figure), in the order section 8 lists.

Amended 2026-12-27, for [#971](https://github.com/restact/restact-js/issues/971): a held write that would create an
object runs the ancestor guard and the owner quota at the call and again at the commit, and section 8's order for a
non-reader covers held writes too (ADR 0027 section 8, ADR 0033 section 8).

Amended by ADR 0022 (2026-11-25), section 4: a failed read is `504`, not `503`, once the request deadline has passed.

Amended by ADR 0025 (2026-11-25): sections 1, 2 and 6 and the code table: the functions a verb gets come from the host's tier (`full`, `read` or `none`); step 3's store check is gone, and step 1 covers the read tier.

Amended 2026-11-29 for #15 (accepted by Nathan): section 2 and Runtimes, the object imports in process on any store where the
engine has JSPI. See the amendment of 2026-11-29 (#15).

Amended 2026-12-13 (accepted by Nathan): the Runtimes list of the amendment of 2026-11-29, where Bun 1.4 and later
moves to the engines with JSPI. See the amendment before Tests.

Amended 2026-11-30 by ADR 0028: section 1 supplies `setSubject` and `setSubjectAt` under the `full` grant while the `identity`
option is configured.

Amended by ADR 0031 (2026-11-29), for #132: section 1's `query`, `getBytes` and `getBytesAt` bullet. `getBytes` and
`getBytesAt` are supplied and answer none. `query` is supplied under `full` and `read` where the store has `scan`, and
`verb-object-query` is advertised there. Without `scan`, `query` under `full` stays unsupplied and ends the invocation
`501`, and under `read` it answers a page with no rows.

Amended 2026-12-22 (ruled by Nathan), for #743: section 4. A path a verb names may have a segment holding `{` or `}`, in
every call that takes one. This replaces "no `{` or `}`" in the path rule, the consequence that a verb never names such a
path, and "braces" in the held-write list of paths that do not parse. An object path is not a pattern, and the data plane
stores and serves these paths, so a verb can now read and write each row `query` gives it. The brace is a literal
character, and the object's policy decides as for any path. A verb's route is not affected.

Amended 2026-12-30, for [#1096](https://github.com/restact/restact-js/issues/1096): how a held write meets steps 11 and
13 of section 6 (see "Amendment, 2026-12-30").

## Context

A verb reaches object data only through the `rest-act:plugin/object` interface (O l.471-601). The runner bridges every
function of it on both drivers and refuses each one `unsupported-feature` until the embedder supplies it
(`packages/runner/src/load.ts`, `runner.ts`). The core supplies `compose` and an HTTP frame's own imports (`invoke.ts`).
ADR 0005 shaped the `ObjectStore` for these imports and notes that an in-process import is synchronous. ADR 0007 and
ADR 0009 give a frame its principal, ADR 0010 the per-frame record of refusals, and ADR 0011 the rule that an HTTP
verb's writes wait for its status. This record fixes which functions the core supplies first, how each call is
authorized, how writes commit, and the `set-at-if` rule of #43.

restact-js does not implement `data-properties` (O l.757-833), so every property is undeclared: instance scope, never
`final`, and governed by the object's policy alone (O l.823-825). There is no property `acl`, `inherit` or `shared`
scope.

Line numbers are to the drafts at restact/restact 254f20b: `l.` for the core draft, `O l.` for the Objects draft and
`H l.` for the HTTP Verbs draft. A verb, an object value and a request are untrusted. Host code, the stores among it,
is trusted.

## Decision

### 1. Functions, tokens and the grant

- The core supplies `path`, `get`, `getAt`, `set`, `setAt`, `setAtIf`, `remove` and `removeAt`.
- `delete` and `deleteAt` are supplied under the `full` grant, with the token `object-delete` (amendment of
  2026-12-26).
- `setSubject` and `setSubjectAt` are supplied under the `full` grant while the `identity` option is configured (ADR 0028
  section 8). Without it they stay unsupplied and the runner's stand-in answers `unsupported-feature`. Both have result
  types, so a verb can catch that error, and only an uncaught one ends the invocation `501`.
- `getBytes` and `getBytesAt` are supplied and answer none, since no object holds a binary value (ADR 0031 section 1).
  `query` is supplied where the store has `scan`, with the token `verb-object-query` (ADR 0031); without `scan` it stays
  unsupplied under `full`, and its call ends the invocation `501` `unsupported-feature`, since it has no error return;
  under `read` it answers a page with no rows (ADR 0025 section 3). ADR 0014 supplies `shape` and `shapeAt`.
- ADR 0014 advertises the object tokens. `shape` and `shapeAt` carry no token of their own (O l.546-549), so they
  belong to `object-data-access`, and discovery lists only the tokens a server supports (l.1878). `object-data-access`,
  `object-self-path`, `object-cas`, `object-remove` and `object-delete` are advertised together once `shape` and
  `shapeAt` are supplied
  (Q1). Until then the supplied imports behave as their section says (l.1176-1178), and `requires=object-data-access`
  stays `501`.
- The reference profile's `object` grant flag (l.1029-1031) is accepted as `compose` is (ADR 0010 section 7, N4):
  `object=deny` stores `grants.object: "deny"` beside any `grants.compose`, `allow` stores nothing, and any other value
  is `400` naming `object`. Any stored `grants.object` withholds the grant. Without it `path`, `get` and `getAt` return
  none and every write is `forbidden` (O l.480-482, O l.627).

### 2. Drivers and stores

- `path` reads no store and is supplied to every frame.
- The other seven are supplied when `runner.asyncImports === true` or `objects.sync === true`. On the pool they run on
  the main thread and may await (ADR 0003, ADR 0010 section 4). In process they run on a `sync` store only. Elsewhere
  the runner's own refusal applies: a read ends the invocation `501`, and a write returns `unsupported-feature`, which
  the verb may catch (#15 tracks JSPI).
- One implementation serves both. It never awaits a value that is not a promise, so a `sync` store gives a synchronous
  import. A synchronous throw and a rejection both count as a store failure. A `sync` store that returns a promise
  makes the import return one, which the in-process runner fails as `host-error`, answered `500` (ADR 0005); when that
  promise rejects before the frame is settled, the failed read answers `503`, or `504` past the request deadline
  (section 5).

### 3. Authority

- Every call is decided for the frame's principal, the tree's frozen copy (ADR 0007, ADR 0009 section 3, l.1558-1561).
- The decision is the data plane's. The part of `put` in `objects.ts` that decides a body with no `$policy` or `$owner`
  (`parseStored` of the access read's policy, `admits` of `read` and `write` against the stored owner, `DEFAULT_RULES`
  with the caller as owner at a free path) becomes one exported function that `put`, the data-plane `get` and the
  imports call. Store reads go through `readAccess` (`getAccess` when the store has it, else `getObject`) and
  `membersAt`, both changed to return a value when the store does. A lost race uses `ATTEMPTS` and ends `conflict`, as
  `retrying` does. The anonymous test is `refuseAnon`'s condition.
- At a free path a write creates the object with the caller as owner and no policy (first-writer-owns, l.961, ADR
  0005). On an existing object a principal the `write` policy admits writes whether or not it may read (l.938-939). One
  who may read and may not write gets `forbidden`. One who may do neither gets the answer the same call gets at a path
  holding no object (core §non-reader, l.952-967): `not-found` only where that call would succeed there, else the
  free-path error (section 8).
- A read the `read` policy refuses returns none, the answer for an absent property (O l.490-492, O l.502-504).
- A function's frame reads and never writes: every write is `forbidden-side-effect` and nothing is written
  (l.732-737). A frame is a function's when its record's `kind` is `function`; a function composes only functions.
- An HTTP verb's frame writes only its bound object, held and committed after its status is known and only below
  `400` (H l.585-606, ADR 0011 section 8). A `setAtIf` there is `unsupported-consistency`; a `setAt` or `removeAt`
  of any other path is held per path and commits with the rest (amendment, 2026-11-23).
- The anonymous principal writes nothing on a server with authentication configured: `unauthorized` (l.1451-1454),
  answered `401` with the provider's challenge as `runVerb` already does. Reads follow the policy.

### 4. Values, names and paths

- A stored string reads as `text`; any other value reads as `json` in RFC 8785 form (`jcs`) (O l.492-496).
- A `text` value is stored as its string. A `json` value is parsed with the data plane's checks, split out of
  `parseObject` to accept any value: duplicate names, depth 64 and the number rule. A failure, or `null`, is
  `invalid-input`; a result that is a string is stored as that string (O l.494-496). `expected` is checked the same way.
- A name beginning with `$` or `@` is `forbidden` for a write (O l.509, O l.630-631) and none for a read. Members are
  defined as own properties, as `readPut` does, so `__proto__` is an ordinary name.
- A path a verb names (`getAt`, `setAt`, `setAtIf`, `removeAt`) loses one leading `/` and must pass the object half of
  `concreteRoute`: no empty, `.` or `..` segment, no `@` prefix, no `:`, `{` or `}`. It is never percent-decoded
  (l.589). The store key is `/` and the path, the key the data plane uses for the same object. A path that fails is
  none for a read and `forbidden` for a write, before any store call.
- The bound path is the concrete object of the route the frame was invoked on, never the definition's pattern
  (O l.477-489). `path` returns it, or none for an unbound verb. An unbound verb's `get` is none, and its `set` and
  `remove` are `forbidden`, since the root is no object.
- `getAt`, `setAt` and `removeAt` that name the bound path are `get`, `set` and `remove` (O l.544-545, O l.605-607).

### 5. Reads

`get` and `getAt` read with `getObject`, as the data-plane `GET` does (ADR 0005). A store failure or an unparseable
stored policy ends the invocation `503` `unavailable`, or `504` once the request deadline has passed (ADR 0022 section
4), out of reach of the verb's `catch`, since neither function has a result type: a failed read is never none (ADR
0006). A read of the bound path applies the frame's buffer (section 7) to the stored members, and it is still gated by
the `read` decision on what is stored: a principal who may not read the stored object reads none, even for a property it
set. With nothing stored, the buffer is the frame's own creation and reads back.

Once a read fails, every later write and composed call is refused `unavailable` at its first store step, and the frame
answers `503` (`504` past the request deadline) over any other outcome, a trap, a limit failure and a refused setter
included. `shape` and `shapeAt` follow the same rule (ADR 0014).

### 6. Writes: the order of checks

Every write runs these steps and returns the error of the first that fails, generalizing the order O l.624-650 sets
for `remove`:

1. The `object` grant: `forbidden`.
2. A function's frame: `forbidden-side-effect`.
3. A store that is not writable (ADR 0005): `unsupported-feature`. Then, in an HTTP verb's frame, `setAtIf`:
   `unsupported-consistency`; then a path that does not parse: `unsupported-feature` (amendment, 2026-11-23).
4. The anonymous principal on a server with authentication configured: `unauthorized`.
5. The path and the name (section 4): `forbidden`.
6. The value and `expected` (section 4): `invalid-input`.
7. The access read. A store failure or an unparseable policy: `unavailable`.
8. `remove` and `removeAt` only: no object stored, as the frame sees it with its buffer applied: `not-found`.
9. Authority (section 3): `forbidden` or `not-found`, or, for a caller who may neither read nor write, the free-path
   answer (section 8).
10. `setAtIf` only: the rule of section 8.
11. The members at the access read's version (`membersAt`). A moved version is a lost race: back to step 7.
12. `setAtIf` only: the comparison, `precondition-failed`.
13. The members after the write, with the frame's buffer for the bound path, as compact JSON, over `maxObjectBytes`:
    `object-too-large`. Skipped for `remove` and `removeAt`, which only shrink the object, and at the commit when only
    removals are buffered; a bound removal is checked again at the commit with the sets buffered beside it.

    Then the owner's quota (ADR 0033), where `ownerQuota` is set and the write grows a capped dimension past its cap,
    for the stored owner or, at a free path, the caller: `quota`. A failed usage read is `unavailable`. Skipped for
    `remove` and `removeAt`, and for a write that grows nothing. A held write that would create an object also runs the
    ancestor guard and this check at the call, before it is buffered.
14. The write: into the frame's buffer for the bound path, else `putObject(path, next, version or null)`. `false` is a
    lost race, back to step 7, and the third is `conflict`. A throw is `unavailable`.

A value or a name longer than `maxObjectBytes` UTF-16 units is never parsed. It carries to step 13 as
`object-too-large`, after authority, as a raw `PUT` body over the cap is refused before parse. A `json` value whose
compact form would fit is refused too: the cap applies to the text the verb sent, as to a request body.

Steps 1 to 6 call no store. Authority comes before every check on stored state (l.968-974).

### 7. Commit

- Writes to the bound path (`set`, `remove`, and `setAt` or `removeAt` naming it) wait in the frame's buffer: per name,
  the last value or a removal, the later call winning (O l.886). They commit when the verb returns successfully, in
  `runVerb` before its output goes anywhere. An HTTP verb's frame commits after its status is known and only when it is
  below `400`; a status of `400` or more discards them. A trap, a limit, an error return or a host failure discards them
  (O l.605-609, O l.646-647, l.983-985).
- The commit is one `putObject` of the object as it then stands with the buffer applied, run through steps 7, 9, 11, 13,
  its quota check and 14 again. A refusal there is the frame's answer and the verb's output is dropped; a composed
  child's refusal reaches its parent's `compose` call. Two invocations that write one property race, and the later
  commit wins (O l.603-605). With no object stored at commit and only removals buffered, nothing is written (O
  l.886-889); after a set and a remove of one name on a free path the frame sees no object, so a further `remove` is
  `not-found`.
- Outside an HTTP verb's frame, `setAt` and `removeAt` of any other path, and every `setAtIf`, commit at the call and
  are not rolled back when the verb later fails (O l.605-609, O l.618-621). In an HTTP verb's frame a `setAt` or
  `removeAt` of another path is held (amendment, 2026-11-23). A buffered write of a property a `setAtIf` wrote commits after it and
  wins.
- A write needs a writable store, and a writable store has `atomicConditional` (ADR 0005), so every version check and
  its write are one step. On a store whose `consistency` is `eventual` a read can be stale; a write decided on a stale
  read fails its version check and is decided again. The removal-only no-op writes nothing, so it checks no version: on
  an eventually consistent writable store a stale absent read can drop the frame's removals. No consistency claim
  changes, and `atomic-invocation` is never advertised, so the refusal of O l.618-621 does not arise.

### 8. setAtIf and #43

Required, word for word from #43 (O l.517-532). Where an object is stored at the path and a `get-at` of the same path
and name would withhold the property for want of read authority (the object's `read` policy, the property's read `acl`,
or any other bound on what the principal or its credential may read):

- do not compare `expected` with the stored value or with anything else stored with the object;
- fail with `precondition-failed` and write nothing, whatever `expected` is, none (`null`/`undefined`) included;
- decide this after the write-authority decision (a principal who also lacks write authority still gets `forbidden` /
  `not-found`) and before `final`, the size caps or any other check on stored state;
- decide whether the principal may read on the state the comparison would be made against, in the same atomic step.

The "`forbidden` / `not-found`" above holds only where the same call at a free path would succeed. A caller who may
neither read nor write gets exactly what the call gets at a path holding no object (core §non-reader, l.952-967; O
l.657-661), computed from the call's own arguments and the frame's buffer on empty state, in the free path's order:

- `not-found` for `remove` and `removeAt`, since a free path holds nothing to remove;
- `forbidden`, which ends the frame, where a property's write `acl` refuses the caller as owner (ADR 0018 section 7
  step 9);
- `precondition-failed` for a `setAtIf` whose `expected` is not none (a free path's empty state never matches it);
- `object-too-large` for raw text over `maxObjectBytes`;
- `forbidden` for the anonymous principal's `setSubject` once it passes the raw-text cap. A write the frame holds is
  refused here, before the frame's limits. An anonymous write measures no object size, so the size cap does not apply
  to it;
- `object-too-large` where the new object `{name: value}` would exceed `maxObjectBytes`. For a held write the same
  answer covers the frame's held bytes (the bound path's removals and the other paths' writes each have a budget)
  and its 64 held paths. The size counts the frame's buffer for a bound-path write other than `setAtIf`, and for the
  commit;
- for a write that is not held, and for a held write that is no removal: `ancestor-claim` where strict binding with a
  configured auth provider finds an object below the path with another owner (a `null` owner included) or more than 1000
  objects below, then `forbidden` for the anonymous principal's `setSubject`, then `quota` where `ownerQuota` is set and
  the write would take the caller's own figure past a cap (ADR 0033 section 8). The guard covers every unheld write,
  `setAtIf` included, and every held create;
- else `not-found`.

The only reads are the caller's own figure and the guard's probe of the paths below; none reads the hidden object's
members. This is the ruling of Nathan, 2026-11-15, under "Rulings".

An `expected` whose raw text is over the cap is never parsed and never matches, even where its compact form would equal
a stored value; that is the same raw-text cap as for values.

At a path that holds no object, `expected` is evaluated as for any caller: none matches and the write creates the
object under the usual creation rules.

Here the only read bound is the object's `read` policy. Step 10 decides it on the access read of step 7, at version V,
and refuses before `membersAt` runs, so the stored members are never compared for such a principal, and on a store
with `getAccess` never read. A principal who may read gets its members at V (step 11), its comparison against
them (step 12), and a write that carries V (step 14). A
policy change between the read and the write moves the version, so the write fails and the call is decided again from
step 7. `expected` matches by stored form: a string byte for byte, any other value by its `jcs` form, a string never a
non-string, and none only an unset property (O l.514-516). `setAtIf` always reads committed state, never the buffer.

### 9. Settlement

Each refusal is a fixed sentence per code that never names the path or the property, recorded in the frame's record as
the `compose` import records its own (ADR 0010 section 5), since a refused capability call raises its code in the tree
(l.1792-1803). One sentence per code keeps a non-reader's answer equal to the free-path answer.

| Code                      | Status | Raised by                                                                                   |
| ------------------------- | ------ | ------------------------------------------------------------------------------------------- |
| `forbidden`               | 403    | the grant, a path or name, a reader without `write`                                         |
| `forbidden-side-effect`   | 403    | a write in a function's frame                                                               |
| `unsupported-consistency` | 501    | a `setAtIf` in an HTTP verb's frame                                                         |
| `unsupported-feature`     | 501    | a path that does not parse in an HTTP verb's frame, or a read-only store                    |
| `unauthorized`            | 401    | an anonymous write on a server with authentication configured                               |
| `not-found`               | 404    | the free-path answer where that call succeeds; nothing to remove                            |
| `invalid-input`           | 422    | a malformed value or `expected`                                                             |
| `precondition-failed`     | 412    | a `setAtIf` mismatch; any `setAtIf` by a writer who may not read                            |
| `object-too-large`        | 413    | the members after the write over `maxObjectBytes`; an HTTP frame's held writes over a bound |
| `conflict`                | 409    | a third lost race                                                                           |
| `quota`                   | 429    | the write would grow a dimension of the owner's `ownerQuota` past its cap (ADR 0033)        |
| `unavailable`             | 503    | a store failure or an unparseable stored policy                                             |

### 10. Where the changes land

- `@restact/core`: a new `objectImport.ts` beside `composeImport`, built per frame in `runVerb` with the frame's
  refusal record, its route, its principal and the verb's kind; the commit in `runVerb`; the shared decision and the
  value-returning store reads in `objects.ts`; `parseJson` in `json.ts`; the `object` grant in `verbs.ts`; the core
  README.
- `@restact/runner`, `@restact/hono` and `@restact/express`: no change.

## Threat model

| Attacker controls         | Gains                                                     | Why it stays within the caller's authority                                                                                                                                                                                        |
| ------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code             | any path, name, value and `expected`, within its deadline | each call is decided by the data plane's function for the frame's principal; a function writes nothing; a refused non-reader gets the free-path answer; a writer who may not read gets `precondition-failed` from every `setAtIf` |
| a verb, as deployer       | its kind and `object=deny`                                | a kind of `function` only removes writes; a grant only withholds                                                                                                                                                                  |
| an object value or policy | what a verb reads back                                    | a value reaches only a principal the `read` policy admits; an unparseable policy fails closed `503`, never allow                                                                                                                  |
| a request                 | the bound object, the input and the credential            | `path` returns the object the caller named; the principal comes from the provider; the anonymous principal writes nothing where authentication is configured                                                                      |
| a concurrent writer       | races with a verb's writes                                | every write carries the version its decision read; a moved version is decided again; a `setAtIf`'s read decision, comparison and write hold at one version                                                                        |

A verb running for alice reads and writes what alice could through `GET` and `PUT` on the data plane, one property at
a time, and never touches `$policy` or `$owner`. Two disclosures remain. `object-too-large` tells a principal who may
write an object and may not read it whether the stored members and its value together exceed the cap (Q3). A read
costs a `getObject`, as the data-plane `GET` does, so its time grows with the object (ADR 0005); a refusal reads with
`getAccess`. One request can make many store calls within its deadline of at most 30 s: availability, which per-tenant
quotas govern (l.1871-1875).

## Runtimes

- Node with the pool: every supplied function, on any store.
- Node in process, Deno and Bun: every supplied function on a `sync` store, such as `memoryStore()`; `path` alone on
  any other.
- workerd: as in process. Durable Object SQL storage is synchronous and untested; KV and D1 get `path` alone until
  JSPI (#15). No Dynamic Workers driver exists.
- Node runs the full suite. The Deno, Bun and workerd smokes each deploy a verb that calls `path`, `get` and `set` on
  `memoryStore()` and read the stored result back.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process` on Node on Linux, supplies every function on any store, as the pool does.

## Alternatives considered

- Commit every write at the call: no buffer, but a bound-object write then outlives a trap or an error return, against
  O l.605-609, the order of O l.646-647 and the interface's contract that `set` persists only on success.
- One atomic write set for the frame: a store gives conditional writes per object (ADR 0005), so writes to two objects
  cannot commit as one at the `conditional` level.
- A decision of the imports' own: two copies of the policy decision drift, and the confused-deputy bound of O
  l.505-509 holds only while a call is decided exactly as a `PUT` is.
- Reads through `getAccess` then `getObject`: a second read for every reader, unlike the data-plane `GET`.
- The object import on every in-process store: an async store returns a promise, which the runner fails `500`, where
  the runner's own refusal gives a clean `501`.
- `object-data-access` advertised now with `shape` refused: a claim the server does not meet.
- `shape` and `shapeAt` in this increment: `children` has no page in the interface and needs a store method
  `memoryStore()` lacks, and `verbs` repeats discovery per path. They get their own record.
- HTTP actions that hold every write until the status: writes to two objects cannot commit as one, so a frame could
  answer `400` with some writes kept, which H l.601-602 forbids.
- A cap on object calls per frame, like `compose`'s 16: the draft sets no number, and the deadline bounds the calls.

## Consequences

- A verb bound to an object reads and writes it with the caller's authority on the pool, and in process on a `sync`
  store. Discovery does not say so until `shape` lands (Q1).
- Every frame carries an `object` import, so the test that pins an HTTP frame's imports lists `compose`, `object`,
  `request` and `response` (ADR 0011 section 8); there its writes, to the bound path and to other paths, commit only
  below `400` (amendment, 2026-11-23).
- The data-plane `put` and `get` call the shared decision; their behaviour does not change, and `dataPlane`,
  `dataPlaneOrder` and `nonReader` tests stay green unchanged.
- #43's cases for a `final` property and a member `acl` cannot be built without `data-properties`; they move to the
  record that adds it.
- A path holding a brace can be written through `set` when it is the bound path, and never named by a verb (#45).
- On the pool, a write at the call can land in the store after its frame timed out; at the `conditional` level that is
  the outcome of a write followed by a trap. A composed child's commit that starts before the tree deadline can also
  land after the parent has answered `504`; one that would start after it is skipped.
- Follow-up issues: `shape` and `shapeAt` with the four tokens; `data-properties` with
  #43's remaining cases; `query`, `getBytes` and `getBytesAt`.

## Rulings

Nathan, 2026-11-14:

- Q1. The four tokens are advertised together once `shape` and `shapeAt` are supplied, and none before.
- Q2. HTTP verbs read and never write in this increment. Replaced by the amendment of 2026-11-19, and for other paths by that of 2026-11-23.
- Q3. The size disclosure of the threat model is accepted, and the question goes to restact/restact.
- Q4. `remove` and `removeAt` ship in this increment as dispatch D4.
- #43 closes with D3. Its `final` and per-property `acl` cases move to the `data-properties` follow-up.

Nathan, 2026-11-15:

- A caller who may neither read nor write gets the free-path answer of core §non-reader (l.952-967); #43's
  "forbidden / not-found" holds only where the free-path call would succeed.

No spec change is needed: every MUST used here fits a server without restactd's write lock or transactions.

## Amendment, 2026-11-19

Nathan, 2026-11-19, replaces ruling Q2 (restact-js #130):

- An HTTP verb's frame writes its bound object. `set`, `remove`, and `setAt` or `removeAt` naming the bound path wait in
  the frame's buffer as for any action and commit as one conditional `putObject` after the status is known, only when
  it is below `400`. A status of `400` or more, an `invalid-verb-response`, a trap, a limit or an error return discards
  them. A refused commit after a status below `400` is the frame's answer and the verb's body is dropped; a composed
  HTTP child's refusal reaches its parent's `compose` call.
- `setAtIf` in an HTTP verb's frame, at any path, is `unsupported-consistency` (501), as the core draft's error table
  and restactd have it: the operation is not admitted at the server's consistency level.
- A write to any other path in an HTTP verb's frame, an invalid path included, and every write of an HTTP verb with no
  bound object, is `unsupported-feature` (501). The `ObjectStore` commits per object, so writes to two objects cannot
  commit as one, and H§http-commit forbids keeping any write before the frame returns. Replaced by the amendment of
  2026-11-23 for the paths that are valid.
- Both refusals make no store call. They come after the store-writable check and before step 4 of section 6.
- A function HTTP verb still writes nothing (`forbidden-side-effect`, step 2), and an HTTP verb still composes
  functions only.
- Holding writes to other objects until the status, as restactd does, needs a multi-object store transaction. That is
  out of scope here. Replaced by the amendment of 2026-11-23.

## Amendment, 2026-11-23

Nathan ruled on 2026-11-22 (restact-js #230), and the change is recorded on 2026-11-23 for #225. It replaces the third
and sixth bullets of the amendment of 2026-11-19 for a valid path:

- In an HTTP verb's frame a `setAt` or `removeAt` of a path other than the bound object is held per path, in the
  frame's buffer for that path, and applied at the commit only when the status is below `400`. At `400` or more, and on
  every other outcome that discards the bound writes, it is discarded with them. A path of an HTTP verb with no bound
  object is written the same way; `set` and `remove` there stay `unsupported-feature`, since the verb has no object.
- Each call is decided when it is made, with the checks a held bound write gets: authority, the property `acl`,
  `final`, the size cap and the anonymous refusal (`unauthorized`). A removal of a property at a path holding no object
  is `not-found`, and a held set at a free path makes the object exist for the rest of the frame.
- Reads see the buffer as they do for the bound path: `get` and `getAt` of a path with held writes return the held
  values over the stored ones, and the other paths are read from the store.
- `setAtIf` in an HTTP verb's frame is still `unsupported-consistency` at every path, and a path that does not parse
  (a dot segment, an empty segment, `:`, braces) is still `unsupported-feature`; both make no store call.
- The commit runs in this order: the shared records, the bound path, then each other path in the order the verb first
  wrote it. Each is one conditional `putObject`, decided again on a fresh read; a lost race is retried as for the bound
  path.
- A frame holds a bounded amount. The names and values of all its held writes to other paths share one budget of
  `maxObjectBytes`, a removal counting by its name and every entry counting a fixed 32 bytes more, over at most 64
  paths; the bound path's held removals, counted the same way, have a budget of `maxObjectBytes` of their own (its
  sets are bounded by the object they build). A call past a limit is `object-too-large` and catchable, and the frame
  goes on with what it holds. The commit checks the frame's deadline before each path other than the bound one
  and, past it, stops: the frame answers `504` `timeout`, and the writes already committed stay. For a component the
  frame's deadline is counted from the runner call, after the artifact step (ADR 0015 section 6), and a composed
  child's is bounded by its tree's.
- Two objects do not commit as one. The core advertises `conditional`, and the core draft asks for all-or-nothing only
  at `atomic-invocation`. A commit that is refused after an earlier one landed (a lost race that ends `conflict`, an
  `acl`, `final` or policy refusal decided again, a store failure) is the frame's answer, as a refused bound commit
  is after the shared records landed: the status and code are the refusal's (`409 conflict`, `403 forbidden`,
  `503 unavailable` and so on), the verb's body is dropped, and the writes already committed stay. The commit stops at
  the refusal, so the paths after it in that order are not written. The caller never gets the verb's own status when
  any held write was dropped.

## Amendment, 2026-11-29 (#15)

Accepted by Nathan 2026-11-29 for #15, under Nathan's rulings D11 (option a) and D12. It takes effect with PR-11 of the gap plan,
with ADR 0003's amendment of the same date. Section 2, as ADR 0025 amended it, and Runtimes change as follows.

Section 2:

- The in-process driver reports `asyncImports: true` where the engine has JSPI. There the seven functions are supplied
  on any store and may await, as on the pool, and ADR 0025's `asyncImports` rows give the tier: `full` on a writable
  store with `children`, `read` on a read-only store or one without `children`. The synchronous build keeps the
  `sync` rule above and ADR 0025's in-process rows.
- One implementation still serves both, and it still never awaits a value that is not a promise. In JSPI mode the
  runner awaits a promise from any store. A rejection is a store failure, answered as section 5 says. A store that
  never settles ends the call `timeout` at its deadline (`504`), and its late result is dropped (ADR 0003, amendment
  of 2026-11-29). "The in-process runner fails a promise as `host-error`" holds for the synchronous build only.
- The authority checks, the write buffer and the commit of sections 3, 6 and 7 do not change. They run in the import,
  as on the pool, and store error text still never reaches the verb.
- A component's object functions in JSPI mode wait on question Q15-1 of ADR 0003's amendment.

Runtimes, in place of the in-process lines:

- Node with the pool: unchanged.
- In process where the engine has JSPI: every supplied function on any store, such as the SQL store on Node and Deno,
  and D1 and Workers KV on workerd. Expected: Node 24 and later, Deno, and workerd (the `jspi-workerd` test of #314 W2
  runs the JSPI build there). The smokes pin which runtimes report `asyncImports: true`; this list is not assumed.
- In process without JSPI, or with `asyncImports: false`: every supplied function on a `sync` store and `path` alone
  on any other, as before. Expected: Node 22, which lacks `WebAssembly.Suspending` even behind
  `--experimental-wasm-jspi` (`jspi-run.test.ts`), and Bun on JavaScriptCore.
- Durable Object SQL storage stays synchronous and untested.
- Each smoke also reports its runtime's `asyncImports`. Where it is true, the smoke deploys a verb that calls `path`,
  `get` and `set` on a store whose methods return promises, and reads the stored result back.

Tests: the tests that pin `path` alone over an async store in process (`objectRead.test.ts`, `objectReal.test.ts`)
construct the runner with `asyncImports: false`. New cases in JSPI mode pin the full tier over an async store, a
rejection answered as section 5 says, and a store that never settles answered `504`.

Where the changes land: `packages/runner` (`createRunner`, per ADR 0003's amendment). No core source changes, since
`hostGrants` already reads `asyncImports`. The root README's object line and the core README's object import section
gain the JSPI rows with that pull request.

## Amendment, 2026-12-13

Accepted by Nathan 2026-12-13. It corrects the Runtimes list of the amendment of 2026-11-29 (#15), which placed Bun on
JavaScriptCore among the engines without JSPI. Bun 1.4 has `WebAssembly.Suspending` and `WebAssembly.promising`, and
the Bun smoke pins `asyncImports: true` (`packages/runner/test/smoke/expect.ts`). Runtimes, in place of that
amendment's two in-process lines:

- In process where the engine has JSPI: every supplied function on any store, such as the SQL store on Node and Deno,
  and D1 and Workers KV on workerd. Expected: Node 24 and later, Deno, Bun 1.4 and later, and workerd (the
  `jspi-workerd` test of #314 W2 runs the JSPI build there). The smokes pin which runtimes report
  `asyncImports: true`; this list is not assumed.
- In process without JSPI, or with `asyncImports: false`: every supplied function on a `sync` store and `path` alone
  on any other, as before. Expected: Node 22, which lacks `WebAssembly.Suspending` even behind
  `--experimental-wasm-jspi` (`jspi-run.test.ts`).

Nothing else in that amendment changes, and no code changes with this one.

## Amendment, 2026-12-26 (#703)

Nathan Byrd ruled on 2026-12-17 (restact/restact#308) that a verb can delete an object, and restact/restact#341 has the
spec text. Under the `full` grant the import supplies `delete` and `delete-at`, which return nothing, and a native verb
gets `objects.delete()` and `objects.deleteAt(path)` (ADR 0040 section 2). Christopher Byrd and Nathan Byrd ruled on
2026-12-26 that a verb cannot delete on a secrets mount (restact/restact#418) and that a held delete whose object is gone
at the commit is `conflict` (restact/restact#408); this amendment states both (#969). `object-delete` is advertised
exactly when `object-remove` is. Under `read` both are `forbidden`, under `none` neither is supplied, and a component
that imports one on a read-tier host is `403` `disallowed-import` (ADR 0025 section 6).

The order of checks for one call:

1. The verb's object grant is withheld: `forbidden`.
2. The verb is a function: `forbidden-side-effect`.
3. The caller is anonymous where writes need authentication: `unauthorized`.
4. The path addresses no object, or `delete` is called by an unbound verb: `forbidden`. This holds in an HTTP verb's
   frame too, where `setAt` of such a path is `unsupported-feature`, because the draft gives `delete-at` one answer in
   every frame.
5. The path is outside the request's write scope (ADR 0035): `forbidden`.
6. The path is on a secrets mount (ADR 0030): `forbidden`, "a verb may not delete an object at the secrets mount". The
   path and the mount configuration decide it, so the answer is the same whether or not an object is there. A `DELETE`
   request is not affected.
7. No object is there as the frame sees it, because none is stored or buffered or the frame has deleted it: `not-found`.
8. The stored object's `delete` rule, as a `DELETE` applies it: a reader gets `forbidden` and a non-reader `not-found`,
   with the body a free path gives. An unparseable policy or a failed read is `unavailable`. Property ACLs, `final` and
   the owner quota are not consulted.
9. Under `strict` binding, if any verb is anchored at the object, whoever owns it and a native one included:
   `object-binding` (`409`), which names no verb. A listing that fails or is malformed is `unavailable`.

Steps 1 to 6 read no store and do not call the secrets backend. Every refusal is catchable and leaves the frame's other
writes in place.

Where the delete happens:

- `delete`, and `delete-at` of the bound path, wait with the bound object's writes and drop what was buffered for it.
- `delete-at` of another path deletes at the call, as `set-at` commits, and stays deleted if the verb then fails. An HTTP
  verb's frame holds it in call order with its other held paths, inside the same 64 paths, and discards it at `400` or
  more.

The removal is `ObjectStore.deleteObject` at the version the decision read, never `deleteBound` or a verb delete, so no
race can remove a verb. A lost race decides steps 7 to 9 again on a fresh read, three attempts in all, then `conflict`.
A deploy at the object meanwhile moves its version (ADR 0027 section 6), so the delete loses and the next attempt sees
the verb. A held delete is decided again at the commit, in the order of the other held writes, and a refusal there is
the frame's answer with its output dropped. Where the decision of a stored object would be `not-found` then, because no
object is stored or the caller may neither read nor delete it, the commit is refused with `conflict` (`409`) instead,
and the two cases get the same answer. This holds after a lost race inside the commit too. A caller who may read but no
longer delete gets `forbidden`, and one who may still delete succeeds, whether or not it may read.

In the quota check of section 8 a held delete drops the writes held for its path and, for the caller's own stored
object, counts as one object and its members less, at the path's place in the commit order.

After a delete in the frame, `get` and `get-at` of the path return none, `shared` names included, while `query` and
`shape` read committed state. `delete` and `remove` of it are `not-found`, a write of one of its own properties is
`conflict` ("the object was deleted earlier in this call"), and a `shared` name can still be written. A composed child
is its own frame: its delete commits when it returns and the parent then reads no object, while a parent's held delete is
not visible to the child.

A path deleted at the call stays closed for the rest of the frame and is held in host memory, so each frame has a budget
of `maxObjectBytes` for these paths, apart from its held writes, each path counting its UTF-8 bytes and 32 more. Past
it the call is `object-too-large`, decided after steps 7 to 9 and before the store is asked to remove anything. A delete
that then fails keeps its share.

Three choices go beyond the draft:

- A write of the object's own property after its delete is `conflict`. Letting it through would create a new object,
  owned by the caller, at the path the same call had just removed.
- A held delete of a stored object that is gone or hidden at the commit is `conflict`, not success. A verb that uses up
  an object, such as one that redeems a ticket, needs exactly one of two racing calls to succeed. The cost is that a
  clean-up verb can get `409` although the object is already gone. A caller who may still
  delete the object succeeds, whether or not it may read, as the `DELETE` decision has it (Nathan Byrd, 2026-12-26, on
  restact/restact#408). A delete that only dropped buffered sets at a free path removes nothing and is no refusal, even if
  another writer has created the object since, because the call was never authorized against that object.
- A verb may not delete on a secrets mount, although a `DELETE` of the same object removes it. A removed secret value
  cannot be restored if the invocation fails later, and a verb cannot call `seal` either. The cost is that a verb that
  clears a workspace cannot remove its secrets.

## Amendment, 2026-12-30 (#1096)

A held write is measured by the member it changes. While the stored version stays the same and the frame's copies fit
the bound below, the serialization a frame does grows with its writes and not with their square. Steps 11 and 13 of
section 6 are met this way for a held write; the order of checks and every answer are the same.

- The access read of step 7 is made at every call, so authority and the version are always current.
- The first write a frame holds for a path at a stored version reads the members and measures the object. The frame
  keeps the version, the members as JSON text of its own and the size with its buffer applied. It never keeps the
  store's object, which a store may change in place.
- A later held write whose access read gives the same version adjusts that size by the member it changes. A store never
  reuses a version (the object store contract), so equal versions mean equal members. Another version is measured again.
- Without a byte quota nothing asks for the size of a removal, so one that is a frame's first write of a path is not
  measured and leaves no copy. The next write of the path measures.
- On a `sync` store that later write also uses the kept copy in place of a members read. An asynchronous store is read
  at each call: without that read, a write would reach the frame's budgets ahead of one that overlaps it and change
  which of the two is refused. A store without `getAccess` gives its members with every access read.
- A copy whose JSON lost a name (a member stored as `undefined`) is not used, since `final` is decided on the name. The
  first write decides `final` on the store's own answer.
- The kept copies of a frame hold at most `maxObjectBytes` of JSON together, or one object if it alone is larger. Where
  another would pass that, the others are dropped and measured again when next written, so a frame that writes in turn
  to objects larger than that together measures them at each turn.
- The commit, `setAtIf` and a write applied at the call read and measure the whole object each time.

Where the kept copy stands for a members read, the request deadline is still checked. A store failure that only that
read would have met no longer shows at the call; the commit's own read decides it.

The access read is then the last look at the store before the write is buffered. A write by another process that lands
after it, one that sets a `final` property say, is not seen at the call, where the members read just after it would
have seen the version move. The held write is refused at the commit, but a `setAt` of another path made in between has
landed. The members read had the same gap after it, and a second access read would only move the gap (Nathan,
2026-12-31). A store with one process, such as `memoryStore`, has no such gap within a call.

Two rules follow:

- The commit decides on its own fresh read: authority, `final`, the size cap and the quota. It never takes a kept
  copy or a decision made at a call. A held write's answer is a forecast, and the commit's is the one that protects
  the object.
- A held write that succeeds is not a lock. Two overlapping requests can both `set` one unset `final` property, since
  neither sees the other's buffer, and the second is refused only at its commit. `setAtIf` commits at the call, so one
  of the two gets `precondition-failed`. One commit over several objects is
  [#264](https://github.com/restact/restact-js/issues/264).

## Tests

"stub" drives `core.fetch` or `core.invoke` with a stub runner whose commands call `opts.imports.object.*` and return
or catch the result, over `memoryStore()` or a spy store that records calls, loses a set number of races, changes the
policy between two calls, throws, or returns promises with `sync` absent. "pool" and "in process" run JavaScript verbs
calling `obj.*` on the real runner.

Reads and plumbing:

- stub: `path` is `a/b` for `GET /act/a/b:v` and `core.invoke("a/b:v")`, `a/x` for an `a/{id}` definition invoked on
  `a/x`, a composed child's own path, and none for `:v` or under `object=deny`; a function may call it (O l.477-489).
- stub: `get` of a stored string is `text`; of `5`, `true`, `[1]` and `{"b":1,"a":2}` it is `json` `5`, `true`, `[1]`,
  `{"a":2,"b":1}`; of an unset property, an absent object or under `:v`, none (O l.490-497).
- stub: with `read: "owner"` owned by alice, bob's `get` and `getAt` of a set property are none, as of an unset one.
- stub: `getAt` of `a/b` and `/a/b` reads the object `GET /act/a/b` serves; `a%2Fb` reads the one `/act/a%252Fb`
  serves (l.589); the paths `""`, `a//b`, `a/./b`, `@x`, `a:b` and `a/{id}` are none with no store call, and the names
  `$policy` and `$owner` are none.
- stub: a `get` the verb wraps in `try` ends `503` (`504` past the request deadline) when `getObject` throws or the
  stored policy does not parse.
- stub: `object=deny` deploys and shows `grants`; `object=Deny` and `object=` are `400` naming `object`.
- in process: on `memoryStore()` `get` and `set` work; on a store without `sync`, `path` works, `get` ends `501` and
  `set` returns `unsupported-feature` the verb can catch; the pool on that store runs both; a `sync` store returning a
  promise answers `500`.
- stub: discovery lists none of the four tokens and `requires=object-data-access` is `501`; the runner call carries
  all eight functions on the pool and on a `sync` store, and `path` alone otherwise.

Writes:

- stub: `set` on a free path creates the object after the verb returns, owned by the caller with no policy; on
  `{"a":1,"b":2}` it keeps `a`, the owner and the policy.
- stub: `set` then a trap, or then an error return, leaves the object unchanged; `get` after `set` sees the value
  before the commit, and a data-plane `GET` during the verb does not.
- stub: `setAt` of a foreign path commits at the call and survives a later trap; `setAt` of the bound path, with or
  without `/`, waits in the buffer (O l.605-609).
- stub: a reader without `write` gets `forbidden`; a non-reader without it gets `not-found` with the message a
  `removeAt` of a free path gets, and no `getObject` runs; a drop-box writer (`read: "owner"`, `write: "public"`)
  writes (l.931-939).
- stub: in a function every write is `forbidden-side-effect` and nothing is stored, a free path included; in an HTTP
  action a write to the bound path or to another path is held; reads work in both.
- stub: an anonymous `set` with bearer authentication is `401` with `WWW-Authenticate`; on an open server it creates
  an object owned by the anonymous identity (l.1446-1454).
- stub: `$policy`, `$owner` and `@x` are `forbidden` with no store call; `__proto__` is stored as a member and
  `Object.prototype` is untouched.
- stub: `json` values `{`, `null`, `1e400`, `9007199254740993`, a duplicate name and depth 65 are `invalid-input`;
  `json` `"s"` stores `s` and reads back as `text`; `text` `{"a":1}` stores a string.
- stub: members after the write at exactly `maxObjectBytes` pass, one byte over is `object-too-large` and nothing is
  buffered; a non-reader without `write` gets what the same call gets at a free path, in the order of section 8.
- stub: a read-only store answers every write `unsupported-feature`; `object=deny` gives `forbidden` before
  `forbidden-side-effect`.
- stub: each of steps 1 to 6 refuses with no store call, in the order of section 6.
- stub: two lost races then success writes; three are `conflict`; a race that changes the policy against the caller
  ends `forbidden` or `not-found`.
- stub: a policy change between the call and the return answers the frame `forbidden` or `not-found` and drops the
  output; a delete in between makes the commit create the object; growth past the cap in between is
  `object-too-large`.
- stub: each code of section 9 returned unchanged by the verb answers its status; an unhandled `precondition-failed`
  is `412` `precondition-failed`; no message holds the path or the name.
- pool: a child's `set` commits at the child's return and the parent's later `get` sees it; a child's commit refusal
  reaches the parent as a refusal.

setAtIf, #43:

- stub, #43: drop box with `x` stored: bob's `expected` `x`, `y` and none are `precondition-failed`, the value stays
  `x`, and no `getObject` runs.
- stub, #43: no object: `expected` none creates it, owned by the caller; the same call again is `precondition-failed`.
- stub, #43: a principal who may read: a match writes, a mismatch is `precondition-failed` with nothing written, none
  against a set property fails and against an unset one writes.
- stub, #43: a reader without `write` gets `forbidden`; a non-reader without it gets the free-path answer, equal in
  code and message for `setAtIf` match, mismatch and none, and `set` and `setAt` in and over the cap.
- stub, #43: an `expected` whose raw text is over the cap is `precondition-failed` for a writer without read and for a
  non-reader, `forbidden` for a reader without write, and never matches for a reader with write; nothing is written.
- stub, #43: a writer who may not read, with an oversize value, gets `precondition-failed`; a reader with a match and
  an oversize value gets `object-too-large`, and with a mismatch `precondition-failed`.
- stub: stored `"5"` does not match `json` `5`; stored `5` matches `json` `5.0`; stored `{"b":1,"a":2}` matches
  `json` `{"a":2,"b":1}`; stored `"x"` matches `text` `x` and `json` `"x"` (O l.514-516).
- stub, #43: a store that sets `read: "owner"` between the access read and the write fails the write on its version,
  and the retry answers `precondition-failed` with nothing written.
- pool: two create-if-absent calls at once on a delaying store: one writes, the other is `precondition-failed`.
- stub: a `setAtIf` of the bound path survives a later trap; a buffered `set` of the same property commits after it.
- stub: in a function `forbidden-side-effect`, in an HTTP action `unsupported-consistency`, nothing written
  (H l.604-606).

remove and removeAt:

- stub: `remove` of a set property commits at return and `get` in the frame then reads none; of an unset one it
  succeeds and changes nothing (O l.533-538).
- stub: `removeAt` of a free path is `not-found` before authority; a non-reader without `write` gets the same
  `not-found`; a reader without it `forbidden` (O l.624-655).
- stub: `remove` with nothing stored or buffered is `not-found`; after a buffered `set` on a free path it succeeds; a
  `set` and then a `remove` of the same name leave only the removal, so the commit writes nothing (section 7).
- stub: an object deleted during the verb with only removals buffered commits nothing and the verb succeeds
  (O l.886-889); of a `set` and a `remove` of one property the later wins.
- stub: `removeAt` of a foreign path commits at the call; `$policy` is `forbidden`.

## Dispatch

The work landed in five steps. Each was test-engineer's failing tests, then ts-engineer, then code-reviewer, and each
landed green before the next.

- D1, reads and plumbing: `objectImport.ts` with `path`, `get`, `getAt` and the supply condition, `runVerb`'s import,
  the shared decision in `objects.ts`, the `object` grant in `verbs.ts`. Tests:
  new `objectRead.test.ts` and `objectReal.test.ts`, the import-set test in `composeRun.test.ts`, the grant in
  `deploy.test.ts`.
- D2, `set` and `setAt`: the value-returning `readAccess` and `membersAt` in `objects.ts`, `parseJson` in `json.ts`,
  the order of section 6, the buffer, the commit in `runVerb`, the record entries. Tests: new `objectWrite.test.ts` and
  `objectCommit.test.ts`.
- D3, `setAtIf`: section 8. Tests: new `objectCas.test.ts`. Closes #43.
- D4, `remove` and `removeAt` (Q4). Tests: new `objectRemove.test.ts`.
- D5, docs-keeper: the index row for this record, the core and root READMEs, and a pointer from ADR 0005. The follow-up
  issues are those of "Consequences".
