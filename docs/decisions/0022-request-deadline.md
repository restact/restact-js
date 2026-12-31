# 0022. Request deadline

[Decision records](README.md) · [Request deadline](../../packages/core/README.md#request-deadline)

Status: Accepted, 2026-11-25, for #240. Rulings 1 to 11 under "Rulings" (Chris, 2026-11-25).

## Context

A verb's runner call has a deadline: `wall_ms`, 2 s by default and at most 30 s, which a composed tree shares from its
root (ADR 0010 section 3). The steps around it have none:

- `fetch` waits as long as each step takes: the principal provider, the route lookup (`candidates`, then `get`), the
  request body, the artifact build and the commit's writes. A store that hangs holds the request and its connection.
- A root waits up to 30 s for a component build and then runs its full wall (ADR 0015 section 6), so one root call can
  take a minute plus the steps around it.
- A root has no tree deadline at the commit: its `until` is undefined, so the check that stops a late child's commit
  does not apply to it. Inside a commit, the deadline is checked only before the held paths.
- The data plane (`PUT` and `DELETE` on an object) and deploy have no bound at all.

The protocol draft lets a server end a request when its own deadline passes: `504` (`timeout`), or `408` if it was
still waiting for the request's content. restactd bounds every request at 60 s by default and answers a stalled body
`408` `timeout`.

Nathan ruled on the issue on 2026-11-24. The core takes `createCore({ requestTimeoutMs })`, measured from `fetch` entry
across lookup, body read, artifact build and commit. It caps each frame's `wall_ms`, answers `504` `timeout`, starts no
new write past the deadline and passes an optional `AbortSignal` to stores and drivers. The option has a default of
about 30 s plus a margin, which this record fixes. A write already issued is not rolled back. The signal is optional
for a store, and a store that ignores it stays correct. #248 (tenant and host limits) and #262 (the executor family)
build on this cancellation path, so the seam stays small.

The eleven choices that ruling left open were ruled on 2026-11-25, each as recommended. They are listed under
"Rulings" and marked "ruling N" where each applies, with the other options beside the one chosen.

## Decision

### 1. The option

`createCore({ requestTimeoutMs })`, in milliseconds.

**Default (ruling 1).** 45,000 ms. That is the 30 s wall ceiling, the pool's 10 s build bound and 5 s for
authentication, lookup, the body and the commit, so a verb at the ceiling keeps its whole wall after a cold build on the
pool. Options considered:

- 35,000 ms, the ruling's "30 s plus a margin" read narrowly. A cold build then takes its time from a 30 s verb's wall.
- 45,000 ms (chosen).
- 60,000 ms, restactd's default and a common proxy timeout. A stalled store holds a request 15 s longer than at 45 s.

**Bounds (ruling 2).** An integer from 1 to 2,147,483,647, else `TypeError` at construction, like `maxObjectBytes`. The
upper bound is the largest delay a timer takes; past it Node fires the timer at once. No value turns the deadline off,
so the write rule and the `504` contract hold on every core and there is one path to test. A host that wants no
practical bound sets the maximum. Options considered:

- the range above, with no off value (chosen);
- `0` turns it off, as in restactd. A root then keeps no request deadline, and every rule in this record has a second
  path;
- a floor such as 1000 ms, which refuses a figure written in seconds by mistake (`45`), at the cost of mocked timers in
  every test that wants a short deadline.

### 2. One deadline per request

At `fetch` entry, before the Host check, the core fixes the instant `at = performance.now() + requestTimeoutMs` and
makes one `AbortController` for the request. A timer aborts it at `at` with a `TimeoutError`, and is cleared when
`fetch` returns. The instant and the signal travel on the request's copy of the core's context.

The clock decides: every check below asks whether `performance.now() >= at`. A timer can fire late under load, and
Node's loop clock is whole milliseconds, so one can fire up to a millisecond before `performance.now()` reaches `at`; an
abort therefore counts as past `at`, which is what `expired()` implements. The signal tells stores and drivers to stop
and is never what admits or refuses a step. On workerd the clock does not move during synchronous code, so a check can
pass late by the length of a synchronous step; the same holds for every deadline the core keeps.

**`core.invoke` (ruling 3).** `core.invoke` fixes its own deadline at its entry from the same option, and one that
passes returns `{ ok: false, status: 504, code: "timeout" }`. Host code that calls a verb from its own handler then gets
the same bound and the same write rule. Options considered:

- the same option from `invoke`'s entry (chosen);
- no deadline on `invoke`, the ruling's letter, so a root called from host code keeps no request bound;
- a per-call `timeoutMs` in `invoke`'s options, a second public setting.

**Client disconnect (ruling 4).** The signal follows the deadline only. Aborting it also when the client goes away
(`request.signal`) would stop work no one waits for, but the Express adapter builds its `Request` without a signal,
runtimes differ on when it fires, and a disconnect during a commit would stop writes the caller cannot see. It can
follow in its own issue. Options considered: the deadline only (chosen); the deadline or `request.signal`, whichever
comes first.

### 3. The root takes the request deadline as its tree deadline

A root frame's `until` is `at`. The rules that hold for a composed child then hold for a root:

- A frame runs under the smaller of its `wall_ms` and the time left (ADR 0010 section 3). This is how the request
  deadline caps `wall_ms`.
- A root waits for a build until the smaller of 30 s and `at`. A wait that ends because `at` passed answers `504`; a
  wait that ends at 30 s with time left answers `503`, as ADR 0015 says.
- The wall is measured again after the build, so a build takes its time from the wall only when `at` is nearer than
  the wall's end.
- A frame whose runner returns at or past `at` with writes pending commits nothing and answers `504`.
- A child's end is its parent's time left, which is never past `at`. The core also clamps a child's end to `at`, so a
  runner that reports more time than the tree has cannot stretch it.

The tree's budget keeps its shape: one deadline per tree, fixed by the root, and never later than the request's.

### 4. Every awaited step is bounded

Each store call the core makes for a request, and the provider's `authenticate`, goes through one gate:

- At or past `at`, the call is not made, and the request answers `504` `timeout`.
- A call that returns a promise is raced against the deadline. If `at` comes first, the request answers `504`. The
  store's promise settles on its own; its result is dropped, and a rejection is caught so it is never unhandled.
- A call that returns a value is used as it is, so a synchronous store keeps its synchronous path.
- A store failure seen at or past `at` answers `504`, not `503`, because running out of time is what the caller can act
  on.

The body read races each `read()` against the deadline and cancels the reader when it passes.

**Slow body (ruling 5).** `408` `timeout`, which departs from the letter of Nathan's ruling of 2026-11-24 (`504`). The
draft asks for `408` when the server was still waiting for the content, and restactd answers the same. Every path reads
its body before its first write, so a `408` tells the caller that the request wrote nothing and a retry is safe; some
clients retry a `408` on their own, which is safe for the same reason. Options considered:

- `408` while the body is being read, `504` after (chosen);
- `504` for every request deadline: one status and one rule, but against the draft's text, and a caller cannot tell a
  request that wrote nothing from one that may have.

**Principal provider (ruling 6).** `authenticate` is raced and not handed the signal, so `PrincipalProvider` keeps its
shape. The bundled bearer provider's key fetch has its own 5 s bound. Options considered: race only (chosen); a second
parameter, `authenticate(req, { signal })`, which lets a custom provider stop its own fetch.

### 5. No new write past the deadline

The core checks the clock immediately before each store write it makes for a request and makes none once `at` has
passed. The check is the gate of section 4, so a write that is tried again (the data plane's three attempts, the
object import's retry after a lost race) is checked before each attempt. It covers:

- the data plane's `putObject` and `deleteObject`;
- deploy and verb property writes: `VerbStore.put` and `delete`, and the deploy's own artifact put;
- a verb's writes: those made at the call (`setAt`, `removeAt` and `deleteAt` of another path outside an HTTP verb, and every
  `setAtIf`), and at the commit each `shared` record, the bound object and each held path.

**The shared build (ruling 7).** A shared build's bookkeeping writes are exempt and get no signal. They are the artifact
put and each waiting caller's `enlist` of the pin on its own record, which ADR 0015 section 6 lets continue after their
caller stops waiting. They serve every request waiting on that build, and a build that no caller outlasts would
otherwise never be stored and would be built again by each caller. Options considered:

- every bookkeeping write exempt (chosen);
- the artifact put exempt, and each caller's `enlist` checked against its own deadline: a skipped `enlist` costs one
  more `enlist` on the record's next call;
- every one checked against the deadline of the request that issues it, which is simpler to state but can leave a slow
  store with a build that nobody keeps.

Amended by ADR 0029 (2026-12-03): the request ledger's `accept` and `release` are bookkeeping writes too. They are exempt
from this section and run under a bound of 5 seconds of their own, so a request whose deadline has passed still gives
its claim back. A ledger `sweep` started from a keyed request has the same 5 second bound.

A write already issued is not rolled back. A `504` means some of the request's writes may have landed, the same
contract as a refused commit (the core README, "Partial commits and retries"). For a verb, they are the writes that
section lists, up to the point the deadline stopped the commit; for the data plane and deploy, the record write the
request makes.

**The problem document (ruling 8).** A `504` from the request deadline carries one fixed `detail`, "the request ran out
of time; writes it started may have landed". Options considered:

- the fixed sentence (chosen);
- no `detail`, with the contract stated in the README only;
- a `detail` that says whether the core issued any write. It is exact, and useful in logs, but a caller must not parse
  `detail`, and a machine-readable member would be a change to the draft.

### 6. The signal reaches stores and drivers

The core passes the request's signal; nothing requires a store or driver to use it. A store that ignores it stays
correct: its call finishes, and the core has already stopped waiting and drops the result. A store that honors it may
reject once it aborts.

**Stores (ruling 9).** Every method of `ObjectStore`, `VerbStore` and `ArtifactStore` takes a trailing optional
`opts?: { signal?: AbortSignal }` in the public types. A store written with fewer parameters still type-checks, so no
custom store breaks; the core passes `undefined` for an optional parameter it skips, such as a cursor. `memoryStore`
ignores the signal. `@restact/store-sql` checks it before each statement, which stops a call that has not reached the
database and an artifact put between its statements. The SQL `Driver` gets no signal in this change: pg's query function
takes a callback where an options object would go, and D1 has no cancellation. Options considered:

- the trailing `opts` (chosen);
- no signal for stores, the race alone: smaller, but it drops the ruling's "passes to stores";
- a per-request store, such as `store.withSignal(signal)`, which keeps the signatures but asks every store for a
  factory.

**Drivers (ruling 10).** `signal` joins the options that `VerbRunner.invoke` and `WasmVerbDriver.invoke` take. At
deploy, `WasmVerbDriver.compile` takes it in its options and `VerbRunner.validate` takes an optional second argument,
`{ signal }`. The `deadlineMs` a driver receives never reaches past `at`, so a driver that ignores the signal still
stops in time. The Node pool treats an abort as it treats its timer: a queued job leaves the queue, a running worker is
ended, and the call resolves `timeout`, the code its timer gives, where `cancelled` would be the other server-only code
to use. A shared build's `compile` gets no signal (ruling 7). Options considered: in the existing options (chosen); a
separate parameter; none, relying on `deadlineMs`, which leaves a queued pool job in the queue after its caller has
gone.

### 7. `wall_ms` and discovery

`wall_ms` keeps its meaning and its 30 s ceiling. The request deadline is a ceiling above it, not a replacement, and
discovery advertises the same figures.

**A figure below the wall ceiling (ruling 11).** Allowed. A verb's effective wall is the smaller of its `wall_ms` and
the time the request has left; the README says so, and discovery is unchanged. Options considered: allow (chosen);
refuse a figure below 30,000 at construction; lower the advertised figures to match, which ties discovery to a deadline
that also covers the steps around the verb.

### 8. What #248 and #262 can rely on

The deadline is internal to the core in this change. Its public surface is `requestTimeoutMs`, the `opts` on store
methods (ruling 9) and the `signal` in the driver options (ruling 10). Work built on it can rely on these:

- One deadline per request, fixed at `fetch` entry (and at `invoke` entry, ruling 3): an instant `at` on the
  `performance.now()` clock that never moves, the time left, whether it has passed, and one `AbortSignal` that aborts
  once, at `at` (a timer may run up to a millisecond early, so the abort counts as past `at`), with a `TimeoutError`
  reason.
- The gate of section 4. A new wait, such as an admission queue, goes through it as it is: the deadline coming first
  answers `504`, and the wait's own limit answers `429` or `503`.
- Every `deadlineMs` handed to a runner or driver is at most the time left, and the same signal goes with it.
- No store write starts at or past `at`. A shared build's bookkeeping writes are the one exception (ruling 7).
- A request that reaches a store call, a write or a commit at or past `at` answers `504` `timeout` (`408` while reading
  the body, ruling 5), and no later step changes that answer. A verb that completes after `at` with nothing to commit
  answers as it finished: a true answer that wrote nothing.

An executor (#262) receives the deadline as a runner does, as `deadlineMs` and `signal`, and needs nothing more from
this record. An admission limit (#248) waits on the signal and needs no clock of its own.

## Alternatives considered

- A timer in each adapter around `core.fetch`. The adapter can answer `504` but cannot stop the core's writes, so the
  write rule would not hold, and Node and workerd would each need their own code.
- A figure per step (lookup, body, build, commit). Their sum is the bound a caller sees, and one figure states it
  directly with one setting.
- The race alone, with no signal. It bounds the response, but a store call or a queued pool job goes on after the
  answer, and the ruling asks for the signal.
- Rolling back writes issued before the deadline. The stores have no transaction across calls (ADR 0005), and a refused
  commit already leaves its earlier writes.
- The timer as the authority instead of the clock. Timers fire late under load and tests mock them apart from the
  clock; with the clock deciding, each check is exact under a mocked `performance.now`.

## Consequences

- A request that takes longer than the figure answers `504`. Under the default, a root cannot both wait 30 s for a
  build and then run a 30 s wall: ADR 0015's build wait becomes the smaller of 30 s and the time left.
- The public types change additively: `CoreOptions.requestTimeoutMs`, the optional `opts` on store methods and the
  `signal` in the driver options. A custom store or driver keeps compiling.
- A store or driver that ignores the signal keeps working after a `504` until its call ends; the core drops the result.
- A `504` from a verb's commit, the data plane or deploy may follow writes that landed. A caller re-reads before it
  repeats an action, as for a refused commit.
- A store-sql artifact put stopped between its chunk inserts and its head swap leaves chunks no head names, the same as
  a crash. One stopped after the swap rejects although the swap landed, and leaves the replaced generation's chunks.
  The sweep of #173 removes them (ADR 0016).
- With Express, a body parsed before the adapter (`express.raw`) is read outside the deadline, which starts when the
  adapter calls `core.fetch`.
- The MCP facet answers a deadline inside a tool call as a tool error with `timeout`, as it answers other refusals. A
  slow MCP request body gets the HTTP answer of ruling 5.
- The real-pool depth tests (the chain of 8, and the parity table's chain of 9 that answers `508`) depend on timing.
  They set `requestTimeoutMs` explicitly and live apart from the stub-runner test that pins the depth limit.
- This record amends ADR 0003 ("Composition and deadlines"), ADR 0005 (the store method signatures), ADR 0009 section 4,
  ADR 0010 section 3 (a root's tree deadline), ADR 0013 section 5, ADR 0014 section 3 and ADR 0018 section 6 (a failed
  read past the deadline), and ADR 0015 section 6 (a root's build wait), and the core README sections "Creating a core",
  "Partial commits and retries", "Composition" and "Verbs: resolution and invocation", and the build-wait list under
  "Upgrading the runner".

## Rulings

Chris, 2026-11-25, on #240, each as recommended:

1. The default `requestTimeoutMs` is 45,000 ms.
2. The option is a whole number from 1 to 2,147,483,647, else `TypeError`. It has no off value.
3. `core.invoke` gets the same deadline from its own entry and returns `{ ok: false, status: 504, code: "timeout" }`.
4. A client disconnect is not wired. The signal follows the deadline only.
5. A body still being read at the deadline is `408 timeout`. This departs from the letter of Nathan's ruling of
   2026-11-24 (`504`), on the grounds given in section 4: the draft asks for `408` there, and nothing has been
   written yet.
6. The core races `authenticate` and passes it no signal. `PrincipalProvider` keeps its shape.
7. The shared build's bookkeeping (the artifact put and each caller's `enlist`) is exempt from the write check and gets
   no signal.
8. The `504` carries one fixed detail: "the request ran out of time; writes it started may have landed".
9. Stores get a trailing optional `opts?: { signal?: AbortSignal }` on every `ObjectStore`, `VerbStore` and
   `ArtifactStore` method.
10. `signal` joins the existing options of the drivers' `invoke` and `compile`, with an optional second argument to
    `validate`. The pool treats an abort like its timer.
11. A figure below the 30 s wall ceiling is allowed. The effective wall is the smaller of the two.

## Amendment, 2026-12-15 (#657)

Ruling (Chris, 2026-12-15): the request's end also aborts the signal, narrowing ruling 4 ("The signal follows the deadline
only") and the signal promise of section 8. Nathan, as the restact-js design owner,
confirmed it on 2026-12-23.

The request's end also aborts the signal. When `fetch` or `core.invoke` returns, the core clears the timer and aborts
the signal with an `AbortError`. A store call that an orphaned import has in flight, such as a compose import or an
object read that a verb started and did not wait for, then ends with the request instead of at the store's own
timeouts. A gate still pending rejects, and a gate started later is refused before it calls its store or driver.
`expired()` reads true from then on, so a late step is refused as `timeout`. Nobody sees that answer: the root has
already answered.

Section 8 now reads: one `AbortSignal` that aborts once, at `at` with a `TimeoutError`, or at the request's end with
an `AbortError`, whichever comes first. A composed call has a signal of its own, which aborts with the request's and
also, with an `AbortError`, when the core sees that the call that composed it has ended. A client disconnect is still
not wired. A store or driver that listens for the abort removes its listener when its call settles, so the end of one
request never reaches the next call on a shared connection.

Options considered:

- abort the signal at the request's end (chosen). Store work stops, and nothing outlives the answer;
- reject the pending gates at the request's end and leave the signal to the deadline. The import returns within a
  bound and the stores see no new abort, but the store call itself still runs until it ends.

## Amendment, 2026-12-30 (#1097)

The signal is made when something first reads it. A store gets it as `opts.signal` and a driver in its options, both
as accessors that can be assigned like a plain property. A request whose stores and runner never read it creates no
`AbortController` and no `DOMException`. The core's own waits (the gate, the body read, a native verb's frame and a
composed call's wait for a build) register with the deadline and do not read it, and the core asks the deadline, not
the signal, whether a frame has ended. Judging a result with site checks reads it. A composed call's own signal is made
the same way, and the signals that one end aborts share its reason. A composed call ended by the signal its driver gave
has a reason of its own, with the same name and message.

The promise of the 2026-12-15 amendment holds for every signal that was read: it aborts at `at`, at the request's end
or, for a composed call, at its composer's end, whether or not anything listens to it then. A first read after any of
these is of a signal already aborted with the matching reason.

Options considered:

- make the signal on the first read (chosen);
- count the listeners and skip the abort when there are none. A holder can poll `signal.aborted`, or follow the signal
  through `AbortSignal.any` or `fetch`, and no count shows it, so its work would outlive the answer;
- one shared `AbortError` for every request, which would hand one mutable object to unrelated callers.

A runner that reads the signal, as the Node pool does for each job, still costs one abort per request.
