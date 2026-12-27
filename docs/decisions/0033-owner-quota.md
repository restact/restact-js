# 0033. Owner quota

[Decision records](README.md) · [Owner quota](../../packages/core/README.md#owner-quota)

Status: Accepted, 2026-11-28, for #166. Rulings under "Rulings" (Nathan, 2026-11-24 and 2026-11-28; one choice they left
open awaits his ruling). It amends ADRs 0005, 0011, 0013, 0016, 0018, 0027 and 0032.

Code references are to main at a504c99.

Amended 2026-12-04, for #404: the `asFree` branch runs the size checks and the ancestor guard before this quota, in the
free path's order, instead of answering after the quota alone.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: an object a frame creates at a free path charges
the principal the frame runs as, which is the verb's owner for a verb that runs as its owner, and stored bytes follow
`$owner` (ADR 0038 section 9). The note that restact-js has no `runs-as-owner` holds only with the option off.

Amended 2026-12-27, for [#971](https://github.com/restact/restact-js/issues/971), as Nathan Byrd approved: sections 1
and 8, a held write that would create an object is checked at the call, right after the ancestor guard, and again at the
commit, and the early checks of a frame may share one usage reading. Until then a held write was checked at the commit
only, except for a non-reader of an existing object.

## Context

A caller who may create objects or deploy verbs can create as many as the store holds. `maxObjectBytes` bounds one
object and one verb's code, but nothing bounds how many an owner keeps, so one principal can fill a database that
other tenants share. restactd caps objects per owner (`RESTACT_QUOTA_OBJECTS`, its ADR-0129), verbs per owner
(`RESTACT_QUOTA_VERBS`, ADR-0145) and binary bytes per owner (`RESTACT_QUOTA_STORAGE_BYTES`, ADR-0152). Each answers
`429` `quota` with no `Retry-After`, and none is advertised in discovery.

Nathan's ruling of 2026-11-24 set the frame: a soft per-owner cap in the core for the first release, set by an
`ownerQuota` option and read through an optional `ObjectStore.usage?`; a refused write answers `429` `quota`; verbs are
capped too, by count and code bytes; concurrent writes may overshoot by those in flight, which #248 bounds and #264's
store commit makes exact. His ruling of 2026-11-28 settles the twelve choices below.

The design rests on these facts:

- An object's or a verb's `owner` is set when the record is created and never changes: the data-plane `PUT`, the
  object import, deploy and `putBound` all keep the stored owner. A record created at a free path is owned by the
  caller, and by `null` when the caller is anonymous.
- With a principal provider configured, an anonymous caller may not write (`refuseAnon`, `401`). A `null` owner comes
  only from a host without authentication, where every caller is anonymous, and from the core's own
  `/@shared/<pattern>` records. No caller can write a path with a segment that starts with `@`, so only the core
  writes under `/@shared`.
- `maxObjectBytes` measures the UTF-8 bytes of `JSON.stringify(members)`. store-sql stores exactly that text in
  `members`, so a store can measure the same figure without parsing.
- store-sql writes an object or a verb in one statement, except `putBound` and `deleteBound`, which send two through the optional
  `Driver.batch` on SQLite and D1 (ADR 0027); it holds no interactive transaction (ADR 0016 section 2). ADR 0016 left
  out an index on `owner` because an unused index costs every write; the caps give it a use.
- A write already issued is not undone (ADR 0022). A commit stops at its first refusal and keeps its earlier writes
  (core README, "Partial commits and retries").

## Decision

### 1. How a store answers `usage`

The core asks the store for usage only before a write that grows what an owner holds on a dimension with a cap set
(section 7): a create, or a replace that adds bytes. A delete, a shrink, a policy write and a replace that keeps the
size read nothing. Each growing write reads once before its store write, and a held create is also checked at the call
(section 8).

No SQL store keeps a figure. On SQLite, Postgres and D1 the store answers from an aggregate over the owner's rows, read
through an index on `(ns, owner)`:

- `<prefix>objects_owner` on `objects (ns, owner)` and `<prefix>verbs_owner` on `verbs (ns, owner)`. `usage` is one
  statement: `count(*)` and `sum(octet_length(members))` over `WHERE ns = ? AND owner = ?` for objects, and the same
  with `octet_length(code)` for verbs. The sum of no rows is `NULL`, which the store answers as 0.
- A `null` owner takes a second statement with `owner IS NULL`, which every dialect answers from the index. One
  statement with `IS NOT DISTINCT FROM` would serve both, but Postgres does not use a btree index for it.
- Only the `null` object statement leaves out the core's shared records: `path = '/@shared'` and paths that start with
  `/@shared/`, tested as an exact prefix (`substr(path, 1, 9) = '/@shared/'`), not with `LIKE`, which SQLite matches
  without regard to ASCII case. An object a principal owns counts wherever it sits. The verb statement needs no such
  test, since the core writes no shared verb records.
- `octet_length` gives a value's length without reading it: Postgres takes a TOASTed value's size from its pointer, and
  SQLite 3.43 or later (`node:sqlite` bundles one; D1 allows the function, checked under miniflare) reads it from the
  record header, so neither reads a TOAST or overflow page. `code` is a BLOB on SQLite and D1 and a `bytea` on
  Postgres, and both answer the same way. `length(CAST(members AS BLOB))` and Postgres's `length` read every value.
- Nothing can put the answer out of step with the rows. The database computes it at each read, so an aborted request,
  a lost race, an older build's write and an operator's restore all count as the rows stand.

The memory store keeps a `Map` from owner to its figures beside the objects, moved in `putObject` and in the one object
delete `deleteObject` and `deleteBound` share, in the same synchronous step as the write, and one beside the verbs, moved in its one verb write path (`putRec`, which
`put` and `putBound` share) and its one delete path (which `delete` and `deleteBound` share). `putBound`'s new anchor version changes no members, so it moves no object
figure. A scan would read every owner's objects on each growing write; the tally is exact because the memory store's
writes are synchronous.

`usage` returns both figures even when only the count is capped. The byte sum visits one table row per object the
owner holds, where a count alone reads only the index: about 1 ms more at 10,000 objects on SQLite and Postgres, and
nothing more on D1's bill.

The cost of one read for an owner at a cap of 10,000 objects, measured on one machine: SQLite 3.54 through
`node:sqlite` with 10,300 rows of one owner, 300 of them 400 KB; Postgres 17 with 10,000 rows of one owner, 100 of them
TOASTed, in a table of 210,000; D1 under miniflare with 10,000 rows, 100 of them 400 KB.

- Memory: a `Map` read. Each write also sizes its members once to move the tally.
- SQLite: 0.8 to 1.8 ms, from 10,000 index entries and 10,000 row visits, with no overflow page read. The count alone,
  from the index only, takes 0.4 to 0.6 ms. With `length(CAST(members AS BLOB))` the read takes 35 ms.
- Postgres: 1.4 ms, a bitmap scan of 10 index pages and 74 heap pages, with no TOAST page read. The count alone is an
  index-only scan of 11 pages in 0.85 ms when the visibility map is current (after a vacuum); otherwise it visits the
  changed heap pages too. `length(members)`, which detoasts, takes 33 ms over 284 pages.
- D1: 10,000 rows read for the count and for both figures alike (9 ms locally), billed as rows read. Filling one owner
  to 10,000 objects with a cap set reads about 50 million rows, the sum of 0 to 9,999. Cloudflare's price list gives
  the free plan 5 million rows read a day, so that is ten days of an account's reads; the paid plan includes 25 billion
  a month and charges about $0.001 per million past that. The figures are to be checked again at the release. Each
  read is one query toward D1's limit of 50 per invocation on the free plan and 1,000 on the paid plan.

What the index costs a write:

- One entry for each create and one removal for each delete. A replace keeps `owner`, so it leaves the index alone:
  SQLite does not touch the entry, and Postgres can still update the row in place (a HOT update), since no indexed
  column changes.
- On D1 a create is billed 4 rows written instead of 3, and a replace or a delete 1, as without the index (measured
  under miniflare).

The indexes and the schema:

- Postgres can build an index online. `schema()` emits a plain `CREATE INDEX IF NOT EXISTS`, as for `verbs_pattern`,
  which holds off writes to the table while it builds. An operator with a large table first runs
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS` with the same name and columns, outside a transaction block (Postgres
  refuses it inside one, checked), and then the schema, whose statement then does nothing. A failed concurrent build
  leaves an invalid index that `IF NOT EXISTS` skips and the planner ignores, so the README says to check
  `pg_index.indisvalid` and to drop an invalid index and build it again.
- SQLite and D1 cannot. `CREATE INDEX IF NOT EXISTS` holds the database's write lock while it builds, and writers wait.
  `sqliteStore` runs the schema at construction, before its process writes. D1 bills the build: 20,069 rows read and
  10,001 written for 10,000 rows under miniflare.
- `meta` moves to `schema = 3`, and `compat` stays 1. Ruling 1 named schema 2, but the request ledger (ADR 0029, #374)
  landed first and took it, so the owner indexes take 3 under ADR 0016 section 5's rule.
- `schema()` raises `schema` to 3 in a statement after both indexes, which never lowers a higher number, so a run
  that stops partway leaves it where it was.
- This build's object and verb stores need schema 3, so they refuse a table set without the indexes with the schema
  error, rather than read the whole namespace on each growing write. Its artifact store still needs schema 1 and its
  ledger schema 2.
- An older build runs on schema 3 unchanged (ADR 0016 section 5), and the database keeps the indexes right for its
  writes, so no writer stops and nothing is filled.
- The identifiers fit the 20-byte suffix budget of ADR 0016 section 5 (`objects_owner` is 13 bytes), so the prefix
  rule is unchanged.

### 2. Discovery

The caps are not advertised.

- The draft has no token or member for a per-owner cap. Advertising one needs a registry token or a member under
  `service`, and restactd's x-restact schema closes `serviceConfig` and its `capabilities` with
  `additionalProperties: false`. Both are spec changes, which this record does not make.
- restactd does not advertise its caps (its ADR-0129 D7), so the two implementations agree.
- A client has nothing to act on before a write: it cannot see the owner's usage, and the `429` and its detail say
  what happened.

A token can be added later without breaking anyone.

### 3. The option

```ts
// Illustrative.
ownerQuota?: {
  objects?: number; // objects one owner holds
  objectBytes?: number; // UTF-8 bytes of those objects' data (section 11)
  verbs?: number; // verb records one owner holds
  verbBytes?: number; // bytes of those verbs' stored code (section 5)
};
```

- An absent `ownerQuota`, or an absent member, is no cap on that dimension. There is no `"off"` value: a TypeScript
  option already has `undefined`.
- A member that is present is a whole number from 0 to `Number.MAX_SAFE_INTEGER`. `0` is a cap of zero: nothing of
  that kind can be created, or grow past zero bytes. restactd also treats `0` as a cap.
- `ownerQuota` is a plain object, read once into a frozen copy as `grants` is, and an unknown member is refused,
  because a misspelled `object` would otherwise drop a cap without a word.
- Each refusal is a `TypeError` worded as `checkGrants` words its own:
  - `createCore: ownerQuota must be a plain object`
  - `createCore: ownerQuota.objects must be an integer from 0 to 9007199254740991`, one per member
  - `createCore: ownerQuota.objct is not a cap; the members are objects, objectBytes, verbs and verbBytes`
  - the missing-method messages of sections 4 and 5
- `ownerQuota?` sits in `CoreOptions` beside `grants?`, and its check beside `checkGrants` in `createCore`.

### 4. `ObjectStore.usage?`

```ts
// Illustrative. What `owner` holds: its objects, and the UTF-8 bytes of their data as `JSON.stringify(members)`.
// `null` is the anonymous owner, and the core's `/@shared` records are not counted. Optional: without it
// `ownerQuota` cannot cap objects.
usage?(owner: string | null, opts?: CallOpts): MaybePromise<{ objects: number; bytes: number }>;
```

- It goes after `foreignBelow?` on `ObjectStore`. A `sync` store answers with a value and an async one with a
  promise, as for every other method.
- The figures are JavaScript numbers. `pg` returns a Postgres `bigint` as a string, and a SQLite database opened with
  `readBigInts` gives a `bigint`, so the store converts.
- An owner with nothing gets `{ objects: 0, bytes: 0 }`, never `undefined`.
- A store failure rejects, which the core answers `503`, or `504` past the deadline.
- With `ownerQuota.objects` or `objectBytes` set and a writable object store (one `createCore` serves writes on) that
  lacks `usage`, `createCore` throws a `TypeError`: `createCore: ownerQuota.objects needs an objects store with usage`,
  naming the member set. A store served read-only needs none, since nothing is written to it. The host learns at
  start, and no write is served without a cap it asked for, as for `httpVerbs` without `httpFrames`.
- The memory store answers from its tally and store-sql from an aggregate over the owner's rows (section 1). A host's
  own store may do either, as long as the figures match the rows it holds.

### 5. Verb usage

The verb store, which holds the records and is the store a deploy writes, gains the same method after `anchored?`:

```ts
// Illustrative. What `owner` holds: its verb records, and the bytes of their stored `code`. `null` is the anonymous
// owner.
usage?(owner: string | null, opts?: CallOpts): MaybePromise<{ verbs: number; bytes: number }>;
```

The rules of section 4 apply, with the message `createCore: ownerQuota.verbs needs a verbs store with usage`. `bytes`
is the length of the stored `code`: a script's source in UTF-8, a wasm component's bytes. Declarations and policy are
not counted; the deploy's own limits bound them.

The built artifact is not counted:

- It is a cache keyed by the code's hash and the runner pin, shared by every record with the same code, and the
  `ArtifactStore` has no owner.
- Its size follows the component's (about 1.7 times, ADR 0016 section 6), so a cap on code bytes bounds it within a
  factor for each pin.
- A deploy whose artifact write fails still deploys, so a charge on the artifact would refuse nothing.

### 6. The refusal

- `429` with `restact_code: "quota"` and no `Retry-After`. Stored data does not expire, so waiting never lets the same
  write through, and a client that retries on `Retry-After` must not loop. restactd answers its three stored-data
  caps the same way.
- The title `Quota exceeded` in the problem table, which has no `quota` entry, so the title would otherwise read
  `quota`.
- The body is the core's problem body (`type`, `title`, `status`, `restact_code`, `detail`, and `restact_verb` on a
  verb path, draft l.1658-1660) with `errors` holding one entry `{ detail }` for each dimension the write would cross,
  in the order objects, objectBytes, verbs, verbBytes. A create past both object caps has two entries. The top-level
  `detail` is the first entry's, as for the core's other refusals that carry `errors`.
- Each entry's `detail` is one fixed sentence for its dimension, saying what frees room. The sentences are told apart
  by the words "object quota", "object storage quota", "verb quota" and "verb code quota", and none holds another's:
  - objects: `the owner's object quota is full; stored objects do not expire, so only deleting objects frees room`
  - objectBytes: `the owner's object storage quota is full; stored data does not expire, so only deleting or shrinking
    objects frees room`
  - verbs: `the owner's verb quota is full; deployed verbs do not expire, so only deleting verbs frees room`
  - verbBytes: `the owner's verb code quota is full; deployed code does not expire, so only deleting verbs or
    deploying smaller code frees room`
- No figure, cap or owner in the body. A write-grantee refused on someone else's object would otherwise read that
  owner's numbers. Figures for a verified caller who is the charged owner follow after the release (#297).
- The object import answers the same code and body. Its code table (`SAY`) gains `quota` (`429`), the one code whose
  answer is not a single fixed sentence: the refusal carries its dimensions, the verb sees `quota` with the
  top-level `detail`, and a refusal it lets out reaches the caller as the body above.

Conformance can pin the status, the code and the absent `Retry-After`, not the detail.

### 7. Which writes count, and who is charged

The charged owner is the record's stored `owner`, which is fixed when the record is created.

| Write                                                                | Count       | Bytes          | Charged to                                     | Refused when                 |
| -------------------------------------------------------------------- | ----------- | -------------- | ---------------------------------------------- | ---------------------------- |
| Data-plane `PUT` that creates                                        | +1          | + its size     | the caller, who becomes the owner              | either would pass its cap    |
| Data-plane `PUT` that replaces and grows                             | 0           | + the growth   | the stored owner, whoever writes               | the bytes would pass the cap |
| A replace that keeps or shrinks; a policy-only or removal-only `PUT` | 0           | 0 or less      | the stored owner                               | never                        |
| Data-plane `DELETE`                                                  | -1          | - its size     | the stored owner                               | never                        |
| Object import: `set`, `setAt`, `setAtIf`, `remove`, `removeAt`       | as above    | as above       | the stored owner, or the caller at a free path | as above                     |
| Object import: a verb's `delete`, `deleteAt`                         | -1          | - its size     | the stored owner                               | never                        |
| The core's `/@shared/<pattern>` records                              | not counted | not counted    | nobody                                         | never                        |
| Deploy that creates a record (`POST /act/modules`, `PUT :verb/code`) | +1          | + code length  | the caller, who becomes the owner              | either would pass its cap    |
| Redeploy that replaces the code                                      | 0           | the difference | the stored owner                               | the bytes would pass the cap |
| `PUT :verb/policy`; `DELETE :verb/code`                              | 0; -1       | 0; - code      | the stored owner                               | never                        |
| Strict binding's `DELETE` cascade of bound and anchored verbs        | -1 each     | - code each    | each verb's stored owner                       | never                        |
| Artifact build, and `enlist`'s rewrite of a record's pins            | not counted | not counted    | nobody (section 5)                             | never                        |

- A write is refused only on a dimension it grows. An owner over a cap, because the operator lowered it or after an
  overshoot, can still replace, shrink and delete. A growth that would still leave the owner over is refused.
- A deploy under strict binding writes through `putBound` and is charged as a deploy through `put`. The new anchor
  version it gives the object leaves the members alone, so it moves no object figure and reads nothing. A root-scope
  deploy by the operator is charged to the operator's subject.
- A write-grantee who grows an owner's object is charged to the owner. A grantee cannot create an object in the
  owner's name, so it can add to the owner's bytes, never to the owner's count.
- The shared records are exempt because configuration bounds them, at one record per declaring pattern of at most
  `maxObjectBytes` each, and they have no owner to charge.
- The object import at a free path charges the caller, as the data plane does; restact-js has no `runs-as-owner`.
- Reads charge nothing: listings, the verb object query, `getBytes` and `getBytesAt` (ADR 0031). No import writes a
  binary value.

### 8. Where the check sits, and the deadline

The usage read goes through the request deadline as every store call does (ADR 0022):
`ctx.dl.gate((o) => store.usage(owner, o))`, which hands the store the request's signal in its trailing `CallOpts`.
Past the deadline it is `504` with ADR 0022's detail, and a rejected read is `503` through `unavailable(ctx.dl)`.
Either way nothing is written. The order is restactd's: authority, preconditions, size, quota, write. A `429` never
replaces a `401`, `403`, `404`, `409`, `412` or `413`.

Each growing write reads its charged owner's usage once, just before its own store write, and is refused when the
figure plus the write's growth passes the cap. A request that makes several growing writes reads once for each. A held
create is checked at the call as well, where several checks may share one reading (below). One read per owner in a
request is #298, after the release.

- Data-plane `PUT` (`put` in `objects.ts`): inside `retrying`, after the size checks on the merged members and the
  policy and, for a create under strict binding, after `foreignCheck` (`409` `ancestor-claim`), immediately before
  `putObject` (`objects.ts:638`). An attempt after a lost race reads again, because the write it lost to may have
  changed the figure. The growth is the merged members' size less the stored members' size, both already in hand.
- A caller who may not read an existing object gets the free path's answer (`asFree`), which is `404` where a free
  path would succeed. A free path is a create by the caller, so that caller runs the create path's checks as the
  creator, in the free path's order: the size checks, the ancestor guard, then this quota, charged to the caller. A
  full figure gives `429` only where every earlier check passes; without that, `429` against `404`, `413` or
  `409` would tell an existing object from an absent one. The read is of the caller's own figure, so it says nothing
  about the hidden object.
- Data-plane `DELETE` (`del`), its strict cascade included: no check.
- Object import, a write at the call (outside an HTTP verb, `setAt` of another path; every `setAtIf`): in `go()`
  (`objectImport.ts`), after the size check of ADR 0013 section 6 step 13 and, for a create under strict binding,
  after `foreignCheck`, before `putObject` (`objectImport.ts:374`). The verb sees `quota` as it sees the import's
  other refusals, such as `conflict`: it can catch it, and one it does not catch reaches the caller as `429` `quota`.
  `freePathCode` makes the same judgment as `asFree`, so a non-reader's answer matches a free path's; it returns a
  promise when a cap is set.
- Object import, held writes (the bound object, and an HTTP verb's other paths): `commit()` runs each path through
  `go()`, which checks before its write. The shared records' write in `commit()` is exempt. A refusal stops the commit
  there, earlier writes stay, and the caller gets `429` with the verb's body dropped, as for any refusal under "Partial
  commits and retries".
- Object import, a held write that would create an object (no stored object, and no removal): also checked at the call,
  right after the ancestor guard, when `objects` or `objectBytes` is capped. The figure is the one `freePathCode` uses
  for a hidden object: the usage read plus the frame's held growth in commit order, this path's own included. Over a
  cap, the verb gets a catchable `quota` with the crossed dimensions' detail and nothing is buffered. A failed read is
  `unavailable`. With neither capped nothing is read. A held write to a stored object is checked at the commit only.
  - The reason is the non-reader rule. A hidden object is judged at the call, so a free path judged only at the commit
    would refuse in a different order and show that the object exists.
  - The costs are more usage reads when a cap is set, and that a create which would pass a cap for a moment is refused
    at the write even though a later call of the frame would free the room: a later delete of the bound object, or a
    smaller value written after a larger one. Deleting first and creating after works where the commit order allows it.
- One usage reading may serve several of these early checks in a frame, to limit the rows read. It is reused only to
  admit: where it would refuse, usage is read again and that reading decides. A reading is not reused after any frame of
  the invocation tree has started a direct write or delete since the reading began, and one that began while such a
  write was in flight is not kept. A composed native action counts as such a write from its start until it has settled,
  because its handler can write through the host's store. A native action that is the root does not count, since it runs
  for the whole request and no reading could be kept. If its handler writes through the host's store, a later held
  create of its own, or of a verb it composed that is still running, may be admitted on the older reading, and the
  commit then decides. A failed reading is not kept. Direct writes and the commit always read fresh. A hidden object and
  a free path go through the same code, so the same calls make the same reads.
- Deploy (`register` in `verbs.ts`): after the asynchronous `decide` returns a write, and before `verbs.putBound`
  (`verbs.ts:424`) or `verbs.put` (`verbs.ts:427`), only for a create or a code growth. `PUT :verb/policy`,
  `DELETE :verb/code` and `enlist` never read it. The refusal comes after the build, authority and strict binding's
  refusals, as a `403` there does, so an owner at its cap pays for one build per refused deploy, inside the deadline.

Verbs run on any executor (ADRs 0023, 0024 and 0026), and their object writes reach the front's core through the
bridge, so every check above runs in the core, beside its store, whichever executor ran the verb.

On D1 each read is billed by the rows it visits. A held commit of the bound object and 64 other paths, for an owner of
10,000 objects, reads up to 650,000 rows; the store-sql README states this beside the cost of a single read. The checks
at the call add to that. Held creates with no direct write or delete between them share one reading while none of them
would be refused. A direct write or delete makes the next one read again, and so does every refusal, so a verb that
catches `quota` and tries again reads each time, up to its frame's deadline.

### 9. What the docs say

The core README gains an "Owner quota" section after "Size and path limits":

> `ownerQuota` caps what one owner holds: `objects` and `objectBytes` (the UTF-8 bytes of the objects' data, measured
> as `maxObjectBytes` measures it), and `verbs` and `verbBytes` (the bytes of the verbs' stored code). Each is a whole
> number, `0` included, and an absent member is no cap. The owner is the one recorded when the object or verb was
> created: the creator, whoever writes it later. A write that would take its owner past a cap is `429` (`quota`), with
> no `Retry-After`, because stored data does not expire. A write that does not grow what the owner holds is never
> refused, so an owner over a cap can still replace, shrink and delete.
>
> The caps are soft. The core reads the owner's usage before a write that grows it and writes after, so concurrent
> writes for one owner can each pass the check, and the owner can end over a cap by up to the number of those writes
> in flight. Exact caps need a store commit that checks and writes together
> ([#264](https://github.com/restact/restact-js/issues/264)).
>
> Without authentication every caller is anonymous, and all of them share one owner's caps. The caps are not
> advertised in discovery. Each store needs `usage` for the caps set on it, or `createCore` throws.

The core README's "Stores" gains a paragraph on `usage`, and "Partial commits and retries" adds `429` (`quota`) to the
refusals a commit stops at.

The store-sql README:

- "Planned for after the first release" drops the #166 line.
- A "Per-owner usage" section gives the two indexes and what each costs a write; how `usage` reads (a count from the
  index, and bytes by `octet_length` without reading the stored values); the rows D1 bills, one per object the owner
  holds for each growing write and up to 650,000 for a large commit (section 8); the UTF-8 requirement for Postgres
  and SQLite; and the index builds (the online Postgres build with `CONCURRENTLY` outside a transaction and
  `indisvalid`, and the write lock the SQLite and D1 builds hold).
- "Running the schema" names schema 3 in the object and verb stores' errors, and its schema paragraph reads schema 3
  and `compat` up to 3. It says the schema is run before this build rolls out, and that an older build keeps
  working on schema 3.
- "Object binding" drops "the schema stays at 1 and no index or column is added", and "Route lookup and its index"
  drops "The schema number stays 1".

ADR 0016:

- "Planned for after the first release" drops `- Per-owner caps on stored objects and bytes (#166).`
- "Extension path": the index on `owner` leaves "Not added now" and reads "an index on `(ns, owner)`, added by
  ADR 0033 for the caps".
- "Atomic side records" drops "a quota count": the caps keep no count, they read an aggregate over the owner index.
- Section 5: the schema block gains `index (ns, owner), added by ADR 0033` on `objects` and `verbs`, and `meta`
  reads `schema = 3, compat = 1`. The code is schema 3: the object and verb stores run when
  `compat <= 3 && 3 <= schema`, the artifact store keeps `1 <= schema` and the ledger `schema >= 2`.
- Its status line records the amendment.

ADR 0005's status line records that the object and verb stores gain the optional `usage`. ADR 0013 section 6 gains the
quota check within step 13, section 8 the `quota` free-path answer, and section 9's code table a `quota` row (`429`).
ADR 0018 section 7 gains the same check in step 14, and ADR 0027's ancestor claim is followed by it. ADR 0011's cost
bullet and ADR 0032 section 7, which said restact-js keeps no per-principal quota, say the webhook account is separate
from the `ownerQuota` caps.

### 10. The store contract cases

Cases in `objectStoreContract` and `verbStoreContract` (`packages/core/src/contract/objectStore.ts` and
`verbStore.ts`), each returning early on a store without `usage`, as the `children` cases do, with a cell per store
that the method exists. They run on memory (`packages/core/test/memoryStore.test.ts`), SQLite
(`packages/store-sql/test/sqlite.test.ts`), Postgres (`postgres.test.ts`, `postgresJs.test.ts`) and D1
(`d1Contract.test.ts`, on miniflare). A host's own store is held to the same measure.

Object cases:

1. An owner with nothing, and `null`, get `{ objects: 0, bytes: 0 }`.
2. A create adds one object and the UTF-8 byte length of `JSON.stringify(members)`. A value with `"é"` and `"😀"`
   proves bytes, not UTF-16 units.
3. A replace moves the bytes by the difference and keeps the count; a shrink lowers them.
4. A policy change with the same members leaves the bytes alone.
5. A delete takes away the object and its bytes, and the last delete returns the owner to zero.
6. A lost create (`putObject` with `null` on a present path) and a lost replace or delete (a stale version) change
   nothing.
7. Owners are separate: alice's writes leave bob's figure alone, and `null` is an owner of its own.
8. `/@shared` and `/@shared/a/{id}` written with owner `null` are not in `usage(null)`; a `null`-owned `/a` is, and a
   record alice owns at `/@shared/b` is in alice's figure.
9. The figures are of type `number`.
10. Sixteen concurrent creates of distinct paths by one owner leave `objects` at exactly 16, run like the race cases,
    over real concurrency on Postgres.

Verb cases:

1. An owner with nothing, and `null`, hold zero.
2. A script and a byte array of known length each add one verb and their code's length.
3. A redeploy that changes the code's length moves the bytes by the difference.
4. A delete takes away the verb and its code, and the last returns the owner to zero.
5. A lost create, replace or delete changes nothing.
6. Owners are separate, and `null` is an owner of its own.
7. The figures are of type `number`.
8. Sixteen concurrent creates of distinct routes by one owner count exactly sixteen.

store-sql's own tests, outside the contract:

- Two namespaces on one table set keep separate figures, and a delete in one leaves the other alone.
- `usage` with an aborted signal rejects with `signal.reason` and sends no statement, on both driver kinds.
- A fresh install has both owner indexes, and running the schema again keeps one of each and `meta` at schema 3,
  compat 1.
- A schema 2 table set, without the indexes, is refused with the schema error and nothing is written.
- A schema 2 table set upgraded by running the exported schema opens, keeps its rows and counts them.
- A schema 3 table set passes a schema 2 build's check, and a row a schema 2 writer inserts is counted.
- The `usage` statements read the owner indexes, by plan assertion as for `verbs_pattern` (ADR 0021).

The core's own tests cover the option's refusals, the `429` and its order against the other refusals, the `asFree`
parity, one usage read per growing write across a commit of several paths, a stalled usage read answered `504`, no
read without a cap, and the absent discovery member.

### 11. What object bytes measure

The UTF-8 bytes of `JSON.stringify(members)`: the measure `maxObjectBytes` uses, and the text store-sql stores, so
the size cap, the store and the core's growth agree. The policy is not counted. Each object has one, bounded by
`maxObjectBytes`, so an owner's policies add at most its object count times `maxObjectBytes`.

### 12. The anonymous owner

`null` is one owner like any other, with its own figures. On a host without authentication every caller is anonymous,
so the caps apply to the whole deployment and one caller can use them up for everyone; the core README says
per-caller caps need authentication. With authentication an anonymous caller cannot write, so `null` is charged only
for records written while the host had none.

### 13. Where this meets other work

- ADR 0025 (#287, merged): `ownerQuota?` sits beside `grants?` in `CoreOptions`, and its check beside `checkGrants`
  in `createCore`. The object import's read tier refuses every write `forbidden` before a store is reached, so it
  never reaches a quota check.
- #248 (admission): its ruling answers a tenant's limit `429` `quota` and the host's `503`; this is a tenant limit on
  stored data, so it is `429`. Its runner half is merged as the pool's queue ceilings (#362, ADR 0023 slice 3), which
  bound queued work, not one principal's requests. The core half, the admission controller and tenant limits (#301),
  is open, and it is what bounds one principal's writes in flight. Until it lands the overshoot is bounded only by the
  concurrency the host's front allows. Neither half bounds grantees' writes against an owner's figure, which are other
  principals' requests.
- #264 (store commit): a store that checks the figure and writes in one commit makes the cap exact. SQLite and D1 run
  one writer at a time, so a commit that counts and then writes is exact there. On Postgres two commits under read
  committed can both count below the cap and both write, so #264 also needs a lock per owner there, such as a
  transaction advisory lock on the owner. `usage` stays the read for a store without the commit.
- ADR 0027 (object binding): `putBound` and the strict cascade are charged as section 7 says.
- ADR 0028 (#379, open): `setSubject` and `setSubjectAt` run the `set` and `setAt` pipeline, so they are charged
  and checked as those are.
- ADR 0029 (#374, merged): the request ledger keeps its own per-owner caps (ADR 0029 section 5) on its own tables,
  outside `ownerQuota`. It took store-sql schema 2, so the owner indexes take 3 (section 1).
- ADR 0030 (#375, open): the mount's metadata write goes through the data-plane `put`, so it is charged and checked
  like any `PUT` on the members it stores. The `value` kept in the secrets backend is not counted, for the reason
  section 11 gives for policies: an owner's values are bounded by its object count times `maxObjectBytes`. It is
  not in the members, and the backend has no owner index.
- ADR 0031: its read-only imports charge nothing. The Postgres index it may add is another schema step.

## Threat model

An attacker can control requests, the object values it writes and the code of the verbs it deploys.

- The quota only refuses. It is checked after authority, so it never lets through a write that authority refused, a
  `429` never replaces a `401`, `403`, `404` or `409`, and a non-reader of an existing object gets the free path's
  answer (section 8).
- A write-grantee refused on an owner's object learns that the owner's figure for that dimension is full: one bit
  about the owner, told only to someone the owner let write. The body carries no numbers (section 6).
- A grantee can fill an owner's bytes by growing objects it may write, and the owner's own growth is then refused. The
  owner can revoke the grant, shrink or delete. A grantee cannot add to the owner's count, because every create is
  owned by its creator.
- A verb runs as its caller, and its writes are judged as the caller's on every executor. It can grow nothing its
  caller could not.
- The shared records are uncharged and bounded by configuration (section 7). No caller can write under `/@shared`,
  and only the `null` statement leaves those paths out, so a record a principal owns there would still count.
- One owner's concurrent growing writes can each pass the check, so N of them can end N - 1 over a cap. The core half
  of #248 will bound N per principal; until it lands the host's front bounds it (section 13). The bound is the same on
  Workers, because the figure is read from the store, not kept in an isolate.
- Nothing a request does can put the SQL figure out of step: it is computed from the rows at each read, so an aborted
  request, an older build and an operator's restore all count as the rows stand. The memory store moves its tally in
  the same synchronous step as the write.
- A value is measured from the stored text, so a value cannot count as smaller than it is.
- The usage read costs in proportion to what the charged owner holds: one index entry per object or verb, and one row
  each for the byte sum. A caller can drive that cost only for its own figure, which its cap and the overshoot bound,
  or for an owner who granted it write. A write refused on authority reads nothing, and the `asFree` branch reads the
  caller's own figure. Each growing write reads once, so a held commit of 65 paths reads up to 65 times, the
  checks at the call add the reads section 8 lists, and the request and in-flight limits bound the rate. On D1 the rows
  are billed: filling a cap of 10,000 reads about
  50 million (section 1), and one such commit up to 650,000 (section 8).
- An owner far over a cap that the operator lowered pays a read of all it holds for each refused growing write.
- This build refuses a table set without the owner indexes (section 1), so a host that skipped the schema run cannot
  read the whole namespace on each growing write.
- On a host without authentication, one caller can fill the shared figure and refuse every other caller's creates
  (section 12).

## Alternatives considered

- A figure the store keeps, in `<prefix>object_usage` and `<prefix>verb_usage` tables moved by `AFTER` triggers
  inside the write's own statement (choice 1 (a)). A growing write reads one row by key, and the figure is exact
  without a store transaction. It lost on these costs:
  - D1's `meta.changes` counts the rows a trigger writes. Under miniflare a won `INSERT`, `UPDATE` or `DELETE` on a
    table whose `AFTER` trigger writes one row reports 2 changes and a lost one 0, where `node:sqlite` reports 1 and
    Postgres's row count leaves trigger rows out. store-sql counts a conditional write as won only when exactly one
    row changed, so on D1 every won write to `objects` or `verbs` would read as lost. The D1 store would have to
    count a win from a `RETURNING` row instead, and an older build would read every won write as lost once the
    triggers exist, so D1 needs a raised `compat` with every older writer stopped.
  - Postgres 14 or later for `CREATE OR REPLACE TRIGGER`, and trigger text per dialect.
  - A migration that fills the tables with writers stopped, since a write between the triggers' creation and the end
    of the fill is left out; and a recount for an operator's restore.
  - One more row write on every write, billed on D1, and on Postgres a hot row per owner that one owner's concurrent
    writes queue on.
- A counter moved in the write's own atomic step (choice 1 (d)): `Driver.batch` on SQLite and D1, which ADR 0027
  added for `putBound`, and a data-modifying `WITH` on Postgres, as `putBound` uses there. Exact, and a stored
  counter again. An older build's writes leave it stale, so it needs a raised `compat`, every older writer stopped
  and a fill; it rewrites every conditional write's statement; and it has the hot row per owner.
- A cache in the core (choice 1 (c)): read once per owner, add the core's deltas, read again after a TTL. Each core
  instance has its own cache and Workers run many isolates, so the overshoot grows with the instances times the
  writes in one TTL, not with the writes in flight, which breaks the ruling's bound.
- A stored `bytes` column under a covering index `(ns, owner, bytes)`: a row an older build wrote carries no figure,
  so it needs a raised `compat`, every older writer stopped and a backfill that D1 bills per object, to save about
  1 ms at 10,000 objects and nothing on D1. An expression index or a generated column: DDL that differs per dialect, no
  index-only answer on Postgres in general, the same rows billed on D1.
- Keeping the schema number for the owner indexes, as ADR 0021 did for `verbs_pattern`: a host that skipped the
  schema run would read every row of its namespace on each growing write, and nothing would tell it.
- A cap enforced by the database, a trigger or a conditional insert that refuses a row past a cap kept in a table:
  the cap would live in the database rather than in `ownerQuota`, and each store would need its own enforcement and
  error mapping. It remains a way to build #264.
- Counters moved by a second statement from the store: not atomic, since the request's signal can stop a store
  between statements (ADR 0022). A figure recounted on a timer: stale for the period, and each recount reads every
  row, which D1 bills.
- A feature token such as `owner-quota`, or the numbers under a `service` member (choice 2): a registry entry or an
  x-restact schema change and a draft section, for a signal a client cannot act on before a write.
- A nested `ownerQuota`, four top-level options beside `maxObjectBytes`, or unknown members ignored (choice 3): one
  level deeper to write and check; options that read like per-request limits; a typo that turns a cap off.
- For a store without `usage` (choice 4): a warning with the cap unenforced, or the store served read-only. One drops a
  cap the host set, the other turns off writes the host did not ask to stop. An `admit(owner, delta, caps)` method
  would make every store repeat the core's decision; separate `count` and `bytes` methods take two reads.
- Counting artifacts toward `verbBytes`, or verbs by count only (choice 5): the artifact cache has no owner and is
  written after the record; a count alone leaves code bytes bounded only by the count times the code cap.
- One detail for every dimension, restactd's "per-tenant" strings, or extension members such as `limit` and `used`
  (choice 6): less help on what to delete; wrong for a grantee charged to the owner; the owner's numbers shown to a
  grantee. Figures for a verified caller who is the charged owner are #297.
- A cap per writer rather than per owner, or writes by anyone but the owner exempt (choice 7): no figure would match
  what anyone holds, or a grantee could grow the owner's data to the count times `maxObjectBytes` unchecked.
- One usage read per owner in a request, with the request's own won writes as deltas (choice 8): a large commit for an
  owner of 10,000 objects would read 10,000 rows rather than up to 650,000, at the cost of state per request. Filed
  for after the release as #298. Held writes also checked at the call: an earlier answer to the verb, with the commit
  checking again anyway.
- A README that says only that the caps "may be exceeded under concurrency" (choice 9): an operator could not size a
  cap from it.
- store-sql tests only (choice 10): a host's store could count differently from the core's growth without a test
  noticing.
- Members and policy, or no byte cap for objects (choice 11): a policy-only `PUT` could be refused, and the core would
  size every policy; without a byte cap, 10,000 objects of 1 MiB allow 10 GiB per owner.
- Anonymous writes not counted, or `createCore` refusing `ownerQuota` without a provider (choice 12): an open host
  would have no cap at all, or lose the one bound it can have.

## Consequences

- `CoreOptions` gains `ownerQuota?`, and `ObjectStore` and `VerbStore` gain an optional `usage?`. All are additive. A
  store without `usage` keeps working wherever no cap is set on it.
- `memoryStore()` keeps the figures whether a cap is set or not, at one size computation per write.
- store-sql gains two indexes, `<prefix>objects_owner` and `<prefix>verbs_owner` on `(ns, owner)`, and moves to
  schema 3 with compat 1. A host runs the schema before it rolls out the build; an older build keeps working on
  schema 3, no writer stops and nothing is filled. Each create and delete writes one more index entry, and on D1 a
  create is billed one more row written. Each growing write with a cap set reads the owner's index entries, and its
  rows for the byte sum; D1 bills them as rows read.
- The caps stay soft until #264, which on Postgres needs a lock per owner as well as the commit.
- The problem table and the object import's code table gain `quota`.
- The shared conformance suite gains nothing, since the caps are not advertised. The core's tests and the store
  contracts pin the behaviour, on both executors' paths, since the check runs in the core.
- Reach: the change is in the core. The HTTP data plane, deploy and verb invocation, and the MCP facet's
  `invoke_verb` (through a verb's writes), answer `429` `quota` by the same paths. The facet has no raw write or
  deploy tool, so it gains nothing else. restactd's `restact mcp` bridge and its plugins see a `429` with no
  `Retry-After` as they see restactd's. restact-js ships no plugins.
- It amends ADR 0005 (the store interfaces), ADR 0011 and ADR 0032 section 7 (their sentence on quotas), ADR 0013
  (sections 6, 8 and 9), ADR 0018 (section 7), ADR 0027 (the ancestor
  claim's place in the order) and ADR 0016 (section 5, "Extension path" and "Scope"), each with the code.

## Rulings

Nathan, 2026-11-24, on #166: a soft per-owner cap in the core for the first release, set by an `ownerQuota` option and
read through an optional `ObjectStore.usage?`; a refused write answers `429` `quota`; verbs are capped too, by count
and code bytes; concurrent writes may overshoot by those in flight, bounded by #248 and made exact by #264; the store
READMEs and ADR 0016 are corrected with the change.

Nathan, 2026-11-28, on #166. #287 is merged, so the code starts on main. On the twelve choices:

1. (b): the aggregate query on growing writes over a new `(ns, owner)` index, on every store. No triggers. store-sql
   goes to schema 2 with the two indexes only, and the store-sql README states the D1 read cost.
2. (a): discovery does not advertise the caps.
3. (a): flat `ownerQuota: { objects, objectBytes, verbs, verbBytes }`. An absent member is no cap, `0` is a cap of
   zero, and an unknown member is refused.
4. One `usage?(owner)` method, and `createCore` throws a `TypeError` when a cap is set on a store without it.
5. (a): `VerbStore.usage?` returns `{ verbs, bytes }`, where bytes are the stored code. Artifacts are not counted.
6. (a): no `Retry-After`, one detail per dimension, no numbers. Figures for a verified caller who is the charged owner
   follow after the release (#297).
7. (a): charge the stored owner, as in section 7's table. `/@shared` records and artifacts are exempt.
8. (a) for the release: one usage read per growing write, placed as section 8 describes. The store-sql README states
   the D1 cost of a large commit too. One read per owner per request follows after the release (#298).
9. (a), with the text adjusted to choice 1: the store-sql README describes the indexes and schema 2 (older writers
   keep working), and ADR 0016's index on `owner` reads "added by ADR 0033 for the caps".
10. (a): cases in the shared object and verb store contracts. store-sql's own tests cover the indexes: a table set
    without them is refused, and a schema 1 writer keeps working.
11. (a): the UTF-8 bytes of `JSON.stringify(members)`. Policies are not counted.
12. (a): `null` is one shared owner, and the README says per-caller caps need authentication.

Two choices the ruling of 2026-11-28 left open:

- Schema number: #374 landed first and took store-sql schema 2, so by ADR 0016 section 5's landing-order rule (the
  change that lands second takes the next number) the owner indexes take schema 3, and their errors, README and this
  record name 3. Where rulings 1, 9 and 10 say schema 2, and ruling 10 a schema 1 writer, read schema 3 and a schema 2
  writer.
- Secrets-mount values (ADR 0030): not counted, as ruling 11 does for policies. This is the default the change is built
  on, pending Nathan's ruling on #166
  ([comment](https://github.com/restact/restact-js/issues/166#issuecomment-7297453368)).
