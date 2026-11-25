# 0026. Owner quota

Status: Proposed, 2026-11-25, for #166. It would amend ADRs 0005, 0011 and 0016.

## Context

A caller who may create objects or deploy verbs can create as many as the store holds. `maxObjectBytes` bounds one
object and one verb's code, but nothing bounds how many an owner keeps, so one principal can fill a database that
other tenants share. restactd caps objects per owner (`RESTACT_QUOTA_OBJECTS`, its ADR-0129), verbs per owner
(`RESTACT_QUOTA_VERBS`, ADR-0145) and binary bytes per owner (`RESTACT_QUOTA_STORAGE_BYTES`, ADR-0152). Each answers
`429` `quota` with no `Retry-After`, and none is advertised in discovery.

Nathan ruled on the issue on 2026-11-24:

- A soft per-owner cap in the core for the first release, set by an `ownerQuota` option and enforced through an
  optional `ObjectStore.usage?` method.
- A refused write answers `429` `quota`.
- Verbs are capped too: a count and code bytes per owner.
- Soft means concurrent writes can overshoot by those in flight. The admission controller (#248) bounds that, and the
  store commit of #264 makes the cap exact.
- This record says how usage is tracked without a query per write, and whether discovery advertises the caps.
- The work is pre-release. ADR 0016 and the store-sql README list it for after the release; this change corrects them.

The design rests on these facts:

- An object's or a verb's `owner` is set when the record is created and never changes: the data-plane `PUT`, the
  object import and deploy all keep the stored owner. A record created at a free path is owned by the caller, and by
  `null` when the caller is anonymous.
- With a principal provider configured, an anonymous caller may not write (`refuseAnon`, `401`). A `null` owner comes
  only from a host without authentication, where every caller is anonymous, and from the core's own
  `/@shared/<pattern>` records. No caller can write a path with a segment that starts with `@`, so only the core
  writes under `/@shared`.
- `maxObjectBytes` measures the UTF-8 bytes of `JSON.stringify(members)`. store-sql stores exactly that text in
  `members`, so a store can measure the same figure without parsing.
- store-sql runs every operation as one autocommit statement and has no transaction (ADR 0016 section 2). ADR 0016
  left out an index on `owner` because an unused index costs every write; the caps give it a use.
- A write already issued is not undone (ADR 0022). A commit stops at its first refusal and keeps its earlier writes
  (core README, "Partial commits and retries").

Each choice the ruling leaves open is marked below as awaiting Nathan's ruling, with the recommendation, why, and the
other options with their costs.

## Decision

### 1. How a store answers `usage`

The core asks the store for usage only before a write that grows it on a dimension with a cap set (section 7): a
create, or a replace that adds bytes. A delete, a shrink, a policy write and a replace that keeps the size read
nothing, and the core asks at most once per owner in a request (section 8). That is how a write avoids a query of its
own. What remains is what the read costs and what keeps it right.

**Awaiting Nathan's ruling (choice 1).** Recommended: (b), an aggregate over the owner's rows, read through an index
on `(ns, owner)`. No SQL store keeps a figure.

- SQL: `<prefix>objects_owner` on `objects (ns, owner)` and `<prefix>verbs_owner` on `verbs (ns, owner)`. `usage` is
  one statement: `count(*)` and `sum(octet_length(members))` over `WHERE ns = ? AND owner = ?` for objects, and the
  same with `octet_length(code)` for verbs. The sum of no rows is `NULL`, which the store answers as 0.
- A `null` owner takes a second statement with `owner IS NULL`, which every dialect answers from the index. One
  statement with `IS NOT DISTINCT FROM` would serve both, but Postgres does not use a btree index for it.
- Only the `null` object statement leaves out the core's shared records: `path = '/@shared'` and paths that start with
  `/@shared/`, tested as an exact prefix (`substr(path, 1, 9) = '/@shared/'`), not with `LIKE`, which SQLite matches
  without regard to ASCII case. An object a principal owns counts wherever it sits.
- Memory: a `Map` from owner to its figures beside the objects, changed in `putObject` and `deleteObject` in the same
  synchronous step as the write, and one beside the verbs, changed in `put` and `delete`. A scan would read every
  owner's objects on each growing write. The tally is exact, because the memory store's writes are synchronous.
- Nothing can put the SQL answer out of step with the rows. The database computes it at each read, so an aborted
  request, a lost race, an older build's write and an operator's restore all count as the rows stand.

Object bytes can come from the rows in three ways:

- Sum the stored text's byte length over the owner's rows, `octet_length(members)` (recommended). No column, no
  backfill, and right under every build, because the database computes it from the stored text. It reads the length
  without the value: Postgres takes a TOASTed value's size from its pointer, and SQLite 3.43 or later (`node:sqlite`
  bundles one; D1 allows the function, checked under miniflare) reads it from the record header, so neither reads a
  TOAST or overflow page. `length(CAST(members AS BLOB))` and Postgres's `length` read every value. The sum visits one
  table row per object the owner holds, where a count alone reads only the index.
