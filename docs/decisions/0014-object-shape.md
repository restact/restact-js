# 0014. Object shape

[Decision records](README.md) · [Object access in JavaScript](../authoring-verbs.md#obj-the-bound-object-and-others)

Status: Accepted, 2026-11-15, for #129. Rulings under "Rulings" (Nathan, 2026-11-15).

Amended by ADR 0018 section 6 (2026-11-20): `properties` lists the names a `getAt` returns.

Amended by ADR 0021 (2026-11-24): `verbs` is one `verbs.candidates(at)` call, not a walk of `verbs.list()`.

Amended by ADR 0022 (2026-11-25), section 4: section 3's failed read is `504`, not `503`, once the request deadline
has passed.

Amended by ADR 0025 (2026-11-25): section 4: the tokens follow the tier, and a writable store without `children` gets
the read tier.

Amended 2026-12-26, for #703: section 4: `object-delete` is advertised with the four tokens, under the same condition
(ADR 0013, amendment of 2026-12-26).

## Context

ADR 0013 supplies `path`, `get`, `getAt`, `set`, `setAt`, `setAtIf`, `remove` and `removeAt`, and advertises no object
token. `shape` and `shapeAt` carry no token of their own, so they belong to `object-data-access` (O l.143, O
l.546-549), and Nathan ruled on 2026-11-14 (ADR 0013, Q1) that `object-data-access`, `object-self-path`, `object-cas`
and `object-remove` are advertised together once both are supplied.

`shape() -> object-shape` and `shape-at(path) -> object-shape` return three lists, each filtered for the runs-as-caller
principal: the readable property names, the readable direct child object paths, and the names of the verbs invokable
on the object, following that principal's discovery listing (O l.546-549). The WIT (restactd 9deb6f14,
`wit/object.wit` l.167-192) adds that `properties` are exactly the keys `get` would expose, that `children` are paths
one segment deeper that have stored data, that `verbs` are resolved up the ancestry and through `{id}` patterns, that
`shape` reflects committed state, and that a verb without the `object` grant gets the empty shape (WIT l.50). Neither
function has a result type, so a failure can only end the invocation.

`ObjectStore.children?(path, cursor)` returns a `Page<string>` (ADR 0005) and has no caller; `memoryStore()` lacks it.
The interface returns one list, while `query` must clamp its page (O l.587-589).

Line numbers are to the drafts at restact/restact 8ad7355: `l.` for the core draft and `O l.` for the Objects draft.
A verb, an object value and a request are untrusted. Host code, the stores among it, is trusted.

## Decision

### 1. The three lists

`shapeOf(at)` builds the shape of the object at the path `at` for the frame's principal. It reads committed state only,
never the frame's buffer, and makes its reads in this order.

- `properties`: one `getObject`, as `get` does (ADR 0013 section 5). Where an object is stored and the `read` decision
  (`decide` in `objects.ts`) admits the caller, the names of its members that `readable` accepts, in the order a
  data-plane `GET` of it lists them. Otherwise none.
- `children`: the direct children the store lists (section 2), each kept when its own access read (`readAccess`)
  finds an object whose `read` decision admits the caller. Each is given as a path without the leading `/`, the form
  `getAt` takes, in the store's order.
- `verbs`: one walk of every page of `verbs.list()` (amended by ADR 0021, 2026-11-24: one call to `verbs.candidates(at)`,
  with no name; a malformed header or a non-array answer is the lost-store answer). The headers are grouped by name, and for each name `bestHead` picks
  the definition an invocation of `at` would run (l.820-851): the deepest pattern that matches, the more literal on a
  tie, a root
  definition included. The name is listed when that definition passes `listedTo`, the predicate the discovery listing
  applies (l.1931-1934): the caller is its owner or its policy admits the caller for `read` or `execute`, and an HTTP
  verb only where `verb-http-handler` is advertised. A name whose chosen definition fails `listedTo` is omitted even
  when a shallower one would pass, since invoking it runs the chosen one. Names are sorted by code unit.

