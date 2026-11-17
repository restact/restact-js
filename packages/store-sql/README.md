# @restact/store-sql

An `ObjectStore` and a `VerbStore` for `@restact/core` that keep their data in a SQL database. This release has the
SQLite backend. Every operation is one autocommit statement, and a conditional write wins or loses by the number of
rows it changed.

```ts
import { DatabaseSync } from "node:sqlite";
import { createCore } from "@restact/core";
import { sqliteStore } from "@restact/store-sql/sqlite";

// `runner` and `principal` as in the root README.
const { objects, verbs } = sqliteStore(new DatabaseSync("restact.db"));
const core = createCore({
  basePath: "/restact",
  runner,
  objects,
  verbs,
  principal,
  etagKey: process.env.ETAG_KEY, // at least 32 bytes, shared by every instance on one database
});
```

`sqliteStore` creates its tables when it is called. It accepts anything with `prepare(sql).all(...params)` and
`prepare(sql).run(...params)`, such as `node:sqlite`, `better-sqlite3` or `bun:sqlite`, and imports none of them.
A database opened with `readBigInts` works.

Artifacts are not in this package yet. Pass `createCore` an `artifacts` store from elsewhere if you need one;
the schema already holds the tables the artifact store will use.

## Options

```ts
sqliteStore(db, { prefix: "restact_", namespace: "", pageSize: 500 });
```

- `prefix`: the table-name prefix, default `restact_`. It must match `^[a-z_][a-z0-9_]*$`, or the constructor throws a
  `TypeError`.
- `namespace`: default `""`. Every key carries it, so stores with different namespaces share one set of tables and
  never see each other's data. It is at most 255 UTF-8 bytes of well-formed text without U+0000.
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
const { objects, verbs } = sqlStore(driver, sqliteDialect);
```

A `Dialect` supplies the parameter placeholder (`?` or `$1`), the binary column type and the key text type.
`sqliteDialect` and `postgresDialect` are exported. The driver must report the true row count, because that count
alone decides a conditional write. A driver error is never read as an absent object.

## Running the schema

`schema(dialect, { prefix })` returns the DDL, one statement per entry, each safe to run twice. `sqliteStore` runs it
for you. With `sqlStore`, run it in your migrations. The store reads `<prefix>meta` before its first statement and
throws, or rejects over an async driver, unless the tables are installed:
`@restact/store-sql: schema 1 is not installed under prefix <prefix>; run the exported schema`.

## What the store declares

Both stores declare `atomicConditional: true`, and the object store declares `consistency: "conditional"`. They
declare `sync: true` over a synchronous driver. One statement per write rules out `atomic-invocation`. See
[ADR 0016](../../docs/decisions/0016-sql-store.md).

## Key lengths

At its default `maxPathBytes` the core sends object keys of at most 1025 bytes, patterns of at most 1024 bytes and verb
names of at most 256 bytes. SQLite has no index entry limit a key of that size reaches. The store refuses a path,
pattern, name or owner holding U+0000 or a lone surrogate with a `TypeError`, before any statement.

## Scope

### Planned for after the first release

- Durable Object SQL (#161), MySQL (#159), Redis (#160).
- An ETag key kept in the store (#165) and per-owner caps on objects and bytes (#166).

Postgres and Cloudflare D1 come in this release, in the next two changes of this program.

### Waiting on other work

- `query` (#111), an artifact store (#27) and its prune helper.
- Publishing to npm, which is blocked on stackumi/restactd#476.

### Not planned

- A query builder or ORM dependency.
- A read-only mode option. Pass the store without its write methods.
- Sharing one database with restactd.