- A stored `bytes` column under a covering index `(ns, owner, bytes)`. The sum then reads the index alone. The column
  is additive, but a row an older build wrote carries no figure and a replace by an older build leaves it stale, so
  this build would need `compat = 2`, every older writer stopped, and a backfill that D1 bills as one row written per
  object. It saves about 1 ms at 10,000 objects on SQLite and Postgres, and nothing on D1, which bills index entries
  read as rows read.
- An expression index on `(ns, owner, octet_length(members))`, or a generated column. Every build keeps it right, as
  with the first way. Postgres does not answer an expression from an index-only scan in general, a stored generated
  column rewrites the table when it is added, SQLite's `ALTER TABLE` adds only virtual generated columns, and D1 bills
  the same rows. At most it saves the first way's row visits on SQLite, for DDL that differs per dialect.

`usage` returns both figures even when only the count is capped. The byte sum adds the row visits, about 1 ms at
10,000 objects on SQLite and Postgres and nothing on D1's bill, which does not pay for a parameter.

The cost of one usage read for an owner at a cap of 10,000 objects, measured on one machine: SQLite 3.54 through
`node:sqlite` with 10,300 rows of one owner, 300 of them 400 KB; Postgres 17 with 10,000 rows of one owner, 100 of
them TOASTed, in a table of 210,000; D1 under miniflare with 10,000 rows, 100 of them 400 KB.

- Memory: a `Map` read. Each write also sizes its members once to move the tally.
- SQLite: count and bytes in 0.8 to 1.8 ms, from 10,000 index entries and 10,000 row visits, with no overflow page
  read. The count alone, from the index only, takes 0.4 to 0.6 ms. With `length(CAST(members AS BLOB))` the read
  takes 35 ms.
- Postgres: count and bytes in 1.4 ms, a bitmap scan of 10 index pages and 74 heap pages, with no TOAST page read. The
  count alone is an index-only scan of 11 pages in 0.85 ms when the visibility map is current (after a vacuum);
  otherwise it visits the changed heap pages too. `length(members)`, which detoasts, takes 33 ms over 284 pages.
- D1: 10,000 rows read for the count and for count and bytes alike (9 ms locally), billed as rows read. Filling one
  owner to 10,000 objects with a cap set reads about 50 million rows, the sum of 0 to 9,999. Cloudflare's price list
  gives the free plan 5 million rows read a day, so that is ten days of an account's reads; the paid plan includes 25
  billion a month and charges about $0.001 per million past that. The figures are to be checked again at the release.
  The read is one query toward D1's limit of 50 per invocation on the free plan and 1,000 on the paid plan.

What the index costs a write:

- One entry for each create and one removal for each delete. A replace keeps `owner`, so it leaves the index alone:
  SQLite does not touch the entry, and Postgres can still update the row in place (a HOT update), since no indexed
  column changes.
- On D1 a create is billed 4 rows written instead of 3, and a replace or a delete 1, as without the index (measured
  under miniflare).

The verb store does the same: `<prefix>verbs_owner` on `(ns, owner)`, with `count(*)` and `sum(octet_length(code))`.
`code` is a BLOB on SQLite and D1 and a `bytea` on Postgres, and both give its length without reading it. An owner
holds few verbs, so the read is small; at a verb cap of 10,000 it costs what the object read costs. The `null`
statement needs no shared-path test, since the core writes no shared verb records.

The indexes and the schema:

