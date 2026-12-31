# 0031. Verb object query, getBytes and getBytesAt

[Decision records](README.md) · [Object queries](../../packages/core/README.md#query)

Status: Accepted by Nathan, 2026-11-29, for #132. It encodes Nathan's rulings of 2026-11-29 on #132: D5 (`getBytes` and
`getBytesAt` return none, `object-binary` is not advertised) and D6 (`query` is ordered in the core over a scan,
with a bound on the objects one call examines and a fixed refusal past it).
Amended 2026-12-01, for #395: sections 2 and 6. A store may declare `scanDescending` and walk a scan downward, so a
descending path order streams like an ascending one. Accepted, approved by Christopher Byrd, 2026-12-01.
Amended 2026-12-09, for #573: section 5. `0`, or no limit, gives the largest page, as `wit/object.wit` says.
Amended 2026-12-22, for #690: section 3. A malformed prefix fails the invocation with `invalid-input`, under Chris
Byrd's ruling of 2026-12-15 on restact/restactd#2202 and the text of restact/restact#291. A segment holding `{` or `}`
is inside the grammar, and a prefix over `maxPathBytes` is refused.
Amended 2026-12-22, for #697: sections 4 and 6, the threat model, the test list of slice 4 and the alternatives. Rows
are read from committed state; see the amendment at the end of section 4.
Amended 2026-12-22 (ruled by Nathan), for #743: section 3. A prefix is judged by its form and never by its length.
Amended 2026-12-31, for #1080: section 2 and the consequences. `memoryStore` sorts a bounded number of keys at a time.

References: #132, #344 (binary-values, post-release), #345 (a store-side ordered query, post-release), #304 (a prefix
index for the memory store), #162 (refusing U+0000 and ill-formed text), #15 (JSPI async imports in process),
restact/restact#63 and restact/restact#163 (the absent `order-by` value and the `query-object` and `query-page`
types).

Draft citations: "l." is draft-byrd-restact-protocol-00.md and "O l." is draft-byrd-restact-objects-00.md, both at
restact/restact a417865. Code references are to main at 7be66fa.

## Context

What the draft requires:

- `query(prefix, order-by, descending, predicate, limit, cursor) -> query-page` reads a page of the objects under a
  path prefix, each row carrying the object's path and its caller-readable property map, under the token
  `verb-object-query` (O l.659-675). Rows order by the `order-by` property's type first (strings and absent, then
  numbers, booleans, arrays, objects), then within a type: strings bytewise with an absent property as the empty
  string, numbers numerically, `false` before `true`, arrays and objects unordered, the path breaking ties; an absent
  `order-by` is path order (O l.662-666).
- The predicate is one `key == literal` equality applied to the readable value, so a property the caller may not read
  never matches (O l.666-669). The cursor is an opaque keyset continuation the verb passes back unchanged (O l.669-670,
  O l.756-759).
- A server MUST clamp `limit` to a maximum of its choosing and MUST NOT read any `limit` as unbounded. A page MAY be
  shorter than `limit` while rows remain, so a verb pages off the cursor (O l.670-673).
- Every row is filtered by exactly the gate `get-at` applies, and `query` is a pure read a `function` verb may call
  (O l.673-675).
- In a `query-object`, `properties` is sorted by name and `order-value` is the value the row was ordered on: the
  `order-by` property, the path as `text` when `order-by` is none, and `text("")` when the property is absent. A
  `query-cursor` is `{ order-value: string, path: string }` and is opaque to the verb (O l.705-716, O l.756-759).
- `get-bytes` and `get-bytes-at` read an object's binary value under the token `object-binary`, which requires
  `binary-values` (O l.632-643, O l.1206-1239). A server that advertises `object-binary` MUST also advertise
  `binary-values` (O l.658).
