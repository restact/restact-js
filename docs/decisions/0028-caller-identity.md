# 0028. Caller identity and setSubject

[Decision records](README.md) · [Caller identity](../../packages/core/README.md#caller-identity)

Status: Accepted by Nathan, 2026-11-29, for #100 and #338. It encodes Nathan's rulings D1 to D4 of 2026-11-29 (comments on #100
and #338). It depends on #162 (a well-formed `sub`, ADR 0005 and ADR 0006 amendments).

References: restact/restact#150, #152, #156 and #160 (merged; the identity text, `set-subject` and the test values),
restact/restact#162 (hook input and event payloads, out of scope), restact/restactd#1495 and #1576 (the host side and
the runner imports).

Draft citations: "l." is draft-byrd-restact-protocol-00.md and "O l." is draft-byrd-restact-objects-00.md, both at
restact/restact a417865. Code references are to main at 7be66fa.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: with `runsAsOwner` on, a frame that runs as its
owner computes the identifier over the owner's subject, and the pairwise cache key carries the frame's principal (ADR
0038 section 5). The notes that every frame runs as the caller hold only with the option off.

## Context

What the draft requires:

- A server MAY give a verb a read-only view of its runs-as-caller principal through the `identity` interface, token
  `caller-identity`: `subject`, `subject-kind`, `is-anonymous`, `roles`, `scopes`, `groups` (token
  `caller-groups`) and `claim` (l.1259-1282). A server that advertises `caller-identity` MUST advertise
  `identity-subject-kind` (l.1271-1272). The interface is ambient and needs no grant (l.1283-1286).
- A server MUST NOT give a verb the real subject, or a claim other than those the operator lists, unless its operator
  configured it to disclose the real identity. A server so configured MUST advertise `identity-real`, and one that is
  not MUST NOT (l.1288-1299). Without disclosure, `subject()` is the pairwise subject, `subject-kind()` is
  `pairwise`, and `claim()` is none except for listed names; the list never holds `sub` (l.1301-1311).
- The pairwise subject is a keyed pseudorandom function of the frame's runs-as-caller subject and its verb's owner,
  under a key only the server holds. It is the same across requests, nodes and restarts, differs between owners, is
  at most 64 characters of `[A-Za-z0-9_-]`, and is never a subject for policy (l.1313-1341). The SHOULD construction
  is HMAC-SHA-256 over `0x00` or `0x01`, the owner subject's length in UTF-8 octets as four octets most significant
  first, the owner subject in UTF-8 and the caller's subject in UTF-8, given as 43 characters of unpadded base64url
  (l.1322-1329). The appendix gives four test values under the key `00` to `1f` (l.2606-2643).
- Each frame reads the identifier for its own verb's owner, so two owners in one tree read different identifiers
  (l.1343-1348). The server MUST NOT reveal the key and MUST NOT replace it except by an operator's act (l.1331-1334).
- The frame originator (`identity-invoker`) and the delegation actor (`identity-actor`) are separately tokened and
  not ambient (l.1369-1380). A component that imports a separately tokened method the server does not implement is
  refused `403` `disallowed-import` at upload (l.1227-1235, l.1251-1255).
- `set-subject(name)` and `set-subject-at(path, name)`, token `object-set-subject`, write the real subject of the
  runs-as-caller principal as a property value, authorized, refused and committed exactly as a `set` or `set-at` of
  that property with a string. A `function` verb gets `forbidden-side-effect`; the anonymous principal fails
  `forbidden` where the call would otherwise succeed. A server MAY require consent, decided after the refusals that
  depend on no stored state and before any check against stored state. A call needs no consent when every frame from
  the outermost down runs as its own verb's owner; otherwise it needs `identity:disclose` in the principal's scopes
  and no delegation actor (O l.569-607). `object-set-subject` implies `object-data-access` (O l.842-843). The read
  tier refuses both functions `forbidden` (O l.847-862). The token is required only of a server that advertises
  `prop-matchers` (l.1355-1361), which restact-js does not.

What main does:

