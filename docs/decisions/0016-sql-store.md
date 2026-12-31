# 0016. SQL store

[Decision records](README.md) · [SQL storage](../../packages/store-sql/README.md)

Status: Accepted, 2026-11-17, for #102. Rulings under "Rulings" (Nathan, 2026-11-16 and 2026-11-17). Amended 2026-11-21,
for #196: section 6's artifact size reason. Amended 2026-11-24, for #242: section 3's `extra` fields.
Amended 2026-11-28, for #285 and #302: the Runtimes "Tested" bullet and Consequences' D1 limits bullet record a run
against real D1.
Amended 2026-11-28, for #187: section 6's chunk size reason and Consequences' D1 limits and row limit bullets record
the measured row limit and the `maxObjectBytes` guidance; the core adds no check.
Amended 2026-11-28, for #308: Consequences' row limit bullet counts an object's policy as stored and a verb's code and
policy as capped, and says declarations have no total cap.
Amended 2026-11-30, for #173: section 6's eviction item and head swap, Consequences' eviction and orphan items and the
sweep in "Extension path" are decided: a sweep of orphan chunks and of expired artifacts. Accepted, approved by Christopher Byrd, 2026-12-01.
Amended by ADR 0021 (2026-11-24): the route lookup is the `candidates` statement, and the schema has the index
`<prefix>verbs_pattern`.
Amended by ADR 0029 (2026-11-30), for #265: section 5's schema 2, the ledger tables and the compat range.
Amended by ADR 0033 (2026-11-30), for #166: section 5's schema 3, the `(ns, owner)` indexes and the schema each store
needs, and the extension path.

## Context

