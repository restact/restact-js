# 0036. Admission

Status: Proposed, 2026-12-05, for #248 and #301. Sections marked Open await a ruling.

Sections 1 to 6 record what is already decided, each with its source. Sections 7 to 15 are the nine choices posted on
#248, in the same order, each with its options and a recommendation. A ruling turns an Open section into a decision by
deleting the options that lost, each of which gains a line under Alternatives considered, and by dropping "Open" from
its title.

References: #248, #301, #230 (item 14, ruling C), #247, #316 (the Workers half, under #314), #362 (the runner's
ceilings), #489 (the ledger), ADR 0003 (drivers and bounds), ADR 0010 (composition), ADR 0017 (MCP facet), ADR 0022
(request deadline), ADR 0023 (executor family, sections 5 and 8), ADR 0024 (process executor), ADR 0029 (request
ledger), ADR 0032 (webhook verification), ADR 0033 (owner quota).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md at stackumi/restact 1abe770. Code references are to main at
ecaaed3, and the ledger's to `packages/core/src/admission.ts` as #489 holds it at 36ed464.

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
fit one deepest tree and one spare (ADR 0010 section 4, ADR 0024 section 1). The process executor starts a child for
every frame, at about 200 ms of CPU each (ADR 0024 Consequences). One caller can therefore hold every executor, with one
deep tree or several shallow ones, while every other caller's calls queue until their deadlines: "one caller can hold
the process pool: availability, not confidentiality" (ADR 0023 section 8, ADR 0024 Consequences).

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
ceiling of its own" (the same ruling); #362 built it, and it stays blind to tenants (ADR 0023 section 8).

Admission only admits or refuses. It grants no authority, so nothing it does lets a call exceed its caller's.

### 2. Who is charged

- Work is charged to the verified caller's subject, anonymous callers share one bucket, and a composed call is charged
  to its root caller (ruling C). A build is charged to the caller that leads its flight (ADR 0023 section 8).
- The key is taken once per tree from the root's validated principal. It is never read from request input, and nothing a
  verb or a later frame does changes it.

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
  stays blind to tenants" (ADR 0023 section 8, #301).
- Starts are bounded through slots: a frame holds one executor, and the process executor starts one child for it (ADR
  0024 Consequences). Warm spares belong to no tenant.
- Executors are not such a ceiling. A call that finds none free queues under its deadline, a composed child too (ADR
  0023 section 8, ADR 0003, ADR 0010 section 4). The core refuses only over its own limits, never because executors are
  busy.
- The tree limits stay constants: depth 8 and fan-out 16 (ADR 0010 section 3).

### 5. The answers

- A caller over its own limit is `429` `quota`, and the server over its total is `503` `unavailable` (ruling C; P
  l.2083, P l.2106).
- A wait that admission adds goes through the deadline gate of ADR 0022 section 4. The deadline coming first answers
  `504`, or `408` while the body is still arriving (P l.1415-1416), and the wait's own limit answers `429` or `503` (ADR
  0022 section 8). Admission has no clock or timer of its own.
- A refusal raised before the root frame's driver call is "nothing ran" and carries `Retry-After`, 1 s where no backoff
  is known. A child's refusal that its parent passes up is "may have written" and carries none (ADR 0023 section 5,
  ruling 31).
- Over `/mcp` and `core.invoke` there is no `Retry-After`, and the problem `detail` is the only signal until
  stackumi/restact#208 (ruling 31).

### 6. The ledger, as built

