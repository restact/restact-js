# 0021. Indexed route lookup

Status: Accepted, 2026-11-23, for #241. Approved by Nathan, 2026-11-23. It reverses an alternative that
[ADR 0005](0005-stores.md) rejected on 2026-11-17, and amends ADRs 0005, 0009, 0014 and 0016.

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
- The answer is one array, in any order, with no paging. Headers are copies and never carry code.
- Extra headers are allowed. A small store may return everything from `list`. A missing match is a contract violation,
  because a dropped header can let a less specific definition run (the failure ADR 0005 gave for offset cursors).
- A `sync` store answers with a value, not a promise, so `shape` still works inside a synchronous import.
- The method takes no principal. Choosing the definition is not an authority decision (ADR 0009 section 1): the core
  picks the winner with `bestHead` before it evaluates authority, so a caller denied on the deepest match is refused
  and never given a shallower one.
- The method is required. `verbStoreContract` fails a store without it by name.

`resolve` calls `candidates(pattern, name)` once and then `get`. A throw, a rejection or an answer that is not an array
is `503` `unavailable` for an invocation, and the lost-store answer for `shape`. A malformed header in an array also
ends in that answer. Skipping it would be wrong: the entry that cannot be read may be the definition that wins, and
the core would run a less specific one in its place. A `get` that misses after `candidates` named the pattern is a
delete that raced the call, and stays `404`.

`shape` and `shapeAt` call `candidates(at)` once, with no name, group the headers by name and keep the `bestHead` and
`listedTo` rules unchanged. Discovery and the deploy `calls` check still read every header through `allHeaders`:
discovery needs each header's policy for every caller, and the `calls` check resolves edge kinds across the catalog.
Neither is a route lookup.

The issue asked whether `candidates` could also remove the full catalog walk from `shape`. It does, and that is
implemented. An invocation is 2 store reads (`candidates`, then `get`) and a composed call to one child is 4. A `shape`
call is 1 read for the headers. A verb whose body calls `shapeAt` adds that read to its own 2.

### 2. memoryStore

`memoryStore` keeps a segment trie beside its record map. A lookup walks the frontier of nodes that match the path
segment by segment, so it costs the nodes along the path. Nodes are pruned on delete. The trie uses `Map`, because a
segment such as `__proto__` is data.

### 3. store-sql: one statement per call

Every dialect answers `candidates` with one statement.

- A recursive walk over the path's segments keeps a prefix only when a stored pattern equals it or lies in
  `[prefix || '/', prefix || '0')`, which holds every pattern below the prefix (`'0'` is the byte after `'/'`). Sibling
  prefixes that sort between `p` and `p/`, such as `a/b-x` against `a/b/c`, are neither followed nor returned. The
  walk stops when the frontier is empty, so a path deeper than any stored pattern costs the stored depth. Each step
  tries the literal segment and `{id}`.
- A final join reads the stored rows whose pattern equals a kept prefix. The named form uses the primary key
  `(ns, name, pattern)`. The unnamed form uses a new index `<prefix>verbs_pattern` on `(ns, pattern, name)`.
- The walk uses UNION, not UNION ALL, so a literal `{id}` segment, which both the literal and the wildcard step reach,
  is kept once.
- The segments travel as one bound JSON parameter, so the parameter count does not grow with path depth. D1 allows 100
  bound parameters.
- A segment a key cannot hold (U+0000 or a lone surrogate, which `key()` refuses) is replaced by `{id}` before binding.
  It matches only a `{id}` pattern and never reaches the database, so `/a%00b:v` still resolves `{id}:v`.
- The name is checked with `key()` as before.
- The join order is pinned, because the planner chose badly without it. On SQLite the final join is a `CROSS JOIN`;
  left alone, the planner scanned every row of the table (49 ms at 2,000 rows in the design spike). On Postgres each
  kept-prefix check is a scalar subquery with `LIMIT 1` that tests `IS NOT NULL`, because an `EXISTS` can become a
  hashed subplan that reads the whole namespace, and the final read is a `LATERAL` subquery with `OFFSET 0`, which
  keeps the planner from pulling it up into a hash or merge join. `keyText` is `COLLATE "C"` on Postgres, so the byte
  ranges hold; the segments are cast to the same collation.
- Tests assert the plans: SQLite after `ANALYZE` and without it over about 2,000 unrelated rows, and Postgres with no
  sequential scan of the verbs table over 10,000 rows.

Cost grows with the stored prefixes that match the path, not with the catalog. A catalog heavy in `{id}` segments keeps
more prefixes alive at each level, so it costs more than one of literals.

Measured, for scale only:

- A `node:sqlite` spike, 200,000 rows: a named lookup took 0.5 ms and an unnamed one 0.12 ms, against 789 ms to read all
  the rows.
- Postgres 17 `EXPLAIN`, 200,000 rows: about 0.2 ms.

Neither figure comes from the shipped test suite.

### 4. The index and the schema

The schema gains `CREATE INDEX IF NOT EXISTS <prefix>verbs_pattern ON <prefix>verbs (ns, pattern, name)`. The schema
number stays 1 and `compat` stays 1, because nothing is deployed, so no host holds tables to migrate by the rules of
ADR 0016 section 5. A host that already ran the schema runs it again to get the index. Without the index, results stay
right and the unnamed form (`shape`) is slower. The index costs one more entry on every verb write.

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

- Breaking for custom `VerbStore` implementations: `candidates` is required. The core README documents the contract and a
  short example, and `verbStoreContract` checks it. A host that wires a read-only store from `list` and `get` adds
  `candidates`.
- A store's `list(name)` is no longer on the invocation path. It still serves `list()` in discovery and the deploy
  `calls` check, which walk the whole catalog, and that cost is unchanged.
- Precedence is unchanged (ADR 0009 section 1).
- store-sql carries a new index and a more complex statement, covered by plan assertions in CI.
- The `Dialect` type gains three members (`segments`, `empty`, `fetch`), so a custom dialect supplies them.
