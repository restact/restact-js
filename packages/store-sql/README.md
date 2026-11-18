# @restact/store-sql

An `ObjectStore`, a `VerbStore` and an `ArtifactStore` for `@restact/core` that keep their data in a SQL database.
The package has the shared store and the SQLite backend. The Postgres and Cloudflare D1 backends are the next
additions in this release. Every object and verb operation is one autocommit statement, and a conditional write wins
or loses by the number of rows it changed.

```ts
import { DatabaseSync } from "node:sqlite";
import { createCore } from "@restact/core";
import { sqliteStore } from "@restact/store-sql/sqlite";

// `runner` and `principal` as in the root README.
const { objects, verbs, artifacts } = sqliteStore(new DatabaseSync("restact.db"));
const core = createCore({
  basePath: "/restact",
  runner,
  objects,
  verbs,
  artifacts,
  principal,
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one database
});
```

Set `etagKey`. Without it the core makes a new key on each start, so entity tags change on restart and differ
across instances.

`sqliteStore` creates its tables when it is called. It accepts anything with `prepare(sql).all(...params)` and
`prepare(sql).run(...params)`, and imports none of `node:sqlite`, `better-sqlite3` or `bun:sqlite`.
Only `node:sqlite` is tested; `better-sqlite3` and `bun:sqlite` fit that shape. A database opened with
`readBigInts` works. `node:sqlite` prints an experimental warning on Node 22. For more than one process on one
file, use WAL and a busy timeout. One file serves one machine.

Artifacts are stored in chunks of 1 MiB and are never evicted. A `put` that stops part-way can leave unreferenced
chunk rows, which stay until a sweep removes them. The sweep is planned
([#173](https://github.com/stackumi/restact-js/issues/173)).

## Options

```ts
sqliteStore(db, { prefix: "restact_", namespace: "", pageSize: 500 });
```

- `prefix`: the table-name prefix, default `restact_`. It must match `^[a-z_][a-z0-9_]*$` and be at most 32 bytes, or
  the constructor throws a `TypeError`. Postgres truncates identifiers at 63 bytes without an error, and the longest
  name the store adds to a prefix is 16 bytes.
- `namespace`: default `""`. Every key carries it, so stores with different namespaces share one set of tables. It is
  at most 255 UTF-8 bytes of well-formed text without U+0000. A namespace separates the rows of hosts that each build
  their own store. It is not an authorization check: the store never compares it to a caller. A host that lets a
  request choose the namespace has given that request every tenant's data, so take it from your own verified
  configuration, never from request input.
- `pageSize`: the most rows one `list` or `children` page holds, default 500, an integer from 1 to 10000.
- `now`: a clock returning integer milliseconds, for tests. Default `Date.now`.

## Your own backend

`sqlStore(driver, dialect, options)` is the shared store. A driver is two functions, and it is synchronous when it
sets `sync: true`.

```ts
import { sqlStore, sqliteDialect, type Driver } from "@restact/store-sql";

const driver: Driver = {
  sync: true, // leave out when the functions return promises
  all: (sql, params) => rowsOf(sql, params), // rows as objects
  run: (sql, params) => rowsChangedBy(sql, params), // the count of rows the statement changed
};
const { objects, verbs, artifacts } = sqlStore(driver, sqliteDialect);
```

A `Dialect` supplies the parameter placeholder (`?` or `$1`), the binary column type and the key text type.
`sqliteDialect` and `postgresDialect` are exported. The driver must report the true row count, because that count
alone decides a conditional write. A driver error is never read as an absent object.

## Running the schema

`schema(dialect, { prefix })` returns the DDL, one statement per entry, each safe to run twice. `sqliteStore` runs it
for you. With `sqlStore`, run it in your migrations. The store reads `<prefix>meta` before its first statement and
throws, or rejects over an async driver, unless the tables are installed. Two errors tell an operator what to do:

- `@restact/store-sql: schema 1 is not installed under prefix <prefix>; run the exported schema`: the tables are
  missing, `meta` cannot be read, or one of its two rows is missing or not a whole number. Run the exported schema.
- `@restact/store-sql: the tables under prefix <prefix> need schema <n> or newer and this build is schema 1; upgrade
  @restact/store-sql`: a newer build installed the tables. Upgrade the package.

## What the store declares

The object and verb stores declare `atomicConditional: true`, and the object store declares
`consistency: "conditional"`. All three declare `sync: true` over a synchronous driver. One statement per write
rules out `atomic-invocation`. See [ADR 0016](../../docs/decisions/0016-sql-store.md).

## Key lengths

At its default `maxPathBytes` the core sends object keys of at most 1025 bytes, patterns of at most 1024 bytes and
verb names of at most 256 bytes. SQLite has no index entry limit a key of that size reaches. A SQLite value, such as
members or a verb's code, is bounded by its maximum string or BLOB length, 1,000,000,000 bytes by default. The store
refuses a path, pattern, name, owner, artifact key, namespace or cursor holding U+0000 or a lone surrogate, and an
object path without a leading slash, with a `TypeError` before any statement. The `TypeError` is thrown at the call,
on synchronous and async drivers alike, so a host that calls an async store directly cannot rely on the returned
promise to carry it.

## Scope

### Planned for after the first release

- A sweep of orphan artifact chunks ([#173](https://github.com/stackumi/restact-js/issues/173)).
- Durable Object SQL ([#161](https://github.com/stackumi/restact-js/issues/161)).
- MySQL ([#159](https://github.com/stackumi/restact-js/issues/159)).
- Redis ([#160](https://github.com/stackumi/restact-js/issues/160)).
- An ETag key kept in the store ([#165](https://github.com/stackumi/restact-js/issues/165)).
- Per-owner caps on objects and bytes ([#166](https://github.com/stackumi/restact-js/issues/166)).

### Waiting on other work

- `query` ([#111](https://github.com/stackumi/restact-js/issues/111)).
- The artifact prune helper ([#27](https://github.com/stackumi/restact-js/issues/27)).
- Publishing to npm, which is blocked on stackumi/restactd#476.

### Not planned

- A query builder or ORM dependency.
- A read-only mode option. Pass the store without its write methods.
- Sharing one database with restactd.
