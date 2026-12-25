# 0038. Runs as owner

[Decision records](README.md) · [Running as the owner](../../packages/core/README.md#runs-as-owner)

Status: Accepted, 2026-12-05, for #503. It amends ADRs 0007, 0009, 0010, 0011, 0028, 0032, 0033 and 0035 where they
say that restact-js has no runs-as-owner (listed under Consequences). Nathan Byrd ruled the recommended option for each
choice under "Choices for a maintainer" and approved the proposed text of both spec escalations on 2026-12-05.
restact-js builds to that text; the spec changes are restact/restact#263 (S1) and restact/restact#264 (S2).
Amended 2026-12-06, for #503: section 3, the run-time check also requires `codeBy` to be the owner (Nathan Byrd).
Amended 2026-12-07, for #503: section 2, a delegated credential is refused on every write that would leave code or
policy running as the owner (Nathan Byrd).
Amended 2026-12-12, for #503: section 6, below a switch a composed verb runs only code its own owner wrote with full
authority (Nathan Byrd).
Amended 2026-12-13, for #503: section 6, the record marks code written with full authority (`codeFullAuthority`), and
a missing mark refuses (Nathan Byrd).
Amended 2026-12-13, for #503: section 7, a verify-gated root's delivery preflight comes before the write-scope refusal
(Nathan Byrd).
Amended 2026-12-13, for #503: sections 8 and 9, spec escalation S1 is ruled, so stored bytes follow `$owner` and the
delivery-write cells are pinned (Nathan Byrd, ruling of 2026-12-05).
Amended 2026-12-13, for #503: section 6, a native verb is exempt from the lent-authority writer check, and an upload
that shadows one is checked.
Amendment by [ADR 0043](0043-lent-reach.md) (2026-12-15), for #634, accepted by Nathan Byrd 2026-12-15:
section 6, before the writer check a composed child below a switch must belong to the lender or to the owner the calling
verb's record pinned for that edge.
Amended 2026-12-22, for #767: section 11, an object `DELETE` under `strict` binding does not remove a verb that runs as
its owner (restact/restact#357, ADR 0027 section 7).
Amended 2026-12-24, for #897: section 2, a new verb is its owner's alone, so the anonymous-caller warning needs
`exec=public` or a policy the owner opened.

References: #503, #532 (ADR 0039, accessors, which may run as their owner), #530 (ADR 0040, native verbs),
#463 (the pin bump that brings the `OPT/WSCOPE-RUNS-AS-` cells), restact/restact#159 and restact/restact#155
(`set-subject` under runs-as-owner), restact/restactd#1940 (the conformance cells send `runs_as=owner` only where the
token is advertised), restact/restactd#417 (which account pays), restactd's ADR-0044 (a reference only), ADR 0010
(composition), ADR 0025 (effective grants and held records), ADR 0027 (object binding, `operator` and the
full-authority mark), ADR 0028 (caller identity), ADR 0029 (request ledger), ADR 0032 (webhook verification), ADR 0033
(owner quota), ADR 0035 (write scope), ADR 0036 (admission).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md, "O l." draft-byrd-restact-objects-00.md, "H l."
draft-byrd-restact-http-verbs-00.md and "D l." draft-byrd-restact-delegation-00.md, all at restact/restact 1caf594.
Code references are to main at 2088fb1e.

## Context

A verb runs with its caller's authority (P l.1734-1749). Some verbs need authority their caller lacks: a `join` verb
that adds the caller to a member list only the owner may write, a counter anyone may increment and nobody may set, a
webhook receiver that records deliveries in its owner's objects. The draft has one mechanism for this, the OPTIONAL
`runs-as-owner` feature (P l.1750-1765): a deploy-time opt-in, `runs_as=owner`, under which the verb runs with its
owner's attenuated authority. It is a set-uid bit. restact-js has none today. Every frame runs as the request's
principal (`invoke.ts:705-707`), and a verified webhook delivery runs as the anonymous principal, so it cannot write
(`objectImport.ts:548`).

The MUSTs this record implements, each binding only while the token is advertised:

- The owner makes the opt-in at deploy. Ownership is fixed, so the owner who opted in is the owner the verb runs as
  (P l.1751-1755, P l.1699-1723).
- The verb's `execute` policy is evaluated against the real caller (P l.1756-1757).
- The owner principal is attenuated: the owner's subject, with no roles, groups, scopes or claims (P l.1757-1758,
  P l.1642-1656).
