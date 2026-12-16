# 0043. Lent authority reaches only owners its lender chose

[Decision records](README.md) · [Running as the owner](../../packages/core/README.md#runs-as-owner)

Status: Accepted by Nathan Byrd, 2026-12-15, for #634: all eight defaults accepted as built (Q1 to Q8, under Rulings).
Proposed 2026-12-15. It amends ADRs 0010, 0038 and 0040 (listed under Consequences).

References: #634, #503, restact/restactd#2156 and its ADR-0197 (the rule this record maps), restactd's ADR-0196 (the
counterpart of ADR 0038 section 6), ADR 0010 (composition), ADR 0034 (writers), ADR 0038 (runs as owner), ADR 0040
(native verbs). Code references are to main at dcfd5cd9.

## Context

ADR 0038 section 6 lets a composed verb run below a runs-as-owner switch only when its owner wrote its code with full
authority. It does not ask whether the owner is someone the switched verb meant to reach. An exact edge resolves to the
deepest definition at the time of the call, so a verb of alice's with `runs_as=owner` and the edge `ws/1:render` reached
her `ws/{id}:render` when she deployed it. The owner of `/ws/1` (carol) can then deploy `ws/1:render`. It is deeper, so it
wins; carol wrote it with full authority, so section 6 passes; and carol's code runs with alice's lent authority. The twin
case is an edge that reached nothing at deploy and is answered later by a stranger.

restact-js has exact edges only, no hooks and no firings, so only this shadow case applies here.

## Decision

### 1. The rule

A frame runs on lent authority when it switched to its owner or any ancestor did (ADR 0038 section 6). A composed child
in such a frame that does not switch itself and is not native may run only if its owner is

- the lender, the principal of the incoming frame (below a switch, the attenuated owner), or
- the owner the calling verb's record pinned for the edge that admitted the call.

Anything else is `503` `unavailable` with the fixed detail "a verb in this request would run with lent authority, but the
verb it reaches belongs to another principal that neither lends this authority nor was chosen by the calling verb's
owner", the bytes restactd uses. It carries no `Retry-After`, runs nothing and charges nothing, and the parent sees it
as the call's error, which it can catch. A child that switches to its own owner is governed by section 6 as before.
A native callee is exempt, as in ADR 0038 section 6; an upload that shadows one is checked.

### 2. The pin

The record gains a top-level member, `callOwners`: a JSON object from edge key (the `callGraph` entry's `verb`, the same
string the compose import matches) to the subject that owns the definition the edge reached. A deploy writes it from the
resolve it already makes for edge kinds, one entry per edge that reached a definition with a string owner. An edge that
reached nothing, and an anonymous (null) owner, get no entry. An edge to the verb being deployed pins the deployer, or the
existing owner on a replacement.

- A code write (`PUT :code`) re-records it from the edges as they stand then, so the owner saving the code again vouches
  for what is in place. Edge kinds stay as ruling N3 fixed them. A write grantee's or a delegate's save records pins too,
  and that is harmless: section 6's writer check refuses the verb below a switch until its owner saves it again, and that
  save replaces the pins.
- A policy write and an artifact repin carry it (`replaced()`). A replacement that declares no edges has none.
- It is recorded whether or not `runsAsOwner` is on.
- A record without a usable one (written before this change, or malformed: not a plain object of strings) pins no one:
  the calling verb reaches only the lender's own verbs until its owner saves it again. A store that drops the member
  keeps it that way, since saving again cannot help.
- The pin comes from the immediate caller's record, for the edge that admitted the call, and is read once per frame. Pins
  chain through exact edges: a library the lender trusts is trusted for the owners it pinned.
- A native caller's records are frozen registry objects with no such member, so a native frame pins no one.
- A getter that throws is a failed store read, `503`, as for `codeBy`.

### 3. Where it sits

In `frameBody`, after the execute check and the declarations holds, and immediately before section 6's writer check, so a
delegated write to a shadow answers this refusal, which only the calling verb's owner can end. Pins ride on the call
(`FrameOpts.pinned`), set only by the compose import; no root entry carries one.

### 4. Nothing is shown

`callOwners` is in no discovery entry, `:verb/meta`, deploy answer, `:verb/policy`, MCP `list_verbs` or executor context,
and there is no feature token, option or wire change. A store keeps it as it keeps `codeBy`: in the `extra` column of
`@restact/store-sql`, with no schema change.

### 5. Residual risk

Saving a verb vouches for a shadow already in place. The pinned owner's definitions at every route its edge reaches are
trusted, and so are its own pins. Natives stay exempt. A host without the rule keeps the hole. A shadow created between a
resolve and its write is unpinned and refused, the safe direction.

## Rulings

Nathan Byrd ruled on 2026-12-15 that all eight defaults are accepted as built: Q1 a top-level `callOwners` member; Q2
`PUT :code` re-pins; Q3 the root keeps ADR 0023's clause after the fixed detail; Q4 a null owner is never pinned; Q5 a
self edge pins the new owner; Q6 the check sits immediately before the writer check; Q7 this record rather than a ninth
amendment to ADR 0038; Q8 always record.

## Alternatives considered

- A `declarations` member in place of the record member. Lost: every place that renders declarations must hide it, and a
  code write that re-pins would change declarations and drop `declBy`.
- An owner field on each `callGraph` entry. Lost: discovery shows the call graph, so it would name owners of routes the
  reader may not see.
- Pins at deploy only. Lost: a write grantee who redeploys the caller chooses its pins, and the owner's later code write
  would leave them standing.

## Consequences

- A verb that composes a foreign verb below a switch must be saved after the foreign verb exists, or its callee is
  refused. Fixtures that compose a foreign caller-run child below a switch carry a pin.
- A `PUT :code` on a verb with edges makes one header walk, as a deploy does, and a failed walk is a `503` there.
- `verbStoreContract` has a case a custom `VerbStore` must pass: `callOwners` round-trips through `put` and `get`. A
  store that drops it refuses foreign callees below a switch.
- ADRs 0010, 0038 and 0040 carry an amendment line naming this record.
- Docs: the core README (Runs as owner, and the store duty line), store-sql's README, the CHANGELOG, the ADR index.
- The cross-host cell for restactd and restact-js is a spec change for a maintainer in restact/restact, not part of this
  record.
