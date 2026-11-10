# 0007. Invocation trees

Status: Accepted, 2026-11-10, approved by Chris.

## Context

The core runs verbs for HTTP callers and for host code, such as a Medusa workflow calling a verb (#6). A verb
may compose others, and a server that permits it MUST enforce a declared call graph, attenuation, one shared
deadline per tree, bounds on depth and fan-out with cycle detection, and the function-to-action refusal
(§composition l.996-1035). A verb that ran and returns `verb-not-deployed`, or passes it up, is answered
`not-found` (l.1037-1044).

A verb chooses the codes it returns. The runner marks a code `minted` when the runner or the driver raised it,
or when an import handed it to the verb in that invocation (ADR 0003). A parent verb receives its child's
refusal through the `compose` import and can return the same code, so without care a verb could pass off a
code it never earned (#19). The draft lets a server answer with a verb's own code except where it requires
another (§errors l.1447-1450).

The pool runs a composed child in another worker through the async import bridge (ADR 0003). The in-process
driver has no async imports until JSPI (#15), so a child there has to run synchronously inside the parent's
import call. The runner gives one log sink per driver today, which cannot tell concurrent calls apart (#21).

## Decision

Programmatic invocation:

- `core.invoke(route, input, { principal, onLog? })` returns `{ ok: true, output, contentType }` or
  `{ ok: false, status, code, detail }`. The route passes the same grammar check as an HTTP path, and the call
  goes through the same resolution, policy, limits and settlement, so `invoke` and HTTP refuse alike for one
  principal.
- The principal comes from the host, which is trusted. The core validates, copies and freezes it as it does a
  provider's (ADR 0006). Neither verbs nor callers can reach `invoke`.

Composed children:

- On the pool a child runs in another worker through the async `compose` import (ADR 0003).
- In process a child runs through the runner's `invokeSync` (#20), on the same thread inside the parent's
  import call. jco's generated `instantiate` returns synchronously when `instantiateCore` does, so calling
  `new WebAssembly.Instance` on the compiled modules needs no second `gen/` build. Nothing preempts it, so a
  tree can overrun by up to depth + 1 tick caps (ADR 0003). JSPI (#15) is the later async path.
- The core enforces the composition rules on both drivers: a declared edge (`403` `not-declared`), a
  function composing an action (`403` `forbidden-side-effect`), depth, fan-out and cycles (`508`), and one
  tree deadline. A child runs under the smaller of its own wall limit and the time left on the tree, and is
  refused `timeout` unstarted after the tree deadline (ADR 0003).
- Composition is advertised only where the runner and stores can run it (ADR 0005); elsewhere a deploy with a
  call graph is refused `501`.

Settling outcomes:

Every frame's outcome is settled once, at its own boundary, before anyone sees it: at the response for the
root, and at the parent guest for a child. `settle` is one core function, used by the root path and by the
`compose` import. It:

1. maps runner codes to draft codes, `host-error` to `internal` among them. The full table, `script-error`
   included, is fixed with invocation (#31).
2. answers `verb-not-deployed` from a verb that ran as `not-found`, minted or not (§composition l.1041-1043).
3. answers an unminted code from the §errors table (l.1414-1445), other than `forbidden`, `not-found`,
   `conflict` and `invalid-input`, as `invalid-input` naming the code. §errors lets a server answer with a
   verb's own code but does not require it (l.1449-1450), so this is a permitted choice. It matches
   restactd's ADR-0147, so a verb's errors read the same on both servers.

`compose` throws only settled codes. A forged code therefore reaches the parent as `invalid-input`, and the
runner's set of handed codes marks only settled codes minted. No record of refusals across the tree is kept;
restactd keeps one (`TreeRefusals`), and settling at each boundary gives the same answers without it.

Per-call logs:

- The runner's `invoke` takes an `onLog` per call (#21). The core binds the frame's route and depth, so the
  sink is `(entry, { route, depth })`.
- The `onLog` given to `core.invoke` replaces the core's `log` option for that whole tree.
- A line reaches the sink as a JSON string literal, so a verb cannot write a second line into the host's log,
  and no line ever enters a response.

## Threat model

A verb controls its code, the input it gives each child, the codes it returns and its log lines. It spends CPU
up to the deadline, or in process the tick cap. A forged reserved code settles to `invalid-input` at its own
boundary, so it cannot reach a parent or a client as a host condition. A child never gets a fresh deadline, a
call off the declared graph is refused before it runs, and a function cannot reach an action. Log lines cannot
break out of their string or reach a caller. Host code names principals through `invoke` and is trusted; a
verb or caller has no path to it. A verb gains nothing beyond the caller's authority.

## Alternatives considered

- A record of refusals across the whole tree, as restactd's `TreeRefusals`: more state, threaded through every
  `compose` call, for the answers settling at each boundary already gives.
- A `minted: false` marker on driver refusals: a change to the runner contract for a case one core call
  prevents.
- Passing a verb's unminted reserved codes through: a verb could answer `timeout`, `unavailable` or
  `unauthorized` and a client acting on the status alone would retry or re-authenticate on a forged
  condition.
- A second jco build with synchronous instantiation: two transpiles and two sets of integrity hashes to keep
  (ADR 0002).
- In-process composition only through JSPI: no composition off Node until JSPI ships unflagged on the
  supported runtimes.
- `invoke` through a synthetic `Request`: the host would have to mint a credential its own provider accepts in
  order to name a principal.

## Consequences

- One tree gives the same result on both drivers; the tests for #32 run each case on both.
- In process, a tree can overrun its deadline by up to depth + 1 tick caps (ADR 0003, stackumi/restact#98).
- A verb's reserved codes other than the four it may raise read as `invalid-input` on restact-js and restactd
  alike.
- `invoke` is a trusted entry point: any code holding the core can act as any principal. A host must not
  expose it to verbs or callers.
- ADR 0003 leaves minted codes across a tree to the core; this record settles them.

Revisit when:

- JSPI ships (#15): in-process children can become async.
- stackumi/restact#98 merges: the in-process compute bound.
- stackumi/restact#96 merges: the identity `invoke` takes may gain spec text.
