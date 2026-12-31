# 0029. Request ledger and Idempotency-Key

[Decision records](README.md) · [Idempotency keys](../../packages/core/README.md#idempotency-key)

Status: Accepted by Nathan, 2026-11-29, for #265. It encodes Nathan's rulings D7 and D8 of 2026-11-29 (comment on #265) and
builds on the ruling of 2026-11-24 on #243 (explicit idempotency in the verb is the release contract). ADR 0032 builds
the webhook replay guard of #76 on the seam this record defines.

Amended by [ADR 0035](0035-write-scope.md) (2026-12-04), for #323: the line under "Context" that restact-js does not advertise the write scope is replaced, as marked there.

Amended by [ADR 0039](0039-active-properties.md) (2026-12-06), for #532: in section 2, a request that dispatches to an
accessor is a bare-path request, so `Idempotency-Key` is ignored on it, including on `POST` to a `create` accessor.

Amended by [ADR 0032](0032-webhook-verification.md) (2026-12-05), for #537: the webhook default `totalCount`, set in
that record's ruling of the same date; this record's sections are unchanged.

Amended 2026-12-22, for #700, by the ruling on restact/restact#302 (Nathan Byrd, 2026-12-17): a repeat of a request still
in flight is `409` `request-in-flight` with `Retry-After: 1`, not `conflict`, and the code is one only the server attests,
so a verb that returns it gets `422` `invalid-input` (ADR 0009). The header is a fixed 1 second because the ledger's
claim answer carries no remaining lease, and the first request usually ends well inside its lease.

Built 2026-12-03, slices L3 and L4 (#265, #368); the as-built differences are under "Amendment, 2026-12-03".

Amended 2026-11-30, for #372: sections 1 and 7, the `charge` and `sweep` rules on windows. Accepted, approved by Christopher Byrd, 2026-12-01.

Amended by [ADR 0032](0032-webhook-verification.md) (2026-12-04), for #76: sections 1, 5 and 7, a claim counts only the
live entries of its own kind against the caps it passes, so webhook deliveries never refuse a keyed request. Ruled by
Christopher Byrd, 2026-12-04.

Amended 2026-12-04, for #447: sections 1, 5 and 7 and the threat model, the split reservation. Ruled by
Christopher Byrd, 2026-12-04.

References: #243, #265, #76, ADR 0005 (stores), ADR 0008 (conformance), ADR 0011 section 8 (the commit predicate),
ADR 0016 (the SQL store), ADR 0022 (the request deadline), ADR 0023 section 5 ("nothing ran" and "may have written").

Draft citations: "P l." is draft-byrd-restact-protocol-00.md and "H l." is draft-byrd-restact-http-verbs-00.md, both
at restact/restact a417865. Code references are to main at 7be66fa.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: sections 3 and 5. A native verb's `maxConcurrent`
check follows the claim, immediately before the handler is called; its `503` runs nothing and releases the claim by
section 4. A native verb's handler can run past its frame's end and past the lease, so "no frame of the request runs
past it" holds for the core's frames and not for host code. The core README tells handler authors to make host writes
idempotent across runs of one request that overlap (ADR 0040 section 12, item 10).

Amended 2026-12-22, for [#696](https://github.com/restact/restact-js/issues/696): the `seal` verb of a secrets mount
refuses `Idempotency-Key` with `400`, with the option on or off, and never reaches the ledger.
Amended 2026-12-27, for [#983](https://github.com/restact/restact-js/issues/983): the verb is gone. `/secrets` ignores `Idempotency-Key` and never reaches the ledger
([ADR 0030](0030-secrets-mount.md) section 8).

Amended 2026-12-26, for #689: section 2 and the threat model, the fingerprint covers the declared query parameters a
request carries. See "Amendment, 2026-12-26 (#689)".

Amended 2026-12-24, for #373: section 7, the index that serves the total caps. Tables without it give the same answers,
only slower, so the schema number does not change.

## Context

What the draft requires of a server that honors `Idempotency-Key`:

- It returns the original result for a repeated key within its retention window. The key is scoped to the
  (principal, route): the same key on another route, or from another principal, is a distinct request and runs. The
  window is bounded and server-defined, an entry MAY be evicted, and an evicted key runs again (P l.793-799).
- A concurrent retry with the key of a request still in flight MUST NOT run a second time: it waits for, or is
  rejected in favour of, the first (P l.799-801). The rejection is `409` `conflict` (P l.2067). Because a verb may
  return `conflict` too, a client that retries on it MUST bound its retries (P l.2094-2098).
- A repeat whose payload differs MAY be `422` `invalid-input` (P l.801-803).
- A server MAY decline the key from the anonymous principal, which every unauthenticated caller shares (P l.803-805,
  l.1604-1607).
- A status of `400` or more from an HTTP verb stores no result under the key (H l.625-635). The result of an HTTP
  verb is its status, the header fields as the server built them, its content type and its body (H l.688-691).
- A server MUST ignore the key on a request to a verify-gated verb, whose replay guard is its deduplication (H l.1039).
- An operator reset discards idempotency records (P l.2140-2142) but keeps webhook replay identities (H l.1017-1020).
- A replayed result carries the write scope the original ran under (P {#write-scope}). restact-js advertises
  `invocation-write-scope` (ADR 0035, 2026-12-04): the ledger stores the response with the field applied, a replay sets
  it from the record, and a repeat with another scope replays.

Before this decision no feature token said that a server honors the header, and the conformance check `REC/IDEM-01`
skipped on restact-js with "the repeat re-executed" (ADR 0008). SQ6 below records the token since registered.

What main does: `answer` in `invoke.ts` never reads `Idempotency-Key` (ADR 0009 section 6). No store keeps a
record of a request. The core README tells a verb to make itself safe to retry, and #243 settled that as the release
contract. `Idempotency-Key` covers the commonest retry, a lost response; it does not cover a partial commit, because
the draft stores no result for a failure.

#76 needs the same machinery for its replay guard (H l.999-1044): claim an identity before the run, answer a duplicate
in flight with `409` at once, keep a committed identity for a retention window, release on failure, refuse with
`503` when full, and keep the record across a restart. ADR 0011 section 12 sketched a `WebhookStore` for it.

The rulings (Nathan, 2026-11-29, #265):

- D7: honored on HTTP actions only; declined for the anonymous principal; `422` when a key repeats with a different
  request; `409` at once while the original is in flight; the claim is released on every failure; `503` when the
  ledger is full; results kept 24 hours; the execute grant is re-checked before a replay.
- D8: one request ledger seam (claim, accept, release, retention, a capacity limit) shared with the webhook replay
  guard of #76.

A request, its key and its body are untrusted, and so is a verb and every value it returns. Host code, the host's
options and the ledger implementation the host passes are trusted.

## Decision

A host that honors the header (illustrative):

```ts
const store = sqlStore(driver, { dialect: sqliteDialect });
createCore({
  // ...
  objects: store.objects,
  verbs: store.verbs,
  idempotency: { ledger: store.ledger }, // retentionMs, maxResultBytes and caps take their defaults
});
```

Without `idempotency` the header is ignored, as on main.

### 1. The seam

ADR 0005 gains one store interface, `RequestLedger` (illustrative; names are for the implementer to settle):

```ts
type LedgerKind = "idempotency" | "webhook";
type Replay = { status: number; headers: [string, string][]; body: Uint8Array };
interface RequestLedger {
  readonly durable: boolean; // keeps its entries across a restart of every process that uses it
  claim(
    c: {
      kind: LedgerKind;
      scope: string;
      owner: string;
      holder: string;
      now: number;
      leaseUntil: number;
      retainUntil: number;
      fingerprint?: string;
      reserveBytes: number;
      caps: LedgerCaps;
    },
    opts?: CallOpts,
  ): MaybePromise<
    | { state: "claimed" }
    | { state: "in-flight" }
    | { state: "done"; result?: Replay }
    | { state: "mismatch" }
    | { state: "full" }
  >;
  accept(
    kind: LedgerKind,
    scope: string,
    holder: string,
    retainUntil: number,
    caps: LedgerCaps,
    result?: Replay,
    opts?: CallOpts,
  ): MaybePromise<boolean>;
  release(kind: LedgerKind, scope: string, holder: string, opts?: CallOpts): MaybePromise<boolean>;
  charge(owner: string, window: number, bound: number, opts?: CallOpts): MaybePromise<boolean>;
  sweep?(now: number, limit: number, opts?: CallOpts): MaybePromise<number>;
}
type LedgerCaps = {
  ownerCount: number;
  ownerBytes: number;
  totalCount: number;
  totalBytes: number;
};
```

The contract, which a suite in `packages/core/src/contract/ledger.ts` states for any implementation:

- `claim` is one atomic step per (kind, scope). An entry whose `retainUntil` is at or before `now` is absent. A
  claimed entry whose `leaseUntil` is at or before `now` has lapsed and is absent too. On an absent entry `claim`
  records a claim for `holder` and answers `claimed`, unless the caps refuse it: then `full`, and nothing is
  recorded or discarded. On a present entry it answers `mismatch` when both fingerprints are present and differ, then
  `in-flight` for a live claim, or `done` with the stored result.
- The caps count live entries (claimed or done, not expired) of the claim's own kind: the owner's entries of that kind
  against the owner caps, and every entry of that kind against the total caps. For each kind, the owner's count and
  bytes and the total count and bytes each stay at or below their cap. A claim reserves `reserveBytes` against the
  owner's byte cap and counts one entry against the total count; the total byte cap counts stored results only, and a
  claim needs `reserveBytes` of it free. A claim that reserves no bytes (`reserveBytes` 0, as a webhook delivery's is)
  is decided by the count caps alone, even when the owner or the kind is already over a byte cap. Such a claim adds no
  bytes, and the only caller that makes one (a webhook delivery) stores no result; a caller that stores a result
  reserves for it (idempotency reserves `maxResultBytes`, at least 1). Skipping the byte check also spares store-sql's
  byte sums, which scan every live row of the owner or the kind. `accept` replaces the owner's reservation with the
  stored result's size and stores the result only if it fits the total byte cap, which the caller passes to `accept` as
  `caps`, else it removes the claim and answers `false` (section 5); a result-less `accept` stores nothing and skips
  that check. A store may exceed a cap by at most the number of claims racing for its last free place (section 7 of this
  record names store-sql's case); the total byte cap, by the results racing in `accept` for its last room (section 7). A
  sequential caller never sees one exceeded.
- `accept` and `release` act only on a live claim held by `holder`, and answer `false` otherwise, so a holder whose
  claim lapsed and was claimed again cannot finish the newer claim. `accept` turns the claim into a done entry with an
  optional result and the given `retainUntil`; `release` removes it.
- `charge` atomically counts one against (owner, window) and answers `true` when the count is below `bound`
  and the owner has no two windows newer than `window`. Otherwise it answers `false` and counts nothing. A window is
  an integer the caller derives from its own clock, never from a request, and it never decreases as that clock
  advances. The ledger compares windows and reads no clock. An owner's newest two windows stay open, so an instance
  whose clock lags by less than one window still charges the window the others count. ADR 0032 uses it for the
  webhook account; Idempotency-Key does not.
- `sweep`, when present, deletes at most `limit` expired entries and windows that `charge` refuses (two newer windows
  of the same owner); store-sql keeps one more (section 7). It never changes what `claim` or `charge` answers, so
  correctness never depends on it.
- Kinds never see each other's entries: the same scope under two kinds is two entries, and one kind's entries never
  count against a claim of the other. A future operator reset
  removes `idempotency` entries and keeps `webhook` ones (P l.2140-2142, H l.1017-1020).

The core passes every time (`now`, `leaseUntil`, `retainUntil`) from its own clock, so a store reads no clock.
`holder` is 128 random bits per request from `crypto.getRandomValues`. `scope` is a lowercase hex SHA-256 the core
computes (section 2), so a store never sees a key, a subject or a route in an entry's key, only in `owner`.

Implementations:

- `memoryLedger()` in `@restact/core`, `durable: false`, a map per kind with the caps and a lazy sweep. It serves
  development and a single-process host.
- `sqlStore(...).ledger` in `@restact/store-sql`, `durable: true`, on SQLite, Postgres and D1 (section 7).

A host on more than one instance must give every instance one shared ledger; with a ledger per process, a repeat that
reaches another instance runs again. The core cannot see this, so the README says it beside `etagKey`.

### 2. Where the key is honored

Only at the HTTP root of an action invocation (D7): a `POST` to a bare action route, whether the verb is a plain
action or an HTTP verb whose kind is an action (H l.397-398). The key is ignored, with no answer of its own, on:

- `GET` and `HEAD`, so every function;
- the anonymous principal (D7, P l.803-805);
- a verify-gated verb (H l.1039), on every server, before any of the steps below reads the key;
- deploy, verb property writes, the data plane, `/mcp`, `core.invoke` and every composed call. The core README lists
  these. A composed call carries no request header to begin with.

The field is read with `headers.get`. A value that is empty, longer than 256 bytes, or holds a character other than
visible ASCII and space is `400` `invalid-input` with the detail "Idempotency-Key must be 1 to 256 visible ASCII
characters", before the verb runs. A Fetch runtime combines repeated field lines with `, `, so a value holding `, `
is refused the same way (ADR 0011 section 5 applies the same reading). The key is compared as the bytes of that value,
with no unquoting: `"abc"` and `abc` are two keys.

The scope is SHA-256 over a length-prefixed framing (the `framed` helper of `invoke.ts`) of the kind, the
principal's subject as the provider gave it, the request's canonical route (the decoded object path the core resolves,
`:`, and the verb name) and the key. The route is the request's, not the verb's definition, because two object paths
that inherit one verb are two routes (P l.795-797). With #100's pairwise subjects the scope uses the subject the
provider authenticated, never a form derived for a verb.

The fingerprint is SHA-256 over a length-prefixed framing of the method, the `Content-Type` field value as received
(empty when absent) and the input bytes. Amended 2026-12-26, for #689: it also covers the declared query parameters the
request carries (see the amendment of that date).

### 3. The order at the entry

The claim sits after every check that refuses without running and before the root driver call. In `runVerb`'s order
on main: resolution, the method and request checks, the execute policy, the declarations `500`, the HTTP holds, the
`requires` `501`, the memory-limit `501`, the request view of an HTTP verb, the admission check, the input read
(`413` above `MAX_INPUT`), then:

1. The key's syntax (`400`, section 2).
2. `claim` with kind `idempotency`, the scope, owner = the subject, the fingerprint, `reserveBytes` =
   `maxResultBytes`, `leaseUntil` (section 5) and `retainUntil` = now + `retentionMs`.
3. By the answer:
   - `claimed`: the verb runs as today.
   - `in-flight`: `409` `conflict` at once, with the detail "a request with this Idempotency-Key is still in
     flight". No wait.
   - `done`: the stored result is the answer (section 6). The verb does not run.
   - `mismatch`: `422` `invalid-input` with the detail "this Idempotency-Key was used with a different request".
   - `full`: `503` `unavailable` with ADR 0023's "nothing ran" text and `Retry-After: 1`.
   - a store failure or throw: `503` `unavailable`, "nothing ran", and the verb does not run.

Amended 2026-12-22, for #700: the `in-flight` answer above is `409` `request-in-flight` with `Retry-After: 1`, with the
same detail.

The execute re-check of D7 is this order: every replay passes resolution and the caller's current execute policy
first, so a caller whose grant was revoked gets the refusal it would get without a key, never the stored result. A verb
removed since the first request is `404`. A verb replaced since then still answers with the stored result, which is
the original result the draft requires.

### 4. The commit predicate

The result is stored only for a committed success: a plain action's `ok` outcome, and an HTTP verb's status below
`400` whose held writes all committed (ADR 0011 section 8, ADR 0013 section 7). The core then calls `accept` with
the result.

Every other outcome calls `release` (D7): the verb's own error return, an HTTP verb's status of `400` or more, a
trap, a limit, a lost executor, every server refusal, and every `504`, "may have written" included. The draft stores
no result for a failure, and the verb's own idempotency covers a partial commit (#243). A client that repeats after a
`504` runs the verb again, as it would without a key; the README says so.

`accept` and `release` are bookkeeping writes. They are exempt from ADR 0022 section 5, as the shared build's are
under its ruling 7, and run under a bound of their own of 5 seconds instead of the request's signal. A `release`
that fails or is skipped leaves the claim to lapse at `leaseUntil`, and until then a repeat is `409`. An `accept`
that fails leaves the same, after which the key runs again: the draft allows eviction (P l.797-799). This record
amends ADR 0022 section 5 when accepted.

### 5. Retention, lease and caps

- `retentionMs`: 86400000 (24 hours, D7) by default; an integer from 1000 to 604800000.
- The lease is the request deadline (`requestTimeoutMs`) plus the core's ceiling on a wall limit (`MAX_WALL_MS`)
  plus 60 seconds. No frame of the request runs past it, so a claim lapses only after its holder has stopped.
- `maxResultBytes`: 1048576 by default, at most `MAX_INPUT`. A committed result larger than it is not stored:
  the core calls `release` instead of `accept`, so the key is free at once, an eviction the draft allows (amended
  2026-12-03). The response to the first request is unaffected. The README says a key guards results up to this size.
- `caps` (amended 2026-12-04, #447): per owner, 1024 entries and 16 MiB; in total, 65536 entries and 256 MiB, all
  overridable. A claim reserves `maxResultBytes` against its owner's byte cap and counts one entry against both count
  caps. The total byte cap counts stored results at their real size, and a claim is refused while less than
  `maxResultBytes` of it is free. A claim that reserves no bytes is decided by the counts alone (section 1). `accept`
  takes the caps and stores a result only if it fits the total byte cap; otherwise the claim is released, as for a
  result over `maxResultBytes`.

A caller that fills its own caps gets `503` for its own keyed requests. Other callers are refused only when the total
caps are full: by stored results (16 callers at their own byte caps, at the defaults) or by 65536 claims in flight (4096
callers at 16 each). Under a burst, a result that no longer fits the total is not stored, so a retry of that request
runs again; the response to the first request is unaffected. Webhook deliveries count against ADR 0032's
`webhooks.caps` alone, so they never fill these caps.

### 6. The replay

A `done` answer is sent as stored: the status, the header fields the core set and the body. For a plain action that
is `200` with the content type of `outputHeaders`; for an HTTP verb, its status, its validated fields after the
core's hardening and its content type, which H l.688-691 requires. A stored field list never holds `Set-Cookie` or a
field the core does not build, because only `httpAnswer`, `outputHeaders` and the write-scope echo (`Restact-Write-Scope` and its `Vary` entry, ADR 0035) fill it. No replay header exists for
this feature, and none is added: `Restact-Webhook-Replay` belongs to `webhook-verification` (H l.1042-1044).

### 7. store-sql

One table, `{prefix}ledger`, keyed by (`ns`, `kind`, `scope`), with `owner`, `holder`, `state`,
`fingerprint`, `lease_until`, `retain_until`, `bytes`, `status`, `headers` (JSON text) and `body` (a blob
column of its own, as ADR 0016's extension path requires for binary). An index on (`ns`, `owner`,
`retain_until`) serves the owner caps, and one on (`ns`, `kind`, `retain_until`) the total caps. A second table,
`{prefix}ledger_charge`, keyed by (`ns`, `owner`,
`win`), holds the counts of `charge`. The column is `win` because `window` is reserved on Postgres. The schema
number in `meta` steps from 1 to 2 (ADR 0016 section 5); both tables are created with `IF NOT EXISTS`, so the step is
safe to run again.

`claim` is an insert-or-update conditioned on the existing row being expired or lapsed, with the cap checks as
subqueries in the same statement, each over the rows of the claim's `kind`, followed by a read of the row when nothing
changed, which classifies the answer.
SQLite and D1 serialise writers, so their caps are exact. Postgres at `READ COMMITTED` lets two racing claims both
pass a count, so its caps can be exceeded by the number of claims racing for the last place; the contract allows that
(section 1). `accept` and `release` are updates and deletes conditioned on `holder` and a live lease. `accept` is
conditioned on the stored total (done rows) plus the result fitting the `caps.totalBytes` it is passed, except for a
result-less accept, which stores nothing and skips the total; when it does not fit, `accept` deletes the claim. Results
racing for the last room at `READ COMMITTED` can each pass and overshoot, as claims can. `charge` is an
upsert conditioned on `count < bound` and on fewer than two newer windows of the owner, in the same statement. The SQL
sweep deletes only windows with three newer windows, one more than `charge` refuses: at `READ COMMITTED` a charge's
snapshot can miss one newer window, and the third window keeps the row it conflicts on; that row is gone only if two
more windows commit while one charge statement runs. No statement needs an interactive transaction, so ADR 0016's
single-statement driver is enough.

### 8. Discovery and conformance

With `idempotency` set, discovery advertises `idempotency-key` (SQ6); without it the token is absent, since the core
then ignores the header. The conformance harness (ADR 0008) configures `idempotency` with the
store it already uses, and `REC/IDEM-01` moves from the skip list to the expected passes.

### 9. Options

`createCore({ idempotency: { ledger, retentionMs?, maxResultBytes?, caps? } })`. `createCore` throws a
`TypeError` naming the member for a `ledger` without the four required methods, or for a number out of range. A
non-durable ledger is accepted here: the draft allows eviction, and a restart is one.

## Threat model

| Attacker controls                                      | Gains                                                                                                                                                                  | Why it stays within the caller's authority                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| a request's key                                        | a replay of its own earlier result on the same route                                                                                                                   | the scope binds the subject and the request's route; another caller's key is a distinct request (P l.795-797)            |
| a request's key, guessed or stolen from another caller | nothing                                                                                                                                                                | the guesser's subject is in the scope, so its request is a new one and runs under its own authority                      |
| a repeat after revocation                              | nothing                                                                                                                                                                | resolution and the execute policy run before the claim (section 3)                                                       |
| the anonymous principal                                | nothing new                                                                                                                                                            | the key is ignored for it, so no shared identity replays a result to another caller                                      |
| many keys                                              | `503` for its own keyed requests; with accounts enough to fill the total: other callers' `503`, or, under a burst, their results not stored, so their retry runs again | the owner caps; the total caps bound each kind's entries and stored bytes; reservations bound an owner's bytes           |
| a verb's code                                          | what its own outcome stores, once, for the caller who ran it                                                                                                           | the verb never sees the key, the scope or the ledger; only a committed success is stored, with the fields the core built |
| a verb that writes then fails                          | a second run on a repeat                                                                                                                                               | the claim is released (D7); the verb's own idempotency covers it (#243), as without a key                                |
| a payload swapped under one key                        | `422`                                                                                                                                                                  | the fingerprint covers the method, the content type, the input and, since 2026-12-26, the declared query parameters      |
| an object value                                        | nothing                                                                                                                                                                | no object value reaches the ledger                                                                                       |

Stored results sit in the host's store beside object data and need the same protection; a result is the response the
same caller already received. The ledger key holds no subject or key in clear: the scope is a hash, and `owner`
holds the subject only for the caps. A replay carries the original status and fields, so a stored HTTP verb answer
cannot become more cacheable or gain a field on replay.

## Runtimes

Every runtime of ADR 0003: the seam is plain async calls and the hashing is WebCrypto. `memoryLedger` runs
everywhere and is not durable. The durable ledger is store-sql's: SQLite and Postgres on Node (and on Deno and Bun
where their drivers run, untested in CI), D1 on workerd, Dynamic Workers included, since the core runs in the host
worker. A Durable Object ledger is a host's own implementation of the seam and is not built here.

## Alternatives considered

- Two seams, an idempotency store and ADR 0011's `WebhookStore`: each store would implement the claim, lease and
  release logic twice and run two contract suites. Lost to D8.
- Waiting for the first request instead of `409` (P l.800 allows it): a held connection per duplicate, and a waiter
  that must time out inside the deadline. Lost to D7.
- Storing a result for a failure, or keeping the claim after a `504`: the draft stores no result for a failure, and
  the ruling of 2026-11-24 put partial commits on the verb. Lost to D7.
- Honoring the key for the anonymous principal: one shared identity would replay one caller's result to another
  (P l.803-805). Lost to D7.
- Honoring it on `/mcp` and `core.invoke`: `/mcp` carries no header per tool call, and `core.invoke` is host code
  that can keep its own record. Lost to D7; a later record can add it.
- Reserving the whole output cap (`MAX_INPUT`, 12 MiB) per claim: no result would ever be too large, but the default
  owner byte cap would hold one claim. Lost to `maxResultBytes` with eviction above it.
- Keying the scope on the verb's definition instead of the request's route: two object paths sharing an inherited verb
  would replay each other's results. Lost.
- Ignoring a malformed key: the client would believe it is covered. Lost to the `400`.
- A scope in clear text: it would put keys and subjects in a table an operator reads. Lost to the hash.

## Consequences

- `@restact/core` gains `RequestLedger`, `memoryLedger`, a ledger contract suite and the `idempotency` option.
  `@restact/store-sql` gains two tables, a schema step to 2 and `ledger` on the object `sqlStore` returns. No
  dependency is added.
- A keyed action costs two ledger writes and one read in the common case, on the request path.
- ADR 0009 section 6's "Idempotency-Key is ignored" holds only without the option. ADR 0023 section 5's README line
  that restact-js ignores the key changes to name the option and the `504` rule.
- ADR 0022 section 5 gains a second bookkeeping exemption (section 4).
- ADR 0032 adds the `webhook` kind's rules on the same seam; a host that sets both options can pass one ledger, and
  each kind is counted against its own option's caps.

## Open questions

- SQ6 (plan section 6, optional), restact/restact#235: the token `idempotency-key` (provisional) tells a client that
  a server honors `Idempotency-Key` as the taxonomy section requires. The core advertises it with `idempotency`
  (section 8).
- Accepted (Nathan, 2026-11-29), no spec change: the limits of section 5 (1024 entries and 16 MiB per caller, 65536
  entries and 256 MiB in total, `maxResultBytes` 1 MiB with eviction above it), the `400` for a malformed key
  (section 2) and the bounded overshoot on Postgres (section 7).

## Slices

Each slice is one specialist pair; test-engineer writes the failing tests first, ts-engineer makes them pass, and
code-reviewer reviews against this record and the cited draft lines.

- L1 (PR-4a). The seam and `memoryLedger`. Tests first: the contract suite in `packages/core/src/contract/ledger.ts`
  (every claim answer, single-flight under concurrent claims, lapse at `leaseUntil`, expiry at `retainUntil`,
  holder-only accept and release, kinds kept apart, each cap and its reservation, `full` discarding nothing, `charge`
  at and past its bound and per window) run against `memoryLedger`. Files: `types.ts`, a new `ledger.ts`,
  `contract/`, `index.ts`. No fenced file.
- L2 (PR-4b). The store-sql ledger. Tests first: the same suite over SQLite, Postgres (rootless podman) and D1, the
  schema step from a version 1 database, and racing claims on Postgres within the stated overshoot. Files:
  `packages/store-sql/src/{schema,store,dialect,sqlite,postgres,d1}.ts`. After L1.
- L3 (PR-6), built 2026-12-03. Honoring over HTTP. Tests first, through Hono on the real runner: a repeat replays status, fields and body
  for a plain action and an HTTP verb; `409` while the first runs; `422` on a changed body or content type; the
  anonymous principal, `GET`, `/mcp` and `core.invoke` ignore the key; a malformed key is `400`; a verb error, a
  status of `400` or more, a trap and a `504` release; a revoked caller is refused, not replayed; a full ledger is
  `503` with "nothing ran"; options validation; `REC/IDEM-01` passes. Files: `invoke.ts` (entry and answer),
  `core.ts` (option), the conformance expected list. Fenced: `invoke.ts` waits for PR B (session 76f106bc) to merge;
  test-engineer may write the tests on a branch from main before that.
- L4, built 2026-12-03. Docs (docs-keeper): the core README (the option, where the key is honored and ignored, the `504` rule, shared
  ledgers across instances), the store-sql README, this record to Accepted, the amendment notes on ADR 0009, 0022 and
  0023.

## Amendment, 2026-12-03

The L3 build (#265) and the sweep rule of #368. Where the sections above differ, this section is what the code does.

- Section 1: `accept` and `release` take `now` after the holder, as `RequestLedger` in `types.ts` has them; the sketch above
  left it out.
- Section 1, `accept` takes `caps` after `retainUntil` (#447), the same caps its `claim` carries, so the
  total byte cap is judged at `accept`.
- Section 3, a done entry without a result. A `done` answer whose `result` is absent is a store fault: the core answers
  `503` `unavailable` and the verb does not run. Running it would repeat a verb on a store that has lost what it
  promised to keep.
- Section 3 and 4, a claim that lands late. When the request deadline ends the `claim` call, the store may still record
  the claim afterwards. The core calls `release` for its holder. When that answers `false`, the claim has not landed yet:
  the core waits for the pending `claim` call to settle and calls `release` once more. Both calls and the wait sit inside
  the one 5 s bound of section 4. Without this the key would answer `409` until the lease (the request deadline plus
  `MAX_WALL_MS` plus 60 s) lapsed.
- Section 5, `maxResultBytes`. A result above it is released, not accepted (the amended bullet). The contract has no way to
  remove a done entry, and an `accept` with no result would leave a done entry that replays nothing.
- Section 9, options. Beyond the four methods, `sweep`, if present, must be a function. `retentionMs` and `maxResultBytes`
  must be safe integers in their ranges. `caps` must be a plain object or have a `null` prototype, each given member
  must be a positive safe integer, and a name other than the four caps throws, inherited names included. Each
  `TypeError` names the member.
- The sweep (#368). The ledger's `sweep` is optional and the store never calls it on its own. A core with `idempotency`
  set starts `ledger.sweep(now, 1000, { signal })` from a keyed request that has passed the key's syntax check, at most
  once per 60 s for that core (the time is kept per core, not per ledger or per request). The call is not awaited, runs
  under a 5 s signal, and its rejection or throw is ignored, so a sweep never changes an answer. Instances sharing a ledger
  each sweep on their own clock. On Cloudflare Workers nothing keeps the sweep alive after the response, so a Worker host
  also sweeps on a schedule (a Cron Trigger); store-sql's README says so.
- The request-header deny list (ADR 0011 section 2) gains `idempotency-key`, added by restact-js and not by the draft.
  `createCore` throws when `httpVerbs.requestHeaders` lists it, and a stored verb that declares it in `request_headers`
  answers `501`, as for any other denied name. The core owns the header.
- Section 8. `REC/IDEM-01` is an expected pass of the conformance run (ADR 0008).
- Slices L3 and L4 are built. The amendment notes this record lists are on ADR 0009 section 6, ADR 0022 section 5 and ADR
  0023 section 5.

## Amendment, 2026-12-04

The D1 row limit (#369). D1 refuses a row over 2,000,000 bytes, and a done entry holds its result in one row, so a
`maxResultBytes` near that size made `accept` fail and left the key held until the lease ended.

- Section 1: `RequestLedger` gains an optional `maxResultBytes`, the largest result one entry can store, counted as the
  option counts it: the body plus the headers as JSON text in UTF-8, escapes included, as a store keeps them. A test pins this with a content type of escaped quotes that an HTTP verb may send.
- Section 9: `createCore` refuses a ledger `maxResultBytes` that is not a positive safe integer, and an
  `idempotency.maxResultBytes` above it, the default of 1 MiB included. Each `TypeError` names the member.
- Section 7: a store-sql `Driver` may set `maxRowBytes`. The ledger's `maxResultBytes` is then 131,072 bytes less,
  which covers the rest of the row: the scope, holder and fingerprint, the fixed-size columns and the owner. The D1
  driver sets 2,000,000, so its ledger stores results up to 1,868,928 bytes. A test stores a result of that size with a
  content type of escaped quotes and a 120 KiB owner and measures the row under 2,000,000 bytes. SQLite and Postgres
  set no limit.
- The owner is the caller's subject, which has no length cap. On D1 a subject longer than about 120 KiB can make its
  own results too large to store, which holds that caller's key until the lease ends; no other caller is affected.
- `requestLedgerContract` checks that a ledger which sets `maxResultBytes` stores a result of that size.

## Amendment, 2026-12-23 (#826)

Section 4: a plain action whose answer a site check refuses, or where the check fails or is late, releases its claim, and a replay is not judged ([ADR 0049](0049-site-checks.md) section 13).

## Amendment, 2026-12-26 (#689)

An HTTP verb may declare query parameters ([ADR 0011](0011-http-verbs.md), amendment of the same date), so two requests
with one key, content type and input can ask for different things. Section 2's fingerprint now also frames the decoded
name and value of each declared parameter the request carries, in the order sent. One key with a changed value, a changed
order or an added or removed declared parameter is `422`, as a changed body is. The draft allows it: a server MAY treat
a repeat whose payload differs as `422` `invalid-input`.

With no declared parameter in the request the fingerprint is byte for byte what it was, so a claim held or a result
stored across the upgrade still matches. A parameter that `*` drops is not framed: the verb cannot read it, so it cannot
change the result, and a tracking parameter added on a retry still replays. The ledger's interface and the stores are
unchanged.