- Postgres can build the index online. `schema()` emits a plain `CREATE INDEX IF NOT EXISTS`, as for `verbs_pattern`,
  which holds off writes to the table while it builds. An operator with a large table first runs
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS` with the same name and columns, outside a transaction block (Postgres
  refuses it inside one, checked), and then the schema, whose statement then does nothing. A failed concurrent build
  leaves an invalid index that `IF NOT EXISTS` skips and the planner ignores, so the README says to check
  `pg_index.indisvalid` and to drop an invalid index and build it again.
- SQLite and D1 cannot. `CREATE INDEX IF NOT EXISTS` holds the database's write lock while it builds, and writers wait.
  `sqliteStore` runs the schema at construction, before its process writes. D1 bills the build: 20,069 rows read and
  10,001 written for 10,000 rows under miniflare.
- `meta` moves to `schema = 2`, and `compat` stays 1. `schema()` raises `schema` in a statement after both indexes, so
  a run that stops partway leaves it at 1. This build needs schema 2, so it refuses tables without the indexes with
  the existing schema error, rather than reading the whole namespace on each growing write. An older build runs on
  schema 2 unchanged (ADR 0016 section 5), and the database keeps the indexes right for its writes, so no writer stops
  and nothing is filled.
- The identifiers fit the 20-byte suffix budget of ADR 0016 section 5 (`objects_owner` is 13 bytes), so the prefix
  rule is unchanged.
- Keeping schema 1, as ADR 0021 did for `verbs_pattern`, spares the `meta` statement. A host that runs this build
  without running the schema again then reads every row of its namespace on each growing write while a cap is set,
  and nothing tells it.

Options:

- (b) An aggregate over the owner's rows through an `(ns, owner)` index (recommended). The answer is right when read,
  with no stored figure, no fill, no writers stopped and no Postgres floor, and an older build keeps it right. Each
  growing write reads one index entry, and for the byte sum one row, per object the owner holds, which D1 bills as
  rows read; each create and delete writes one more index entry. Exactness under concurrency waits for #264, which
  on Postgres also needs a lock per owner (section 13).
- (a) A figure the store keeps: `<prefix>object_usage` and `<prefix>verb_usage` tables moved by `AFTER INSERT`,
  `AFTER UPDATE` and `AFTER DELETE` triggers inside the write's own statement. A growing write reads one row by key,
  and the figure is exact without a store transaction. What it costs:
  - On D1, `meta.changes` counts the rows a trigger writes. Under miniflare, a won `INSERT`, `UPDATE` or `DELETE` on a
    table with an `AFTER` trigger that writes one row reports 2 changes, and a lost one reports 0; `node:sqlite`
    reports 1, and Postgres's row count leaves trigger rows out. store-sql counts a conditional write as won only when
    exactly one row changed, so on D1 every won write to `objects` or `verbs` would read as lost.
  - The D1 store would have to count a win from the row a `RETURNING` clause returns, which stays one whatever the
    trigger writes (checked under miniflare). That changes the statement and the win test of every conditional write
    on D1. An older build reads every won write as lost once the triggers exist, so D1 needs `compat = 2`, with every
    older writer stopped before the triggers are created. Production D1 is not checked. The artifact chunk insert
    also expects one changed row, but its table has no trigger, so it is unaffected.
  - Postgres 14 or later, for `CREATE OR REPLACE TRIGGER`, and trigger text per dialect.
  - A migration that fills the tables from the rows present, with writers stopped, since a write that lands between
    the triggers' creation and the end of the fill is left out of its owner's figure; and a recount statement for an
    operator who restores rows out of step with their figure.
  - One more row write on every write, billed on D1, and on Postgres a hot row per owner that one owner's concurrent
    writes queue on.
- (c) A cache in the core: read `usage` once per owner, add the core's own deltas, read again after a TTL. Almost no
  store cost. Each core instance has its own cache and Workers run many isolates, so the overshoot grows with the
  number of instances times the writes in one TTL, not with the writes in flight. That breaks the ruling's bound.
- (d) The `Driver.batch` that ADR 0016's extension path names for side records: the write and a counter update in one
  D1 batch, SQLite transaction or Postgres transaction. Exact, and a stored counter again. A Postgres query function
  cannot hold a transaction across calls, so it needs a new driver member that pins a connection, which every host
  must wire up.

### 2. Discovery

**Awaiting Nathan's ruling (choice 2).** Recommended: the caps are not advertised at the release.

- The draft has no token or member for a per-owner cap. Advertising one needs a registry token or a member under
  `service`, and restactd's x-restact schema closes `serviceConfig` and its `capabilities` with
  `additionalProperties: false`. Both are spec changes, which this item does not make.
- restactd does not advertise its caps (its ADR-0129 D7), so the two implementations agree.
- A client has nothing to act on before a write: it cannot see the owner's usage, and the `429` and its detail say
  what happened.

Options:

- Not advertised (recommended). A client learns of a cap only from a refusal.
- A feature token such as `owner-quota` in `service.features`. It needs a registry entry in stackumi/restact and a
  conformance gate, and it says only that a cap may exist.
- The numbers under a `service` member. It needs the x-restact schema change and a section in the draft, and it tells
  every caller the operator's limits.

A token can be added later without breaking anyone, so this choice costs little if it is wrong.

### 3. The option

**Awaiting Nathan's ruling (choice 3).** Recommended:

```ts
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
- `ownerQuota` is a plain object, and an unknown member is refused, because a misspelled `object` would otherwise drop
  a cap without a word.