- The read tier is `get` and `get-at` together with each function under a token of its own that the server
  advertises, `query` and `get-bytes` among them (O l.835-840). A read-tier server gives a script `get-bytes` and
  `get-bytes-at` none, and `query` a page with no rows and no cursor, where it does not advertise their tokens
  (O l.855-862). A server advertising `verb-object-query` or `object-binary` MUST advertise `object-data-read`
  (O l.840-841).
- On upload a server refuses `403` `disallowed-import` a component that imports a separately tokened function it does
  not implement, and MAY accept one it implements without advertising the token (l.1227-1231).
- A prefix on the object listing is empty or ends in `/`, is compared code point by code point, and is refused when it
  begins with `/`, holds `//` or has a segment beginning with `@` (O l.199-216). The trailing `/` keeps a timed
  probe to whole path segments (O l.1243-1250).
- Sealed values are placed as absent in a `query` order (O l.920-925). That rule applies only under
  `sealed-subjects`, which restact-js does not advertise.

What main does:

- `objectImport.ts` supplies ten functions under `full`. `query`, `getBytes` and `getBytesAt` are unsupplied there,
  so the runner's stand-in ends the invocation `501` `unsupported-feature` (ADR 0013 section 1). Under `read` they
  answer a page with no rows and none (ADR 0025 section 3).
- `verbs.ts` refuses at upload a component that imports `query`, `get-bytes` or `get-bytes-at`: under `full` they
  are not in `IMPLEMENTED`, and under `read` they are in `OUTSIDE_TIER`.
- `ObjectStore` (`types.ts`) has `getObject`, `getAccess`, `putObject`, `deleteObject`, `children` and
  `foreignBelow`. Nothing reads a range of paths. `memoryStore` keys are `/a/b` and its `children` sorts with the
  default `Array.prototype.sort`, which compares UTF-16 code units, not code points. store-sql's `objects` table has
  the primary key `(ns, path)`.
- Discovery advertises none of `verb-object-query`, `object-binary` and `binary-values` (ADR 0025 section 2).
- The pinned `js_runner.wasm` already imports `query`, `get-bytes` and `get-bytes-at`, and `pluginFunctions` in
  `packages/runner/src/load.ts` bridges them. No runner pin bump is needed.

