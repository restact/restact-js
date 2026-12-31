# 0007. Invocation trees

[Decision records](README.md) · [Verb logs](../../packages/core/README.md#verb-logs)

Status: Accepted, 2026-11-10. Amended 2026-11-30, for #315: a tree-wide log budget (Tree log budget, under Decision); the
amendment is Accepted, approved by Christopher Byrd, 2026-12-02.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: with `runsAsOwner` on, a frame may run as its
verb's owner. The consequence that a child runs as the tree's principal and that restact-js offers no `runs-as-owner`
holds only with the option off.

## Context

The core runs verbs for HTTP callers and for host code, such as a Medusa workflow calling a verb (#6). A verb
may compose others, and a server that permits it MUST enforce a declared call graph, attenuation, one shared
deadline per tree, bounds on depth and fan-out with cycle detection, and the function-to-action refusal
(§composition rules 1 to 5). A verb that ran and returns `verb-not-deployed`, or passes it up, is answered
`not-found` (§composition "Absent targets").

A verb chooses the codes it returns. The runner marks a code `minted` when the runner or the driver raised it,
or when an import handed that code and message to the verb in that invocation (ADR 0003). A parent verb
receives its child's refusal through the `compose` import and can return the same code, so without care a
verb could pass off a code it never earned (#19). §errors lets a server answer with a verb's own code, but a
code only the server attests is answered as `invalid-input` unless the server raised it in the same
invocation tree ("Codes only the server attests").

The pool runs a composed child in another worker through the async import bridge (ADR 0003). The in-process
driver has no async imports until JSPI (#15), so a child there has to run synchronously inside the parent's
import call. The runner gives one log sink per driver today, which cannot tell concurrent calls apart (#21).

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process`, runs a composed child in another child process through the same bridge, and it composes.

## Decision

Programmatic invocation:

- `core.invoke(route, input, { principal, onLog? })` returns `{ ok: true, output, contentType }` or
  `{ ok: false, status, code, detail }`. The route passes the same grammar check as an HTTP path, and the call
  goes through the same resolution, policy, limits and settlement, so `invoke` and HTTP refuse alike for one
  principal.
- The principal comes from the host, which is trusted: §authentication lets an application that starts an
  invocation itself name the principal it runs as, and makes it answer for that choice. The core validates,
  copies and freezes it as it does a provider's (ADR 0006). Naming principals this way does not by itself make
  the provider `configured`. Neither verbs nor callers can reach `invoke`.

Composed children:

- On the pool a child runs in another worker through the async `compose` import (ADR 0003).
- In process a child runs through the runner's `invokeSync` (#20), on the same thread inside the parent's
  import call. jco's generated `instantiate` returns synchronously when `instantiateCore` does, so calling
  `new WebAssembly.Instance` on the compiled modules needs no second `gen/` build. Nothing preempts it, so a
  tree can overrun by one native builtin call per running frame (ADR 0003). JSPI (#15) is the later async path.
- A child runs as the tree's principal, the same frozen copy its root was given: composition never changes the
  principal (§composition rule 2, §exec-identity), and restact-js offers no `runs-as-owner`. The child's
  `execute` policy is evaluated against that principal, and a refusal is `403` (`forbidden`), never the answer
  for an absent verb (§resolution).
- A child keeps its own memory limit and its own capability grants. Only the wall-clock deadline is shared.
- The core enforces the composition rules on both drivers: a declared edge (`403` `not-declared`), a function
  composing an action (`403` `forbidden-side-effect`), depth and cycles (`508` `composition-cycle`, rule 4),
  and one tree deadline. A child runs under the smaller of its own wall limit and the time left on the tree,
  and is refused `timeout` unstarted after the tree deadline (ADR 0003).
- Fan-out over the bound is answered `508` (`composition-cycle`) as well, as restactd answers it. Rule 4 and
  the §errors table give `508` only to depth and cycles, so this is a restact-js choice pending a spec
  question.
- Discovery advertises no `maxComputeUnits`: the runner's tick cap is a per-invocation cap, which rule 3
  allows only to a server that advertises none (§discovery).
- Composition is advertised only where the runner can end a running invocation at the tree deadline, which
  rule 3 requires of a server with a per-invocation cap: the Node pool, which terminates the worker. The
  in-process driver cannot preempt, so it does not advertise composition. A runner whose interrupt reads the
  clock (the restactd issue linked from #32) would let it, on runtimes where the clock advances during
  synchronous code; workerd's does not.
- Where composition is not advertised, `calls` is a declaration the server does not implement, so a deploy that
  carries it is refused `400` (`invalid-input`) naming `calls` (§deployment "Unrecognized parameters"), as
  restactd refuses any parameter it does not recognise. A deploy whose `requires` names `composition` is refused
  `501` (`unsupported-feature`), as restactd answers a required feature it does not advertise.

Settling outcomes:

Every frame's outcome is settled once, at its own boundary, before anyone sees it: at the response for the
root, and at the parent guest for a child. `settle` is one core function, used by the root path and by the
`compose` import. It:

1. maps runner codes to draft codes, `host-error` to `internal` among them. The full table, `script-error`
   included, is fixed with invocation (#31).
2. answers `verb-not-deployed` from a verb that ran as `not-found`, minted or not (§composition "Absent
   targets").
3. answers an unminted code that only the server attests (every code in the §errors table other than
   `forbidden`, `not-found`, `conflict` and `invalid-input`, and the unregistered codes restact-js uses for its
   own conditions) as a verb's own `invalid-input` is answered, without the header fields that code's
   condition carries (`WWW-Authenticate` for `unauthorized`, ADR 0006) and with a detail naming the code
   (§errors "Codes only the server attests"). #31 fixes the status.

`compose` throws only settled codes. A forged code therefore reaches the parent as `invalid-input`, and the
runner's set of handed codes marks only settled codes minted.

restact-js and restactd (ADR-0147) both meet §errors here, but they draw the line in different places.
restact-js counts a code as the server's only when it is minted: raised by the runner or driver in that
invocation, or handed to the verb by an import in that invocation with the same message. It keeps no record
of refusals across the tree. restactd answers `422` and keeps such a record (`TreeRefusals`), so it accepts a
reserved code raised anywhere in the tree. A verb that returns a code raised in another frame of its tree, or
a handed code with a changed message, keeps that code on restactd and settles to `invalid-input` on
restact-js.

Per-call logs:

- The runner's `invoke` takes an `onLog` per call (#21). The core binds the frame's route and depth, so the
  sink is `(entry, { route, depth })`.
- The `onLog` given to `core.invoke` replaces the core's `log` option for that whole tree.
- A line reaches the sink as a JSON string literal, so a verb cannot write a second line into the host's log,
  and no line ever enters a response.

Tree log budget (#315):

- One budget per invocation tree. The root frame opens it and every composed frame draws on it, so a wide or
  deep tree cannot send more than the budget however many frames it runs. Two trees never share one.
- An entry is any `log` or `stderr` line the runner hands the sink. It costs 1 line plus the UTF-8 byte length of
  `entry.line`. Defaults are 256 lines and 262144 bytes (256 KiB), set by `createCore({ maxTreeLogLines,
  maxTreeLogBytes })`; each is a positive safe integer or the core throws a `TypeError`.
- An entry is delivered only if it fits both totals. The first one that does not fit closes the budget, and it and
  every later entry in that tree are dropped, even a shorter one that would fit. That keeps the cut at one point
  in the log.
- When the root settles, if anything was dropped, the sink gets one last entry made by the core: stream
  `dropped`, the root's `{ route, depth: 0 }`, and `dropped: { lines, bytes }`. This happens before
  `core.invoke` or the response resolves. A late line after that is dropped, with no second marker. The core
  forwards only `log` and `stderr` entries from a runner, rebuilt field by field, so a verb cannot forge the
  marker. With no sink there is nothing to count.
- It is a count per tree because the core keeps no state between requests.
- The runner's cap of 64 lines of 4 KiB per frame, and the cut of a long line, are unchanged.

## Threat model

A verb controls its code, the input it gives each child, the codes it returns and its log lines. It spends CPU up to the
deadline, plus in process one native builtin call that runs past it. A forged reserved code settles to `invalid-input`
at its own boundary, so it cannot reach a parent or a client as a host condition. A child runs as the same principal as
its root, under its own `execute` policy, memory limit and grants, and never gets a fresh deadline; a call off the
declared graph is refused before it runs, and a function cannot reach an action. Log lines cannot break out of their
string or reach a caller. Host code names principals through `invoke` and is trusted; a verb or caller has no path to
it. A verb gains nothing beyond the caller's authority.

## Alternatives considered

- Rate buckets for logs, as restactd has (ADR-0100 D6: 200 lines/s per process, and 20 lines/s with a burst of 50
  per billing account): a process rate means nothing across Workers isolates, and the core keeps no state to
  hold a per-account one.
- A record of refusals across the whole tree, as restactd's `TreeRefusals`: more state, threaded through every
  `compose` call, to pass through codes a verb was not handed in its own invocation. Settling at each boundary
  answers those as `invalid-input` instead, which §errors permits.
- A `minted: false` marker on driver refusals: a change to the runner contract for a case one core call
  prevents.
- Passing a verb's unminted reserved codes through: a verb could answer `timeout`, `unavailable` or
  `unauthorized` and a client acting on the status alone would retry or re-authenticate on a forged
  condition; §errors forbids it for a code the server did not raise.
- A second jco build with synchronous instantiation: two transpiles and two sets of integrity hashes to keep
  (ADR 0002).
- In-process composition only through JSPI: no composition off Node until JSPI ships unflagged on the
  supported runtimes.
- `invoke` through a synthetic `Request`: the host would have to mint a credential its own provider accepts in
  order to name a principal.

## Consequences

- One tree gives the same result on both drivers; the tests for #32 run each case on both.
- In process, a tree can overrun its deadline by one native builtin call per running frame (ADR 0003).
  Composition rule 3 (§composition at restact/restact be1b753) allows that per-invocation cap only where the deadline
  terminates a running invocation (Open, above).
- A server-attested code a verb returns without having been handed it reads as `invalid-input` on restact-js
  and restactd alike; one raised elsewhere in its tree, or handed with another message, keeps its code on
  restactd only.
- `invoke` is a trusted entry point: any code holding the core can act as any principal. A host must not
  expose it to verbs or callers.
- ADR 0003's minted rule covers one invocation; settling at each boundary carries it across a tree.

Revisit when:

- JSPI ships (#15): in-process children can become async.
- The pinned runner's interrupt reads the clock: the in-process driver can then end a running invocation at the
  tree deadline and advertise composition where the clock advances.
- The spec question on fan-out's status is answered.