- The messages follow the other checks in `createCore`:
  - `createCore: ownerQuota must be an options object`
  - `createCore: ownerQuota.objects must be an integer from 0 to 9007199254740991`, one per member
  - `createCore: unknown ownerQuota member "objct"`, the name through `JSON.stringify` as for hosts and origins
  - the missing-method messages of sections 4 and 5

Options:

- Flat, four members (recommended). The names follow restactd's variables.
- Nested, `{ objects?: { count?, bytes? }, verbs?: { count?, bytes? } }`. Grouped by store, and one level deeper to
  write and check.
- Four top-level options next to `maxObjectBytes`. No grouping, and they read like per-request limits.
- Unknown members ignored, as `mcp`'s options are. A typo then turns a cap off.

The option is pre-release, so a rename before the release costs one change.

### 4. `ObjectStore.usage?`

**Awaiting Nathan's ruling (choice 4).** Recommended:

```ts
// What `owner` holds: its objects, and the UTF-8 bytes of their data as `JSON.stringify(members)`. `null` is the
// anonymous owner, and the core's `/@shared` records are not counted. Optional: without it `ownerQuota` cannot cap
// objects.
usage?(owner: string | null, opts?: CallOpts): MaybePromise<{ objects: number; bytes: number }>;
```

- A `sync` store answers with a value and an async one with a promise, as for every other method.
- The figures are JavaScript numbers. `pg` returns a Postgres `bigint` as a string, and a SQLite database opened with
  `readBigInts` gives a `bigint`, so the store converts.
- An owner with nothing gets `{ objects: 0, bytes: 0 }`, never `undefined`.
- A store failure rejects, which the core answers `503`, or `504` past the deadline.
- With `ownerQuota.objects` or `objectBytes` set and a writable object store that lacks `usage`, `createCore` throws
  `createCore: ownerQuota.objects needs an objects store with usage` (naming the member set). A read-only store needs
  none, since nothing is written to it.
- The memory store answers from its tally and store-sql from an aggregate over the owner's rows (section 1). A host's
  own store may do either, as long as the figures match the rows it holds.

Options for a store without the method:

- Throw at construction (recommended), as `httpVerbs` without `httpFrames` does. The host learns at start, and no
  write is served without a cap it asked for.
- Warn and serve without the cap, like the warning for a store without atomic writes. The cap the host set does
  nothing.
- Serve the store read-only. The cap then turns writes off, which the host did not ask for.

Options for the method's shape:

- One `usage` that returns both figures (recommended): one read per check.
- An `admit(owner, delta, caps)` that the store decides. It leaves room for an exact store, and every store repeats the
  core's comparison and refusal.
- Separate `count` and `bytes` methods. Two reads where one does.

### 5. Verb usage

**Awaiting Nathan's ruling (choice 5).** Recommended: the verb store, which holds the records and is the store a
deploy writes, gains the same method:

```ts
// What `owner` holds: its verb records, and the bytes of their stored `code`. `null` is the anonymous owner.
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

Options:

- The stored code's bytes (recommended).
- The code plus each artifact's bytes, the real disk cost of a wasm verb. It needs an owner on artifact rows or a
  charge per record for a shared cache, and the build is written after the record.
- A count only. The bytes are then bounded by the count times the code cap, and the ruling names code bytes.

### 6. The refusal

**Awaiting Nathan's ruling (choice 6).** Recommended:

- `429` with `restact_code: "quota"` and no `Retry-After`. Stored data does not expire, so waiting never lets the same
  write through, and a client that retries on `Retry-After` must not loop. restactd answers its three stored-data
  caps the same way.
- The title `Quota exceeded` in the problem table. It has no `quota` entry, so the title would read `quota`.
- One `detail` per dimension, saying what frees room:
  - objects: `the owner's object quota is full; stored objects do not expire, so only deleting objects frees room`
  - objectBytes: `the owner's object storage quota is full; stored data does not expire, so only deleting or shrinking
    objects frees room`
  - verbs: `the owner's verb quota is full; deployed verbs do not expire, so only deleting verbs frees room`
  - verbBytes: `the owner's verb code quota is full; deployed code does not expire, so only deleting verbs or
    deploying smaller code frees room`