- No `identity` import is supplied. Every call reaches the runner's stand-in (`pluginStandIns`, `load.ts`), and
  `pluginFunctions` already names `subjectKind`, `setSubject` and `setSubjectAt`. The pinned `js_runner.wasm`
  (restactd nightly-20261123) imports `identity.subject-kind`, `object.set-subject` and `object.set-subject-at`; no
  pin bump is needed.
- `RESULT_TYPED` (`packages/runner/src/runner.ts`) lists the object writes and lacks `object.setSubject` and
  `object.setSubjectAt`, whose WIT type is a `result`. They are never supplied today, so the gap does not show.
- `objectImport` (`objectImport.ts`) answers `setSubject` and `setSubjectAt` `forbidden` under the read tier and
  leaves them unsupplied under `full`, where the runner answers `unsupported-feature`.
- `validated` (`verbs.ts`) refuses a component that imports `rest-act:plugin/identity` (not in `ALLOWED`) and one
  that imports `set-subject` or `set-subject-at` (not in `IMPLEMENTED`).
- ADR 0010 section 7 and ADR 0025 section 3 list no `identity` interface for any verb.
- ADR 0006 keeps one frozen copy of the principal, which policy and "the `identity` imports" read. `runVerb`
  (`invoke.ts`) passes that copy, `p`, to every frame of a tree; restact-js has no runs-as-owner, so every frame runs
  as the caller.
- `validPrincipal` (`core.ts`) accepts any non-empty string as `sub`. A lone surrogate encodes to U+FFFD under
  `TextEncoder`, so two distinct subjects would share one pairwise identifier. #162 (PR-1) refuses such a `sub`.

The rulings (Nathan, 2026-11-29):

- D1: the key is a required option when pairwise subjects are in use, at least 32 bytes, never generated; with
  `discloseRealIdentity: true` it is optional.
- D2: `caller-identity` is off unless identity is configured; the real identity only through
  `discloseRealIdentity: true`, which advertises `identity-real`.
- D3: claims come from an operator allowlist, empty by default; `sub` is refused when the core is built.
- D4: `setSubject` and `setSubjectAt` are supplied only while identity is configured. In pairwise mode they need
  consent: every frame owns its verb, or the caller holds the scope `identity:disclose` and the full-authority mark of
  ADR 0027; otherwise `forbidden`.
- #100 and #338 ship in one PR, after this record and #162.

## Decision

### 1. The `identity` option

`CoreOptions` gains one member (illustrative, not the implementation):

    identity?: {
      pairwiseKey?: Uint8Array;        // at least 32 bytes; required unless discloseRealIdentity is true
      discloseRealIdentity?: boolean;  // default false
      claims?: readonly string[];      // claim names verbs may read in pairwise mode; default none
    };

- Absent `identity`: nothing changes. No identity token is advertised, every `identity` call reaches the runner's
  stand-in, and `setSubject` stays as on main.
- `createCore` throws a `TypeError`, naming the member, for: an `identity` that is not a plain object; an unknown
  key; a `pairwiseKey` that is not a `Uint8Array` (matched by tag, as `isU8` does, so another realm's array is
  accepted) or is shorter than 32 bytes; a missing `pairwiseKey` when `discloseRealIdentity` is not `true`; a
  `discloseRealIdentity` that is not a boolean; a `claims` that is not an array of non-empty, distinct strings, or that
  holds an own accessor element (amended 2026-11-30: the copy is what is checked and kept, so this refusal is a courtesy
  to the host and not the defence); a `claims` that holds `"sub"` (D3) or `"act"` (never in a principal's claims, ADR
  0006 amendment of 2026-11-23);
  and a non-empty `claims` beside `discloseRealIdentity: true`, where every claim is given and the list would limit
  nothing.
- No key is ever generated (D1). Identifiers must survive restarts and match across nodes (l.1331-1334), and a key
  made at start would change every one of them on the next start.
- `createCore` copies the key bytes, so a later change to the host's buffer changes nothing, and imports the copy
  once with `crypto.subtle.importKey("raw", copy, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])`: a
  non-extractable key whose bytes no later code can read back. `createCore` stays synchronous, so the import is a
  promise held by the core and awaited by the first frame that needs a pairwise subject. The core overwrites its own
  copy of the bytes once the import settles. A missing `crypto.subtle` is a `TypeError` at construction; a rejected
  import is a host fault, and every frame that needs a pairwise subject answers `500` `internal` with nothing run.