`memoryStore()` is the only store restact-js ships. A host that restarts loses every object and verb, a Worker has no
store that outlives an isolate, and two Node instances cannot share one. A production host needs a store that
persists, and draft ADR 0015 (#27, PR #153) refuses wasm verbs on a core with no `ArtifactStore`.

The draft leaves storage to the server. A server advertises the consistency level it provides and MUST NOT claim one
it does not (§consistency-txn, l.1717-1722). ADR 0005 turns that into the store contract: every object write and every
registration carries the version its authority was decided on, and the core writes only to a store whose version
check and write are one step (`atomicConditional`), because first-writer-owns (§ownership, l.1649-1651) holds only
then. ADR 0014 adds `children`. The suites in `@restact/core/contract` hold any store to the contract.

The hosts to serve are Node, with one instance or several, and Cloudflare Workers. A SQLite file serves one machine,
so a SQLite-only store leaves a Node host with more than one instance nothing to share; Postgres is the database such
hosts most often run. D1 is the database Workers bind. `node:sqlite` is built into the Node versions this repository
supports (`>=22.18`), needs no dependency, and is synchronous, so it can serve the object imports in process (ADR
0013). On all three a conditional write is one SQL statement.

The compare-and-swap statements carry the ownership guarantee. Written once, they are reviewed and fixed in one
place.

Line numbers are to the core draft at restact/restact a271075. A verb, an object value and a request are untrusted.
Host code is trusted, and that includes the stores, the dialect and the host's database connection.

## Decision

### 1. One package and a driver seam

`@restact/store-sql` holds one store implementation. Each backend is a subpath export that supplies a dialect and a
few lines of glue over the connection the host already has (Nathan, 2026-11-16). A sketch, illustrative and not the
implementation:

```ts
// "@restact/store-sql"
type Driver = {
  readonly sync?: true; // every call returns a value, never a promise
  all(sql: string, params: readonly unknown[]): MaybePromise<Record<string, unknown>[]>; // reads
  run(sql: string, params: readonly unknown[]): MaybePromise<number>; // writes and DDL: rows changed
  lostRace?(error: unknown): boolean; // true: this error from a conditional write means it lost the race
  chunksPerRead?: number; // `get` reads this many chunk rows per query; absent: all of them in one
};
type Dialect = {
  param(i: number): string; // 1-based placeholder: "?" or "$1"
  blob: string; // "BLOB" or "BYTEA"
  keyText: string; // "TEXT" or 'TEXT COLLATE "C"'
};
type StoreOptions = { prefix?: string; namespace?: string; pageSize?: number; now?: () => number };
sqlStore(driver, dialect, opts?): { objects: ObjectStore; verbs: VerbStore; artifacts: ArtifactStore };
schema(dialect, opts?): string[]; // the DDL, one statement per entry, for the host's migrations
sqliteDialect; postgresDialect;

// "@restact/store-sql/sqlite": anything with prepare(sql).all(...params) and prepare(sql).run(...params)
sqliteStore(db, opts?); // sync; runs the schema itself
// "@restact/store-sql/postgres": the host's query function, returning { rows, rowCount }
postgresStore(query, opts?); postgresSchema(opts?);
// "@restact/store-sql/d1": the D1 binding
d1Store(db, opts?); d1Schema(opts?);
```

- The package has no runtime dependency and no `node:` import. `@restact/core` is a peer dependency, for types only,
  as in `@restact/hono`.
- Backend arguments are typed by shape. No `node:sqlite`, `pg` or Cloudflare type is imported, so `better-sqlite3`
  and `bun:sqlite` fit `sqliteStore`, and `pg` or postgres.js fit `postgresStore` through a query function. The tests
  cover `node:sqlite`, `pg` and postgres.js against a Postgres 17 server, and D1 under miniflare.
- D1 uses `sqliteDialect`. SQLite and Postgres share `ON CONFLICT DO NOTHING`, so the store writes every
  insert-if-absent once: an object or verb create, an artifact head where there was none, and the `meta` rows. The
  dialect has no hook for it. A dialect that needs another form adds an optional field ("Extension path").
- The shared code runs synchronously over a `sync` driver and asynchronously otherwise, from one definition. The
  three stores declare `sync: true` exactly when the driver does, which is on SQLite.
- `sqliteStore` runs each `schema` statement through `run` at construction (`IF NOT EXISTS` throughout). Postgres and
  D1 hosts run `postgresSchema()` or `d1Schema()` in their own migrations, because a production role often cannot
  run DDL.
- `chunksPerRead` exists because, measured through miniflare, a read of many 1 MiB chunks in one query does not work
  (section 6). When a driver sets it, `get` reads the chunk rows in groups of that many, by a range on the chunk index
  `i`, in order. Each group is converted to bytes as it arrives, so an invalid value rejects before the next group is
  asked for. A group that returns fewer rows than asked for is the same torn read as a short single read. When it is
  absent, `get` issues one `SELECT` for all the chunks. The D1 driver sets 1. SQLite and Postgres leave it unset.
- The glue reads each backend's row count: `node:sqlite`'s `changes`, which is a `bigint` when the host opened the
  database with `readBigInts` (`1n` is a win), D1's `meta.changes`, and the Postgres `rowCount` (section 2).

### 2. One statement per operation

- Every object and verb operation is one statement in autocommit. An artifact `put` or `get` is a short sequence of
  single statements (section 6). No statement opens a transaction or uses `RETURNING`.
- Create is `INSERT … ON CONFLICT DO NOTHING`, replace is `UPDATE … WHERE <key> AND version = ?`, and delete is
  `DELETE … WHERE <key> AND version = ?`. The write wins when `run` reports one row changed and loses the race when
  it reports none or fails with an error the driver's `lostRace` accepts (below). Nothing else decides it.
- Postgres makes a concurrent `UPDATE` of one row wait and test its `WHERE` again against the committed row, and
  resolves concurrent inserts of one key to one row under `ON CONFLICT DO NOTHING`. SQLite and D1 run one writer at a
  time. On each, the check and the write are one step, so all three declare `atomicConditional: true`.
- On Postgres a `rowCount` of `null` counts as 0. A lost race is the driver's call, made for conditional writes only
  (the three object writes, the three verb writes and the artifact head swap). When one of those statements fails,
  the store asks the optional `Driver.lostRace` once with the error; if it returns `true` the write counts as 0 rows
  changed, and otherwise the error propagates. The Postgres driver answers yes for SQLSTATE `40001` (a serialization
  failure). A read, a chunk insert, a cleanup delete and the schema check never consult it, and their errors
  propagate with their `code`. Every propagated error is answered `503` by the core (`unavailable`, l.1904) with no
  detail from the error (ADR 0005). A chunk insert that fails or reports other than one row changed makes `put` fail
  before the head swap, so a head never names a missing chunk; the chunks already written stay as orphans for the
  sweep. A `put` whose cleanup delete fails after it won the swap rejects although the artifact is stored, and the
  caller's retry is harmless. SQLite supplies no `lostRace`, because its busy errors are not lost races, and a later
  backend supplies its own.
- Conditional writes keep exactly one winner at every isolation level, but only READ COMMITTED and REPEATABLE READ
  are advised. Under SERIALIZABLE, Postgres's predicate locks cover index pages, and on a small table the whole
  relation, so a write that no other writer touched can fail with `40001`. The store reports it as a lost race and the
  core answers `409` after its retries. A read or an unconditional statement can also fail with `40001`, which the
  core answers `503`. Measured on Postgres 17 over a pool of 8 connections, 64 writers, 640 single conditional
  replaces on distinct keys, each retried by the core's loop: 168 ended in `409` under SERIALIZABLE in one run and
  107 in another, none at READ COMMITTED, and none falsely at REPEATABLE READ. The README
  tells a host to run the pool at READ COMMITTED or REPEATABLE READ, and a host that needs SERIALIZABLE elsewhere
  gives the store its own pool.
- `version` is a fresh `crypto.randomUUID()` on every write, made by the store, so a key deleted and created again
  never reuses one (ADR 0005). It never leaves the core.
- `getAccess` selects `owner`, `policy` and `version` and never `members`. `list` selects the header columns and
  never `code`, so a verb's code does not ride in every resolution and discovery read. No statement uses `LIKE`.
- All three declare `consistency: "conditional"`. The core then advertises the `conditional` level and
  `atomic-conditional` (l.1725-1752). One statement per write rules out `atomic-invocation` (l.1753-1757): all data
  one invocation mutates must commit or be discarded together, and writes to two objects in two statements without a
  transaction cannot promise that. `transactional` (l.1758-1761) is out of reach for the same reason. An atomic batch
  on the driver would be an additive change ("Extension path").

### 3. Values

- `policy`, `members`, `declarations` and `extra` are JSON text in a `TEXT` column on every backend. `JSON.stringify`
  escapes U+0000 and lone surrogates, so the text holds any value the core accepts and reads back unchanged.
- Not `JSONB`: Postgres refuses `\u0000` inside a `JSONB` string and does not keep the order of object keys, so values
  would round-trip differently on one backend.
- `extra` holds every `VerbRecord` field that no column holds: `artifactHashes` today, and any field
  #27 adds (`componentSha256` in draft ADR 0015) with no schema change. It never holds a column's field, so nothing
  read from it replaces a record's owner, policy or version. It holds JSON values only.
- `code` is `BLOB` on SQLite and D1 and `BYTEA` on Postgres.
- Every result is built fresh from its row: parsed JSON, and a new `Uint8Array` of exactly the code bytes, whether the
  driver returned a `Uint8Array`, a `Buffer` that may be a slice of a shared pool (`pg`), an `ArrayBuffer` or an
  array of numbers (D1). Values are copied on the way in and on the way out, as `memoryStore()` copies them.
- Objects and verbs carry `created_at` and `updated_at`, integer milliseconds from the store's clock (`Date.now()`,
  or `now` in tests). A create sets both and a replace moves `updated_at`. The core does not read them. Expiry,
  pruning, quota windows, `Last-Modified` and audit want them, and real times cannot be backfilled.