- No figure, cap or owner in the body. A write-grantee refused on someone else's object would otherwise read that
  owner's numbers.
- The object import answers the same code and detail. Its code table (`SAY`) gains `quota`, and the refusal carries
  its dimension so the detail matches the data plane's.

Options:

- No `Retry-After` and a detail per dimension (recommended).
- One detail for every dimension. Simpler, and it tells the client less about what to delete.
- restactd's strings, which start "per-tenant objects quota exhausted" and say the count does not expire with time.
  The same words on both implementations, but "per-tenant" is wrong for a grantee charged to the owner, and restactd
  has no strings for JSON bytes or code bytes.
- Extension members such as `dimension`, `limit` and `used`. Machine-readable, and they show a grantee the owner's
  numbers.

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
| The core's `/@shared/<pattern>` records                              | not counted | not counted    | nobody                                         | never                        |
| Deploy that creates a record (`POST /modules`, `PUT :verb/code`)     | +1          | + code length  | the caller, who becomes the owner              | either would pass its cap    |
| Redeploy that replaces the code                                      | 0           | the difference | the stored owner                               | the bytes would pass the cap |
| `PUT :verb/policy`; `DELETE :verb/code`                              | 0; -1       | 0; - code      | the stored owner                               | never                        |
| Artifact build                                                       | not counted | not counted    | nobody (section 5)                             | never                        |

- A write is refused only on a dimension it grows. An owner over a cap, because the operator lowered it or after an
  overshoot, can still replace, shrink and delete. A growth that would still leave the owner over is refused.
- A write-grantee who grows an owner's object is charged to the owner. A grantee cannot create an object in the
  owner's name, so it can add to the owner's bytes, never to the owner's count.
- The shared records are exempt because configuration bounds them, at one record per declaring pattern of at most
  `maxObjectBytes` each, and they have no owner to charge.
- The object import at a free path charges the caller, as the data plane does; restact-js has no `runs-as-owner`.

**Awaiting Nathan's ruling (choice 7).** Recommended: the table above, charging the stored owner, as restactd does.

Options:

- Charge the stored owner (recommended). A grantee can fill the owner's bytes.
- Charge the writer for its growth. The figures then hold bytes in objects the writer does not own, and nothing ties
  a later shrink by someone else back to that writer, so no figure matches what anyone holds.
- Exempt writes by anyone but the owner. A grantee can then grow the owner's data up to the count times
  `maxObjectBytes`, unchecked.

### 8. Where the check sits, and the deadline

The usage read goes through the request deadline: `ctx.dl.gate((o) => store.usage(owner, o))`. Past the deadline it
is `504` with ADR 0022's detail; a rejected read is `503` through `unavailable(dl)`. Either way nothing is written. The
order is restactd's: authority, preconditions, size, quota, write. A `429` never replaces a `401`, `403`, `404`, `412`
or `413`.

The core reads an owner's usage at most once in a request, at the first growing write charged to that owner, and
keeps the request's own won writes beside it as deltas. A later growing write for that owner is checked against the
read plus those deltas. A lost write adds nothing. The read and its deltas belong to the incoming request, and the
calls a composition makes inside it share them.

- Data-plane `PUT`: after the size check on the merged members and before `putObject`, inside `retrying`. An attempt
  after a lost race reads again, because the write it lost to may have changed the figure. The growth is the merged
  members' size less the stored members' size, both already in hand.
- A caller who may not read an existing object gets the free path's answer (`asFree`), which is `404` where a free
  path would succeed. A free path is a create by the caller, so it is `429` when the caller's own figure is full. The
  `asFree` branch therefore reads the caller's usage and answers `429` where a create would; without that, `429`
  against `404` would tell an existing object from an absent one. The read is of the caller's own figure, so it says
  nothing about the hidden object, and it costs one read on that refused branch when a cap is set.
