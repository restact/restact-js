# 0036. Admission

[Decision records](README.md) · [Admission](../../packages/core/README.md#admission)

Status: Accepted, 2026-12-04, for #248 and #301, with the twelve rulings of section "Rulings". It adds a pointer line to
ADR 0023 section 8, replaces a Consequences line of ADR 0024, amends ADR 0017 sections 2, 3 and 5, and adds an amendment
line to ADR 0032 and to ADR 0035.

Amended 2026-12-05, for #76: Chris's ruling of 2026-12-05 on section 17 (R11): a verified delivery's run and its body
bytes are charged to the verb owner's webhook account key, a key of its own with a caller-sized share, not to the
owner's own key.

Amended 2026-12-10, for #301, with ruling 33 of ADR 0023 (its Amendment, 2026-12-04; Nathan agreed 2026-12-09): fair
queueing in the scheduler closes the default-pool gap for one key. The places that called the runner tenant-blind now
say what holds: Ruling C, section 7's tenant-limits bullet and "Why A", the fourth residual risk, the Alternatives
entry on a tenant-aware runner ceiling, and the Consequences sizing bullet, which also says what stays open. The rulings
are unchanged.

Sections 1 to 6 record what was decided before the nine choices, each with its source. Sections 7 to 15 are the nine
choices posted on #248, in the same order, as ruled. Section 16 is the `/mcp` body within choice 6, ruled again, and
sections 17 and 18 are two choices that the review of this record raised. The options that lost are under Alternatives
considered.

References: #248, #301, #230 (item 14, ruling C), #247, #316 (the Workers half, under #314), #362 (the runner's
ceilings), #489 (the ledger), ADR 0003 (drivers and bounds), ADR 0010 (composition), ADR 0017 (MCP facet), ADR 0022
(request deadline), ADR 0023 (executor family, sections 5 and 8), ADR 0024 (process executor), ADR 0029 (request
ledger), ADR 0032 (webhook verification), ADR 0033 (owner quota).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md and "M l." draft-byrd-restact-mcp-00.md, both at
restact/restact 1abe770. Code references are to main at ecaaed3, and the ledger's to `packages/core/src/admission.ts`
as #489 holds it at 36ed464.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: sections 5, 10 and 14. A native function's
`ctx.unavailable` that a parent passes up keeps its `Retry-After`, with the detail `NOTHING_WRITTEN`, while the
tree-wide write count is 0 (ADR 0040 section 6). Admission's own refusals of a child are passed up as written. Under
R8 admission no longer follows every refusal that runs nothing, and a refused request can hold a claim: a native
verb's `maxConcurrent` `503` comes after admission and the `Idempotency-Key` claim, and releases the claim (ADR 0040
section 5).