Only `properties` reads the object at `at`. `children` and `verbs` never depend on it, since resolution ignores stored
data (l.827-828) and a child is decided on its own policy. A caller who may not read the object and a path with no
object stored therefore get the same shape by construction: no properties, and the same children and verbs (l.901, O
l.490-492). A child the caller may read is listed under a parent it may not read; the listing says nothing about the
parent, and the child is one its `GET` would return.

### 2. Children and the store

- `children(key, cursor)` takes the parent's store key (`/a/b`, never the root) and returns the store keys of its
  direct children that have stored data, one segment deeper, each once across its pages, in an order that is stable
  across pages. `next` is set while more remain and is passed back as `cursor`. A page is never empty while `next`
  is set; the core ends the walk at an empty page.
- `memoryStore()` gains `children`: every direct child in one page, sorted by code unit. It scans every key per call.
- The core examines at most `maxShapeChildren` keys per call (a `createCore` option, default 1000; `createCore` throws
  `TypeError` unless it is a positive integer), in the store's order, whatever the caller may read, and lists the
  readable ones among them (Q1). A key other than the parent's key followed by `/` and one segment that
  `pathOf` accepts is skipped and still counts.
- Each examined key costs one `readAccess`, run one at a time. On a store without `getAccess` that is a `getObject`
  per child. A child deleted between the listing and its read is skipped.

### 3. The functions

- `shape()` is `shapeOf(path())`. Under `object=deny` and for an unbound verb `path()` is none, and `shape()` is the
  empty shape with no store call: the root is no object (ADR 0013 section 4).
- `shapeAt(raw)` checks `raw` with `pathOf`, as `getAt` does. A path that fails, and any call under `object=deny`,
  gives the empty shape with no store call. `shapeAt` of the bound path equals `shape()`.
- Both are reads: a function's frame, an HTTP verb's frame and a composed child call them as any frame does, each for
  its own bound path.
- A store failure, from `getObject`, `children`, a child's `readAccess` or `verbs.candidates`
  (amended by ADR 0021, 2026-11-24: it was `verbs.list`), and an unparseable stored policy on the object or on any
  examined child, ends the invocation `503` `unavailable`, or `504` once the request deadline has passed (ADR 0022
  section 4), through `refuse`, as `get` does. A failed read is never a short list. An unparseable verb policy omits
  that verb, as discovery does.

### 4. Supply and tokens

- The four tokens, and with them `object-delete`, are advertised, in `core.ts`, when the ObjectStore is writable (ADR 0005, Q2), has `children`, and
  the runner has `asyncImports` or both the ObjectStore and the VerbStore are `sync`. The VerbStore is in the
  condition because `shape` calls `verbs.list()` inside a synchronous import in process (amended by ADR 0021,
  2026-11-24: it calls `verbs.candidates()`, which a `sync` store answers with a value).
- `objectImport` supplies `shape` and `shapeAt` exactly when `ctx.features` holds `object-data-access`, so the token
  and the functions never disagree. Elsewhere the runner's refusal applies: a call ends the invocation `501`.
- Where the tokens are advertised, a deploy whose `requires` names any of them succeeds, and each verb's
  `capabilities.interfaces` lists `rest-act:plugin/object` unless its object grant is withheld (l.1941-1943). The
  listing and the import read one predicate, `objectWithheld` in `frame.ts`, shaped as `composeWithheld`: any stored
  `grants.object`, or a `grants` that is no object, withholds it.
- `object-cas` sits beside `atomic-conditional`, which a writable store always has (O l.614-616).

### 5. Where the changes land

- `@restact/core`: `children` in `memory.ts` and its contract on `ObjectStore` in `types.ts`; `shapeOf`, `shape`,
  `shapeAt` in `objectImport.ts`, the `maxShapeChildren` option in `types.ts` and `core.ts`; `bestHead` moved from
  `invoke.ts` to `path.ts`, so the import uses it without a module cycle, and bounded by the deepest stored pattern
  of the name, so a long `shapeAt` path costs no more than that depth; `listedTo` and `objectWithheld` in `frame.ts`,
  `verbEntries` filtering with `listedTo`; the tokens in `core.ts`; `interfacesOf` in `verbs.ts`; the core README.