### 4. Keys

- Keys compare byte for byte. Postgres key columns are `TEXT COLLATE "C"`; SQLite and D1 compare text with their
  default `BINARY` collation. Keys that differ only in case, a trailing space, `%`, `_` or `'` stay distinct, as the
  contract suites require (ADR 0005).
- The store sets two columns from an object's key on every create: `parent`, the key one segment up
  (`path.slice(0, path.lastIndexOf("/"))`), and `leaf`, its last segment (`path.slice(path.lastIndexOf("/") + 1)`).
  `children` matches `parent` for equality, never a `LIKE` prefix, so `children("/a_")` cannot list `/ab/x`.
- The store refuses a path, pattern, verb name, owner or artifact key holding U+0000 or a lone surrogate. It throws
  before any statement, and the core answers `503`. Postgres cannot hold U+0000 in text, and drivers replace a lone
  surrogate with U+FFFD when they encode UTF-8, so without the refusal two keys could share a row and one principal
  could match another's stored owner. The core refuses such paths, routes and `sub` values before any store call (ADR
  0005 and 0006, amendments of 2026-11-29), so the store's refusal is a second line.
- Paging is by keyset. `list()` pages over the primary key `(ns, name, pattern)` and `list(name)` over the patterns
  of one name on the same key, so resolution reads one name's headers from the index (ADR 0005).
  Amended by ADR 0021 (2026-11-24): resolution and `shape` read `candidates(path, name?)`, one statement that walks the
  path's segments and reads only the rows whose pattern can match. `list` pages stay for discovery and the deploy
  `calls` check. `children(path)`
  pages over the index `(ns, parent, leaf)`, ordered by `leaf`, which within one parent is the order of `path`
  (Nathan, 2026-11-17). A cursor names the last key a page returned, never an offset, and is bound as a parameter
  like any key.
- A page holds at most `pageSize` rows: default 500, an integer from 1 to 10000, or the constructor throws a
  `TypeError`.

### 5. Schema

```
<prefix>meta            (key PK, value)                       rows: schema = 3, compat = 1
<prefix>objects         (ns, path, parent, leaf, owner, policy, members, version, created_at, updated_at,
                         PK (ns, path))                       index (ns, parent, leaf)
                                                              index (ns, owner), added by ADR 0033
<prefix>verbs           (ns, name, pattern, owner, policy, declarations, lang, code, extra, version,
                         created_at, updated_at, PK (ns, name, pattern))
                                                              index (ns, pattern, name), added by ADR 0021
                                                              index (ns, owner), added by ADR 0033
<prefix>ledger          (ns, kind, scope, owner, holder, state, ...)   added by ADR 0029
<prefix>ledger_charge   (ns, owner, win, n)                            added by ADR 0029
<prefix>artifacts       (ns, key, gen, chunks, bytes_len, put_at, PK (ns, key))
<prefix>artifact_chunks (ns, key, gen, i, bytes, put_at, PK (ns, key, gen, i))
```

- `prefix` names the tables, default `restact_`. It is interpolated into SQL, so `sqlStore` and `schema` throw a
  `TypeError` unless it matches `^[a-z_][a-z0-9_]*$` and is at most 32 bytes, because Postgres truncates identifiers
  at 63 bytes without an error and the longest name the store adds is 20 bytes, `artifact_chunks_pkey`, the name
  Postgres gives that table's primary key index. At a 32-byte prefix the longest identifier is 52 bytes, under the
  limit.
- `namespace` (`StoreOptions.namespace`, default `""`) is the leading `ns` column of every key except `meta`'s. Every
  statement binds it, and it is never interpolated. It must be well-formed text without U+0000 and at most 255 UTF-8
  bytes, or the constructor throws a `TypeError`. Stores with different namespaces on one table set never see each
  other's objects, verbs or artifacts, so tenants can share one table set, each with its own core over
  `sqlStore(driver, dialect, { namespace })` (Nathan, 2026-11-17). A later primary-key change would rewrite every
  table, which is why `ns` is in schema 1. Artifacts are namespaced too, so one namespace is one store.