The rulings (Nathan, 2026-11-29, #132):

- D5: `getBytes` and `getBytesAt` return none, and `object-binary` is not advertised. `binary-values` is #344.
- D6: `query` is ordered in the core over a scan, with a limit on objects examined per call (the host option `queryExaminedLimit`, default and minimum 10,000) and a
  fixed refusal past it. A store-side ordered query is #345.

A verb, an object value and a request are untrusted. Host code, the stores among it, is trusted.

## Decision

### 1. getBytes and getBytesAt

- Under `full` and under `read`, `getBytes` and `getBytesAt` are supplied and return none. They look at no argument,
  no principal, no frame state and no store, so the answer is the same for every call. A withheld `object` grant
  gives none too. Under `none` nothing is supplied, as today.
- None is the truthful answer: without `binary-values` no object holds a binary value, and O l.637-639 gives none for
  an object with no binary value.
- `object-binary`, `object-binary-write` and `binary-values` stay unadvertised.
- A component that imports `get-bytes` or `get-bytes-at` is still refused `403` `disallowed-import` at upload. l.1229
  lets a server accept it and does not require it; refusing keeps a component's imports equal to what the features
  list promises. `setBytes` and `setBytesAt` do not change: `forbidden` under `read`, unsupplied under `full`.

### 2. The store scan seam

`ObjectStore` gains one optional member. The signature, illustrative:

```ts
// Illustrative only.
scan?(
  prefix: string,          // key form: "/" for every object, else "/a/b/"; always ends in "/"
  after: string | undefined, // exclusive keyset start, a key; undefined starts at the prefix
  limit: number,           // at most this many items; the core passes 1 to 256
  opts?: CallOpts & { descending?: boolean }, // #395, below
): MaybePromise<{ items: { path: string; object: Stored }[]; more: boolean }>;
readonly scanDescending?: true; // #395: the store honours opts.descending
```

The contract the suite in `packages/core/src/contract/objectStore.ts` checks:

- Items are every stored object whose key begins with `prefix` and sorts after `after`, in ascending code-point order
  of the key, at most `limit` of them. Code-point order equals UTF-8 byte order. `/a` is not under `/a/`, and `/ab`
  is not under `/a/`.
- The reserved namespace is returned like any key. The core drops it (section 4).
- `more` is true while further items may remain, and a page with `more` true is never empty.
- No snapshot is required. A key that exists, unchanged in position, through a sequence of calls that each pass the
  previous page's last key as `after` appears exactly once. A key created or deleted during the sequence may or may
  not appear.
- Each item is a copy: changing it changes nothing stored. A `sync` store returns synchronously.

Implementations:

- `memoryStore` filters its keys by prefix and orders them with a code-point comparator, not the default sort. Each
  call reads every key below the prefix, found through the index of ADR 0027 (#304), and sorts at most 1,024 of them
  at a time, or four times one more than the limit where that is larger. It sorts all the keys after the cursor in one
  go only where there are no more than that.
- store-sql runs one range query per call: `ns = ? AND path >= prefix AND path < upper AND path > after ORDER BY path
  LIMIT ?`. Since `prefix` ends in `/` (U+002F), `upper` is `prefix` with its last character replaced by `0`
  (U+0030), which bounds the range exactly under byte order. SQLite and D1 compare TEXT with `BINARY`, which is UTF-8
  byte order. Postgres needs `COLLATE "C"` on both the comparisons and the `ORDER BY`; where the `path` column is not
  already `"C"`, PR-7 adds an index on `(ns, path COLLATE "C")` under ADR 0016's schema rule, so the range uses an
  index and not a sort. The query reads the columns `getObject` reads, so a row needs no second read.

Amended 2026-12-01, for #395. `ObjectStore` also has an optional `readonly scanDescending?: true`. A store that sets it
honours `opts.descending: true`: the items are the keys under `prefix` that sort before `after` (exclusive from
above; `undefined` starts at the top of the prefix), in descending code-point order, at most `limit` of them, with
`more` true while lower keys may remain. Everything else in the list above holds with the direction reversed.
`memoryStore` and store-sql set it. store-sql runs `... AND path < after ORDER BY path DESC LIMIT ?` over the same range
(Postgres `"C"` collation and the primary key serve it in reverse). The core cannot reliably tell a store that ignores
the option: a one-row ascending page looks like a valid descending one. So the store declares the capability, and the
core never passes `descending` to a store without the flag. A store that sets the flag but answers ascending rows
still fails through the core's page validation (the same `503` as any malformed page) whenever a page shows it, with
two or more rows or a row not below the cursor.

A host store without `scan` keeps working; it does not get `verb-object-query` (section 7).

### 3. The prefix

The `prefix` argument uses the object-listing grammar (O l.199-216): empty, or a client-addressable path prefix
ending in `/` with no `//` and no segment beginning with `@`. One leading `/` is removed first ("A leading `/` in a
name" in the core draft's "API root" section), so `/ws/1/` is the prefix `ws/1/`, `/` alone is the empty prefix and
`//ws/1/` is outside the grammar; the length cap counts the prefix without it. It holds no U+0000 and is well-formed
text (#162), and is at most `ctx.maxPathBytes` bytes. It is compared code point by code point, case-sensitive, with
no normalization. `ws/1/` finds the objects below `ws/1` and not `ws/1` itself; the empty prefix finds every
client-addressable object.

Amended 2026-12-22, for #690. A prefix outside the grammar fails the invocation with `invalid-input` before any object
is read (restact/restact#291). The call does not return: the frame ends `422` with the fixed detail "the query prefix
must be empty or end in /, and be a prefix an object path can begin with", by the mechanism of section 6's refusal, so
buffered writes are dropped and the answer holds whatever the verb does after. Writes already committed stay. The
detail never holds the prefix, which is verb input. The prefix is judged before the cursor, `order-by` and the
predicate, so a malformed prefix with an unreadable cursor is the `422`. A withheld `object` grant still answers a page
with no rows whatever the arguments, and section 7's answers where `query` is false come first. A native verb's
`ctx.objects.query` (ADR 0040) rejects with the same refusal.

Amended 2026-12-22, for #690. A segment holding `{` or `}` is inside the grammar: this server stores objects under
such paths, so an object path can begin with it and the MUST of restact/restact#291 does not cover it. A fatal refusal
would let any writer of `posts/{x}` end a shared verb that queries each row's path. A segment holding `:` stays
refused, because no object key holds one. A prefix over `maxPathBytes` bytes stays refused, since no object path can
begin with it. A verb that builds one from a row's path at the limit gets the `422`, and a writer of a path at the
limit can cause that in a shared verb; #743 tracks it.

Amended 2026-12-22 (ruled by Nathan), for #743. A prefix is judged by its form alone (restact/restact#360), which replaces
the length rule above and in the first paragraph of this section. No stored path can be longer than a prefix of
`maxPathBytes` bytes or more, counted without a leading `/`, so nothing lies under one: the call answers a page with no
rows and no cursor and makes no store call. A malformed prefix is still the `422` at any length. The path of any row
with `/` added is therefore a prefix the next call accepts, and the calls that name an object by path accept that path
too (ADR 0013, amended the same day).

### 4. Rows and the gate

- A candidate is an object the scan returns. A key with a segment beginning with `@` is dropped without a gate check; it
  still counts as examined (section 6).
- A candidate gives a row when its `read` policy admits the runs-as-caller principal and `get-at` would return a value
  for the stored object for at least one name. The row's `properties` are the names `shape-at` would list, each with the
  value `get-at` returns for the stored object, inherited values and declared defaults included (ADR 0018 section 6),
  names with no value dropped, sorted by name. `query` takes the authority decision and the representation `get-at`
  uses.
- An object whose read policy admits the caller and that has no readable value gives no row. `get-at` cannot tell such
  an object from an absent one, so a row would be an existence answer `get-at` does not give; the listing has the same
  rule (O l.174-181).
- A row is built from committed state. The frame's own buffered writes (the bound object's, an HTTP verb's held
  writes and buffered `shared` writes) do not show in it, do not affect order values or predicate matches, and never
  make an unstored path a row. `get` and `get-at` see them. A write that commits at the call is committed state.
- Ancestor records read for inheritance are cached for the call.
- Sealed values do not arise: `sealed-subjects` is not advertised.

Amended 2026-12-22, for #697. `query` reads committed state only, as `shape` does (ADR 0014), and a read of a named
object sees the invocation's own buffered writes. This is Nathan's ruling of 2026-12-17 on restact/restact#299. A page
built partly from in-flight rows has no coherent order or cursor. The scan is the only source of candidates, so a
frame's writes cost a query no reads.

### 5. Order, predicate, limit and cursor

- Order key. With `order-by` none it is the path. With a name it is the row's readable value of that name. A name the
  caller may not read, a name in the reserved `$` or `@` namespaces, and an absent name all give `text("")`. This is
  spec question SQ2; ordering on the stored value of an unreadable property would let a verb bisect it.
- Comparison. Type rank first: string (absent included), number, boolean, array, object. Strings compare by code point
  (UTF-8 bytes), never with JavaScript's `<`, which compares UTF-16 code units. Numbers compare numerically, `false`
  precedes `true`, and arrays and objects of the same type rank compare equal. The path breaks every tie, by code
  point. `descending` reverses the whole order, ties included, so the order stays total in both directions.
- Predicate. `(key, literal)` matches a readable string byte for byte, and any other readable value whose RFC 8785
  canonical form equals the literal parsed as JSON. A literal that does not parse matches strings only. An unreadable,
  reserved or absent `key` never matches. A non-matching row is still a row for cursor purposes (below), since the
  verb could read it.
- Limit. The effective limit is `limit` clamped to 1 to 100; `0`, or no limit, gives 100, as the `limit` of the
  WIT's `query` says, and no answer says "no more" when rows remain. A page also stops before a row that would take its encoded size past 4 MiB (the guest heap is 24 MiB), and
  holds at least one row whenever a row remains, so the budget never stalls paging.
- Cursor. The returned cursor names the position of the last row the call returned, or, under path order, the last
  candidate examined that gave a row whether or not it matched the predicate. It never names a candidate that gave no
  row. `order-value` encodes the typed key as a type tag and its text (for example `s:` and the string, `n:`, `b:`,
  `a:` and `o:` with the canonical JSON); `path` is the path. A page with no cursor means no rows remain.
- A cursor the verb made up moves the start: the call returns rows strictly after that position in the requested
  order, still filtered. The comparison runs on readable keys alone, so a made-up cursor shows nothing a verb paging
  from the start would not see. A cursor whose `order-value` does not decode answers a page with no rows and no cursor
  and reads nothing.

### 6. The examined bound and the refusal

- One call examines at most 10,000 records: every candidate the scan returns, the reserved keys among them, and every
  ancestor record read for inheritance. The bound is the host option `queryExaminedLimit`, default and minimum 10,000, validated at `createCore`: a
  value below the minimum, or one that is not a positive integer, is a `TypeError`. It is documented in the core README.
- The core reads the scan in pages of up to 256 records and keeps no more than one page plus the rows of the answer in
  memory.
- Path order with no `order-by`: the call reads in key order from the cursor and stops at the effective limit, the
  byte budget or the end of the range. When the bound is reached after at least one candidate gave a row, the call
  returns a short page with a cursor at that candidate (O l.672-673). When the bound is reached and no candidate gave
  a row, the call cannot advance without naming an object the caller may not see, so it refuses. Amended 2026-12-01,
  for #395: descending path order does the same when the store has `scanDescending`, reading downward through
  `scan(..., { descending: true })`, with the cursor's position
  the start (rows strictly below it). A store without the flag answers a descending path order as property order is
  answered, by bounded selection, and refuses past the bound.
- Property order: the call streams every candidate under the prefix and keeps, in a bounded selection, the
  effective-limit smallest rows after the cursor, never a full sort. When the prefix holds more than the bound, the call
  refuses, whatever the cursor and the limit.
- The refusal: `query` has no error channel, so the call does not return. The frame ends with `501`
  `unsupported-feature` and a fixed detail, "the query examines more objects than this server orders in one call", by
  the mechanism ADR 0018 section 9 uses for an aborting refusal: buffered writes are dropped, and `lostAnswer` gives the
  answer whatever the verb does after. The answer reads nothing about the objects. Spec question SQ7 asks the draft to
  name an answer for a server's work bound on `query`.
- A store failure during the scan ends the read as `get` does (ADR 0013 section 5): the call returns a page with no
  rows and no cursor and the frame answers `503`; past the deadline it answers `504`. The scan gets the request's
  abort signal (#240).
- The core checks what the store returns: an item outside the prefix or not after the previous key is a store failure,
  answered `503`, never trusted as order.

### 7. Tokens, tiers and upload

- `hostGrants` gains `objects.scan` (the store has `scan`) and `HostGrants` a boolean `query`: true when object is
  `full` or `read` and the store has `scan`. In process the store's `sync` already decides whether reads bind at
  all, and `scan` answers in step on a `sync` store.
- The features list advertises `verb-object-query` when `query` is true. It implies `object-data-read` in every
  configuration, as O l.840-841 requires.
- Where `query` is true, `query` is supplied under `full` and under `read` with the behaviour of sections 3 to 6, and a
  component importing it is accepted: `query` joins `IMPLEMENTED` and leaves `OUTSIDE_TIER`, both computed from the
  host answer.
- Where `query` is false: under `read`, a page with no rows and no cursor, as O l.860-861 requires; under `full`, it
  stays unsupplied and ends the invocation `501`. An empty page there would tell a verb whose correctness depends on
  seeing every object (O l.1258-1261) that none exist. A component importing `query` is refused `403` at upload, and
  `requires=verb-object-query` is refused `501` (l.340-343).
- A withheld `object` grant gives a page with no rows and no cursor, as it gives none from `get`.

## Threat model

The attacker is the author of a verb that other principals invoke, a writer of object members and `$policy`
(including a shared store this core did not write), or a caller who sends any request with its credential.

- What a verb learns. Rows carry what `get-at` gives the runs-as-caller principal for the stored object, by the same
  authority decision. The predicate and the order read readable values alone, with an unreadable property placed as
  absent, so neither is an oracle. An object with no readable value gives no row. The cursor names only positions of
  rows the verb could see, so it never carries an unreadable path.
- A forged cursor moves the start of the order and nothing else. A malformed prefix or cursor reads nothing; the prefix
  refusal (section 3, amended 2026-12-22) has a fixed detail that echoes no input.
- Timing and the refusal. A call's time, and whether it refuses, show roughly how many objects, readable or not, sit
  under a whole-segment prefix: property order refuses past 10,000 under the prefix, and path order refuses on a run
  of 10,000 objects that give no row. This is the disclosure O l.1243-1250 states for the listing by prefix and
  O l.1251-1261 for a bounded `shape`; the prefix grammar keeps each probe to whole segments.
- Work. One call reads at most 10,000 records, returns at most 100 rows and 4 MiB, and holds one scan page plus the
  answer in memory. A verb that loops calls is bounded by the request deadline (ADR 0022). On the pool the import runs
  on the main thread, so a looping verb shares it with other requests at up to 10,000 records per call; the deadline
  is the bound, as for a loop of `get-at`.
- Object values. A malformed `Access` is `503`, as for `get-at`. A stored value is ordered by its JSON type, and JSON
  holds no NaN, so no value breaks the total order.
- A caller. `query` adds no HTTP surface. It runs only inside a verb the caller invokes, with that caller's authority
  or the authority the verb runs as (O l.776-779).
- getBytes and getBytesAt answer none for every argument and read nothing, so they disclose nothing.

`query` only reads, through the authority decision `get-at` already applies. No attacker gains more than the read
authority of the principal the frame runs as.

## Runtimes

The core changes are plain TypeScript with no runtime API. `verb-object-query` binds on every driver that reports
`asyncImports` (the Node pool, ADR 0024's process executor and ADR 0026's Dynamic Workers executor) with any store
that has `scan`, and in process on Node, Deno, Bun and workerd with a `sync` store that has `scan` (`memoryStore`,
store-sql on `node:sqlite`, `better-sqlite3` and `bun:sqlite`). store-sql's `scan` runs on D1 (workerd) and Postgres
through `pg` or `postgres.js` (Node, Deno, Bun); in process those are async and get no object tier until #15. No
dependency is added.

## Alternatives considered

- A store-side ordered query (D6 option b): index-friendly for large prefixes, but needs typed JSON ordering per
  dialect and SQ2's placement of unreadable rows in SQL. #345, post-release.
- A full sort of every candidate in memory: memory grows with the prefix and with value sizes. The bounded selection
  gives the same page with memory bounded by the page.
- A signed or encrypted cursor that may carry the last examined path: WebCrypto is async and an in-process import is
  synchronous; a synchronous MAC would be a new dependency or crypto of our own.
- A per-invocation table of cursor handles: hides positions, but a cursor no longer works in a later invocation, so a
  verb cannot hand one to its client for the next page.
- A cursor at the last examined candidate, readable or not: names objects the caller may not see.
- An offset of skipped objects in the cursor: skips or repeats rows under concurrent writes and gives exact counts of
  unreadable objects.
- Unbounded examination in path order: one call could scan a whole prefix on the main thread, and in process nothing
  preempts it.
- Other refusal answers: `429` `cpu-budget` invites a retry that cannot succeed; `507` `memory-limit` names a limit
  the bounded selection does not reach. SQ7 asks the draft.
- A malformed prefix answering a page with no rows and no cursor (amended 2026-12-22, for #690): a verb cannot tell it
  from a prefix with no objects under it, and restact/restact#291 requires the invocation to fail.
- Rows for objects with no readable value: an existence answer `get-at` does not give.
- Rows with the invocation's own view, the buffered writes merged into the candidate stream: a page built partly from
  in-flight rows has no coherent order or cursor (amendment, 2026-12-22).
- A scan of paths alone with one `getObject` per row: one round trip per row on an async driver.
- An empty page from `query` under `full` without `scan`: hides from a verb that the answer is incomplete.
- For `getBytes`: implementing binary-values now (D5 option b, #344), or keeping the `501` (D5 option c), which ends
  verbs that probe for bytes where O l.637-639 gives none.

## Consequences

- A host on `memoryStore` or store-sql advertises `verb-object-query` wherever it advertises `object-data-read`. A host
  with its own store gets it once the store implements `scan`.
- `query` ordered by a property costs a read of every object under the prefix per page, and refuses `501` past 10,000.
  A verb that pages a large collection orders by path or narrows the prefix. #345 lifts this.
- Path order refuses only on a run of 10,000 objects in a row that give no row to the caller.
- Paging has no snapshot. Under path order no object that stays put is skipped or repeated; under property order an
  object whose ordered value changes between pages may be skipped or repeated.
- An empty object, or one whose values are all hidden from the caller, is never a row.
- `memoryStore`'s `scan` reads every key below the prefix per call, whatever the limit. For the core's largest page,
  256 objects, it sorts at most 1,028 keys at a time.
- store-sql on Postgres may gain an index on `(ns, path COLLATE "C")`.
- A script under `full` that calls `getBytes` gets none where it ended `501`.
- ADR 0013 section 1 and ADR 0025 sections 2 and 3 are amended (slice 5).
- The conformance run's counts move with the new token.

## Open questions

Each is filed in restact/restact; none is worked around here.

- SQ2 (restact/restact#229). O l.659-675 applies the predicate to readable values but does not say how a row is ordered when the caller may
  not read its `order-by` property; only sealed values get a rule (O l.920-925). Proposed text: "A row whose
  order-by property the caller may not read is ordered as a row where it is absent, with an order-value of
  text("")." Section 5 implements the proposal. restactd's `query` is to be checked first.
- SQ3 (restact/restact#230). The `query` prefix has no grammar and `query` has no error return. Proposed text: "prefix is empty or ends in
  /, as the object-listing prefix; any other prefix returns a query-page with no rows and no cursor." Section 3
  implements the proposal. Amended 2026-12-22, for #690: restact/restact#291 rules the other way, and section 3
  follows the ruled text.
- SQ1 (from #162). The draft says nothing about U+0000 or ill-formed text in a path a verb names. Section 3 refuses
  both in a prefix through the SQ3 answer, whatever SQ1 settles. Amended 2026-12-22, for #690: that answer is now the
  `invalid-input` refusal of section 3.
- SQ7 (restact/restact#231). The draft lets a server bound the children one `shape` call examines (O l.625-631) but names no bound
  and no answer for the objects one `query` call examines, and `query` has no error return. Proposed text: "A server
  MAY bound the objects one query call examines, at a limit not less than 10,000 (a host option, `queryExaminedLimit`), counting objects the caller may not
  read; a call that cannot produce its page within the bound fails the invocation with 501 (unsupported-feature)."
  Section 6 implements the proposal.
- `descending` reverses the whole order, the path tie-break included (Nathan, 2026-11-29). Section 5 implements it and
  restact/restact#229 proposes the same text.

## Slices

Each slice starts with test-engineer writing failing tests; ts-engineer follows.

1. Store scan seam (PR-7, M). Files: `packages/core/src/types.ts`, `memory.ts`,
   `packages/core/src/contract/objectStore.ts`, `packages/store-sql/src/store.ts`, `dialect.ts`, `schema.ts` if the
   index is needed. Tests first, in the contract suite run on `memoryStore` and every store-sql driver: code-point
   order with a key holding U+E000 and one holding U+1F600 (UTF-16 order puts the second first); `/a/` against `/a`,
   `/ab` and `/a/b/c`; the root prefix `/`; reserved keys returned; `after` exclusive; `limit` respected; `more` with
   a non-empty page; no skip or repeat across pages while other keys are inserted and deleted between calls; returned
   items are copies; a `sync` store answers synchronously.
2. getBytes and getBytesAt (PR-8a, S). File: `objectImport.ts`. Tests first, on the pool and in process: none under
   `full`, `read` and a withheld grant, for an unbound verb, a `function` verb and any argument; no store call (a
   store wrapper counts calls); a component importing either is still `403` at upload; discovery has none of the
   three binary tokens.
3. Tokens and upload (PR-8b, S). Files: `grants.ts`, `core.ts`, `verbs.ts`. Tests first, in `discovery.test.ts` and
   `construction.test.ts`: each row of ADR 0025 section 2's table with and without `scan` advertises
   `verb-object-query` exactly where object is `full` or `read` and `scan` exists; the O l.840-841 implication holds
   in every combination; a component importing `query` is accepted where the token is advertised and `403` elsewhere;
   `requires=verb-object-query` is `501` without it; under `full` without `scan`, a script's `query` ends `501`.
4. The query import (PR-8c, M). File: `objectImport.ts`, with a shared gate helper used by `get-at`. Tests first,
   with two principals: rows equal `get-at` name by name, inherited values and defaults included; an object with no
   readable value gives no row; an unreadable `order-by` orders as `text("")` and an unreadable predicate key never
   matches; type ranks, code-point string order, numeric order, path tie-break, `descending`; the predicate's string
   and canonical JSON matches; `limit` 0, 1, 100 and 4294967295; the 4 MiB budget and the one-row minimum; every
   malformed prefix of section 3 and an undecodable cursor read nothing (amended 2026-12-22, for #690: the prefix is
   refused `422` `invalid-input`, and the cursor answers a page with no rows); a forged cursor moves the start; the
   cursor never carries an unreadable path, checked over a prefix of unreadable objects; path order with 10,001
   unreadable objects then a readable one refuses, and with a readable one inside the first 10,000 returns a short
   page with a cursor; property order refuses at 10,001 under the prefix and answers at 10,000; the refusal is `501`
   with the fixed detail and drops buffered writes; buffered and held writes do not show in rows and an unstored
   pending path is no row; a store failure answers `503`, a deadline `504`; a store wrapper returning an out-of-order
   item answers `503`; reserved keys never appear; a `function` verb may call it; each run on the pool and in process.
5. Documentation (docs-keeper, S). `packages/core/README.md` (the query section, the bound and the refusal, the scan
   member for host stores, `getBytes` answering none), `packages/store-sql/README.md` (the Postgres collation),
   amendments to ADR 0013 section 1 and ADR 0025 sections 2 and 3 with this record's date, and the conformance counts.

Slice 1 lands first. Slices 2 and 3 can run in parallel after it; slice 4 needs slice 3; slice 5 closes the program.