- Compute cost stays with the real caller, except where an advertised extension moves it at E13 (P l.1759-1760,
  P l.452-462).
- The descriptor advertises `runsAs: "owner"` (P l.1761).
- The server never surfaces the real caller's identity to the verb through a forgeable channel (P l.1762-1765).
- Replacing the code of a verb that runs as its owner, or setting `runs_as=owner` on a replacement, is the owner's act
  (P l.1223-1224).
- Composition exceeds the caller's authority only through this opt-in, and the execute and cost rules hold in a composed
  frame (P l.1443-1452).
- A frame that runs as its owner is bound by the write scope when that owner is the scoping caller, and entering one
  whose owner is not is refused `403` (P l.1815-1828).
- A frame that runs as its owner computes its pairwise identifier over the owner's subject (P l.1364-1366), and its
  `set-subject` writes the owner's subject, never the invoker's (O l.568-577).
- A verified delivery to a verb that runs as its owner runs with the owner's authority (H l.1084-1088). A deployment
  with `verify=none` that clears the gate of such a verb must state `runs_as`, and the server SHOULD warn when the
  opt-in meets an `execute` policy that admits the anonymous principal (H l.864-868).

Not bound here: E1 and E4 (D l.148-150, D l.182-186). restact-js advertises no `admin-reown`, so no act changes an owner
and none withdraws an opt-in. `identity-invoker` (P l.1389-1396) stays unadvertised, so a verb never learns who invoked
it.

## Decision

### 1. The host option and the default

`createCore({ ..., runsAsOwner: true })` turns the feature on. Absent or `false` is the default, and then:

- `runs-as-owner` is not advertised, and `runs_as` is an unrecognized deploy parameter: `400` `invalid-input`
  naming it, deploying nothing (P l.1123-1131).
- A stored record that carries the opt-in (section 3) is held, as ADR 0025 section 7 holds a record that needs a
  feature this core does not run. Every entry to it is `501` `unsupported-feature` with the detail "the stored verb
  needs runs-as-owner, which this server does not run", after the `execute` check, so a caller who may not run it
  learns nothing. Discovery does not list it (`listedTo`, `frame.ts:35`). A replacement or `PUT …:verb/code` of it is
  refused the same way, as `verifyHeld` refuses a held `verify` (`verbs.ts:349`). `DELETE …:verb/code` still removes it.

Any other value than a boolean throws at construction. The option needs no other option. `identity`, `webhooks`,
`httpVerbs`, composition and ADR 0039's accessors each meet it as sections 5 to 9 say when they are also on.

A host that turns it on lets every principal that may deploy lend its own authority to its code, and lets every caller
that code's `execute` policy admits borrow it. The core README says this under the option.

### 2. Deploy surface