- `<prefix>meta` holds two rows: `schema`, the schema installed, and `compat`, the lowest code schema that may still
  use the tables. This code is schema 3. The object and verb stores run when
  `compat <= 3 && 3 <= schema`, because they read the owner indexes for the caps (ADR 0033), and refuse a table set
  without them. The artifact store needs only the tables of schema 1 and runs when `compat <= 3 && 1 <= schema`. The
  ledger needs `schema >= 2` and rejects its calls on a schema-1 database. An additive change (a new table or a
  nullable column) raises `schema` and leaves `compat`, so instances on the older build keep working while a host
  rolls out the newer one. A breaking change raises both. Here `schema` is 3 (ADR 0029 added the
  ledger tables, ADR 0033 the owner indexes) and `compat` is 1.
- The schema check runs before the store's first statement: at construction over a `sync` driver (after
  `sqliteStore` has run the schema), and before the first call over an async driver, where only a passing check is
  kept. It throws unless `meta` allows this code, with an error that names the prefix and the exported schema. An
  older build then refuses a newer table set with an error that names the `compat` it needs and says to upgrade the
  package, and a host that skipped its migration gets the "not installed" error.
- Missing tables reject. They are never read as an absent object, verb or artifact: the `meta` read fails on a table
  set that was never created, and the store turns no driver error into `undefined` or `false` other than one that
  `Driver.lostRace` accepts from a conditional write (SQLSTATE `40001` on Postgres).

### 6. Artifacts

- An artifact is stored in chunks of at most 1 MiB (1,048,576 bytes) on every backend. A D1 row holds at most
  2,000,000 bytes, and an artifact can be larger: ADR 0015 accepts a 2 MiB component on the pool, and at the ratio
  its calibration measured at 10 MiB (about 1.7 times the component) that component's artifact is about 3.4 MiB. Even
  the 1 MiB in-process cap gives an artifact close to the limit. One row per artifact cannot work there, and one code
  path for all three is simpler than a D1 special case. 1 MiB is under D1's documented 2,000,000-byte limit on a
  value or row, which miniflare does not enforce. Real D1 refused rows from a size between 8,000,000 and 8,500,000
  bytes on 2026-11-28 (see Consequences), so the chunk size fits under both figures.