- `@restact/runner`: no change. It bridges `shape` and `shapeAt` on both drivers and lowers the record jco expects.
- `@restact/hono`: the conformance expectations only. `@restact/express`: no change.

## Threat model

| Attacker controls         | Gains                                             | Why it stays within the caller's authority                                                                                                                                                |
| ------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code             | any path, any number of calls within its deadline | each list is filtered for the frame's principal: properties by the object's `read` decision, children by each child's, verbs by discovery's predicate; an unnamable path is empty, unread |
| a verb, as deployer       | `object=deny` and its kind                        | the grant only withholds, giving the empty shape; a kind changes nothing for a read                                                                                                       |
| an object value or policy | what a shape lists                                | an unparseable policy, the object's or a child's, fails closed `503` and never lists as readable                                                                                          |
| a request                 | the bound path                                    | `shape` describes the object the caller named                                                                                                                                             |
| a concurrent writer       | children created or deleted during the walk       | each child is decided on its own current access read; one deleted in between is skipped                                                                                                   |

A verb running for alice learns what alice could learn through `GET` and discovery, plus the names of the readable
children of any path. That enumeration is what the object listing offers (O l.164-182): on a public-read deployment
with an anonymous caller, a public verb can walk every public object one level at a time.

Three disclosures remain. A call's time grows with the number of direct children up to the bound, readable or not, and
a readable child missing from the list tells the caller the bound was reached: both reveal roughly how many objects a
path holds (Q1). A name omitted because its chosen definition is hidden tells the caller such a definition exists,
which invoking it already does (`403`, l.831-833). `properties` reads the object with `getObject`, so a non-reader's
call takes longer for a larger object, as `get` does (ADR 0013).

## Runtimes

- Node with the pool: `shape` and the tokens on any writable store with `children`. The walk runs on the main thread,
  and the bound limits the work one call can leave there after the frame's deadline.
- Node in process, Deno and Bun: when both stores are `sync`, as `memoryStore()` is. A sync walk blocks the thread for
  at most 1,000 child reads.