- A `pairwiseKey` given beside `discloseRealIdentity: true` is validated and imported but unused, so turning
  disclosure off later needs no new configuration. The key is required only when pairwise subjects are in use, so with
  `discloseRealIdentity: true` it is optional (Nathan, 2026-11-29).
- A host that replaces the key changes every identifier its verbs read (l.1331-1334). The core README says so, and that
  instances sharing a store must share the key, as they share `etagKey`.

### 2. Features and discovery

While `identity` is configured:

- `caller-identity`, `identity-subject-kind` and `caller-groups` are advertised.
- `identity-real` is advertised exactly when `discloseRealIdentity` is `true` (l.1293-1294).
- `object-set-subject` is advertised exactly when the host grants `object` at `full` (ADR 0025 section 2), which
  is when `object-data-access` is advertised (O l.842-843).
- `identity-invoker`, `identity-actor` and `sealed-subjects` are never advertised.

`effectiveGrants` (`grants.ts`) gains `identity: "full" | "none"`. A script verb gets `full` while identity is
configured; a component gets `full` while identity is configured and its stored `imports` lists
`rest-act:plugin/identity`. There is no `identity=deny` grant flag: the interface is ambient (l.1283-1286), and
withholding it would tell a verb nothing it cannot learn by calling. `interfaces` lists `rest-act:plugin/identity`
for every verb whose `identity` is `full`, so discovery and `meta` show it from the same predicate that supplies it.
This amends ADR 0010 section 7 ("`identity` ... none is listed") and ADR 0025 section 3.

### 3. The pairwise subject

`pairwiseSubject(key, owner, sub)` in a new `packages/core/src/identity.ts` (illustrative):

- `ownerOctets` is `new TextEncoder().encode(owner)` when `owner` is a string, and empty when it is `null` (the
  anonymous identity, l.1315-1316).
- The message is one octet (`0x00` for a `null` owner, `0x01` otherwise), then `ownerOctets.length` as a 32-bit
  unsigned integer, most significant octet first, then `ownerOctets`, then `new TextEncoder().encode(sub)`. The length
  counts UTF-8 octets, never `owner.length`; the fourth appendix case (U+00E9, two octets) fails otherwise.
- The result is `crypto.subtle.sign("HMAC", key, message)`, 32 octets, in unpadded base64url: 43 characters of
  `[A-Za-z0-9_-]` (l.1326-1327, l.1337-1338).
- An owner subject longer than 2^32 - 1 octets cannot occur: ADR 0005 bounds every stored string far below it.
- It needs well-formed text. `TextEncoder` turns a lone surrogate into U+FFFD, so an ill-formed `sub` would share
  an identifier with the subject that holds U+FFFD there, against l.1335-1336. #162 refuses such a `sub` in
  `validPrincipal`, which every principal passes through. An ill-formed or non-string, non-null `owner` on a stored
  record is a record this core did not write: the frame answers `500` `internal` and nothing runs, as for malformed
  declarations (ADR 0025 section 7).
- The four appendix values (l.2615-2638) are its unit test. restactd's `pairwise_matches_the_drafts_published_values`
  (`host/src/tests/identity_key_tests.rs`) uses the same values.

### 4. The frame's view

ADR 0006's frozen principal stays the one copy policy reads, with the real subject. Each frame also gets its own frozen
view, which the `identity` import reads and nothing else:

    view = Object.freeze({
      subject: string | undefined,   // pairwise for the frame's verb owner, or the real sub when disclosing
      kind: "pairwise" | "real",
      anonymous: boolean,
      roles, scopes, groups,          // the frozen arrays of the principal
      claims: ReadonlyMap<string, string>,  // listed names only in pairwise mode; every claim when disclosing
    });

- `runVerb` builds the view for a frame whose `identity` grant is `full`, after `admit` and before the frame's
  deadline is measured, so a refused frame pays no HMAC and the computation counts against the tree, not the frame.
- The pairwise subject is computed from `p.sub` and the frame record's `owner`. A per-tree cache, keyed by owner
  (a string, or a distinct key for `null`), is carried down the tree beside `Place`, so every frame of one owner
  reuses one computation and each composed frame of another owner gets its own identifier (l.1343-1345).