With the option on, `POST /act/modules` recognizes `runs_as` (P l.1126-1129 lets a server's documentation define it):

- `runs_as=owner` records the opt-in and `runs_as=caller` records none. Any other value, the empty one included, is
  `400` `invalid-input` with the detail "parameter runs_as must be owner or caller" and an `errors` entry naming
  `runs_as`, deploying nothing.
- An omitted `runs_as` records none on a create. On a replacement it re-declares the verb as running as its caller, as
  a deployment through the profile re-declares every other declaration (P l.1214-1222, H l.365-367). Only `verify` is
  kept by a rule of its own (H l.860-863). This is choice 3 and escalation S2.
- `runs_as=owner` from the anonymous principal is `400` `invalid-input` naming `runs_as`, with the detail "an
  anonymous deployer has no authority to lend". A verb with no owner would run as the anonymous principal, which lends
  nothing.
- `runs_as=owner` from a principal without ADR 0027's full-authority mark, one whose credential carried an `act`
  claim, is `403` `forbidden`. Such a credential holds less than its subject's authority, and the opt-in would lend
  all of it (choice 2).
- On a replacement, after the `write` check (P l.1210-1214, `verbs.ts:1230-1240`) and before the `exec` owner check:
  when the stored record runs as its owner, or the request sets `runs_as=owner`, a deployer that is not the record's
  owner is `403` `forbidden` with the detail "this verb runs as its owner; only its owner may replace it"
  (P l.1223-1224). A `write` grantee still replaces a verb that runs as its caller, as today, and cannot turn the
  opt-in on.
- `PUT …:verb/code` on a verb that runs as its owner gets the same `403` after its `write` check. A code replacement
  keeps every declaration (H l.365-367), the opt-in included. `PUT …:verb/policy` is the owner's alone already
  (`verbs.ts:1518`) and keeps it. restact-js advertises no `verb-history`, so there is no rollback path.
- A deployment with `verify=none` that clears the gate of a verb whose stored record runs as its owner, and does not
  state `runs_as`, is `400` `invalid-input` naming `runs_as`, with the detail "state runs_as when clearing verify on a
  verb that runs as its owner" (H l.864-866).
- When the record a deployment writes runs as its owner and its `execute` admits the anonymous principal (the born
  policy does, unless `exec=owner` is given), the `201` carries the warning "anyone may run this verb as its owner" in
  the `warnings` array that ADR 0032's shared-secret warning uses (`verbs.ts:1248-1288`). H l.866-868 asks for it on
  the `runs_as=owner` deployment of a verb that admits the anonymous principal; restact-js gives it on every
  deployment that leaves such a record (choice 4).
  Amended 2026-12-24 (#897): the born policy admits the owner alone, so a new verb carries the warning only with
  `exec=public`. A replacement carries it when the policy it keeps admits the anonymous principal.

Order: the value `400` sits with the other parameter parses, before any store read. The anonymous `400` and the
full-authority `403` follow, still before any store read. The owner `403` and the `verify=none` `400` need the
stored record, so they come after VALIDATE with the other replacement checks.

Amended 2026-12-07, for #503: a delegated credential, one whose principal lacks ADR 0027's full-authority mark because
its credential carried an `act` claim, is refused `403` `delegation-bound` (D l.598) on each of these writes:

- a deployment that sets `runs_as=owner` (the full-authority `403` above, which now carries this code);
- `PUT …:verb/code` on a verb whose stored record runs as its owner, after the owner check, so the owner's own
  delegated credential is refused too;
- `PUT …:verb/policy` on a verb whose stored record runs as its owner.

The detail names the write: "a delegated credential may not replace the code of a verb that runs as its owner" or "a
delegated credential may not change the policy of a verb that runs as its owner". A replacement through
`POST /act/modules` that omits `runs_as` stays allowed: it re-declares the verb as running as its caller, which lends
nothing.

restactd lets these writes through and stamps the verb with the delegation grant, then refuses the switch to the owner
once that grant is revoked, expires or turns read-only (its ADR-0109, D6 c). restact-js keeps no grants, so a stamp
would have nothing to check, and code an agent installed would run as the owner for as long as it stays deployed. The
refusal follows D l.533, which refuses delegation on surfaces where its bounds cannot be shown to hold. The draft
requires the owner for these writes (P l.1222-1224) and does not oblige a server to accept every credential that acts
for the owner, so no spec change is needed. In restact-js a policy write is the owner's alone already
(`verbs.ts:1518`), so this refusal reaches only the owner's own delegated credential. Whether a policy write
that opens an owner-run verb to anyone should warn is #540.

### 3. The record

The opt-in is two members of the record's `declarations`, written in the same store write as the rest of the record:

- `runsAs: "owner"`, present only with the opt-in;
- `runsAsBy`, the subject that made the opt-in, which is the owner whenever this core writes it.

`declarations` is the JSON object both stores keep already (the in-memory store and store-sql), so nothing in a store
changes and store-sql needs no migration. `runsAsBy` follows ADR 0032's `acceptedBy`: a record that another writer
changed, so that its owner is not the principal that opted in, never runs as that owner. At run time:

- no `runsAs`: the verb runs as its caller;
- `runsAs: "owner"` with `runsAsBy` and `codeBy` both equal to a non-null `owner`: it runs as its owner;
- `runsAs: "owner"` with `runsAsBy` or `codeBy` absent or different, or a null `owner`: `503` `unavailable` with the
  detail "this verb cannot run as its owner now", and nothing runs (choice 5);
- `runsAs` with any other value: `500` `internal`, a record this core did not write (ADR 0025 section 7).

Amended 2026-12-06, for #503: the check reads ADR 0034's `codeBy` as well as `runsAsBy`, so the opt-in covers the
code the owner wrote and no other. This core sets `codeBy` to the owner on every code write it allows on an opted-in
verb (section 2), so nothing it writes is refused. A host without this feature sharing the store keeps the stored
declarations on a `PUT …/code` from a `write` grantee and records that grantee as `codeBy`; without the check that
grantee's code would run with the owner's authority.

A getter that throws on any of these members is a failed store read, `503`, as for the other declaration reads
(`invoke.ts:566-606`).

### 4. Discovery and meta

- `runs-as-owner` joins the features while the option is on (`core.ts:445-476`).
- The descriptor's `verb` object carries `runsAs: "owner"` for a verb that runs as its owner, in discovery and in `meta`
  (P l.1761). `entryOf` (`verbs.ts:244`) passes unknown declaration members through, so `runsAsBy` joins its `taken`
  list and the subject is never shown. A verb that runs as its caller has no `runsAs` member.
- A held record (section 1) is not listed. The MCP facet's `list_verbs` shows the same descriptor (ADR 0017).

### 5. Identity per frame

The switch sits in `frameBody` (`invoke.ts:495`), which every entry shares: an HTTP root, `/mcp` `invoke_verb`,
`core.invoke`, a composed child, a verified delivery and an accessor that ADR 0039 dispatches. In order:

1. Resolution, the composed call's checks and the `execute` check, unchanged, against the frame's incoming principal:
   the request's principal at a root, the calling frame's principal for a child (P l.1756-1757, P l.1447-1449, ADR 0010
   section 2 step 6).
2. The declarations read and the existing holds, then section 1's hold and section 3's record checks.
3. Section 7's write-scope refusal.
4. The switch. The frame's principal becomes the owner principal: a frozen object whose `sub` is the owner and whose
   `roles`, `groups`, `scopes` and `claims` are empty (P l.1642-1656). It carries no full-authority mark, so ADR
   0027's `operator` is never asked about it and the scope `identity:disclose` cannot reach it.
5. `requiresFeatures` and every later step, as today.

Which principal each concern reads:

| Concern                                                             | Principal               | Rests on                          |
| ------------------------------------------------------------------- | ----------------------- | --------------------------------- |
| object reads and writes, ACLs, the owner a free-path create records | the frame's (the owner) | P l.1750-1753                     |
| `execute` of a composed child                                       | the frame's             | P l.1443-1450                     |
| identity view: subject, kind, roles, scopes, groups, claims         | the frame's, attenuated | P l.1364-1366                     |
| `setSubject` and `setSubjectAt`                                     | the frame's subject     | O l.568-577                       |
| admission key                                                       | the request's           | P l.1759-1760, ADR 0036 section 2 |
| Idempotency-Key scope                                               | the request's           | P l.809-821                       |
| executor context `caller`                                           | the request's           | section 10                        |
| write scope's scoping caller                                        | the request's           | P l.1801-1804                     |

The own chain of ADR 0028 section 8 keeps its formula, `at.own && p.sub !== null && p.sub === rec.owner`, over the
switched `p`. A root that runs as its owner is on the chain. A child that runs as its owner, below a frame that did not
run as its own verb's owner, is not, so its `setSubject` needs consent. O l.585-589 exempts a call only when every frame
from the outermost one down runs as its verb's owner. restactd's ADR-0044 starts a new chain at every switch, which is
wider than that text, and this record does not copy it.

`frameView` keys its per-tree cache by owner alone (`identity.ts:162`), which holds only while every frame of a tree
has one principal. The key becomes the pair of principal subject and owner, length-prefixed so that no two pairs share
a key. Otherwise a frame that runs as its owner reads its caller's identifier from the cache, or the reverse.

The real caller is never surfaced. The identity view is the owner's. `invoker()` and `actor()` stay out of the import
(`identity.ts:186-187`). The input is what the caller sent, and the verb treats it as untrusted (P l.1762-1764). An HTTP
verb's view keeps its fixed deny of credential fields (ADR 0011 section 5).

### 6. Composition

A child of a frame that runs as its owner runs as that frame's principal, the attenuated owner, and its `execute` is
checked against it (P l.1443-1450). A child that itself runs as its owner switches again in its own frame, after its
`execute` is checked against its parent's principal. Below a switch no frame runs as the request's principal again.
`composeImport` already passes the parent frame's `p` (`invoke.ts:782-791`); ADR 0010 section 2's "the tree's
principal" reads "the calling frame's principal".

The tree's admission cell, fan-out, depth, deadline and log budget stay the root's (ADR 0036 section 2, ADR 0010
section 3). A switch changes no limit.

Native verbs (ADR 0040). A native handler composed below a switch receives the frame's principal, the
attenuated owner, never the request's; ADR 0040 section 2 calls it the tree's principal, which this record makes the
calling frame's. A native registration takes no `runs_as`, so a native frame never switches. A native frame breaks the
own chain (ADR 0040 section 12), and a frame below it that runs as its owner is off the chain by section 5's rule. ADR
0040 carries an amendment line saying so.

Composition is advertised on the Node pool only (ADR 0010, amendment of 2026-11-29). Elsewhere a root still runs as
its owner. Amended 2026-12-15 (#614): the pool on Deno and Bun advertises it too (ADR 0010, amendment of 2026-12-15).

Amended 2026-12-12, for #503 (Nathan Byrd): below a switch, a composed verb runs only code its own owner wrote with
full authority. A frame runs with lent authority when it switched to its owner or any ancestor did. A composed child
in such a frame that does not run as its owner itself is checked before it runs, after its `execute`:

- its record's `codeBy` absent or not its `owner`: `503` `unavailable` with the detail "a composed verb's code was
  not written by its owner, so it cannot run with lent authority now";
- its record's `codeFullAuthority` anything other than `true`: `403` `delegation-bound` with the detail "a composed
  verb's code was not written with its owner's full authority, so it cannot run with lent authority; its owner saving
  it again ends this".

Nothing of the child runs and the parent sees the refusal as the call's error, which it can catch. Every code write
sets `codeFullAuthority: true` beside `codeBy` (ADR 0034), in the same store write, when its principal carries ADR
0027's full-authority mark, and removes it when the principal is delegated. A policy write and an artifact repin keep
it. A child owned by another principal, such as a shared library verb, runs as before when its owner wrote its code.
Section 3's check covers the switched verb itself; this one covers what it composes.
A native verb (ADR 0040) is exempt: its handler is host code in a registry built once and frozen, so no write can
replace it, and a stored record at its key is never resolved (ADR 0040 section 3). An upload that shadows a native
verb at a more specific pattern is a stored record and is checked.

The mark records full authority, so a missing one refuses: a store that drops the member, or a record written before
it existed, fails closed, as a missing `codeBy` does. A custom `VerbStore` must keep `codeFullAuthority` as it keeps
`codeBy` (amended 2026-12-13, Nathan Byrd; the first text recorded a delegation mark, which a store that dropped it
would have read as full authority).

Amendment by ADR 0043 (2026-12-15), for #634, accepted by Nathan Byrd 2026-12-15: a reach check runs
before the check above. A child whose owner is neither the lender nor the owner the calling verb's `callOwners` pinned for
the admitting edge is `503` `unavailable` before this section's `503` and `403`, so a verb another principal deployed at
a declared edge never runs with the lent authority.

Why: section 2 lets a `write` grantee replace a verb that runs as its caller, and the 2026-12-07 amendment lets a
delegated credential do so. Without this check either could replace a child that an owner-run verb composes and have
that code run with the owner's authority whenever anyone calls the parent. restactd marks only writes that leave the
written verb running as its owner, so the same path is open there (restact/restactd#2137).

### 7. Write scope

ADR 0035 section 3's carrier gains the scoping caller's subject beside the scope. `serve` and the MCP tool call set it
from the authenticated principal; `core.invoke` sets no scope. The refusal (P l.1819-1828):

- When a scope is in force and the record runs as its owner and that owner is not the scoping caller's subject, the
  frame is `403` `forbidden` with the fixed detail "this verb runs as another principal, outside the request's write
  scope". It sits at step 3 of section 5, before admission, the identity computation and the body read, so nothing runs
  and nothing is charged.
- At a root it is the response, which carries the `Restact-Write-Scope` echo as every response after the field's parse
  does (ADR 0035 section 5). For a composed child it is the `forbidden` error of the parent's call.
- It reads nothing stored at a write target. It needs only the callee's record, which the frame has read already.
- A frame that runs as its owner, when the owner is the scoping caller, runs and is bound: the object import checks its
  writes against the scope as for any frame (P l.1815-1819). Every frame that runs within a scope is therefore bound,
  and the object import's check (ADR 0035 section 4) needs no subject comparison.
- An anonymous scoping caller owns no opted-in verb (section 2), so under a scope every opted-in frame is refused to it.
  That covers a verified delivery whose sender adds the field.

Amended 2026-12-13, for #503 (Nathan Byrd): for a verify-gated root, ADR 0032 section 5's delivery preflight (step 2's
route `403`, the declared-length `413` and the admitted body read) comes before this refusal. Nothing else does: no
signature check, no ledger claim, no webhook-account charge and no identity HMAC. Moving the refusal ahead of the
preflight would put it before the `execute` check, so a caller `execute` refuses would learn that the verb runs as its
owner, and it would reverse ADR 0032 section 5's order. The refusal also covers a delivery whose signature has not been
checked yet.

### 8. Webhook deliveries

ADR 0032 step 9 sets the anonymous principal (`invoke.ts:694`). For a verb that runs as its owner it sets the owner
principal of section 5 instead (H l.1084-1088). For a verify-gated root the switch happens there, at step 9, and not
at section 5's step 4, so steps 4 to 8 run as today. The `execute` policy is still evaluated against the principal the
request authenticated as, at step 3. The run and its composed children stay charged to the owner's webhook account key
(ADR 0036 section 17). Such a delivery writes where its owner may, and the comment at `objectImport.ts:548` changes
with the code. Every verify-gated verb admits the anonymous principal (`verbs.ts:722`), so each deployment of one
that runs as its owner carries section 2's warning.

Where the bytes such a delivery stores are counted is escalation S1. The cells that pin a delivery's writes wait for
its ruling.

Amended 2026-12-13, for #503: S1 was approved on 2026-12-05, and the delivery-write cells are in
`packages/core/test/runsAsQuota.test.ts` and `runsAsWebhook.test.ts`.

### 9. Quota accounting

- Compute: admission charges the root's real caller (ADR 0036 section 2), and a verified delivery the owner's webhook
  account (ADR 0036 section 17). A switch changes neither (P l.1759-1760).
- Storage: ADR 0033 charges an object's recorded owner, and at a free path the principal the write records as owner,
  which in a switched frame is the verb's owner. A caller that runs such a verb can therefore grow its owner's object
  count and bytes through the owner's code. Whether P l.1759's "compute cost" includes stored bytes is escalation S1;
  this record proposes that storage follows `$owner`, as the object count does under H l.1067-1068.
  Amended 2026-12-13, for #503: escalation S1 was approved on 2026-12-05, and the core charges stored bytes to `$owner`
  (`runsAsQuota.test.ts`).
- Verb quota: a frame deploys nothing.

### 10. Idempotency, admission and the executor context

- The Idempotency-Key claim (ADR 0029 section 3, `invoke.ts:740`) is scoped to the request principal's subject, and is
  taken only when that principal has one. Scoped to the owner, two callers sending one key would replay each other's
  result, and every anonymous caller would share the owner's key space (P l.809-821). Today's condition reads `p`,
  which the switch would change, so the claim reads the request's principal instead.
- Admission is unchanged: the tree's cell (ADR 0036 sections 2 and 14).
- `executors.begin` (`invoke.ts:800`) keeps `caller` as the request principal's subject, and adds `runsAs: "owner"`
  for a frame that switched, so an operator's executor event says who asked and as whom the code ran.
  `ExecutorContext` gains that optional member. The context reaches the host only, never a verb.

### 11. Other surfaces

- `/mcp` `invoke_verb` and `core.invoke` reach `frameBody` and switch the same way.
- `path()` reads the object the call addressed, never one of the owner's (O l.517-519). The switch changes the
  principal, not the bound object.
- An HTTP verb may run as its owner. Its view and response rules are unchanged.
- Data-property ACLs and `readers:` (ADR 0018) are evaluated for the frame's principal, as for any frame.
- A switched frame deploys nothing, and its principal has no full-authority mark, so ADR 0027's root-scope rule is
  untouched.
- Under `strict` binding an object `DELETE` is `409` `object-binding` while a record anchored there carries `runsAs`, on a
  host without the option too, and names the verbs to delete first (ADR 0027 section 7).
- An accessor that ADR 0039 dispatches switches in `frameBody` like any frame, and section 7 applies to it.

## Threat model

An attacker can control a verb's code (any principal that may deploy), a request (any caller) or an object value.

- A deployer lends only its own authority. Ownership is fixed (P l.1699-1718) and restact-js has no reown act, so the
  owner a verb runs as is the principal that opted in, and `runsAsBy` stops a record that another writer changed. A
  deployer cannot turn the opt-in on for another's verb, or replace the code of another's opted-in verb, even with a
  `write` grant (section 2). A delegated credential cannot lend more than it holds (section 2). The code runs with the
  owner's subject alone, so a `role:`, `group:`, `scope:` or `claim:` matcher that admits the owner's own credential
  does not admit its code (P l.1642-1656). restact-js accepts no `deny` rules, so attenuation only narrows.
- A caller gains only what the owner's code does with its input. It passes the `execute` policy as itself
  (P l.1756). It cannot steer which code runs, since resolution ignores policy (`path.ts:173`). It never holds the
  owner's credential, and it cannot spend the owner's call or byte share, since admission charges the caller
  (P l.1759). It can grow the owner's stored objects through the owner's code (section 9), which the owner bounds by
  what its code writes and the host by `ownerQuota`. It cannot replay another caller's keyed result (section 10).
- The opted-in verb is a confused deputy by construction: it receives caller-controlled input and holds more authority
  than its caller. That is the owner's choice and burden (P l.1762-1764). The descriptor shows `runsAs`, and the deploy
  warning names the case where anyone may trigger it.
- A caller that invokes another principal's opted-in verb hands its input to code that can keep it wherever that owner
  may write. The descriptor says so before the call, and a request under a write scope cannot enter such a frame
  (section 7).
- An object value read with the owner's authority is untrusted input to the owner's code, as for any verb.
- A parent cannot confer authority on a child. A child that switches gets its own owner's authority, which that owner
  lent to every principal its `execute` admits, the calling frame's included (P l.1443-1452).
- The verb never sees the real caller (section 5). The executor context reaches the host only.

No frame acts beyond its caller's authority except with the authority an owner lent, behind three gates: the host
option, the owner's opt-in per verb, and the verb's `execute` policy evaluated against the real caller.

## Runtimes

The change is core logic in `frameBody`, the deploy path and discovery. It adds no worker thread, no runner import and
no store method, so it runs the same on Node, Cloudflare Workers, Deno and Bun, with the in-memory store and store-sql.
A composed switch needs composition, which only the Node pool advertises (ADR 0010); a root switch works everywhere.
Amended 2026-12-15 (#614): the pool advertises composition on every runtime (ADR 0010, amendment of 2026-12-15).
The smoke suites (`smoke:deno`, `smoke:bun`, `smoke:workerd`) each gain one root call of an opted-in verb that writes
an object its caller may not. No new dependency.

## Alternatives considered

- On by default. Every deployer could lend its authority to any caller on a host whose operator never chose it. Lost to
  the rule that a feature widening authority is refused by default.
- A host predicate over who may opt in, like ADR 0027's `operator`. Finer, at the cost of more surface; the host switch
  and the owner's opt-in per verb gate it already, and a predicate can be added later beside the boolean. Lost for now.
- A store column or VerbStore member for the flag. A store-sql migration and a change to every store for one boolean.
  Lost to the declarations member.
- No `runsAsBy`, trusting fixed ownership. A store another writer changed could run code as a principal that never
  opted in. Lost to ADR 0032's precedent.
- The owner's full principal instead of an attenuated one. Breaks P l.1757-1758 and lets the roles and claims of the
  owner's own credential reach code. Lost.
- Idempotency-Key and admission keyed on the owner. Replays across callers, and callers could spend the owner's share
  (P l.809-821, P l.1759). Lost.
- Keep an omitted `runs_as` on a replacement, as `verify` is kept. It leaves a set-uid bit the owner did not restate,
  and every other declaration re-declares. Lost, subject to choice 3 and S2.
- restactd's own chain, restarted at every switch. Wider than O l.585-589. Lost.
- Compare subjects at each write in the object import instead of refusing entry. The draft's rule is the entry
  refusal, which also leaves every running frame bound. Lost.

## Consequences

- With the option off nothing changes on the wire: `runs_as` stays a `400` and discovery is unchanged.
- With it on, against the nightly-20261214 pin, the core pass turns AUTHZ/RUNS-AS-OWNER, AUTHZ/OWNER-GIVER-CODE,
  OPT/WSCOPE-RUNS-AS-OWN, OPT/WSCOPE-RUNS-AS-OTHER and OPT/WSCOPE-RUNS-AS-OTHER-COMPOSED from SKIP to PASS:
  `EXPECTED_PASSES` 128 to 133 (134 at nightly-20261214), `EXPECTED_SKIPS` 70 to 65 (with ADR 0041's `verb-schemas`), and `REQUIRED_FEATURES`
  gains `runs-as-owner`. The accessors pass also runs OPT/WSCOPE-PATCH and the three OPT/WSCOPE-RUNS-AS- cells (12
  PASS at nightly-20261214). COMPOSE/PATTERN-RAO stays skipped for `compose-patterns`.
- `frameBody` carries two principals, the request's and the frame's. A test pins each row of section 5's table.
- The pairwise cache key changes (section 5).
- An owner's stored objects can grow from callers' runs of its verbs (section 9).
- ADRs 0007, 0009, 0010, 0011, 0028, 0032, 0033 and 0035 each carry an amendment line naming this record.
- The core README documents the option and what it lends, `runs_as`, the warning, the write-scope refusal, the
  storage note and that a verb never learns its invoker.

## Choices for a maintainer

Ruled 2026-12-05 by Nathan Byrd: the recommended option for each of 1 to 5.

1. The option: `runsAsOwner: true` (recommended), or a predicate over the deployer. Cost of the boolean: every
   principal that may deploy may opt in.
2. Who may opt in: the owner holding ADR 0027's full-authority mark (recommended), or any credential with the owner's
   subject. Cost: an owner whose provider issues only `act`-carrying credentials cannot opt in.
3. `runs_as` values and an omitted value on a replacement: `owner` and `caller`, with omission re-declaring as caller
   (recommended), or omission keeping the stored value as `verify` does. Tied to S2.
4. A deployment that leaves a record running as its owner with an `execute` that admits the anonymous principal:
   warn (recommended, H l.866-868), or refuse unless `exec` is stated. Cost of warning: an owner who ignores it lends
   its authority to anyone.
5. A record whose `runsAsBy` is not its owner: `503` with a fixed detail (recommended, as ADR 0032 step 5 refuses
   `owner-changed`), or `500` `internal`.

## Spec escalations

Both approved by Nathan Byrd on 2026-12-05 with the proposed text below. restact-js builds to that text.

S1. Stored bytes of writes made with the owner's authority. H l.1066-1068 counts "the bytes of content they store" in
a delivery's cost, and H l.1071-1073 forbids attributing that cost to the account the owner's own requests draw on,
while an object's count follows its `$owner` (H l.1067-1068). ADR 0033, and restactd's ADR-0152 and ADR-0161 D20, hold
stored bytes against the object's `$owner`, which here is the verb's owner and its own `ownerQuota.objectBytes`. For an
ordinary call, P l.1759-1760 keeps "compute cost" with the real caller without saying whether stored bytes are part of
it. Proposed text, in H's cost paragraph and beside P l.1759: "A count of objects or of their bytes that a server keeps
per owner is not part of this cost; both count for the object's `$owner`."

S2. The `runs_as` vocabulary. P names only `runs_as=owner` (P l.1223, P l.1751). H l.865 speaks of a deployment that
"states `runs_as`" without naming another value, and neither says what an omitted `runs_as` means on a replacement.
P l.1126-1129 lets a server's documentation define the parameter, so restact-js can proceed on choice 3, but a portable
deployment (P l.1093-1095) needs one vocabulary. Proposed text for P's reference-profile list: "`runs_as` (`owner`, or
`caller`, the default; under `runs-as-owner` only), re-declared by a deployment through this profile." Does not block
if the maintainer accepts choice 3 as restact-js's documentation.

## Slices

Each slice is one test-engineer dispatch that writes the failing tests, then one ts-engineer dispatch, then review.

1. R1, deploy surface and record: the option, `runs_as`, the replacement and code rules, `runsAsBy`, the hold, the
   descriptor and the token (sections 1 to 4).
2. R2, the frame switch: the owner principal, the table of section 5, the own chain, the pairwise cache key,
   composition, the Idempotency-Key scope and the executor context (sections 5, 6 and 10). After R1.
3. R3, write scope and deliveries: the carrier's subject, the entry refusal, a delivery running as its owner (sections
   7 and 8). After R2; its delivery-write cells after S1.
4. R4, conformance and docs: the harness option, the counts, the smoke cells and the README. After R3.