- workerd: as in process. KV and D1 are asynchronous, so the tokens are not advertised there until JSPI (#15); Durable
  Object SQL storage is synchronous and untested. No Dynamic Workers driver exists.
- Node runs the full suite. The core smokes on Deno, Bun and workerd invoke no verb, so the object imports run under
  test on Node only.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process` on Node on Linux, has `shape` and the tokens as Node with the pool does.

## Alternatives considered

- The empty shape for every caller who may not read the object: a free path must then be empty too, which hides the
  verbs invokable on an entity before its first write (O l.300-303) and the children under a parent with no data. The
  draft filters each list on its own.
- restactd's child rule, a readable child with no members listed only to its owner (O l.172-176): it needs a
  `getObject` per child, and it is the rule of `object-listing`, which restact-js does not advertise. An empty object
  the caller may read is one its `GET` answers `200`.
- The execute-only rule of `$verbs` (l.899): O l.549 and the WIT name the discovery listing.
- Listing a name when any visible definition matches: it would list a verb whose invocation there runs a definition
  the caller cannot see.
- Building `verbs` from `verbEntries`: its output holds only visible definitions, so it cannot see a hidden more
  specific one.
- Merging the buffer: O l.549 and the WIT say committed state.
- The root's shape for an unbound verb: `path` is none there, and it would walk every top-level object.
- `shape` wherever the reads are supplied: in process with an async VerbStore it would return a promise, which the
  runner fails `500`.
- A bound on readable children returned rather than keys examined: a caller who can read none forces the whole walk.
- Child reads in parallel: lower latency on a remote store, at the cost of a burst of up to 1,000 calls per call.
- A `children` that takes the principal and filters: stores make no authorization decision (ADR 0005).

## Consequences

- A verb can enumerate the object graph one level at a time, and discovery advertises the four tokens on the pool and
  on `memoryStore()` in process.
- A host's own ObjectStore needs `children` for the tokens; without it `shape` stays `501` and the other eight imports
  are unchanged.
- Under the bound, a verb cannot tell a truncated `children` from a complete one; it needs `query` for every child,
  which this core does not supply.
- A record whose `grants` is no object now withholds the object grant, as it withholds `compose`.
- Conformance at nightly-20261114 runs three checks it skipped: CORE/METH-06, OPT/JS-OBJECT-DENY and OPT/PRODUCES-01,
  and all three pass. The counts and `REQUIRED_FEATURES` move with them.
- Follow-up issues: the spec change below; `query` stays the paged axis.

## Spec change

The core draft sets no bound on the work of a host call (l.1263-1274), and O l.546-549
enumerates every child. Proposed text after O l.549, for restact/restact:

> A server MAY bound the number of direct children one `shape` or `shape-at` call examines, at a limit it chooses, whatever the principal may
> read, and list the readable children among those it examined. A verb that must see every child pages them with
> `query` (`verb-object-query`). The time a call takes, and whether a child the principal can read is missing, can
> reveal roughly how many children a path holds.

restactd examines up to 10,000 with the same silent truncation, so the text fits both servers. No other change is
needed: every MUST used here fits a server without restactd's registry or store scan.

## Rulings

Nathan, 2026-11-15:

- Q1. `children` is bounded: the core examines at most `maxShapeChildren` direct children per call, default 1000,
  configurable per core because the cost of a read check per child depends on the store. The disclosure in the threat
  model is accepted, and the spec change above goes to restact/restact.
- Q2. The four tokens are advertised only on a writable ObjectStore, as `data-plane` is.

## Tests

"stub" drives `core.invoke` or `core.fetch` with the object rig of ADR 0013 over `memoryStore()` or a spy store that
records calls, pages, throws or stores a bad policy. "pool" and "in process" run JavaScript verbs calling `obj.shape()`
and `obj.shapeAt()` on the real runner. "contract" is `packages/core/src/contract/objectStore.ts`.

Store:

- contract: with `/a`, `/a/b`, `/a/b/c`, `/a/d`, `/ab` and `/a/e/f` stored, following `next` from `children("/a")`
  gives `/a/b` and `/a/d` once each, and no page is empty while `next` is set; a parent with no children gives no
  items and no `next`; a child is listed whether or not the parent is stored; a deleted child is gone.
- memoryStore: every direct child in one page with no `next`, sorted by code unit.

Lists:

- stub: bob's `shapeAt("x")` of alice's public `{"b":1,"a":2}` lists `b`, `a`, the order of the `GET` body; a stored
  `$x` member from a shared store is not listed.
- stub: for bob, `shapeAt("p")` with alice's `read: "owner"` object at `p` deep-equals the same call after that object
  is deleted, with children and verbs present in both; alice gets the properties.
- stub: after `set("n", 1)` on a free path, `shape()` lists no properties; after `remove("a")` on a stored object it
  still lists `a`; `shapeAt` of the bound path equals `shape()`.
- stub: with `p/a` public, `p/b` alice's `read: "owner"`, `p/c/d` alone, `p/a/x` and `pq` stored, bob's children of
  `p` are `p/a` and alice's `p/a` and `p/b`; with `p` itself private to alice, bob still gets `p/a`.
- stub: a spy store with 1,005 readable children: 1,000 are listed and 1,000 access reads run; with the first 1,000
  unreadable, none is listed and 1,000 access reads run.
- stub: `maxShapeChildren: 3` lists 3 of 5 readable children with 3 access reads; `createCore` throws `TypeError` for
  `0`, `-1`, `1.5`, `NaN` and `"10"`.
- stub: a store paging two keys at a time is followed to the end; one that answers an empty page with `next` is not
  called again; a key that is not a direct child, or whose segment begins with `@`, is skipped.
- stub: a child deleted between `children` and its access read is skipped.
- stub: with `:u`, `p:x`, `p/{id}:y`, `p/q:y` (alice's, `read` and `execute` `owner`), `p/q/r:w` and `o:z` deployed,
  bob's `shapeAt("p/q")` verbs are `u` and `x`, alice's `u`, `x` and `y`; an HTTP verb is listed only where
  `verb-http-handler` is advertised; a verb with an unparseable policy is omitted; one call to `verbs.candidates(at)` runs per
  call (amended by ADR 0021, 2026-11-24: it was one walk of `verbs.list()`).

Paths, grants and kinds:

- stub: `shapeAt` of `""`, `a//b`, `a/./b`, `@x`, `a:b` and `a/{id}` is the empty shape with no store call; `/a/b`
  equals `a/b`; `a%2Fb` reads the object at `/a%2Fb` (l.598).
- stub: an unbound verb's `shape()` is empty with no store call, and its `shapeAt("p")` is not; under `object=deny`
  both are empty with no store call; a record with `grants: "x"` gets the empty shape, none from `path()` and
  `forbidden` from `set`.
- stub: a function's frame and an HTTP verb's frame read their shape.

Failures:

- stub: a verb that wraps the call in `try` ends `503` `unavailable` (`504` past the request deadline) when `getObject`,
  `children`, a child's `getAccess` or `verbs.candidates` throws (amended by ADR 0021, 2026-11-24: it was `verbs.list`),
  and when the object's or an examined child's stored policy does not parse.

Supply and discovery:

- stub: on the pool and in process over `memoryStore()` the four tokens are advertised, `requires=object-data-access`
  deploys `201` and the verb runs, and an action, a function and an HTTP verb list `rest-act:plugin/object` in
  `capabilities.interfaces`, sorted, unless deployed with `object=deny`.
- stub: none of the four tokens, no `shape` in the import, and `requires=object-data-access` `501`, for a store without
  `children` on the pool, a read-only ObjectStore, a non-`sync` ObjectStore in process, and a `sync` ObjectStore with a
  non-`sync` VerbStore in process; the last still supplies `get`.
- Existing tests that flip: "discovery says nothing of objects yet" in `objectRead.test.ts`, "advertises none of what
  it does not implement" in `invokeResponse.test.ts`, "host alone" in `discovery.test.ts`, and `shape()` and
  `shapeAt('/p')` in the `501` list of `objectReal.test.ts`.

Real runner:

- pool and in process: `JSON.stringify(obj.shape())` and `obj.shapeAt('/p')` on `memoryStore()` give the three lists;
  a throwing store ends `503` (`504` past the request deadline); a composed child's `shape()` describes its own path.

## Dispatch

Each step is test-engineer's failing tests, then ts-engineer, then code-reviewer, landing green before the next.

- D1, the store: the `children` contract on `ObjectStore` in `types.ts`, `children` in `memoryStore()`. Tests: the
  contract suite and `memoryStore.test.ts`.
- D2, shared predicates: `bestHead` to `path.ts`, `listedTo` out of `verbEntries` into `frame.ts`, `objectWithheld`
  in `frame.ts` read by `objectImport`. Only a `grants` that is no object changes its answer. Tests: such a record gets
  none from `path()` and `forbidden` from `set`; the resolution and discovery suites pass unchanged.
- D3, `shape`, `shapeAt` and the tokens: section 1 to section 4. Tests: new `objectShape.test.ts`, the flips, and the
  real-runner cases in `objectReal.test.ts`.
- D4, conformance and docs: the pinned run from the PR's CI updates `expected.ts`; docs-keeper updates the core and
  root READMEs, the index row for this record, and pointers from ADR 0005 (`children` has a caller) and ADR 0013
  section 1; the spec issue after Q1.