- Every frame runs as the caller in restact-js (no runs-as-owner, ADR 0010 section 7), so `p.sub` is the frame's
  runs-as-caller subject in every frame. A future runs-as-owner would compute over the owner's subject (l.1345-1346).
- For the anonymous principal no HMAC runs: `subject` is none, `anonymous` is true, and `kind` is the server's
  setting (l.1269-1270).
- In pairwise mode the view never holds the real subject. A fault in the import cannot hand a verb what the view does
  not hold. `setSubject` reads the real subject from `p`, which `objectImport` already receives.
- The view is computed before the runner call because the in-process runner requires synchronous imports
  (`Call.dispatch` fails a returned promise as `host-error`), and WebCrypto's `sign` is asynchronous. The import
  then answers from the view on every driver.

The import (supplied as `imports.identity` beside `object` and `compose`):

- `subject()`: `view.subject`, none when `undefined`.
- `subjectKind()`: `"pairwise"` or `"real"`, the WIT `subject-form` enum as jco gives it.
- `isAnonymous()`: `view.anonymous`.
- `roles()`, `scopes()`, `groups()`: a fresh array of the principal's values on each call.
- `claim(name)`: none for a `name` that is not a string; otherwise `view.claims.get(name)`. A `Map` reads no
  prototype (ADR 0006).
- `invoker` and `actor` stay unsupplied, as #100 states. A call reaches the runner's stand-in and ends the invocation
  `501` `unsupported-feature`, the answer ADR 0013 section 1 gives every unsupplied function without a result type.
- None of these functions has a `result` type, so none enters `RESULT_TYPED`.

This changes ADR 0006, whose text says the `identity` imports read the frozen copy: they read the frame's view, which
is derived from that copy and frozen in turn. docs-keeper records the amendment.

### 5. Claims (D3)

- Pairwise mode: `view.claims` holds only the names in `identity.claims` that the principal carries. The default list
  is empty, so `claim()` answers none for every name (l.1304-1305).
- Disclosure mode: `view.claims` is the principal's `claims` map, which never holds `act` (ADR 0006 amendment).
- `sub` is refused in the list at construction (section 1), so a host cannot hand the real subject through `claim()`.
  The core cannot judge whether another name identifies the caller (`email`, `name`); the README says that listing
  one discloses it to every verb author.

### 6. Disclosure (D2)

`discloseRealIdentity: true` gives `subject()` the real `sub`, `subjectKind()` `"real"`, every claim, and
advertises `identity-real`. It is the server's setting as a whole (l.1292-1293); there is no per-verb or per-owner
disclosure. It is a named opt-in in the option, never a default, so the untrusted-verb posture is the default.

### 7. Components

`validated` (`verbs.ts`) changes only while identity is configured:

- `rest-act:plugin/identity` joins `ALLOWED`, and `IMPLEMENTED` gains it with `subject`, `subject-kind`,
  `is-anonymous`, `roles`, `scopes`, `groups` and `claim`. A component that imports `invoker` or `actor` is refused
  `403` `disallowed-import` naming the method, since this core does not implement them (l.1227-1235).
- `set-subject` and `set-subject-at` join `IMPLEMENTED` for `object` only while `object-set-subject` is
  advertised. Under the read tier they stay in `OUTSIDE_TIER` and are refused there (O l.850-853).
- Without identity configured, a component importing `identity` or either function stays refused, as on main.
- A component stored while identity was configured and run after it was removed gets `identity: "none"`: its calls
  reach the runner's stand-in, as any unsupplied import does (ADR 0025 section 7 for stored records).

The wasm driver passes `imports.identity` to the component as it passes `object` (ADR 0015 section 4). Slice 3 checks
that the pinned wasm runtime build (`vendor/wasm-runner.pin.json`) routes it.

### 8. setSubject and setSubjectAt (#338, D4)

Supplied under the `full` object grant only, and only while identity is configured. Under `read` they stay
`forbidden` (O l.854-859). Under `full` without identity they stay unsupplied and answer `unsupported-feature`.

Order of checks for one call (O l.578-585, ADR 0013 section 6):

