# 0003. Runner drivers and bounds

[Decision records](README.md) · [Runtime matrix](../../packages/runner/README.md#runtime-matrix)

Status: Accepted, 2026-11-08, approved by Chris.

Amended by ADR 0022 (2026-11-25): a request deadline caps a root's tree deadline; see the note under "Composition and
deadlines".

Amended by ADR 0023 (2026-11-29, slices 2 and 3): see the notes under "Drivers", "Composition and deadlines", "Failure
and shutdown" and "Minted codes".

Amended 2026-11-29 for #15 (accepted by Nathan): the in-process driver's JSPI mode, its cap on suspended calls and its memory.
See the amendment at the end.

Amended 2026-12-15 for [#593](https://github.com/restact/restact-js/issues/593) (Nathan Byrd): a composed child ends no
later than the frame that composed it. See Amendment, 2026-12-15 (#593) at the end.

Amended 2026-12-16 for [#677](https://github.com/restact/restact-js/issues/677): the runner re-pin to `nightly-20261215`; see Amendment,
2026-12-16 (#677).

Amended 2026-12-22 for [#796](https://github.com/restact/restact-js/issues/796): the cost of an instantiation on an engine
without JSPI; see Amendment, 2026-12-22 (#796).

Amended 2026-12-22 for [#820](https://github.com/restact/restact-js/issues/820): a pool worker's young generation is
capped on a host with more than 1 GiB of memory; see Amendment, 2026-12-22 (#820).

Amended 2026-12-24 for [#334](https://github.com/restact/restact-js/issues/334) (Nathan Byrd): the JSPI builds run the
synchronous builds' core modules, which the package holds once; see Amendment, 2026-12-24 (#334).

Amended 2026-12-30 for [#1093](https://github.com/restact/restact-js/issues/1093): the work an instantiation does and the modules a
pool worker is sent; see Amendment, 2026-12-30 (#1093).

## Context

The draft requires a wall-clock, a compute and a memory limit per invocation (§limits), one shared budget per
composition tree with bounded depth and fan-out (§composition rules 3 and 4), and no state that survives between
invocations (§consistency-txn). Verbs and callers are untrusted: the verb controls its code, import arguments and
returned codes; the caller controls the input and the request rate. jco runs the runner on the host's engine with
no fuel and no store limiter, and Node stops a running wasm loop only by terminating its worker thread.

## Drivers

| Driver                            | Runtimes                           | CPU bound                          | Async imports  |
| --------------------------------- | ---------------------------------- | ---------------------------------- | -------------- |
| Node pool, `@restact/runner/node` | Node 22 and 24, tested in CI       | the deadline, by `terminate()`     | yes, bridge    |
| In process, `@restact/runner`     | Node, Deno, Bun, workerd, browsers | the deadline at ticks, not workerd | no, until JSPI |

Both give `{validate, invoke, close, asyncImports}`; `invoke` takes a per-call `onLog` that replaces the
driver-level sink for that call. `asyncImports` is `false` in process and `true` on the pool, the switch a core
reads to decide whether a compose import may return a promise. The package README holds the full runtime matrix,
Deno, Bun, workerd and browsers included. The in-process driver has no `node:` imports and cannot preempt wasm. It
checks the deadline at each `rest-act:plugin` import call, in the WASI clock stubs and after return, and a late
result becomes `timeout`; an import that returns a promise gives `host-error`. The runner also reads the clock on
every interrupt tick (restactd#1308), so a pure-JS loop ends `timeout` at the deadline: 301 to 304 ms for 300 ms,
measured in process. Native builtins never poll the interrupt (restactd#906), so `preempts` stays `false`. The
clock stub check still matters: a loop that only reads the clock costs host time the tick cap does not count, measured
at about 4.6 microseconds per call. On workerd the platform CPU limit can end the request first, with no `504`.

The in-process runner also has `invokeSync`, which returns the `Outcome` directly so a `compose.invoke` import can
run a child on the same thread. jco's `instantiate` is a generator driven to completion by `runNext`; with a
`getCoreModule` that returns compiled `WebAssembly.Module`s and an `instantiateCore` of
`new WebAssembly.Instance(module, imports)`, no step yields a promise and `instantiate` returns the root
synchronously. `invokeSync` therefore builds a fresh instance per call rather than taking the spare, which the
outer call has used, and it throws `RunnerNotReadyError` before the modules are compiled. It
shares `Call`, the deadline checks at imports and the `minted` rules with `invoke`. A child cannot be preempted,
so rule 3's in-process overrun (below) includes it. Every level of a tree stays alive on the one thread, so
memory peaks at about (depth + 1) times the 24 MiB heap plus the spare: measured on Node 22, an 8-deep tree
holding 18 MiB per level peaked 172 MiB above base RSS. On workerd's 128 MB isolate a deep tree can exceed the
limit and end every request on that isolate.

The pool compiles the modules once and posts them to worker threads; at the deadline it terminates the worker,
starts a replacement and resolves `timeout`. Only its deadline stops a pure loop, so untrusted verbs belong on it.

A host failure the driver records (an import or `onLog` throw, a promise result) wins over whatever
the verb catches or returns, and later imports are refused. A failure recorded after the deadline gives
`timeout`; one recorded inside it stays `host-error`. A `deadlineMs` that is missing, NaN or negative, like a
missing `opts` or a non-`Uint8Array` input, is an embedder bug and resolves `host-error` before the verb runs.

Amendment, 2026-11-15 (#140): a host failure now ends the invocation for every import, those whose WIT function
returns a result included. Before, such an import handed the verb an `err` it could catch, though the driver had
recorded the failure. An embedder throw that is not a `{code, message}` refusal, a deadline and a stack overflow end
the call through the runner's `HostAbort`, and the recorded failure decides the outcome. A `{code, message}` refusal
and `unsupported-feature` reach the verb as a catchable `err` only where the WIT function returns a result
(`compose.invoke`, `event.publish`, `llm.complete`, every `object` write, `request.header`, `query` and `queryAll`,
`response.set*`); for the others (`host.apiRoot`, `request.method`, `identity.*`, `object.get` and the other
`object` reads) they end the invocation.

A trailing partial stderr line is emitted when `createRunner` calls `end()` on the WASI stubs after the invocation,
not on flush: Rust's `eprintln` flushes between its writes.

Every invocation gets a fresh component instance. Verbs are stateless; the runner's `MINTED` set is per instance,
so reuse would let a later verb pass off a code minted for an earlier one; and a trap leaves an instance unusable.
The pass mark, compiled modules to a callable instance, is a median of 5 ms or less and a p99 of 20 ms or less over
200 calls on Node 22, with RSS flat over 1,000; 20 ms is 1% of restactd's 2000 ms CI verb deadline. The dry run
measured about 9 ms for one instantiation under preview2-shim, so the test on our stubs decides. Above the mark,
each worker and the in-process driver keep one spare instance made ahead, used once and replaced. A spare has never
run a verb, so it holds no state; it costs one instance's memory per worker. The bench on our stubs measured a
median of 4.2 to 5.1 ms and a p99 of 7 to 14 ms on an Apple Silicon laptop (not re-measured since). At
`nightly-20261215` on an x86-64 Linux machine with Node 22.23.4 (2026-12-16) it measured a median of 9.26 ms, a p99 of 13.64 ms
and RSS +2.5 MiB. The median sits on or above the mark, so
`createRunner` and the pool keep the spare.

The bridge lets a worker call imports that are async on the main thread. The worker posts the import name and
arguments on a `MessagePort` and blocks in `Atomics.wait`; the main thread runs the import, posts the reply and
notifies; the worker reads it with `receiveMessageOnPort`. Only names in the invocation's allowlist are dispatched,
and arguments and results are structured-cloned data, never functions or handles. A hung import leaves the worker
waiting until the deadline terminates it, and a later reply is dropped. The main thread stays free while verbs run.

A wake from `Atomics.wait` is not a reply: the notify for one reply can land after the worker has already read it, so
the worker waits again until the flag is set. Each request carries an id that counts up for the worker's life, across
jobs, and the reply echoes it. A mismatched id or an empty receive makes the worker exit: the call settles
`host-error`, never carrying another call's value, and the pool replaces the worker. A request id the main thread did
not expect settles that call `host-error` the same way. A reply still unread when a job ends means the two sides are out
of step: the job keeps its own outcome, which every reply in it was checked against, and the pool replaces the worker
instead of reusing it.

Amended by ADR 0023 (2026-11-29, slice 2): the Node pool is one scheduler and one dispatch module, neither with a `node:`
import, over a thread executor behind an internal seam (`packages/runner/src/scheduler.ts`, `dispatch.ts` and
`node/thread.ts`). The table above holds: `asyncImports` is `true` and the deadline ends a pure loop by `terminate()`.
The host now re-checks every message a worker sends, so the rule above is wider: a wrong id, any message while a
request is outstanding (the outcome included), a message from an idle worker, an import name outside the WIT, an
argument of the wrong type, more than 64 log lines in a call, a malformed outcome and a reply left unread each end the
worker. A call in progress is `host-error` and one that had finished keeps its outcome. A slot is free once its
worker's exit is observed, not when `terminate()` returns; a worker that has not exited 1 s after the kill is a lost
slot that still counts toward `maxWorkers`. The pool takes `onEvent` and has `executors`
([ADR 0023](0023-executor-family.md) section 5; the [runner README](../../packages/runner/README.md#pool-events-and-counts)).

## Composition and deadlines

A parent's worker blocks in the bridge while its child runs, and children run one at a time, so a tree holds at most
depth + 1 workers however wide it is: 9 under restactd's depth 8 and fan-out 16, which the core enforces (rule 4;
ADR 0007 gives the statuses). Blocked workers do not count against `size`, and `maxWorkers` defaults to at least 9
so one deepest tree always fits. A call that finds no free worker queues; with `maxQueue` already waiting it
resolves `unavailable`. A queued child waits under its tree's deadline, so a pool full of blocked parents ends in
timeouts, not a hang. Memory peaks at `maxWorkers` times the 24 MiB heap plus per-worker overhead (isolate, jco
glue, memory outside the heap, the spare), sized with a 12 MiB input. That bound is the pool's; the in-process
runner's is the tree-depth one above.

Amended by ADR 0023 (2026-11-29, slice 3): `maxQueue` also counts calls waiting on the pool's cold load of the
runner or of a wasm build, so `maxQueue: 0` on a pool that has not loaded yet refuses every call until it has. A new `maxQueuedBytes`
(default 268,435,456, from 16,777,216 up) counts the input, component or artifact, and twice the source length of each
call queued or waiting on the cold load; it is reserved before any copy and released at hand-over, where the pool drops
its references. Over either ceiling a call is `unavailable` ("the pool is at capacity") before it starts, a composed
child included. `createPool` throws a `TypeError` for a `maxQueuedBytes` that is not a number and a `RangeError` for
one out of range.

A tree has one deadline; a sub-invocation never gets a fresh budget (rule 3). A child gets the smaller of its own
wall limit and the time left on the tree deadline, and after the tree deadline it is refused `timeout` unstarted,
as restactd's `TreeDeadline` does (`host/src/wasm_exec.rs`). The core computes it; the runner never extends one.

The deadline counts from the `invoke()` call, so instantiation, and on a runner's first call the fetch, hash and
compile, count against it.
restact-js has no compute meter to share across a tree, so rule 3 rests on an argument. On the pool a tree runs one
invocation at a time and the deadline preempts, so its compute is bounded by the tree deadline on one core. In
process the deadline does not preempt a native builtin call: each invocation inside one when the deadline passes can
finish it, so the overrun is one such call per running frame (new children are refused), not depth times fan-out.
Composition rule 3 (restact/restact be1b753, §composition) accepts a per-invocation cap only from a server that
terminates a running invocation at the tree deadline: the pool does, the in-process driver cannot, so ADR 0007
advertises composition only on the pool. The [package README](../../packages/runner/README.md) states the gap, the
in-process one especially.

Amended by ADR 0022 (2026-11-25): a root's tree deadline is also never later than its request's deadline
(`requestTimeoutMs`), so a root runs under the smaller of its wall limit and the time the request has left. The
runner also takes the request's `AbortSignal`. The pool ends a call at an abort as it does at its deadline. In
process the signal is checked at entry and after the cold load, and `deadlineMs` ends a running call.

The tick cap is the runner's interrupt from restactd#818: 4 million ticks, each a poll of its interrupt handler, about
1e12 fuel units in restactd. Because the interrupt reads the clock too (restactd#1308), the deadline ends a pure-JS
loop long before the cap. The runner's native builtins poll it as well (restactd ADR-0182), so a looped sort,
`JSON.stringify` or `JSON.parse`, `repeat`, `replace`, a backtracking `RegExp` or a long concatenation ends at the
deadline in process (`test/native-interrupt.test.ts`; at a 2,000-tick cap the ten cases end in 0.75 to 4.7 s on the x86-64 machine
named below, string concatenation slowest); what restactd's POLL-INVENTORY lists as unpolled can still run
past it. `JSON.stringify` of a long string is charged ticks (restactd#2042): a loop of it ends `cpu-budget` (1.2 s at a
`maxTicks` of 2000). Two are measured: `TypedArray.prototype.sort` is not charged by the tick cap (restactd#1675), so only the
deadline ends a loop of it, and a 100,000-deep prototype chain overran a 300 ms deadline by 3.2 s on an earlier machine and by 12 to 13 s on the x86-64
machine below (restactd#1676). Measured on Node 22.23.4 (x86-64 Linux), the default
4,000,000-tick cap on a tight `while` loop at `nightly-20261215` took 407.5 s of wall time at a load average of about 1
(2026-12-16), and 243, 332 and 389 s in three runs beside other work (2026-12-23; 235 to 293 s of CPU time). In those
three a tick cost about 48 microseconds while the core's other hardware thread was mostly idle and about 94 while it was
mostly busy. `nightly-20261123` took 322.4 s in the first setting and 236 to 277 s in the second, where its cost per tick
was the same within the spread (restactd#2250). What made the 2026-12-16 runs longer is not established. In a call loop
(`Math.abs`) a tick costs about 423 microseconds over short samples. Heavier work runs many minutes. A tick count is not a time bound, only a bound on interrupt polls.

`maxTicks` (#17) is how an embedder lowers it. The runner reads `RESTACT_JS_MAX_TICKS` from its WASI
environment (restactd#899): lower-only, a plain positive integer, clamped at 4,000,000, and anything malformed or `0`
fails every frame closed with `internal`. This package therefore validates at construction (an integer of at least 1,
else `RangeError`, so a mistyped bound is never silently ignored) and puts exactly that one variable in the guest's
environment; `process.env` is never forwarded, and the environment stays empty when the option is unset. Wasm verbs
never get it. The per-call heap cap works the same way through the frame (`heapBytes`, restactd ADR-0171): an integer
of at least 1 MiB, lower-only, and a value at or above 24 MiB sends no flag.

## Memory

The QuickJS heap is capped at 24 MiB, and under jco the cap counts typed-array data: retained 1 MiB `Uint8Array`
chunks fit up to 23 MiB (18.9 MiB of 1 KiB arrays fit). The heap guard test holds 20 MiB under the cap and ends a 25 MiB
retainer `memory-limit`; a runner past 24 MiB is a stop reported to Chris, not a test to fix. A refused allocation ends
the call as the runner's own `memory-limit` ("script heap limit exceeded"; §limits: `507`), minted (restactd#1239),
and the verb cannot catch it: its `catch` does not run. A string that doubles until QuickJS's length limit is still an
ordinary `script-error` RangeError. A stack overflow ends the call `memory-limit` too, and the message names the stack
that tripped. Guest recursion trips the runner's own limit on every driver: "script stack limit exceeded"
(restactd#1812; `packages/runner/test/codes.test.ts` on both drivers). When the host engine's stack trips first the
message is "call stack exhausted" (`packages/runner/src/call.ts`). For deeply nested source, `validate` and `invoke`
can exhaust the host stack even on the pool, as observed on macOS arm64. Both limits give a minted `memory-limit`
(`test/validate-deep.test.ts`, `test/async-entry.test.ts`). The core module declares a linear-memory maximum of 2560
pages (160 MiB; minimum 19 pages), checked by `test/runner-memory.test.ts` (restactd#1238), so memory outside the heap
has a ceiling beside the size caps (source 256 KiB, input 12 MiB). Node's `resourceLimits` cap V8's heap, not wasm
memory. A call can lower
its own heap with `heapBytes`: under a 4 MiB cap the 1 MiB-chunk script above stops after 3 MiB, and under 2 MiB an
8 MiB allocation answers `memory-limit` (`test/heap-bytes.test.ts`).

On workerd, `performance.now()` and `Date.now()` are frozen during synchronous execution, so the in-process
deadline does not fire there; the platform CPU limit is the bound (see the runner README).

## Failure and shutdown

A wasm trap discards the instance and keeps the worker; the outcome is `trap`, or `memory-limit` for a stack
overflow. A V8-level worker crash (an `error`, `exit` or `messageerror` this package did not cause) gives
`host-error` and a replacement worker. Neither is retried: an action may already have written through its imports,
and a verb that crashes a worker would get a second try. Each crash costs a worker start, bounded by the embedder's
quotas (§security). `close()` refuses every later call with `unavailable`, composed children and queued calls
included, since the runner knows no trees. In-flight calls finish or reach their own deadlines, so a long deadline
delays shutdown; then the workers are terminated.

Amended by ADR 0023 (2026-11-29, slice 2): a worker that cannot start (`new Worker` throws, it exits before it is
ready, it breaks the bridge protocol before it is ready, or it is not ready in 10 s; a worker is ready once its spare instance is built) is a failed start, and the call
that needed it is `unavailable` with nothing run, where it was `host-error`. The pool then starts no worker for 1 s,
doubling per failed start to 30 s, starts none while idle, and resets when a worker reports ready. A call that finds a
spare worker is not affected, and one that needs a new worker during the backoff is `unavailable` at once. A crash of
a worker that was up is still `host-error`; its slot is free once the exit is observed, and a worker starts there when
a call needs one. `close()` refuses later calls and queued calls with `unavailable`, lets in-flight calls end
at their own deadlines, ends the workers, and waits for each exit for at most 1 s, so an end that never comes leaves a
lost slot and does not hang `close()`. With every slot lost, calls are `unavailable` with a message that tells the
operator to restart the host process.

## Node entry

`@restact/runner/node` exports `createPool` and a `createRunner` wrapper whose default source reads `gen/` over fs;
the core's default fetch cannot read `file:` URLs on Node. We picked the wrapper over a `nodeBytes` helper so a
Node user changes one import, not every call. A worker is the in-process driver (`createRunner` on the posted
modules) with the embedder's imports replaced by the bridge, so the `Call`, outcome and `minted` rules are the same
code. `onLog` runs on the main thread from a posted message, routed to the sink of the job the worker is running (the
call's own `onLog`, else the pool's); a job with neither posts nothing. A throwing sink fails that call closed with
`host-error`, as in `createRunner`: later imports are refused, its later lines are dropped, and the call ends
`host-error` (a late one, `timeout`), and other calls are unaffected. Any other host failure ends the call in the
worker at once (`HostAbort`), so nothing after it is logged. `validate` on the pool has a fixed 10 s limit
(what it counts: Amendment, 2026-12-22). A deadline
over about 24.8 days ends at the timer clamp.
Measured once by hand, not by a test, on Node 22, arm64 macOS: one added worker (instance plus spare) costs about
12 to 14 MiB of RSS. An internal, untyped `createPool` option, `__crashFirstWorker`, makes its first worker exit on
its first call; the environment is never read.

## Minted codes

WIT `invocation-error` is `{code, message}` with no minted bit, so this package sets `minted`. It is `true` when
this package raised the code (`timeout`, `trap`, `memory-limit` for a stack overflow, `unsupported-feature`,
`host-error`, `unavailable`, `payload-too-large`); when the runner returned `cpu-budget`, `memory-limit`,
`internal` or `invalid-verb-response`, which it does only for codes it raised, turning a verb's forged
tag into `invalid-input`; or when the verb returned a code and message that an import handed it in this
invocation, unchanged; the same code with another message is not minted. Otherwise it is `false`; for
`syntax-error` and `script-error`, outside restactd's reserved codes, it does not matter.
Across a tree the core settles codes at each frame's boundary and keeps no record (ADR 0007).

Amended by ADR 0023 (2026-11-29, slice 2): on the pool the host derives `minted` from what an executor claims and does
not take the claim as given. It holds only where the pair is one the host handed over in this call, or the code is
`trap`, `memory-limit`, `host-error` or one the build attests; any other claim is `false`. A `minted` claim of
`unavailable` that the host did not hand over becomes a minted `host-error` with a fixed text, since the call may have
run; an unminted one is the verb's own code. `unavailable` for a failed start, a full queue, a closed pool and a
backoff is raised by the pool and is minted. `RunnerError` gains an optional `retryAfterMs`, set only on the
`unavailable` that the pool returns for a call refused during a failed-start backoff; the core turns it into
`Retry-After`.

## Threat model

A verb can burn CPU until the deadline (in process, the deadline at the next tick), fill 24 MiB of heap, recurse
into a trap, crash a worker, and call the imports wired for its caller with data it chose. Its forged codes carry
`minted: false`, its hash seeds are random, and nothing survives into the next call. The caller's input is
capped before framing, and a child never outlives its parent's frame on the same driver: it ends at that frame's end or
its deadline, whichever comes first. A child on a second driver of its tree ends when the core sees its parent's frame
end, by the end of that frame's driver call or by the `signal` its driver gave to the compose import, and at that
frame's deadline at the latest (ADR 0023 rule H, [#646](https://github.com/restact/restact-js/issues/646)). The worst
either gets is lost availability, never authority.

## Alternatives considered

- Reusing instances: faster, but breaks per-instance `MINTED` and statelessness.
- A pool on every runtime: workerd has no threads to terminate. Deno and Bun run the pool with child processes as slots,
  since `terminate()` does not stop a looping module there (ADR 0023 section 7).
- Retrying after a crash: repeats side effects and gives a hostile verb another attempt.

## Consequences

- Off Node the deadline bounds a pure loop at its next interrupt tick, except on workerd, whose clocks are frozen. In
  process rule 3 can overrun by one native builtin call per running frame.
- Revisit when Chris rules on in-process composition (ADR 0007), the
  runner supports JSPI, or a Dynamic Workers driver gives workerd a deadline that preempts.

## payload-too-large

Both drivers return `payload-too-large` (minted) for a source over 256 KiB or an input over 12 MiB, before any
load, queue or spawn. It is in the draft's error table (413, the request content exceeds a server size cap), so
the core can put it on the wire as is for a request's own body or source. A composed child's input is built by a
verb, so the core maps that case itself.

## Amendment, 2026-11-29 (#15)

Accepted by Nathan 2026-11-29 for #15, under Nathan's rulings D11 (option a) and D12 on
[#15](https://github.com/restact/restact-js/issues/15). It takes effect with the pull request that makes
`createRunner` report `asyncImports: true` (PR-11 of the gap plan). #314 W1 put `Call` behind an import adapter
under which an import may suspend and added `runOnAsync`; W2 builds `gen/js_runner_jspi` from the pinned bytes with
its own integrity entry (ADR 0002). This amendment is the in-process use of both. It covers the in-process driver on
Node, Deno, Bun and workerd. The pool and the executors of ADR 0023 do not change.

Selection:

- `createRunner` loads the JSPI build when `WebAssembly.Suspending` and `WebAssembly.promising` are both functions at
  construction, and the synchronous build otherwise. A new option, `asyncImports`, overrides the check. `false`
  forces the synchronous build. `true` requires JSPI and throws at construction where it is absent, so a host that
  needs async stores learns it at start, not from a verb that gets no object import. Omitted, the check decides. Any
  other value throws, as a bad `maxTicks` does.
- The `asyncImports` field reports the choice, and `preempts` stays `false` in both modes. In the Drivers table the
  in-process row's Async imports cell reads "where the engine has JSPI".
- The core reads the field as it reads the pool's. ADR 0025's `hostGrants` gives the object tier of its
  `asyncImports` rows and keeps compose `unadvertised` (ADR 0010, amendment of 2026-11-29). `createCore` still
  requires `trustedVerbs: true` for this driver (ADR 0019).

Running a call:

- In JSPI mode every call runs through `runOnAsync` on its own instance, the spare as today. An import may return a
  promise. The instance suspends at it, and the thread runs other work, other calls included.
- An awaited import races the call's deadline and its signal (ADR 0022). At either, the wait ends, the guest is
  resumed into `HostAbort` and runs no more verb code, and the call answers `timeout` (minted). The import's later
  result or rejection is dropped. The race also releases the suspended stack: once it has settled, nothing the store
  holds refers to the instance, so a store that never answers holds neither an instance nor a place under the cap
  past the deadline. A store operation already started is not cancelled, and a write the store accepts after the
  timeout lands, as on the pool. `dispatchAsync` awaits the embedder's import with no such race today. #15 adds it in
  the in-process layer, around the imports it hands to `runOnAsync`, unless the #314 session agrees to move it into
  `Call`.
- Between imports a verb runs synchronously and is not preempted. The deadline is checked where it is today: at each
  import call and return, in the clock stubs and at interrupt ticks. On workerd the clock stays frozen during
  synchronous execution and advances across an awaited store call that does I/O.
- `validate` runs on the JSPI build and makes no import call, so it never suspends.
- `invokeSync` in JSPI mode answers `host-error` with a fixed message that names `asyncImports: false`, without
  instantiating. The core never calls it (ADR 0010 section 6). On the synchronous build it is unchanged. Keeping the
  synchronous module set compiled beside the JSPI one for it lost: every JSPI runner would hold a second compiled
  runner for an entry point no shipped caller uses. The packages are unpublished, so no published caller breaks.

Concurrency and memory (ruling D12):

- In JSPI mode at most `maxSuspended` calls hold an instance at once, default 8, an integer of at least 1 checked at
  construction as `maxTicks` is. A call holds its place from instantiation until its guest has unwound, so one of
  them runs at a time and the rest are suspended. The spare is one instance more, as today.
- A call over the cap queues in arrival order under its deadline and signal, as on the pool. One that reaches either
  while queued answers `timeout` unstarted. With `maxQueue` calls already waiting (default 64, the pool's, confirmed by Nathan on 2026-11-29) a call
  answers `unavailable` (minted). A queued call is framed when it takes its place, so the queue holds no copy of its
  input.
- On the synchronous build calls cannot overlap, and neither option applies.
- Memory in JSPI mode peaks at about (`maxSuspended` + 1) times one instance: the 24 MiB heap plus the memory outside
  it (Memory, above). At the default that is nine instances on one thread, above 200 MiB when every heap is full. On
  workerd's 128 MB isolate a host lowers `maxSuspended`, or each call's `heapBytes`, to fit, and the runner README
  says so. The tree-depth bound of Drivers does not apply, since this driver composes nothing.
- Cost: one compiled module set where JSPI is chosen, in place of the synchronous one, and one promise per import call
  that returns a promise.

Threat model, added:

| Attacker controls                             | Gains                                                                  | Why it stays within the caller's authority                                                                                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code                                 | a suspension at any import, one place under the cap until its deadline | a suspended verb runs no code; the race ends its wait at the deadline or the abort, and its later result is dropped                                                                                                        |
| a verb interleaved with another caller's verb | nothing across calls                                                   | each instance's imports read the call attached to its own slot; `runOnAsync` refuses a second call on a slot; `Call`, the handed codes, the sink and `MINTED` are per instance, and no module state names the current call |
| a request                                     | many slow calls                                                        | the cap and the queue answer `timeout` or `unavailable`: availability, not authority                                                                                                                                       |

A store is host code. One that hangs costs each call its deadline and frees its place, and its error text still never
reaches the verb (ADR 0013).

Q15-1, ruled option (a) by Nathan on 2026-11-29: wasm verbs. The core's grants are one per host and read
`runner.asyncImports`, but `createWasmVerbs` runs a component through the synchronous `runOn`. In JSPI mode a
component bound to an async store would get the object tier and then fail `host-error` (`500`) at its first read.

- (a) A JSPI build of the wasm runner, so a component's imports suspend through the same `runOnAsync` path.
  Decided: it keeps ADR 0025's one host tier and keeps discovery faithful. Cost: one more transpile in `gen/` with
  its integrity entry (ADR 0002), package growth by that build's core modules (the pull request measures and states
  it), and PR-11 grows from M to L. #15 is size L.
- (b) A tier per verb kind, so a component in process sees the synchronous rows. Discovery's object tokens are
  server-wide, so a token would be listed that a component cannot use. It needs an ADR 0025 amendment and a
  maintainer's ruling on §discovery's faithfulness, and lost for that reason.
- (c) No wasm verbs in JSPI mode unless the host forces the synchronous build. It takes in-process components away on
  Node 24, Deno and workerd, and lost for that reason.

What #15 waits for: ADR 0023 PR B and #314 W3 (restact/restact-js#343) to merge, and agreement with the #314 session on
any change to `Call`, `runOnAsync` or the import adapter, since its later slices build on them.

Consequences: the revisit "the runner supports JSPI" is met for the in-process driver. The revisit on in-process
composition stands with ADR 0023's Runtimes table (ADR 0010, amendment of 2026-11-29).

## Amendment, 2026-12-15 (#593)

Nathan Byrd ruled [#593](https://github.com/restact/restact-js/issues/593) on 2026-12-15: a composed child ends no later
than the frame that composed it, at that frame's end and not only at its deadline. The sentence under Threat model, "a
child never outlives its parent's deadline", is brought in line with it. The pool and the workerd front end a frame's
later frames of the same tree when the frame settles (ADR 0023 ruling 36; ADR 0026, Amendment, 2026-12-15). The core
ends a child on a second driver of the tree when it sees the frame's end, which for a nested frame is when its compose
import's `signal` aborts ([#646](https://github.com/restact/restact-js/issues/646)). The in-process runner with JSPI
does not end a child with its parent's frame ([#647](https://github.com/restact/restact-js/issues/647)). The core ends
such a child when it sees the frame's end.

## Amendment, 2026-12-16 (#677)

The js runner moved to restactd `nightly-20261215` ([ADR 0002](0002-runner-provenance.md)). The ruling is Nathan Byrd's,
2026-12-16. What changed in the bounds:

- Queued promise jobs run inside the call, under the same tick cap and deadline (restactd PR #2136). An entry promise
  that never settles ends `script-error`; `await null; for (;;) {}` ends `timeout` at the deadline.
- A stack overflow and a refused allocation are uncatchable and end `memory-limit`. A verb that caught them no
  longer reaches its `catch`. The Bun smoke has no exemption: restact-js#80 is resolved by this re-pin.
- `JSON.stringify` of a long string is charged ticks. A looped `TypedArray.prototype.sort` of `slice()` copies is
  not charged, and a 100,000-deep prototype chain still overruns its deadline.
- `validate` of a source nested past the parser's stack answers `memory-limit` on every driver. The runner reports
  that parse-time overflow as a syntax error; this package maps it (`validateOverflow` in `call.ts`). Over HTTP the
  answer is `422` `invalid-source` with the fixed detail "the runtime ran out of memory parsing the source".
  In process the message is "call stack exhausted" (the host's own stack trips first); on the pool it is "script stack
  limit exceeded". Exact text matching is acceptable here: `validate` runs no guest code, but it resolves imports and
  copies a specifier into its message, so only exact equality with the runner's overflow text maps, never a
  substring. A forged message could only turn the author's own refused deploy from one `422` into another. The
  outcome from an untrusted child front is mapped only after its claim is accepted, and for js `validate` only.
- Measured 2026-12-16 on x86-64 Linux, Node 22.23.4: `gen/js_runner.core.wasm` is 1,080,101 bytes (1,027,385 at the
  previous pin); the linear-memory maximum is unchanged (minimum 19, maximum 2560 pages). Pool timings, median and p95 in
  ms over 20 runs: cold single invoke 120.2 and 132.6, cold depth-8 chain 1059 and 1078, warm depth-8 chain 801 and 814,
  warm single invoke 6.2 and 7.0, in-process first invoke 27.3 and 31.5; none differs from the previous pin beyond noise.

The section "The bounds and the pinned js runner", below, has the same measurements for the vendored runner.

## Amendment, 2026-12-22 (#796)

jco's glue for the synchronous builds calls `WebAssembly.promising` twice at every instantiation and reads neither
result. Without JSPI (Node 22, and Node 24 before 24.20.0) each call throws, at about 5 ms a throw. `src/syncGlue.ts` now
passes that glue a `promising` that returns its argument, through jco's own `options.shim.globals.WebAssembly`. The files in
`gen/` stay as jco writes them, and the JSPI builds get the engine's function. jco 1.44.0 has the fix
(bytecodealliance/jco#2631): its glue calls `promising` only where the engine has it. The bump to it on 2026-12-23
([#799](https://github.com/restact/restact-js/issues/799)) removed `syncGlue.ts`.

- Measured 2026-12-22 on x86-64 Linux, Node 22.23.4, by `pnpm --filter @restact/runner bench`: a median of 13.02 ms and a p99 of
  18.56 ms before; a median of 0.86 ms and a p99 of 5.26 ms after (the middle of three runs). The bench now meets its mark.
- Measured 2026-12-23 on the same machine with jco 1.44.0 and no `syncGlue.ts`, one run each: a median of 0.47 ms and a p99 of
  3.03 ms on Node 22.23.4, 0.52 ms and 3.54 ms on Node 24.24.0.
- `createPool` at its defaults, warm medians over two rounds: a single invoke 13.5 and 15.6 ms before, 2.4 and 2.0 ms after; a depth-8
  chain 1182 and 1151 ms before, 1026 and 901 ms after. The rest of the chain is worker starts ([#619](https://github.com/restact/restact-js/issues/619)).
- The spare instance stays. Its reason above was a median at or over the mark, which no longer holds on this machine;
  whether to drop it is a separate decision.

## Amendment, 2026-12-22 (#619)

Nathan Byrd ruled [#619](https://github.com/restact/restact-js/issues/619) on 2026-12-15: executors above `size` that a
deep tree started stay up idle and are reaped on a timer, and the compile limit starts when the job is on a ready
executor. ADR 0023, Amendment, 2026-12-22, has the mechanism, the reap time and its memory cost. For the thread pool, at
the default `maxWorkers` of 9 and a `size` of 2, at most 7 workers of 12 to 14 MiB are kept, 84 to 98 MiB. The peak
is unchanged.
Amended 2026-12-30 ([#1094](https://github.com/restact/restact-js/issues/1094)): the default `size` is 4, so at most 5
are kept, 60 to 70 MiB (ADR 0023, Amendment, 2026-12-30).

## Amendment, 2026-12-22 (#820)

On a host with more than 1 GiB of memory a pool worker thread starts with `resourceLimits: { maxYoungGenerationSizeMb: 16 }`,
which V8 rounds up to 24 MB. A fresh instance per call leaves about 550 KB of short-lived objects in the worker, most of them
from jco's glue (sampled on Node 24.22.3), and V8 lets the young generation grow on them up to its limit. The default follows
the host's memory and the Node version, in MB:

| Memory               | 22.23.4 | 24.22.3 and 24.24.0 | 26.13.1 |
| -------------------- | ------- | ------------------- | ------- |
| 512 MiB              | 3       | 3                   | 12      |
| 1 GiB                | 12      | 48                  | 24      |
| over 1 GiB, to 2 GiB | 24      | 96                  | 48      |
| over 2 GiB           | 48      | 192                 | 96      |

The host's memory is `process.constrainedMemory()` or `os.totalmem()`, whichever is lower. At 1 GiB or less the worker keeps
V8's default, because the option would raise it on some versions; Node 24 gives up a gain at 1 GiB for one rule on every
version. Above 1 GiB the option never raises it. Eight workers in 512 MB are at the edge either way: on Node 24.24.0, over
3,000 calls, one harness ended at 468 to 488 MB with the option and 394 to 399 MB without it, and in a second the kernel's
OOM killer ended 8 runs of 8 with the option and 3 of 16 without it.

The old-space limit, the stack size and the code range keep Node's defaults (`test/pool-young-gen.test.ts`). The option bounds
V8's heap only; wasm linear memory has its own maximum (Memory, above).

- Measured 2026-12-22 on one x86-64 Linux machine, busy at the time: resident memory one second after 10,000 echo calls on 8
  workers, median of 3 interleaved runs, at the default and with the option: 739 and 615 MB on Node 22.23.4, 1019 and 615 MB on
  24.22.3, 1016 and 628 MB on 24.24.0, 554 and 487 MB on 26.13.1. One run with the option on 26.13.1 ended at 618 MB, so the
  gain there is not certain. A second harness ended between 667 and 762 MB with the option, against 787 to 1154 MB.
- Under a 1966 MB limit, about what a 2 GB virtual machine reports, on Node 24.24.0: 585 to 639 MB with the option, 960 to
  988 MB without it (8 workers, 5,000 calls, three pairs). Node 26.13.1 showed no clear gain there.
- CPU time a call: within 2% in the first set of runs, 2% to 5% more with the option in five pairs of the second.
- 4 MB held less memory and cost about 14% more CPU time a call in one run on Node 24.22.3. Lost.
- Not covered: the in-process runner, whose garbage lands in the host's own isolate, and the child-process slots on Deno and
  Bun, which were not measured.

## Amendment, 2026-12-24 (#334)

Ruled by Nathan Byrd on 2026-12-24, before the first npm publish, because hosts that supply their own bytes or modules
use these names.

jco writes a core module set beside each glue, so `gen/` had the js runner's and the wasm runner's core modules twice, byte
for byte: once for the synchronous build and once for the JSPI build. `gen/` now holds each once, under the synchronous
build's name. A JSPI build's own directory keeps its glue, its typings and its `conditional-host-import` modules, which
the synchronous build does not have.

- `scripts/transpile.ts` compares the two sets after each JSPI transpile. It exits non-zero when a name has no
  counterpart or a byte differs, and only then removes the JSPI copies. A later jco that rewrites a core for JSPI therefore
  stops the build.
- `jspiRunner` and `wasmRunnerJspi` in `gen/integrity.js` still list every module their build needs, the shared ones
  under the shared name. Loading is unchanged otherwise: each module is hashed before it is compiled, and a `{ modules }`
  source with a missing or an unknown name is refused.
- The JSPI glue still asks for its own names. `src/coreNames.ts` maps them to files, for the generator, the in-process
  loader and the Dynamic Workers children. A name with no module throws, because the glue would otherwise use its inline bytes.
- A `{ modules }` source holds the wasm runner's JSPI build when it has one of that build's own modules. The shared ones do
  not count, so a map with only the synchronous builds still answers `unavailable` for a component call.
- Eleven of the thirteen `conditional-host-import` modules are the same bytes in the js and the wasm runner's JSPI builds. They
  are under 200 bytes each and stay twice, so each build keeps its own names.
- Measured 2026-12-24 with `pnpm pack`: the `@restact/runner` tarball went from 7,484,295 to about 6.73 million bytes, and
  its unpacked size from 28,113,251 to about 25.70 million. The three child bundles in `gen/workerd/` still embed their
  cores and are 13.6 million of those unpacked bytes.

Lost: keeping both names in the integrity maps, with the loader reading one file for two entries. A host's map would then
need two keys for one module, and a `bytes` source would be asked for a file the package does not hold.

## The bounds and the pinned js runner

The js runner is that of restactd `v0.1.0-rc.4` ([ADR 0002](0002-runner-provenance.md)). A 25 MiB retainer
still ends `memory-limit` with 20 MiB allowed, a runaway recursion ends `memory-limit` on Node, Deno, Bun and workerd, and the
native builtins still end at the tick cap and at the deadline.

- Measured on an AMD Ryzen 7 5800X (x86-64 Linux, Node 22.23.4). `gen/js_runner.core.wasm` is 1,459,598 bytes; its linear
  memory has a minimum of 19 pages and a maximum of 2560.
- Median and p95 over 20 calls, the range of three runs, in ms: pool cold single invoke 63.1 to 64.4 and 65.6 to 69.0; pool warm
  single invoke 1.8 to 1.9 and 2.5 to 2.7; pool warm depth-8 chain 15.5 to 18.9 and 23.4 to 29.6; in-process first invoke 5.5 to
  7.2 and 6.7 to 10.6.
- One instantiation, two runs: a median of 0.42 and 0.43 ms, and resident memory levels off: 138 MiB after 40,000 calls
  on Node 22, 235 MiB after 80,000 on Node 24.22.2.
- The default 4,000,000-tick cap on `while (true) {}` took 71 s.
- At a 300 ms deadline a 100,000-deep prototype chain ran 3.1 to 3.4 s. At a `maxTicks` of 2000 a loop of `JSON.stringify` of a
  long string ended `cpu-budget` in 0.75 s, a loop of `Math.abs` in under 0.6 s, and a looped `TypedArray.prototype.sort` ended
  only at its 30 s deadline.

The component's glue now sets up jco's task classes at each instantiation, with accessor descriptors that inherit from
`Object.prototype`. While a host has a `value` on `Object.prototype`, no instance can be built: a call that needs a new one,
as every `invokeSync` does, answers `unavailable` and no verb code runs.

## Amendment, 2026-12-30: the process pool

For ADR 0024 slice 9 ([#247](https://github.com/restact/restact-js/issues/247)). The text above is kept as decided.

- Drivers: a third driver on Node on Linux, the process pool, `createProcessPool` from `@restact/runner/process`. It
  runs each job in a child process of its own, ends the child at the deadline and bounds its memory ([ADR
  0024](0024-process-executor.md)). It is the one for verbs of tenants who do not trust each other (the ruling is
  in ADR 0024, "As built, slice 9").
- Composition and deadlines, failure and shutdown: it shares the pool's scheduler, so the queue, the failed-start
  backoff and `close()` are the pool's, with `maxProcesses` where the pool has `maxWorkers`. ADR 0024 sections 8 and 9
  have its own end and loss rules.
- Node entry: `@restact/runner/node` is unchanged. The process pool has an entry of its own ([ADR
  0024](0024-process-executor.md), "As built, slice 9").

## Amendment, 2026-12-30: when the spare is built (#1092)

For [#1092](https://github.com/restact/restact-js/issues/1092). The spare stays: one instance made ahead, used once. This
amendment sets when its replacement is built. Taking the spare used to start the replacement at once, and its
synchronous setup ran before the verb of the call that took it.

- `createRunner` builds the replacement after the call has run, two microtasks after its outcome. The code that awaited
  the call resumes first, and a call it makes at once takes the replacement already under way.
- A pool worker and a child slot build it in the tick that posts `done`, so no job comes between. The build then runs
  while the host reads the result. A job that arrives meanwhile waits for it, as before.
- A child of the process pool runs one job, so it builds no replacement.
- A call that finds no spare builds its own instance. A replacement that fails to build is dropped, and a call that took
  it while it was building makes one of its own, so the failure costs no call. If that call was aborted meanwhile, it
  answers `timeout` and builds nothing. A call that joined a first load which fails is not given a second one.
- `createRunner` starts no replacement for a call whose own build failed. The next call builds again, unless the modules
  failed their integrity check, which stays `host-error`.
- On the JSPI build no spare is made while a call is suspended, unless another call ends. A call that starts beside
  suspended calls can therefore wait for its own build, and so can a queued call: it starts that build when it gets its
  place, which can be before the caller of the call that ended resumes. The peak stays at `maxSuspended` + 1 instances,
  with one more for each concurrent `validate`.
- An outer `invoke` that runs `invokeSync` children holds no spare of its own meanwhile, so the "plus the spare" above
  applies only where another call left one.

Lost: a timer in place of the microtasks. It would let every layer above the runner finish first, but a workerd request
can end before the timer fires, and on Node it holds the process open.

Measured 2026-12-30 on x86-64 Linux at a load average of about 20, both versions taking turns in one process, medians in
ms over 400 calls spaced 8 ms apart, before and then after:

| Driver         | Node    | Core modules instantiated before the result | To the verb's first import | To the result |
| -------------- | ------- | ------------------------------------------- | -------------------------- | ------------- |
| `createRunner` | 22.23.4 | 3, 0                                        | 2.58, 1.46                 | 4.50, 1.88    |
| `createRunner` | 24.22.2 | 3, 0                                        | 3.60, 2.27                 | 5.65, 2.80    |
| JSPI build     | 24.22.2 | 3, 0                                        | 9.82, 4.05                 | 10.72, 5.15   |
| `createPool`   | 22.23.4 | not counted                                 | not measured               | 6.31, 3.82    |
| `createPool`   | 24.22.2 | not counted                                 | not measured               | 10.42, 6.44   |

Calls made back to back still pay for one build each: 5.37 and 5.66 ms per call on Node 22.23.4, 6.16 and 5.19 ms on
24.22.2, within the noise of a loaded machine. A process child with one job instantiates 3 core modules, where it
instantiated 6.

## Amendment, 2026-12-30 (#1093)

A call still gets a fresh instance, and no bound changed. Three edits to jco's glue, made by `scripts/glue.ts` when `gen/` is built
([ADR 0002](0002-runner-provenance.md)), take work out of each instantiation. They apply to the js runner and the wasm runner, on
the synchronous and the JSPI builds. The compiler build runs at a deploy, on an artifact cache miss and at a re-pin, never on an ordinary call, and keeps jco's glue.

- jco links a component through two small modules, a table of trampolines and one that fills it, because the runner's core
  imports functions that need the core's own memory. Those functions are JavaScript closures that read the memory when they are
  called, so the core now imports them directly and the glue calls `_initialize` itself. The build runs the two modules on
  stand-ins first and stops unless trampoline N hands its arguments to function N in order and returns its result, for every N,
  and `_initialize` runs once.
- jco made a subclass of each of its five task classes per instance, and V8 then laid out the objects of each anew. The
  instance now gets a function that returns the shared class. Each instance keeps its own counters and tables.
- On the JSPI builds jco made one instance per suspending import, more than 40 a call, to choose a path that cannot suspend when the
  task may not block. The import is now a `WebAssembly.Suspending` function itself. Outside `WebAssembly.promising` an engine
  refuses such a function with a `SuspendError`. Three exports run there: `_initialize`, `cabi_realloc` and `cabi_post_invoke`. The
  pinned runner calls no suspending import from any of them. `test/glue.test.ts` checks `_initialize`; the component model
  already forbids an import from the other two, and jco's may-leave guard refused one before.

One instantiation creates 1 wasm instance, where it created 3 on the synchronous builds and 48 (js) or 49 (wasm) on the JSPI ones.
The #1092 amendment above counts 3 core modules an instantiation; it was measured before this change. The
two linking modules and the per-import ones stay in the integrity maps, so a `{ modules }` source needs the same names. Bytes
are still hashed against those maps. A `{ modules }` source is checked by name only, as before, and neither the linking modules nor the
per-import ones are instantiated any more. A wrong module under one of those names has no effect now. Before, one that
failed to instantiate made a script call `unavailable` and a wasm verb call a minted `host-error`, and one that did instantiate could
end the call in a `trap`.

A thread worker is sent a wasm build's compiled modules with its first job of that build, not with each job, and keeps one
`wasmVerbs` for its life. That object holds compiled modules and options and nothing of a call. A worker that replaces another is
sent them again.

Measured with the runners of restactd `v0.1.0-rc.2`, on a shared, loaded machine, with a script that returns its input and a wasm
verb that returns the caller's subject, which it asks the host for. The wall times are the median of three alternating rounds of
`test/bench/percall.ts`; CPU is one interleaved run. Milliseconds, before and after:

| Case                           | median      | p99           | calls/s   | CPU per call |
| ------------------------------ | ----------- | ------------- | --------- | ------------ |
| Node 22.23.4, in process       | 3.43 → 2.59 | 11.75 → 13.15 | 260 → 345 | 5.39 → 4.43  |
| Node 22.23.4, pool             | 4.15 → 2.99 | 9.91 → 8.78   | 361 → 455 | 6.22 → 4.27  |
| Node 22.23.4, pool, wasm verb  | 4.86 → 3.48 | 12.45 → 10.06 | 317 → 478 | 9.32 → 6.90  |
| Node 24.24.0, in process       | 3.64 → 2.81 | 12.97 → 10.70 | 251 → 322 | 4.62 → 3.63  |
| Node 24.24.0, in process, JSPI | 5.24 → 3.45 | 21.72 → 12.32 | 165 → 269 | 7.30 → 4.75  |
| Node 24.24.0, pool             | 4.53 → 3.39 | 12.35 → 9.99  | 254 → 367 | 7.14 → 6.24  |
| Node 24.24.0, pool, wasm verb  | 6.16 → 4.76 | 17.25 → 15.14 | 213 → 299 | 11.37 → 9.32 |

p99 varied from run to run: it rose in one of these rows, and in three pool rows of the CPU run. What moved it was not isolated. On the JSPI build RSS
climbs sooner: over two runs of 20,000 calls it held at 281 and 289 MiB from about 15,000 on, and before the change it was at 285 and
275 MiB at the end and still rising. The JavaScript heap stayed at 9 MiB, and before the change ended at 10.

What is left of a trivial call is mostly QuickJS starting: on Node 22.23.4 a `validate` of a one-line script takes 0.48 ms on a
ready instance and a whole run 0.54 ms. Only the runner can remove that. A `js_runner.wasm` that restactd ships already
initialized (a Wizer snapshot taken after the engine and the SDK are set up) would skip it, if the hash seed is drawn after the
snapshot and not stored in it, and it would come here as a re-pin ([restactd#2852](https://github.com/restact/restactd/issues/2852)).

Lost: resetting an instance's memory between calls. The runner's globals and tables are not exported, so a reset could not
be shown complete, and a reused instance breaks per-instance `MINTED`. Lost: a spare for wasm verbs, which costs one
instance's memory per worker; an instantiation is under the 5 ms mark (ADR 0015).