Amended 2026-12-13, for [#586](https://github.com/restact/restact-js/issues/586), with rulings 34 and 35 of ADR 0023
(its Amendment, 2026-12-13): when no executor can free until a queued composed child starts, the scheduler refuses one
such child `unavailable`, and it gives the pool's last free executor to a queued composed child of a tree that holds one
before any root. Section 4's executors bullet and the Consequences sizing bullet say what holds. The rulings are
unchanged.

Amended 2026-12-15, for [#593](https://github.com/restact/restact-js/issues/593), with ruling 36 of ADR 0023 (its
Amendment, 2026-12-15): a late grandchild no longer runs past the key's share. The scheduler ends a job's later jobs of
the same token when it settles and refuses a nested job composed after that, so the Consequences line for the window is
removed. The rulings of this record are unchanged.

Amended 2026-12-22, for [#247](https://github.com/restact/restact-js/issues/247), with ADR 0024 slice 7: the Consequences
line on the process executor states that it takes `tree` and `maxRunningPerKey`. The rulings are unchanged.

Amended 2026-12-24, for [#911](https://github.com/restact/restact-js/issues/911): the `MCP-Protocol-Version` `400` in step 1
of section 16 now follows the body read, since its JSON-RPC answer carries the request's id. A request with an
unsupported revision is therefore authenticated and admitted first ([ADR 0017](0017-mcp-facet.md) section 3).

Amended 2026-12-30, for [#1094](https://github.com/restact/restact-js/issues/1094): `createPool`'s default `size` is 4,
not 2 ([ADR 0023, Amendment, 2026-12-30](0023-executor-family.md#amendment-2026-12-30-1094)). The rulings are unchanged.

## Context

#248 asks for global and per-tenant limits on retained bytes and outstanding work, reserved before a large buffer is
kept or expensive work starts, and released exactly once on completion, rejection, expiry, close or executor loss. It
asks for a second tenant shown to make progress, and for the overload answers and the operator's sizing to be
documented.

The runner half is #362. On `createPool`, `maxQueue` counts queued jobs and jobs waiting on a cold load, and
`maxQueuedBytes` (256 MiB by default, 16 MiB at least) counts their bytes. Both are reserved before any copy, and a call
over either is `unavailable` before it starts (ADR 0023 section 8, slice 3). `createProcessPool` takes the same two
options (ADR 0024 section 1). These ceilings are server-wide and blind to tenants.

The core half remains, with #301. A tree holds at most 8 frames (ADR 0010 section 3), and a frame holds its executor
while it runs and while it waits on a child, so the default `maxWorkers` of 9 (`pool.ts:117`) and `maxProcesses` of 9
fit one deepest tree and one spare, though a flat call waits for one of the pool's `size` running places (2 by default,
`scheduler.ts:405`), and that figure is what binds the calls that compose nothing (ADR 0010 section 4, ADR 0024 section 1). The process executor starts a child for
every frame (ADR 0024 section 1), at about 200 ms of CPU each (ADR 0023 section 8). One caller can therefore hold every
executor, with one deep tree or several shallow ones, while every other caller's calls queue until their deadlines: "one
caller can hold the process pool: availability, not confidentiality" (ADR 0023 section 8, ADR 0024 Consequences).
Amended 2026-12-30 ([#1094](https://github.com/restact/restact-js/issues/1094)): `createPool`'s default `size` is 4.

The draft has the two codes: `quota` (`429`), "per-tenant quota or rate exceeded" (P l.2083), and `unavailable` (`503`),
"a server-wide capacity is full" (P l.2106). A server "MAY apply per-tenant quotas" (P l.1416-1417) and "SHOULD enforce
per-tenant quotas with fail-closed circuit breakers and spending caps applied before dispatch to any metered back end"
(P l.2394-2395). The order of refusals for a `:verb` path (P l.685-700) ranks neither code. Both codes exist for every
request, and admission adds no member to discovery or to a response, so this record changes no standard text and needs
no feature token. Its off-switch is the option of section 7.

## Decision

### 1. In the core, in front of every driver

Ruling C (Nathan, 2026-11-24, on #230 item 14 and on #248): "an admission controller in the core, in front of every
driver, accounting bytes and tenant". Only the core knows the verified caller. "The low-level runner keeps a global
ceiling of its own" (the same ruling); #362 built it, and its queue and byte
limits stay blind to tenants (ADR 0023 section 8; the scheduler's share per key, ruling 33, aside).

Admission only admits or refuses. It grants no authority, so nothing it does lets a call exceed its caller's.

### 2. Who is charged

- Work is charged to the verified caller's subject, anonymous callers share one bucket, and a composed call is charged
  to its root caller (ruling C). A build is charged to the caller that leads its flight (ADR 0023 section 8).
- The key is taken once per tree from the root's validated principal. It is never read from request input, and nothing a
  verb or a later frame does changes it.
- A verified webhook delivery's run is the one exception: once its signature verifies, it is charged to the verb owner's
  webhook account, a key apart from the owner's own, and its body read before that to its sender (R11, section 17).

### 3. When a reservation is taken and released

- It is taken before the body is read, and released when every frame of the tree has settled, or at the expiry (ADR 0023
  section 8).
- The expiry is for a driver that breaks promise 1 of ADR 0023 section 1. A frame on a store that never answers settles
  anyway, since each store call is raced against the request deadline (ADR 0022 section 4).
- Bytes the core no longer waits for are uncounted: those of a store or driver call it has stopped waiting for, and
  those of a shared build after its leader stops waiting, since no request ends that build's compile and bookkeeping
  writes (ADR 0022 ruling 7).
- A parent that dies, or forges an outcome, while its callee runs frees nothing early (ADR 0023 section 8). The core
  releases each frame when that frame settles, never on a driver's word.

### 4. What the limits bound

- The tenant limits bound "the executor slots and starts that one root principal's trees, and anonymous callers
  together, may hold at once, counted in the core's admission over each root's slot-holding frames; the runner's ceiling
  stays blind to tenants" (ADR 0023 section 8, #301; ruling 33 gives the scheduler a tenant for its share, not
  for the queue and byte limits).
- Starts are bounded through slots: a frame holds one executor, and the process executor starts one child for it (ADR
  0024 section 1). A warm spare has never run a guest (the same section), so it counts against no key.
- Executors are not such a ceiling. A call that finds none free queues under its deadline, a composed child too (ADR
  0023 section 8, ADR 0003, ADR 0010 section 4). The pool's last free executor goes to a queued composed child of a tree
  that holds one before any root, and when no executor can free, the scheduler refuses one such child `unavailable` (ADR
  0023, Amendment, 2026-12-13). The core refuses only over its own limits, never because executors are busy.
- The tree limits stay constants: depth 8 and fan-out 16 (ADR 0010 section 3).

### 5. The answers

- A caller over its own limit is `429` `quota`, and the server over its total is `503` `unavailable` (ruling C; P
  l.2083, P l.2106).
- A wait that admission adds goes through the deadline gate of ADR 0022 section 4. The deadline coming first answers
  `504`, or `408` while the body is still arriving (P l.1415-1416), and the wait's own limit answers `429` or `503` (ADR
  0022 section 8). Admission has no clock or timer of its own.
- A root refusal is "nothing ran" and carries `Retry-After: 1`, the `429` and the `503` alike (R5, section 11). A frame
  that can never fit is `413` and carries none (R12, section 18). ADR 0023 section 5 and its ruling 31 put `Retry-After`
  only on a "nothing ran" `unavailable`; R5 extends that to admission's root `quota`. A child's refusal that its parent
  passes up is "may have written" and carries none (R4, section 10; ADR 0023 section 5).
- Over `core.invoke`, and in a tool result over `/mcp`, there is no `Retry-After`, and the problem `detail` is the only
  signal until restact/restact#208 (ADR 0023 ruling 31). A `/mcp` request's own admission comes before its body is read
  and answers over HTTP, `Retry-After` included (R10, section 16).

### 6. The ledger, as built

`packages/core/src/admission.ts` (#489) holds the counting. It reads no request, no driver and no clock of its own, and
the package does not export it.

- Its limits are parameters: `maxBytes` (the server's total), `caller` and `anonymous` (each `{ calls, bytes }`),
  `graceMs` (how long past a tree's deadline its frames may stay counted) and `now` (the clock that a tree's
  `deadlineAt` is on). No default is fixed there (section 7). An `Infinity` limit counts and never refuses.
- `callerKey(principal, configured)` gives the verified subject under a prefix, so that no subject can name the
  anonymous bucket, or the one anonymous key for `sub: null`. Roles, groups, scopes and claims do not change it. With
  `configured` false it gives no key, as R2 rules (section 8).
- `tree(key, deadlineAt)` opens a tree for one root call. `enter(bytes)` admits a frame or refuses it, `{ by: "caller"
  }` or `{ by: "host" }`. `charge(bytes)` adds bytes to a live frame or refuses in the same way, and a refused charge
  keeps what the frame already held. `release()` frees the frame.
- A frame counts one call and its bytes against its tree's key, and its bytes against the total. A tree with no key
  counts bytes against the total only.
- The caller's limit is checked before the server's, so a frame over both is refused by the caller, as R5 rules (section
  11).
- #489 was written before the rulings, and comments in `admission.ts` mark the two points above Open. R2 and R5 settle
  them as built, and the wiring PR (slice 3) resolves those comments.
- A refusal counts nothing. Release is idempotent and nothing goes negative. A key's entry is deleted at zero, so the
  map does not grow with callers.
- A tree is expired strictly after `deadlineAt + graceMs`. Every `enter` and `charge` first releases the frames of every
  expired tree, whatever its key and keyless trees included. The trees sit in a heap ordered by deadline, so the sweep
  touches only expired trees, and it releases each frame once.
- It fails closed: an `enter` on an expired tree, and a `charge` on a released or expired frame, are refused by the host
  and count nothing.
- A byte count that is not a non-negative safe integer, a deadline that is not finite, and a grace that is not a
  non-negative safe integer are each a `RangeError`.
- Its tests are AD01 to AD21 and AD40 to AD44 in `packages/core/test/admission.test.ts`, with a seeded property test
  checked against a reference model.

### 7. Names and defaults

Choice 1 on #248, ruled A (R1). One `createCore` option, on by default, `false` to turn it off:

```ts
admission: { maxBytes: 268435456, caller: { calls: 8, bytes: 67108864 }, anonymous: { calls: 8, bytes: 134217728 } }
```

`calls` is the verb calls held at once, composed ones included (section 9); `bytes` is what they hold (section 12);
`maxBytes` is the server's total. The numbers are whole, `calls` at least 1 and every byte figure at least 16 MiB, the
floor of the runner's `maxQueuedBytes`, so one call at the 12 MiB input cap (`invoke.ts:65`) fits, though not with a
component artifact over 4 MiB beside it, which is `413` (R12, section 18). A wrong type is a `TypeError` and a number
out of range a `RangeError`, as is a `caller.bytes` or `anonymous.bytes` over `maxBytes` (R12). The grace of section 6
is a constant, 2 s past the tree deadline, and not an option.

Cost: a caller with more than 8 calls at once gets `429` where it queues today. The limits are per key, not per
attacker: one key holds at most 8 of the 9 default executors, but the anonymous bucket and one account together hold all
9, and every other caller's calls then queue until their deadlines (section 4). The sizing rule under Consequences
therefore counts the anonymous bucket as a caller. A `calls` below 8 caps that caller's tree depth: a chain deeper than
`calls` is refused `429` midway (section 10), where the depth limit answers `508` only at a ninth frame. The byte share
can bind before `calls` does: a component's frame holds its artifact and its input (section 12), so 64 MiB holds 8
frames of a component whose artifact and input come to 8 MiB, and fewer of a larger one.

Why A: the bound #301 asks for holds on every host that does not opt out, at defaults that still let one caller's
deepest tree run. Admission's counts alone do not keep one key from holding the default pool: two spinning calls fill
its `size` of 2. The scheduler's share per key does (Consequences).
Amended 2026-12-30 ([#1094](https://github.com/restact/restact-js/issues/1094)): `createPool`'s default `size` is 4.

### 8. Anonymous callers

Choice 2 on #248, ruled A (R2). One shared bucket is ruled (ruling C), and it applies only when the principal provider
is configured. An open host has no callers to tell apart, so there a tree has no key, and only `maxBytes` and the
runner's ceiling apply. A credential that fails is `401` before admission and spends nothing, over `/mcp` too, where it
comes before any byte is read (R10, section 16). This is what `callerKey` does (section 6). Cost: an open host bounds no
caller's calls, so one client of an open host can still hold every executor.

Why A: on an open host every request comes from one anonymous party, so a per-caller bound has nothing to be fair
between, and applying the bucket there would turn ordinary local load into `429`.

A verified webhook delivery's run is charged to its verb owner's webhook account, and its read to its sender (R11,
section 17); on an open host neither has a key.

### 9. What holds a slot

Choice 3 on #248, ruled A (R3), asked because the process executor's driver has not landed. Every verb call holds a
slot, from its admission until it settles, on every runner. It never under-counts, needs no driver seam, and does not
change when the process driver lands, since that driver runs one child per call. Cost: a call queued in the runner, or
waiting for a build, counts before it holds an executor, so a caller at its limit is refused a little early; and on the
in-process runner, where no call holds an executor, calls are counted all the same.

Why A: it is exact for a frame that holds an executor, errs only toward refusing, and leaves the driver contract
unchanged.

### 10. A composed call past the limit

Choice 4 on #248, ruled A (R4). The child is refused at once to its parent, `quota` for the caller's limit and
`unavailable` for `maxBytes`. It is raised in the tree like any composed call the server refuses (P l.2131-2133), so the
verb can catch it and carry on. A parent that passes it up makes the root answer `429` with "the verb may have written"
and no `Retry-After`, as a passed-up `503` is answered (section 5). The server raised the `quota` in the tree, so the
root's `429` is one the server attests (P l.2127-2136). Cost: the deep trees of a caller at its limit fail midway, after
the earlier frames' writes. Under R8 (section 14) the refused child has passed the cycle, depth and fan-out checks, so
it counts toward its parent's 16 calls (ADR 0010 section 3).

Why A: it is the one option that bounds frames without a deadlock, and its answer follows the rule already in place for
a refused child.

### 11. The root's refusal

Choice 5 on #248, ruled A (R5). At once, with no queue. When the caller's limit is full: `429` `quota`, `Retry-After: 1`
and "nothing ran". When `maxBytes` is full: `503` `unavailable`, `Retry-After: 1` and "nothing ran". The caller's limit
is checked first, as the ledger does (section 6), so a caller over both is told about the limit it can act on. Over
`core.invoke` the detail says the same, without `Retry-After`; over `/mcp` the request's refusal is an HTTP answer
before its body is read, `Retry-After` included (section 5, R10). The details are fixed sentences that name no principal
and no figure, built with `NOTHING_RAN` and `MAY_HAVE_WRITTEN` (`texts.ts:6-7`), and their causes differ from the owner
quota texts of ADR 0033 and the webhook account text of ADR 0032. At the webhook account's limit the `429` says "the
owner's webhook account has too many deliveries in flight" (`WEBHOOK_FULL`, `texts.ts`), as the draft requires. Cost: a
burst from one caller is refused where a queue would smooth it. A call whose own bytes can never fit is `413` (R12,
section 18).

Why A: a refusal holds nothing on the server, and `Retry-After` gives the client the wait that a queue would hold for
it.

### 12. Which bytes count

Choice 6 on #248, ruled A (R6). A call's input (its body or query input, or its composed input) and, for a component,
the artifact handed to the driver, each for the call's life; a build's leader also holds its component while it leads. A
declared `Content-Length` is checked before any byte is read: over the 12 MiB input cap it is `413`, under the cap but
beyond the caller's or the server's room it is `429` or `503`, and beyond the share or `maxBytes` itself it is `413`
(R12, section 18). Without one, bytes are charged as they arrive, through the `refuse` hook that `readBytes` already has
(`objects.ts:457`), and the read stops at the first chunk that does not fit. Outputs, object values and log lines are
not counted, since each has its own cap. Cost: on a driver that shares one copy of an artifact between calls, the count
overstates the memory held, and for a large component the byte share binds before `calls` (section 7).

The `/mcp` body is R10's (section 16). It replaces R6's posted sentence, which charged that body to the anonymous bucket
on an authenticated host.

Why A: it counts what a call holds for its whole life and what no other cap bounds in sum, at the two points where those
bytes arrive.

### 13. Which requests are admitted

Choice 7 on #248, ruled A (R7). Everything that reaches a driver: an invocation over HTTP, over `/mcp` `invoke_verb` and
through `core.invoke`; a deploy's `validate` or `compile`, charged to the deployer; and a build, charged to its leader
(section 2). Object data bodies, each at most `maxObjectBytes`, are not admitted, and a follow-up issue holds that if it
is wanted. Over `/mcp` the scope is wider: R10 admits every `POST` before its body is read, whatever message it holds
(section 16). Cost: the bytes of concurrent object writes are bounded per request by `maxObjectBytes` and in sum by
nothing in the core, so an adapter's or proxy's own limits are the bound there.

Why A: it is ruling C's scope, and it covers every path that starts an executor.

### 14. Where the root check sits

Choice 8 on #248, ruled A (R8). After every refusal that runs nothing (`404`, `403`, `405`, `501` and the anonymous
`401`, and for a composed frame the cycle, depth and fan-out checks of ADR 0010 section 3), and just before the body is
read. In `runFrame` that is after the composed call's `admit` step (`invoke.ts:543`) and before the identity computation
and `o.input()` (`invoke.ts:563`). A refused request takes nothing and computes no identity, and today's refusal order
holds. The Idempotency-Key claim comes after the body (ADR 0029 section 3), so a refused request holds no claim. Cost: a
caller at its limit that repeats a keyed action gets `429` instead of the stored answer, and gets that answer only on a
later retry.

Two requests take another order, each under its own ruling. Over `/mcp` the route is in the body, so an `invoke_verb`
call's `404` and `403` come after admission (R10, section 16). A webhook delivery's body is read at ADR 0032's step 1,
before step 2's route check and step 3's authorization, so its read is admitted before those refusals (R11, section 17).

Why A: admission then counts only work that will run, and adds no step to the draft's order of refusals.

### 15. The records

Choice 9 on #248, ruled A (R9). This record holds the rulings, and ADR 0023 section 8 has a pointer line to it, added
when it was accepted. ADR 0024's Consequences line "Until #248's tenant limits bound executor slots (ADR 0023 section
8), one caller can hold the process pool" is replaced by this record's bound, with an "Amended by ADR 0036" line there,
made once #457, which had that file open, had merged. #406's amendment of ADR 0024 is separate. Cost: until #457 merged,
ADR 0024 stated a gap that this record closes, and a reader learned so only through ADR 0023's pointer.

Why A: ADR 0023 keeps its accepted text with one line added, and ADR 0024 was not edited while #457 held it.

### 16. The /mcp body

Choice 6 on #248, ruled E (R10). R10 replaces R6's posted sentence, which charged the `/mcp` body to the anonymous
bucket on an authenticated host, and the approval of 6D that replaced it the same day; both are under Alternatives
considered.

Before R10 the body is read before `tools/call` authenticates (ADR 0017 sections 2 and 3, `mcp.ts:181-182`). It is
bounded per request by `mcp.maxRequestBytes`, 4 MiB by default (`core.ts:392-393`), and it can be held up to the request
deadline.

A `/mcp` `POST` is authenticated from its header fields before its body is read, and the body is charged to the key of
the principal that gives: the caller's own share, the anonymous bucket for a request that carries no credential, and no
key on an open host (R2). A credential that fails is an HTTP `401` before any byte is read, whatever the message. In
`serve`, in this order:

1. The cross-origin `403`, the write scope's `400` on a request that is not a `POST`, the `405` and the
   `MCP-Protocol-Version` `400`, before `authenticate` as today. Each depends on the request alone.
2. `authenticate`, once for the request. A failed credential is `401`. The principal it gives is the one every message
   of the request runs as; nothing calls the provider again, and nothing carries the decision to another request (M
   l.116-119).
3. A declared `Content-Length` over `maxRequestBytes` is `413`, as ADR 0017 section 3 has it.
4. Admission: the request's root frame is entered under the key, with the declared length if there is one. A full share
   is `429` `quota` and a full `maxBytes` `503` `unavailable`, each "nothing ran" with `Retry-After: 1`, and a length
   beyond the share or `maxBytes` itself is `413` (R12). Each is an HTTP problem response, since no message has been
   read to answer in.
5. The read, charged to that frame as the bytes arrive (section 12), bounded by `maxRequestBytes` and cut at the request
   deadline (`408`, ADR 0022 ruling 5).
6. The message, answered as ADR 0017 sections 2 to 6 answer it, as the principal of step 2.

The body is the root frame's input, and an `invoke_verb` call runs in that frame. A `/mcp` call therefore counts one
call and its body once, a component's artifact is charged at the driver call as over HTTP, its composed children charge
the same key, and a chain of 8 over `/mcp` fits `calls: 8` as it does over HTTP. A refusal raised inside the call, such
as a child's `quota` or a `413` at the driver call, is a tool error with no `Retry-After` (section 5). The frame is
released when the message is answered and every frame of its tree has settled (section 3).

Messages that reach no driver are admitted as well, since the message is not known until the body is read: `initialize`,
`ping`, `tools/list`, a notification, and `tools/call` of `list_verbs`, `list_objects` or `get_object` each hold their
frame, one call and the body's bytes, until answered. This widens R7 (section 13), which admits only what reaches a
driver, for `/mcp` alone: a listing or an object read over `/mcp` is admitted where the same `GET` over HTTP is not.

ADR 0017 sections 2, 3 and 5 are amended to match, each with a note. What each message still does there: the JSON-RPC
checks, the schema check, the write scope's `400` tool error on a tool other than `invoke_verb` (ADR 0035 section 7),
and each tool's own refusals as tool errors carrying the problem the HTTP request would get.

Cost:

- Every `/mcp` `POST` calls the principal provider before its body is read, `initialize`, `ping` and `tools/list`
  included, which today never call it (ADR 0017 section 2). One whose credential fails is `401` where today it is
  answered, which M l.119-122 allows.
- A failed credential at `tools/call` is an HTTP `401` problem, not a tool error carrying one inside a `200` (ADR 0017
  section 5), which M l.121-122 allows. Admission's `429`, `503` and `413` at step 4 are HTTP problem responses too, and
  the draft allows no such form for them: its Parity text makes a refusal a tool error carrying the problem the HTTP
  request would get (M l.168-170). This is a stated parity gap, as ADR 0017 section 3 states its `413`: the refusal
  comes before the body is read, so there is no message to answer in. An MCP client meets these and the `401` as a
  transport error rather than as a tool result its model reads.
- The route is in the body, so an `invoke_verb` call's `404` and `403`, which R8 places before admission, come after it,
  and a caller at its limit gets `429` for a call that would have been `404`.
- A client's handshakes and listings count against its own `calls`: with 8 invocations in flight at the default, even
  its `tools/list` is `429` until one ends. Anonymous clients share the bucket's 8 the same way.
- The write scope's answers that depend on the message come after authentication, so with a failed credential the answer
  is `401`, where over HTTP the field's `400` still comes first (ADR 0035 section 2). ADR 0035 gains an "Amended by ADR
  0036" line.
- It departs from restactd's order, which reads the body first and which ADR 0017 kept (its Alternatives).
- Anonymous `/mcp` bodies share the anonymous bucket, so 8 slow ones refuse other anonymous callers `429` on every
  channel, as ruling C accepts, but no identified caller.

Why E: an unauthenticated flood then reaches only the anonymous bucket, at most 8 bodies at once, never every caller; a
failed credential spends nothing, as section 8 has it for HTTP; and an identified caller's `/mcp` bodies are bounded by
its own share.

### 17. Webhook deliveries

Choice 10, raised in the review of this record; Chris Byrd ruled B on 2026-12-04 (R11). Once ADR 0032 is built, a
verified webhook delivery runs with the anonymous principal's authority, whatever credential its request carried (ADR
0032 section 5, step 9). Under R2, `callerKey` gives no key on an open host, so there a delivery's read and run have
none, and only `maxBytes` and the runner's ceiling count them.

The body read is charged to the sender, as any request's body is: to its request's key, which is the anonymous bucket,
since providers send no credential. It is never charged to the owner. ADR 0032 reads the body at step 1, before step 2's
route check and step 3's authorization, because steps 4 to 6 need it, so R8's order does not hold for a delivery. The
read is still admitted before it is read: its frame is entered after resolution, the method checks and step 1's `413`
for a declared length over `webhooks.maxBytes`, and before the first byte. A delivery refused at steps 2 to 6 has held
that frame, one of the sender's calls and its bytes, until its answer, and has spent nothing of the owner's.

The run is charged to the verb owner's webhook account key, as ADR 0032 section 7 charges the owner's webhook account: a
key of its own (`w:` and the owner, which no caller's `s:` key or the anonymous key can equal) with a share the size of
a caller's, never the owner's own key (Chris, 2026-12-05). After step 6 and before step 7's replay claim, the delivery
enters a new tree under that key with the verified bytes as its input, then releases the read's tree; for that moment
the bytes count twice, which errs toward refusing. A refusal there is `429` `quota`, or `503` for `maxBytes`, "nothing
ran" with `Retry-After: 1`, or `413` for bytes beyond the webhook share itself (R12). The `429` names the webhook
account, not the caller, and a composed child's refusal that its parent passes up keeps that text and its "may have
written" clause. It holds no claim and charges no account, as R8 keeps a refused request from holding an Idempotency-Key
claim. The delivery's composed children charge the webhook account, as any tree's children charge its key. The run's
authority stays the anonymous principal's, since admission grants nothing (section 1). ADR 0032 gains an "Amended by ADR
0036" line, since its section 7 account now draws on the admission ledger.

Cost: it is an exception to ruling C's "charged to the verified caller's subject" and to section 2, for this one kind of
request, whose key comes from the stored record's owner. A delivery passes admission twice. A burst of signed deliveries
can fill the owner's webhook share and be refused `429` past it, bounded by the MAC and by `deliveriesPerDay`, but it
never refuses the owner's own calls at the owner's share, and the owner's own calls never refuse a delivery at the
webhook share. Both still draw on the shared `maxBytes` (`503`) and the executor queue, so a burst can refuse an owner's
call there. The owner writes the signing key, so any identified principal that deploys a verify-gated verb can sign its
own deliveries and hold two caller-sized shares, its `s:` key and its `w:` key: twice the calls and bytes, 16 calls and
128 MiB at the defaults. The read shares the anonymous bucket, so anonymous callers who fill it refuse a delivery's read
`429`, and a delivery later refused `403` has held a slot of the bucket while its body arrived. A component's artifact
is known only when the driver is called, after step 7's claim and step 8's charge, so a component whose input and
artifact together exceed the webhook share gets R12's `413` there: its claim is released, but its account charge stays
spent. Since `webhooks.maxBytes` is at most 12 MiB and a share at least 16 MiB, only the artifact can cause it, and such
a verb answers `413` to every delivery, so its owner sees it at the first one.

Why B: only a sender with a valid MAC reaches an owner's webhook share, the owner that chose to receive deliveries pays
for their runs as it pays their account, and one owner's deliveries refuse neither another's nor the owner's own calls.

### 18. A call that can never fit

Choice 11, raised in the review of this record with choice 10; Chris Byrd ruled A on 2026-12-04 (R12). A frame whose own
bytes exceed its key's byte share, or `maxBytes`, is never admitted, even on an idle server. One example is a 12 MiB
input to a component whose artifact is over 4 MiB, at the 16 MiB floor; a memory-store artifact can reach 64 MiB
(`memory.ts:16`). R5 alone would answer it as a full limit, `429` or `503` with "nothing ran" and `Retry-After: 1`, on
every retry.

Such a frame is `413` `payload-too-large` (P l.2099), "nothing ran", with no `Retry-After`: a declared `Content-Length`
over the share or `maxBytes` before any byte is read, a body without one at the first chunk that takes it over, and a
component's input and artifact together at the driver call, with the runner not called. A composed child so refused gets
`payload-too-large` raised to its parent, as section 10's refusals are, and passed up it is "may have written". A tree
whose frames fit one by one but not together is refused at a child, which R4 already answers with no `Retry-After`. Over
`/mcp` a declared length is refused over HTTP before the read (section 16), and a refusal at the driver call is a tool
error.

`createCore` refuses a `caller.bytes` or `anonymous.bytes` over `maxBytes` with a `RangeError`, so for a keyed tree the
share always binds first. The ledger gains a third refusal for it, beside `{ by: "caller" }` and `{ by: "host" }`, with
its tests (slice 3; its name is a proposal). The detail is a fixed sentence that names no figure.

Cost: `413` no longer means only "over the input cap" or "over `maxRequestBytes`", and the detail tells them apart. P
l.2099 speaks of the request content; for a component whose artifact takes the call over, the size is the call's, which
the detail says. A component over a share refuses every call of that verb from that key, which only the operator can
fix. An operator who lowers `maxBytes` below a default share has to lower that share too, or `createCore` throws. A
caller can learn the size of its own share by probing with declared lengths, though never another caller's.

Why A: a refusal that will not change says so, as the input cap's `413` does.

## Threat model

An attacker who controls a request, from one account or many, spends only its own keys' calls and bytes: its `s:` key
and, for a verb it deploys with a signing key it writes, its `w:` key as well, a second caller-sized share. The key
comes from the verified principal, never from input, and a credential that fails is `401` before admission and before
any byte is read, over `/mcp` too (R10). Many accounts multiply the per-caller bound, and `maxBytes` (`503`) and the
runner's `maxQueue` and `maxQueuedBytes` still hold over all of them. A declared length that cannot fit is refused
unread; a body without one is charged as it arrives and cut at the first chunk over; a body that trickles is cut at the
request deadline (`408`). The answer depends on counts alone and its detail names no principal or figure, so it tells a
caller nothing about another caller beyond whether the server's total is full. R12's `413` lets a caller find the size
of its own share by probing with declared lengths, never another's.

An anonymous attacker can fill the anonymous bucket and refuse other anonymous callers, which ruling C accepts with one
shared bucket, and webhook deliveries' reads with them (R11). Its `/mcp` bodies are charged to that bucket as well, at
most 8 at once (R10). It cannot spend an identified caller's share. The limits bound executors per key, not per
attacker, though: the anonymous bucket's 8 calls and one account's 8 hold all 9 executors of the default pool, and every
other caller's calls then queue until their deadlines; the sizing rule under Consequences closes that.

A webhook sender spends an owner's webhook share only with a valid MAC under a key bound to the route (R11, ADR 0032
section 5). Before the signature verifies, its body is charged as its own request's, and a delivery refused at steps 2
to 6 spends nothing of the owner's.

An attacker who writes a verb that a caller invokes can spend that caller's share, since the verb's children are charged
to the root, as it can already spend that caller's compute. It cannot spend another caller's share or free a slot early
(section 3). It cannot forge the server's `quota` to earn a `Retry-After` either: a code that a verb returns and the
server did not raise in the tree is answered as a verb's `invalid-input` is, with none of the code's header fields (P
l.2127-2136). A verb that never returns is ended at its wall limit or the tree deadline, and a driver that never settles
is released by the expiry at the tree deadline plus the grace, 2 s (section 7).

An attacker who controls a stored object value gains nothing here. Admission makes no store call and counts no object
value, and its key and counts do not depend on what a store holds.

Admission only refuses. It never grants an authority, widens a principal, or changes what a call may read or write.

Residual risks:

- The counts live in one core's memory, so N processes or N cores admit N times each limit (Consequences).
- On workerd the count is advisory until #316 holds the bound in the executors (ADR 0023 ruling 27).
- Under R2, an open host bounds no caller's calls.
- The limits are per key, and so is the scheduler's share: the keys in use can together hold every running place
  (Consequences).
- `calls` bounds starts in flight, not their rate: a caller at its limit can keep starting children back to back, each
  about 200 ms of CPU on the process executor.
- Under R3, calls that hold no executor are counted, so the bound is conservative on the in-process runner and while a
  call waits in the runner's queue.
- Under R10, every `/mcp` message is admitted, so a client's handshakes and listings count against its own `calls`, and
  a caller at its limit is refused over `/mcp` an object read that HTTP serves.
- Under R11, a delivery's read is admitted before its route and authorization checks, so anonymous senders can hold the
  bucket with deliveries later refused `403`, as they can with any slow anonymous body; anonymous callers who fill the
  bucket delay every owner's deliveries with `429`; and a burst of signed deliveries can fill its owner's webhook
  share and be refused `429` there, which leaves the owner's own calls and share untouched.

## Runtimes

All of it is in `@restact/core` and uses no Node API, so it runs on Node, Cloudflare Workers and `workerd`, Deno and
Bun. On Workers each request may land on another front isolate, so the core's count there is advisory. The tenant bound
there is held by executor slots named for the root principal, S = 2 per tenant and 4 for the anonymous bucket (ADR 0023
ruling 27), and #316 has the core pass that driver a tenant key from the root principal, which is to be the key of
section 2.

The count is taken at the core's frame boundaries, so the thread pool, the process executor, the in-process runner and
the Dynamic Workers driver are counted alike, and under R3 no driver seam or contract check changes. A custom driver
needs nothing new. The runner's ceilings and the core's limits are independent, and either can refuse a call; the
runner's refusal is always `503`.

Admission makes no store call, so the memory store and `@restact/store-sql` behave alike.

The channels: the HTTP API through `@restact/hono` and `@restact/express`, which pass the core's response through,
`Retry-After` included; the `/mcp` facet, where a failed credential and admission's refusal of the request are HTTP
answers before the body is read, `Retry-After` included (R10), and a refusal inside a tool call is a tool error with the
code and the detail; and `core.invoke`, which answers `{ ok: false, status, code, detail }`. Discovery does not change.

## Alternatives considered

- Option A of #230's item 14: the pool's byte and pending-load limits plus a core `tenantLimit`, overload `503`. Lost to
  ruling C, since only the core knows the tenant; the pool half became #362.
- Option B of #230's item 14: the same with `429`. Lost with it.
- A tenant-aware runner ceiling, with the caller handed to the driver. A custom driver would then hold the bound, so
  the core keeps it. Lost as the bound. Ruling 33 of ADR 0023 hands the pool a tenant only so its scheduler shares
  places per key; the queue and byte limits stay blind to it.
- Executors as the ceiling, refusing a call when none is free. ADR 0023 section 8 and ADR 0003 queue such a call under
  its deadline. Lost.
- Charging the verb owner. Ruling C charges the caller. Charging the owner would let the callers of a popular verb
  refuse one another, and a composed child of another owner would charge someone who started nothing. Lost for calls in
  general; R11 charges the owner's webhook account, not the owner's own key, for a verified delivery's run alone
  (section 17).
- A timer per tree for the expiry. ADR 0022 section 8 gives admission no clock of its own, and a sweep at each `enter`
  and `charge`, read off the clock, needs none. Lost.
- A step that ends a tree when its root is done, beside the frame releases. A root released before its children leaves
  them counted (section 3), so a tree ends with its last frame and the step adds nothing. Lost; the ledger has no such
  step.
- An expiry swept per key, at that key's next `enter`. A key that never returns, and a keyless tree, would hold the
  server's total for good (AD19, AD20). Lost to one sweep over every tree.
- A feature token. Admission adds no member to discovery or to a response, and both codes exist for every request, so a
  token would promise nothing a client could test. Lost.
- Choice 1 B, the option off by default. A host that does not opt in keeps "one caller can hold the process pool", the
  gap that ADR 0023 section 8 and ADR 0024 name for this work to close. Lost to R1.
- Choice 1 C, flat top-level options in place of one object. Five more names in a long option list, and no single
  `false` to turn admission off. Lost to R1.
- Choice 2 B, the bucket on an open host too, for every request. A development host running more than 8 calls at once
  gets `429`. Lost to R2.
- Choice 2 C, the anonymous sizes as fractions of the caller's. One more rule for no gain, since the bucket has sizes of
  its own. Lost to R2.
- Choice 3 B, a driver callback when an executor takes a job and when it frees one. A new runner seam and contract
  check, designed before the driver that needs it; a wrong custom driver under-counts, and a slot is freed on a driver's
  word, which section 3 rules out. Lost to R3.
- Choice 3 C, counting trees, not frames. It is not ADR 0023 section 8's "slot-holding frames", and 8 deep trees hold 64
  slots. Lost to R3.
- Choice 4 B, never refusing an admitted root's children. The bound becomes 8 frames for each admitted root, so `calls:
  8` admits 64 slots. Lost to R4.
- Choice 4 C, a child that waits for room. Its ancestors hold the room it waits for, so the tree deadlocks until its
  deadline and answers `504`. Lost to R4.
- Choice 5 B, a bounded wait per caller, 1 s or the time left, then the refusal. The queue is memory a caller holds
  while it waits, and one more limit to size. Lost to R5.
- Choice 6 B, outputs and object values counted too. Many more charge points, for bytes that are already capped per
  call. Lost to R6.
- Choice 6 C, every call reserving the 12 MiB input cap. No per-chunk charging is needed, but 64 MiB admits five calls
  of any size. Lost to R6.
- The `/mcp` body on the anonymous bucket, as choice 6A was posted. Every `/mcp` request, an authenticated one included,
  would hold one of the bucket's 8 calls while its body was read, so 8 slow anonymous bodies would refuse every caller's
  `/mcp` `429`, and the bucket would bound every `/mcp` request on the server at once. Replaced the same day by the
  approval of 6D, and both by R10.
- Choice 6 D, the `/mcp` body charged under no key, against `maxBytes` alone, until its message is answered, with
  authentication left at `tools/call`; approved on 2026-12-04 before its cost was stated. Unauthenticated `/mcp` bodies
  could fill `maxBytes`, 64 of 4 MiB held to the request deadline, and every caller on every channel would then get
  `503`; a credential that fails would spend bytes before its `401`; and a tool call's input would count twice against
  `maxBytes` until answered. Lost to R10.
- Choice 7 B, object data admitted too. Wider than "in front of every driver", and every data-plane write path changes.
  Lost to R7.
- Choice 8 B, the root check right after authentication. A `429` can come before a `404` or `403`, and a request that
  ends in one of those still counts while its store reads run. Lost to R8.
- Choice 9 B, amending ADR 0023 section 8 in place. An accepted section grows by a page. Lost to R9.
- Choice 10 A, no exception to section 2: a delivery charged to its request's caller, in practice the anonymous bucket,
  for its read and its run. Deliveries would share the bucket's 8 calls with every anonymous caller and with every
  owner's deliveries, so anonymous callers who fill it would refuse deliveries `429`, and one owner's burst would refuse
  other owners' deliveries and anonymous callers alike. Lost to R11.
- Choice 11 B, the plain answers of R5 for a call that can never fit, `429` or `503` with `Retry-After: 1`. A client
  that honours `Retry-After` retries for ever a call that can never run, and nothing tells it that the call is too
  large. Lost to R12.

## Consequences

- A caller with more than `calls` verb calls at once gets `429` where its calls queued. A verified delivery's run is
  charged to its verb owner's webhook account and its read to its sender (R11).
- The counts are per core instance. A deployment of N processes, or of N cores in one process, admits N times each limit
  and N times `maxBytes`, so an operator divides the figures by N for a deployment-wide bound. On workerd the count is
  advisory, and the bound is #316's.
- Sizing: `size` is the number of calls the pool runs at once. Size it for throughput, since the share keeps one key
  from filling it: `calls` for each key that may run at once, plus 1, where the anonymous bucket counts as a key on a
  host with a principal provider (R2), and a `w:` key counts as a key of its own. At the defaults that is 17 for one
  identified caller beside anonymous callers, and 25 for two. An owner that also receives deliveries adds a key, so 25
  for one such caller, since the owner signs its own deliveries (section 17). Under admission a key holds at most
  `calls` executors whatever its trees, so this rule takes over from "about 8 per concurrent tree" (ADR 0010 section
  4, ADR 0024 Consequences), which still holds for a host that turns admission off. The 17 and 25 are throughput
  figures. The extra 1 is there because a key gets `size` - 1 places, so a lone caller sets `size` one above the calls
  it wants to run at once; it also leaves a place for a third key. `maxWorkers` and `maxProcesses` only let a
  composing tree's waiting parents go beyond `size`. Admission's counts do not stop one key from holding a small pool,
  but the scheduler does (ADR 0023 ruling 33, Amendment 2026-12-04): it runs at most `maxRunningPerKey` trees of one
  caller key at once, `size` - 1 by default (`scheduler.ts`), and gives a free place to the key whose last start is
  oldest, except that the pool's last free executor goes to a queued composed child of a tree that holds one first
  (ruling 35, Amendment 2026-12-13). So on the Node pool, and on the pool on Deno and Bun that shares the scheduler, at
  the default `size` of 2, one call of a key runs, its second waits, and another caller's call runs
  (`admissionReal.test.ts`, on the Node pool). That needs a principal provider, since the core hands the scheduler a
  tenant only then; `admission: false` does not change it. It costs throughput: one key alone gets `size` - 1 places, so
  at the default a lone caller, or all anonymous traffic, runs one call at a time. Amended 2026-12-30
  ([#1094](https://github.com/restact/restact-js/issues/1094)): at `createPool`'s default `size` of 4 a key runs three
  calls at once; the one-at-a-time figures here hold at `size` 2. It does not hold, or holds only in
  part, in these cases:
  - An open host has no caller key, so its calls carry no tenant and the pool keeps first-in, first-out order.
  - `admission: false` keeps the share for plain calls but lets one caller's composing tree hold every executor.
  - `maxRunningPerKey` set to `size`, and `size` 1, leave no place kept free.
  - The share is per key, not per attacker: keys that together may run `size` calls can make another wait one run,
    and so can the anonymous bucket beside one account (section 7).
  - The scheduler's tenant for a verified webhook delivery is `anon`, not the `w:` account admission charges, since
    the run executes as the anonymous principal. Deliveries share the anonymous tenant's place with every anonymous
    caller, and an owner that signs its own deliveries holds its own tenant and `anon` at once.
  - A cold component build runs outside the share.
  - A request with a native root opens several trees in turn (ADR 0040 section 7), and each tree is counted as its own
    call against the key's share.
  - A key new to the scheduler can start ahead of a key that holds a tree, for a while; a nested frame of a tree
    rooted on another scheduler never waits on the cap; and with `admission: false` capped roots can hold queue places.
    ADR 0023's Amendment, 2026-12-04, Residual risk has the rest.
  - Concurrent composing calls can fill the pool with parents, which the share does not prevent. The scheduler then
    refuses one queued child `unavailable` at once, from the key that holds the most executors and the newest tree on a
    tie, so keys that together fill the pool can have another key's composed call refused (ADR 0023, Amendment,
    2026-12-13, [#586](https://github.com/restact/restact-js/issues/586)). The pool's last free executor goes to a
    queued child of a tree that holds one before any root, so one key's composing trees can keep it from other keys'
    roots until those trees end (ruling 35).
  - The process executor (ADR 0024) takes `tree` on its four calls and `maxRunningPerKey` on `createProcessPool`, and
    passes both to the shared scheduler, so the share holds there too. `createProcessPool` is not exported yet.
    Amended 2026-12-28 ([#247](https://github.com/restact/restact-js/issues/247)): the pool is exported from `@restact/runner/process`.
- `maxBytes` defaults to the runner's `maxQueuedBytes` default, 256 MiB. The two count different bytes, those of
  admitted calls and those of queued jobs, and both hold.
- Three answers share `429` `quota`: admission's root refusal carries `Retry-After` and "nothing ran", while ADR 0033's
  owner quota and ADR 0032's webhook account carry no `Retry-After`. The detail tells them apart.
- A `calls` below 8 caps tree depth with `429`, not `508`.
- Every `/mcp` `POST` calls the principal provider before its body is read, and a failed credential there is an HTTP
  `401` for every message, not a tool error (R10).
- `413` `payload-too-large` also answers a call larger than its whole share or `maxBytes` (R12), and `createCore`
  refuses a share above `maxBytes`.
- The core README gains an "Admission" section (the option table, the answers and the sizing rule) and updates "Creating
  a core", "Composition", "When a 5xx says the verb ran", "Invoking from host code" and "MCP", whose body "read before
  authentication" becomes R10's order. The CHANGELOG notes the limit that is on by default and the `/mcp` `401`.
- The Hono conformance leg runs at the defaults. A `429` there is a finding on the defaults, not a reason to raise them
  in the leg.
- ADR 0023 section 8 has its pointer line and ADR 0024 its replaced Consequences line (section 15); ADR 0017 sections 2,
  3 and 5 have their notes (R10), and ADR 0032 and ADR 0035 an amendment line each (R11, R10).

## Rulings

Chris Byrd, 2026-12-04, on #248: "1A 2A 3A 4A 5A 6A 7A 8A 9A".

- R1. Section 7: one `createCore` option, `admission`, on by default, at the figures given there.
- R2. Section 8: the anonymous bucket applies only when the principal provider is configured.
- R3. Section 9: every verb call holds a slot from its admission until it settles, on every runner.
- R4. Section 10: a composed call past the limit is refused at once to its parent.
- R5. Section 11: the root's refusal comes at once, `429` or `503` with "nothing ran" and `Retry-After: 1`, the caller's
  limit checked first.
- R6. Section 12: a call's input and a component's artifact count, for the call's life. The `/mcp` body is R10's.
- R7. Section 13: everything that reaches a driver is admitted; object data bodies are not.
- R8. Section 14: the root check sits after every refusal that runs nothing and just before the body is read.
- R9. Section 15: this record holds the rulings, ADR 0023 section 8 gains a pointer line, and ADR 0024's line is revised
  after #457.

Chris Byrd, 2026-12-04, on #248, on the three points that the review of this record raised: 6E, 10B and 11A. They
replace the one-line change to 6A's sentence on the `/mcp` body and the approval of 6D, both of the same day.

- R10. Section 16: a `/mcp` request authenticates from its header fields before its body is read, and the body is
  charged to that caller's share; a request with no credential charges the anonymous share; a failed credential is `401`
  before any byte is read. ADR 0017 is amended to match.
- R11. Section 17: a webhook delivery's body read is charged to the anonymous sender, and the verb owner's webhook
  account is charged once the signature verifies, under a key of its own with a caller-sized share (Chris, 2026-12-05).
- R12. Section 18: a call larger than its whole share or the server's total is `413` with no `Retry-After`, and a share
  above the total is refused at startup.

## Slices

Each slice writes its failing tests first.

1. The ledger and the caller key (#489; Part of #248 and #301). Not exported, no change in behaviour. Tests AD01 to AD21
   and AD40 to AD44.
2. This record (Part of #248 and #301). Docs only. It is accepted with the rulings; ADR 0023 has its pointer and ADR
   0024 its replaced line (section 15), ADR 0017 its notes (R10), and ADR 0032 and ADR 0035 their amendment lines.
3. Invocations over HTTP, `/mcp` and `core.invoke`: the option, the check in `runFrame`, the body charge, the `/mcp`
   order of R10, the ledger's third refusal (R12), the texts, the README and the CHANGELOG, and the Open comments that
   #489 left in `admission.ts` resolved (Part of #248 and #301). Tests: a root over `calls` is `429`, its body unread
   and the runner not called; a full `maxBytes` is `503` "nothing ran"; a declared length that cannot fit is refused
   unread, and a chunked body at the first chunk over; a child over the limit gives its parent `quota` and the root
   `429` "may have written" without `Retry-After`; a chain of 8 fits at `calls: 8`, a chain of 9 is still `508`, and
   `calls: 4` refuses the fifth frame `429`; a verb that B owns, called by A, charges A; a release on success, verb
   error, trap, `504`, request deadline, runner throw, `413`, Idempotency-Key replay, and a parent settled before its
   child; a second caller progresses while the first is at its limit; anonymous callers share the bucket and identified
   callers are untouched by it; an open host has no key (R2); `core.invoke` refuses as HTTP does. Over `/mcp` (R10): a
   failed credential is HTTP `401` with the body unread, for `initialize`, `tools/list` and `tools/call` alike; a caller
   at its limit gets HTTP `429` with `Retry-After: 1` and its body unread; `tools/list` and `get_object` hold a call
   until answered; a chain of 8 fits `calls: 8`; anonymous bodies charge the bucket and no identified caller; a write
   scope on `list_verbs` with a failed credential is `401`. Beyond a share (R12): `413` without `Retry-After`, unread
   for a declared length, at the first chunk without one, and at the driver call for a component's input and artifact
   with the runner not called; a child so refused gives its parent `payload-too-large`; a share over `maxBytes` is a
   `RangeError`; the ledger's third refusal has its own tests. Also the option's types, ranges, floor, `false` and
   defaults, and both adapters passing the `429` and its `Retry-After` through.
4. Deploys, builds and the real pool (Closes #248, Part of #301, Refs #316). Tests: `validate` and `compile` charged to
   the deployer and refused before the body is read, with nothing stored; a cold build's leader charged its component
   and a waiter not, and the leader's deadline uncounting the build; on a real `createPool` at `calls: 2`, a caller's
   third concurrent call is `429` while a second caller's call runs and returns. The README's sizing rule lands here.
   Webhook deliveries are charged as R11 rules by whichever of this slice and ADR 0032's pipeline slice lands second,
   with tests that a delivery's read charges its sender's key from before step 1, that its run charges the owner's
   webhook account key from after step 6 and before the claim, that a refusal there holds no claim and charges no
   account, and that a forged delivery charges no owner.

## Amendment, 2026-12-23 (#826)

A call's slot is held while its result is judged by a site check, which may take up to `siteCheckTimeMs` past the verb's
limit ([ADR 0049 section 6](0049-site-checks.md#6-time)).