1. A withheld `object` grant: `forbidden`.
2. A `function` verb: `forbidden-side-effect`.
3. Consent, in pairwise mode only, and only for a principal with a subject (O l.594): `forbidden` unless the frame's
   `ownChain` is true, or `p.scopes` includes `identity:disclose` and the principal carries ADR 0027's full-authority
   mark. Nothing is read and nothing is written.
4. The `set` (`setSubject`) or `setAt` (`setSubjectAt`) pipeline of ADR 0013 section 6 and ADR 0027, with the
   value `text(p.sub)`: the name and path checks, the reserved namespaces and `shared` scope for `setSubjectAt`,
   authority, the non-reader answers, `final`, the ancestor-creation guard, the size cap, and buffering until the frame
   commits (ADR 0013 section 7, H§http-commit for an HTTP verb).
5. For the anonymous principal, at the point the write would succeed: `forbidden`, nothing written (O l.580-582).
   Its value-dependent checks (the size cap and the owner quota) do not run, since there is no value. On a configured
   provider an anonymous write is refused earlier, as a `set` is.

Consent:

- `ownChain` is one boolean carried down the tree in `runVerb`: at the root, `p.sub !== null && p.sub === rec.owner`;
  at a child, the parent's `ownChain` and `p.sub === childRec.owner`. Since every frame runs as the caller, a frame
  runs as its own verb's owner exactly when the caller owns the verb (O l.586-590).
- restact-js advertises no `delegated-tokens`, refuses a bearer whose `aud` holds `restact-delegated`, and drops
  `act` (ADR 0006), so no frame carries a delegation actor (O l.590-593).
- A delegated (`act`) credential has no full-authority mark, so its `identity:disclose` scope never gives consent. Consent
  by owning every verb in the chain does not depend on the mark (Nathan, 2026-11-29).
- Disclosure mode requires no consent: the verb already reads the real subject from `subject()`.
- The core README documents the consent rule, as O l.594 requires of a server that has one.

`RESULT_TYPED` (`runner.ts`) gains `object.setSubject` and `object.setSubjectAt`, so a returned value is wrapped as
`ok` and an embedder value shaped as `{tag: "err"}` is never read as a forged error. The `load.ts` comment that names
the result-typed functions gains both. The pool's import table (ADR 0023 slice 2, `dispatch.ts`, session 76f106bc)
carries `identity.*` (no result, `subjectKind` an enum) and both functions (result types); if PR B does not cover
every name in `pluginFunctions`, slice 4 adds the rows after PR B merges.

### 9. Where the changes land

- `@restact/core`: new `identity.ts` (option check, key import, derivation, view); `core.ts` (option, tokens);
  `types.ts` (`CoreOptions.identity`); `grants.ts` (`identity` grant, `interfaces`); `invoke.ts` (view, cache,
  `ownChain`; after PR B in the single-writer queue); `objectImport.ts` (the two functions); `verbs.ts` (component
  imports); the conformance harness and expected list; READMEs.
- `@restact/runner`: two `RESULT_TYPED` entries and the `load.ts` comment. No runner bytes change.
- Records: amendments to ADR 0006 (the frame view), ADR 0010 section 7 and ADR 0025 section 3 (the listing), ADR 0013
  section 1 (the two functions) and ADR 0015 (component imports), written by docs-keeper.

## Threat model

An attacker controls a verb's code, any object value, and every part of a request. The caller's authority is the bound.

- A verb reads the caller's pairwise subject for the verb's owner. It links nothing across owners: two owners'
  identifiers differ, and without the key no one can map one to the other or confirm a guessed subject (l.1317-1321).
- The key never reaches a verb, a response, a log or an error. It is a non-extractable `CryptoKey` after
  construction, and the core holds no copy of its bytes. A verb holds no handle to it.
- A verb reads roles, scopes, groups and listed claims, which are policy inputs the caller already presents; the real
  subject and unlisted claims stay out of the view in pairwise mode.
- A request cannot choose the subject. Only the provider sets `sub`, and `core.invoke` takes it from host code. A
  request cannot choose the owner: it is the stored verb record's.