`packages/core/src/admission.ts` (#489) holds the counting. It reads no request, no driver and no clock of its own, and
the package does not export it.

- Its limits are parameters: `maxBytes` (the server's total), `caller` and `anonymous` (each `{ calls, bytes }`),
  `graceMs` (how long past a tree's deadline its frames may stay counted) and `now` (the clock that a tree's
  `deadlineAt` is on). No default is fixed there (section 7). An `Infinity` limit counts and never refuses.
- `callerKey(principal, configured)` gives the verified subject under a prefix, so that no subject can name the
  anonymous bucket, or the one anonymous key for `sub: null`. Roles, groups, scopes and claims do not change it. With
  `configured` false it gives no key (section 8).
- `tree(key, deadlineAt)` opens a tree for one root call. `enter(bytes)` admits a frame or refuses it,
  `{ by: "caller" }` or `{ by: "host" }`. `charge(bytes)` adds bytes to a live frame or refuses in the same way, and a
  refused charge keeps what the frame already held. `release()` frees the frame.
- A frame counts one call and its bytes against its tree's key, and its bytes against the total. A tree with no key
  counts bytes against the total only.
- The caller's limit is checked before the server's, so a frame over both is refused by the caller (section 11).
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

### 7. Open: names and defaults

Choice 1 on #248.

**Option A (recommended).** One `createCore` option, on by default, `false` to turn it off:

```ts
admission: { maxBytes: 268435456, caller: { calls: 8, bytes: 67108864 }, anonymous: { calls: 8, bytes: 134217728 } }
```

`calls` is the verb calls held at once, composed ones included (section 9); `bytes` is what they hold (section 12);
`maxBytes` is the server's total. The numbers are whole, `calls` at least 1 and every byte figure at least 16 MiB, the
floor of the runner's `maxQueuedBytes`, so one call at the 12 MiB input cap (`invoke.ts:65`) fits. A wrong type is a
`TypeError` and a number out of range a `RangeError`. The grace of section 6 is a constant, 2 s past the tree deadline,
and not an option.

Cost: a caller with more than 8 calls at once gets `429` where it queues today. That is every worker but one of the
default pool, so the docs give the sizing rule under Consequences. A `calls` below 8 caps that caller's tree depth: a
chain deeper than `calls` is refused `429` midway (section 10), where the depth limit answers `508` only at a ninth
frame. The byte share can bind before `calls` does: a component's frame holds its artifact and its input (section 12),
so 64 MiB holds 8 frames of a component whose artifact and input come to 8 MiB, and fewer of a larger one.

**Option B.** The same option, off by default. Cost: a host that does not opt in keeps "one caller can hold the process
pool", the gap that ADR 0023 section 8 and ADR 0024 name for this work to close.

**Option C.** Flat top-level options in place of one object. Cost: five more names in a long option list, and no single
`false` to turn admission off.

Why A: the bound #301 asks for then holds on every host that does not opt out, at defaults that still let one caller's
deepest tree run.

### 8. Open: anonymous callers

Choice 2 on #248. One shared bucket is ruled; the open point is where it applies.

**Option A (recommended).** The bucket applies only when the principal provider is configured. An open host has no
callers to tell apart, so there a tree has no key, and only `maxBytes` and the runner's ceiling apply. A credential that
fails is `401` before admission and spends nothing. This is what `callerKey` does now (section 6). Cost: an open host
bounds no caller's calls, so one client of an open host can still hold every executor.

**Option B.** The bucket applies on an open host too, to every request. Cost: a development host running more than 8
calls at once gets `429`.

**Option C.** The anonymous sizes are set as fractions of the caller's. Cost: one more rule for no gain, since the
bucket already has sizes of its own.

Why A: on an open host every request comes from one anonymous party, so a per-caller bound has nothing to be fair
between, and B would turn ordinary local load into `429`.

Not asked on #248, and left to the ruling: once ADR 0032 is built, a verified webhook delivery runs with the anonymous
principal's authority (ADR 0032 section 5, step 9). Under every option above it is then charged to the anonymous bucket,
and anonymous callers who fill the bucket refuse deliveries `429` until it drains. The alternative is to charge a
delivery to its verb owner, as ADR 0032 section 7 charges the owner's webhook account; that keys admission on something
other than the root principal, which section 2 does not provide for.

### 9. Open: what holds a slot

Choice 3 on #248: what counts as a slot-holding frame, given that the process executor's driver has not landed.

**Option A (recommended).** Every verb call, from its admission until it settles, on every runner. It never
under-counts, needs no driver seam, and does not change when the process driver lands, since that driver runs one child
per call. Cost: a call queued in the runner, or waiting for a build, counts before it holds an executor, so a caller at
its limit is refused a little early; and on the in-process runner, where no call holds an executor, calls are counted
all the same.

**Option B.** A driver callback when an executor takes a job and when it frees one. Cost: a new runner seam and contract
check, designed before the driver that needs it. A wrong custom driver under-counts, and a slot is freed on a driver's
word, which section 3 rules out for a frame.

**Option C.** Count trees, not frames. Cost: it is not ADR 0023 section 8's "slot-holding frames", and 8 deep trees hold
64 slots.

Why A: it is exact for a frame that holds an executor, errs only toward refusing, and leaves the driver contract
unchanged.

### 10. Open: a composed call past the limit

Choice 4 on #248.

**Option A (recommended).** The child is refused at once to its parent, `quota` for the caller's limit and `unavailable`
for `maxBytes`. It is raised in the tree like any composed call the server refuses (P l.2131-2133), so the verb can
catch it and carry on. A parent that passes it up makes the root answer `429` with "the verb may have written" and no
`Retry-After`, as a passed-up `503` is answered (section 5). The server raised the `quota` in the tree, so the root's
`429` is one the server attests (P l.2127-2136). Cost: the deep trees of a caller at its limit fail midway, after the
earlier frames' writes. Under section 14's option A the refused child has passed the cycle, depth and fan-out checks, so
it counts toward its parent's 16 calls (ADR 0010 section 3).

**Option B.** An admitted root's children are never refused. Cost: the bound becomes 8 frames for each admitted root, so
`calls: 8` admits 64 slots.

**Option C.** The child waits for room. Cost: its ancestors hold the room it waits for, so the tree deadlocks until its
deadline and answers `504`.

Why A: it is the one option that bounds frames without a deadlock, and its answer follows the rule already in place for
a refused child.

### 11. Open: the root's refusal

Choice 5 on #248.

**Option A (recommended).** At once, with no queue. When the caller's limit is full: `429` `quota`, `Retry-After: 1` and
"nothing ran". When `maxBytes` is full: `503` `unavailable`, `Retry-After: 1` and "nothing ran". The caller's limit is
checked first, as the ledger does (section 6), so a caller over both is told about the limit it can act on. Over `/mcp`
and `core.invoke` the detail says the same, without `Retry-After` (section 5). The details are fixed sentences that name
no principal and no figure, built with `NOTHING_RAN` and `MAY_HAVE_WRITTEN` (`texts.ts:6-7`), and their causes differ
from the owner quota texts of ADR 0033 and the webhook account text of ADR 0032. Cost: a burst from one caller is
refused where a queue would smooth it.

**Option B.** A bounded wait per caller, 1 s or the time left, then the refusal of A; the wait goes through the deadline
gate (section 5). Cost: the queue is memory a caller holds while it waits, and one more limit to size.

Why A: a refusal holds nothing on the server, and `Retry-After` gives the client the wait that B would hold for it.

### 12. Open: which bytes count

Choice 6 on #248.

**Option A (recommended).** A call's input (its body or query input, or its composed input) and, for a component, the
artifact handed to the driver, each for the call's life; a build's leader also holds its component while it leads. A
declared `Content-Length` is checked before any byte is read: over the 12 MiB input cap it is `413`, and under the cap
but beyond the caller's or the server's room it is `429` or `503`. Without one, bytes are charged as they arrive,
through the `refuse` hook that `readBytes` already has (`objects.ts:457`), and the read stops at the first chunk that
does not fit. Outputs, object values and log lines are not counted, since each has its own cap. The `/mcp` body, read
before the tool call authenticates (`mcp.ts:181-182`), is charged to the anonymous bucket on an authenticated host.
Cost: on a driver that shares one copy of an artifact between calls, the count overstates the memory held, and for a
large component the byte share binds before `calls` (section 7).

The `/mcp` sentence, as posted, has a further cost. Every `/mcp` request, an authenticated one included, is charged to
the anonymous bucket while its body is read, so anonymous callers who fill the bucket refuse identified callers' `/mcp`
requests `429`, and the bucket's 8 calls bound every `/mcp` request on the server at once. This record recommends A with
that sentence replaced: the `/mcp` body is charged under no key, against `maxBytes` alone (a keyless tree, section 6),
until its message is answered, and an `invoke_verb` call is then charged to its caller like any invocation. The
replacement's cost: the body is bounded per request by `mcp.maxRequestBytes` (4 MiB by default, `core.ts:392-393`) and
in sum only by `maxBytes`, so a flood of `/mcp` bodies answers `503` to everyone rather than `429` to anonymous callers;
and a tool call's input is counted twice, in the body and as the call's input, until the message is answered. A ruling
of A as posted deletes this paragraph.

**Option B.** Outputs and object values count too. Cost: many more charge points, for bytes that are already capped per
call.

**Option C.** Every call reserves the 12 MiB input cap. Cost: no per-chunk charging is needed, but 64 MiB admits five
calls of any size.

Why A: it counts what a call holds for its whole life and what no other cap bounds in sum, at the two points where those
bytes arrive.

### 13. Open: which requests are admitted

Choice 7 on #248.

**Option A (recommended).** Everything that reaches a driver: an invocation over HTTP, over `/mcp` `invoke_verb` and
through `core.invoke`; a deploy's `validate` or `compile`, charged to the deployer; and a build, charged to its leader
(section 2). Object data bodies, each at most `maxObjectBytes`, are not admitted, and a follow-up issue holds that if it
is wanted. Cost: the bytes of concurrent object writes are bounded per request by `maxObjectBytes` and in sum by nothing
in the core, so an adapter's or proxy's own limits are the bound there.

**Option B.** Object data is admitted too. Cost: wider than "in front of every driver", and every data-plane write path
changes.

Why A: it is ruling C's scope, and it covers every path that starts an executor.

### 14. Open: where the root check sits

Choice 8 on #248.

**Option A (recommended).** After every refusal that runs nothing (`404`, `403`, `405`, `501` and the anonymous `401`,
and for a composed frame the cycle, depth and fan-out checks of ADR 0010 section 3), and just before the body is read.
In `runFrame` that is after the composed call's `admit` step (`invoke.ts:543`) and before the identity computation and
`o.input()` (`invoke.ts:563`). A refused request takes nothing and computes no identity, and today's refusal order
holds. The Idempotency-Key claim comes after the body (ADR 0029 section 3), so a refused request holds no claim. Cost: a
caller at its limit that repeats a keyed action gets `429` instead of the stored answer, and gets that answer only on a
later retry.

**Option B.** Right after authentication. Cost: a `429` can come before a `404` or `403`, and a request that ends in one
of those still counts while its store reads run.

Why A: admission then counts only work that will run, and adds no step to the draft's order of refusals.

### 15. Open: the records

Choice 9 on #248.

**Option A (recommended).** This record holds the rulings. When it is accepted, ADR 0023 section 8 gains a pointer line
to it. ADR 0024's Consequences line "Until #248's tenant limits bound executor slots (ADR 0023 section 8), one caller
can hold the process pool" is revised in that record's next amendment after #457 merges, since #457 has that file open;
#406 already asks for an amendment there. Cost: until then ADR 0024 states a gap that this record closes, and a reader
learns so through ADR 0023's pointer.

**Option B.** Amend ADR 0023 section 8 in place. Cost: an accepted section grows by a page.

Why A: ADR 0023 keeps its accepted text with one line added, and ADR 0024 is not edited while #457 holds it.

## Threat model

An attacker who controls a request, from one account or many, spends only its own key's calls and bytes. The key comes
from the verified principal, never from input, and a credential that fails is `401` before admission. Many accounts
multiply the per-caller bound, and `maxBytes` (`503`) and the runner's `maxQueue` and `maxQueuedBytes` still hold over
all of them. A declared length that cannot fit is refused unread; a body without one is charged as it arrives and cut at
the first chunk over; a body that trickles is cut at the request deadline (`408`). The answer depends on counts alone
and its detail names no principal or figure, so it tells a caller nothing about another caller beyond whether the
server's total is full.

An anonymous attacker can fill the anonymous bucket and refuse other anonymous callers, which ruling C accepts with one
shared bucket, and webhook deliveries with them (section 8). It cannot reach an identified caller's share, except
through the posted `/mcp` sentence of section 12, which the recommended replacement removes.

An attacker who writes a verb that a caller invokes can spend that caller's share, since the verb's children are charged
to the root, as it can already spend that caller's compute. It cannot spend another caller's share or free a slot early
(section 3). It cannot forge the server's `quota` to earn a `Retry-After` either: a code that a verb returns and the
server did not raise in the tree is answered as a verb's `invalid-input` is, with none of the code's header fields (P
l.2127-2136). A verb that never returns is ended at its wall limit or the tree deadline, and a driver that never settles
is released by the expiry at the tree deadline plus the grace, 2 s under section 7's option A.

An attacker who controls a stored object value gains nothing here. Admission makes no store call and counts no object
value, and its key and counts do not depend on what a store holds.

Admission only refuses. It never grants an authority, widens a principal, or changes what a call may read or write.

Residual risks:

- The counts live in one core's memory, so N processes or N cores admit N times each limit (Consequences).
- On workerd the count is advisory until #316 holds the bound in the executors (ruling 27).
- Under section 8's option A, an open host bounds no caller's calls.
- `calls` bounds starts in flight, not their rate: a caller at its limit can keep starting children back to back, each
  about 200 ms of CPU on the process executor.
- Under section 9's option A, calls that hold no executor are counted, so the bound is conservative on the in-process
  runner and while a call waits in the runner's queue.

## Runtimes

All of it is in `@restact/core` and uses no Node API, so it runs on Node, Cloudflare Workers and `workerd`, Deno and
Bun. On Workers each request may land on another front isolate, so the core's count there is advisory. The tenant bound
there is held by executor slots named for the root principal, S = 2 per tenant and 4 for the anonymous bucket (ruling
27), and #316 has the core pass that driver a tenant key from the root principal, which is to be the key of section 2.

The count is taken at the core's frame boundaries, so the thread pool, the process executor, the in-process runner and
the Dynamic Workers driver are counted alike, and under section 9's option A no driver seam or contract check changes. A
custom driver needs nothing new. The runner's ceilings and the core's limits are independent, and either can refuse a
call; the runner's refusal is always `503`.

Admission makes no store call, so the memory store and `@restact/store-sql` behave alike.

The channels: the HTTP API through `@restact/hono` and `@restact/express`, which pass the core's response through,
`Retry-After` included; the `/mcp` facet, which answers a tool error with the code and the detail; and `core.invoke`,
which answers `{ ok: false, status, code, detail }`. Discovery does not change.

## Alternatives considered

- Option A of #230's item 14: the pool's byte and pending-load limits plus a core `tenantLimit`, overload `503`. Lost to
  ruling C, since only the core knows the tenant; the pool half became #362.
- Option B of #230's item 14: the same with `429`. Lost with it.
- A tenant-aware runner ceiling, with the caller handed to the driver. ADR 0023 section 8 keeps the runner blind to
  tenants, and a custom driver would then hold the bound. Lost.
- Executors as the ceiling, refusing a call when none is free. ADR 0023 section 8 and ADR 0003 queue such a call under
  its deadline. Lost.
- Charging the verb owner. Ruling C charges the caller. Charging the owner would let the callers of a popular verb
  refuse one another, and a composed child of another owner would charge someone who started nothing. Lost.
- A timer per tree for the expiry. ADR 0022 section 8 gives admission no clock of its own, and a sweep at each `enter`
  and `charge`, read off the clock, needs none. Lost.
- A step that ends a tree when its root is done, beside the frame releases. A root released before its children leaves
  them counted (section 3), so a tree ends with its last frame and the step adds nothing. Lost; the ledger has no such
  step.
- An expiry swept per key, at that key's next `enter`. A key that never returns, and a keyless tree, would hold the
  server's total for good (AD19, AD20). Lost to one sweep over every tree.
- A feature token. Admission adds no member to discovery or to a response, and both codes exist for every request, so a
  token would promise nothing a client could test. Lost.

## Consequences

- A caller with more than `calls` verb calls at once gets `429` where its calls queued. Once ADR 0032 is built, a
  webhook delivery shares the anonymous bucket unless the ruling on section 8 says otherwise.
- The counts are per core instance. A deployment of N processes, or of N cores in one process, admits N times each limit
  and N times `maxBytes`, so an operator divides the figures by N for a deployment-wide bound. On workerd the count is
  advisory, and the bound is #316's.
- Sizing: `maxWorkers` and `maxProcesses` at about 8 per concurrent caller, plus 1, or `calls` per caller plus 1 where
  `calls` is lower. Under admission one caller holds at most `calls` executors whatever its trees, so this rule takes
  over from "about 8 per concurrent tree" (ADR 0010 section 4, ADR 0024 Consequences), which still holds for a host that
  turns admission off. At the defaults one caller holds at most 8 of the 9 default executors, so one caller alone cannot
  shut another out.
- `maxBytes` defaults to the runner's `maxQueuedBytes` default, 256 MiB. The two count different bytes, those of
  admitted calls and those of queued jobs, and both hold.
- Three answers share `429` `quota`: admission's root refusal carries `Retry-After` and "nothing ran", while ADR 0033's
  owner quota and ADR 0032's webhook account carry no `Retry-After`. The detail tells them apart.
- A `calls` below 8 caps tree depth with `429`, not `508`.
- The core README gains an "Admission" section (the option table, the answers and the sizing rule) and updates "Creating
  a core", "Composition", "When a 5xx says the verb ran", "Invoking from host code" and "MCP". The CHANGELOG notes the
  limit that is on by default.
- The Hono conformance leg runs at the defaults. A `429` there is a finding on the defaults, not a reason to raise them
  in the leg.
- The record changes of section 15.

## Slices

Each slice writes its failing tests first.

1. The ledger and the caller key (#489; Part of #248 and #301). Not exported, no change in behaviour. Tests AD01 to
   AD44.
2. This record (Part of #248 and #301). Docs only. It is accepted with the rulings, and ADR 0023 then gains its pointer
   (section 15).
3. Invocations over HTTP, `/mcp` and `core.invoke`: the option, the check in `runFrame`, the body charge, the texts, the
   README and the CHANGELOG (Part of #248 and #301). Tests: a root over `calls` is `429`, its body unread and the runner
   not called; a full `maxBytes` is `503` "nothing ran"; a declared length that cannot fit is refused unread, and a
   chunked body at the first chunk over; a child over the limit gives its parent `quota` and the root `429` "may have
   written" without `Retry-After`; a chain of 8 fits at `calls: 8`, a chain of 9 is still `508`, and `calls: 4` refuses
   the fifth frame `429`; a verb that B owns, called by A, charges A; a release on success, verb error, trap, `504`,
   request deadline, runner throw, `413`, Idempotency-Key replay, and a parent settled before its child; a second caller
   progresses while the first is at its limit; anonymous callers share the bucket and identified callers are untouched
   by it; an open host as section 8 rules; `core.invoke` and `/mcp` refuse as HTTP does; the option's types, ranges,
   floor, `false` and defaults; both adapters pass the `429` and its `Retry-After` through.
4. Deploys, builds and the real pool (Closes #248 and #301, Refs #316). Tests: `validate` and `compile` charged to the
   deployer and refused before the body is read, with nothing stored; a cold build's leader charged its component and a
   waiter not, and the leader's deadline uncounting the build; on a real `createPool` at `calls: 2`, a caller's third
   concurrent call is `429` while a second caller's call runs and returns. The README's sizing rule lands here.
