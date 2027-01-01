# 0026. Dynamic Workers executor

[Decision records](README.md) · [Hosted Cloudflare](../../packages/runner/README.md#hosted-cloudflare)

Status: Accepted by Nathan Byrd, 2026-11-29, for #16 (tracking issue #314). Proposed 2026-11-29 in a design written
against main 0c0d6c9, the REST:ACT draft at restact/restact 9dffc3a and restactd's pinned runner c2bf9b5. The rulings
are on [#16](https://github.com/restact/restact-js/issues/16#issuecomment-7260582675) and are numbered 25 to 29 in
[ADR 0023](0023-executor-family.md#rulings). The front, the executor and the retire hook are built (W5a to W5d,
below) and exported from the package (W5e) and the gate of section 11 is closed. Until it opens, hosted
Cloudflare hosts set
`trustedVerbs: true` as before (ADR 0019).

Amendment, 2026-11-29 (Nathan Byrd, #314 W3b): sections 1 and 7, Slices and Consequences now describe the child shipped as
source strings (`gen/workerd/<kind>-child.js`), the `childBuild` id part and the W3 split into W3a, W3b and W3c; section 2
records the child's bounded wait for its log acks.

Amendment, 2026-12-01 (Nathan Byrd approved the design on 2026-11-29, #314 W3c): section 1 now describes the `wr` and
`cc` kinds as built, with their bundles `gen/workerd/wr-child.js` and `gen/workerd/cc-child.js`, and the `childBuild`
id part taken over every present bundle digest. Cost and "Remaining unknowns and M22 results" now carry the billing
read-back posted on [#16](https://github.com/restact/restact-js/issues/16#issuecomment-7335301666); the figures there
are measured totals for the spike, not list-price reading alone.

Amendment, 2026-12-04 (Nathan Byrd approved the W5 design on 2026-12-03, #314 W5a to W5d): the sections now describe the
front and the executor as built. Section 1: the retire hook's timers (a bound on each awaited step and a 25 ms probe
gap, all within 2,000 ms). Section 2: tagged replies,
`cancel(token)` revoking a running frame's forwarder, the wire version on every admit and the log ack across both hops.
Section 3: the root's session and its end. Section 5: the first-poll rule and the K bounds as coded. Section 6:
`cpuMs` is the time left, about 10 s for `validate` and `compile`. Section 7: the retire hook. Section 8: the level in
the slot name, admission by ticket and the byte cap. Section 9: the executor refuses, and the front reports. Slices
names W5a to W5d as done.

Amendment, 2026-12-04 (Nathan Byrd approved the packaging design on 2026-12-04, #314 W5e): the package exports
`./workerd` (`createWorkerdDriver`), `./workerd/executor` (`defineExecutor({ DurableObject, RpcTarget, bundles })`) and
`./workerd/js-child`, `./workerd/wr-child` and `./workerd/cc-child`. Section 1's executor script is that entry plus the
child subpaths, and Slices gains W5e. `preempts` stays `false`; `GATE_OPEN` flips only in W8, and `createCore`
refuses the driver unless `trustedVerbs: true` (ADR 0019). The wiring is in the
[runner README](../../packages/runner/README.md#hosted-cloudflare).

Amended 2026-12-04, for #483, by Nathan's ruling of 2026-12-04 (W5e design, Q4): the anonymous bucket is L1 only on a
frozen clock (hosted Cloudflare). Where the frozen-clock probe sees the clock advance (local workerd, `wrangler dev`,
Node) it is L2, slots `anon:L2:*`, so no anonymous call ends a local process. `preempts` is false there, so
`createCore` requires `trustedVerbs: true`. Sections 7, 8 and 12 say so.

Amendment, 2026-12-06 (Nathan Byrd approved the design on 2026-12-06, #314 W6a): the front names slots by key and
takes a tree. Section 3: a nested frame (`tree.nested: true`) whose token names no live tree answers `unavailable` with
nothing run or admitted, and a root frame whose token names a live tree is `host-error`; the front keeps no memory of
settled tokens (#420). The tree is `{ token, tenant?, nested? }`, with an absent tenant meaning the anonymous bucket.
Section 7: L1 is chosen only on a frozen clock, for the anonymous bucket and, under `freshIsolatePerCall`, for every
identified tenant; on an advancing clock every tenant is L2. Section 8: a slot is `${tenantHmac}:${level}:${i}`, where
the first part is the first 32 hex characters of HMAC-SHA-256 over the tenant under the new `tenantKey` driver option (a
string or `Uint8Array` of at least 32 bytes, required with `externallyContained`), so names reveal nothing of the tenant
and a rotated key moves tenants to new objects. `validate` and `compile` with an identified tree are admitted in that
tenant's own slots, at L1 on a frozen clock and L2 otherwise, and without one in the anonymous bucket. A deploy with a
tree uses its own slots, `${tenantHmac}:${level}:d${i}`, which are never the tenant's invoke slots; a deploy without a
tree shares the anonymous invoke slots. So a tenant holds S invoke slots, plus S deploy slots when its deploys carry a
tree, and the "S x T per tenant" in sections 8 and 10 and the section 13 row counts the invoke slots. Slices: W6a is
the front's half of W6. The fenced core half and the flip to a required tree are W6b.

Amendment, 2026-12-13 (Nathan Byrd approved the design on 2026-12-06, #314 W6b): the core half is done. Section 2: the
core's tree on every driver call came with #515 (`packages/core/src/callTree.ts`); this change adds nothing to it. The
front now refuses `invoke` and `wasmVerbs.invoke` without a tree (`host-error`, nothing admitted); `validate` and
`compile` without one keep the anonymous placement. Section 6: the core reads `fuelClamp` once at construction (a
present non-boolean is a `TypeError`) and clamps a frame's fuel to the verb's own wall limit when the runner does not
report `preempts: true` or reports `fuelClamp: true`; discovery and the frame use the same value. Section 11: the gate
is unchanged (the core's test stays `preempts === true`, and the gate stays closed until W8), and the refusal of ADR
0019 now appends the runner's `preemptsReason`. Slices: W6b is done.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: section 3. A root frame on the front is the call
that opens a driver tree, which below native verbs is not the request's root: an uploaded frame whose ancestors are
all native verbs opens a tree with its own call id as token and the request root's tenant, so a native verb that
composes uploaded verbs in turn opens one tree per child. No token opens two trees, so a nested frame whose token
names no live tree is still a late frame of an ended tree, answered `unavailable` (ADR 0040 section 7).

Amendment, 2026-12-13 (Nathan Byrd approved the design on 2026-12-13, #317 W7a): the kill-rate backoff of section 10 is
built; it replaces the section's "more than N CPU ends a minute" wording. Each executor object, which is one slot,
counts its children's runs that reject (`src/workerd/killrate.ts`, a pure rule whose timestamps come from the
executor's clock, `Date.now()` unless the `now` option replaces it). A rejected run is a kill: a CPU end, a memory end
or a child that threw. A run that resolves with any outcome, a refusal before a child started and a frame refused while
queued are not kills. The fourth kill within 60,000 ms, while the slot is not backing off, backs the slot off for
`min(30,000, 1,000 x 2^ladder)` ms and raises the ladder by one, so successive trips wait 1, 2, 4, 8, 16, 30 and 30 s.
Kills made during a backoff stay in the window and do not extend it. The ladder returns to 0 when a kill comes 60,000 ms
or more after the last backoff ended or the last kill. A reading below the largest one seen counts as that one, so a
clock that steps back neither ends a backoff early nor ages a kill out early. The state is in memory, so an eviction
resets it. The constants are fixed and have no option. Kill-rate has no named opt-out.

While a slot backs off, `tryAdmit` answers `{ status: "backoff" }` and `admit` answers `unavailable` with
`reason: "backoff"` and a fixed message. The Durable Object turns the first into the same `unavailable` refusal. A
waiting admit is refused when the slot frees during a backoff, since the executor has no timer to wake it. A held
session's `run` refuses a new frame `unavailable`, and so does a frame that was queued when the slot tripped; frames
already running finish normally. The front reads `reason: "backoff"` as its own status and skips such a slot like a busy
one, with a `start-failed` event classified `kill-rate` (`security: false`). The queued admit then goes to the first
slot in try order that answered busy, which is the start slot whenever it is busy. If no slot answered busy, the call
is refused `unavailable` ("every slot is backing off after repeated child ends and nothing ran"), with no
`retryAfterMs`; so is a queued admit that is answered `backoff`. The core answers 503 with `Retry-After: 1`. The wire
version stays 1: an older front reads the new answer as `executor-unavailable`, which is closed, and an older executor
never sends it. Slices: W7a is done.

Amendment, 2026-12-13 (Nathan Byrd approved the design on 2026-12-13, #317 W7b): the daily budget breaker of section 10
is built as a lease ledger, not as counts flushed in batches, and the front does not use it yet (W7c wires it; the
`budget` option is still only validated at construction). A flush on a timer would lose the unflushed counts when the
platform evicts an isolate, which errs open, and a Workers isolate runs no timer outside a request. Two new files in
`packages/runner/src/workerd/`, and `defineBudget({ DurableObject })` is exported from `@restact/runner/workerd` (no
new subpath). `BUDGET` is one Durable Object per deployment, named `restact-budget`, that stores
`{ v: 1, day, grantedMs }` and reads no `env`, runs no child code and sets no alarm. `lease({ v, needMs, wantMs,
figureMs })` grants `min(wantMs, left)` when `left = figureMs - grantedMs` is at least `needMs`, and otherwise answers
`spent` with `leftMs` and writes nothing. The grant is added in memory before the storage write and answered after
it, so concurrent leases never pass the figure, and a write that fails leaves the grant counted, which errs closed.
`give({ v, day, ms })` lowers the total for the same day only. The day is the UTC calendar day on the object's clock: it
rolls on the first lease of a new day and each answer carries `endsAt`, the next UTC midnight, at which a front drops
its balance. The object stores no figure, since each lease carries the front's. A `v` other than 1 answers
`unavailable` with `wire-mismatch`, and a malformed request answers `unavailable` with `bad-request`; neither
writes. Both sides read own data properties only. All counts are milliseconds; `childSecondsPerDay` is the figure
outside. The ledger (`createLedger`) pre-pays: a frame reserves its largest possible time before it is sent, leases
cover a shortfall (one in flight at a time, bounded at 5,000 ms, in units of `clamp(figure / 1,000, 10 s, 300 s)`),
the time is spent from a local balance, and when the isolate goes quiet it keeps the busy period's largest reservation
plus one unit and gives the rest back. A frame that was sent is charged its wall time on the front's clock from the send
to the executor's answer, at most the reservation and at least 1 ms, and the whole reservation when the run rejects; a
frame never sent is charged nothing. The reservation the front will ask for is `R = cpuMs + 3,000 ms` (13,000 ms for
`validate` and `compile`), which W7c computes. When the object cannot be reached (a rejected, malformed or timed-out
lease) the ledger fails closed: frames its balance cannot cover are refused, and no lease is tried for 1 s, doubling to
30 s and reset by a grant. On a `spent` answer the ledger refuses shortfalls above `leftMs` for 60 s or until `endsAt`,
whichever comes first (amendment in section 10, 2026-12-31). It emits
`backoff-entered` and `backoff-left` with the classifications `budget-spent`, `budget-unreachable`, `day-rolled` and
`period-ended`. What an evicted isolate holds is never returned, so eviction errs closed; a child that outruns its
charge is undercounted. The figure is per deployment, not per tenant. The kill-rate backoff of section 10 is a separate
change.

Amendment, 2026-12-15 (Nathan Byrd, #318, part of #314 W8): the hosted run happened and the gate stays closed.

- **Ruling.** On 2026-12-13 Nathan ruled that "the hosted contract job" of sections 10 and 11 is a one-time run on a
  maintainer's Workers Paid account, not a recurring CI job
  ([#318](https://github.com/restact/restact-js/issues/318#issuecomment-7682397834)). Recurring hosted runs are tracked in [#609](https://github.com/restact/restact-js/issues/609).
- **Run.** The run was on 2026-12-14, from origin/main a426cf00 with the kit in `packages/runner/test/hosted/`
  ([#613](https://github.com/restact/restact-js/pull/613)) and wrangler 4.172.1. It sent 53 requests and exited 1. The
  results are on [#318](https://github.com/restact/restact-js/issues/318#issuecomment-7686830886) and the measurements on [#360](https://github.com/restact/restact-js/issues/360).
- **Verdict.** G1 (the 29 contract checks), G2 (composition) and G3 (depth 8 through `createCore`) failed. G4 (the frozen
  clock on every driver) and G5 (no state after a retire) passed. Six G1 checks and `compose/depth8` failed on
  attempt 1 on the first call to a fresh executor, with `host-error` after 1.5 to 2.4 s, and passed on attempt 2.
  `compose/parent-lost` failed both attempts, and a deploy in the G3 chain answered 503 on both. Under the strict-retry
  ruling a check that passes only on attempt 2 still holds the gate. `GATE_OPEN` stays `false`, `preempts` stays
  `false`, and hosted hosts keep `trustedVerbs: true`. The cause of the cold-call failures is tracked in
  [#621](https://github.com/restact/restact-js/issues/621) (the main finding), the 503 on deploy in [#622](https://github.com/restact/restact-js/issues/622), the parent-lost timing in
  [#623](https://github.com/restact/restact-js/issues/623) (a kit issue) and two kit build issues in [#624](https://github.com/restact/restact-js/issues/624). The gate can open only after #621 is fixed
  and another hosted run passes, which needs Nathan's approval.
- **Measured.** These moved from assumed or unmeasured to measured
  ([#360, 2026-12-14](https://github.com/restact/restact-js/issues/360#issuecomment-7686831267), billing on [2026-12-15](https://github.com/restact/restact-js/issues/360#issuecomment-7720371980) and
  [2026-12-15](https://github.com/restact/restact-js/issues/360#issuecomment-7720443876)):
  - L1's `getCode` assumption holds: after a retire a fresh isolate keeps no state, 3 of 3 (G5).
  - `LOADER.get` accepts the `cc` child (a 6.5 MB wasm core shipped as a `{ wasm }` module) and the W3b bundle shape
    (`.js`-named string modules with base64-decoded cores). A `cc` compile took 300 ms cold and 170 ms warm. First use of
    a `js` child took 987 ms and 1,075 ms and of a `wr` child 1,041 ms and 1,048 ms; later calls took 52 to 191 ms.
  - The executor script uploads 13,486.66 KiB, 3,550.37 KiB gzip. The front is 131.64 KiB gzip and starts in 85 ms.
  - A CPU end at `cpuMs` 100 ("Worker exceeded CPU time limit.") landed 2,147 ms and 2,171 ms after the limit in the run
    and 2,129 to 2,271 ms after it in the burst, inside the 3,000 ms that section 10's reservation allows. A memory end
    ("Worker exceeded memory limit.") arrived after 293 ms.
  - Overrun CPU is counted: four spins at `cpuMs` 100 on an otherwise idle UTC day recorded 8.40 s of child CPU, about
    2.1 s each.
  - A creation is billed once per unique id per day. The run created 122 Dynamic Workers (118 on 2026-12-14 and 4 in the
    burst on 2026-12-15), under the design's estimate of 150 to 250. The run used about 64.7 s of Workers CPU and the
    burst about 8.4 s, far inside the plan's included amount.
  - The hosted fuel rate is about 1.15e8 per second, against the 1e8 clamp.
  - The clock is frozen at global scope and in a handler.
  - Wrangler accepts the executor's `exports` shape with `storage: "sqlite"`, with no migrations.
  - A child that returned kept computing under `waitUntil` (10 ticks after the return).
  - A session stub is disposed at request end: a hung root on a one-slot key did not block the next request.
  - A log reaches the front before the call that follows it.
- **Not measured.** Whether an answered `BUDGET` grant survives a forced restart (M5) did not run; the cause is in
  [#624](https://github.com/restact/restact-js/issues/624). The cold-start cost above is the likely cause of #621, and it is not confirmed.
- **Consequence for the budget.** If #621 is a CPU end on startup, the fix may change what a cold call reserves. Sections 10
  and 14 stand until that is decided.

Cost, "Remaining unknowns and M22 results", Slices (W8) and Consequences below carry the measured figures. The gate text
of section 11 is unchanged.

Amendment, 2026-12-15 (Nathan Byrd, [#593](https://github.com/restact/restact-js/issues/593)): the front ends a frame's
descendants with it. Nathan ruled on 2026-12-15 that the window in which a late grandchild joins a live tree is fixed
before the gate opens, and that a composed child whose parent frame ends, lost or otherwise, ends with it (ADR 0023,
ruling 36). Section 3 gains three rules for each tree token, and section 9 the refusal they add. The front needs no
parent identity: composition is serial, so the unsettled frames that started after a frame are its descendants.
`GATE_OPEN` stays `false`, and this change is a precondition for opening the gate, since a late grandchild is the one
way two uploaded invocations of a tree could run at once. The front cannot see a child on a second driver of the same
tree. The core ends that child when it sees the frame's end, which for a nested frame is when its compose import's
`signal` aborts ([#646](https://github.com/restact/restact-js/issues/646)); rule 3 holds there through the third rule
below. A native frame answers only after its running child (ADR 0040 section 7).

Amendment, 2026-12-24 (#843, part of #314 W8): the gate is open. `GATE_OPEN` is removed. The driver reports
`preempts: true`, with no `preemptsReason`, when the host states containment and the frozen-clock probe passes. Where
the clock advances it still reports `preempts: false` with the reason. Nathan Byrd made all the runs below on a Workers
Paid account with wrangler 4.172.1 ([#318](https://github.com/restact/restact-js/issues/318)).

- **2026-12-23, from main dca14b26.** 54 requests. G1 (22 of 29 on attempt 1) and G2 failed; G3 to G5 passed. All 14
  recorded failures were the front's run call to the executor being rejected after 11 to 16 ms, with no record of a
  child end. The admits before them took 1,251 to 2,868 ms.
- **Fix.** [#853](https://github.com/restact/restact-js/pull/853) makes the executor's bundle check decode into a
  preallocated array. Memory pressure in the executor's 128 MB isolate is the suspected cause of
  [#621](https://github.com/restact/restact-js/issues/621). It is not proven: no error named memory, and the fix also cut CPU use.
- **2026-12-24, from main 4e4be908 (with the fix).** No run call was rejected. G1 failed on one check, 28 of 29 on
  attempt 1: the first call after the deploy, cause `admit-rpc-failed` after 285 ms, answered `unavailable` with nothing
  run. Attempt 2 passed. G2 to G5 passed. The error text was not captured and the cause is unknown.
  [#862](https://github.com/restact/restact-js/pull/862) then made the kit note that error.
- **Ruling.** The kit asks for the cause of a pass on attempt 2 before the gate opens. On 2026-12-24 Nathan Byrd accepted that
  first call as an exception, with its cause unknown. It is tracked in [#923](https://github.com/restact/restact-js/issues/923).
- **2026-12-24, kit from 467fc265.** 45 requests. G1 to G5 all passed on attempt 1.
- **2026-12-24, kit from main 58153db0.** 45 requests. G1 to G5 all passed on attempt 1. In this run and the one before
  it, 64 of 64 driver calls were answered and none was rejected.
- [#622](https://github.com/restact/restact-js/issues/622), the 503 while deploying a chain, did not recur in any of these four runs.
- **Measured.** Slow admits took 295 to 657 ms and 221 to 655 ms in the last two runs. M10's cold first calls took 386
  to 601 ms and 230 to 856 ms in the same two runs.
- **Hosted fuel rate.** Each run gives a rate from two wall timings: 2e8 fuel divided by their difference, so admission
  and placement noise are in it. The four runs, in order, gave about 1.94e8, 1.25e8, 0.25e8 and 1.36e8 per second,
  against about 1.15e8 on 2026-12-14. One is below the 1e8 clamp. No cause is given here, and the clamp is unchanged.
- Executor memory is followed up in [#854](https://github.com/restact/restact-js/issues/854).

The bound on hostile code is unchanged and weak: up to about twice the limit plus 2.3 s (section 14).

The driver also refuses to be built outside a request, with a `TypeError`. On workerd both clocks stand still while a
script loads, on self-hosted workerd and `wrangler dev` too (measured on workerd 1.20261029.1, where both read 0), so a
probe there passes where nothing ends a loop, and its cached answer would hold for the whole isolate. The driver takes
either of two signals as "outside a request": the platform refuses to generate random values, or `Date.now()` reads 0.
A refusal caches nothing, so a build in a handler afterwards probes afresh. Once a build in a request has cached the answer, later builds in that isolate use it and are not refused. No hosted run has used this check; the hosted kit
builds its drivers in a handler.

Amendment, 2026-12-25 (Nathan Byrd approved on 2026-12-24, [#854](https://github.com/restact/restact-js/issues/854)
step 1): the executor checks only the bundle a call needs, where it checked all three at the first admit. The `cc`
bundle is about 73% of the core data and most calls never use it. Section 2: `tryAdmit` and `admit` carry the kind of the
call that opens the tree, `WIRE_VERSION` is 2, and a frame of an unchecked kind waits for its check before anything is
leased. Section 8: such a frame counts as a queued one. Section 9: one kind is checked at admit and each other kind
before its first frame, so a damaged compiler bundle no longer stops `js` calls, and the operator hears of it at the
first compile. Nathan approved that change to section 9. Measured in Node 22.23.4 at main 3cbdef07, not inside workerd,
over 9 runs of each on one busy machine: the check takes a median 285 ms of CPU for all three bundles, 83 ms for `js`,
88 ms for `wr` and 159 ms for `cc`. The decoded bytes it keeps are about 8.5 MB for all three and 1, 1.3 and 6.2 MB for
`js`, `wr` and `cc`. No hosted run has used this. Binary cores are
[#927](https://github.com/restact/restact-js/issues/927).

## Context

ADR 0023 section 6 left the Dynamic Workers driver to a spike (#16) and gave question 1: what the driver reports if the
parent cannot end a loaded Worker at a wall-clock instant. The spike answered it. Nothing outside a loaded Worker ends it
(measured, M19), so no driver can keep promise 2 of ADR 0023 section 1 in its original form. A deadline poll inside the
runner, driven from a clock that does keep time, ends most guests close to the limit, and `cpuMs` ends the rest late. This
record holds the design that comes from that, and the corrections to the assumptions ADR 0023 listed.

Nathan Byrd's standing position is that every runtime ships an untrusted-code path (ADR 0023 Context). Hosted Cloudflare
gets one here. Self-hosted `workerd` and `wrangler dev` do not, and that is a release gap tracked in #319, not a deferral.

**Evidence labels.** _Measured_ is a run recorded on #16 (M1 to M21, hosted Workers Paid, 2026-11-28 and 2026-11-29).
_By reading_ is source, documentation or issues. _Derived_ is arithmetic on measured figures. _Unmeasured_ is neither.
Names marked "proposed" (`fuelClamp`, `freshIsolatePerCall`, `budget`) are not ruled; W5 uses them on the driver.

**Covered:** hosted Cloudflare Workers on the Workers Paid plan.
**Not covered:** `wrangler dev` and self-hosted `workerd` (nothing there ends a loop, measured; section 11); the Free
plan, which has no Dynamic Workers; Node, Deno and Bun, which keep the pool and the process executor unchanged.

## Decision

### 1. Components and bindings

| Part                                                                                                                            | What runs there                                                                                                                                                                                                                                                                                                          | Bindings                                                                                                                                                         | Never holds                           |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Front: the host's Worker, with the Hono adapter                                                                                 | The core; the driver's front half (a per-call bridge, the deadline timers, poll answers, outcome re-checks); the budget breaker client (W7)                                                                                                                                                                              | Stores, secrets, principal provider config, `EXECUTOR` (a Durable Object namespace bound across scripts to the executor class), optional `BUDGET` Durable Object | The loader                            |
| Executor: a second script, shipped as the `@restact/runner/workerd/executor` entry plus the `workerd/{js,wr,cc}-child` subpaths | Durable Object class `Executor`. One object is one slot. It admits trees, leases child ids, queues frames under their deadline, forwards the bridge and observes each child's end. No storage, alarms or `waitUntil`. The executor class has no timer; the retire hook the Durable Object supplies has some (section 7). | `LOADER` only. It refuses to construct if its `env` lacks `LOADER` or holds anything else                                                                        | Stores, secrets, the front's bindings |
| Child: a Dynamic Worker                                                                                                         | The runner's JSPI build plus the child entry. One fresh component instance per call.                                                                                                                                                                                                                                     | `env: {}` and `globalOutbound: null` (blocks `fetch` and sockets, measured)                                                                                      | Everything                            |

Child code is identical for every load of an id. The runner modules, glue, stubs, frame encoder and entry are shipped as
source strings, with their own entry in `gen/integrity.js` (ADR 0002). Each kind's bundle is a generated module,
`gen/workerd/<kind>-child.js` (`js-child.js` now), of `.js`-named source strings plus the cores as base64. The executor
decodes the cores and hands them to the loader as `{ wasm }` modules, after checking them, the glue and the bundle
digest against `gen/integrity.js` (`jspiRunner`, `jspiRunnerGlue`, `jsChild`). `childCode` in `src/workerd/code.ts`
supplies `code(kind)`, the `getCode` callback `LOADER.get` takes. The `Runner` class comes from `defineRunner`
(`src/workerd/entry.ts`), which imports nothing from `cloudflare:`; the only `cloudflare:workers` import is in the
generated main module. A host may omit a kind's bundle: `code(kind)` then throws and the kind answers `unavailable`,
nothing ran. What changes per call travels as RPC arguments,
never through `env` or `WorkerCode`: the frame, `heapBytes`, `maxTicks` (which the runner reads from WASI env and the
child sets per instantiate), the bridge stub, and `cpuMs` through `getEntrypoint(..., { limits })`.

There are three child kinds, each with its own code and id prefix, to keep each isolate small: `js:` runs the QuickJS
runner, `wr:` the wasm runner and `cc:` the compiler. Each has its own bundle, `gen/workerd/{js,wr,cc}-child.js`, and its
own digest in `gen/integrity.js` (`jsChild`, `wrChild`, `ccChild`). `childBuild` is a hash over every digest that is
present, taken in the fixed order js, wr, cc, so a changed bundle of any kind starts new isolate ids.

- **`wr`** (`createWasmChild`, `src/workerd/wasm-child.ts`) runs a RUN or HTTP frame on a JSPI transpile of the pinned
  `wasm_runner`, `gen/wasm_runner_jspi/`. `scripts/transpile.ts` builds it from the pinned bytes, with async imports
  equal to every `rest-act:plugin/` function the sync glue names plus `restactd:wasm-runner/fuel#compose` and
  `restactd:wasm-runner/fuel#compose-limited`, and `invoke`
  as the async export. Its core modules and glue have the entries `wasmRunnerJspi` and `wasmRunnerJspiGlue`. The
  runner reads no clock during a run, so there is no poll: fuel (section 6) and `cpuMs` end it. `compose` goes through
  the same call as every import, so its checks and the caller's authority apply, and the `lent` fuel comes back
  unchanged as `back`. The runtime's attested codes are `WASM_CODES`, in the leaf `src/wasmCodes.ts` with
  `mapValidateTrap` and `composeRefusal`, so the child ships them without `wasm.ts`.
- **`cc`** (`createCompileChild`, `src/workerd/compile-child.ts`) runs VALIDATE on the sync compiler glue
  (`gen/wasm_compiler/`, entries `wasmCompiler` and `wasmCompilerGlue`). The compiler imports WASI only, so it needs no
  JSPI build and never calls `fwd`. It returns the envelope bytes, and the front decodes them and recomputes the
  artifact hash before the core's checks, so the child's output is never trusted as an outcome. A trap is classified by
  what the compiler wrote to stderr (`mapValidateTrap`).

Both children take the kind from the executor's options and refuse a frame of another kind with `host-error`. A compile
that exhausts memory (ADR 0015 section 8: nested `br_table`s reach 148 MiB) kills one child; M21 measured that only that
child died. In process the same compile kills the front isolate.

### 2. Call path for one verb

1. The core, in the front, calls `driver.invoke(source, input, { deadlineMs, signal, imports, sink, heapBytes, tree })`.
   `tree` is a new additive option: a per-tree token and an opaque tenant key. The core derives the key from the
   authenticated root principal (a SHA-256 prefix; `anon` for anonymous callers), never from request input. The front's `invoke` requires it
   (amendment 2026-12-13).
2. The front fixes `deadlineAt = performance.now() + deadlineMs` on its own clock, makes a per-call `FrameBridge`
   (the call's imports, its handed `(code, message)` pairs, a settled flag, a 64-line log counter and the poll state),
   arms a timer at `deadlineAt` and listens to `signal`.
3. For a root frame the front picks a random start among the tenant's S slots and tries each with a non-blocking
   `tryAdmit`. If all are busy it calls a blocking `admit` at the start slot, which queues under the deadline (ADR 0023
   section 8: executors are not a ceiling). Both carry the slot name, the level, the wire version (below) and the kind of
   the call that opens the tree, whose bundle the executor checks before it answers (section 9); `admit`
   also carries a ticket, and the front ends a waiting admit with `cancelAdmit(ticket)` because no `AbortSignal`
   crosses RPC. `admit` returns a session RpcTarget; calls on it are not new Durable Object requests (by reading; M12
   measured 8 calls on one session stub). Section 8 has the slot rules.
4. On `session.run(frame, bridge, cpuMs, kind, opts)`, where `opts.token` names the frame, the executor leases the
   lowest free id `${kind}:${build}:${slot}:${k}` (k < 10, more under quarantine, section 7), calls
   `env.LOADER.get(id, code)`, then `getEntrypoint("Runner", { limits: { cpuMs } })`, then `run(frame, fwd, opts)`
   with the token stripped from the opts and `kind` set to the checked one. `fwd` is the executor's forwarder around
   the front's bridge, an RpcTarget. It is revoked at the child's end, or at once by `cancel(token)`, after which its
   `call` and `poll` reject and its `log` does nothing.
   A frame whose kind is not yet checked (a composed call of another kind) has the bundle checked first: no id is
   leased and `LOADER.get` is not called until it passes. While it waits it is a queued frame: it takes one of the
   queue's places and holds its bytes even when an id is free, its token is taken, `cancel(token)` or the session's
   release ends it so that it never starts, and the frames behind it wait too, so frames start in order. A frame of a
   checked kind with nothing queued ahead and an id free starts at once, with no added turn. A failed check answers
   `unavailable`, nothing ran (section 9).
5. The child instantiates a fresh component and runs `runner.ts`'s `Call` behind an import adapter under which an import
   may suspend. Each `rest-act:plugin` import becomes an awaited `fwd.call(iface, fn, args)`; JSPI suspends the wasm
   stack while it waits. Log lines go to `fwd.log`, cut just past 4 KiB. The child returns only after each `fwd.log`
   call has settled or after 250 ms (`LOG_FLUSH_MS` in `packages/runner/src/workerd/logs.ts`), whichever is first, with
   at most 64 pending lines. Without the wait, lines are lost when the executor revokes `fwd` at the child's end. The
   wait decides no outcome. It covers both hops: the executor's `fwd.log` returns the front bridge's own promise
   while the forwarder is live, so the front has the line before the child returns
   ([#364](https://github.com/restact/restact-js/issues/364)). The tick hook polls (section 5).
6. The front serves each import through ADR 0023 section 3's dispatch module: the WIT type table, the
   outstanding-request rule and `escapeAndCut`. It answers each call in-band with a tagged reply, never a rejection
   that carries text: `{ k: "ok", v }`, `{ k: "refuse", code, message }` for a refusal, `{ k: "unsupported" }` for an
   import the host did not supply (own properties only) and `{ k: "host" }` for anything else. The child reads them as
   the pool's worker does: `refuse` and `unsupported` throw a plain object the guest can catch, and `host`, a
   rejection or any other shape becomes a fixed `Error` the guest cannot catch, so no text from the front or the
   executor reaches the guest. After settle the front refuses every import, drops every log line and answers every poll
   `stop`.
7. If the child returns first, the front re-derives `minted` (the pair was handed in this job, or the code is
   build-attested) and settles. If the timer or the signal comes first, the front settles `timeout` and pushes
   `cancel(token)` to the session, so a queued frame never starts and a running frame loses its forwarder. A late
   child result is dropped; its arrival at the executor frees the id (promise 5).

**Wire version.** The front and the executor script deploy separately. `WIRE_VERSION` (`src/workerd/wireVersion.ts`, 2
now) travels on every `tryAdmit` and `admit`, and a format change to the replies or the admit bumps it. The executor
refuses a different one, before it reads the kind, with `status: "unavailable"`, `reason: "wire-mismatch"` and a
fixed fix text (deploy the front and the executor script from one `@restact/runner` version). The front classifies a
mismatch only from that `reason` field and reports its own fix text, never the executor's.

### 3. A composed tree

A tree holds one slot from its root's admission until every one of its children has ended. The executor observes the
ends, so a stale child still burning its overrun keeps the slot busy. That is promise 5 applied to the slot, and it keeps
running children per slot at one.

The front keeps one session per root, found by the tree's token. The root's frame admits it; each child frame of the
tree runs on it. A child whose `tree.tenant` differs from its root's is `host-error`. When the root settles the front
cancels every live frame of the tree, which revokes their forwarders, then releases the session and disposes it (the
executor maps `Symbol.dispose` to release, the backstop when the front's request ends first). A child that was waiting
for admission when the root ended answers `unavailable`, nothing sent.

Three rules hold for each tree token, so that a frame never runs beside a frame that is not its descendant:

- A frame that settles by any route (its answer, its timer, a rejected run, the request's abort or the root's end) ends
  every unsettled frame of the tree that started after it, last first, inside that settle and before its own outcome is
  delivered. A frame already sent ends `timeout` and its token is cancelled. A frame not yet sent ends
  `unavailable`, nothing ran, and is never sent. The root's end does the same: it stops the later frames, last
  first, like any frame, then cancels each live frame, then releases and disposes the session.
- A nested frame is refused `unavailable`, nothing ran, while a settled frame of its tree still has its compose import
  running. Such a frame is late, not its parent's next child, and the refusal comes before it reserves a hold or an
  id.
- A nested frame's outcome is delivered to its caller only once its own compose imports have returned, so the caller
  stays suspended while anything the frame started could still run. A frame that opens a tree answers at once. No timer
  bounds the hold, because a release before the import returns could resume the composer beside a descendant the front
  cannot see. A store call in flight for an orphaned import ends with the request, whose end aborts its signal
  (ADR 0022, amendment 2026-12-15).

Object writes a child holds for the commit are dropped when its parent's frame ends; writes that committed at their
call stay (ADR 0023 section 5).

A parent's compose call reaches the front's core through its bridge. The core calls `driver.invoke` for the child with
the same `tree` token, and the front runs the child on the parent's session with a new id lease. The parent's isolate
stays suspended in its compose import. Rule 3's "one at a time" holds because JSPI suspends the parent's whole wasm
stack, and the outstanding-request rule turns any second message from the parent into a breach.

A depth-8 tree needs at most 8 ids in flight, plus stale children. A slot has 10 ids, matching the platform's 10
concurrent Dynamic Worker invocations per Durable Object (measured). A frame that finds no free id waits under its own
deadline. At the tree deadline the front settles the root and rejects each suspended ancestor's pending compose import;
the throw unwinds it with no guest code run. Only the frame computing at that moment can overrun, so composition adds at
most one frame's overrun per tree.

### 4. Where the deadline lives

- In the front, always. The core's request deadline (ADR 0022) and each frame's deadline are computed on the front's
  clock. The front's timers and clock run while children compute in an executor: M4's timer fired at 300 ms, and in M9
  it was late by 0 ms in 20 of 20 runs (measured).
- Never in the executor. Its clock is not trusted: M4 saw it blocked for 2.6 s, and a loader's clock reads early after
  child CPU (by reading, from the options memo). It gets no deadline it acts on, only `cpuMs` and `cancel`.
- Never in the child. Its clocks stand still while it computes (measured: 0 ms across a 30-million-step loop).

### 5. The poll

The runner calls `wasi:clocks/monotonic-clock.now` on every interrupt tick, about every 10,000 QuickJS poll points.
Restactd documents this so that an embedder without fuel or epochs can end a runaway script by trapping in its clock
import at a deadline (by reading, `lib.rs` at the pin). In jco 1.41.0's JSPI glue, `monotonic-clock.now` and
`compose.invoke` are already async imports, so M13's 90 microseconds per tick probably already includes one suspension
per tick (by reading the glue). M22a measured 43 to 254 microseconds per tick for `while(true){}` with the poll in
place. The JSPI build adds every `rest-act:plugin` import to the async list.

In the child, the stubs' hook counts every tick site: the clock, random, log and stream writes. Only the async
monotonic-clock import polls: when the count has reached K at a clock tick, it awaits `fwd.poll(seq)`, sent child to
executor to front. The front answers `{ stop: true }` or `{ stop: false, k }`. The other sites only count and cannot
suspend, so a poll that falls due on one waits for the next clock tick, which comes within one tick. The child cannot
poll every T ms,
because its clock does not advance during compute; polls are counted in ticks, and the front turns them into time on its
own clock.

**Choosing K.** A fixed K cannot fit the tick-cost range:

- The cheapest tick costs about 90 microseconds hosted (M13), and a poll costs about 14 ms (M8), both measured.
- Derived from restactd's fuel figures scaled by M13's rate: the costliest simple loop is about 1.4 ms per tick,
  allocating concatenation (restactd#1490) up to 42 ms, and a #1474-shaped stretch in a loop about 260 ms.
- A 10% overhead at 90 microseconds needs K of at least 1,400. A 1 s bound at 42 ms per tick needs K of at most 23.

So the front adapts K from the tick cost it observed. The constants are in `src/workerd/pollk.ts`, a pure module that
takes every timestamp from its caller, with constants taken from M22a:

- The first interval is K0 = 256 ticks, about 23 ms of compute at the cheapest tick (the child holds the same K0).
- At poll i the front computes the interval's compute time e_i = arrival time minus the previous answer's time minus r,
  floored at 0.001 ms, where r is the smallest gap between answers seen in this call (14 ms to start). It keeps tau, the
  largest e_i / K_(i-1) so far, where K_(i-1) is the k it asked for. The child counts at least that many ticks, so tau
  overstates the cost and a poll lands early, never late.
- **The first poll.** The front cannot see when the first interval began: queueing, a cold load and instantiation fall
  inside it. Its estimate is (arrival minus the time the frame was handed to the session minus 14 ms) / K0, floored the
  same way, and it answers that poll only. It is not kept as tau, which would hold K low after a cold start.
- If the time left is zero or less it answers `stop` and the frame settles `timeout`. Otherwise K_i = max(16,
  min(floor(min(150 ms, time left + 20 ms) / estimate), 4 K_(i-1), 65,536)): never below 16, at most four times the
  last, at most 65,536.
- The bridge also refuses a poll that is not the next in sequence, one that arrives while an import is outstanding and
  any poll from a `wr` or `cc` frame; each is a protocol breach that settles `host-error` and answers `stop`.

Polls then land about 150 ms of guest compute apart, and the last is aimed just past the deadline. A verb that finishes
within K0 ticks never polls. A longer verb pays one 14 ms round trip per 150 ms of compute: about 8.5% more wall time
and negligible CPU. A uniform runaway stops about 20 to 40 ms after the limit, at most about 160 ms if tau was
underestimated, which is within 1 s unless its tick cost rises more than about six times between two polls. Before the
first poll the bound is 1 s / 256, about 4 ms per tick. A guest that raises its tick cost after a poll stretches the next
interval up to K times its new tick cost, which only `cpuMs` bounds.

**Reading an answer.** Section 12 has the front treat what the child sends as hostile. The child holds the same line the
other way: a poll answer it cannot read as `{ stop: false, k }` with `k` an integer of at least 1, including a missing,
null or malformed one, counts as `stop`. It fails closed.

**What stop does.** The child's hook calls the child `Call`'s `fail("timeout", ...)`, which throws `HostAbort` from the
resumed import. QuickJS cannot catch a host exception, so it unwinds the runner's wasm frames; jco records the trap and
refuses to resume guest code on a trapped instance. `root.invoke` rejects and the child returns its outcome. A failed
poll (a rejected RPC, a cancelled context) counts as `stop`. The instance is discarded, since every call gets a fresh one.
Whether a stop inside `Error.prepareStackTrace` is honoured (restactd#1470) has its own test,
`test/workerd-child.test.ts`.

**Needs no restactd change.** M3 stopped a looping verb through an async clock import under local workerd (measured,
local), and M8 stopped a hosted JS child at its next poll against the front's clock (measured). The hosted runner with
this poll stopped 0 to 42 ms after a 300 ms limit in 9 of 9 runs across three verbs (M22a, measured). The restactd asks
(R1, R2) are about coverage, not mechanism.

**Variant, M22b.** The front pushes `stop(frame)` to the executor at the deadline, and the child polls the executor's
flag instead of the front. If a poll from child to executor costs under about 0.5 ms (M2 measured 0.06 to 0.09 ms
between a child and a plain-Worker loader on one thread), a small fixed K becomes affordable and the first part of
promise 2 would hold at tick costs up to tens of ms. M22b measured 0.50 and 0.59 ms per poll of an executor-held flag,
and a child stopped 14 to 19 ms after the limit in 20 of 20 runs when the front pushed stop. That is just above the
0.5 ms bar, so the front poll stays the default; the flag is not adopted, and could serve intervals of about 10 ms of
compute.
Promise 3 stays in the front either way.

### 6. `cpuMs`, `maxTicks` and wasm verbs

**`cpuMs`.** The front sets `cpuMs = ceil(deadlineAt - now)` once the session is granted, at least 1 and at most
2,147,483,647, so `cpuMs` is the time left. Admission wait comes off it; time in the executor's queue does not
(`front.ts`). A `validate` or a `compile` has no caller
deadline, so the driver gives each its own, 10,000 ms from the call, and `cpuMs` is the part of that left: about 10 s.
It must not be lower: a single-threaded child's CPU never exceeds wall time, so this value never ends an honest verb
before its limit, and the platform's end always lands after the front has settled. A lower value could kill before the
limit, which §limits cannot code honestly, since a CPU-ms cap is not a deterministic unit. It is never omitted, because
the plan's default is 30 s. Child CPU is outside both the front's and the executor's `cpu_ms` (M7, M20, measured).

**`maxTicks`.** Unchanged: the host option, the runner's default of 4,000,000, passed per call through WASI env. It stays
the runner's deterministic per-invocation cap (`429 cpu-budget`), which rule 3's alternative clause permits while no
`maxComputeUnits` is advertised. It is not a deadline mechanism here and is not lowered by default, because tick cost
varies about 3,000 times and a cap tight enough to matter ends legitimate heavy verbs early.

**Wasm verbs.** The wasm runner reads no clock during a run (`EPOCH_INTERRUPTION = false`; the host's deadline stands in),
so the poll cannot stop it. The driver reports a read-only flag `fuelClamp: true` (proposed name). The core keeps ADR
0015 section 5's clamp of 100,000,000 fuel per second of the verb's own wall limit, which ends a wasm loop `429` before
the wall. The core clamps when `preempts !== true` or `fuelClamp === true` (done in W6b, amendment 2026-12-13). ADR
0015's rate came from local workerd (1.89e8 per second); the hosted rate is about 1.15e8 per second (measured 2026-12-14, [#360](https://github.com/restact/restact-js/issues/360#issuecomment-7686831267)), above the clamp.

### 7. Isolate ids and reuse

Ids come from a fixed, slot-scoped set, `${kind}:${childBuild}:${slotName}:${k}` with k < 10, leased lowest free first.
`childBuild` is the first 16 hex characters of SHA-256 over the child digests present in `gen/integrity.js` (`jsChild`,
`wrChild`, `ccChild`), so changed child code never re-enters an old isolate. Each id has one call in flight, because
workerd#7814 says a CPU kill fails every request in flight in an isolate (M13 did not reproduce it). An id is free when
the executor observes its child's end. `load()` and per-call ids are never used: each is a new Dynamic Worker at $0.002
(by reading), which is $2,000 per million frames. A quiet tenant mostly uses k = 0, about one creation per kind per day.

Every reuse level gives each call a fresh component instance and so a fresh QuickJS heap. Ruling 26 sets the level: reuse
only within one tenant's slots (L2). A fresh isolate per call (L1) retires the isolate after each call with a deferred
`abortIsolate()`, which is present hosted (M16, measured), undocumented, and aborts the process on local workerd; it is a
driver option (`freshIsolatePerCall`, proposed) and the level of the anonymous bucket on a frozen clock, where M22c
prices it acceptably. Where the clock advances (local workerd, `wrangler dev`) the anonymous bucket is L2, because L1's
retire would end the process; `preempts` is false there, so only trusted verbs run (`createCore` requires
`trustedVerbs: true`). The level of an identified tenant is L1 only under `freshIsolatePerCall` on a frozen clock (amendment 2026-12-06). L1's
"nothing persists" is verified hosted (G5, 3 of 3, 2026-12-14, [#360](https://github.com/restact/restact-js/issues/360#issuecomment-7686831267)).
Reuse across tenants (L3) needs shared slots and is not offered.

**Executor reset (accepted).** If an executor object resets with children in flight, its new instance may lease an id
whose old child is still burning, and a CPU kill of the old child could fail the new call (promise 4). The corner is
accepted (Chris, 2026-12-04, #320). At worst one call fails, for the same tenant, after a reset that lands during that
tenant's CPU overrun; ids are per tenant, so it never reaches another tenant, and the caller can retry. An instance
generation in child ids would close it, but costs fresh creations after every wake. Cloudflare's docs make the corner
rare: a pending call to a child blocks the executor's eviction, and a reset lets in-flight requests that do not touch
storage finish. They do not say whether a reset cancels a child already past its limit.

**The retire hook as built** (`src/workerd/retire.ts`; #336). An executor at L1 needs a `retire` function and refuses to
construct without one; the Durable Object supplies `createRetire`. The id stays leased until the hook settles.

1. `retire()` goes to the old isolate through an entrypoint at `cpuMs` 50, as does every call the hook makes. The child
   replies first and aborts on a later turn. The reply and any error from it are ignored: a child's own word proves
   nothing, because an escaped verb can say whatever it likes.
2. The hook then asks the loader for the same id with a `getCode` callback that sets a mark, and runs an empty frame on
   it with a bridge that throws. The platform is assumed to call `getCode` only when it creates an isolate, so the mark
   is the only proof that the old one is gone. What the probe's child returns is dropped. If the mark is not set the
   hook waits 25 ms and probes again.
3. The whole hook is bounded at 2,000 ms, with the pauses capped at what is left. On expiry, or on a throw from the
   loader or an entrypoint, it rejects with a fixed text that is never the abort message, so the underlying error does
   not reach a log. The executor then quarantines the id, which counts toward the cap of 10.

The assumption about `getCode` was checked in the hosted run of 2026-12-14 (G5, 3 of 3, [#360](https://github.com/restact/restact-js/issues/360#issuecomment-7686831267)): a
fresh isolate after a retire keeps no state. If the platform ran `getCode` for a live isolate too, the
mark would prove too much and L1's "nothing persists" would not hold; if it never ran it on re-creation, every retire
would expire and quarantine its id, which the cap makes loud.

**Quarantine.** Under L1 a retire that throws, rejects with anything but `abortIsolate() was called.`, or returns a
non-thenable may leave a live isolate, so its id is quarantined and never leased again. With k < 10 ids and a quarantine
that can grow, k can pass 9. A quarantine lasts for the executor instance and resets with it, which is the #320
corner. Once 10 ids are quarantined, across kinds, nothing more starts on that instance: every run answers
`unavailable`, "nothing ran", until it resets. Retires already pending may still quarantine their ids, so ids in
flight plus quarantined stay under 20 and k stays below 19. L1's end signal is the settled retire hook, which must
settle in bounded time; the hook bounds itself (2,000 ms, above) and does not take the child's own rejection as the
abort signal (#336).

### 8. Slots: names, caps, queue, placement

- A slot is `${tenantKey}:${level}:${i}` with i < S and level `L1` or `L2`; the anonymous bucket is one tenant, key
  `anon` (`anon:L1:*` on a frozen clock, `anon:L2:*` where the clock advances), and an identified tenant's key is a
  hex prefix of 16 to 64 characters. The level is in the name so that changing `freshIsolatePerCall` moves a tenant to other objects instead of changing the level of one whose isolates
  hold state. A call with no tree option is anonymous. An object fixes its slot name and level at its first good admit
  and refuses another (`executor is fixed to another slot`). Names come only from the authenticated root principal.
- Admission: the front calls `tryAdmit` on each of the tenant's S slots in turn from a random start, then `admit` at the
  start slot with a ticket. `tryAdmit` answers `busy` while a tree holds the slot or anyone waits. An object holds at
  most 16 tickets (`too many waiting admits`); a ticket that is still waiting, empty or not a string is
  refused (one whose admit has ended may be used again), and `cancelAdmit(ticket)` ends a waiting one.
- Caps: T = 1 tree per slot, held until all the tree's children have ended; 10 ids per slot; a per-slot queue of 16
  waiters, counting both frames waiting for an id or for their kind's bundle check (section 2) and trees waiting in
  admit, each under its own deadline, beyond which the call is `unavailable` (503, "nothing ran", `Retry-After: 1`); byte admission per slot (#248), which keeps the
  executor's own isolate, which carries frames up to the 32 MiB RPC cap, under its memory limit. The cap is 32 MiB of
  frames held in the slot's queue. A frame over 32 MiB, or one that is not a byte array, is refused `unavailable` with
  nothing run, and a queued frame that would take the held total past the cap is refused the same way.
- The caps live in the executor because the core's counters for #248 and #301 live in each front isolate's memory, so on
  Workers they are not a global bound. A Durable Object name is a global singleton, so S x T per tenant holds across all
  front isolates and locations. That bound limits an attacker's spend. Defaults: S = 2 for an identified tenant, 4 for
  the anonymous bucket, T = 1, all configurable. Tracked in #316.
- Placement: an executor lives where it was first created, so tenants spread across regions pay a cross-region round
  trip per hop and per poll. A region part in the name, with a location hint, would multiply the per-tenant bound by the
  number of regions; it is not in the default (#321).

### 9. Fail-closed behaviour

At construction the front refuses without exactly one of `externallyContained` or `uncontained` (ADR 0023 ruling 22),
without `budget` (or the named `budget: false`), without a `waitUntil` that is a function and does not throw when it is
tried, and for any option out of range, and it reports `preempts: true` only if the probe of section 11 found a clock
that stood still. It refuses to be built outside a request (amendment 2026-12-24). The front cannot check the executor's
`env` or its bundles at construction, because both live in another script and reading them is I/O. So the executor
refuses, and the front reports:

- The executor's Durable Object checks its `env` in its constructor: `LOADER` and nothing else, with a fixed text that
  names no bound key.
- It checks each kind's child bundle through `verify(kind)` once and keeps the verdict for the life of the object;
  concurrent uses share one check. An admit checks the kind it carries, and any other kind is checked before its first
  frame (section 2). A missing or unknown kind is `bad admit request`. A failure at admit answers `unavailable` with a
  fixed text and fixes neither slot nor level. A failure at a frame answers `unavailable`, nothing ran, with the same
  text and `reason: "bundle-refused"`, sent whether or not diagnostics are on; it is not a kill, counts toward no
  backoff or quarantine, and frees the frame's place and token. In both cases the front reports `unavailable`, "nothing
  ran", with a `start-failed` event classified `executor-unavailable`, one for each refused call, which carries the
  executor's text only as `untrustedHead`.
- A bundle the host omitted is not an integrity failure: the kind is admitted and its frames answer `unavailable`
  (section 1).
- A damaged bundle of one kind leaves the other kinds served. With a damaged compiler bundle, `js` calls run and the
  operator hears of it at the first compile.
- A wire mismatch (section 2) is refused with `reason: "wire-mismatch"` and the fix text; the front reports a
  `start-failed` event classified `wire-mismatch` and classifies only from that field.

An optional async `driver.verify()`, which would run one admit as a deploy smoke, is recommended and not built
([#449](https://github.com/restact/restact-js/issues/449), under
[#314](https://github.com/restact/restact-js/issues/314)). One admit checks one kind's bundle.

Per call:

- An executor, loader or admission failure before the child starts is `unavailable` (503, "nothing ran", `Retry-After`).
- A nested frame whose composer's frame has ended, or whose tree has a settled frame with a compose import still
  running, is `unavailable`, "nothing ran" (section 3).
- A failure after the child may have started is `host-error` (500).
- A platform CPU end before the front's deadline should not happen; if it does it is `host-error`.
- A platform memory end is `host-error`, because `memoryLimitBytes` stays absent. The documented 128 MB for a child does
  not match the measured end between 256 and 512 MiB.
- A full queue is `unavailable`, "nothing ran". A kill-rate backoff is too (amendment 2026-12-13). An open budget
  breaker would be; it is not built (W7, [#317](https://github.com/restact/restact-js/issues/317)).
- The driver never falls back to running in process, and no executor call is started or held under `waitUntil` (M5), except a shared compile, which is held with the writes that store it until they settle, and for at most 30 s from its start.

Amendment, 2026-12-13 (Nathan Byrd approved the design on 2026-12-13, #317 W7c): the front uses the ledger, so the daily
budget breaker of section 10 is built. `budget` is `{ childSecondsPerDay, namespace }` or `false`; `namespace` needs
`idFromName` and `get`, `childSecondsPerDay` is a positive integer up to 2,147,483,647, and the `BUDGET` stub is made on
the first lease, never at construction. Every call makes a synchronous entry check before its frame is encoded: when
the isolate already knows the day cannot cover the call, or its unreachable backoff is running and its balance cannot
cover it, the call answers `unavailable` before any copy of the input and any executor call. Otherwise the front reserves
before admission, so a lease runs beside it, and sends only once the hold is granted. The need is
`R = cpuMs + 3,000 ms`, priced as a safe integer from the deadline (capped at the timer's range) before admission, and
13,000 ms for `validate` and `compile`; at send the hold shrinks to `R` computed from the time then left. A frame never
sent returns its hold whole. A sent frame is charged its wall time, and the whole `R` when its run rejects. A run still
unanswered when the request ends is settled `rejected` and charged `R`, so no hold outlives the isolate's request. A
refused hold ends the call through `bridge.refuse(message, retryAfterMs)`, which settles `unavailable` with
`minted: true`; the front's fixed text is the only text the caller sees, never the object's. The texts are "the day's
child-time budget is spent and nothing ran" and "the child-time budget could not be checked and nothing ran".
`retryAfterMs` is the time until the front can ask again for a spent budget (section 10, amendment 2026-12-31)
or the backoff left for an unreachable object. The core sends 503 with `Retry-After` clamped to 1 to 30 s.
Refusals are `start-failed` events classified `budget-spent`,
`budget-unreachable` or `budget-wire-mismatch` (the last with the fix "deploy the front script whole, from one
@restact/runner version"); `events.ts` and the core are unchanged. A composed frame reserves its own `R` and a suspended
ancestor keeps its hold, so a tree of depth d can hold d reservations. The guards apply to every call, trusted or not;
`budget: false` is the named opt-out. Sizing is in the [runner README](../../packages/runner/README.md#hosted-cloudflare):
each evicted isolate strands about one call's limit plus 3 s plus one lease unit, and one tenant that keeps its S slots
busy all day can spend S x 86,400 child-seconds. This is breaking for a host with `budget: { childSecondsPerDay }`, which
now needs `namespace`. Slices: W7c is done, and section 10's breaker is built.

Amendment, 2026-12-15 (diagnostics only; no limit, budget, backoff or classification changes): `createWorkerdDriver` takes an optional `diagnostics` function that only the hosted test kit sets. The option and its exported types are experimental: the record's shape may change in any release. The function receives one record for each call that opens a frame or that the budget refuses first, made of fixed words and numbers: the cause the call ended on (the three 503 causes of #622, `all-backing-off`, `budget-spent` and `budget-unreachable`, apart from each other and from an executor's own refusals), the CPU limit sent, the front's times, and, when the front sets it, the executor's wall time for the child and its scrubbed end category (#621). The front asks the executor with `diagnose: true` in the run options; the executor classifies the rejection it used to drop and sends no text. Nothing in the record reaches a caller, and without the option the executor's run answers are unchanged. A queued admit refused by a full queue or an aborted wait now always carries `reason` `queue-full` or `aborted`, which a front that does not know the field ignores.

Amendment, 2026-12-23 (diagnostics and memory use only; no limit, budget, backoff, retry or answer changes): the record gains `rejection`, set only for the cause `run-rejected`, that is when the front's run call to the executor itself rejects and the executor reports nothing. It holds a fixed category (`memory-limit`, `cpu-limit`, `code-updated`, `overloaded`, `wall-time`, `connection-lost`, `reset`, `exception` or `other`, the first that the error's message or its `overloaded` or `durableObjectReset` flag matches), one fixed sentence per category, which says what the error names and claims no cause, the language's own error name, the platform's `remote`, `retryable`, `overloaded` and `durableObjectReset` flags when they are booleans, and the message's length, never its text. It is separate from `end`, which is why a child's run rejected as the executor reported it. Without the option the error is not read.

The executor's check of a child bundle decodes each core into a preallocated array with an index loop, not through a list of its characters. Measured in Node with the shipped `js`, `wr` and `cc` bundles, not inside workerd. On Node 22.23.4, over 9 runs of each on one machine, the whole check took a median 1.1 s of CPU (0.96 to 2.8 s) decoding through a list and 0.17 s (0.14 to 0.31 s) with the loop. With no heap limit set, the V8 heap peaked near 190 MB with the list. The smallest old-generation limit at which the check passed was 104 to 112 MB with the list on Node 22.23.4 and 24.24.0 (96 MB on 24.22.2), and 40 MB or less with the loop. A Durable Object isolate is limited to 128 MB: the list decode came close to that and was not shown to exceed it. That memory resets caused the rejected runs of the hosted run of 2026-12-23 is suspected and unconfirmed ([#621](https://github.com/restact/restact-js/issues/621)).

### 10. Spend guards

Amendment, 2026-12-31 ([#595](https://github.com/restact/restact-js/issues/595)). Nathan Byrd chose two independent,
opt-in `budget` options. `childSecondsPerTenantPerDay` applies separately to each identified tenant and
`anonymousChildSecondsPerDay` applies once to all anonymous traffic, including verified webhook deliveries.
The range and units match `childSecondsPerDay`.
Omitting both preserves the deployment breaker alone. `budget: false` disables all three.

The deployment ledger keeps its name, storage format and lease protocol. Each lease and return gets a fresh
Durable Object stub, since workerd binds the stub to its request. Each enabled quota has a ledger over
another object in the same namespace, named `restact-budget:anon` or `restact-budget:<tenant label>`. The label
is the slot HMAC where a key is configured. A key rotation starts new identified quotas. The label includes no
level, slot, tree token or deploy marker. Each object holds one day and one count. Each front caches at most
1,024 identified ledgers plus the anonymous and deployment ledgers. On eviction a ledger returns unused time
once its outstanding holds and lease finish. A replacement must lease against the durable count. A lost return
errs closed. The 60 s bound below applies separately to each ledger. The front uses `waitUntil` for each lease or refund
until it answers or times out after 5 s. If a request loses both the lease reply and its timer, the next caller
expires the stale lease on demand. A refund is never retried because the counter may already have credited it.
An unreachable counter backs off independently so that one tenant's failed object cannot block the others.

A cached deployment refusal takes precedence. Otherwise the front reserves quota before deployment time,
alongside admission. This keeps over-quota traffic from consuming deployment leases. A failed second reservation
releases the first. Both shrink at dispatch, use the same send and settlement timestamps, and follow section 9
for cancellations, unanswered runs and refunds. Each hold belongs to its reservation day. No refused frame runs.

A spent quota is `quota-spent` in coalesced `start-failed` events and diagnostics. Only the deployment ledger
emits backoff transitions. The front mints `quota` and the core answers 429 with
fixed text for invokes, validation, compilation and cold rebuilds. A root receives the same bounded retry hint as
for the deployment breaker. A parent passing up a refusal gets no retry hint and cannot say nothing ran. A shared
build refused on another tenant's quota can be retried once under the waiter's own tenant within its deadline.
Successful builds and stored artifacts stay shared. Deployment exhaustion and unreachable objects remain 503.

Amendment, 2026-12-31 (Nathan Byrd, [#1040](https://github.com/restact/restact-js/issues/1040), W7b and W7c).
Another isolate can return unused time after the object answers `spent`. The front remembers `leftMs` for 60 s
or until the object's UTC day ends, whichever comes first. During that interval a smaller shortfall that fits
can still request a lease, and a grant clears the remembered remainder. After the interval, the next call that
needs a lease asks again. There is no background poll. Another `spent` starts a new interval. The front still
emits `backoff-entered` for `budget-spent` only once per day.

- `cpuMs` on every child call; `requestTimeoutMs` stays the host's ceiling.
- S x T trees per tenant, enforced structurally in the executors (section 8).
- The per-slot queue cap and byte admission.
- The quarantine cap: once 10 ids are quarantined on an executor instance nothing more starts there, so a failing
  retire hook cannot keep growing the number of isolates the slot pays for (fewer than 20 ids in all, section 7).
- Kill-rate backoff (built, amendment 2026-12-13; #317): a slot whose children's runs reject four times in 60 s backs
  off (1 s, doubling to 30 s), using ADR 0023
  section 5's backoff semantics. A hostile tenant loses only its own capacity.
- A daily budget breaker (built, amendments 2026-12-13; #317): the driver refuses to start without
  `budget: { childSecondsPerDay, namespace }` or the named opt-out `budget: false`. The front reserves each call's
  child time (`cpuMs` plus 3 s, 13 s for `validate` and `compile`) from one `BUDGET` Durable Object in the front's
  script through a lease ledger, charges the wall time, and refuses 503 once the day's figure cannot cover a call or the
  object cannot be reached. This is §security's fail-closed circuit breakers and spending caps applied before dispatch.
  The executor keeps one binding. The original design flushed counts in batches; the ledger replaced it because a flush
  loses its counts at eviction (amendment, W7b).
- A tree-wide log budget in the core (#315).
- No warm pings and no batching across callers.
- On the Cloudflare side: account and Durable Object spending limits as a backstop on a dedicated account, alerts, WAF
  rate limits, log head sampling and invocation logs off on the executor.

### 11. Gate and refusal

**Gate (ruling 25).** On hosted Cloudflare the driver reports `preempts: true` under promise 2's two-part form (ADR 0023
section 1). Untrusted verbs and, by ruling 8, composition follow once the hosted contract job passes depth 8, provided
spec question S2 is accepted (restact/restact#221). If it is refused, a fact `boundsGuest` (proposed name) is added to
ADR 0019 with its own amendment, the driver ships under it without composition, and `preempts` stays `false`. The flip to
`preempts: true` is in W8, and not before. The gate is open since 2026-12-24 (amendment 2026-12-24).

**Probe (ruling 28).** The driver reports `preempts: true` only when the host states containment (`externallyContained` or
`uncontained`) and a frozen-clock probe at construction passes: about 5 ms of synchronous counted work in the front, and
the clock stands still. If the clock advances, the driver reports `preempts: false` with the reason, and `createCore`
refuses untrusted verbs (ADR 0019). It fails closed both ways on hosted Cloudflare: if Cloudflare ever advances clocks,
hosted hosts refuse loudly. If local `workerd` ever freezes clocks, the probe would fail open; that risk is named. An
enforcement probe in the executor (a spinning child under `cpuMs` 5) tests the property directly but costs about 2.2 s
on every cold executor, and lost.

**Self-hosted (ruling 29).** Self-hosted `workerd` and `wrangler dev` keep no untrusted path at this record. Developers
set `trustedVerbs: true` for their own code under `wrangler dev`, and untrusted CI needs hosted runs (W8). The path to
design is an external executor: the self-hosted `workerd` front calls ADR 0024's process executor through a service
binding or an HTTP seam. That is #319, a release item. Amended 2026-12-28 ([#319](https://github.com/restact/restact-js/issues/319), ADR 0042 X7): [ADR 0042](0042-external-executor.md) is that
design: `createExternalDriver` from `@restact/runner/workerd/external`.

### 12. Threat model

- **A verb in its sandbox** gains CPU and wall time up to the two-part bound for each frame, one id in its own tenant's
  slot until its end is observed, 64 log lines per frame, and calls to its own frame's imports, which the front checks
  and serves with the closures the core built for that frame: the caller's authority, attenuated by the verb's grants.
  After settle the front refuses everything from that call. The verb gains cost and its own tenant's availability, never
  authority beyond its frame.
- **A verb that escapes QuickJS and wasm into its child's JS** controls the glue. It can stop polling, which leaves it
  to the platform's end; forge outcomes, which the front re-derives (it can still answer its own call with a code the
  server attests, as ADR 0023 section 3 says); and, under L2, persist into later calls on that id. Those are the same
  tenant's frames, so it reaches the same root principal's data and bridges and never another principal's. The exception
  is a local workerd or `wrangler dev`, where the anonymous bucket runs at L2: an escape that persists into later calls
  reaches other anonymous callers' frames. That is accepted because `preempts` is false there and only trusted verbs
  run. Under L1 nothing persists (verified hosted, G5, 2026-12-14, #360). It has no `fetch`, no `env` (measured) and
  no bindings.
- **An escape from the V8 isolate** reaches the executor's process. By Cloudflare's claim it reaches no other customer.
  Inside the account it reaches the executor script, which holds only the loader, and possibly other children in that
  process: other callers' frames and bridges. That exceeds the caller's authority. ADR 0023 section 6 and its Runtimes
  table state this for hosted Cloudflare, and the README points mutually hostile tenants to the process executor
  (ruling 6). The separate executor script keeps the front's stores and secrets out of reach; in the spike's single
  script they were reachable.
- **An object value** reaches the child as capped bytes (12 MiB input, 32 MiB RPC cap). A value read through an import
  comes back as a checked import result.
- **A caller** chooses the root and its input and spends only its own tenant's S slots. It cannot name another tenant's
  slot or id. Anonymous callers share one bucket, so one of them can delay the others, with spend capped at S_anon.
- Whatever the executor or child sends is treated as hostile and re-checked in the front.

### 13. Contract mapping

| Promise or MUST                                                                                                                                                                       | What this design delivers                                                                                                                                                                                                                                                                             | Evidence                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1: settles once, never rejects, within 1 s of the limit, counting queueing and cold load                                                                                             | The front's timer settles at the limit or at an abort of `signal`. Every RPC error is caught and mapped. Queueing and cold loads fall within the front's timer.                                                                                                                                       | Measured: M4, M9. Never-rejects is by design.                                                                                                                                                                                                                                                |
| P2: the guest stops within 1 s                                                                                                                                                        | Two-part form. Polled code stops at its next poll after the limit, about 20 to 160 ms for uniform loops, within 1 s unless tick cost rises more than about six times between polls. Everything else is ended by `cpuMs` plus the overrun.                                                             | Measured: M8 (JS child, stop 45 to 75 ms after a 300 ms limit), M3 (runner, local), M13, M22a (hosted runner with the poll: stop 0 to 42 ms after a 300 ms limit, 9 of 9). The overrun: 2.1 to 2.3 s on a fresh isolate (six runs), about 0.1 s on repeats (M6, M14); no documented maximum. |
| P3: after settle, nothing dispatched, no log line, late reply dropped                                                                                                                 | Enforced in the front's bridge. A pending import of a settled frame is rejected, which traps the guest.                                                                                                                                                                                               | By design. M17: a rejection reaches the child and its `finally` runs.                                                                                                                                                                                                                        |
| P4: ending one call ends no other                                                                                                                                                     | One call per id. A child's CPU or memory end stays with it.                                                                                                                                                                                                                                           | Measured: M21, M20, M13. Residual: an executor reset (section 7); the front isolate's own death, as on any driver.                                                                                                                                                                           |
| P5: a slot is free once its end is observed                                                                                                                                           | Ids, and a tree's admission, are freed only when the executor observes the child's end.                                                                                                                                                                                                               | Measured: M19 (the end was observed at `cpuMs` plus 2.35 s), M13.                                                                                                                                                                                                                            |
| §limits: wall-clock and memory limits per invocation; MUST terminate                                                                                                                  | Wall: `504` at the limit from the front, and the guest is terminated by poll or platform, late. Memory: the guest's own caps, as on every driver (24 MiB heap or `heapBytes`; the wasm clamp).                                                                                                        | Measured for the platform end; the runner caps are by reading. The spec sets no latency; S1 (restact/restact#220) asks for a SHOULD to document it.                                                                                                                                          |
| §composition rule 3: one deadline per tree; one call at a time; termination at the tree deadline; no `maxComputeUnits`                                                                | One deadline (core, unchanged). One at a time (JSPI suspension plus the outstanding-request rule). Termination: polled frames at their next poll, others by the platform after the overrun, at most one frame per tree overruns. `maxComputeUnits` stays omitted on a composing core (ADR 0015, H19). | Termination latency is the open reading: S2 (restact/restact#221).                                                                                                                                                                                                                           |
| §security: per-invocation limits, a shared tree bound; SHOULD per-tenant quotas with breakers and caps before dispatch; SHOULD process or VM isolation; SHOULD reduce timer precision | Limits and the tree bound as above; S x T per tenant, kill-rate backoff, the budget breaker. Isolation is V8 isolates: the process or VM SHOULD is not met, and the README points hostile tenants to the process executor. Hosted clocks stand still during compute.                                  | By design and reading.                                                                                                                                                                                                                                                                       |
| §errors: codes only the server attests                                                                                                                                                | The front re-derives `minted` from what it handed over and from build attestation. A forged `timeout` is 422.                                                                                                                                                                                         | By design (ADR 0023 section 3).                                                                                                                                                                                                                                                              |

### 14. The residual: what only `cpuMs` plus the overrun ends

At the pinned build, restactd's `POLL-INVENTORY.md` lists open stretches between interrupt-handler calls. Sizes are
restactd fuel scaled to hosted time by M13's rate (derived).

| Issue | Stretch                                                         | Size                                           |
| ----- | --------------------------------------------------------------- | ---------------------------------------------- |
| #1474 | `new Uint8Array({length: 4<<20})`                               | 1,469M fuel, about 0.26 s                      |
| #1490 | Allocating interpreted loops                                    | 20M to 235.6M fuel per tick, up to about 42 ms |
| #1489 | Rope flattening, widening copy, long string compares, frees     | Up to 137.7M fuel, about 25 ms                 |
| #1674 | Hash chains on crafted keys                                     | Unmeasured                                     |
| #1676 | Prototype-chain walks                                           | Linear in the heap                             |
| #1675 | TypedArray sort tail                                            | Linear                                         |
| #1472 | One huge JSON token, text conversion or wide join element       | Linear                                         |
| #1496 | `BigInt(string)` and `Number(text)` of a long text              | Linear                                         |
| #1471 | Denormal number to string (dtoa)                                | About 900k fuel                                |
| #1504 | Short back-references and long literal runs in a regexp         | Uncharged                                      |
| #1578 | Realloc copy when a block moves                                 | 13.6M to 21.3M fuel                            |
| #1473 | Garbage-collection pass                                         | About 7M fuel at 1,000 results of 254 captures |
| #1648 | Script compile and regexp compile, which read no clock          | Script compile unmeasured                      |
| #1470 | Tick-cap abort dropped inside `Error.prepareStackTrace`         | Affects `maxTicks`                             |
| #1765 | Spread call over a holey array; short empty-replacement replace | Just over the stretch ceiling                  |

Also outside the poll: the inventory's unaudited sites (`Date.parse`, the bytecode emitter, modules, WeakRef, GC
internals); wasm runs and compiles, which read no clock; a guest that shapes its tick cost against K; and an engine
escape. On hosted workerd a stretch shorter than the poll interval is only a heavy tick. Only long stretches, or chains
of them shaped against K, reach the platform end. restactd#1505, named in #16's batch-2 post, is closed by restactd#1647,
which is in the pinned build.

By the wall clock, the platform end lands no later than the limit, plus the time the child spent suspended before the
limit, plus the overrun. That is at most twice the limit plus 2.3 s, for a child suspended almost throughout that then
computes across the deadline. Only a Cloudflare change narrows this bound.

## Spike assumptions and results

ADR 0023 section 6 listed these assumptions before the spike. The table keeps them with what #16 found.

| Assumption                                                               | Result                                                                                                                                                                                                                                                                                                                                                                                                        | Evidence                                                          |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| The loader runs under local `wrangler dev` and enforces `cpuMs` there    | The loader runs on bare `workerd` and on wrangler. `cpuMs` is not enforced locally: a looping child never returns and the whole process stops answering. Hosted enforces it, late.                                                                                                                                                                                                                            | Measured, local and hosted                                        |
| JSPI works in a loaded Worker with jco's async glue and the pinned wasm  | Holds. The pinned `js_runner.wasm` ran a verb whose compose import awaited a parent RPC; the real runner ran 50 warm calls in one hosted isolate (p50 24 ms). `runner.ts`'s `Call` does not serve a suspending import unchanged (dispatch refuses a promise; `runOn` is synchronous), so W1 adds the adapter.                                                                                                 | Measured: M3, M13                                                 |
| The parent can end a running loaded Worker at a wall-clock instant       | Fails. Nothing outside the child stops it: abandoning the call or aborting a signal leaves the child running for seconds, and a spinning child ended only at `cpuMs` plus 2.35 s. Dropping the stub does not stop it either, and `load()` takes no `AbortSignal`. Replaced by the two-part promise 2 (section 5).                                                                                             | Measured: M19                                                     |
| The parent's timer fires while the loaded Worker loops                   | Depends on where the loader lives. With the loader in the front's own thread a deadline poll does not work: the front's clock stayed at 9 to 14 ms over a 1 s run and its 300 ms timer never fired (M1). With the loader in a Durable Object, the front keeps its clock and the timer fires on time (M4: 300 ms; M9: late 0 ms in 20 of 20). This is why the executor is a Durable Object in a second script. | Measured                                                          |
| A loaded Worker over its memory ends alone, and the parent sees an error | Holds. A child allocating to 1 GiB died with "Worker exceeded memory limit." at about 2 s; a concurrent child in the same Durable Object finished and the object was not restarted. The end lands between 256 and 512 MiB against a documented 128 MB, so `memoryLimitBytes` stays absent.                                                                                                                    | Measured: M21                                                     |
| `load()` gives a fresh isolate, affordable per call                      | A fresh isolate, yes. Not affordable: each `load()` is billed as a new Dynamic Worker, at $0.002 beyond 1,000 a month, which is $2,000 per million calls. The driver uses `get()` with fixed ids (section 7).                                                                                                                                                                                                 | Billing: the read-back (Cost); `load()` freshness measured, local |
| Bridge RPC does not exhaust `subRequests`, and RPC carries 12 MiB        | RPC carried 1, 4, 12 and 16 MiB both ways, with a 32 MiB cap (the error text is quoted on #16, local). `subRequests` was not enforced locally; hosted, 1,000 calls through one slot ran without error (M18, a kit child, not the runner).                                                                                                                                                                     | Measured                                                          |
| (new) Concurrency                                                        | A plain Worker request may have 4 Dynamic Worker invocations in flight and a Durable Object 10; the next is refused with a quoted error.                                                                                                                                                                                                                                                                      | Measured: M4                                                      |
| (new) A fixed-set `get()` id                                             | One isolate served 1,000 calls (M18); one call per id keeps a CPU kill from failing a second call, though M13 did not reproduce workerd#7814.                                                                                                                                                                                                                                                                 | Measured                                                          |

## Cost

Unit prices, by reading on 2026-11-29: a Workers request $0.30 per million, CPU $0.02 per million ms, a Durable Object
request $0.15 per million, Durable Object duration $1.5625 per million seconds at 128 MB, Dynamic Worker creation $0.002
beyond 1,000 a month. The unit prices and the profile table are list price by reading. The read-back below, posted on
[#16](https://github.com/restact/restact-js/issues/16#issuecomment-7335301666), is the account's Workers & Pages
overview and Billable Usage for the spike. Every hosted run was on 2026-11-29, the first day of the billing period, so
the totals cover the spike and nothing else, and all of it fell inside the included amounts ($0.00).

| Item                                | Total for the spike                                             |
| ----------------------------------- | --------------------------------------------------------------- |
| Dynamic Workers                     | 332                                                             |
| Workers requests                    | 1.81k                                                           |
| Workers CPU                         | 173.25k ms                                                      |
| Durable Objects requests            | 1.72k                                                           |
| Durable Objects duration            | 27.59 GB-s                                                      |
| Durable Objects rows written / read | 783 / 548 (the spike's log object; the executor stores nothing) |

- **Creations (M18 confirmed).** 1,000 calls through one slot and one `get()` id did not bill 1,000 creations; the whole
  spike shows 332. A tally of the spike scripts gives about 330 unique children (about 264 `load()` children in the
  first hosted run, about 50 in M1 to M7, about 20 fixed ids in batch 2 and 4 in M22), within the tally's error of about
  15. So a creation is billed once per unique id (or `load()`) per day, not per isolate. This is strong evidence by
  tally, not proof.
- **L1 retires.** M22c's 40 deferred `abortIsolate()` retires, M16's retires and the CPU-kill re-creations apparently
  added no creations, so L1 stays the anonymous default on hosted Cloudflare at about 37 ms per call.
- **Requests per verb.** 1.81k Workers requests fits one per front request plus one per call into a child (M18 alone is
  1,000), and 1.72k Durable Object requests is mostly M18's 1,000 executor calls: about one front request, one executor
  request and one child request per verb, as the design assumed.
- **Overrun CPU is billed (measured 2026-12-15, [#360](https://github.com/restact/restact-js/issues/360#issuecomment-7720371980)).** The 173 s mixes deliberate burns with about
  30 to 40 kills and could not be split from a per-day total. The burst of 2026-12-15 ran four spins at `cpuMs` 100 alone
  in a UTC day and recorded 8.40 s of child CPU, about 2.1 s each, not the 0.4 s the limit alone gives.
- **The one-time run (measured 2026-12-14 and 2026-12-15, [#360](https://github.com/restact/restact-js/issues/360#issuecomment-7720443876)).** It created 122 Dynamic Workers
  (118 on the run day, 4 in the burst) and cost $0 beyond the plan. [Workers CPU](https://github.com/restact/restact-js/issues/360#issuecomment-7720371980)
  was about 64.7 s on the run day (64.18 s in the children, 0.53 s in the front) and another 8.4 s in the burst.
  With the same code throughout, the burst's four fixed ids gave exactly 4 creations,
  and the analytics count for the spike, 332, matches the dashboard's Billable Usage figure.
- **No long Durable Object idle tail.** 27.6 GB-s is about 220 s at 128 MB, close to the executors' active time across
  the runs.

Assumptions: front CPU 2 ms per call (unmeasured); runner instantiation 5 ms CPU (unmeasured); 20 ms of executor wall per
warm call (derived); a poll costs 14 ms (M8); the overrun is 2.1 to 2.3 s and billed as CPU (measured 2026-12-15, #360); reuse level L2. A
poll suspends the child, so no child CPU is billed during it (by reading), and RpcTarget callbacks are not new requests
(by reading; M18 shows requests per call). A poll costs about $0.02 to $0.03 per million, and its real cost is latency
and slot time.

| Profile, per million calls (derived)                            | Front | Executor   | Child        | Total                             |
| --------------------------------------------------------------- | ----- | ---------- | ------------ | --------------------------------- |
| Fast verb, 5 ms, no poll                                        | 0.34  | 0.18       | 0.50         | $1.02                             |
| Slow verb, 200 ms, 2 polls                                      | 0.34  | 0.54       | 4.40         | $5.28                             |
| Uniform runaway, 2 s wall (stopped about 30 ms after the limit) | 0.34  | 3.35       | 37.30        | $41 (was $91.51 without the poll) |
| Adversarial (unpolled, shaped or escaped), 2 s wall             | 0.34  | 6.7 to 9.8 | 84.30        | $91 to $94                        |
| Adversarial, 30 s wall                                          | 0.34  | 50 to 97   | 644.30       | $695 to $742                      |
| Composed tree, 2 s, hostile maximum (about 52 frames)           | 1.38  | 3.3 to 6.7 | 21.4 to 64.8 | $26 to $73                        |
| Composed tree, 30 s (about 790 frames)                          | 16.1  | 47 to 50.5 | 317 to 360   | $380 to $430                      |

One frame takes at least about 38 ms: the compose import hop (14 ms, M8), the new-frame hop (15 ms, M18) and
instantiation (about 9 ms). The options memo's $271 and $3,396 assumed 5 ms per frame; the measured hops cut the
realistic maximum number of frames about eightfold. The lower end of each tree range assumes the last running frame is
polled, the upper end that it is adversarial.

- L1 adds about $0.6 to $1.0 per million calls in startup CPU, $0.09 in executor duration and about 55 ms of latency. If a
  retire bills as a new creation it adds $2,000 per million, and L1 is ruled out (M22c).
- Worst case per slot-day: one running child for 86,400 s of CPU ($1.73), plus executor duration ($0.14) and requests
  (about $0.03), so about $1.9. Per tenant-day: S x $1.9, so $3.8 for an identified tenant and $7.6 for the anonymous
  bucket.
- Creations under L2: about one per id used per tenant-day, $0.002 for a quiet tenant and up to $0.03 for a busy one,
  beyond 1,000 a month.
- Logs: 64 lines of up to 4 KiB per frame. A 52-frame tree is about 3,300 events, about 13 MB, so about $0.0034 per
  request at the observability pricing that starts on 2026-12-01, which is $3,400 per million hostile trees, far above
  the compute. The tree-wide log budget (ADR 0007, #315) caps what the core sends to the sink at 256 lines and
  256 KiB a tree by default. Re-read the pricing before quoting.
- A host under about a million fast calls a month stays within the $5 plan.

## Alternatives considered

- `load()` per call, or a fresh id per call: $2,000 per million frames.
- The loader in the front, with the deadline in the loader: M1 showed the clock stands still on a shared thread.
- The executor's clock as the deadline: it reads early after child CPU and was blocked once (M4).
- A time-based poll in the child: its clock does not advance during compute.
- Pushing stop to the child through a second invocation: unmeasured, and M19 shows nothing outside the child stops it.
- A fixed K: infeasible against a tick-cost range of about 3,000 times.
- `cpuMs` below the time left: ends honest verbs early and misreports the limit.
- A tight default `maxTicks`: ends legitimate verbs whose ticks are heavy.
- A trusted fast path in the front: freezes the front's timers.
- Tenant counts in the core's memory: per isolate on Workers, so not a bound.
- A coordinator Durable Object that leases slots (C3): +2 requests ($0.30 per million) and 2 hops per root. Deferred.
- A shared slot pool (C2): one tenant delays others, no per-tenant bound, forces L3 or L1.
- A separate admitting fact with no composition (A2, A3), and the status quo (A4): A2 changes accepted ADR 0019 and the
  flag stays in the API after any later move to A1; A4 is the release gap Nathan has ruled against. A2 stays the
  fallback if S2 is refused (section 11).
- No composition on workerd for the first release (D2): revisited after a hosted soak if S2 is refused.
- The host's statement alone, with no probe (E1): `wrangler dev` and a sandboxed self-hosted host would admit untrusted
  verbs where a loop freezes the process.
- A Containers executor: keeps every promise and adds a microVM, but costs 1 to 3 s cold starts and a large build. Track
  it as a contained tier.
- Workers for Platforms: no better guest stop than `cpuMs`.

## Remaining unknowns and M22 results

| Unknown                                               | Matters for                             | How to settle it                                                                                         |
| ----------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Whether `abortIsolate()` re-creation bills a creation | L1 as a default or host option          | Resolved by the read-back: apparently not (tally, not proof)                                             |
| Hosted fuel rate against the 1e8 per second clamp     | Wasm verbs ending `429` before the wall | About 1.15e8 per second on 2026-12-14 (#360); 0.25e8 to 1.94e8 in four later runs (amendment 2026-12-24) |
| M18's read-back                                       | Every cost figure                       | Resolved: confirmed, see Cost                                                                            |
| Whether overrun CPU is billed                         | The overrun rows of the cost table      | Resolved: billed, 8.40 s for four spins, measured 2026-12-15 (#360)                                      |
| An executor reset with children in flight             | The promise 4 corner, accepted (#320)   | Cloudflare: whether a reset cancels a child past its limit                                               |
| The overrun's maximum                                 | Promise 2's second part                 | Largest seen 2.27 s (2026-12-15, #360); Cloudflare sets the bound                                        |

M22 ran on 2026-11-29 under batch 2's guards (#16), with the executor as its own script holding only `LOADER` and
bound from the front by `script_name` (M22e: the shape works, and the executor's env keys were exactly `LOADER`):

- M22a, the pinned runner in a hosted child with the polling clock stub and the adaptive K above: the stop was answered 0
  to 42 ms after a 300 ms limit in 9 of 9 runs. Ticks cost 43 to 254 microseconds for `while(true){}`, 333 to 410 for a
  call-heavy loop and 1.06 to 1.18 ms for an allocating concatenation loop. A poll round trip from child to front took
  15 to 23 ms. W3 starts from these constants.
- M22b, the executor-flag variant: 0.50 and 0.59 ms per poll; with the front pushing stop, the child stopped 14 to 19 ms
  after the limit in 20 of 20 runs.
- M22c, a fresh isolate per call by deferred `abortIsolate()`: 40 calls on 40 isolates at p50 59 ms and p95 88 ms,
  against p50 22 ms and p95 34 ms on one reused isolate. L1 adds about 37 ms per call; whether each retire bills a
  creation was read back on 2026-11-29: it apparently does not (see Cost).
- M22d was skipped: the spike carried no wasm verb runner.

Questions for Cloudflare, most important first: the size and maximum of `cpuMs`'s "built-in flexibility" and a strict
mode for untrusted code; a wall-clock limit or pre-armed abort for a Dynamic Worker invocation (workerd#7820 is the
context); whether `abortIsolate()` is supported and whether re-creation under the same id bills as a new Dynamic Worker;
billing identity (account-wide or per loader, whether overrun CPU is billed, whether the spending limit counts creations,
whether RpcTarget callbacks bill as requests); whether the thread separation between a loader Durable Object and its
children is a property (M4 and M9 differ); whether a Durable Object reset cancels its in-flight children; the child's
memory limit; abuse thresholds for the rate of CPU kills; and a supported signal that limits are enforced.

## Slices

Each slice starts with test-engineer's failing tests, then ts-engineer, code-reviewer and docs-keeper, and carries a
safety block: no looping verb on local workerd without `maxTicks` at most 10,000; local workerd runs under
`systemd-run --scope -p MemoryMax=2G -p TasksMax=256` with `timeout 60`; hosted runs only in W8, under the section 10
guards; no `node:` imports outside `src/node/`; no new dependency. Tracked in #314.

- W0: this record and the amendments to ADRs 0023, 0019 and 0015 (docs-keeper only).
- W1: `Call` behind an import adapter under which an import may suspend; an async `runOn`; the in-process path
  unchanged.
- W2: `gen/js_runner_jspi/` built from the pinned bytes by `scripts/transpile.ts`; the async-import list; the integrity entry.
- W3: the child entry, the tick-hook poll, a fresh instance per call, optional retire. After M22a. Split as W3a (#343,
  done: the child), W3b (done: ships the js child as source strings, with the Runner wrapper and `retire`) and W3c (done:
  the wr kind on a JSPI transpile of the pinned `wasm_runner`, regenerated from the pinned bytes by the repo's script, and the
  cc kind on the sync compiler glue, each with its own bundle and digest; #314).
- W4 (#337, done): the executor Durable Object (env check, sessions, T = 1, id leases, queue, `cpuMs`, observed-end
  freeing).
- W5: the front half `createWorkerdDriver` (refusals, the probe, `FrameBridge`, timers, the adaptive K rule, outcome
  re-derivation, slot choice). After ADR 0023 slice 2, W1 and W4. Done as W5a
  ([#412](https://github.com/restact/restact-js/pull/412)), W5b
  ([#414](https://github.com/restact/restact-js/pull/414)), W5c
  ([#421](https://github.com/restact/restact-js/pull/421)) and W5d
  ([#428](https://github.com/restact/restact-js/pull/428), the executor's Durable Object, the retire hook and the wire
  version). Not exported from the package at that point; the gate (section 11) is closed until W8.
- W5e (done, 2026-12-04): the package exports, `defineExecutor` in `src/workerd/executor-script.ts`, the child
  subpaths and the pack tests. `preempts` stays `false`.
- W6a (2026-12-06): the front's tree, keyed slot names and per-tenant deploy slots. W6b is the core half below.
- W6b (done, 2026-12-13): `fuelClamp`, the runner's reason in the refusal, and the front's required tree on invoke.
  The core's tree on every driver call came with #515. The gate stays closed until W8 (section 11).
- W7 (done, 2026-12-13): spend guards (#317), as W7a (kill-rate), W7b (the `BUDGET` object and ledger) and W7c (the
  front's wiring and the docs).
- W8: the hosted contract job (#318), a one-time run by ruling of 2026-12-13. Run on 2026-12-14: G1, G2 and G3 failed, G4
  and G5 passed, and the gate stays closed (amendment 2026-12-15). The flip to `preempts: true` waits for the fix of
  [#621](https://github.com/restact/restact-js/issues/621) and a second hosted run that passes, which needs Nathan's approval. S2 is accepted
  ([restact/restact#247](https://github.com/restact/restact/pull/247)). Amended 2026-12-24: later hosted runs passed and the
  flip is made ([#843](https://github.com/restact/restact-js/issues/843), amendment 2026-12-24).
- W9: runner README driver row, Cloudflare quickstart, cost section, refusal texts and CHANGELOG (docs-keeper).

## Issues

- Spec: restact/restact#220 (S1, §limits: say how late termination can land and that the `504` is still owed at the
  limit) and restact/restact#221 (S2, §composition rule 3: may termination at the tree deadline land at the next engine
  poll or at a platform budget armed at dispatch).
- Restactd: restact/restactd#1842 (R1, the wasm runner reads the monotonic clock at a bounded fuel interval) and
  restact/restactd#1843 (R2, per-build gap figures for the JS runner and priority for the stretches that dominate on
  fuel-less embedders, with the correction that #1505 is closed).
- restact-js: #314 (tracking, W0 to W9), #315 (tree-wide log budget), #316 (tenant slot caps held in executor Durable
  Objects, under #301), #317 (budget breaker), #318 (hosted CI), #319 (self-hosted path), #320 (executor reset), #321
  (region-aware slot names).

## Consequences

- Hosted Cloudflare gets an untrusted-verb path once a hosted run is green (the run of 2026-12-14 was not). Until then it needs `trustedVerbs: true`. Amended
  2026-12-24: the gate is open, and hosted Cloudflare takes untrusted verbs without `trustedVerbs` (amendment 2026-12-24).
- Promise 2 is kept in two parts there. The adversarial bound is weak: up to about twice the limit plus 2.3 s, and only a
  Cloudflare change narrows it. The docs state that bound.
- A host deploys two scripts and binds the executor by `script_name`. The package grows by about 1.7 MB (the JSPI glue plus a
  second, byte-identical copy of the core written by jco; W9 could serve the duplicate from the sync file); the executor
  script is about 1.7 MB uncompressed for the JS kind, under the paid plan's 10 MB compressed. W3b adds about 2 MB
  unpacked for the js bundle until W9 drops `gen/js_runner_jspi/` from the package; the wr bundle is about 2.5 MB
  and the cc bundle about 9.2 MB as base64 (W3c). All three are estimated near 4 MB compressed, under 10 MB; The hosted run measured
  the executor script at 13,486.66 KiB, 3,550.37 KiB gzip, and the platform accepted it (2026-12-14, #360). No new npm
  dependency; jco is already pinned. The entry has no module-level `cloudflare:` import, and the Node smoke
  imports every entry (ADR 0023 slice 11).
- Amended 2026-12-24, for #334 (Nathan Byrd): `gen/js_runner_jspi/` and `gen/wasm_runner_jspi/` stay in the package, because the
  in-process driver loads their glue, without the second copy of the core modules ([ADR 0003](0003-drivers-and-bounds.md),
  Amendment, 2026-12-24). The js and wr bundles key the shared ones by their one name, such as `gen/js_runner.core.wasm`, and
  each bundle still embeds its cores as base64 in one file.
- Self-hosted `workerd` has no untrusted path until #319 lands. Amended 2026-12-28 ([#319](https://github.com/restact/restact-js/issues/319), ADR 0042 X7): self-hosted `workerd` runs untrusted verbs
  through the external executor ([ADR 0042](0042-external-executor.md)), not through this driver.
- The unit prices are list price by reading. The creation, request and idle-tail assumptions are checked by the read-back
  in Cost; the overrun CPU billing was measured on 2026-12-15 (billed, #360).
