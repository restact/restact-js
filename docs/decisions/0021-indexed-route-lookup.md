# 0021. Indexed route lookup

[Decision records](README.md) · [Route lookup](../../packages/store-sql/README.md#route-lookup-and-its-index)

Status: Accepted, 2026-11-23, for #241. Approved by Nathan, 2026-11-23. It reverses an alternative that
[ADR 0005](0005-stores.md) rejected on 2026-11-17, and amends ADRs 0005, 0009, 0014 and 0016.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: resolution reads a second source, the registry of
native verbs, beside the VerbStore's `candidates` answer. A stored header at a native key is dropped.

Amended 2026-12-30, for [#1095](https://github.com/restact/restact-js/issues/1095): section 3, a path of up to 3
segments is answered by listing its patterns, not by the walk.

## Context

An invocation resolved its route with `list(name)`: the core read every page of the headers that share the verb name,
then picked the winner with `bestHead`. ADR 0005 judged `list(name)` on a name index to be one query already. It is one
query only while the name is rare. The issue measured a local SQLite store with the default page size and a stub
runner: 2 SQL reads for one definition and 21 reads for 10,000 definitions sharing a name, with the winning path
fixed. A composed call repeats the lookup for each child. The reads grew with the definitions that share a name, not
with the definitions that can match the path.

`shape` and `shapeAt` had a worse form of the same cost. They walked every page of `list()` with no name, because they
need every name that can resolve at a path (ADR 0014).

## Decision

### 1. A path-aware method, required

`VerbStore` gains `candidates(path, name?)`:

```ts
candidates(path: string, name?: string): MaybePromise<VerbHeader[]>;
```

- `path` is a concrete path in pattern form: no leading slash, `""` is the root, split on `/`.
- It returns every stored header whose pattern matches `path` and, when `name` is given, has that name. A pattern
  matches when it is no deeper than `path` and each of its segments equals the path's segment byte for byte or is
  exactly `{id}`. The root pattern `""` matches every path. A path segment that is the text `{id}` matches a `{id}`
  pattern segment once, so no header is returned twice.
- The answer is one array, in any order, with no paging. Headers are copies. They omit `lang`, `code` and
  `artifactHashes`, and `verbStoreContract` enforces that.
- Extra headers are allowed. A small store may return everything from `list`. A missing match is a contract violation,
  because a dropped header can let a less specific definition run (the failure ADR 0005 gave for offset cursors).
- A `sync` store answers with a value, not a promise, so `shape` still works inside a synchronous import.
- The method takes no principal. Choosing the definition is not an authority decision (ADR 0009 section 1): the core
  picks the winner with `bestHead` before it evaluates authority, so a caller denied on the deepest match is refused
  and never given a shallower one.
- The method is required. `verbStoreContract` fails a store without it by name.

`resolve` calls `candidates(pattern, name)` once and then `get`. A throw, a rejection or an answer that is not an array
is `503` `unavailable` for an invocation, and the lost-store answer for `shape`. So is an entry that is not an object
with a string `name` and a string `pattern`, whatever the entry's name; a class instance with getters is accepted, and
the core reads each field once. Skipping it would be wrong: the entry that cannot be read may be the definition that
wins, and
the core would run a less specific one in its place. A `get` that misses after `candidates` named the pattern is a
delete that raced the call, and stays `404`.

`shape` and `shapeAt` call `candidates(at)` once, with no name, group the headers by name and keep the `bestHead` and
`listedTo` rules unchanged. Any throw inside the `shape` callback ends in the lost-store answer. `bestHead` is one
pass over the headers: it splits each same-name pattern once, skips one that is deeper than the path or does not match,
and keeps the deepest, the more literal one on a tie. Discovery and the deploy `calls` check still read every header
through `allHeaders`:
discovery needs each header's policy for every caller, and the `calls` check resolves edge kinds across the catalog.
Neither is a route lookup.

The issue asked whether `candidates` could also remove the full catalog walk from `shape`. It does, and that is
implemented. An invocation is 2 store reads (`candidates`, then `get`) and a composed call to one child is 4. A `shape`
call is 1 read for the headers. A verb whose body calls `shapeAt` adds that read to its own 2.

### 2. memoryStore

`memoryStore` keeps a segment trie beside its record map. A lookup walks the frontier of nodes that match the path
segment by segment, so it costs the nodes along the path. The trie has the same cap as the SQL walk: it is at most 8
deep, and a pattern with more segments sits at its depth-8 node and is matched segment by segment at lookup. Nodes are
pruned on delete. The trie uses `Map`, because a
segment such as `__proto__` is data.

### 3. store-sql: one statement per call

Every dialect answers `candidates` with one statement.

- A recursive walk over the first 8 segments of the path (`WALK = 8`) keeps a prefix only when a stored pattern equals
  it
  or lies in `[prefix || '/', prefix || '0')`, which holds every pattern below the prefix (`'0'` is the byte after
  `'/'`). Sibling prefixes that sort between `p` and `p/`, such as `a/b-x` against `a/b/c`, are neither followed nor
  returned. The walk stops when the frontier is empty, so a path deeper than any stored pattern costs the stored depth.
  Each step tries the literal segment and `{id}`.
- A final join reads the stored rows whose pattern equals a kept prefix. The named form uses the primary key
  `(ns, name, pattern)`. The unnamed form uses a new index `<prefix>verbs_pattern` on `(ns, pattern, name)`.
- For a path longer than 8 segments, the same statement also reads every row whose pattern lies below a prefix kept at
  depth 8. The store compares each row's pattern with the whole path in JS before it parses any JSON, so the answer is
  exact.
- The walk uses UNION, not UNION ALL, so a literal `{id}` segment, which both the literal and the wildcard step reach,
  is kept once. The two row sources of the final read never overlap: a pattern read by equality has at most 8
  segments, and a pattern read below a depth-8 prefix has more.
- The segments travel as one bound JSON parameter, so the parameter count does not grow with path depth. D1 allows 100
  bound parameters. On Postgres the parameter is cast through text, `(?::text)::json`. postgres.js serialises a
  parameter that the server describes as `json` a second time, so a plain `?::json` arrives as a JSON string. The
  store's tests run against postgres.js 4.1 and also against an emulation of its typing.
- A segment a key cannot hold (U+0000 or a lone surrogate, which `key()` refuses) is replaced by `{id}` before binding.
  It matches only a `{id}` pattern and never reaches the database. The core refuses such a path before resolution (ADR 0005), so this is a second line.
- The name is checked with `key()` as before.
- The join order is pinned, because the planner chose badly without it. On SQLite the final join is a `CROSS JOIN`;
  left alone, the planner scanned every row of the table (49 ms at 2,000 rows in the design spike). On Postgres the
  final read is a `LATERAL` subquery with `OFFSET 0`, which keeps the planner from pulling it up into a hash or merge
  join. `keyText` is `COLLATE "C"` on Postgres, so the byte ranges hold; the segments are cast to the same collation.
- Each kept-prefix check is a scalar subquery with `LIMIT 1`. "A pattern lies below the prefix" is a successor probe:
  the first pattern at or after `prefix || '/'` (in the order of the index, within the name when one is given) must
  be less than `prefix || '0'`. "A pattern equals the prefix" is, for an unnamed lookup, the successor form too,
  `(SELECT x.pattern ... WHERE x.ns = ? AND x.pattern >= np ORDER BY x.pattern LIMIT 1) = np`. At 1,000,000 rows the
  point form of this probe went to JIT (22.5 ms against 5.8 ms), so the unnamed walk probe keeps the successor form.
  The named walk probe and both fetches test equality through the dialect's `point`. An unnamed probe reads one index
  row when the index holds no dead rows; deleted rows that autovacuum has not yet removed are read too (see the limits).
- `Dialect.point(col, value)` is the equality test. SQLite writes plain equality. Postgres writes
  `x = v AND x >= v AND x <= v`: the equality, then a degenerate range. Each half fixes a different fault.
  - Equality alone: Postgres multiplies the selectivities of `ns`, `name` and `pattern` as if they were independent,
    so on fresh statistics, with several namespaces in one table, it chose a Seq Scan per probe. The review measured 1.07
    s through `createCore` against 1.3 ms on main. With the form above, on fresh statistics and a table of ordinary size, there is no scan, and the same call takes 1.5
    to 3.5 ms.
  - The range alone: the planner priced the probes as a range, which made it JIT-compile large benign catalogs (16 ms
    at 600,000 rows, 250 to 280 ms at 2.5 million rows). Equality plus the range does not at 600,000 rows (0.8 ms). JIT can still occur on large shared
    tables: review measurements on this machine gave 21 to 26 ms against 0.4 to 0.5 ms for named lookups at 900,000 to
    2 million rows. The benign single-namespace catalog at 2.5 million rows does not JIT.
    The named form may use either index (the primary key or `verbs_pattern`) for a point probe.
  - Three other forms were tried and rejected:
    - `EXISTS`, which Postgres can turn into a hashed subplan that reads the whole namespace.
    - A bounded range (`pattern >= lo AND pattern < hi`), where the planner chose `verbs_pattern` under stale statistics.
    - A row comparison on `(name, pattern)`, which reads every row of the name on Postgres: 65, 293 and 2,633 buffers at
      1,000, 10,000 and 100,000 unrelated rows of one name. The successor probe read 47, 47 and 65.
- Tests assert the plans: SQLite after `ANALYZE` and without it over about 2,000 unrelated rows, and Postgres with no
  sequential scan of the verbs table over 10,000 rows, with buffers that do not grow with unrelated rows of the same
  name or with other names under the walked prefix.

#### Short paths are listed, not walked

Amended 2026-12-30, for [#1095](https://github.com/restact/restact-js/issues/1095). For a path of at most 3 segments
(`SHORT = 3`) the store lists every pattern that can match, each segment as itself or `{id}`, and the statement joins
that list to the stored rows with the same `fetch` and `point` fragments as the walk's final read. The list travels in
the walk's one JSON parameter. A path of 4 or more segments is walked as above.

- The bound holds and is tighter. Every access is a point lookup on `ns`, `name` when given, and `pattern`, at most
  2^4 - 1 = 15 of them whatever is stored, against up to 15 walk nodes with two probes each and then the final read.
  There is no successor probe, so the stale-statistics crowd below is not read, and a dead row costs only at a pattern
  the lookup asks for.
  Postgres may still answer each lookup on a small analyzed table with a Seq Scan, as it does for the walk's probes.
- "Alternatives considered" rejects enumeration because it grows as 2^k. That still rules it out for long paths, and is
  why the cutoff is fixed and small.
- The cutoff is 3 because of Postgres. The cost there is a small analyzed table that Postgres scans per probe, with
  prepared statements: at 200 patterns a 4-segment path (31 probes) went from 0.7 to between 1.1 and 1.8 ms. At 3
  segments it is still slower, about 0.6 against 1.0 ms, where an unprepared lookup is faster, about 1.7 against 0.9 to
  1.4 ms.

Measured on one machine, for paths of 1 to 3 segments: on SQLite the statement prepares in 17 us against 95 us and runs
in 2 to 9 us against 12 to 21 us, on catalogs of 1 and 100 verbs. On Postgres 17 an unprepared lookup over 200,000 rows
takes about 0.5 to 0.7 ms against 1.0 to 1.7 ms. On D1 through miniflare a lookup reads 3, 8 and 16 rows against 11, 22
and 31. These figures are not part of the shipped suite.

#### Why the walk stops at 8 segments

Whoever may deploy chooses the stored patterns, so the cost of a lookup must be bounded whatever is deployed.
Without a cap, a deployer could store patterns that keep many prefixes alive at each level of a long path. The review
measured this on SQLite on this machine: 500 hostile deploys blocked SQLite for 3.9 s end to end, and 1,000 random
patterns of 512 segments made one lookup take 13 s. With the cap the implementer measured about 17 to 19 ms per lookup
on SQLite and 30 ms on Postgres, on the same machine. These are review and implementer measurements, not figures
from the shipped suite. The walk probes at most 2^9 - 1 = 511 nodes whatever is stored.

Consequences of the cap:

- Definitions that share a path's first 8 matched segments are read even when they do not match the rest of the path.
  The JS check discards them before any JSON is parsed.
- An unnamed lookup (`shape`) reads every name under those prefixes.
- Cost still grows with the stored prefixes that match the path, not with the catalog. A catalog heavy in `{id}`
  segments keeps more prefixes alive at each level, so it costs more than one of literals.

Limits. The figures below are review measurements on this machine and are not part of the shipped suite:

- The probes are bounded: at most 511 walk nodes, two probes each, whatever is stored.
- A lookup over a small catalog costs a bounded constant more than reading the name whole, and does not always cost
  less. A never-analyzed catalog of 1 to 100 or so patterns took 1 to 6 ms against 0.2 to 1 ms for reading the name. A
  hostile catalog of 1,000 patterns took 35 to 40 ms against 22 ms, and one at the 5,000 level 121 to 141 ms against
  108 to 158 ms.
- Small analyzed tables: from about 80 to 200 hostile mixed patterns and a 9-segment path, Postgres may choose a Seq
  Scan per probe on a table of a few pages, 12 to 20 ms against under 1 ms. It stops at about 220 rows and is bounded.
- Stale statistics: up to nine probes can each read the crowd of other names' rows through `verbs_pattern`, 20 to 66
  ms per 100,000 rows against about 4.5 ms for reading the name. `ANALYZE` usually clears it, not always. Two contrived
  cases read the crowd on fresh statistics without scanning the table: a pooled driver with named prepared statements
  whose generic plan sticks (320,000 one-row namespaces: 41 to 54 ms against 0.3 to 0.4), and `verbs_pattern` rebuilt
  alone with one name on about 90% of 1.1M rows (57 to 60 ms against 4.2 to 4.7; `REINDEX TABLE` clears it,
  `VACUUM ANALYZE` does not).
- Dead rows: the one-index-row statement ignores them. 100,000 deletions without `VACUUM` gave 99 to 250 ms against 1
  to 13 ms; ordinary autovacuum kept it to at most 6.7 ms.
- SQLite databases must use the default UTF-8 encoding. The byte-range tests assume that byte order and code point
  order agree. On UTF-16le a row can be returned twice.

Measured, for scale only:

- A `node:sqlite` spike, 200,000 rows: a named lookup took 0.5 ms and an unnamed one 0.12 ms, against 789 ms to read all
  the rows.
- Postgres 17 `EXPLAIN`, 200,000 rows: about 0.2 ms.

Neither figure comes from the shipped test suite.

### 4. The index and the schema

The schema gains `CREATE INDEX IF NOT EXISTS <prefix>verbs_pattern ON <prefix>verbs (ns, pattern, name)`. The schema
number stays 1 and `compat` stays 1, because nothing is deployed, so no host holds tables to migrate by the rules of
ADR 0016 section 5. A host that already ran the schema runs it again to get the index. Without the index, results stay
right. A host that has not run the schema again can see `shape` cost many times the full read on a hostile
catalog (171 ms against 5 ms at 1,256 rows on SQLite), so it must run the schema. The index costs one more entry on
every verb write.

## Alternatives considered

- `resolve(path, name)` on the store, returning one winner. It moves the precedence rules into every store, and a store
  that gets them wrong runs a less specific definition. ADR 0005 rejected a version of this on the ground that
  `list(name)` was already one query; that ground failed at scale. This record supersedes that rejection in part: the
  new method returns candidates, and the core still chooses.
- An optional method with a fallback to `list(name)`. A store that skipped it would keep the cost, and the core would
  keep two resolution paths. The fallback path would be the one least tested.
- Core-driven probes, level by level, through `get`. Each level has both a literal and a `{id}` branch to try, so the
  reads grow with the path's depth and each read is a round trip, where one statement in the store does the whole walk.
- Enumerating the candidate patterns and asking for them by key. A path of k segments has 2^k literal and `{id}`
  combinations, so the reason enumeration fails is its growth; a 512-segment path is the stated review case. The
  recursive walk prunes a branch as soon as no stored pattern lies under it.

## Consequences

- Breaking for custom `VerbStore` implementations: `candidates` is required. The core README documents the contract and
  a
  short example, and `verbStoreContract` checks it. A host that wires a read-only store from `list` and `get` adds
  `candidates`.
- A store's `list(name)` is no longer on the invocation path. It still serves `list()` in discovery and the deploy
  `calls` check, which walk the whole catalog, and that cost is unchanged.
- Precedence is unchanged (ADR 0009 section 1).
- store-sql carries a new index and a more complex statement, covered by plan assertions in CI.
- The `Dialect` type gains three members (`segments`, `empty`, `fetch`), so a custom dialect supplies them. This is
  breaking for custom dialects.
- A store's `candidates` reads more rows than match when definitions share the path's first 8 segments (section 3).
