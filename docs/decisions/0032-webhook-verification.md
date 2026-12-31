# 0032. Webhook verification

[Decision records](README.md) · [Webhook verification](../../packages/core/README.md#webhook-verification)

Status: Accepted by Nathan, 2026-11-29, for #76, with the ten rulings of 2026-12-04 in section "Rulings". It encodes
Nathan's rulings D8 and D10 of 2026-11-29 (comments on #76 and #265): the replay guard uses ADR 0029's request ledger,
and the `secret-*` deployment codes live here, not in the secrets mount of ADR 0030. It completes ADR 0011 section 12,
which fixed the scheme set, the MAC, the identity hash, the retention, the webhook account, the anonymous run and the
attenuated owner read, and left the pipeline order, the deployment invariants, the failure answers and the audit
record to this record. Where this record and section 12 differ, this record holds when accepted: the `WebhookStore` of
section 12 becomes ADR 0029's `RequestLedger`, and the MCP facet's answer follows H l.1052-1054.

Amended by ADR 0033 (2026-11-30), for #166: section 7's sentence on per-principal quotas.
Amended 2026-11-30, for #372: section 7's sentence on an instance whose clock lags by a day or more, and its note on a clock two or
more days ahead. Accepted, approved by Christopher Byrd, 2026-12-01.
Amended 2026-12-04, for #76: Christopher Byrd's rulings on the questions this record left open and on the ledger caps
that review of Q7 raised, listed under "Rulings" and written into sections 1 to 9, and clarifications from review,
listed under "Not a ruling". The caps ruling amends ADR 0029 sections 1, 5 and 7.

Amended 2026-12-05, for #537: the defaults `webhooks.caps.totalCount` 65,536 and `webhooks.caps.ownerCount` 16,384,
written into sections 1 and 6, the Threat model and Alternatives (Rulings).

Amended by [ADR 0036](0036-admission.md) (2026-12-04), for #248 (its ruling R11): section 7's sentence that the webhook
account is "the only compute account, drawing on nothing of the owner's". Admission charges a delivery's run to the verb
owner's admission webhook-account key, a key and share of its own, from after step 6 of section 5 and before step 7's
claim, so the run holds one of that account's admission calls and its bytes, none of the owner's own; its body read is
charged to its sender from before step 1.

Amended 2026-12-22, for #749 and #750: a replacement that keeps the gate and states no `http` rebuilds the kept
`produces` list from the stored `httpProduces` (ADR 0011 section 3) and refuses a server-only `produces` (section 4;
Nathan Byrd's ruling of 2026-12-22).

Amended 2026-12-22, for #783: a replacement that keeps the `http` declaration is checked as one that states `http=true`
(section 4). A component importing `request` or `response` is accepted, and `calls` naming a deployed action is `400`
`invalid-call-graph`.

Amended 2026-12-24, for #373: section 6 and the consequence on the rows a claim reads. store-sql has the index on
(`ns`, `kind`, `retain_until`) this record planned for, so its total counts can skip expired rows.

References: #76, #339, #265, restact/restactd#1940 (Q3), ADR 0011 (sections 5 and 8 to 12), ADR 0013 section 7 (the
commit), ADR 0015 section 3 (VALIDATE), ADR 0029 (request ledger), ADR 0030 (secrets mount, drafted beside this
record), ADR 0023 section 5, ADR 0025 section 7 (the 501 hold), ADR 0027 (deploy order).

Draft citations: "H l." is draft-byrd-restact-http-verbs-00.md, "P l." draft-byrd-restact-protocol-00.md and "C l."
draft-byrd-restact-connectors-00.md, all at restact/restact a417865, with `registries/webhook-schemes.md` and
`registries/feature-tokens.md` at the same commit. Code references are to main at 7be66fa; those in text the rulings of
2026-12-04 changed are to main at 85bec1c, and restactd's to its main at d1cbe64.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: step 9 runs a verb that runs as its owner as that
owner's attenuated principal, and for a verify-gated root the delivery preflight comes before the write-scope refusal
(ADR 0038 sections 7 and 8). The notes that restact-js has no `runs-as-owner` hold only with the option off.

Amended 2026-12-22, for #700, by the ruling on restact/restact#302 (Nathan Byrd, 2026-12-17): a delivery whose identity is
still in flight is `409` `request-in-flight` with `Retry-After: 1`, not `conflict`, and the code is one only the server
attests, so a verb that returns it gets `422` `invalid-input` (ADR 0009). The audit reason stays `in-flight`.

Amended 2026-12-25, for #689: section 5, a signed delivery whose URL carries a query parameter is `400`.

Amended 2026-12-26, for #689: section 4, item 1, a verify-gated verb declares no query parameter.

Amended 2026-12-27 (Nathan Byrd), for #982: sections 1, 3, 4 and 5, the key can come from the host's own lookup. For #983:
sections 3, 4 and 5, the core's own secrets are at `/secrets` and no path is a mount. See the two amendments of 2026-12-27.

## Context

The draft (H l.805-1132): a verb deployed with `verify=<scheme>` and `verify_secret=<reference>` runs only as the
root of a delivery to its own route whose HMAC the server verified with a key from the secrets mount bound to that
route, once per signed delivery, charged to its owner's webhook account. A server advertises `webhook-verification`
only beside `verb-http-handler` and `secrets-management` (H l.215-218). Deployment has seven invariants and four
`secret-*` refusals in a fixed order (H l.813-887). A delivery passes nine steps in order (H l.903-954). The replay
guard claims an identity before the run, answers a duplicate in flight `409`, a committed one `200` with
`Restact-Webhook-Replay: 1`, and releases only when the verb cannot have committed (H l.999-1044). Every other entry
is refused (H l.1046-1056). The cost goes to a bounded per-owner account (H l.1058-1088). Failures have fixed wire
answers and a closed audit vocabulary (H l.1090-1123). The registry lists the token as `reserved`: restactd has not
implemented it.

What main has: the core holds every verify-gated record `501` naming `webhook-verification` (`invoke.ts`,
`verifyGated` in `grants.ts`, ADR 0025 section 7) and refuses `verify` and `verify_secret` at deploy as
unrecognized parameters. `signature-invalid` is already in `settle`'s server-only set (ADR 0011 section 10).
`policy.ts` has no attenuated evaluation. No secrets mount exists until ADR 0030 lands (#339).

A webhook sender, a request, a verb, a verb's deployer and every object value are untrusted; so is a stored record in a
shared store. Host code, its options, the secrets backend and the ledger it passes are trusted.

## Decision

A host that turns it on (illustrative):

```ts
createCore({
  // ...
  httpVerbs: {},
  secrets: { backend }, // ADR 0030
  webhooks: { ledger: store.ledger }, // durable; account and maxBytes take their defaults
});
```

### 1. The option and the token

`createCore({ webhooks: { ledger, maxBytes?, deliveriesPerDay?, caps?, audit? } })`. The core advertises
`webhook-verification` exactly when `webhooks` is set. `createCore` throws a `TypeError` naming the cause when
`webhooks` is set and `httpVerbs` is absent, `secrets` (ADR 0030) is absent, or `ledger.durable` is not
`true` (H l.1017-1020: kept across a restart). A misconfiguration is refused at construction, never turned into a
silent absence of the token.

- `maxBytes`: the content the server verifies, default and ceiling `MAX_INPUT` (12 MiB, the reference default,
  H l.1270).
- `deliveriesPerDay`: the webhook account's bound, default 65536 (ADR 0011 section 12, H l.1272-1276); an integer
  from 1.
- `caps`: the replay guard's bounds on live ledger entries (section 6): the four members of ADR 0029's `LedgerCaps`,
  checked as ADR 0029's amendment of 2026-12-03 checks `idempotency.caps`: a plain object or one with a `null`
  prototype, each given member a positive safe integer, a member not given at its default, and any other name refused,
  inherited names included, each by a `TypeError` naming the member. The members and checks mirror ADR 0029's so that
  one shape serves both options. `totalCount` is sized to a claim's cost and `ownerCount` to a quarter of it (Rulings,
  2026-12-05): in total, `totalCount` 65,536; per owner, `ownerCount` 16,384. The per-owner default is from section 6's
  arithmetic and slice V3 builds it. `ownerBytes` and `totalBytes` keep ADR 0029's 16 MiB and 256 MiB
  and bound nothing a delivery holds, since a webhook entry reserves and keeps no bytes; they stay for that one shape.
  The two options never meet: a delivery counts only webhook entries against `webhooks.caps`, and a keyed request only
  keyed entries against `idempotency.caps` (ADR 0029 section 1 as amended).
- `audit`: section 9.

Without `webhooks`, main's behaviour stands: every verify-gated record is `501` and the two parameters are
unrecognized (H l.219-237).

### 2. Schemes and the MAC

One pure module, `packages/core/src/webhook.ts`, holds the four registered schemes (`github`, `stripe`, `slack`,
`standard-webhooks`, H l.956-996). Each is a table entry: the fields it names, a parser from field values to a
timestamp (or none) and candidate signatures as decoded bytes, and a builder of the signed content from the parsed
values and the content as received. `service.httpVerbs.webhookSchemes` lists the four, sorted (H l.768-769).

- A timestamp is 1 to 19 ASCII digits, compared with the clock as a `BigInt` so no digit string overflows; the
  tolerance is 300 seconds each way (H l.919-920).
- A field the scheme names that holds a byte other than visible ASCII, space or tab is `malformed-header`, in all four
  schemes. The registry's row states it for `github` and `slack`; restactd applies it to every scheme, and so does
  restact-js, so a delivery verifies on both servers or on neither. A registry change that states it for all four
  schemes is proposed separately. NUL, CR and LF cannot appear in a Fetch `Headers` value, so they never arrive.
- A hex MAC is exactly 64 lowercase hex digits. A `stripe` `v1` or `standard-webhooks` `v1` value of allowed bytes
  in another form never matches; a `github` or `slack` field in another form is `malformed-header`.
- A field the scheme names whose value holds `, ` is `malformed-header` (H l.922-925), the Fetch reading of ADR 0011
  section 5.
- An empty `webhook-id` is `malformed-header`; a missing one is `missing-header`, which is decided first. The Standard
  Webhooks specification makes the id the message's identifier, which a receiver deduplicates on, so an empty one
  names no message, even when a MAC over it is valid. A restactd change to refuse it too is proposed separately.
- The `standard-webhooks` key is the reference's value with an optional `whsec_` prefix, base64-decoded; a value
  that does not decode is a key below the floor (H l.985-989).
- The MAC is WebCrypto HMAC-SHA256 under a key imported `raw` and non-extractable, with usage `sign` only. Each
  candidate of 32 bytes is compared with the computed MAC by a loop that ORs the XOR of every byte pair and tests the
  sum once; a candidate of another length never matches. No dependency is added.

### 3. The key

The key bytes come from `backend.resolve({ path, version })` of ADR 0030, called by the core and never by a verb. The
core keeps the imported `CryptoKey` (not the bytes) in a cache keyed by the reference path, the reference's `version`
and the scheme, for at most 60 seconds and at most 1024 entries, and overwrites its copy of the bytes after the import.
The scheme is part of the key because `standard-webhooks` base64-decodes the stored value and the other three schemes
use its UTF-8 bytes, so one reference listed for routes of two schemes yields two keys; without it, the first route to
load the reference would serve its key to the other. restactd caches the value and decodes it per scheme, to the same
effect. Deliveries that miss the cache together share one backend read. A first load that fails, finds no key or finds
one under 16 bytes is remembered for one refresh window (below) and answered as it was, `503` under the same audit
reason, so forgeries against a reference the backend cannot serve cause at most one backend read per entry per window;
restactd remembers a failed or empty resolve in the same way. A load cut by a request deadline, the delivery's own or
that of the delivery whose read it shared, is not remembered, since it says nothing of the backend.

After a `mismatch`, the core refreshes the key of that cache entry at most once per 10 seconds. A refresh claims the
window before its backend read, and a refresh that fails still uses the window up, so concurrent or failing forgeries
cause at most one backend read per entry per window. A mismatch under a key just read starts the window, since there
is nothing newer to fetch. A mismatch inside the window is audited `rate-limited` (H l.1121-1123) and still answered
"does not match". A refresh whose read fails or finds no key, a shared read cut by another delivery's deadline
included, answers as the mismatch it follows: `403` `signature-invalid`, "does not match", audited `mismatch`, as
restactd's `host/src/http_verb/webhook/keys.rs` does. The key resolved at step 5 and the delivery's MAC did not match
it, which is step 6's answer (H l.939-942). A refreshed key under 16 bytes is still `key-too-short`, and a refresh cut
by the delivery's own deadline gets the deadline's answer. The key is used only in step 6 of section 5 (H l.948-950).

### 4. Deployment

`verify` and `verify_secret` are parsed by `verbs.ts` while the token is advertised. A deployment that sets
`verify` to a scheme is checked in this order, and nothing is deployed on any refusal. VALIDATE (ADR 0015 section 3,
and the source check of a script) runs between items 1 and 2, as on every deployment: a fault in the request alone is
answered first, bad source next (`422` `invalid-source` for a script, ADR 0015's answers for a component), and only
then do items 2 to 4 read the store.

1. The invariants that read only the request and the record being written, each `400` `invalid-input` with a
   detail naming the rule (H l.822-837): `http=true` and `verify_secret` present; an action; a concrete route with
   no pattern segment; a name the grammar does not reserve (already refused by `path.ts`); the redirect grant
   `none`; an `execute` policy that admits the anonymous principal, with the draft's detail "a webhook sender calls
   anonymously; deploy with exec=public (the signature check is its authentication)"; an owner that is not the
   anonymous principal. A `verify` value that names no scheme the core implements is `400` naming `verify`
   (H l.993-994).
   Amended 2026-12-24 (#897): a new verb is born owner-only, so a first deployment without `exec=public` is this `400`.
   Amended 2026-12-26 (#689): also no query parameter declared. `request_query` with a name or `*` on a verb that has or
   keeps `verify` is `400` naming `request_query`, "the signature covers the body and not the query; use one route per
   source". It applies to `verify` in the same deployment, to a redeployment that keeps the stored gate, and to a stored
   record from another host that holds both when a write would keep it. An empty value and `verify=none` are accepted.
2. The deploy authority of ADR 0027 and the existing owner protections, unchanged.
3. Owner only (H l.848-852): `403` `forbidden` when the deployment sets `verify` on an existing verb, replaces a
   verify-gated verb keeping `verify` (any deployment interface, `PUT …:verb/code`, a rollback), or sets
   `verify=none`, on a verify-gated verb or any other, unless the deployer is the verb's owner. The deployer of a
   first deployment becomes its owner, so it passes.
4. The secret refusals, first that applies (H l.840-846, C l.281-284), each `403`: `secret-not-mount` (the path
   is not under ADR 0030's mount); `secret-denied` (the deployer may not `read` the reference, or it does not exist,
   answered alike); `secret-not-bound` (the `verifiers` member does not list this route, written as its discovery
   entry writes it, with the deployer's subject, byte for byte; a member that does not parse lists nothing,
   H l.889-901); `secret-too-short` (the key resolved at deploy is under 16 bytes, or does not decode). A backend
   failure at deploy is `503` `unavailable`: the core does not deploy a receiver whose key it could not check. So is
   a reference whose stored `$policy` does not parse, since its `read` decision then fails closed: that is a server
   fault, not a `secret-denied` refusal, and a replacement that would keep the gate leaves the stored record as it was.
5. Compilation and the write, as today.

The record keeps `httpVerb.verify` as `{ scheme, secret, acceptedBy }`, where `acceptedBy` is the subject whose
deployment last set or kept `verify` (H l.855-860). Discovery and `meta` show `verify: { scheme }` only, never the
reference (H l.775-777). A replacement that omits `verify` keeps the scheme and the reference, and keeps `http` unless
it states `http` itself. A kept `http` declaration keeps its request headers and redirect grant; its `produces` list
is the replacement's effective `produces` followed by the stored `httpProduces`, and a `produces` that
only the server sends is `400` ([HTTP verbs](../../packages/core/README.md#http-verbs)). Entries of a stored
`httpProduces` that are not strings or name a server-only type are left out, and a record without the member has no
extra types: they are never read out of the stored `produces` list.
The replacement re-checks items 1 and 4 on the carried record (H l.860-863); that re-check needs the stored
record, so it follows VALIDATE. Its response names what it kept, and only that, in a member `kept` that holds parameter
names, never the reference: `["http", "verify", "verify_secret"]`, or `["verify", "verify_secret"]` when the replacement
states `http=true`, since the `http` declaration is then its own, not kept; Christopher Byrd confirmed that exception
(Rulings, Q8). A deployment that states `verify`, and one on a verb with no gate, has no `kept` member. The
draft asks a server to name what it kept (a SHOULD) and gives no member; restactd sends none. A `PUT …:verb/policy`
checks item 1 on the stored record and on the policy it would leave, so the owner of a record from another host whose
kind, redirect grant or query parameters fail it redeploys the verb before changing its policy. When `verifiers` lists more than one route, the deploy
response carries the draft's shared-secret warning in a `warnings` array (H l.883-887). restact-js offers no `runs_as`, `llm` or `webhook`
capability, so the rules of H l.864-880 have nothing to withhold and their parameters stay unrecognized.

`verify=none` (H l.848-852, l.860-862):

- On a verify-gated verb it clears the scheme, the reference and the `http` declaration with what that declares
  (`request_headers`, `http_produces`, `redirects`): the three a replacement would keep. Only the owner may send it
  (item 3). What the deployment itself states, `http=true` included, applies as on any deployment.
- On a verb that is not verify-gated, a first deployment included, it changes nothing: the record is what the same
  deployment without it writes. Item 3 still applies, since the draft names every deployment with `verify=none`
  (H l.848-852): on an existing verb, a deployer other than its owner gets `403`.
- With `verify_secret` it is `400` `invalid-input` naming `verify_secret`, whatever the verb holds. The check reads
  only the request, so it runs with item 1.

The four `secret-*` codes are covered by `webhook-verification` here (D10) and join `settle`'s server-only set
while it is advertised, so a verb that returns one is `422` `invalid-input` naming it (P l.2092-2104). ADR 0030
emits none of them.

### 5. The delivery pipeline

For an HTTP request whose resolved record is verify-gated, on a core that advertises the token, `runVerb` takes these
steps. Resolution and the method and request checks (`405`, and the action `400`s) come first, since a request with
another method is not an invocation of the verb.

1. Size (H l.908-910). A `Content-Length` over `maxBytes` is `413` before reading; the content is then read whole,
   bounded by `maxBytes` and the request deadline, and over it is `413`. Audit `too-large`.
2. Route (H l.911-914). The request's decoded object path must equal the record's pattern; otherwise `403`
   `forbidden`, "this verb accepts only signed deliveries at its own route". Audit `wrong-route`.
3. Authorization (H l.915-916). The caller's execute policy, as for any invocation. The declarations `500`, the
   `requires` `501` and the memory-limit `501` follow here, as after authority on main, and so does `entryView`
   (ADR 0011 section 5), which skips the scheme's fields (below).
4. Header fields (H l.917-925). `missing-header`, then `malformed-header`, then `stale-timestamp` or
   `future-timestamp`: `403` `signature-invalid`, no `WWW-Authenticate`, detail "this route accepts only signed
   deliveries" and the reason (H l.1092-1098). The scheme's fields are read whatever the ceiling holds (H l.951-954).
5. Key (H l.926-938). Each of these is `503` `unavailable` with one detail for all, "this route cannot verify
   deliveries now": the owner is not `acceptedBy` (`owner-changed`); the reference is not under the mount or its
   `verifiers` does not list the route and the owner (`not-bound`); the owner may not `read` it, evaluated for an
   attenuated principal holding only the owner's subject (`secret-denied`); the key does not resolve, or the
   reference's stored `$policy` does not parse so `read` cannot be decided (`secret-unavailable`, section 4's
   `503` at deploy); it is under 16 bytes or does not decode (`key-too-short`). The listing and the read are
   evaluated on every delivery, so revoking either stops deliveries at once.
6. Signature (H l.939-942). Section 2's MAC and compare. Otherwise `403` `signature-invalid`, "does not match".
   Audit `mismatch` (or `rate-limited`, section 3).
   Amended 2026-12-25, for #689: a delivery that passes and whose URL carries a query parameter is `400` `invalid-input`
   naming it, before the claim of step 7, so the same delivery without it still runs. The draft requires it: no
   registered scheme signs the query, so a parameter is nothing the sender signed, and a deployer who wants to tell
   sources apart uses a route for each. `access_token` and a `_` name are refused from the request alone, before step 1
   (ADR 0009 section 2).
7. Replay: section 6.
8. Cost: section 7.
9. Invocation (H l.946). The verb runs as the root of a verified delivery with the anonymous principal's authority,
   whatever credential the request carried (H l.1080-1088; restact-js has no `runs-as-owner`). It receives the
   verified bytes; nothing re-reads the body.

On a verify-gated verb, `entryView` skips the fields the scheme names: it does not judge their values at step 3. Step 4
judges them under section 2's byte rule, so a byte outside it is `malformed-header`, as the registry's row requires,
never `entryView`'s `400`. A scheme field that the verb declares in `request_headers` is still judged by name at
step 3, as every declared name is (a name the ceiling no longer holds, or a denied one, is `501`), and the verb reads
the value step 4 accepted, which meets the same byte rule. Every other declared field is judged as before.

The attenuated evaluation is new in `policy.ts`: a principal with the subject alone, no roles, groups, scopes or
claims, where a `deny` rule keyed on any of those attributes matches, so attenuation never escapes a `deny`
(P l.1610-1620). An owner whose `read` comes only through a role is refused at step 5, as H l.934-935 states.

A verify-gated verb's request never reads `Idempotency-Key` (H l.1039, ADR 0029 section 2). Steps 1 to 8 run in the
core before the driver call, so every executor verifies alike (H l.950-951).

### 6. Replay on the ledger

Step 7 calls ADR 0029's `claim` with kind `webhook`, owner = the verb's owner, no fingerprint, `reserveBytes` 0
(no result is stored), and:

- scope: SHA-256 over a length-prefixed framing of the kind, the verb's route as defined (pattern, `:`, name), the
  reference path and the computed MAC (H l.1001-1003), so the raw MAC is never stored;
- `retainUntil`: the signed timestamp plus 360 seconds for a scheme with a timestamp, the minimum plus a minute for
  clock difference between nodes (H l.1004-1009, l.1267-1269); for `github`, now plus 72 hours;
- `leaseUntil`: ADR 0029 section 5's lease;
- caps: `webhooks.caps` (section 1), per verb owner and in total (H l.1027-1029). A delivery's claim counts only live
  `webhook` entries, the owner's against `ownerCount` and all of them against `totalCount` (ADR 0029 section 1 as
  amended); keyed requests never count against these caps, and deliveries never count against `idempotency.caps`. A
  webhook entry reserves and keeps no bytes, so the byte members never refuse a delivery.

`totalCount` follows a claim's cost; `ownerCount` is a quarter of it, so that no one owner can fill the total. A
`github` entry lives 72 hours, so at an `ownerCount` of 16,384 an owner's sustained `github` deliveries are held to
about 5,461 a day (16,384 over three days), under the account's `deliveriesPerDay` (65,536); the owner's deliveries past
that get `503` until its entries expire. An entry of a scheme with a timestamp lives 360 seconds, so `deliveriesPerDay`
bounds an owner first: at a steady full account it holds about 65,536 / 240 = 273 live entries. ADR 0029's
`ownerCount` of 1024 would hold an owner's `github` routes to about 341 deliveries a day (1024 over three days), the
bound Q7 was raised for; for a scheme with a timestamp it allows about 245,760 a day. A `totalCount` of 65,536 is one
owner's account for a single day, the size the index of #373 was planned for, and a claim on it costs 13 to 23 ms where
a million rows cost about 300 ms (Rulings, 2026-12-05). A `github` entry lives 72 hours, so at 65,536 the total holds the
whole host's `github` traffic to about 21,845 deliveries a day (65,536 over three days), a third of one owner's account;
a scheme with a timestamp (360 seconds) is barely affected. Four owners each at `ownerCount` (4 × 16,384 = 65,536
live entries) fill the total, and every owner's deliveries then get `503` until entries expire, up to 72 hours (Threat
model); one owner cannot. A host with more traffic, or that wants more replay history, raises `webhooks.caps.totalCount`
and `webhooks.caps.ownerCount` together.

A core with `webhooks` set starts the ledger's `sweep` from a delivery that reaches step 7, as ADR 0029's amendment of
2026-12-03 has a keyed request start it: at most once per 60 seconds for that core, not awaited, under a 5 second
signal, its failure ignored. Without it a core with only this option would never delete an expired entry, and
store-sql's table would keep growing.

By the answer: `claimed` continues; `in-flight` is `409` `conflict` at once (audit `in-flight`); `done` is
`200` with an empty body and `Restact-Webhook-Replay: 1`, and the verb does not run (audit `replay`); `full` is
`503` `unavailable` with nothing discarded (audit `guard-full`); a store failure is `503`, "nothing ran".

Amended 2026-12-22, for #700: the `in-flight` answer above is `409` `request-in-flight` with `Retry-After: 1`.

The finish differs from ADR 0029's idempotency rule, because H l.1021-1026 forbids releasing a claim when the server
cannot tell whether the verb committed:

- A status below `400` whose held writes all committed: `accept`, no result.
- An outcome where the core knows no write of the frame landed: `release`. This covers the verb's error return and a
  status of `400` or more (held writes dropped, ADR 0011 section 8), a trap, a limit or a lost executor before the
  commit began (held writes live in the core and are dropped), every "nothing ran" refusal, and a commit whose report
  (below) says no write it issued may have landed.
- Every other outcome, where a write may have landed and the commit did not complete (a `504` during it, a second
  record refused after the first was written): `accept`, so the delivery never runs twice. The sender sees the error,
  and a redelivery is answered as a replay.

The core tells the last two apart by a report from the object import's `commit()` (ADR 0013 section 7): beside its
answer, it says whether a store write it issued may have landed. A write counts once its call starts, whether the call
then completes, throws or is cut by the deadline. A write the store answers as a version conflict changed nothing and
does not count, and neither does a refusal `commit()` decides before its first write (a policy or quota refusal, a
failed read). Every store write of the commit goes through the deadline's gate, which starts no call once the deadline
has passed, and the core reads the report only after `commit()` has settled or the deadline has passed, so no write
can start after the core has chosen to release. A delivery whose commit was refused before it wrote is released and
can be sent again; one whose commit wrote part of its records is accepted, and its redelivery is a replay.

An HTTP verb calls functions only (H l.664-671), so no composed child holds a write that could commit apart from the
root. The finishing writes are ADR 0029 section 4's bookkeeping, exempt from the deadline under their own bound. A
claim whose holder ended lapses at the lease, after the request could still be running (H l.1025-1026).

### 7. The webhook account

Step 8 calls `charge(owner, window, deliveriesPerDay)`, where `window` is the UTC day number of the core's clock. A
refusal is `429` `quota` with the detail "the verb owner's webhook account is exhausted for today", the claim is
released, and the audit reason is `quota` (H l.944-945, l.1086-1087). The account is separate from the `ownerQuota` caps
on stored objects and verbs (ADR 0033), and the only compute account, drawing on nothing of the owner's; each delivery
is also bounded by its wall limit and heap, and its call tree by ADR 0010's bounds (H l.1069-1079). A charge is never
refunded: a released delivery that is sent again is charged again, which the account bounds (H l.1166-1173). The
ledger keeps an owner's newest two windows open (ADR 0029 section 1), so an instance whose clock is a day or more
behind the others can find its window closed and is then refused `429` `quota`. A clock two or more days ahead that
charges an owner in two later windows closes that owner's window on every instance. It stays closed until the clock
is fixed and real time catches up, or the later rows are deleted (`DELETE FROM <prefix>ledger_charge WHERE win >
<today>`). Only `github` deliveries, which carry no timestamp to check, can reach it.

### 8. The entry gate

A composed call and `core.invoke` to a verify-gated verb are `403` `forbidden`, "this verb accepts only signed
deliveries at its own route", before the verb runs (H l.1046-1051). The MCP facet's `invoke_verb` answers as the
HTTP request it stands for, which carries no signature, so it takes steps 1 to 4 and is `403` `signature-invalid`,
`missing-header`, unless an earlier step refuses first (H l.1052-1054). Hooks, subscriptions, schedules and accessor
dispatch are not served by restact-js; each gets the gate's `403` when it arrives. The core does not refuse a
declared call naming a verify-gated verb at deploy: the run-time gate is the control, and the deploy-time aid is
optional (H l.1054-1056).

### 9. Failures and audit

The wire answers are those of sections 5 to 7. The audit record is `{ route, scheme, reason }` with one reason from
H l.1105-1123, never the signature, the key, the key's length or the content (H l.1101-1103). `webhooks.audit`
receives it; absent, the core prints it with `console.warn` and the `restact:` prefix, coalesced to one line per
route and reason per second with a count of those dropped, as ADR 0023's sink coalesces, so a flood of forged
deliveries cannot flood the log. Accepted deliveries are not audited. The console line percent-encodes the route
(`logSafe`), since a stored pattern may hold control and format characters; the record given to the sink holds it as
stored.

A sink that throws, or returns a promise that rejects, is caught, and the record goes to the console line as if no sink
were set. The core does not wait for a promise the sink returns, and a console that throws is ignored, so the sink
never delays or changes a delivery's answer.

## Threat model

| Attacker controls                                        | Gains                                                                                                  | Why it stays within the caller's authority                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a webhook sender, or anyone who can make a provider send | a run of the verb as the anonymous principal, once per signed delivery, charged to the owner's account | only with a MAC under a key bound to the route; the identity is claimed before the run and kept across a restart; the account is bounded per owner                     |
| a forged or replayed request                             | `403` with a reason about its own request, `409`, or a replay `200` that runs nothing                  | the reasons describe only what the sender wrote; receiver-side failures share one `503` (H l.1098-1099)                                                                |
| a request at another path                                | `403` at step 2                                                                                        | no scheme signs the target, so only the exact route runs (H l.1186-1188)                                                                                               |
| a verb's code                                            | the verified body                                                                                      | the key never reaches a verb, a response, a log or an audit record; there is no import that computes with it and no handshake that MACs chosen content (H l.1125-1132) |
| a deployer                                               | a receiver for a reference it may read and that lists it                                               | `read` is checked before the binding, so it learns nothing of a reference it may not read (H l.845-846); only the owner sets, keeps or clears `verify`                 |
| a later owner of the route                               | nothing                                                                                                | `verifiers` names the owner, and `acceptedBy` refuses deliveries until the owner deploys `verify` itself                                                               |
| a timing probe on the compare                            | nothing                                                                                                | decoded bytes, full-length constant-time compare (H l.940-942)                                                                                                         |
| content sizes                                            | at most `maxBytes` of hashing per request                                                              | every key-free check runs first (H l.1180-1186)                                                                                                                        |
| an object value                                          | nothing new                                                                                            | the `verifiers` member is the owner's and is compared byte for byte, unparsed as listing nothing                                                                       |

A delivery's authority is the anonymous principal's, never the owner's or the caller's, so it never exceeds what an
unauthenticated caller of a `public` verb holds. The owner's `read` is decided on its subject alone, so a role
another request carried never extends it.

Deliveries are counted apart from keyed requests (section 6), so no number of deliveries refuses a keyed request. Anyone
who can make a provider send signed deliveries to an owner's route can fill that owner's live webhook entries up to
`webhooks.caps.ownerCount`, and with `github` keep them full for 72 hours; the owner's later deliveries then get `503`.
The webhook total is shared by every owner. An owner holds its route's key and can sign its own deliveries, so one
principal that can deploy a `github` receiver can sign deliveries without a provider, but its live entries stop at
`ownerCount` (16,384): past that its own `github` deliveries get `503` and no other owner's are affected. Filling the
total takes four such principals, each holding 16,384 entries for up to 72 hours, and then every owner's deliveries get
`503`. No authority is gained, and `ownerCount` and the account bound what each owner can add. A host whose owners it
does not trust lowers `deliveriesPerDay` and `webhooks.caps.ownerCount`, or raises `webhooks.caps.totalCount`. With the
counts shared, as ADR 0029 first had them, 64 owners at ADR 0029's defaults could refuse every principal's keyed
requests for 72 hours (Alternatives).

A deployer learns that a reference exists when its stored `$policy` does not parse, because that answer is `503`,
not `secret-denied`. Such a policy is a store fault that the core never writes.

## Runtimes

The MAC and hashing use WebCrypto, present on every runtime of ADR 0003. The token needs a durable ledger: store-sql on
SQLite or Postgres on Node, D1 on workerd and Dynamic Workers (the core runs in the host worker). `memoryLedger` never
enables it (section 1). Deno and Bun run it where a durable store-sql driver runs; CI covers Node and a workerd smoke.

## Alternatives considered

- A `WebhookStore` of its own (ADR 0011 section 12): two claim implementations per store. Lost to D8.
- Releasing on every failure, as ADR 0029 does for idempotency: H l.1023-1024 forbids it when the commit is uncertain.
  Lost.
- Treating an uncertain commit as a lapse at the lease: a captured delivery could then run twice. Lost to accepting.
- Advertising the token over a non-durable ledger with a warning: H l.1017-1020 requires a restart-proof record, and
  untrusted senders make this a security property. Lost to the construction error.
- Skipping `secret-too-short` when the backend fails at deploy (H l.843-845 allows it): a receiver whose key was never
  checked would deploy. Lost to `503`.
- Refreshing the key on every mismatch: an anonymous flood would hammer the backend. Lost to one refresh per 10
  seconds per reference.
- Refusing MCP calls with the entry gate's `forbidden`: H l.1052-1054 fixes the step 4 answer. Lost.
- Putting the `secret-*` codes in ADR 0030: the mount resolves nothing at deploy; verification does. Lost to D10.

The options the rulings of 2026-12-04 did not take:

- Q1. `entryView` judging the scheme's fields first (b): a bad byte would be `400`, not the registry's
  `malformed-header`. Refusing at deploy a gated verb that declares them (c): a verb could not read a signed
  `webhook-id` to deduplicate on.
- Q2. Section 4's first order, VALIDATE after the store reads (a): gated deployments alone would read the store before
  checking the source, against ADR 0015 section 3. VALIDATE before item 1 (b): bad source would hide a request fault
  that costs nothing to find.
- Q4. Entering `commit()` counts as begun (a): a delivery whose commit was refused before any write would be answered
  as a replay for its whole retention, though it wrote nothing. A returned refusal means nothing landed (c):
  `commit()` can refuse a later record after an earlier one was written, so a delivery that wrote would be released.
- Q5. `verify=none` on a verb with no gate as `400` (b): refuses a deployment that changes nothing. Ignoring
  `verify_secret` beside it (b): a server never ignores a parameter. Keeping `http` (b): the draft clears it with the
  scheme and the reference (H l.860-862).
- Q6. `403` `secret-denied` for a policy that does not parse (b): it would report a store fault as the deployer's lack
  of authority, and audit deliveries under the wrong cause.
- Q7. ADR 0029's defaults as constants (a): no host could raise the `github` bound of about 341 a day. Sharing
  `idempotency.caps` (c): one setting for two features whose entries live for very different times.
- The caps, counted with keyed requests at ADR 0029's defaults: an owner's `github` routes would stay at about 341
  deliveries a day, an owner's deliveries would refuse its own keyed requests at 1024 live entries, and 64 owners'
  deliveries (64 × 1024 = 65,536) would refuse every principal's keyed requests for up to 72 hours. It needed no store
  change. Lost to counting each kind apart.
- The caps, counted with keyed requests and sized up as section 1 sizes them: an owner's ordinary `github` traffic
  past 1024 live entries, about 341 deliveries a day, would refuse its own keyed requests, and four owners at
  `webhooks.caps.ownerCount` (4 × 16,384 = 65,536 live entries) would reach `idempotency.caps.totalCount` and refuse
  everyone's, unless a host raised `idempotency.caps` with it, the coupling Q7 (c) was refused for. Lost to counting
  each kind apart.
- A `totalCount` of 16,777,216, which keeps ADR 0029's ratio of 64 owners: about 16 million rows of ledger, each
  counted by a claim on store-sql. Lost to the default of 65,536 and the host's choice to raise it.
- An `ownerCount` of 262,144, four days of one owner's full account, which never refuses a delivery the account would
  admit. One owner at its full account would hold more `github` entries than the total (65,536) and could fill it
  alone, refusing every owner's deliveries for up to 72 hours. Lost to a quarter of the total.
- A `totalCount` of 1,048,576, sized to four owners' worst case. Measured with the bench of #523, a claim on a ledger
  of that many live entries costs a median of 272 ms on SQLite, 312 ms on Postgres and 302 ms on D1 with one owner.
  Lost to the claim cost on the request path.
- Q8. A string in `warnings` (b): a client would parse prose. Omitting the names (c): drops the draft's SHOULD.
- Q9. Dropping the record (b): a broken sink would hide forged deliveries. Answering `500` (c): a sink fault would
  change what the sender sees.
- Q10. Signing such bytes as latin1 (b): the same delivery would verify on restact-js and be refused on restactd.
- Q11. Accepting an empty `webhook-id` (b): such a delivery names no message, and every one of them would look alike to
  a verb that deduplicates on the id.

## Consequences

- `@restact/core` gains `webhook.ts`, the `webhooks` option, two deploy parameters, the attenuated policy
  evaluation, a pipeline in `runVerb`, the `Restact-Webhook-Replay` field and an audit sink. No dependency is added.
- A verify-gated verb stops being held `501` on a core with the option; it stays held on every other core.
- ADR 0011 section 12 and its tasks W1 to W5 are carried by this record's slices.
- A delivery costs a key cache hit or a backend read, one HMAC, a claim, a charge and a finishing write.
- A sender sees a `5xx` and then a replay `200` for a delivery whose commit was uncertain; the verb deduplicates on
  the event identifier inside the content when it must act once per event (H l.1032-1037).
- The object import's `commit()` gains its report of whether a write may have landed; only the webhook finish reads it.
- ADR 0029 sections 1, 5 and 7 are amended: a claim counts only the live entries of its own kind, and `memoryLedger`
  and store-sql's `claim` gain a `kind` term in their counts. Deliveries never refuse a keyed request, and the two
  options' caps are tuned apart.
- At the defaults the live webhook entries can reach 65,536 rows. store-sql checks the caps inside each `claim`
  statement with subqueries: a delivery's claim runs the two count subqueries, the owner's and the total, and the total
  reads every live row of its namespace and kind. The index on (`ns`, `kind`, `retain_until`) lets it skip expired rows,
  though Postgres can still scan the table when many rows are live (store-sql README, #373). So a claim's cost grows
  with the live rows held at any fill, not only when the ledger is full. SQLite and D1 serialise writers, so a slow
  claim holds up every write to the database, and D1 bills each row read. A claim that reserves no bytes, as every
  delivery's does, is decided by the count caps alone, so `memoryLedger` and store-sql's statement carry no byte check
  or `SUM(bytes)` subquery for it (ADR 0029 section 1). The measurement (Rulings, 2026-12-05) found a million rows too
  slow for the request path, so `totalCount` is 65,536, where a claim costs about 13 to 23 ms.
- A replacement that keeps a gate answers with `kept`, a member restactd does not send; a client that compares the two
  servers' deploy answers ignores it.

## Rulings

Christopher Byrd, 2026-12-04, on #76. Each is written into the section named, which holds the rule.

- Q1 (a). On a verify-gated verb, `entryView` skips the scheme's fields, and step 4 judges their bytes (section 5).
- Q2 (c). Item 1, then VALIDATE, then items 2 to 4 (section 4).
- Q3. Nothing changes here: restact/restactd#1940 makes restactd's conformance send `runs_as=owner` only where
  `runs-as-owner` is advertised.
- Q4 (b). `commit()` reports whether a write it issued may have landed, and the core releases the claim when none did
  (section 6).
- Q5 (a), (a), (a). `verify=none` is a no-op rather than a `400` on a verb with no gate, though item 3 still applies
  to it; it is `400` with `verify_secret`, and clears `http` with the scheme and the reference (section 4).
- Q6 (a). A reference whose stored `$policy` does not parse is `503` at deploy and audited `secret-unavailable` at
  delivery (sections 4 and 5).
- Q7 (b). A `webhooks.caps` option with ADR 0029's members and checks, its `totalCount` default sized to a claim's cost
  and its `ownerCount` default to a quarter of it (sections 1 and 6; Rulings, 2026-12-05). The values in section
  1 are from section 6's arithmetic.
- The caps, from review of Q7 (b). Each kind is counted apart: a delivery counts only webhook entries against
  `webhooks.caps`, and a keyed request only keyed entries against `idempotency.caps`, so deliveries never refuse a
  keyed request (section 6). ADR 0029 sections 1, 5 and 7 are amended to match, and both ledgers gain a `kind` term in
  their counts.
- Q7 (b), `totalCount` (Christopher Byrd, 2026-12-05, #537). The default `webhooks.caps.totalCount` is 65,536, matching
  the index size #373 plans; a host that needs more replay history raises it. It is written into sections 1 and 6. The
  bench of #523 (median of 50 claims) at 1,048,576 live entries measured SQLite 272 ms, Postgres 312 ms and D1 302 ms
  with one owner, and 149 to 170 ms with 1,000 owners; at 65,536 entries a claim costs about 13 to 23 ms.
  `idempotency.caps.totalCount` is already 65,536 and is unchanged.
- Q7 (b), `ownerCount` (Christopher Byrd, 2026-12-05, #537, option A). The default `webhooks.caps.ownerCount` is 16,384,
  a quarter of the new `totalCount`, so no single principal can fill the shared webhook total and four owners each at
  `ownerCount` are needed; it was 262,144. It is written into sections 1 and 6, the Threat model and Alternatives.
- Q8 (a). `kept: ["http", "verify", "verify_secret"]` (section 4). One exception, which Christopher Byrd confirmed:
  a replacement that restates `http=true` names `["verify", "verify_secret"]`, because its `http` was replaced, not
  kept.
- Q9 (a). A sink that throws or rejects is caught, and the record goes to the console line (section 9).
- Q10 (a) and (c). A byte other than visible ASCII, space or tab in any scheme's field is `malformed-header` (section
  2). A registry change that states it for all four schemes is proposed separately.
- Q11 (a). An empty `webhook-id` is `malformed-header` (section 2). The same refusal for restactd is proposed
  separately.

Not a ruling. These are clarifications and readings from review, written into the sections named; none changes what a
ruling decided.

- Section 3: the cache key includes the scheme, and a refresh claims its window before the backend read.
- Section 3: a first load that fails, finds no key or finds a short one is remembered for one window, and one cut by a
  deadline is not. A refresh whose read fails or finds no key answers `403` "does not match", as restactd does.
- Section 5: a scheme field that a verb declares in `request_headers` is still judged by name at step 3, and the verb
  reads the value step 4 accepted. Q1 (a) said only that `entryView` skips the fields; the name check is the draft's,
  since the ceiling and the fixed deny govern what a verb may read (H l.952-954).
- Section 6: a write the store answers as a version conflict does not count as one that may have landed, nor does a
  refusal `commit()` decides before its first write. Q4 (b) said only that `commit()` reports. A conditional write
  whose version moved applies nothing, and `objectImport.ts` answers it with a retry or `conflict`; the deadline's
  gate starts no call once the deadline has passed.
- Section 6: a core with `webhooks` set starts the ledger's sweep from deliveries, since otherwise a core with only this
  option would never delete an expired entry.

## Open questions

Plan section 6 lists no spec question for #76; ADR 0011's Q1 to Q3 were answered by restact/restact#135. SQ4 and SQ5
bear on the mount this record reads and belong to ADR 0030. One more, filed as restact/restact#236:

- H l.903-905 orders steps 1 to 9 "for a request to a verify-gated verb" and does not place the method check. This
  record checks the method first (section 5), since a request with another method is not an invocation. Proposed
  informative text: "A request whose method the verb's kind does not accept is refused as for any verb, before step 1."

## Slices

Each slice is one specialist pair; test-engineer writes the failing tests first.

- V1 (PR-9a, ADR 0011 W2). `webhook.ts`, pure. Tests first: every vector of `registries/webhook-schemes.md`, each
  step 4 reason per scheme, the `, ` rule, 19-digit timestamps, uppercase hex, `whsec_` decoding, the compare over
  lengths, a byte outside visible ASCII, space and tab in each scheme's fields, and an empty `webhook-id`. Depends on
  nothing.
- V2 (PR-9b, W3). Deployment (section 4) in `verbs.ts` and `settle.ts`, discovery's `webhookSchemes` and
  `verify`. Tests first: each invariant and its detail, the order of the four `secret-*` codes, owner-only rules,
  replacement keeping the gate, the policy re-check, the `warnings` array, the `503` on a backend failure, VALIDATE
  between items 1 and 2, the three `verify=none` rules, the `503` for a policy that does not parse, and `kept`.
  Needs ADR 0030's mount (PR-3) and V1.
- V3 (PR-10a, W4). The pipeline, the ledger mapping, the account, the finish rules, the entry gate, MCP, the audit
  sink and the token condition, in `invoke.ts`, `core.ts`, `policy.ts`, `objectImport.ts` and `mcp.ts`. Tests
  first: the order of steps 1 to 9 (each step's refusal wins over every later one), the `503` detail identical across
  step 5's conditions, each finish rule, `429` releasing, `409` and the replay `200`, the gate for composed calls and
  `core.invoke`, MCP's `missing-header`, the construction errors, `webhooks.caps` and its checks, the cache key's
  scheme and the refresh window under concurrency and failure, `entryView` skipping the scheme's fields, `commit()`'s
  report and the release it decides, a sink that throws or rejects, the remembered first load, the failed refresh's
  `403`, the sweep a delivery starts, and assertions that the key, the MAC and the body reach no response, log or
  audit record. With it, the per-kind counts of ADR 0029 section 1 as amended, in `memoryLedger`, store-sql's `claim`
  and the ledger contract; tests first: one kind's live entries at its caps, per owner and in total, never refuse a
  claim of the other kind, on every store, and the timing of a claim against a ledger filled to section 1's defaults
  on SQLite, Postgres and D1 (Consequences).
  Needs ADR 0029 L1 and L3 (PR-4, PR-6), PR B and V2. Fenced: `invoke.ts` after PR-6.
- V4 (PR-10b, W5). A Hono black box on the real runner with store-sql SQLite: a signed delivery per scheme runs once,
  a replay after a core restart is answered as one, a forged one is refused, and the account bounds a flood. Needs V3.
- V5. Docs (docs-keeper): the core README (the option, the construction errors, what a sender sees), ADR 0011 section
  12's pointer to this record, this record to Accepted.

## Amendment, 2026-12-23 (#826)

Section 6: a delivery whose answer a site check refuses, or where the check fails or is late, releases its claim ([ADR 0049](0049-site-checks.md) section 12).

## Amendment, 2026-12-27: a key from the host's own lookup (#982)

ADR 0030's option now has a second form, `secrets: { resolve }`, described in its [amendment of
2026-12-27](0030-secrets-mount.md#amendment-2026-12-27-a-hosts-own-secret-lookup-982). With the mount, nothing in this
record changes. With `resolve`:

- Section 1. `webhooks` needs `secrets` in either form. `webhook-verification` no longer implies `secrets-management`.
- Section 3. No key is cached, no load is shared and no failure is remembered, so there is no refresh and no
  `rate-limited`: every mismatch is audited `mismatch`. Each delivery that passes step 4 asks the host once.
- Section 4, item 1. A `verify_secret` that is not a secret name is `400` `invalid-input` naming it.
- Section 4, item 4. The host's refusal is `secret-denied` or `secret-not-bound`; a failed lookup is `503` `unavailable` and
  nothing is deployed; `secret-too-short` stands. `secret-not-mount` does not occur. The principal is the deployer. The
  shared-secret warning is absent, since the host says nothing of other routes.
- Section 5, step 5. The principal is the owner with the subject alone, as for the mount. The reasons are the same:
  `secret-denied`, `not-bound`, `secret-unavailable` and `key-too-short`, all behind the one `503`. A refusal stops the next
  delivery.

## Amendment, 2026-12-27: keys at /secrets (#983)

The core's own secrets are at `/secrets` and no path is a mount ([ADR 0030](0030-secrets-mount.md)). Where this record says "mount", read "the core's
own secrets"; the option is `secrets: { backend }`.

- Section 3. The key is the one kept for the secret's name, record and version. A secret deleted and created again is another
  record, so neither a kept key nor a remembered failure carries over.
- Section 4, item 1. A `verify_secret` that is not a secret name is `400` `invalid-input` naming it, with either form.
- Section 4, item 4. `secret-not-mount` does not exist. A secret without a version is `secret-too-short`, and so is one whose
  `DELETE` has begun.
- Section 5, step 5. A secret without a version, or one whose `DELETE` has begun, is `secret-unavailable`, and the backend is
  not asked.
- `verifiers` is an array of `{ route, owner }` objects in a request, an answer and the stored record.