- Data-plane `DELETE`: no check.
- Object import, a write at the call (outside an HTTP verb, `setAt` of another path; every `setAtIf`): in `go()`, after
  the size check and before `putObject`. The verb sees `quota` as it sees the import's other refusals, such as
  `conflict`: it can catch it, and one it does not catch reaches the caller as `429` `quota`. `freePathCode` makes
  the same judgment as `asFree`, so a non-reader's answer matches a free path's; it returns a promise when a cap is
  set.
- Object import, held writes (the bound object, and an HTTP verb's other paths): no check at the call. `commit()`
  checks each path in `go()` before its write. A refusal stops the commit there, earlier writes stay, and the caller
  gets `429` with the verb's body dropped, as for any refusal under "Partial commits and retries".
- Deploy: `register` reads the verb store's usage after `decide` returns a write and before `verbs.put`, and only for
  a create or a code growth. `decide` stays synchronous. `PUT :verb/policy` and `DELETE :verb/code` never read it.
  The refusal comes after the build and authority, as a `403` there does, so an owner at its cap pays for one build
  per refused deploy, inside the deadline.

**Awaiting Nathan's ruling (choice 8).** Recommended: the placement above, with one usage read per owner in a request.

Options:

- One read per owner in a request, plus the request's own won deltas (recommended). Under section 1 a read visits one
  index entry per object the owner holds, so a commit of the bound object and 64 held paths for an owner of 10,000
  objects reads 10,000 rows once rather than up to 650,000, which D1 bills. It costs one small record per request. A
  later write in the request does not see another request's writes that landed after the read. A read per write
  would see some of them, but the bound is the same: the writes in flight.
- A read for each growing write. No state per request, and up to 65 aggregate reads on that commit.
- Held writes also checked at the call, against the read and the deltas so far. The verb learns early, and the commit
  still checks, since a held write is written only at the commit.

### 9. What the docs say

**Awaiting Nathan's ruling (choice 9).** Recommended text.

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
> ([#264](https://github.com/stackumi/restact-js/issues/264)).
>
> Without authentication every caller is anonymous, and all of them share one owner's caps. The caps are not
> advertised in discovery. Each store needs `usage` for the caps set on it, or `createCore` throws.

The core README's "Stores" gains a paragraph on `usage`, and "Partial commits and retries" adds `429` (`quota`) to the
refusals a commit stops at.

The store-sql README removes this line from "Planned for after the first release":

```
- Per-owner caps on objects and bytes ([#166](https://github.com/stackumi/restact-js/issues/166)).
```

It gains a "Per-owner usage" section:

- the two indexes and what each costs a write;
- how `usage` reads: a count from the index, and bytes by `octet_length` over the owner's rows without reading the
  stored values;
- the rows D1 bills for each growing write: one per object the owner holds;
- the UTF-8 requirement for Postgres and SQLite;
- schema 2, run before this build;
- the online Postgres build (`CONCURRENTLY` outside a transaction, `indisvalid`, an invalid index dropped and built
  again) and the write lock the SQLite and D1 builds hold.

"Running the schema" names schema 2 in its two errors, and "Route lookup and its index" drops "The schema number stays
1".

ADR 0016:

- "Planned for after the first release" drops `- Per-owner caps on stored objects and bytes (#166).`
- "Extension path": "Not added now: an index on `owner` (a per-owner cap or listing needs it, and an unused index
  costs every write)" becomes "The index on `(ns, owner)` that the per-owner caps read (ADR 0026) also serves a
  per-owner listing".
- "Atomic side records": "An event row, a quota count, a blob reference or an idempotency record" drops "a quota
  count", and the bullet adds: "The per-owner caps keep no count: they read an aggregate over the owner index
  (ADR 0026)."
- Section 5: the schema block gains the two indexes, `meta` reads `schema = 2, compat = 1`, and "This code is schema 1
  and runs when `compat <= 1 <= schema`" becomes schema 2 with `compat <= 2 <= schema`.
- Its status line records the amendment.

ADR 0005's status line records that the object and verb stores gain the optional `usage`. ADR 0011's "restact-js keeps
no per-principal quota, so the webhook account is the only account" becomes "restact-js keeps no per-principal compute
quota, so the webhook account is the only compute account".

Options:

- The text above (recommended), which states the overshoot bound and what frees room.
- A shorter README that says only that the caps "may be exceeded under concurrency". Less to read, and an operator
  cannot size a cap from it.

### 10. The store contract cases

**Awaiting Nathan's ruling (choice 10).** Recommended: cases in `objectStoreContract` and `verbStoreContract`
(`packages/core/src/contract/objectStore.ts` and `verbStore.ts`), each returning early on a store without `usage`, as
the `children` cases do, with a cell per store that the method exists. They run on memory
(`packages/core/test/memoryStore.test.ts`), SQLite (`packages/store-sql/test/sqlite.test.ts`), Postgres
(`postgres.test.ts`, `postgresJs.test.ts`) and D1 (`d1Contract.test.ts`, on miniflare).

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
- A row written by a statement outside the store counts as it stands, which shows there is no figure to keep.
- The `usage` statements read the owner indexes, by plan assertion as for `verbs_pattern` (ADR 0021).
- Running the schema over a schema-1 table set builds the indexes, raises `meta.schema` to 2 and keeps the rows.
- This build refuses a schema-1 table set with the schema error.

The core's own tests cover the refusals, their order, the `asFree` parity, one usage read per owner across a commit
of several paths, a stalled usage read answered `504`, and the construction errors.

Options:

- Contract cases (recommended). A host's own store is held to the same measure as the shipped ones.
- store-sql tests only. Fewer cases, and a host store can count differently from the core's growth figure without a
  test noticing.

### 11. What object bytes measure

**Awaiting Nathan's ruling (choice 11).** Recommended: the UTF-8 bytes of `JSON.stringify(members)`: the measure
`maxObjectBytes` uses, and the text store-sql stores. The policy is not counted. Each object has one, bounded by
`maxObjectBytes`, so an owner's policies add at most its object count times `maxObjectBytes`.

Options:

- Members only (recommended). One measure for the size cap, the store and the core's growth.
- Members and policy. Closer to what a row costs; the core sizes the policy on every policy write, and a policy-only
  `PUT` can then be refused.
- No byte cap for objects, as restactd chose for JSON data, where the count times the size cap bounds it. Simpler, and
  the issue and the store-sql README name bytes; at 10,000 objects of 1 MiB the bound is 10 GiB per owner.

### 12. The anonymous owner

**Awaiting Nathan's ruling (choice 12).** Recommended: `null` is one owner like any other, with its own figures. On a
host without authentication every caller is anonymous, so the caps apply to the whole deployment and one caller can
use them up for everyone; the README says per-caller caps need authentication. With authentication an anonymous
caller cannot write, so `null` is charged only for records written while the host had none.

Options:

- One shared anonymous owner (recommended), as restactd does.
- Anonymous writes not counted. An open host then has no cap at all, and `ownerQuota` there does nothing.
- `createCore` throws when `ownerQuota` is set without a configured provider. Honest, and an open host loses the one
  bound it can have.

### 13. Where this meets other work

- #287 (effective grants, ADR 0025, open as a draft): `ownerQuota?` sits beside `grants?` in `CoreOptions`, and its
  check beside `checkGrants` in `createCore`. `usage?` goes after the `children?` comment that #287 edits on
  `ObjectStore`. The object import takes #287's `eff` parameter; its read tier refuses every write with `forbidden`
  before a store is reached, so it never reaches a quota check. #287 leaves `register` and the deploy `decide`
  alone. Whichever lands second rebases on the other, and neither changes the other's behaviour.
- #248 (admission): its ruling answers a tenant's limit `429` `quota` and the host's `503`. This is a tenant limit on
  stored data, so it is `429`. #248's bound on one principal's requests in flight is what bounds the overshoot. It
  does not bound grantees' writes against an owner's figure, which are other principals' requests.
- #264 (store commit): a store that checks the figure and writes in one commit makes the cap exact. SQLite and D1 run
  one writer at a time, so a commit that counts and then writes is exact there. On Postgres two commits under read
  committed can both count below the cap and both write, so #264 also needs a lock per owner there, such as a
  transaction advisory lock on the owner. `usage` stays the read for a store without the commit.
- ADR 0022: the usage read is one more store call under `dl.gate`, with the request's signal.

## Threat model

An attacker can control requests, the object values it writes and the code of the verbs it deploys.

- The quota only refuses. It is checked after authority, so it never lets through a write that authority refused, a
  `429` never replaces a `401`, `403` or `404`, and a non-reader of an existing object gets the free path's answer
  (section 8).
- A write-grantee refused on an owner's object learns that the owner's figure for that dimension is full: one bit
  about the owner, told only to someone the owner let write. The body carries no numbers (section 6).
- A grantee can fill an owner's bytes by growing objects it may write, and the owner's own growth is then refused. The
  owner can revoke the grant, shrink or delete. A grantee cannot add to the owner's count, because every create is
  owned by its creator.
- A verb runs as its caller, and its writes are judged as the caller's. It can grow nothing its caller could not.
- The shared records are uncharged and bounded by configuration (section 7). No caller can write under `/@shared`,
  and only the `null` statement leaves those paths out, so a record a principal owns there would still count.
- One owner's concurrent growing writes can each pass the check, so N of them can end N - 1 over a cap. #248's limit
  per principal bounds N. The bound is the same on Workers, because the figure is read from the store, not kept in an
  isolate.
- Nothing a request does can put the SQL figure out of step: it is computed from the rows at each read, so an aborted
  request, an older build and an operator's restore all count as the rows stand. The memory store moves its tally in
  the same synchronous step as the write.
- A value is measured from the stored text, so a value cannot count as smaller than it is.
- The usage read costs in proportion to what the charged owner holds: one index entry per object or verb, and one row
  each for the byte sum. A caller can drive that cost only for its own figure, which its cap and the overshoot bound,
  or for an owner who granted it write. A write refused on authority reads nothing, and the `asFree` branch reads the
  caller's own figure. The read happens once per owner in a request, and the request and in-flight limits bound the
  rate. On D1 the rows are billed: filling a cap of 10,000 reads about 50 million (section 1).
- An owner far over a cap that the operator lowered pays a read of all it holds for each refused growing write.
- A host that skipped the schema run would read the whole namespace on each growing write; schema 2 makes this build
  refuse those tables instead (section 1).
- On a host without authentication, one caller can fill the shared figure and refuse every other caller's creates
  (section 12).

## Alternatives considered

- A cap per writer rather than per owner. Section 7: no figure would match what anyone holds.
- The cap enforced by the database: a trigger, or a conditional insert, that refuses a row past a cap kept in a
  table. Exact on SQL without #264. Rejected: the cap would live in the database rather than in `ownerQuota`, each
  store would need its own enforcement and error mapping, and the memory store and a host's store would behave
  differently. It remains a way to build #264.
- Counters moved by a second statement from the store. Not atomic: the request's signal stops a store between
  statements (ADR 0022), so a write could land without its counter and the figure would stay wrong.
- A figure recounted on a timer instead of read at the write. Cheap per write, but stale for the period, and each
  recount reads every row, which D1 bills.
- Triggers and usage tables, a cache in the core, and `Driver.batch` (choice 1).
- A stored `bytes` column, or an expression index, for object bytes (section 1).
- Keeping schema 1 for the owner indexes (section 1).
- Counting the artifact (choice 5).
- Advertising the caps (choice 2).

## Consequences

- `CoreOptions` gains `ownerQuota?`, and `ObjectStore` and `VerbStore` gain an optional `usage?`. All are additive. A
  store without `usage` keeps working wherever no cap is set on it.
- `memoryStore()` keeps the figures whether a cap is set or not, at one size computation per write.
- store-sql gains two indexes, `<prefix>objects_owner` and `<prefix>verbs_owner` on `(ns, owner)`, and moves to
  schema 2 with compat 1. A host runs the schema before it rolls out the build; an older build keeps working on
  schema 2, no writer stops and nothing is filled. Each create and delete writes one more index entry, and on D1 a
  create is billed one more row written. Each growing write with a cap set reads the owner's index entries, and its
  rows for the byte sum, once per request; D1 bills them as rows read.
- The caps stay soft until #264, which on Postgres needs a lock per owner as well as the commit.
- The problem table and the object import's code table gain `quota`.
- The shared conformance suite gains nothing, since the caps are not advertised. The core's tests and the store
  contracts pin the behaviour.
- Reach: the change is in the core. The HTTP data plane, deploy and verb invocation, and the MCP facet's
  `invoke_verb` (through a verb's writes), answer `429` `quota` by the same paths. The facet has no raw write or
  deploy tool, so it gains nothing else. restactd's `restact mcp` bridge and its plugins see a `429` with no
  `Retry-After` as they see restactd's. restact-js ships no plugins.
- It amends ADR 0005 (the store interfaces), ADR 0011 (its sentence on quotas) and ADR 0016 (section 5, "Extension
  path" and "Scope").

## Rulings

Awaiting Nathan's answers to choices 1 to 12.