- An owner who controls two verbs reads one identifier for a caller in both, as l.1335-1336 intends. An owner who also
  reads a property a `setSubject` wrote holds both forms; sealing is not offered, and O l.1291-1301 says what sealing
  would and would not protect. Consent limits that write to callers who own every verb in the chain or who granted
  `identity:disclose`.
- `setSubject` writes only where a `set` of that property with a string is authorized for the caller, so it gives no
  write authority the caller lacks. Consent is decided before any stored state is read, so a refused call learns
  nothing of the object or its policy. The value is the caller's own subject, never a value the verb supplies.
- An object value cannot reach the derivation. The owner comes from the verb record, and an ill-formed or malformed
  owner fails closed with `500`.
- A lone surrogate in `sub` would collide with U+FFFD; #162 refuses it before any frame runs.
- A pairwise subject written to `$owner` or named in a policy admits no one (l.1339-1341): matchers compare real
  subjects, and the core writes `$owner` only from `p.sub`.
- Timing: the HMAC runs once per owner per tree, outside the frame's deadline and before the runner call, and depends
  on no stored state beyond the record already read.

No attacker gains more than the caller's own authority. The identity view grants nothing, and `setSubject` is a
`set` under the same gates.

## Runtimes

- Node, pool: the view is built on the main thread in `runVerb`; imports cross the pool bridge as object imports do.
- Node, in process (`createRunner`): the view makes every identity call synchronous, which this runner requires.
- Deno and Bun: the in-process runner and the pool where worker threads exist, as Node.
- Cloudflare Workers (`workerd`), in process: as Node in process. The Dynamic Workers executor (ADR 0026) serves imports
  from the front, so the view and `setSubject` run there; the W5 FrameBridge (session 5c2f66a2) carries `identity` and
  the two object functions, and that session is asked before slice 2 starts.
- WebCrypto HMAC-SHA-256 and `TextEncoder` exist on every runtime of ADR 0003. No dependency is added.

## Alternatives considered

- A key generated per process (D1 b): identifiers change on every restart, against l.1331-1334.
- The key derived from `etagKey` (D1 c): one secret for two purposes, and rotating the entity-tag key would change
  every identifier.
- A key generated once and persisted in the store, as restactd does (`identity.rs` `for_store`): it puts a secret in
  stores hosts back up and share, needs a secrets record every store implements, and D1 rules out a generated key.
- Computing the HMAC inside the import: WebCrypto is asynchronous and the in-process runner needs synchronous imports.
  A synchronous HMAC needs `node:crypto` (Node only) or SHA-256 written here or taken as a dependency.
- Computing every owner's identifier at the root: most trees reach one owner, and the root does not know its children.
- Writing the pairwise values into ADR 0006's frozen principal: policy and `setSubject` need the real subject.
- `invoker` and `actor` supplied as functions that return none: a closer reading of l.1373 for an ungranted invoker,
  but #100 keeps both unsupplied and the conformance checks skip on the unadvertised tokens.
- `setSubject` with no consent (D4 a): on a pairwise server any verb could write, then read back, the real subject of
  every caller.
- `setSubject` deferred until `prop-matchers` (D4 c): #338 stays open and data-plane audit fields keep no subject.
- No claims ever (D3 b): simpler, but tenant-style claims become unreachable.
- `caller-identity` on by default with a required key (D2 b): every existing `createCore` call would throw.
- An `identity=deny` grant flag: the interface is ambient (l.1283-1286), so a withholding grant adds a deploy parameter
  and no protection.

## Consequences

- A host that wants verbs to read identity configures `identity` and keeps one more secret, backed up and shared by
  every instance on a store. Losing or replacing it changes every identifier, and data verbs keyed on the old ones no
  longer matches.
- Verbs read no subject by default; existing hosts see no change.
- Each frame with identity costs one cached HMAC per owner per tree. The first such frame awaits the key import once.
- A verb that names its caller in pairwise mode needs the caller to own the chain or to hold `identity:disclose`, or
  gets `forbidden`.
- A component built against the new runner that imports `identity` deploys only where identity is configured.
- The conformance run starts `IDENT/SUBJECT-KIND`, `IDENT/PAIRWISE`, `IDENT/CLAIM-SUB`, `IDENT/GROUPS` and
  `IDENT/REQUIRES-REAL`; `IDENT/INVOKER` and `IDENT/INVOKER-PAIRWISE` may still skip on `identity-invoker`.
