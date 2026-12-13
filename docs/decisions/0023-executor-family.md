# 0023. Executor family

Status: Accepted by Nathan, 2026-11-28, for #262, with [ADR 0024](0024-process-executor.md). Proposed 2026-11-24 against
main cda5e6a, amended 2026-11-28 by the expert board (summary on #262; consensus, 6-0 as amended), and questions 6 to 12
ruled by Nathan, 2026-11-28 (rulings 16 to 24). Question 1 ruled by Nathan Byrd, 2026-11-29 (rulings 25 to 29), with the
new [ADR 0026](0026-dynamic-workers-executor.md); see Amendment, 2026-11-29. Ruling 33 by Chris Byrd, 2026-12-04,
agreed by Nathan Byrd, 2026-12-09, on #301: see Amendment, 2026-12-04.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: section 5. A native function's `503`
`unavailable`, raised through `ctx.unavailable`, is not a "nothing ran" answer and still carries the handler's
`Retry-After`, at the root and when a parent passes it up, while no write has started in the tree; its detail ends
with `NOTHING_WRITTEN`. Ruling 31's `retryAfterMs` is no longer the only source of the seconds. A native action's
`503` carries none. Ruling 33's token changes (Nathan Byrd approved it on 2026-12-13): the core mints a token once per
driver tree, not once per root call. A driver root opens one, and so does an uploaded frame whose ancestors are all
native verbs, with its own call id as token and the root's tenant. One request can open several in turn, and no token
opens two. A native root that can compose derives the tenant and mints no token. The `nested` flag changes with it: a
driver call is `nested` only below an uploaded frame of its tree (ADR 0040 section 7).

## Context

Every supported runtime runs untrusted verbs at release (Nathan, 2026-11-24); `trustedVerbs` (ADR 0019) stays an
opt-out. Only the Node pool reports `preempts: true` today, and its threads share the host process: a compiler can
hold 1024 MiB there and a runner 2112 MiB at the default `wasmMaxMemoryBytes` (ADR 0015). §limits asks for a wall-clock
and a memory limit per invocation, §composition rule 3 for termination at the tree deadline, §security for isolation
between tenants.

Ruled (Nathan, 2026-11-24): a child process in this repository (#247, ADR 0024); a Dynamic Workers spike first (#16);
the request deadline (#240) and admission (#248) in the core. Untrusted is the default, and trusted-only is a named
exception (ruling 6).

This record holds what every executor shares, and Dynamic Workers, Deno and Bun. ADR 0024 holds the process executor.
Slices and open questions are numbered across both. "Ruling N" alone is one listed under Rulings; ADR 0022's are cited
as "ADR 0022 ruling N". Proposals are gathered under Proposals.

## Decision

### 1. The contract

A driver has the pool's shape (`node/pool.ts:40-60`), with `signal?: AbortSignal` on all four calls, plus a read-only
`memoryLimitBytes?: number`. `preempts: true` promises, for `validate`, `invoke`, `compile` and the wasm `invoke`, by
the host's clock:

1. The call settles once and never rejects, within 1 s of its limit while the host's event loop runs; queueing, the cold
   load and a start count. The limit is `deadlineMs` for an `invoke` and the driver's 10 s (`VALIDATE_MS`,
   `node/pool.ts:110`) for `validate` and `compile`, which take no deadline, or an abort of `signal` if that comes first
   (ADR 0022 ruling 10). A shared build's `compile` gets no signal (ADR 0022 ruling 7), since it outlives its first
   caller (ADR 0015 section 6), and 10 s bounds it. Today `compile` rejects on a detached component and on undefined
   options.
2. The guest stops within 1 s of the limit: a loop, a native builtin, an import that never answers, a runaway parse or
   compile. A driver whose platform cannot end a running guest at a chosen instant may keep this promise in two parts
   instead, stated in its section and its row of the Runtimes table: guest code that reaches the runner's interrupt poll
   stops at its first poll after the limit, and the driver spaces its polls so that a guest whose ticks keep their cost
   stops within 1 s of the limit; any other guest code, an engine escape among it, stops when a limit the platform
   enforces ends it, armed before the guest starts at no more than the time left. The driver states how far past the
   limit that end can land, with its evidence. Such a driver keeps promises 1, 3, 4 and 5 as written (ruling 25).
3. Once settled, no import of that call is dispatched, no log line reaches a sink and a late reply is dropped.
4. Ending one call ends no other.
5. A slot is free once its executor's end is observed. The pool frees it at the kill today (`pool.ts:156-160`).

Memory, rollback and an end to an import already running in the host are not promised. The guest's own caps are the
§limits memory limit on every driver: a script's heap, 24 MiB or its lower `mem_mb`, which the core sends as `heapBytes`
to a driver with `heapCap` (#289), and a component's clamp to the driver's `maxMemoryBytes` (`wasmMaxMemoryBytes`,
#280). `memoryLimitBytes` is what the kernel or platform lets one executor hold, compiler, outer runner and engine
included, shown at startup and absent otherwise.

### 2. What the core reads

`core.ts:179`, `core.ts:288` (with `asyncImports`) and `invoke.ts:82` keep their conditions; only the error text of the
first changes, to name every preempting driver with its import path for the runtime. A host that requires
`memoryLimitBytes` checks it itself.

Every driver of this family reports `asyncImports: true`, and `preempts: true` once it keeps section 1's promises
(workerd under ruling 25). The core derives `composition`, the object features and each verb's `capabilities.interfaces`
from those two flags (`core.ts:280-300`, ADR 0010 section 7). Since section 4 serves every import in the host, the
process executor withholds no feature, and `service.features` is the same as on the pool.

Any driver of this repository that keeps the promises and passes the contract suite may advertise composition, with no
warning (ruling 8: Nathan, 2026-11-24, extending Chris's 2026-11-10 ruling, which named only the Node pool). The suite
ships, as `@restact/runner/contract`, for authors of other drivers. The core cannot check a custom driver's claim; the
docs say so and state the promises.

The exported suite holds black-box checks only: a loop, a builtin, a hung import, settling once, nothing dispatched
after settling, and an abort at each stage. The fault-injection checks stay internal until slice 7 defines the hook that
a third-party driver implements. Each check is named for its promise and the draft rule it discharges (promises 1 and 2:
§limits' wall clock and §composition rule 3's termination at the tree deadline; the check on an outstanding request:
rule 3's one call at a time; the `minted` re-derivation: §errors' attestation), and a failure prints the promise and the
observed value. The suite is part of the public driver interface: a new check is a minor change, named in CHANGELOG,
since it can fail a custom driver that passed before.

### 3. The import bridge

A thread blocks in `Atomics.wait` (`worker.ts:61`), a process in `readSync` on stdin, and a Dynamic Worker would
suspend by JSPI on one RPC method. ADR 0003's rules hold on each, from one dispatch module without `node:` imports
(today `pool.ts:328-369`):

- Ids count up by one for the executor's life and the reply echoes them. A wrong id, any message while a request is
  outstanding, the outcome included (unchecked today; a caller makes no progress while its callee runs, §composition
  rule 3), a message from an idle executor, or a reply left unread when a job ends destroys the executor. A call in
  progress ends `host-error`; a finished one keeps its outcome.
- Only WIT names are looked up, then only the call's own imports object, with arguments checked against a table of WIT
  types that a test compares with jco's typings. Nothing is dispatched past the limit or after a log failure.
  `compose` gets `remainingMs` from the host's clock.
- Blocked executors count against the maximum and not against `size` (`pool.ts:217-223`), so the default of 9 fits one
  deepest tree.

What a child process or a loaded Worker sends is hostile, and the host re-checks what that executor's own code would
have. The dispatch module applies every re-check of this section to each transport, the thread pool included (slice 2).
An executor's stubs send a log line as raw text cut just past 4 KiB; the host takes 64 a call, a 65th being a violation,
checks `stream` and the WIT `level` against their lists, and runs `escapeAndCut` once, which sets `truncated`. In
process, the stubs run in the host and keep escaping. A decoded value is built only from the WIT type table: a record
gets the table's keys and a null prototype (ADR 0024 section 3). An outcome's shape is checked, and a minted `trap`'s or
`invalid-verb-response`'s detail is child text, cut just past 4 KiB and escaped as a log line is. `minted` holds only
when the executor claims it and the host derives it: the pair is one the host handed over in this job (the
`unsupported-feature` pair among them), or the code is `trap`, `memory-limit`, `host-error` or one the build attests
(`RUNNER_CODES`, `WASM_CODES`). Any other claim becomes `false`. So a `timeout` a verb makes up is `422` `invalid-input`
(§errors, "Codes only the server attests"), and a composed child's own timeout that its parent passes up stays `504`
(ADR 0010 section 5). An escaped executor can still answer its own call, and a tree that passes it up, with one of the
codes it may mint, which §errors reserves to the server: nothing outside its call changes, no header is attached on its
claim, and the host cannot observe the in-engine limit that would refute it. A truthful executor never reaches its limit
first, since its clock starts later. `compile` codes pass, and the core maps them (`verbs.ts:452-461`).

### 4. What crosses

To the executor: the source, component or artifact, the input, the time left, the HTTP flag, whether a log sink exists,
the wasm header, and the caps of #17 (`heapBytes`, `maxTicks`) and #280 (the wasm memory ceiling). From it: import
requests, log lines and one outcome. The principal, credentials, stores, policy, records, the host's environment and
every other call's imports stay: the executor sends a name, and the host calls the closure the core built for that
frame.

### 5. Loss, codes and side effects

| Event                                       | Code                                        | Core's answer                                                                                                                    |
| ------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| The limit, or an abort                      | `timeout`                                   | 504; with request time left a `validate`, a deploy's compile and a build 503 (`verbs.ts:275`, `verbs.ts:459`, `artifact.ts:160`) |
| An executor is lost, or breaks the protocol | `host-error`                                | 500 `internal`; a `validate` 503                                                                                                 |
| `gen/` fails its hash check                 | `host-error`, permanent (`load.ts:139-147`) | 500                                                                                                                              |
| An executor cannot start                    | `unavailable`                               | 503; the pool's `host-error` (`pool.ts:228`) becomes this                                                                        |
| Closed, or over a queue or byte ceiling     | `unavailable`                               | 503                                                                                                                              |

At or past the request deadline (ADR 0022) a `validate` or a deploy's compile is `504` whatever its code
(`verbs.ts:275`, `:450`, `:458`), and so is a build where the table has 503 (`artifact.ts:110-114`). A store call that
the deadline overtakes is `504` too, its result dropped, and one not made yet is not made.

ADR 0024 section 9 says when a child's death is `memory-limit` instead. After a failed start the driver starts nothing
for 1 s, doubling to 30 s, and a call that needs an executor then is `unavailable`. That code is only for a job that
has not run. A parent that passes up a child's refusal answers `503` after its own writes, as ADR 0010 section 4 has
it: §errors lets a refused composed call raise its code in the tree.

A client can tell two kinds of answer apart by the problem `detail`. "Nothing ran" is a `503` that the core raised
before the root frame's job was handed to an executor, which it knows because the pair is not in the root frame's record
(ADR 0010 section 5). "May have written" is every other `503`, a parent's included, a `500` from a lost executor and
every `504`, with no new driver field. `Retry-After` goes only on a "nothing ran" `unavailable`, with the backoff's
remaining whole seconds where one is known and 1 s otherwise, and never on a code an executor claimed. A `503` that
needs the operator, because every slot is lost or no helper can start, says so and carries none. A lost executor and a
protocol breach share one client text, and only the permanent `gen/` failure has another. The docs say that restact-js
ignores `Idempotency-Key`, so a client checks state before it retries the second kind, and a harness's automatic tool
retries stay off against it. Amended by ADR 0029 (2026-12-03): the docs say that a core without the `idempotency`
option ignores the key, and that with it a `504` frees the key, so a retry after one runs the verb again.

An operator learns what happens to executors from a named sink, `onEvent`, on `createPool` and `createProcessPool`, on
the scheduler seam they share (section 9). Its events are typed: start failed, backoff entered and left, executor lost,
slot lost and recovered, `end` rerun, helper died and restarted, protocol breach, reach failure in a later child, and
every slot lost, which names its fix. A state change is emitted once; a per-call kind is coalesced to at most one a
second, with a count of those dropped, so a tenant cannot flood the sink, and security events are always printed,
coalesced the same way. An event carries the job's correlation id, from which the core attaches the route, the verb
owner and the caller, a fixed classification, and `security: true` for a protocol breach and a later child's reach
failure. No event is emitted for `uncontained: true` itself. The escaped stderr head, cut at 4 KiB by `escapeAndCut`,
goes only to a subscriber, in a field named as untrusted (`untrustedHead`). By default the sink prints kind, slot,
correlation id and classification through `console.warn` with the `restact:` prefix (ruling 20). Each pool has read-only
counts of live, spare, lost and backing-off executors.

Nothing is retried, because an import may already have written. Object writes held for the commit (ADR 0013 section 7)
are dropped with the frame; a write that commits at its call, and a composed child's commit, stay. An import running in
the host runs to its end, and its write can land after the `timeout`; none starts at or past the request deadline, and
one already issued is not rolled back (ADR 0022 section 5). A composed child whose parent is lost runs to its own
deadline and may commit. These rules hold at the levels the core can advertise, `eventual` and `conditional`
(`types.ts:13`); `atomic-invocation`, whose discard on a limit failure a write that commits at its call would break
(§consistency), is never claimed (ADR 0013 section 7). A host import that calls out, a model call or a fetch, should
take the request's signal (ADR 0022), so that the host stops waiting and makes no further call past the deadline;
whether a provider stops billing on an abort is the provider's behaviour, which this record does not claim.

### 6. Dynamic Workers (hosted Cloudflare)

The driver has two halves. The front half runs in the host's Worker beside the core and is the driver the core sees. The
executor is a Durable Object class in a second Worker script whose only binding is the Worker Loader; each executor
object is a slot. A slot runs each frame in a Dynamic Worker loaded with `get()` under an id from a fixed set scoped to
the slot, with `globalOutbound: null`, an empty `env`, and code identical on every load: the runner's JSPI build, a
second `gen/` build with its own entry in `gen/integrity.js`, and the child entry. The frame, `heapBytes`, `maxTicks` and
the bridge travel as arguments of one RPC call, and `cpuMs` as that call's limit; `load()` and per-call ids are not used,
since each is billed as a new Dynamic Worker. The child runs `runner.ts`'s `Call`, outcome and `minted` logic behind an
import adapter under which an import may suspend.

The deadline lives in the front, whose clock and timers run while children compute in an executor (#16, M4 and M9). The
front settles each call at its limit or at an abort of the signal, and from then refuses every import, log line and poll
of that call, so promises 1 and 3 do not depend on the executor or the child, whose clocks stand still or read early.

The runner reads the monotonic clock on every interrupt tick. In the child that import counts ticks and, every K ticks,
suspends and asks the front whether the call has settled; the front chooses K from the tick cost it has observed so that
polls land about 150 ms of guest compute apart and near the deadline. On "stop", or when a poll fails, the import throws
and the runner unwinds with no guest code run. Code that reaches no poll (restactd's poll inventory and compile), a wasm
run or compile, a guest whose ticks grow costlier between polls, and an engine escape are ended by `cpuMs`, which the
front sets to the time left at dispatch; on hosted Cloudflare that end has landed 2.1 to 2.3 s after the limit on an
isolate's first overrun and about 0.1 s on later ones, with no documented maximum, and later by the time the child spent
suspended, since `cpuMs` counts CPU time. This is promise 2's two-part form. The wasm runner reads no clock during a run,
so the driver reports `fuelClamp: true` (a proposed name) and the core keeps ADR 0015's fuel clamp.

Slots are named for the root principal (#301), anonymous callers sharing one bucket, S per tenant (2, and 4 for the
anonymous bucket, by default). A slot holds one tree until every child of it has ended, each frame on its own id, one
call per id. Isolates are reused only within a slot. An id is free once the slot observes its child's end; nothing
outside a child stops it (#16, M19). A failure before the child starts is `unavailable`, after it `host-error`; nothing
falls back to running in process.

The driver reports `preempts: true` only when, at construction, the host's clock stood still across a few milliseconds of
synchronous work, as it does on hosted Cloudflare and does not under `wrangler dev` or self-hosted `workerd`, where
nothing ends a loop (#16), and refuses to start without the host's statement below; otherwise it reports
`preempts: false` with the reason, and `createCore` refuses untrusted verbs (ADR 0019). ADR 0026 holds the design in
full: components and bindings, the call path, the poll and its K rule, ids, slots, spend guards, the residual, the cost, and the spike's results against the assumptions that stood in this
section (spike assumptions and results). The driver is planned (#314); until it ships, hosted Cloudflare hosts set
`trustedVerbs: true`.

The presets of ADR 0024 are the process executor's alone: this driver has no launcher, and the platform contains it. On
hosted Cloudflare it keeps an escape off the machine and other customers by the platform's claim, not tested here, and
not off the loader Worker or other callers' frames: Cloudflare's launch post says that a one-off Dynamic Worker usually
runs on the same machine, the same thread even, as the Worker that loads it (by reading, not run). The repository README
of `workerd`, at the tag of the pinned build, says that it "on its own does not contain suitable defense-in-depth
against the possibility of implementation bugs", and that possibly-malicious code must run "inside an appropriate secure
sandbox, such as a virtual machine". So self-hosted workerd is at the uncontained level of the Runtimes table. An
operator's sandbox keeps an escape off the rest of the machine, and even then it reaches the parent Worker and other
callers' frames in the same process. On hosted Cloudflare the executor script holds only the loader, so an escape from a
child reaches other callers' frames in that process and never the front's bindings (ADR 0026).

The driver refuses to start unless the host sets `externallyContained: true` (ruling 22; was ruling 10's `contained`),
its statement that the platform or an operator's sandbox contains this process, or `uncontained: true` (trusted code,
development) (ruling 10). Hosts on Cloudflare set one too: containment follows from where the code is deployed, which
the driver cannot see, and no signal is known that tells the two apart. By the design both are booleans, `false` by
default; any other value, or both, is a `TypeError` (ADR 0019), and the error for both names which to drop.
`externallyContained` cannot be checked, and speaks of the machine, never of other callers in the process. The refusal
and the README say: on Cloudflare's hosted platform, set `externallyContained: true`; on self-hosted workerd it asserts
only that your sandbox keeps an escape off the machine, and never keeps callers in this process apart; untrusted verbs
belong on the Node process executor, and trusted code sets `uncontained: true`. The Cloudflare quickstart's line carries
that comment.

### 7. Deno and Bun

The pool is the driver: `createPool` is the same call on Deno 2.9.7 and Bun 1.4.4 as on Node. It is the only planned
driver on Deno and Bun (ruling 6). A Web Worker driver is no fallback, since its `terminate()` does not stop a looping
wasm module either (below), so there a slot is a child process of the host's own runtime, not a thread (the amendment of
2026-12-09 below). The pool reports `preempts: true` there, `createCore` takes it without `trustedVerbs`, and, with
`asyncImports` also `true`, it could compose (`grants.ts`), but it reports `composes: false`, so the core advertises no
composition there (the amendment below).

Before that amendment the pool ran worker threads on Deno and Bun and reported `preempts: false`. Each case below ended
with the outcome the contract suite expects, but `terminate()` did not always reclaim the worker (#487). Measured
through `createPool` on 2026-12-04 (clean: no thread, CPU or memory left after the kill):

| Case                                                         | Deno 2.9.7                                                                          | Bun 1.4.4                                                               | Node 22 |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------- |
| Wasm loop                                                    | `timeout`, then the thread spins at about 0.6 of a core                             | the same, and the executor counts as lost                               | clean   |
| JS verb that keeps QuickJS from reaching its interrupt check | `timeout`, then the thread spins at 0.6 to 0.7 of a core                            | `timeout`, then 0.9 of a core spins on, and the executor counts as lost | clean   |
| Hung import                                                  | clean: the pool wakes the worker parked in `Atomics.wait` before it ends it (below) | clean                                                                   | clean   |
| Memory bomb                                                  | clean                                                                               | clean                                                                   | clean   |

On Deno, `terminate()` stops no code that does not yield; on Bun it does not stop a wasm loop
([oven-sh/bun#44886](https://github.com/oven-sh/bun/issues/44886)), and the JS runner is itself wasm. Outside the pool,
a Web Worker's `terminate()` does not stop a looping wasm module on either runtime. The child-process slot of #263 ends
every case in the table.

Deno's `terminate()` also does not end a worker blocked in `Atomics.wait`, which is where a hung import parks it. So
the thread executor stores a stop value in the shared flag and wakes the worker before it terminates it, and the worker
exits without reading the port (#494).

### 8. Where ADR 0022 and #248 attach

- ADR 0022 (Chris, 2026-11-25) fixes one deadline per request, at `fetch` or `core.invoke` entry, and one signal, which
  aborts once, at that instant, with a `TimeoutError`. An `invoke`'s `deadlineMs` is at most the time left, and the
  signal goes to both `invoke`s, `validate` and a deploy's `compile` (ADR 0022 ruling 10), not to a shared build's (ADR
  0022 ruling 7). A driver treats an abort as its limit. One that ignores it stays correct: `deadlineMs` bounds an
  `invoke`, and the core stops waiting for the other two at the deadline.
- #248's core reservation is taken before the body is read and released when every frame of the tree has settled, or at
  #248's expiry. A frame on a store that never answers settles too, since each of its store calls is raced against the
  request deadline (ADR 0022 section 4) and promise 1 bounds its driver calls; the expiry is left for a driver that
  breaks that promise. Bytes still held after the release are uncounted: those of a store or driver call the core no
  longer waits for, and of a shared build, whose compile and bookkeeping writes no request ends (ADR 0022 ruling 7). A
  parent that dies, or forges an outcome, while its callee runs frees nothing early. A composed call is charged to its
  root, a build to the caller that leads the flight. #248's tenant limits also bound the executor slots and starts that
  one root principal's trees, and anonymous callers together, may hold at once, counted in the core's admission over
  each root's slot-holding frames; the runner's ceiling stays blind to tenants. A depth-8 tree holds every slot of the
  default process pool, and a start costs about 200 ms of CPU, so until those limits land one caller can hold the
  process pool: availability, not confidentiality. A follow-up issue under #248 carries this.
- On the pool and the process executor, `maxQueue` counts queued jobs and jobs waiting on a cold load, and
  `maxQueuedBytes` (a choice) counts their source, component, artifact and input. Both are reserved before any copy and
  released at hand-over, where the driver drops its own references, as the in-process one has since #279
  (`wasm.ts:215`). Today the pool copies the input (`pool.ts:413`), a component (`:506`) and an artifact (`:546`), keeps
  them until the call settles, and a job waits on the load (`:455`) before the queue check (`:465`). Over either, a call
  is `unavailable` before it starts, a composed child included, as ADR 0010 section 4 has it for `maxQueue`.
- Executors are not such a ceiling: a call that finds none free queues under its deadline, a composed child too (ADR
  0003, ADR 0010 section 4). Nor does what an executor sends draw on one, so no running call ends `unavailable`.
- Amendment for workerd, 2026-11-29 (ruling 27): the core's in-memory count is per front isolate, and on Workers each
  request may land on another one, so it is advisory there. The tenant bound is held by the executors: a slot is named
  for the root principal, S per tenant (2, and 4 for the anonymous bucket), one tree per slot, and a Durable Object name
  is a global singleton, so the bound holds across isolates and locations. #301 gains a Workers half (#316).
- Admission, the core half of #248 with #301, is [ADR 0036](0036-admission.md), accepted 2026-12-04.
- Amendment, 2026-12-04 (ruling 33): the runner's ceiling is no longer blind to the caller. A call that carries the
  core's `tree` counts against its key's share of the running places, `size` - 1 by default, and a free place goes to
  the key whose last start is oldest. On the pool and the process executor this replaces the clause above that the
  runner's ceiling stays blind to tenants; Amendment, 2026-12-04 has the design.

### 9. Approaches

| Point               | Chosen, and its cost                                                | Lost                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract            | strict `preempts`, memory a second property; a host reads two facts | a `bounds` object or isolation label: changes every gate and host runner. One `untrusted` boolean: hides memory and rule 3's termination                            |
| workerd imports     | JSPI                                                                | replay until each import is known: quadratic. None: no object access                                                                                                |
| Self-hosted workerd | a statement by the host, which cannot be checked                    | document only, as for the pool, whose level is one on every host: here it changes with the deployment and nothing refuses. Detecting Cloudflare: no signal is known |

One scheduler serves the pool and the process executor, so a fault in it affects both. Ruling 33's per-key share lives
in it too, so both keep it once each forwards a call's `tree`. It drives an internal executor seam: start, send one job,
messages, and an end that is proven or lost, reusable for a thread and one-shot for a child. The scheduler and the
dispatch module live outside `src/node/`, without `node:` imports, so a driver for another runtime can reuse them; the
seam is not exported.

## Threat model

- A verb in its sandbox uses its limits and calls its frame's imports. One that escapes QuickJS or Pulley controls one
  wasm instance and calls the same closures, as the caller, under the core's checks (ADR 0015). One that escapes the
  engine on a thread owns the host process, as today; ADR 0024 has what it gains in a child. One that escapes a loaded
  Worker's isolate owns the process that runs it: on self-hosted workerd that holds the parent Worker, its bindings and
  credentials and every other caller's frames, which exceeds the caller's authority, as on the pool. On hosted
  Cloudflare the platform claims the machine and other customers, not the executor script's other callers' frames
  (section 6, ADR 0026); the executor holds only the loader, so the front's bindings stay out of reach.
- An escaped compile can forge an artifact for its own component only, which runs where the deployer's verb runs. A
  caller or an object value reaches the executor as capped bytes, and a caller spends starts, at most `size` at once;
  under ruling 33 one caller key's trees run in at most `maxRunningPerKey` of those places, `size` - 1 by default. An
  escaped executor can answer its own call with a code the server attests (section 3).

## Runtimes

| Driver                                                   | Runtimes              | Stops runaway code                                                                                                       | Limits process memory                                                                             | Contains an engine escape                                                                                                                                           |
| -------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In process                                               | all                   | no                                                                                                                       | no                                                                                                | no; trusted verbs only                                                                                                                                              |
| Pool                                                     | Node, Deno, Bun       | yes: a thread on Node, a killed child process on Deno and Bun (Deno needs `--allow-run=<the Deno binary>`)               | no                                                                                                | no                                                                                                                                                                  |
| Process executor, bubblewrap preset                      | Node on Linux         | yes                                                                                                                      | yes, each process                                                                                 | yes                                                                                                                                                                 |
| Process executor, uid preset                             | Node on Linux         | yes                                                                                                                      | yes, each process                                                                                 | partly: not the network, IPC, the disk, `/tmp`, `/dev/shm`, or files and sockets open to others                                                                     |
| Process executor, an operator's argv (`trustedLauncher`) | Node on Linux         | yes                                                                                                                      | yes, each process                                                                                 | as far as the reach test shows                                                                                                                                      |
| Process executor, `uncontained`                          | Node on Linux         | yes                                                                                                                      | yes, each process                                                                                 | no                                                                                                                                                                  |
| Dynamic Workers, hosted Cloudflare                       | workerd, Workers Paid | yes, in two parts: polled code at its next poll, other code at `cpuMs` plus the platform's overrun (section 6, ADR 0026) | the guest's caps; the platform's per-child limit is not stated (measured between 256 and 512 MiB) | the machine and other customers, by the platform's claim; not other callers' frames in the executor (section 6); starts with `externallyContained` or `uncontained` |
| Dynamic Workers, self-hosted or `wrangler dev`           | workerd               | no: nothing ends a loop (#16); reports `preempts: false`                                                                 | no                                                                                                | no, nor in an operator's sandbox (section 6); starts with `externallyContained` or `uncontained`                                                                    |

The runner README has this one table of drivers, with the same rows, and the docs point mutually hostile tenants to the
contained process executor (ruling 6), meaning its bubblewrap preset first and neither opt-out (ruling 12). Discovery's
`networkAccess: "none"` is the grant to a verb in its engine; the last column is what an escape reaches. All but the
first compose, except the pool on Deno and Bun; workerd on hosted Cloudflare composes under ruling 25. The in-process
driver stays as it is, for trusted verbs and for runtimes without worker threads. Browsers are not a shipped host (#155).

## Evidence

Throwaway probes on one Linux x64 machine, 2026-11-24: Node 22.23.4, Deno 2.9.7, Bun 1.4.4. Not shown: wasm verbs and
sustained load on the Deno and Bun pools, macOS, other Linux hosts, and all of workerd.

## Amendments

Each takes effect with the slice named, the one that makes it true.

- 0001 (slice 8): CI runners: the job of ADR 0024 slice 8 needs a VM with user namespaces, sudo and a container engine,
  which the hosted runner is.
- 0002: the second `gen/` build's entry (slice 11) and the child's own hash check (slice 7).
- 0003 (slices 2, 3, 5, 9 and 12): Drivers (table, order of worker replacement), Composition and deadlines (`maxQueue`,
  "only on the pool"), Failure and shutdown (failed start, replacement, `close()`), Node entry, Minted codes,
  Alternatives ("untested on Deno and Bun"), Consequences.
- 0004 (slices 9, 11 and 12): the package table ("the pool on Node only").
- 0005 "What runs where" and the paragraph after it. 0007 Composed children. 0011 Context and Runtimes. 0013 section 2
  and Runtimes. 0014 Runtimes. 0018 Runtimes. Each with slices 9 and 12.
- 0008 The harness: a leg on the process executor (slice 9) and on Deno and Bun hosts (slice 12).
- 0009 (slices 7 and 9): section 4 (wall clock, memory, output), section 5 (`memory-limit` and `unavailable` rows),
  section 6, Runtimes.
- 0010 (slices 9 and 12): "Rulings in force", section 3 (its last bullet), sections 4 and 7, Runtimes.
- 0015 (slices 7 and 9): sections 2, 5 and 6, H14's message (it names 1024 MiB), Threat model, Runtimes, Consequences,
  Amendment 2026-11-23.
- 0016 (slices 11 and 12): Runtimes (the `postgresStore` and workerd lines) and Consequences (the first bullet).
- 0019 (slices 9 and 12): Context, item 3, Consequences; its Amendment, 2026-11-29, has the workerd clause. Its docs' definition of trusted code excludes a verb chosen or
  deployed, without a person's review, by an agent that can read untrusted content, or with any credential such an agent
  holds (ruling 21; ADR 0019 is accepted).
- 0020 (slice 9): stage 4, and one new stage for ADR 0024 slice 9's smoke.
- "Pool only" wording (slices 9 and 12): `SECURITY.md` (wasm verb path), `docs/getting-started.md` (lines 206 to 226,
  235 and 252, which have Deno and Bun hosts set `trustedVerbs`, and Calling each one), and the root, core, runner, hono
  and store-sql READMEs.
- 0036 (slice 13, ruling 33): ADR 0036's Alternatives, where a tenant-aware runner ceiling lost, and its Consequences
  sizing rule, which sized `size` at `calls` per key plus 1 for isolation; with the share `size` is sized for
  throughput. 0024 (slice 7, which forwards `tree`): its last Consequences bullet: with admission off the share still
  keeps one key's plain calls from holding the process pool, and only a composing tree's executors remain (Amendment,
  2026-12-04, Residual risk).

## Amendment, 2026-11-29

Nathan Byrd ruled question 1 (rulings 25 to 29; the posted ruling is
[#16](https://github.com/restact/restact-js/issues/16#issuecomment-7260582675)), and the design is the new
[ADR 0026](0026-dynamic-workers-executor.md). This record changed as follows, in place:

- Section 1, promise 2: the two-part form for a driver whose platform cannot end a running guest at an instant.
- Section 6: replaced by the short form above. The detail, and the spike's results against the assumptions that stood
  here (the table of 2026-11-28), are in ADR 0026. Results that changed those assumptions: `load()` is billed per
  invocation as a new Dynamic Worker, so the driver uses `get()` with fixed ids; a request may have 4 Dynamic Worker
  invocations in flight on a plain Worker and 10 per Durable Object; a deadline poll on the loader's own thread does not
  work (M1); the front keeps its clock when the loader is in a Durable Object (M4, M9); nothing outside the child
  stops it (M19). The former "a shared isolate is refused" is amended by ruling 26, and the interim of ruling 19 by
  ruling 25.
- Section 8: the workerd bullet (ruling 27).
- The Runtimes rows for Dynamic Workers; slice 11; the Test matrix's "per the spike" cells, now "per ADR 0026".
- Rulings 25 to 29 and open question 1.

## Amendment, 2026-11-29: slices 1 to 4 and rulings 30 to 32

Nathan Byrd ruled the four points the build of slices 1 to 4 raised (rulings 30 to 32, posted on
[#262](https://github.com/restact/restact-js/issues/262#issuecomment-7264448898)). The text above is kept as decided;
this section says what holds now and where the code is.

- Section 3, "Any other claim becomes `false`" (ruling 30): a `minted` claim of `unavailable` that the host did not hand
  over is not made `false`; it becomes a minted `host-error` with the fixed text of a lost executor (500 `internal`
  through the core). An unminted `unavailable` is the verb's own code and stays unminted, so it is 422. An
  `unavailable` the host handed over, a composed child's refusal that its parent passes up included, stays
  `unavailable`. A setup failure before the executor is ready is a failed start, which is `unavailable` with nothing
  run. The check is `checkOutcome` in `packages/runner/src/dispatch.ts`.
- Section 5, "with no new driver field" (ruling 31): `RunnerError` and the core's `DriverError` gain an optional
  `retryAfterMs`, set only on a minted `unavailable` that the pool returns for a call refused during a failed-start
  backoff (`refusedForBackoff` in `packages/runner/src/scheduler.ts`). `retryAfterSeconds` in
  `packages/core/src/texts.ts` turns it into whole seconds, rounded up, from 1 to 30, and sends 1 where it is absent or
  not a usable number. The all-slots-lost case and any code an executor claimed never carry it. Every other sentence of
  section 5 about "nothing ran" and "may have written" holds as written.
- Section 5, `Retry-After` over `/mcp` and `core.invoke` (ruling 31): there is no `Retry-After` member on either; the
  problem `detail` is the signal until [restact/restact#208](https://github.com/restact/restact/issues/208).
- Section 5, `correlationId` and `executorContext` (ruling 32): the core passes `correlationId` in the options of
  `invoke`, `validate`, `compile` and the component driver's `invoke`, and `core.executorContext(id)` maps it to
  `{ route, depth, owner, caller }` for live calls and the last 256 settled ones. The pool takes the option on its four
  calls (1 to 128 printable ASCII characters, else `host-error`).
- Section 3 and the pool's current code: the dispatch module is `packages/runner/src/dispatch.ts` and the scheduler is
  `packages/runner/src/scheduler.ts`, neither with a `node:` import; `packages/runner/src/node/thread.ts` is the thread
  executor behind the internal seam. "Today `pool.ts:328-369`", `pool.ts:217-223` (blocked executors) and `pool.ts:228`
  (the failed start) describe the code before slice 2: the id and message checks are in `dispatch.ts`, blocked executors
  and `maxWorkers` in `scheduler.ts` (`occupied`), and the failed start in `scheduler.ts` (`start-failed`, then the
  backoff). `Atomics.wait` is at `packages/runner/src/node/worker.ts:61`. The `pool.ts` lines in section 8 (`:413`,
  `:455`, `:465`, `:506`, `:546`) describe the code before slice 3: the reservations are in `scheduler.ts` (`reserve`,
  `wouldWait`) and the copies follow them in `pool.ts` (`submit`).
- Section 5, the failed start: a worker reports ready once its spare instance is built, and a worker that is not ready in
  10 s is a failed start. A slot is free once its executor's exit is observed, and lost after 1 s without one.
- Section 3, an outcome's message (#351): every error message an executor passes on, other than a pair the host handed
  over in the job, the fixed texts and a minted `trap` or `invalid-verb-response` detail (escaped and cut as above), is cut
  to a prefix of at most 4,096 UTF-8 bytes on a code point boundary and is not escaped, so a shorter message passes
  unchanged. `given` and `minted` are decided on the whole message first. In
  process a verb's own message is passed whole. The cut is `cutMessage` in `packages/runner/src/dispatch.ts`.
- Sections 3 and 5, a breach before ready ([#352](https://github.com/restact/restact-js/issues/352)): section 3 ends an
  executor that breaks the protocol and fails its call `host-error`, and the section 5 table says the same. An executor
  that breaks the protocol before it has reported ready is a failed start instead. `onMessage` in
  `packages/runner/src/scheduler.ts` sends a breach verdict on a slot whose ready has not resolved to `breachAtStart`:
  the backoff is entered first, then `protocol-breach`, `start-failed` (classification `protocol-breach`) and
  `backoff-entered` go out, no replacement starts at once, and the call is `unavailable` with nothing run and
  `retryAfterMs`. A call whose executor made a bridge request first is `host-error`, since the request may have
  written. The ladder resets only when ready resolves, not on the first message of any kind, and the thread executor
  (`packages/runner/src/node/thread.ts`) resolves ready only for a first message that is `{ t: "ready" }`. A breach after
  ready is as section 3 says.
- The Test matrix's "contract suite" row now means 29 checks, including the signal checks of slice 4 over `entry`,
  `queue`, `cold` and `run`.

## Amendment, 2026-12-04: fair queueing per caller key

Chris Byrd ruled [#301](https://github.com/restact/restact-js/issues/301) (ruling 33), and Nathan Byrd agreed on
2026-12-09 (his answers on #301): the tree option, the process pool's part, the cost below, that a composed child waits in
line like any other call, and the key format. The text above is kept as decided; this section says what holds once slice
13 lands. The names it introduces are under Proposals.

The ruling: the scheduler (`packages/runner/src/scheduler.ts`) runs at most `size` - 1 plain calls per caller key at
once. The key is admission's (`callerKey` in `packages/core/src/admission.ts`, ADR 0036), and the anonymous bucket is
one key. No one key holds every running place, and at `size` 2 a second caller always gets a place.

### How the key reaches the scheduler

- The call option is ADR 0026's `tree`, `{ token, tenant }`, with one optional boolean, `nested`. The four driver
  calls that take `correlationId` take it (ruling 32): the runner's `invoke` and `validate`, and the component driver's
  `compile` and `invoke`. The pool hands it to the scheduler with the job. No executor receives it, so no worker or
  child sees a tenant.
- The core mints `token` once per root call (ruling 32's id rule) and derives `tenant` from the key admission charges:
  `anon` for the anonymous bucket, else the first 32 lowercase hex characters of SHA-256 over the key framed with the
  domain string `restact-js/tree-tenant/v1` (the core's `framed`, 4-byte length prefixes, empty body), so the tenant is
  never the bare hash of the key (ADR 0026). It never reads either from
  request input, a verb's output or compose arguments. A composed frame passes its root's tree with `nested: true`. The
  key is the one admission charges: a call's root caller, the deployer for a deploy's `validate` and `compile`, the call
  that leads a cold build (the flight takes the leader's token and tenant and is always `nested`, so a build is counted
  under the leader's key but never waits on its cap), and the principal the run executes as for a webhook run: once
  the signature verifies that is the anonymous principal, so the run and every composed frame of it carry the `anon`
  tenant. Admission still charges the verb owner's webhook account.
- With no principal provider configured, `callerKey` is `null` (ADR 0036 R2) and the core passes a tree with the
  root's token and no tenant on every driver call, nested frames included. The scheduler reads a tree with no tenant as
  keyless, so an open host keeps first-in, first-out order and no per-key share. (The workerd front reads an absent
  tenant as `anon` for its own isolation; that is separate.) `admission: false` does not change what the core passes:
  the key follows the provider, not admission.
- A malformed `tree` (a token that breaks the id rule, a tenant that is neither `anon` nor 16 to 64 lowercase hex
  characters, a `nested` that is not a boolean) resolves `host-error` before anything runs, on every driver. One parser,
  re-exported by `tree.ts` from `workerd/slots.ts`, which the workerd front already holds, serves them all, and `tree.ts`
  stays out of the front's closure.
- A call with no tree, or a tree with no tenant, joins one keyless group with no cap. A pool that is never given a
  tenant, by an embedder or by the core on an open host, keeps first-in, first-out order exactly.

### What counts against the cap

- A tree is held while any job that carries its token is assigned to an executor, running or blocked in the bridge. A
  key's count is its held trees, plus its roots that reserved a place without waiting and have not yet reached submit.
- A job waits on its key's cap only when it has a tree with a tenant, is not `nested`, its token is not held, and its key's count is
  at `maxRunningPerKey`. Every other job is eligible at once: a keyless job, a later frame of a tree held here, and a
  nested frame whose root runs on another driver.
- A frame has at most one child at a time, so a held tree has at most one running frame, and one key's running frames
  number at most its cap. A child never waits on its own key's cap, so it cannot deadlock behind its blocked parent.
  `nested` keeps that true when the parent runs on another scheduler (two pools behind one core), where "token held
  here" cannot see the parent.
- `maxRunningPerKey` is a pool option: an integer from 1 to `size`, default the larger of 1 and `size` - 1; a value
  that is not of type number throws a `TypeError` from `createPool` and any other value a `RangeError`. At `size` the
  cap is off and only the pick below remains. At `size` 1 the cap equals `size`, so no place is guaranteed, but the
  pick still gives the next free place to a key that has waited longest.

### The pick

- When a running place and an executor are both free, the scheduler starts an eligible job of the key whose last start
  is oldest, and the oldest eligible job within a key. A key whose record went idle keeps its last start in a bounded
  memory (`maxQueue` + `maxWorkers` entries when finite, else 1024; only the hashed tenant and a counter). When the
  memory is full its oldest entry is evicted and a watermark rises to that entry's last start; the watermark never
  falls. A key with neither a record nor an entry ranks at the watermark, so once the watermark passes a held tree's last
  start, that key beats every newcomer. Without the watermark, rotating newcomers would starve a held tree's child. Ties go to the
  older job. A job of a key at its cap is skipped, so it blocks nothing behind it. The keyless group is one key in this
  order.
- A key's record (its last start and its held trees) lives while it has a queued, in-transit or assigned job, so there
  are at most `maxQueue` + `maxWorkers` + the calls in transit. A pick scans the queue, at most `maxQueue` jobs.

### What does not change

- A skipped job keeps its own deadline timer and abort, and leaves the queue as `timeout` at its deadline like any
  queued job. `maxQueue`, `maxQueuedBytes`, `maxWorkers`, `close()`, the eight event kinds and the counts are unchanged,
  and no event names a tenant.
- `wouldWait` and `reserve` take the call's tree. A non-empty queue no longer means a new call waits, since the queue
  may hold only capped jobs while a place is free: a call waits when its key is at its cap, or when no place is free
  beyond the calls in transit. The re-check at submit stays, so a wrong guess costs a copy, never a bound.

### Drivers

- The Node pool, and the Deno and Bun hosts that run it: everything above, in `scheduler.ts` and `node/pool.ts`.
- The process executor (ADR 0024) shares the scheduler. `createProcessPool`, when it lands, takes `tree` on its four
  calls and `maxRunningPerKey` as an option and passes both to the shared scheduler as `node/pool.ts` does. It throws
  a `TypeError` for a `maxRunningPerKey` of the wrong type and a `RangeError` for one out of range, matching ADR 0024,
  and a malformed `tree` resolves `host-error` before anything runs.
- In process there is no queue: the runner validates `tree` and otherwise ignores it. It reports `preempts: false`, so
  it has no untrusted path to protect.
- workerd (ADR 0026) is unchanged. It holds the bound with S slots per tenant (2, and 4 for `anon`), one tree per slot,
  and validates `nested` without using it, since every frame of a tree reaches the same front. The core's tree serves
  this record and ADR 0026 W6 (#316); whichever lands first carries it.

### Admission

Admission (ADR 0036) bounds the calls and bytes one key holds, queued time included, and refuses past them at once. This
bounds how many of one key's admitted trees run at once, and orders them. Both charge a composed call to its root, so
with admission on one key holds at most `calls` frames, 8 by default, fewer than `maxWorkers`, 9: one key's deepest
admissible tree leaves an executor for another key.

### Threat model

- The tree comes from the authenticated principal, so a verb, an object value or a request cannot choose it, raise its
  key's share or mark a job `nested`; only a frame below a held root, or that root's own cold build, is nested, and
  that tree is already counted. The option changes when a call starts, never what it may do, so no capability changes.
- One key gains at most `maxRunningPerKey` running places. A key that waits takes the next free place before any key
  that started more recently, so at `size` 2 a second key gets a place at once beside one busy key, and waits at most
  one run, the wall limit (up to 30 s), behind two.

### Residual risk

- Newcomers can go ahead of a held tree's key until the watermark passes its last start: at most about `maxQueue` +
  `maxWorkers` newcomer starts, plus up to `maxQueue` jobs queued before the eviction. The delay is bounded, not zero.
- Per key, not per attacker, as for admission: an attacker with several identities, or anonymous callers beside one
  identity, holds a place per key. Two keys fill `size` 2, and a third waits one run.
- A cold build runs nested, outside the cap, so one key's concurrent first calls to cold components can hold every
  place for one compile; admission still bounds how many builds a caller leads (`calls`, and the artifact bytes).
- Not work-conserving: one key alone gets `size` - 1 places. At the default, all anonymous traffic on a host with a
  provider, or a host that serves one caller, runs one call at a time. `size` buys the throughput back;
  `maxRunningPerKey: size` does too on a single-tenant host, and reopens #301 there.
- With `admission: false`, one key's composing tree holds up to depth + 1 executors, all 9 of `maxWorkers` at depth 8,
  and other keys find a running place but no executor until it ends. The ruling covers plain calls; admission on, or
  `maxWorkers` above 9, closes this.
- A nested frame of a tree rooted on another scheduler never waits on the cap here, so a key's running frames here can
  pass its cap by the trees it roots elsewhere, bounded by that scheduler's cap.
- Capped roots stay queued longer. With `admission: false` one key can fill `maxQueue` with them and other keys' calls
  that must wait are refused `unavailable`, as under first-in, first-out; with admission on, a key holds at most `calls`
  queue places.
- A cold build counts against its leader's key until it ends, past the leader's own deadline when that comes first,
  since the build runs under the driver's limit (ADR 0022 ruling 7).
  It is always `nested`: a same-caller child that leads a build would otherwise wait on its own parent's cap until a
  504, and a leader's build would hold back the callers who join it.

### Alternatives considered

- A plain caller-key string option: puts subjects in the runner, and cannot tell a child from a root, so children wait
  behind their own key. Lost.
- A running cap in the core, in front of the driver: the core cannot see `size`, blocked parents or free executors, and
  would keep a second copy of the scheduler's state on every driver. Lost.
- Executors partitioned per key: idle places, and the set of keys is not known. Lost.
- Counting running frames only, so a blocked parent frees its key's place: a key starts a new root whenever its parents
  block, so its trees multiply up to `maxWorkers`, and its children wait behind its own new roots. Lost.
- Counting every frame, blocked ones included: a child waits behind its own blocked parent until the deadline. Lost.
- Exempting a child only by its token being held here: two schedulers behind one core can each hold a key's cap while
  that key's children wait on the other. Lost; `nested` closes it.
- Oldest eligible job first: keys that queued early keep every freed place from a newcomer, the #301 shape with two
  keys. Lost.
- A ring of keys with newcomers at the tail: a newcomer waits one run per active key, about 60 s at `size` 2 behind two
  spinning keys, past the 45 s request deadline. Lost.
- Shares weighted by run time: a run's length is known only after it ends, and the cap already bounds a key's share of
  the running places. Lost.
- Borrowing, where a lone key may take every place and a waiting key gets the next one to free: a newcomer then waits up
  to the wall limit beside a single busy key, against the ruling's "always gets a place". Lost.

### Tests

Written first, slice 13. In `packages/runner/test`: the skip, first-in, first-out within a key, the pick against a
newcomer, a nested child and a held-token child at the cap at `size` 1 and 2 (no deadlock), keyless first-in, first-out,
a capped job's deadline, `maxQueue` with capped jobs (a free place still takes a new call, a full queue still refuses
one that must wait), `wouldWait` per tree, `maxRunningPerKey`, and a malformed tree. In `packages/core/test`: the
default-pool todo test in `admissionReal.test.ts` becomes a real test, with a two-key variant, and the tree on each of
the four calls.

## Amendment, 2026-12-05

On Deno and Bun the pool reports `preempts: false` until a preempting driver lands (#263), because `terminate()` leaves
the spins of #487 running. `createCore` then accepts it there only with ADR 0019's `trustedVerbs: true`, and it does
not compose. For those runtimes this amends ruling 6's "the thread pool stays accepted with no opt-out", and slice
12's "`createCore` without `trustedVerbs`" and its composition there. Pending the maintainers' approval (#524). The
amendment of 2026-12-09 below ends it for the pool.

## Amendment, 2026-12-09

On Deno and Bun the pool's slots are child processes (#263, option B). The thread pool and its contract suite are the
template, and the change claims only the pool's row in the Runtimes table.

- **Slot.** One reusable child process of the host's own runtime (`process.execPath`), serving one job at a time. The
  scheduler's deadline timer ends it with `SIGKILL` and starts a replacement, so a wasm loop, a JS verb that escapes
  QuickJS's interrupt and a hung import all end as `timeout` with nothing left running, and `terminate()`'s leaks (#487)
  do not arise. The pool reports `preempts: true`; `createCore` takes it without `trustedVerbs`.
- **Composition.** Chris's 2026-11-10 ruling names the Node pool for composition, so the pool reports `composes: false`
  on Deno and Bun and the core advertises none there (`VerbRunner.composes`, which only `false` acts on). The driver
  itself composes: the contract suite's composition checks pass in each smoke, and ADR 0008's conformance run, with the
  harness started under Deno 2.9.7 and under Bun 1.4.4 over the child-process pool, passes the same cells as under Node
  (the composition cells of the core, HTTP verbs and accessor passes). That run is not in CI. Advertising composition on
  these pools waits on a ruling and on a scheduler change: concurrent composing calls can fill the pool with parents
  ([#586](https://github.com/restact/restact-js/issues/586), below).
- **Wire.** One JSON object per line on the child's stdin and stdout, bytes as base64, so a diagnostic cannot split a frame
  and the child writes only frames to stdout. The scheduler's dispatch module re-checks every decoded message as it does
  a thread's, and a line that does not decode, or exceeds 128 MiB, is a protocol breach. The child's imports are JSPI
  promises that the bridge answers. Compiled modules do not cross processes, so each child compiles its own, and the first
  wasm call on a new slot costs 50 to 90 ms more.
- **Parent death.** A host killed outright leaves its child running, so the child runs a watchdog thread that polls its
  parent's pid every 100 ms and ends the whole process with `SIGKILL` (a Worker's own exit would end only the thread).
  The child also exits when its stdin closes. A death signal from the kernel (`setpriv --pdeathsig`) is not used: it
  needs another binary, which the least Deno permissions do not allow.
- **Deno permissions.** The host needs `--allow-run=<the Deno binary>`, and with the permission denied `createPool` throws
  an error naming that flag. That grant lets the host's own code run `deno run -A`, so the host's Deno sandbox no longer
  confines it. The child runs with `--no-prompt`, `--no-config`, `--no-lock`, `--no-remote`, read access to the runner
  package only, `--allow-env=JCO_DEBUG` and an empty environment; it inherits the host's open file descriptors. The host spawns through `Deno.Command`, since
  `node:child_process` reads `NODE_V8_COVERAGE` on every spawn. Bun has no flags.
- **Default size.** `maxWorkers` is 9 on Deno and Bun, as on Node (never below `size`), so depth 8 fits. A slot is 54 to
  70 MB idle and 140 to 380 MB used, and a process starts only for a call that needs one. A composition tree `n` frames
  deep holds `n + 1` slots, so a tree deeper than `maxWorkers - 1` waits for a slot its own ancestors hold until its
  deadline. Concurrency has the same limit: concurrent composing calls can fill the pool with parents, and then every
  one ends as `timeout` (nine calls that compose once, at the default). The scheduler does this on Node too, and
  [#586](https://github.com/restact/restact-js/issues/586) tracks the scheduler rule that would end it.
- **JSPI.** Each child needs JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`), so `createPool` throws at
  construction when the host engine lacks it (#599, 2026-12-13). A V8 flag on the host does not reach the child, so a host
  with JSPI only from a flag passes the check and its slots fail to start; callers get `unavailable`.
- **Compiled executables.** Under `deno compile` or `bun build --compile` the runner's files are not on disk and
  `process.execPath` is the application, so `createPool` refuses to start with an error that says so.
- **Limits.** Memory is bounded by the runner's caps and the deadline, not by the pool. The wire is text, not a binary
  frame. The smokes run on Linux only. A custom `wasm` source on the pool does not reach the child, which loads the
  package's own `gen/` files.

This amends ruling 6's table row for the pool, section 7 and the 2026-12-05 amendment above, and meets slice 12's
`createCore` without `trustedVerbs` and its least Deno permissions.

## Slices

Each starts with test-engineer's failing tests, keeps `node:` imports under `src/node/` (ADR 0001) and adds no
dependency. No internal seam disables or weakens the reach test, the proof, a startup refusal or a 1 s window; a test
that needs a weaker host builds one. Slices 1 to 5 and 12 depend on no unmeasured item of ADR 0024; slice 11 comes after
slices 2 and 5, and slice 12 after slices 1 and 4, independent of slices 5 to 11. The build order stays the
maintainers'.

1. The contract suite, named async checks with no framework, holding what the pool already passes, and its `./contract`
   export, black-box until slice 7 (section 2). CHANGELOG, which says the suite is part of the public driver interface.
2. Extract the scheduler and bridge dispatch from `pool.ts`, move the pool onto section 3's re-checks, and add `onEvent`
   and the executor counts (section 5). New checks first: promise 5, a `compile` that never rejects, a message over an
   outstanding request, `unavailable` for a failed start, each event, and section 5's client texts in the core.
   CHANGELOG.
3. `maxQueue` over cold loads and `maxQueuedBytes` on `createPool` (#248's runner half). CHANGELOG.
4. The suite's `signal` checks, over slice 2's scheduler, which keeps what #281 built into the pool: on each of the four
   calls an abort at entry, in the queue, on a cold load and during the run ends `timeout` within promise 1's second.

Slices 5 to 9 are in ADR 0024.

10. The Dynamic Workers spike, throwaway, reported on #16. It depends on nothing above. A signal that tells hosted
    Cloudflare from self-hosted workerd, if it finds one, goes back to Nathan; the refusal of section 6 does not wait
    for it. It also asks whether `Call` serves a suspending import unchanged, and whether Cloudflare documents a
    separation between a loaded Worker and its loader, which no spike can show from inside.
11. The Dynamic Workers driver over `runner.ts`'s `Call`, built in the slices W1 to W9 of ADR 0026 (tracking #314),
    reporting `preempts: false` until its hosted contract job passes and spec question S2 is accepted (rulings 25 and
    28; ruling 19 is replaced), its refusal without `externallyContained` or `uncontained`, the second `gen/` build's
    integrity entry, and the `./workerd` export (built in W5e, 2026-12-04, with `./workerd/executor` and the three child
    subpaths), with no module-level `cloudflare:` import, since the smoke imports every entry on Node. CHANGELOG.
12. Deno and Bun: the suite in each smoke, composition included, the least Deno permissions, `createCore` without
    `trustedVerbs`, and ADR 0008's conformance job against a Deno host and a Bun host (Hono on each runtime's own
    server) before the docs list composition there. Composition is not listed there (the amendment of 2026-12-09), so
    the conformance job waits for the ruling that would list it. CHANGELOG.
13. Fair queueing per caller key (ruling 33, #301): the shared tree parser, `tree` and `maxRunningPerKey` on
    `createPool` and the scheduler's share and pick, then the core's tree on its four calls. `createProcessPool`'s two
    options are slice 7 (ADR 0024). It needs #248's wiring (ADR 0036) for `callerKey` and is independent of slices 5 to
    12. CHANGELOG.

### As built, slices 1 to 4

- Slice 1: [#328](https://github.com/restact/restact-js/pull/328), `@restact/runner/contract`, 14 checks.
- Slices 2 and 4: [#350](https://github.com/restact/restact-js/pull/350). One scheduler and one dispatch module outside
  `src/node/`, a thread executor behind the internal seam, `onEvent` and `pool.executors`, section 3's re-checks with
  `protocol-breach`, `compile` that never rejects, the core's client texts, `Retry-After`, `correlationId` and
  `core.executorContext`. The suite has 29 checks: slice 1's 14, the 14 signal
  checks and `p1-compile-never-rejects`; the four cold checks need `makeGated`.
- Slice 3: [#362](https://github.com/restact/restact-js/pull/362), #248's runner half. On `createPool`, `maxQueue`
  counts queued calls and calls waiting on the cold load, and `maxQueuedBytes` counts their bytes. Both are reserved
  before any copy, calls sent in one turn included, as section 8 says. One case is narrower: a call whose executor is
  taken between its reservation and its submit waits in the queue, or, when the queue is full, is refused after its
  copy, within `maxQueuedBytes`.

What stays for later slices. Promise 5 (a slot is free once the executor's end is observed) and fault injection have no
black-box check until slice 7. An abort during the run of `validate` or `compile` has no check, since neither takes an
import to park in. The suite's four cold checks need `makeGated`, and without it the suite is not ok.

Follow-ups, each a GitHub issue: [#330](https://github.com/restact/restact-js/issues/330) (promise 4 at
`concurrency: 1`), [#331](https://github.com/restact/restact-js/issues/331) (a driver whose `validate` or `close`
getter throws), [#351](https://github.com/restact/restact-js/issues/351) (cap an executor's error message),
[#352](https://github.com/restact/restact-js/issues/352) (a breach before the first ready),
[#353](https://github.com/restact/restact-js/issues/353) (one `unsupported-feature` wording),
[#354](https://github.com/restact/restact-js/issues/354) (the auth-provider 503 has no nothing-ran clause),
[#355](https://github.com/restact/restact-js/issues/355) (vary the abort delay),
[#356](https://github.com/restact/restact-js/issues/356) (`artifactOf`'s root argument),
[#357](https://github.com/restact/restact-js/issues/357) (`executorContext`'s owner after a deploy retry),
[#358](https://github.com/restact/restact-js/issues/358) (four tests fail on a loaded machine),
[#361](https://github.com/restact/restact-js/issues/361) (an artifact's size before the reservation),
[#365](https://github.com/restact/restact-js/issues/365) (the operator refusal before the ceilings),
[#366](https://github.com/restact/restact-js/issues/366) (`wouldWait` and the calls holding a place on a cold load),
[#367](https://github.com/restact/restact-js/issues/367) (the `ci` job's time),
[#376](https://github.com/restact/restact-js/issues/376) (refuse before the copy during a backoff),
[#377](https://github.com/restact/restact-js/issues/377) (no refill to `size` after a crash).

## Test matrix

ADR 0024 adds the checks that only a process has.

| Check                                                                                                                                                                                                                                 | Threads                          | Process           | Dynamic Workers |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ----------------- | --------------- |
| The contract suite                                                                                                                                                                                                                    | yes; wasm on Deno and Bun is new | yes               | per ADR 0026    |
| `service.features` and every verb's `capabilities.interfaces` identical to the pool's                                                                                                                                                 | reference                        | yes               | yes             |
| Heap, component and compile growth: host and a second tenant unharmed                                                                                                                                                                 | guest caps only                  | yes, at the limit | per ADR 0026    |
| Crash mid-call and mid-import, failed start and backoff, slot recovery after 20 losses                                                                                                                                                | yes                              | yes               | load failure    |
| Each `onEvent` event once, with attribution and no input bytes; per-call kinds coalesced                                                                                                                                              | yes                              | yes               | per ADR 0026    |
| Wrong id, a message over an outstanding request, oversize, malformed, idle message, log flood, hostile `level`, raw controls                                                                                                          | all                              | all               | values          |
| A verb's own `trap`, `host-error` and `timeout` are 422, a handed `timeout` 504 (ADR 0010 Tests)                                                                                                                                      | yes                              | yes               | yes             |
| An executor's forged claim: of `timeout` or of a pair neither handed over nor build-attested, 422; of `trap`, `memory-limit`, `host-error` or a `RUNNER_CODES` or `WASM_CODES` code, it holds (500, 507, 429), for its own call alone | yes                              | yes               | yes             |
| "Nothing ran" and "may have written": the problem body, `Retry-After` and texts, over HTTP and `/mcp`                                                                                                                                 | yes                              | yes               | yes             |
| An abort at entry, in the queue, on a cold load and during the run of each of the four calls ends `timeout` within promise 1's second                                                                                                 | yes                              | yes               | per ADR 0026    |
| Composition to depth 8, a full driver, two composes in a row, a parent lost while its child runs                                                                                                                                      | yes                              | yes               | if it composes  |
| Byte and load ceilings under a cold start; `close` with a hung call and a queue                                                                                                                                                       | yes                              | yes               | yes             |
| Fair queueing per caller key: the skip, first-in, first-out within a key and with no tree, the pick, a nested child at the cap, `maxQueue` with capped jobs                                                                           | yes                              | yes, with `tree`  | per ADR 0026    |

Child-process slots (Deno and Bun) run the Threads column's checks with `SIGKILL` as the end, in the Deno and Bun smokes
(`pnpm smoke:deno`, `pnpm smoke:bun`): the contract suite, a runaway killed with its pid gone and the next call served,
`close` and a killed host leaving no child, the default and explicit `maxWorkers`, and a 12 MiB input inside a one-second
deadline. The framing checks (a line over the cap, a line that is not JSON, a frame split across chunks, a first message
that is not a ready, a frame after `end()`, a large frame) run in the Node suite against a fake process, and the same
driver runs there through the pool's internal seam. Deno's missing `--allow-run` is Deno-only.

## Consequences

- The pool stays the default; the process executor, in its bubblewrap preset first, is for hostile tenants.
- Each additive `rest-act:plugin@0.1.0` function adds a row to the argument table (section 3) before a child can call
  it, and fails closed until then.

## Rulings

Nathan's rulings on these records, numbered as the text cites them; rulings 1 to 8 answered the open questions of the
draft when it was numbered 0022, and rulings 16 to 22 the expert board's questions 6 to 12. Each line is a summary;
"amends" names the ruling it changes.

1. One job per child, no reuse option (2026-11-24).
2. What the workerd driver reports if the parent cannot end a loaded Worker at a wall-clock instant is decided after the
   #16 spike; no value is proposed, and #16's `true` is conditional on the spike (2026-11-24). Answered by ruling 25
   (2026-11-29).
3. The 64 MiB frame cap, and `memory-limit` past it, for components too (2026-11-24).
4. On macOS `createProcessPool` refuses at startup, and the thread pool serves local testing (2026-11-24).
5. Slice 3, #248's runner half, comes before #240 (2026-11-24).
6. `createProcessPool` refuses to start unless its canary cannot reach the host (read its `environ`, signal it, write
   the package files). The exception is a named opt-out, `uncontained: true` (a proposed name), a boolean, `false` by
   default, any other value a `TypeError` as in ADR 0019, for internal systems, trusted code and development.
   Containment stays optional; its absence has to be deliberate. Reach is tested by behaviour, not by whether `launcher`
   is set, and what the test does not show is stated. No warning: a refusal, as ADR 0019 chose. The thread pool stays
   accepted with no opt-out, as the only planned driver on Deno and Bun, its boundary in one README table of drivers
   (stops runaway code, limits process memory, contains an engine escape), and the docs point mutually hostile tenants
   to the contained process executor. Untrusted is the default, trusted-only a named exception. Amends ruling B's "not
   required" in that one respect (2026-11-24).
7. `launcher` with `end`: when `end` is set it runs alone first, the group kill only as a fallback after 1 s, and the
   proof shows that order works (2026-11-24).
8. Composition may be advertised by any driver of this repository that keeps the `preempts` promises and passes the
   contract suite, with no warning; the docs state the promises, the suite ships for authors of custom drivers, and the
   docs say that the core cannot check a custom driver's claim. Extends Chris's 2026-11-10 ruling (2026-11-24).
9. The driver builds the wrapper from tested presets, bubblewrap first; the startup test stays in every child; a custom
   launcher argv starts only with a named opt-out separate from `uncontained`, and is still tested. More presets and a
   fuller test are #275, and the preset list beyond bubblewrap is not ruled here. Amends ruling 6's "tested by
   behaviour, not by whether `launcher` is set" (2026-11-24).
10. The Dynamic Workers driver refuses to start unless the host sets `contained: true` or `uncontained: true` (the names
    are proposals); hosted Cloudflare users set it too (2026-11-24).
11. "We want a default container host to have a contained option if possible?", and the separate-user preset is to be
    measured, bounded, with no exhaustion test; which presets ship is not ruled by it (2026-11-24).
12. A uid per child slot, by `setpriv`, ships as the second release preset, with its measured limits stated; the docs
    still point hostile tenants to bubblewrap first; further presets stay with #275. A process limit on a child is not
    ruled by it (2026-11-24).
13. A process limit of 32 per child by default, in both presets, configurable; its name and range are proposals
    (2026-11-25).
14. The uid preset refuses to start in a container whose pid 1 does not reap orphans, and the error names `--init`
    (2026-11-25).
15. The spare-uid helper is in the release design; its details stay proposals until measured, and its bounded probe is
    approved (2026-11-25).
16. Under `uncontained` an operator's own launcher argv is not reach-tested, but a child may hold nothing the host lacks
    (capabilities, uid 0, `NoNewPrivs`; a root-host attempt fails wherever it fails for the host); outside `uncontained`
    the argv is still tested, as ruling 9 has it. Amends ruling 9 (2026-11-28).
17. The refusal of a container pid 1 that does not reap orphans applies in every preset, and the error names `--init`.
    Extends ruling 14 (2026-11-28).
18. A readable file under `/run/secrets` or `/var/run/secrets`, a slot-writable `os.tmpdir()` and a slot-writable Node
    compile cache each refuse the start, each naming its fix; none is downgraded to a line in the containment report.
    Under ruling 11 (2026-11-28).
19. Until the #16 spike shows a wall-clock end or question 1 is ruled, the Dynamic Workers driver reports
    `preempts: false`. An interim only, under ruling 2: question 1 stays open and no final value is ruled (2026-11-28).
    Replaced by ruling 25 (2026-11-29).
20. The operator event sink prints through `console.warn` by default, rate-limited, with no event for `uncontained`
    itself, and the example apps print the containment report at boot. Under ruling 6, whose "No warning" for the
    opt-out itself stands (2026-11-28).
21. Accepted ADR 0019's `trustedVerbs` docs take the definition of trusted code: code chosen or deployed without a
    person's review, by an agent that reads untrusted content, is not trusted code. Its full text, with its clause on
    such an agent's credentials, is the 0019 line under Amendments. Amends ADR 0019's docs (2026-11-28).
22. Names: `trustedLauncher` (was `unverifiedLauncher`) and `externallyContained` (was workerd's `contained`), and
    `taskLimit` stays; the docs say of `taskLimit` "processes and threads, not jobs". `uncontained` (still ruling 6's
    proposed name) and `uidBase` (still a proposal) were not asked and stay as they are (2026-11-28).
23. ADR 0024's length, 8,475 words, is accepted for the board PR, with no trim now (2026-11-28).
24. Slice 8's five bounded checks are approved in principle: the init kill with pid 1 traced at Yama scope 0 (one child,
    no fork loop), the bubblewrap argv once on Ubuntu 26.04, one orphan under bubblewrap reaped within 1 s,
    `unshare -U true` as a slot uid, and `ulimit -f 0` under Node and the runner. Bounded, on a throwaway VM only and
    never on the development machine; the exact commands are still shown to Nathan when slice 8 is written (2026-11-28).
25. Question 1: on hosted Cloudflare the Dynamic Workers driver reports `preempts: true` under promise 2's two-part form
    (section 1, section 6, ADR 0026), and so may advertise composition under ruling 8 once its hosted contract run
    passes, provided restact/restact accepts the reading of composition rule 3 asked in S2
    ([restact/restact#221](https://github.com/restact/restact/issues/221)). If it does not, a driver fact
    `boundsGuest` (a proposed name) is added to ADR 0019 by its own amendment, the driver reports it in place of
    `preempts`, and it does not compose. Answers ruling 2 and replaces ruling 19. Nathan Byrd, 2026-11-29.
26. Isolates are reused only within one tenant's slots; the anonymous bucket gets a fresh isolate per call where that is
    affordable, and hosts may ask for one per call. Amends section 6's former "a shared isolate is refused" (Nathan
    Byrd, 2026-11-29).
27. Slots are named for the root principal, S = 2 per tenant and 4 for the anonymous bucket, one tree per slot,
    configurable; the bound is held by the executors. Amends section 8 for workerd (Nathan Byrd, 2026-11-29).
28. The driver reports `preempts: true` only when the host has stated containment and its clock stood still at
    construction (Nathan Byrd, 2026-11-29).
29. Self-hosted workerd has no untrusted path at this ruling; an external executor is designed under
    [#319](https://github.com/restact/restact-js/issues/319) as a release item (Nathan Byrd, 2026-11-29).
30. An executor's own `unavailable` claim after it reported ready is a minted `host-error` (500, "may have
    written"). A setup failure before ready is a failed start, `unavailable` with nothing run. Amends section 3's
    "Any other claim becomes `false`" for this code (Nathan Byrd, 2026-11-29).
31. `Retry-After` seconds come from a new optional `retryAfterMs` on a minted `unavailable` `RunnerError`. The pool sets
    it on a call it refuses during a failed-start backoff; the core sends the remaining whole seconds, and 1 where the
    field is absent; it is never set on the operator case or on a code an executor claimed.
    Amends section 5's "with no new driver field", for `Retry-After` only. Over `/mcp` and `core.invoke` the problem
    `detail` is the only signal until [restact/restact#208](https://github.com/restact/restact/issues/208) (Nathan
    Byrd, 2026-11-29).
32. `correlationId`, a call option on the four driver calls that the core mints, and `Core.executorContext(id)` are
    accepted as the way an event reaches its route, owner and caller (section 5); the names are proposals (Nathan Byrd,
    2026-11-29).
33. The scheduler runs at most `size` - 1 plain calls per caller key at once, the key being admission's (`callerKey`,
    the anonymous bucket one key), so no one key holds every running place and at `size` 2 a second caller always gets a
    place. Amends section 8's "the runner's ceiling stays blind to tenants" and the Threat model's "at most `size` at
    once" (Chris Byrd, 2026-12-04; agreed by Nathan Byrd, 2026-12-09, on
    [#301](https://github.com/restact/restact-js/issues/301)).

Ruling B (Nathan, 2026-11-24; recorded in [a comment on
#247](https://github.com/restact/restact-js/issues/247#issuecomment-7249590693)): the process executor's threat model,
option B. A separate process with memory and time limits and a launcher hook; the child gets an empty environment, and
the operator can wrap it in bubblewrap, a container or another uid. Containment is documented and tested with one
reference wrapper, but not required. A missing memory limit is refused at startup.

Chris, 2026-11-10 (ADR 0010, "Rulings in force"): composition is advertised only on the Node pool.

Ruling 6 amends ruling B, and ruling 9 amends ruling 6. Rulings 12 to 15 add to ruling 11. Ruling 8 extends Chris's
2026-11-10 ruling. Ruling 16 amends ruling 9, ruling 17 extends ruling 14, ruling 18 is under ruling 11, ruling 19 is an
interim under ruling 2, and ruling 20 is under ruling 6. Ruling 21 amends accepted ADR 0019's docs, and ruling 22
settles three names. Ruling 25 answers ruling 2 and replaces ruling 19; ruling 26 amends section 6; ruling 27 amends
section 8; rulings 28 and 29 are under ruling 25. Their text is in the amendment below and in ADR 0026. Ruling 30 amends
section 3, ruling 31 amends section 5 (`Retry-After` only), and ruling 32 adds to section 5 and the Proposals
table; the second amendment below has their text. Ruling 33 amends section 8 and the Threat model; Amendment,
2026-12-04 has its design.

## Open questions

1. Ruled (rulings 25 to 29, 2026-11-29). The workerd driver on hosted Cloudflare reports `preempts: true` under
   promise 2's two-part form; its design is ADR 0026. Self-hosted workerd has no untrusted path yet (#319).

Open questions 2 and 4 are in ADR 0024; 3 and 5 are ruled (rulings 9 and 10). #17's
numbers are in ADR 0003.

Questions 6 to 12, the expert board's (2026-11-28), are ruled (rulings 16 to 22).

## Proposals

Proposed in this record and not ruled.

| Proposal                                                 | Where                         | Status                       |
| -------------------------------------------------------- | ----------------------------- | ---------------------------- |
| `uncontained`: name                                      | section 6; ADR 0024 section 4 | proposed; the board keeps it |
| `onEvent`, `untrustedHead`: names                        | section 5                     | proposed                     |
| both workerd booleans `true` is a `TypeError`            | section 6                     | proposed                     |
| `maxQueuedBytes`                                         | section 8                     | a choice                     |
| `correlationId`, `Core.executorContext`: names           | section 5; ruling 32          | proposed                     |
| `retryAfterMs`: name                                     | section 5; ruling 31          | proposed                     |
| `makeGated`: name and shape                              | section 2; slice 4            | proposed                     |
| `contractChecks`, `runContract(make, opts)`: names       | section 2; slice 1            | proposed                     |
| the options `concurrency`, `slow`, `makeGated`           | section 2; slices 1 and 4     | proposed                     |
| the statuses `pass`, `fail`, `not-applicable`, `skipped` | section 2; slice 1            | proposed                     |
| the eight event kinds                                    | section 5; slice 2            | proposed                     |
| `executors`: `live`, `spare`, `lost`, `backingOff`       | section 5; slice 2            | proposed                     |
| `maxQueuedBytes`: default 268,435,456, floor 16,777,216  | section 8; slice 3            | a choice                     |
| `tree.nested`: name and member                           | Amendment, 2026-12-04         | proposed                     |
| `maxRunningPerKey`: name, default `size` - 1             | Amendment, 2026-12-04         | proposed                     |
| the pick: the key whose last start is oldest goes first  | Amendment, 2026-12-04         | proposed                     |