- D1 returns a BLOB as a plain array of numbers. The D1 driver passes rows through, and the store converts each array to
  a `Uint8Array` and checks every element is a byte (a verb's `code` and each chunk). Through miniflare, one `SELECT` of
  32 chunks of 1 MiB kills the local runtime, and reading costs about 0.3 s per MiB whatever the group size. The D1
  driver therefore reads one chunk per query (`chunksPerRead: 1`): a `get` of n MiB is n + 1 queries, the head and n
  chunks.
  A `put` is one query per MiB plus the head statements, plus one sweep statement when it runs the sweep. The first
  call on a store instance adds the `meta` read, and a torn read repeats the head and chunk queries, up to three
  times. On the 50-query free plan a large artifact's `put` and `get` in one invocation use a large share of the
  limit, and a `get` that retries can reach it, where the driver's error propagates.
- `put(key, bytes)` moves the head row by compare-and-swap on its generation. Each step is one statement, and the
  chunk inserts are one statement per chunk:
  1. Read the head's generation `g0`, if the key has a head.
  2. Insert each chunk under a fresh random generation `g1`, with `put_at` from the store's clock.
  3. Swap the head: when step 1 found a head, an upsert that inserts the head with `gen = g1`, `chunks`, `bytes_len`
     and `put_at`, and on conflict updates the row where the key's `gen` is still `g0`; when it found none, an
     insert-if-absent. One row changed wins; none loses, as for an object write. The upsert means a head the sweep
     deleted between steps 1 and 3 gets a fresh head, so such a put wins, while a head another put changed still
     beats this put.
  4. The winner deletes the chunks of `g0`, the generation it replaced, and nothing else. A loser deletes its own
     chunks of `g1` unless a head row names `g1`, in the same statement. Both puts resolve, except that a cleanup
     delete that fails rejects its `put` (section 2). Of two puts that both found the same head, the loser is ordered
     before the winner, as if it had been written and then replaced. A put whose head the sweep deleted finds no
     head to beat and writes it fresh, unless a concurrent first put wrote one first, which it then loses to.
- Generations are random and never reused, so a head that moved away cannot come back to `g0` and let a stale swap
  win. A generation becomes the head only after all its chunks are written, and only the put that replaces it
  deletes them, so the head's chunks are always present. After any interleaving of two puts of one key, `get`
  returns one of the two values whole, never a miss and never bytes from two generations.
- `get(key)` reads the head, then that generation's chunks in order of `i`. When a chunk is gone, or the count or total
  length does not match `chunks` or `bytes_len`, a concurrent put has replaced the generation, and `get` re-reads the
  head and reads again. After a second mismatch it reads again only if the head's generation changed since the mismatch
  before it, and it makes at most 4 reads of the head in all. On an undamaged store each retry follows a put that
  completed, and the bound stops a run of puts from holding a reader. A head whose generation does not change but still
  mismatches is damaged (rows missing under an unchanged generation): it gets one retry that no put caused, and then
  `get` answers `undefined`. Past the bound the store answers a miss (`undefined`) and raises no error at the bound, and
  never returns partial bytes; an error from the driver still propagates, and on D1 the retries cost queries that can
  reach the per-invocation limit first. A chunk count that is not a whole number or is negative sends no chunk statement
  and reads as a mismatch; a count of 0 with a length of 0 reads as empty bytes. On an undamaged store a reader
  therefore misses only when the head moves on four reads in a row. A miss costs a recompile, after which the core puts
  the artifact back (ADR 0005). A zero-length artifact reads back empty, not as a miss.
- The core hashes every artifact before use, so nothing a torn write could leave is ever run.
- `put_at` is integer milliseconds from the store's clock: on the head, the time of the swap, and on every chunk
  row, the time of its insert. An orphan generation has no head, so its chunks' `put_at` is what dates it.
- A sweep evicts (#173; Nathan, 2026-11-24). Draft ADR 0015 leaves eviction to the store, and a runner re-pin orphans
  every old key. It deletes orphan chunk rows, those of a generation no head names once their `put_at` is older than
  `orphanAfterMs` (1 hour by default), and whole artifacts whose head `put_at` is older than `expireAfterMs` (30 days).
  It never deletes the rows a head names, and a put in progress is younger than the window. Expiry dates from the
  head's write, a `get` never writes, and a put after expiry writes a fresh head. A `put` runs it opportunistically:
  one statement per run, at most once per `intervalMs` (1 hour) per process, keyed by prefix and namespace alone (stores
  over different databases that share both share an interval), expired heads in an even slot of `intervalMs` and
  orphan chunks in an odd one. Runs in adjacent slots alternate; a host whose puts always land on one parity runs one
  kind only and schedules `sweepArtifacts` instead. Each deletes at most 100 rows through
  `(ns, key) IN (SELECT ... LIMIT 100)` or `(ns, key, gen, i) IN (SELECT ... LIMIT 100)`. The head statement repeats
  the age test in its outer WHERE, so a head rewritten after the subselect read it survives Postgres's recheck. The
  chunk statement puts `NOT EXISTS` in the inner select and the age test outside it, so SQLite and D1 never read the
  bytes of a chunk a head names. The sweep follows the put's own write, its error is swallowed, and an aborted signal
  skips it. Hosts that schedule it set `artifactSweep: false` and call `sweepArtifacts`, exported and also carried by
  the object `sqlStore` and the three store functions return, bound to their own driver, tables, namespace and clock.
  It runs the two statements alternately until each deletes fewer than 100 rows or `maxStatements` (16) is reached.
  A statement binds at most 4 parameters, inside D1's cap of 100. The chunks of an expired head are orphans afterwards
  and the next chunk pass removes them. The prune helper that waits on #27
  is a different thing: a cache keyed by artifact key.

### 7. Key lengths

Amended by ADR 0018 section 8 (2026-11-20): object keys are 8 bytes longer for `/@shared/`.

At its default `maxPathBytes` of 1024 the core sends a store object keys of at most 1025 bytes (`/` and 1024 bytes),
patterns of at most 1024 bytes and verb names of at most 256 bytes (ADR 0005). With a namespace of at most 255 bytes,
the ceilings are:

- Postgres limits a btree index entry to about a third of a page, 2,704 bytes on the default 8 kB pages. Each index
  entry holds about one key, because the children index holds `parent` and `leaf`, which together are the key less one
  `/`. At the defaults the widest entry is the verb key `(ns, name, pattern)`, about 1,560 bytes; the object key
  `(ns, path)` and the children index `(ns, parent, leaf)` are about 1,300 bytes each. A key over the limit fails its
  statement, and the request is `503`. A host that raises `maxPathBytes` reaches the limit first on the verb key, at
  2,172 bytes with a 255-byte namespace and a 256-byte name, and on the two object indexes at 2,430 to 2,432 bytes.
  Both were measured on Postgres 17 with 8 kB pages and a 255-byte namespace, with random base64url keys, which do not
  compress; the next byte fails with SQLSTATE `54000`. Postgres compresses a long key that compresses well, so a
  compressible key goes further. The Postgres tests pin the limit with margins (accept 2,400 and refuse 2,480 for an
  object key; accept 2,100 and refuse 2,250 for a verb pattern), so a point release that moves it by a few bytes does
  not fail them.
- SQLite: no index entry limit the core can reach. A value is bounded by SQLite's maximum string or BLOB length,
  1,000,000,000 bytes by default.
- D1: its indexes are SQLite's, so the bound is the row, at most 2,000,000 bytes, which the key shares with the
  members or a verb's code (see Consequences).

Stores do not declare a maximum key length. The core's `maxPathBytes` is the one bound, and the package README gives
each backend's ceiling for a host that raises it.

### 8. What proves the declarations

- The three contract suites run on SQLite, Postgres and D1 through miniflare, `children` and paging included. The
  object and verb suites run at the default page size and at a page size of 1, because the object suite's `children`
  cases walk as few as 2 rows. The artifact suite runs once on each backend, because page size never reaches the
  artifact store.
- The race cases prove atomicity only where calls interleave (core README). The interleaving proof comes from two runs.
  On SQLite, two worker threads, each with its own connection to one file in WAL mode, race creates and replacements on
  the same keys. On Postgres, the cases run against a real server (Postgres 17) through a pool of eight connections, in
  CI as a service container. The Postgres tests run the races over separate connections and the index limit. The D1
  tests run the contract suites against miniflare, not real D1. Miniflare runs one D1 statement at a time, so the D1
  race tests show single-statement atomicity only.
- A driver that pauses between statements interleaves two artifact puts of one key, and `get` returns one of the two
  values.
- Unit tests over a recording driver pin that no statement uses `LIKE`, that `list` never selects `code` and
  `getAccess` never `members`, that every statement but the `meta` read binds the namespace, and that a refused key
  reaches no statement.

## Threat model

What each untrusted party controls, what it gains, and why that stays within the caller's authority:

- A request's object path, a deploy's pattern or name, an object-import path or a `core.invoke` route: any key the
  grammar and the cap admit. The core refuses U+0000 and lone surrogates before any store call, and the store refuses
  them before any statement. Keys are bound and compared byte for byte and no statement uses `LIKE`, so two different
  keys never share a row.
- A principal's `sub`, through the provider: the owner the store records. The core refuses a `sub` that holds U+0000
  or a lone surrogate. Any other `sub` is stored and returned exactly, so it never equals another principal's.
- An object value or policy: the JSON text the store writes. It is bound as a parameter, never read as SQL, and
  reads back exactly. The core caps its size (`maxObjectBytes`).
- A verb, as deployer: its code, declarations and policy, and as many verbs as its authority allows. All are bound
  as parameters, and `list` never carries `code`.
- A verb's code: any path and value through the object imports, within its deadline. It reaches the store only
  through the core's imports, decided for the frame's principal (ADR 0013), with the same refusals.
- A concurrent writer: a race on a create, a replace, a delete or an artifact put. Each object and verb write is one
  conditional statement, only one row changed wins, and an error the driver's `lostRace` accepts (`40001`) is a loss.
  An artifact head moves only by a compare-and-swap on its generation.
- Whoever can write the artifact tables: bytes under any key. The core hashes every artifact before use (ADR 0005),
  and a read that finds chunks from no single generation is a miss.

The store relies on the core for the authority decision and the version each write carries (ADR 0005), the path
grammar and the length caps, member names and the object size cap, cursors that never come from a client, and the
hash check on artifacts. The store makes no authorization decision.

The store refuses on its own: U+0000 and lone surrogates in a path, pattern, name, owner, artifact key or cursor (it
throws, and the core answers `503`) and in the namespace (`TypeError` at construction); an object path without a
leading slash; a `list` cursor that is not in the form the store issues (`TypeError`); a prefix outside
`^[a-z_][a-z0-9_]*$` or over 32 bytes; a namespace over 255 UTF-8 bytes; a page size outside 1 to 10000; and a table
set whose schema this code cannot use. Refused text throws at the call on a sync or an async driver alike. The
schema refusal throws at construction over a sync driver and rejects the call over an async one.

SQL text is built only from the checked prefix, the dialect's fixed strings and the store's own fixed text. Every
value is a bound parameter: keys, the namespace, cursor contents, JSON text, code and chunk bytes, versions,
generations, times and the page size. The dialect is one of the package's exports or host code, never request input.

The namespace is the host's choice and is not an authorization check. A host that takes it from request input it has
not verified lets a caller choose another tenant's data. The README says so.

Two limits remain. A page bounds rows, not bytes: a deployer who may deploy many verbs with large declarations or
policies makes every `list` page that holds them large, which costs memory on each resolution and discovery, and on
D1 a result over 50 MB fails the call (`503`). A smaller `pageSize` bounds it. And the store answers a key holding
U+0000 or a lone surrogate with `503`; the core refuses such input first (#162).

None of these gives a verb, a value or a caller authority beyond the caller's.

## Runtimes

- Node (`>=22.18`): `sqliteStore` over `node:sqlite` is synchronous, so the object imports and `shape` run in process
  on it as on `memoryStore()` (ADR 0013, ADR 0014). Node 22 prints an experimental warning for `node:sqlite`.
  `postgresStore` is asynchronous: the object imports on the pool only.
- workerd: `d1Store` over the binding is asynchronous, so an in-process verb gets `path` alone until JSPI (#15).
  Durable Object SQL storage is synchronous and gets its adapter in #161. No Dynamic Workers driver exists. The
  package loads on workerd because it has no `node:` import, and `crypto.randomUUID()` is a global on every runtime
  here.
- Deno and Bun: the package loads, `postgresStore` takes any query function, and `bun:sqlite` fits `sqliteStore` by
  shape. Neither is tested.
- Tested: `node:sqlite` and `pg` on Node, and D1 through miniflare's D1, which runs inside workerd. The store code
  under test runs on Node, not inside a Worker, and the automated tests do not run against real D1. One manual run on
  2026-11-28 (#285) passed 184 of 184 in the three D1 test files against real D1 through a remote binding, and `d1Store`
  in a deployed Worker answered every `verbs.candidates` call as expected, with at most 4 queries per request.

## Alternatives considered

- Three standalone packages, one per backend: plainer code and clearer package names, but the compare-and-swap
  statements would be reviewed and fixed in three places, and a fourth backend would have no seam.
- A shared core package and one package per backend: the chosen internals across four packages to version, for a
  few hundred lines. Splitting the one package this way later is a repackaging.
- A SQLite-only store: a file serves one machine, so a Node host with more than one instance would still have no
  store to share.
- A query builder or ORM (Knex, Kysely, Drizzle): a runtime dependency with its size and supply chain on every host,
  and a layer between the reviewer and the statements that decide ownership. Each operation is one fixed statement
  and needs no builder.
- Transactions, or `RETURNING` to read a write's outcome: D1 has no interactive transaction, a query function over a
  pool can run consecutive calls on different connections, and MySQL has no `RETURNING`, so either would shut a
  backend out of the seam. The row count decides the race without them.
- Advisory locks with write-set transactions, as restactd uses: they need one session held across statements, which
  a query function does not give. Single statements also work through PgBouncer in transaction mode and HTTP
  Postgres drivers.
- `JSONB` for policies, members and declarations: it refuses `\u0000` in a string and reorders keys, so values would
  change on the way through Postgres alone.
- A children index on `(ns, parent, path)`: each entry holds a key and its parent, about two keys, so on Postgres a
  raised `maxPathBytes` would overflow it at about 1,200 bytes.
- One row per artifact: a D1 row cannot hold an artifact over 2,000,000 bytes.
- An artifact put that upserts the head and then deletes every other generation of the key: two interleaved puts can
  each delete the other's chunks and leave the key a miss until it is put again.
- The store creating its tables on every backend: a production Postgres or D1 role often cannot run DDL.
- Artifacts shared across namespaces: it saves one compile per tenant with the same component, at the cost of a
  second rule for what a namespace sees.

## Consequences

- A host on any of the three backends gets `children`, `getAccess` and atomic conditional writes, as on
  `memoryStore()`. The object-import tokens follow ADR 0014: on SQLite in process and on the pool, on Postgres on
  the pool, and on D1 not until JSPI (#15) or Durable Object SQL (#161).
- A write costs the core's access read and one statement. A lost race costs another round, at most three, then `409`
  (ADR 0005).
- A Postgres or D1 host runs the exported schema as a migration. Until it does, and on an older build over a newer
  table set, every call fails with the schema error.
- A host passes the same `etagKey` to every core on one table set. Without it each core draws its own key, and every
  ETag changes on restart and across instances. Every README example passes one. #165 plans to keep the key in the
  store.
- A read replica breaks `consistency: "conditional"`. The Postgres query function points at the primary, and a D1
  host passes the binding itself, not a `withSession()` session.
- D1's limits, from Cloudflare's D1 limits page read on 2026-11-17: a row holds at most 2,000,000 bytes, a result at
  most 50 MB, a Worker invocation makes at most 50 queries on the Free plan and 1,000 on the Paid plan, and a database
  holds at most 500 MB on Free and 10 GB on Paid. Artifacts cost one query per MiB to write and to read, so they count
  against the query limit. A run on 2026-11-28 on the Free plan (#285, #302): real D1 accepted single BLOBs of 2,001,000
  and 2,100,000 bytes and a store object of about 2.1 MB. A further run on 2026-11-28 on the Free plan (#187), of plain
  SQL through D1's REST query endpoint, stored and read back single BLOBs of 4,000,000 and 8,000,000 bytes and refused
  8,500,000 bytes and more with `SQLITE_TOOBIG`; two 6,000,000-byte BLOBs in one row were refused, so the limit is on
  the row, between 8,000,000 and 8,500,000 bytes. Requests of 51 and 55 plain queries and a 51-query artifact read
  succeeded. Inside a Worker, artifact reads of 1, 5 and 20 MiB were byte-exact on 3 of 3 reads; at 44 and 48 MiB 1 of 2
  reads each, and at 60 MiB 3 of 3, ended with Cloudflare's "Worker exceeded resource limits" page (503), with no
  partial bytes. The cause is not established, and artifact reads were not measured on the Paid plan. The documented
  limits above stay the bound; the 8,000,000-byte figure is one measurement and not a limit to rely on.
- On D1 the row limit bounds an object's members and policy and a verb's code, policy and declarations together. An
  object's members and its policy are each capped by `maxObjectBytes` as stored, so a host sets `maxObjectBytes` at or
  below 960 KiB (983,040 bytes), where the two fields and the keys fit at the default `maxPathBytes`. A verb's code and
  policy are each capped and its declarations have no total cap, so a verb row can still pass the limit (#308). A write
  past the limit gets the driver's error, `503`, as with the Postgres key limit. The core adds no per-backend check;
  restactd likewise holds object data to one host-wide cap, 1 MiB and 1,024 keys. A wasm component is a verb's `code`,
  so #27's size options must fit under the row. Draft ADR 0015 allows components up to 10 MiB; that figure follows ADR
  0015.
- A `get` costs two queries, the head and then all its chunks in one `SELECT`; a concurrent put that forces the re-read
  repeats both, up to four head reads in all. A `put` costs one query per MiB plus three, and one more on the put that
  runs the sweep. On D1 a `get` costs the head plus one query per chunk (section 6).
- The orphan window must exceed the longest put. The core's own artifact put runs without a deadline, and a put still
  writing chunks when they pass `orphanAfterMs` loses them, so its head names missing rows and a `get` of the key
  misses until the next put of it. There is no floor on `orphanAfterMs` and no check at swap time.
- Artifacts are evicted by the sweep (section 6): after `expireAfterMs` without a put, and a deleted artifact is a
  miss that the core recompiles. A host that switches the automatic sweep off and never calls `sweepArtifacts` sees the
  tables grow with every re-pin, and on D1 the database size limit bounds them.
- A put that stops part-way leaves orphan chunks: its own generation when it stops before the swap, or after a lost
  swap before deleting them, and the replaced generation when it stops after a winning swap, or when a driver reports
  0 rows for a swap that landed. A later put of the key deletes only the generation it replaces, so the sweep removes
  the orphans once they are older than `orphanAfterMs`, and not before.
- `extra` holds JSON values only. A binary field added to `VerbRecord` needs its own column and a schema change.
- Tenants with the same component compile it once per namespace.
- `atomic-invocation` and `transactional` are not available on this store. The core advertises neither on any store
  (ADR 0013 section 7).

Revisit when:

- #27's record fixes the artifact key format: a cache in front of the `ArtifactStore`, since a
  SQL store moves the whole artifact over the connection on every read.
- The core gains a store `query` method, or the store interface changes for #41 or #134.
- A backend or capability planned below lands.

## Extension path

restact-js may later add features restactd has: an event log and outbox, idempotency records, async operations,
schedules, webhook replay, binary values, quotas and the `atomic-invocation` level. None is built here. What each
would need from a store was checked against this design.

- Atomic side records. An event row, a blob reference or an idempotency record must commit with the
  object write. The path is an optional `batch(statements)` on `Driver` that runs its statements atomically and
  returns each one's row count: D1's `batch`, one SQLite transaction, one Postgres transaction. It needs no
  interactive transaction, because the store makes each new `version` itself: a later statement in the batch can be
  conditioned on that version being present, which is true only if the conditional write won. `Driver` is an object,
  so the member is additive, and a store over a driver without it keeps single statements. This is also the path to
  `atomic-invocation`.
- New capabilities arrive as optional members or new stores on the core's interfaces, as `children` and `getAccess`
  did, as new tables under the same prefix, as a field on the object `sqlStore` returns, and with a contract suite
  that returns early for a store without the capability.
- New column types, such as an auto-increment sequence for an event log, and statement forms a dialect needs, such
  as the insert-if-absent and upsert forms of MySQL (#159), are optional `Dialect` fields whose defaults are the text
  used now.
- A schema change follows the `meta` numbers (section 5).
- `KEY` is a reserved word in MySQL, so a MySQL dialect quotes identifiers through an optional `Dialect` field (#159).
- The sweep needs no schema change, since every chunk row carries `put_at` (section 6). Without `put_at` it would
  delete the chunks of a put still in flight, whose swap could then win with chunks missing.
- A new backend is a dialect, or one of the two shipped, and glue that maps the host's connection to `all` and `run`
  with rows changed, as a subpath export. It ships when the three contract suites pass on it, the race cases over
  real concurrency, and its README gives its key and row ceilings. Durable Object SQL (#161) is `sqliteDialect` over
  `sql.exec(query, ...params).toArray()`.
- Added later: an index on `(ns, owner)`, added by ADR 0033 for the caps.
- Not added now: a change sequence on objects (an event log starts when the feature does and needs no backfill), and a
  generic blob table (the artifact chunk code is written so a second table can reuse it).

## Scope

### Planned for after the first release

Each has an issue, and each fits the seam without changing it. The package README lists them the same way.

- A Durable Object SQL adapter (#161): the one `sync` store on Workers.
- MySQL as another dialect (#159), after a spike that settles collation, key length and row-count behaviour.
- A Redis store (#160), after a spike that settles what it can declare about durability.
- The ETag key kept in the store (#165), so instances on one table set share it without the host handing it out.

### Waiting on other work

- `query` on the SQL store: added with the store interface method, when the core serves the Objects query.
- An R2 or KV `ArtifactStore`, a cache in front of the `ArtifactStore`, and the artifact key format: #27 decides.
- Storing the ETag (#41) and fewer reads per write (#134): each changes the store interface.
- Publishing to npm: blocked on restact/restactd#476.

### Not planned

- A query builder or ORM dependency.
- A read-only mode option. A host that wants one passes the store without its write methods (ADR 0005).
- One database shared with restactd. The schemas differ; the `restact_` prefix keeps only the table names apart.

## Spec

No spec change is needed. The draft leaves the storage engine to the server (l.1769-1772), and every rule this store
serves fits a server that writes with single statements and no transactions: the `atomic-conditional` guarantee
(l.1744-1750), first-writer-owns (l.1649-1651) and the trust rule for precompiled artifacts (l.2186-2189). The
path-length question is the one #163 took to restact/restact (ADR 0005).

## Rulings

Nathan, 2026-11-16:

- The first release ships Postgres, `node:sqlite` and Cloudflare D1. Durable Object SQL follows (#161).
- One package with one implementation and a driver seam, over three standalone packages and over a shared core with
  a package per backend.
- The store supplies an `ArtifactStore` on all three backends.
- Backends and features after the first release are written as planned for after the first release, never as
  non-goals.

Nathan, 2026-11-17:

- The design is approved, with its sections taken from the restactd comparison and its room for later features.
- The `ns` namespace column is in every primary key in schema 1.
- The objects table has a `leaf` column, and `children` pages over the index `(ns, parent, leaf)`, so a Postgres
  index entry holds about one key.
- The core caps an object path and a verb pattern at `maxPathBytes`, default 1024 and configurable (ADR 0005, #163).