- `invoke.ts` stays a single-writer file: slices 2 and 4 wait for PR B.

## Open questions

Spec questions bearing on this record (plan section 6). Each is filed in restact/restact; none is worked around here:

- SQ1 (#162, filed as restact/restact#228): l.1481-1534 does not say that a subject holds no U+0000 and is well-formed Unicode text. The pairwise
  derivation depends on it (section 3). Proposed text for §authentication: "A subject holds no U+0000 and is
  well-formed Unicode text."

No other spec question was found for #100 or #338.

No local question remains open. The rulings of 2026-11-29 on D1 (the key is optional with disclosure) and on D4
(consent by scope needs the full-authority mark) are in sections 1 and 8.

## Slices

Each slice starts with test-engineer writing failing tests, then ts-engineer, then code-reviewer. Every brief carries the
safety block of plan section 8, the fences of plan section 3, and "never rebuild or swap `js_runner.wasm`; `gen/` is
rebuilt only by `scripts/ensure-gen.ts`". Prerequisites for all: this record accepted, and #162 (PR-1) merged.

Slice 1, derivation and option (no fenced file):

- test-engineer: the four appendix values (l.2615-2638) through `pairwiseSubject`; a `null` owner; an owner whose UTF-8
  length differs from `.length`; 43 characters of `[A-Za-z0-9_-]`; every `TypeError` of section 1 (short key, missing
  key, `claims` with `sub`, `act`, duplicates, claims beside disclosure, unknown key, cross-realm `Uint8Array`
  accepted); a mutated host buffer after `createCore` changes nothing; the key is not extractable.
- ts-engineer: `identity.ts`, the option in `core.ts` and `types.ts`.

Slice 2, frame view, import and discovery (after PR B; `invoke.ts`):

- test-engineer: `subject`, `subjectKind`, `isAnonymous`, `roles`, `scopes`, `groups`, `claim` in both modes, over HTTP
  and `core.invoke`, on the pool and in process; a composed tree with two owners reads two identifiers and one owner
  reads one; anonymous; claims allowlist; `invoker` and `actor` end the invocation `501`; tokens in each configuration
  (absent, pairwise, disclosure, with and without `full` object grant); `interfaces` lists `identity` for scripts and
  importing components only while configured; a scan that no response, log or problem detail carries the key bytes or
  the real subject in pairwise mode; a malformed stored `owner` answers `500`.
- ts-engineer: `invoke.ts` (view, per-tree cache), `grants.ts`, `core.ts` tokens.

Slice 3, components (`verbs.ts`):

- test-engineer: a component importing `identity` accepted only while configured; one importing `invoker` or `actor`
  refused `403` `disallowed-import` naming the method; `set-subject` accepted only with `object-set-subject` and
  refused under the read tier; the wasm driver routes `imports.identity` (both answers from a component).
- ts-engineer: `ALLOWED`, `IMPLEMENTED`, the driver routing check.

Slice 4, setSubject and setSubjectAt (after slice 2; `objectImport.ts`, `invoke.ts` consent flag, `runner.ts`):

- test-engineer: the order of section 8 (withheld grant, function verb, consent before any store read, then each
  `set`/`setAt` refusal); consent by own chain at depth 0 and 2, broken by a child of another owner, by scope, and
  not needed in disclosure mode; anonymous `forbidden` with nothing written; the stored value is the real `sub` as
  `text`; buffered until commit and dropped on failure; read tier `forbidden`; `full` without identity
  `unsupported-feature`; an embedder `{tag: "err"}` return is data on both drivers; `object-set-subject` advertised
  exactly with identity and `full`.
- ts-engineer: `objectImport.ts`, `ownChain` in `invoke.ts`, `RESULT_TYPED` and the `load.ts` comment; the pool
  table rows if PR B lacks them.

Slice 5, conformance and records:

- test-engineer: the conformance run with identity configured in the harness; each `IDENT/*` outcome recorded; a
  failure is fixed or becomes an expected-red entry with an issue.
- docs-keeper: the amendments of section 9, the core README (option, key handling, consent rule, the claims caveat),
  CHANGELOG under Unreleased, and this record's status.
