# @restact/store-sql

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

Keep the verbs people install as well as the data they work on. Replace `memoryStore()`
in [your core](../../docs/mounting.md#build-the-core) with one of the stores below.
Each supplies `objects`, `verbs` and `artifacts` (compiled WebAssembly). Your HTTP routes
and the code inside your verbs stay the same.

| Database                        | Good fit                                 | First step                                                          |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------------------------- |
| [SQLite](#sqlite)               | One machine, including local development | Open a file. The store creates the tables.                          |
| [Postgres](#postgres)           | Several app instances sharing a database | Run `postgresSchema()` in one migration and connect to the primary. |
| [Cloudflare D1](#cloudflare-d1) | Workers with a D1 binding                | Apply `d1Schema()` and pass the binding to `d1Store`.               |

Use the same secret `etagKey` on every instance serving one database. It must be at
least 32 bytes. Without it the core generates a fresh key, so clients’ entity tags
stop matching after a restart.

## SQLite

[Install the local packages](../../docs/mounting.md#use-the-packages-outside-this-checkout),
including `@restact/store-sql`. In the Node module from the [mounting guide](../../docs/mounting.md#build-the-core),
keep your existing `principal` and `runner`. Replace the memory store as follows.

```ts
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "@restact/store-sql/sqlite";

const db = new DatabaseSync("restact.db");
export const core = createCore({
  basePath: "/restact",
  runner,
  principal,
  ...sqliteStore(db),
  etagKey: process.env.ETAG_KEY,
});
```

[Check the mount](../../docs/mounting.md#check-the-mount) and set `BASE` and `TOKEN` for your app.
[Create the shelf and its filter](../../README.md#create-the-shelf), restart the app from
the same directory and call `GET /restact/act/shelf:fits?input=5`. You should get the same two
games without uploading the function again. Close the database with `db.close()` after
the app finishes serving requests.

`sqliteStore` creates its tables when it is called. It accepts anything with `prepare(sql).all(...params)` and
`prepare(sql).run(...params)`, and imports none of `node:sqlite`, `better-sqlite3` or `bun:sqlite`.
Only `node:sqlite` is tested; `better-sqlite3` and `bun:sqlite` fit that shape. A database opened with
`readBigInts` works. On `node:sqlite` the store keeps up to 128 prepared statements and reuses them. One that bound more
than 16,384 characters and bytes in all is not kept, because SQLite holds a statement's last values. On the other two
every call prepares its statement, because theirs cannot say whether the database was closed.
`node:sqlite` prints an experimental warning on Node 22. For more than one process on one
file, use WAL and a busy timeout. One file serves one machine.

## Artifact cleanup

This section applies to all three databases. Artifacts are stored in chunks of 1 MiB. A `put` that stops part-way can leave unreferenced chunk rows, and an
artifact stays until it is put again, so a sweep deletes both ([#173](https://github.com/restact/restact-js/issues/173)):

- Orphan chunk rows: rows of a generation no head names, once their `put_at` is older than `orphanAfterMs` (default 1
  hour). The rows of the generation a head names are never swept, however old, and a `put` in progress is newer than
  the window.
- Whole artifacts whose head `put_at`, the time it was written, is older than `expireAfterMs` (default 30 days). A
  `get` never writes, so reading an artifact does not keep it. A `put` after expiry writes a fresh head. The chunks of
  a deleted head are orphans after that, and the next chunk pass removes them.

A `put` runs the sweep by itself, after its own write settles and at most once per `intervalMs` (default 1 hour) per
process and per prefix and namespace. The interval state is keyed by those two alone, so stores over different
databases that share both share one interval. Each run is one statement that deletes at most 100 rows of one
namespace. Its kind follows the clock: expired heads in an even slot of `intervalMs`, orphan chunks in an odd one. Runs
in adjacent slots alternate, but a process whose puts always land on the same parity (one put a day at a fixed time,
with a 1 hour interval) only ever runs one kind. A host with such a pattern schedules `sweepArtifacts` instead. An
error in the sweep is swallowed, and a `put` whose signal has aborted skips it.

```ts
sqlStore(driver, dialect, {
  artifactSweep: { intervalMs: 600_000, orphanAfterMs: 3_600_000, expireAfterMs: 604_800_000 },
});
sqlStore(driver, dialect, { artifactSweep: false }); // off: the host schedules the sweep
```

Set `orphanAfterMs` longer than the longest `put` you allow. The core's own artifact `put` runs without a deadline,
and a put that is still writing chunks when they pass `orphanAfterMs` loses them: its head then names missing rows,
and a `get` of that key misses until the key is put again. The default of 1 hour suits any put that finishes within it.

Each value is a positive safe integer, else `sqlStore` throws a `TypeError`. A host that schedules the sweep switches the
automatic path off and calls `sweepArtifacts`. The store `sqliteStore`, `d1Store`, `postgresStore` and `sqlStore`
return carries it bound to its own driver, tables, namespace and clock, so the host passes no driver:

```ts
// On D1: a Cron Trigger (triggers.crons in wrangler.jsonc), with the store built with artifactSweep: false.
export default {
  fetch: handle, // serves the core
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const store = d1Store(env.DB, { artifactSweep: false });
    // One bounded call per firing keeps the invocation inside D1's query limit; done: false is picked up by the next.
    ctx.waitUntil(store.sweepArtifacts());
  },
};
```

```ts
const store = sqliteStore(db, { artifactSweep: false });
const { artifacts, chunks, done } = await store.sweepArtifacts({ maxStatements: 16 });
```

The function `sweepArtifacts(driver, dialect, opts)` is exported too, for a host that owns the driver:

```ts
const { artifacts, chunks, done } = await sweepArtifacts(driver, dialect, {
  prefix,
  namespace,
  orphanAfterMs,
  expireAfterMs,
  maxStatements: 16,
  signal,
});
```

It runs the head statement and the chunk statement alternately, each bounded at 100 rows, until each kind has deleted
fewer than 100 rows (`done: true`) or `maxStatements` (default 16) statements have run. `done: false` means rows may
remain: call it again. The counts are rows deleted. It rejects when `signal` has already aborted. The 100-row bound and
`maxStatements` keep one call inside each backend's limits: a statement binds 2 parameters, far under D1's cap of 100
bound parameters, and a call sends at most `maxStatements` statements, so a D1 invocation's query limit is never
reached by the sweep alone. Postgres and SQLite run the same statements. A `get` that races a head's delete reads
nothing, never partial bytes.

## Request deadlines

Every method of the three stores takes the trailing `{ signal }` that `@restact/core` passes for its request deadline.
A call checks the signal before each statement it issues, so one that has not reached the database stops, and an
artifact `put` stops between its chunk inserts, before the head swap and before the drop of the replaced generation.
A statement already issued finishes and is not undone. A `put` that replaces a value and is aborted after its head swap
rejects although the swap landed, and the replaced generation's chunks stay for the sweep. The first `put` of a
key has nothing to drop, so it resolves.
The driver's own query gets no signal, so a statement already running at the database is not cancelled.

## Postgres

[Install the local packages](../../docs/mounting.md#use-the-packages-outside-this-checkout)
including `@restact/store-sql`. This example uses the `pg` driver (`pnpm add pg`).
Read [Running the schema](#running-the-schema) before upgrading an existing database.

`postgresStore(query, opts)` from `@restact/store-sql/postgres` takes a query function, so the package imports no
driver. The function takes the SQL and a parameter array (`$1` placeholders) and resolves to `{ rows, rowCount }`.

```ts
import pg from "pg";
import { postgresSchema, postgresStore } from "@restact/store-sql/postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, statement_timeout: 10_000 });
// Run once in your migration process before serving requests.
for (const sql of postgresSchema()) await pool.query(sql);

// In the app, pass these three stores to createCore in place of memoryStore().
const { objects, verbs, artifacts } = postgresStore((sql, params) => pool.query(sql, params));
```

With postgres.js, keep the same migration and replace the app’s query adapter.

```ts
import postgres from "postgres";

const sql = postgres(process.env.DATABASE_URL, { connection: { statement_timeout: 10_000 } });
const { objects, verbs, artifacts } = postgresStore(async (text, params) => {
  const rows = await sql.unsafe(text, params as never[]);
  return { rows: [...rows], rowCount: rows.count };
});
```

- Run `postgresSchema({ prefix })` in your migrations. `postgresStore` creates no tables, because a production role
  often cannot run DDL. The statements are safe to run again but not from two processes at once, because two
  concurrent `CREATE TABLE IF NOT EXISTS` can fail with a unique violation. Run them from one migration at a time.
  Until the schema is run, every call rejects with the schema error under "Running the schema".
- Point the store at the primary. A replica can serve a stale read to a conditional write, which breaks
  `consistency: "conditional"`.
- The query function must run each statement as its own autocommit transaction. Do not run it inside a transaction the
  host holds open: a failed statement would leave that transaction aborted.
- The query function must not send a write again by itself, after a lost connection for example. The first one may have
  landed; the repeat then changes no row, which the store reports as a lost race, and the core removes a secret's new value
  that the record already names. Let the error through. The same holds for a D1 binding you wrap and for a driver's `run`
  and `batch`.
- Run the store's pool at READ COMMITTED (the Postgres default) or REPEATABLE READ. Conditional writes keep exactly
  one winner at every level. Under SERIALIZABLE, Postgres can abort a write that no other writer touched, the abort
  counts as a lost race, and the core answers `409` after its retries; a read or an unconditional statement can also
  fail with `40001`, which the core answers `503`. In two runs of 640 uncontended writes from 64 writers on
  Postgres 17, 107 and 168 ended in `409` under SERIALIZABLE and none at READ COMMITTED. A host that needs
  SERIALIZABLE elsewhere gives the store its own pool.
- Key columns are `TEXT COLLATE "C"`, so keys compare byte for byte whatever the database collation is.
- Set `statement_timeout` on the pool. The store sets none, so a stuck statement holds a connection until the
  database ends it.
- The store is asynchronous, so a verb reaches its objects only on a runner that awaits imports: the pool, the workerd
  driver (`createWorkerdDriver`), or an in-process runner where the engine has JSPI (Node 24 and later, Deno, Bun and
  workerd). On the synchronous build (Node 22, or `asyncImports: false`) a verb has no object functions over it.
- A serialization failure (SQLSTATE `40001`) on a conditional write counts as a lost race. Any other driver error
  propagates, and the core answers it `503`.
- Back up with `pg_dump`. The tables are `<prefix>meta`, `<prefix>objects`, `<prefix>verbs`, `<prefix>artifacts`,
  `<prefix>artifact_chunks`, `<prefix>ledger` and `<prefix>ledger_charge`.
- Tested with `pg` 8.23 and postgres.js 4.1 on Postgres 17.

## Cloudflare D1

For the Worker that uses this store, see [Hono on Cloudflare Workers](../hono/README.md#cloudflare-workers).
[Run the schema](#running-the-schema) as a migration, then pass the database binding to `d1Store`.

```ts
import { createCore } from "@restact/core";
import { d1Schema, d1Store, type D1Like } from "@restact/store-sql/d1";

type Env = { DB: D1Like; ETAG_KEY: string };

// Once, as a migration:
export async function migrate(env: Env) {
  for (const sql of d1Schema()) await env.DB.prepare(sql).bind().run();
}

// Supply your Worker’s runner and principal as in the Hono guide.
export function buildCore(env: Env) {
  const { objects, verbs, artifacts } = d1Store(env.DB);
  return createCore({
    basePath: "/restact",
    hosts: ["club.example"], // replace with your Worker’s hostname
    maxObjectBytes: 960 * 1024,
    runner,
    // The in-process runner cannot preempt; the verbs in this table are the operator's own.
    trustedVerbs: true,
    objects,
    // Read-only by intent: this Worker cannot deploy verbs.
    verbs: {
      atomicConditional: false,
      list: verbs.list,
      candidates: verbs.candidates,
      get: verbs.get,
    },
    artifacts,
    principal,
    etagKey: env.ETAG_KEY, // a secret binding, set with `wrangler secret put ETAG_KEY`
  });
}
```

The [runner README](../runner/README.md#any-runtime) shows the in-process runner on workerd. The
[Hono README](../hono/README.md#cloudflare-workers) shows the secret binding and building the core once per isolate.

- Only trusted deployers should have access to a writable verb store on this database.
  The in-process runner used here can’t interrupt a script on Workers. The platform’s CPU
  limit can end the request without a `504`. For WebAssembly, `wall_ms` caps fuel during
  execution, but the platform limit still governs compilation and escaped code.
- For user uploads on hosted Workers, use the [Dynamic Workers driver](../runner/README.md#hosted-cloudflare) as the
  runner. It needs no [`trustedVerbs`](../core/README.md#trusted-verbs) there. With the in-process runner above, keep
  `trustedVerbs: true` and restrict who can write verbs.
- Pass the binding itself, not a `withSession()` session: a session may read from a replica, which breaks
  `consistency: "conditional"`.
- Before this Worker moves to a `@restact/runner` with a new pin, list the pin from the writable deployment; see the
  core README's [Upgrading the runner](../core/README.md#upgrading-the-runner).
- On D1, keep `maxObjectBytes` at or below 960 KiB (983,040 bytes). D1 documents a 2,000,000-byte limit on a value or
  row, and a record's fields share one row. An object's members and its policy are each capped by `maxObjectBytes` as
  stored. Two capped fields of 983,040 bytes come to 1,966,080 bytes and leave 33,920 for the keys and metadata, which
  take about 2.4 KB at the default `maxPathBytes`, plus the owner, so the figure covers an object row. A verb's code and
  its policy are each capped, and its declarations have no total cap, so the figure does not cover the whole verb row. A
  write past the limit gets the driver's error, which the core answers `503`. Artifacts are stored in 1 MiB chunks,
  which fit. One run of plain SQL against real D1 on the free plan stored and read back single BLOBs of 4,000,000 and
  8,000,000 bytes and refused 8,500,000 bytes and every larger size tried (`SQLITE_TOOBIG`); two 6,000,000-byte BLOBs in
  one row were refused, so the limit is on the row. That is about four times the documented figure, in one run on one
  plan. Cloudflare may enforce the documented limit, and 2,000,000 bytes stays the bound to plan for.
- Artifacts cost one query per MiB to write, plus one sweep statement on the put that runs the sweep (at most once per
  interval), and one per MiB to read. D1 documents a limit of 50 queries per Worker
  invocation on the free plan and 1,000 on the paid plan, so a large artifact uses a large share of that. The first call
  on a store instance adds the `meta` read. After a torn read, `get` repeats the head and chunk queries once, and again
  only while the head's generation keeps changing, for at most 4 head reads in all. On an undamaged store each retry
  follows a put that completed, and the bound stops a run of puts from holding a reader; a damaged head gets one retry
  and then `undefined`. A retry spends queries, so a large artifact can reach the invocation's query limit first, and
  then the driver's error propagates. Faster BLOB reads on D1 are tracked in
  [#179](https://github.com/restact/restact-js/issues/179). In the SQL run above, requests of 51 and 55 plain D1 queries and
  a 51-query artifact read succeeded on the free plan; that is an observation, and the documented limits stay the bound.
- Artifact reads inside a deployed Worker on the Workers Free plan, measured in one run: 1, 5 and 20 MiB came back
  byte-exact on all 3 reads each (4, 8 and 23 queries). At 44 MiB and at 48 MiB, 1 of 2 reads each ended with
  Cloudflare's "Worker exceeded resource limits" page (HTTP 503), and at 60 MiB all 3 did. No failed read returned
  partial bytes. The page does not say which resource ran out, so the cause is not established. These are observations
  on the free plan, not limits, and they say nothing about the paid plan, where artifact reads were not measured. Wasm
  verbs on Workers need the paid plan. At the ratio ADR 0015's calibration measured at 10 MiB (about 1.7 times the
  component, [ADR 0015](../../docs/decisions/0015-wasm-verbs.md) section 8), the default 1 MiB component cap gives an
  artifact of about 1.7 MiB.
- The automated tests run against miniflare's D1 from Node, not against real D1 and not inside a Worker. Miniflare does
  not enforce the 2,000,000-byte limit. In one manual run of the store code on Node against real D1 through a
  remote binding, `d1.test.ts`, `d1Contract.test.ts` and `d1ContractPaged.test.ts` passed 184 of 184, as under
  miniflare, with the same `rows_read` and `rows_written` counts. The same run deployed `d1Store` in a Worker: every
  `verbs.candidates` answer matched the expected headers, with at most 4 queries per request.

## Options

```ts
sqliteStore(db, { prefix: "restact_", namespace: "", pageSize: 500 });
```

- `prefix`: the table-name prefix, default `restact_`. It must match `^[a-z_][a-z0-9_]*$` and be at most 32 bytes, or
  the constructor throws a `TypeError`. Postgres truncates identifiers at 63 bytes without an error, and the longest
  name the store adds to a prefix is 20 bytes, `artifact_chunks_pkey`, the name Postgres gives that table's primary
  key index. At a 32-byte prefix the longest identifier is 52 bytes.
- `namespace`: default `""`. Every key carries it, so stores with different namespaces share one set of tables. It is
  at most 255 UTF-8 bytes of well-formed text without U+0000. A namespace separates the rows of hosts that each build
  their own store. It is not an authorization check: the store never compares it to a caller. A host that lets a
  request choose the namespace has given that request every tenant's data, so take it from your own verified
  configuration, never from request input.
- `pageSize`: the most rows one `list` or `children` page holds, default 500, an integer from 1 to 10000.
- `now`: a clock returning integer milliseconds, for tests. Default `Date.now`.
- `artifactSweep`: `false`, or `{ intervalMs, orphanAfterMs, expireAfterMs }` (defaults 1 hour, 1 hour, 30 days), each a
  positive safe integer. See the sweep under Artifacts above.

## Your own backend

`sqlStore(driver, dialect, options)` is the shared store. A driver is `all` and `run`, and it is synchronous when it
sets `sync: true`. It may add `batch` (see [Object binding](#object-binding)); it may also add `lostRace(error)`, which the store asks only when a conditional write fails: `true`
makes that write count as 0 rows changed (a lost race), and any other answer lets the error propagate. Other
statements never consult it. `run` and `batch` never send a write again by themselves: a repeat of a write that landed looks
like a lost race.

It may also set `chunksPerRead`, the number of artifact chunk rows `get` reads per query.
It must be a positive integer, or `sqlStore` throws a `TypeError`. Each group is converted to bytes as it arrives, so
the driver's raw rows are not held across groups. Left out, `get` reads all the chunks in one query. The D1 driver sets
it to 1.

A driver may also set `maxRowBytes`, the largest row its backend accepts. The ledger's `maxResultBytes` is
then 131,072 bytes less, room for the rest of the row (see [The request ledger](#the-request-ledger)). It must be a safe
integer above 131,072, or `sqlStore` throws a `TypeError`. The D1 driver sets it to 2,000,000.

```ts
import { sqlStore, sqliteDialect, type Driver } from "@restact/store-sql";

const driver: Driver = {
  sync: true, // leave out when the functions return promises
  all: (sql, params) => rowsOf(sql, params), // rows as objects
  run: (sql, params) => rowsChangedBy(sql, params), // the count of rows the statement changed
  // Optional: runs the statements in order as one transaction, atomic and isolated, and returns each one's row count.
  batch: (stmts) => runInTransaction(stmts),
};
const { objects, verbs, artifacts } = sqlStore(driver, sqliteDialect);
```

A `Dialect` supplies `param(i)` (the placeholder, `?` or `$1`), `blob` (the binary column type), `keyText` (the key text
type) and four fragments the route lookup uses. `segments` is one `?` bound to a JSON array of strings, read as rows
`(i, s)` in the key collation; on Postgres the parameter is cast through text. `empty` is the empty prefix, in the
key collation.

`fetch(table, on)` is the join from the walked prefixes, alias `u` with column `u.p`, to the stored
rows, alias `x`; `on` refers to `x` and `u.p`, and the fragment yields every column of the exported `HEADER_COLS`,
`extra` included. A header reads the verb's `codeBy`, `declBy` and `codeFullAuthority` mark from `extra`, which also holds the record's `callOwners` ([ADR 0043](../../docs/decisions/0043-lent-reach.md)). A fragment that does not yield
`extra` fails every route lookup (the store selects `x.extra`), so candidates fail and invocations in that namespace
answer `503` ([ADR 0034](../../docs/decisions/0034-owned-by-caller-writers.md)).
It must make the planner probe an index for each prefix and never hash, merge or scan the table: SQLite needs
`CROSS JOIN`, Postgres a `LATERAL` subquery with `OFFSET 0`.

`point(col, value)` tests that a column equals a value
without letting the planner choose a sequential scan from the statistics: SQLite writes plain equality, Postgres
writes `col = v AND col >= v AND col <= v`. A custom dialect must supply all four.
`sqliteDialect` and `postgresDialect` are exported.

The driver must report the true row count, because that count,
or the driver's `lostRace` for a failed conditional write, decides it. A driver error is never read as an absent object.

## Object binding

Each object or verb operation normally runs as one autocommit statement. For a conditional
write, the number of rows changed tells the store whether it won. The exceptions are
`verbs.putBound` and `verbs.deleteBound` on SQLite and D1, which run two statements in one atomic batch.

Under strict [object binding](../core/README.md#object-binding) the core needs four members that both stores provide
(`verbs.putBound`, `verbs.anchors`, `verbs.anchored` and `objects.foreignBelow`), and no schema change of its own. They
also provide the optional `verbs.deleteBound`.

- `putBound` writes a verb and gives its anchor object a new version in one atomic step. On Postgres it is one
  statement, a data-modifying `WITH` that locks the anchor row at the decided version, writes the verb row, and bumps
  the anchor's version only if the verb write returned a row, so a pool needs no pinned client. On SQLite and D1 it is
  two statements sent through `Driver.batch` or `D1Like.batch`: the verb row is written only where the anchor still has
  the decided version, and the anchor is bumped only where the verb row now has the new version.
- `deleteBound` removes an object, only at the version the core read, and every verb anchored there. On Postgres it is one
  `WITH` that locks the object's row first, as `putBound` does. On SQLite and D1 it is two statements in one batch.
- `Driver.batch` and `D1Like.batch` must run their statements atomically and isolated from other statements, or be
  omitted. A driver or binding that omits `batch` on a two-statement dialect gets a store with no `putBound` or `deleteBound`, and
  `createCore` then refuses `strict` and names the opt-out `objectBinding: "implicit"`. `sqliteStore` supplies a
  `batch` that runs `BEGIN IMMEDIATE` on its connection, so it needs a synchronous connection; `d1Store` passes
  `D1Like.batch` through when the binding has one (D1 runs a batch atomically).
- `anchored` pages the verbs anchored at an object with one range scan of `verbs_pattern` over the pattern and the
  patterns that begin with `<pattern>/{id}`. An object `DELETE` under `strict` costs that listing plus one delete per
  anchored verb.
- `foreignBelow` is one range scan of the object table's primary key from `<path>/` to `<path>0` with `LIMIT` of the
  bound plus one, so it reads at most 1001 rows and a sibling such as `/ab` beside `/a` is outside it.
- `scan` is one range query of the object table's primary key, `path >= <prefix>` and `path < <upper>` (and `path > <after>`),
  ordered by path with `LIMIT` of the page plus one (ADR 0031). Given `{ descending: true }` it is `path < <after>` and
  `ORDER BY path DESC`, and the store declares `scanDescending`. `<upper>` is the prefix with its last `/` replaced by
  `0`. It needs a UTF-8 database (see the encoding note below): on a UTF-16 SQLite database the range is wrong. On
  Postgres `path` is `TEXT COLLATE "C"`, so the range and the order are byte order and the primary key serves them; no
  further index is needed.
- A deploy under `strict` costs two primary-key reads (the verb and its anchor) before the write.

## Running the schema

`schema(dialect, { prefix })` returns the DDL, one statement per entry, each safe to run again (on Postgres, not
concurrently). `sqliteStore` runs it for you. With `sqlStore`, run it in your migrations. The store reads
`<prefix>meta` before its first statement and throws, or rejects over an async driver, unless the tables are
installed. Two errors tell an operator what to do:

- `@restact/store-sql: schema 3 is not installed under prefix <prefix>; run the exported schema`: the tables are
  missing, `meta` cannot be read, one of its two rows is missing or not a whole number, or the tables are older than
  schema 3 and lack the owner indexes. Run the exported schema. The object and verb stores need schema 3; the artifact
  store needs 1 and the ledger 2 (their errors name those numbers). A synchronous driver checks schema 3 when the store
  is constructed, for every store, so one over schema 2 tables throws there.
- `@restact/store-sql: the tables under prefix <prefix> need schema <n> or newer and this build is schema 3; upgrade
  @restact/store-sql`: a newer build installed the tables. Upgrade the package.

Run the schema before this build rolls out. The schema number is 3: `schema()` ends with an `UPDATE` that raises it
to 3, after both owner indexes exist, and never lowers a higher number, so a run that stops partway leaves the tables
refused rather than half-indexed. `compat` stays 1, and this build accepts `compat` up to 3. An older build keeps
working on schema 3 tables: it ignores the indexes, and the database keeps them right for its writes.

## The request ledger

The store has a fourth member, `ledger`, a `RequestLedger` (see the [core README](../core/README.md#the-request-ledger))
with `durable: true`. It keeps its entries in two tables that share the store's `prefix` and `namespace`:

- `<prefix>ledger`, keyed by (`ns`, `kind`, `scope`), holds one row per claim or done entry: `owner`, `holder`,
  `state`, `fingerprint`, `lease_until`, `retain_until`, `bytes`, and for a stored result `status`, `headers` (JSON
  text) and `body` (a blob column). An index on (`ns`, `owner`, `retain_until`) serves the owner caps, and
  one on (`ns`, `kind`, `retain_until`) the total caps.
- `<prefix>ledger_charge`, keyed by (`ns`, `owner`, `win`), holds the count of `charge`.

The tables came with schema 2, and `schema()` raises the number to 2 once they exist. A host on Postgres or D1 runs
the exported schema as a migration before it uses `ledger`; until then every ledger call rejects with
`@restact/store-sql: schema 2 is not installed under prefix <prefix>; run the exported schema`.

`claim` is one insert-or-update statement with the cap checks as subqueries, so it needs no interactive transaction.
SQLite and D1 serialise writers and hold the caps exactly. Postgres runs at `READ COMMITTED`, so several claims racing
for the last free place can each pass the count and exceed a cap by the number of racers; results racing for the last
room of `totalBytes` in `accept` can overshoot it the same way. `accept` and `release` take `now` and match only a live
claim held by `holder`. A claim counts one entry against the total count and its `reserveBytes` against the owner's byte
cap only; a claim that reserves 0 bytes skips the byte caps and the byte subqueries. The total byte cap sums done rows. `accept` takes the caps and is one update conditioned on the stored total
plus the result fitting `caps.totalBytes`. A result that does not fit deletes the claim and answers `false`. A host on
more than one instance gives every instance the same database.

- The total count cap counts live rows per namespace, the total byte cap only done rows, and `memoryLedger` has no
  namespaces.
- Nothing in the store removes a row once it expires. A core with `idempotency` set starts `ledger.sweep(now, 1000)` from a
  keyed request at most once per 60 s, without waiting for it, and ignores its errors
  ([core README](../core/README.md#idempotency-key)). A host that wants a bound whatever its traffic calls
  `ledger.sweep(now, limit)` on a schedule too, and on a Cloudflare Worker a Cron Trigger is the only way to be sure it
  runs, because nothing keeps the core's sweep alive after the response. The sweep also deletes
  `ledger_charge` windows that have three newer windows of the same owner; `charge` refuses a window at two, and the
  extra one covers a Postgres charge whose snapshot predates the window that closed it. For the total
  caps each `claim`, and each `accept` that stores a result, reads the rows of its kind through the index
  `<prefix>ledger_retain` on (`ns`, `kind`, `retain_until`). SQLite then reads no expired row, so rows that wait for a
  sweep do not slow a claim. Postgres skips them when it uses the index and can still scan the whole table when
  many of its rows are live. The live rows of the kind are read either way. The table gives the median time of an
  `idempotency` claim that reserves no bytes, before and after the index (24 claims each, one machine, Postgres 17 after `VACUUM ANALYZE`):

  | Live rows | Expired rows | SQLite, no `ANALYZE` | SQLite after `ANALYZE` | Postgres     |
  | --------- | ------------ | -------------------- | ---------------------- | ------------ |
  | 1,000     | 0            | 0.28 → 0.21 ms       | 0.18 → 0.22 ms         | 3.2 → 3.4 ms |
  | 1,000     | 100,000      | 147 → 0.25 ms        | 23 → 0.26 ms           | 10 → 3.7 ms  |
  | 60,000    | 0            | 86 → 21 ms           | 16 → 21 ms             | 29 → 30 ms   |
  | 60,000    | 100,000      | 241 → 21 ms          | 40 → 21 ms             | 61 → 37 ms   |

  The index adds one entry to a claim and moves one on an `accept`; D1 bills each as one more row written.
- The index is part of `schema()` and raises no schema number. Tables installed before it existed keep working without
  it, only slower; `sqliteStore` adds it when it is constructed, and a host on Postgres or D1 runs the exported schema
  again. On a large Postgres table, build it with `CREATE INDEX CONCURRENTLY` first, as under
  [Per-owner usage](#per-owner-usage).
- A result stored through `accept` that is larger than the claim's `reserveBytes` can exceed the owner's byte cap.
- On D1 a row is limited to 2,000,000 bytes (see above). The D1 store's `ledger.maxResultBytes` is 1,868,928, which
  leaves 131,072 bytes for the row's other columns (the core counts the headers in the result, as JSON), so
  `createCore` refuses an `idempotency.maxResultBytes` above it. The default of 1 MiB fits. The owner column holds the
  caller's subject, which has no length cap; a subject over about 120 KiB can make that caller's own results too large
  to store. SQLite and Postgres set no `maxResultBytes`.

## Route lookup and its index

`verbs.candidates(path, name?)` answers in one statement on every backend. For a path of up to 3 segments the store lists
the patterns that can match, at most 15, and the statement looks up each one. For a longer path a recursive walk
over the first 8 segments of the path keeps a prefix only while a stored pattern equals it or lies below it, then reads the rows whose pattern
equals a kept prefix. The walk probes at most 511 nodes whatever is stored. For a path longer than 8 segments the
statement also reads the rows below each prefix kept at depth 8, and the store keeps only exact matches before it
parses any JSON. So definitions that share a path's first 8 matched segments are read even when they do not match, and
an unnamed lookup (`shape`) reads every name there.

The named form uses the primary key `(ns, name, pattern)`. The
unnamed form, which `shape` uses, reads the index `<prefix>verbs_pattern` on `(ns, pattern, name)`.

An invocation
costs 2 reads of the verbs table, and a composed call to one child costs 4. The cost grows with the stored patterns
whose prefix matches the path, so a catalog with many `{id}` segments costs more than one of literals. Discovery and
the deploy `calls` check still read every header.

The walk's unnamed probe is a successor probe. Every other point test is written by `Dialect.point`, which on Postgres is
the equality plus a degenerate range. Postgres multiplies the selectivities of `ns`, `name` and `pattern` as if they
were independent and chose a Seq Scan per probe when namespaces shared a table on fresh statistics, and the range alone made it
JIT-compile large catalogs; the two together avoid both at ordinary scale. JIT can still occur on large shared tables
(21 to 26 ms against 0.4 to 0.5 ms for named lookups at 900,000 to 2 million rows); the benign single-namespace catalog
at 2.5 million rows does not JIT. The named form may use either index for a point probe.

Limits, of the walk where not said otherwise. The figures are review measurements on this machine; see [ADR 0021](../../docs/decisions/0021-indexed-route-lookup.md):

- The probes are bounded: at most 511 walk nodes, two probes each.
- A lookup over a small catalog costs a bounded constant more than reading the name whole, and does not always cost
  less. A never-analyzed catalog of 1 to 100 patterns took 1 to 6 ms against 0.2 to 1 ms; 1,000 hostile patterns 35 to
  40 ms against 22 ms; the 5,000 level 121 to 141 ms against 108 to 158 ms.
- On a small analyzed table Postgres may scan the table for each of a short path's lookups, at most 15 scans of a few
  pages.
- On a small analyzed table, from about 80 to 200 hostile mixed patterns and a 9-segment path, Postgres may choose a Seq
  Scan per probe: 12 to 20 ms against under 1 ms. It stops at about 220 rows and is bounded.
- Under stale statistics up to nine probes can each read the crowd of other names' rows: 20 to 66 ms per 100,000 rows
  against about 4.5 ms for reading the name. Run `ANALYZE` after a bulk load; it usually clears this, not always. Two
  contrived cases read the crowd on fresh statistics without scanning the table: a pooled driver with named prepared
  statements whose generic plan sticks (320,000 one-row namespaces: 41 to 54 ms against 0.3 to 0.4), and
  `verbs_pattern` rebuilt alone with one name on about 90% of 1.1M rows (57 to 60 ms against 4.2 to 4.7; `REINDEX
  TABLE` clears it, `VACUUM ANALYZE` does not).
- Dead rows: the one-index-row statement ignores them. 100,000 deletions without `VACUUM` gave 99 to 250 ms against 1
  to 13 ms; ordinary autovacuum kept it to at most 6.7 ms.
- SQLite databases must use the default UTF-8 encoding. On UTF-16le a row can be returned twice.

The index is part of `schema()`. A host that ran the schema before it existed, on Postgres or D1, runs the exported
schema again (the statements are safe to repeat) to create it, and it must: without the index a host can see `shape`
cost many times the full read of a hostile catalog (171 ms against 5 ms at 1,256 rows on SQLite). The index adds one
entry to every verb write. See [ADR 0021](../../docs/decisions/0021-indexed-route-lookup.md).

## Per-owner usage

The object and verb stores have `usage(owner)`, which the core reads for its `ownerQuota` caps (see the
[core README](../core/README.md)). The object store answers `{ objects, bytes }` and the verb store `{ verbs, bytes }`,
for the namespace of the store. The bytes of an object are the UTF-8 length of the JSON text of its members, which is
what is stored, and the bytes of a verb are its code. Policies and artifacts are not counted. The `null` owner is one
owner, so per-caller caps need authentication, and the core's `/@shared` records, written with no owner, are left out of
its figure.

Nothing is kept as a count. Each read is one aggregate, `count(*)` and `sum(octet_length(...))`, over the owner's
rows, through the indexes `<prefix>objects_owner` and `<prefix>verbs_owner` on (`ns`, `owner`). `octet_length` gives
a value's size without reading the value, so a large object adds no page reads beyond its row. That needs SQLite 3.43
or later (`node:sqlite` bundles one, and D1 allows the function) and a UTF-8 database on Postgres and SQLite. The
answer is whatever the rows hold at that moment, so a lost race, an older build's write and a restore all count. A
write that grows a capped dimension reads once; deletes, shrinks and writes to an uncapped dimension read nothing. A
verb's held write that would create an object is also checked when it is made; several such checks may share one read
([core README](../core/README.md#owner-quota)).

What it costs, measured on one machine with 10,000 rows of one owner: about 1 to 2 ms on SQLite and 1.4 ms on
Postgres. Each index adds one entry to a create and one removal to a delete, and nothing to a replace, since the owner
does not change. D1 bills the rows a query visits, so one read is 10,000 rows read for an owner of 10,000 objects.
Filling one owner to 10,000 objects with a cap set therefore reads about 50 million rows, and a held commit of a bound
object and 64 other paths reads up to 650,000, plus the reads of the checks made at the call. D1's free plan allows 5 million rows read a day, so a host on D1 sets
the caps with that in mind. A create costs 4 rows written instead of 3.

Schema 3 adds the two indexes and nothing else. `CREATE INDEX IF NOT EXISTS` holds the database's write lock while it
builds on SQLite and D1, and writers wait; `sqliteStore` builds them at construction, before its process writes, and D1
bills the build (about 20,000 rows read and 10,000 written for 10,000 rows). On Postgres the plain statement holds off
writes to the table while it builds. For a large table, first run `CREATE INDEX CONCURRENTLY IF NOT EXISTS` with the
same name and columns, outside a transaction block, then the schema, whose statement then does nothing. A failed
concurrent build leaves an invalid index that `IF NOT EXISTS` skips and the planner ignores: check
`pg_index.indisvalid`, and drop an invalid index and build it again. No trigger is installed.

## What the store declares

The object and verb stores declare `atomicConditional: true`, and the object store declares
`consistency: "conditional"`. All three declare `sync: true` over a synchronous driver. One statement per write
(two for `putBound` and `deleteBound` on SQLite and D1) rules out `atomic-invocation`. See [ADR 0016](../../docs/decisions/0016-sql-store.md).

## Key lengths

At its default `maxPathBytes` the core sends object keys of at most 1034 bytes (its own `/@secrets/<name>` records are
the longest), patterns of at most 1024 bytes and verb names of at most 256 bytes. SQLite has no index entry limit a key
of that size reaches. A SQLite value, such as members or a verb's code, is bounded by its maximum string or BLOB length,
1,000,000,000 bytes by default. The store refuses a path, pattern, name, owner, artifact key, namespace or cursor
holding U+0000 or a lone surrogate, and an object path without a leading slash, with a `TypeError` before any statement.
The `TypeError` is thrown at the call, on synchronous and async drivers alike, so a host that calls an async store
directly cannot rely on the returned promise to carry it.

On Postgres a btree index entry holds at most about a third of an 8 kB page. The core's default `maxPathBytes` of
1024 fits. A host that raises it gets the driver's error (SQLSTATE `54000`), which the core answers `503`, for an
object key past about 2,430 bytes or a verb pattern past about 2,170 bytes with a 256-byte name. Both were measured
on Postgres 17 with 8 kB pages and a 255-byte namespace, with keys that do not compress.

## Scope

### Planned for after the first release

- A [Durable Object SQL adapter](https://github.com/restact/restact-js/issues/161) for Workers.
- [Storing the ETag key in the database](https://github.com/restact/restact-js/issues/165).
- [Ordered queries in the store](https://github.com/restact/restact-js/issues/345) so the core can avoid scanning and sorting the results itself.

### Under consideration

[MySQL](https://github.com/restact/restact-js/issues/159) and
[Redis](https://github.com/restact/restact-js/issues/160) are planned investigations.
Use SQLite, Postgres or D1 today.

### Not planned

- A query builder or ORM dependency.
- A read-only mode option. Pass the store without its write methods.
- Sharing one database with restactd.
