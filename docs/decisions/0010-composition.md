# 0010. Composition

[Decision records](README.md) · [Composition](../../packages/core/README.md#composition)

Status: Accepted, 2026-11-12, for #32 (task T5). Rulings N3 and N4: Nathan, 2026-11-12. Amended 2026-11-14 for
`capabilities.interfaces` in place of `grants` (#52, section 7), and 2026-11-15 for the order of splitting and
decoding `calls` (#139, section 1).

Amended by ADR 0025 (2026-11-25): section 6's synchronous compose import is no longer given to a script, so a compose call in process is the runner's `501` `unsupported-feature`; section 7's `interfaces` rule and the new `createCore({ grants })` ceiling decide whether `rest-act:plugin/compose` is listed and bound.

Amended by ADR 0022 (2026-11-25): section 3's tree deadline is never later than the request's.

Amended by ADR 0025 section 5 (2026-12-19, #729): section 7's `compose=allow` is `400` naming `compose` on a host that grants no compose, and an omitted flag still deploys there.

Amended 2026-11-29 for #15 (accepted by Nathan): sections 6 and 7 where the in-process driver has JSPI; composition stays
unadvertised in process. See the amendment before Tests.

Amended 2026-11-30 by ADR 0028: section 7 lists `rest-act:plugin/identity` while the `identity` option is configured.

Amended 2026-12-15 for #614 (Nathan Byrd): the pool on Deno and Bun advertises composition, so the Node-only ruling of
2026-11-10 in "Rulings in force", section 7's `composes: false` over child processes and the Runtimes section no longer
hold. See the amendment before Tests.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: with `runsAsOwner` on, `runs-as-owner` is
advertised and a composed child that runs as its owner switches to it (ADR 0038 section 6). The notes that
`runs-as-owner` is not advertised and that every frame runs as the tree's principal hold only with the option off.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: section 4's compose import serves a native parent,
whose `ctx.compose` calls go through the same checks, and section 5's record of a parent takes a child's retry hint. The
`Place` of section 3 carries the tree's write count.

Amended by [ADR 0023](0023-executor-family.md) (2026-12-13), for #586: section 4's full pool. When no executor can free
until a queued child starts, the scheduler refuses one queued child `unavailable` at once, and its parent receives it as
any refused composed call (section 5). A tree deeper than `maxWorkers` - 1 frames meets the same refusal. The pool's
last free executor goes to a queued child of a tree that holds one before any root (ADR 0023 ruling 35).

Amendment by [ADR 0043](0043-lent-reach.md) (2026-12-15), for #634, accepted by Nathan Byrd 2026-12-15: section 4's
compose import passes the owner the calling verb's record pinned for the admitting edge, and a child below a switch that
belongs to neither the lender nor that owner is refused `unavailable` before it runs.

Amended by [ADR 0045](0045-failure-detail.md) (2026-12-22), for #704: section 5 hands a parent a child's code and the
fixed text for a `trap`, a `script-error` or the runner's `invalid-verb-response`, and only the root adds `restact_failure`.

## Context

ADR 0003 gives the drivers, the tree deadline and the pool's worker bound. ADR 0005 gives the stores and their `sync`
flag. ADR 0007 gives the tree's principal, per-frame settlement and per-call logs. ADR 0009 gives resolution, authority,
limits, the runner-code table and the shared route parser. This record fixes what those left to #32: the `calls`
declaration, the order of a composed call's checks, the tree's numbers, the pool path, what a parent sees, the
in-process path and the feature condition.

Rulings in force: composition is advertised only on the Node pool; where it is not, a deploy carrying `calls` is `400`
naming `calls` and one whose `requires` names `composition` is `501` (Chris, 2026-11-10, ADRs 0005 and 0007). Fan-out
over the bound is `508` `composition-cycle` (Chris, 2026-11-10, restact/restact#114). Verbs bind implicitly (Nathan,
2026-11-10). The pinned runner does not end a pure loop in process at the deadline (restactd#1308, re-pin #17), and a
native builtin can hold the thread past it even after that (restactd#1349), so in-process composition stays
unadvertised here.

Line numbers are to `draft-byrd-restact-protocol-00.md` at restact/restact 9a6a28b. restactd references are to
`host/src/wasm_exec.rs` (`compose_invoke_inner`, `invoke_core`) and `host/src/management.rs` at 576b9cd1. A verb, an
object value and a request are untrusted; host code is trusted.

## Decision

### 1. Declared edges

- `calls` is a recognised parameter of `POST /act/modules` only where `composition` is advertised (section 7). Elsewhere
  it stays an unrecognised parameter, `400` naming it (l.973-979).
- The raw value is split on `,`, then each entry is form-decoded once, as `verb` is, so a `,` inside a route is written
  `%2C` (§deployment "The `calls` parameter" at restact/restact ea71135). An empty value declares no edge. Each entry
  must be a concrete route: the parse `core.invoke` already uses (`parseRoute`: a leading `/` dropped, `a/:x` normalized
  to `a:x`, a verb name per l.521 and not reserved, no empty, `.`, `..` or `@`-prefixed segment), and in addition no `{`
  or `}` anywhere in the object path, the literal `{id}` included, since a concrete name never holds an unescaped brace
  (l.542-543), and no `*`, the `compose-patterns` form this server does not advertise (l.1184-1191). Entries are never
  trimmed or decoded again. Any entry that fails, an empty one included (`a:v,,b:w`, a trailing comma), refuses the
  deploy `400` `invalid-input` naming `calls`, deploying nothing (l.973-976). More than 256 entries is refused the same
  way: restactd's `MAX_DECLARED_CALLS`, and restact/restact#87 proposes the MAY. Entries equal after normalization are
  merged.
- Each edge gets its kind when the verb is deployed (l.946, l.1219-1221). Every edge of a function is `function`. An
  edge of an action takes the kind of the definition its route resolves to at deploy (ADR 0009 section 1, over every
  page of `verbs.list`), and `action` when none resolves. A function with an edge that resolves to a deployed action is
  refused `400` `invalid-call-graph` naming `calls`, deploying nothing (the SHOULD of l.1223-1225). A store failure is
  `503`. These run after every other `400`, `415` and `501` of the deploy and before the write (ruling N3), and not
  at all for source over the cap, which the write refuses `413`. The definition being deployed resolves with its new
  kind, so an edge to its own definition is judged by what is being written, not by the stored record.
- The edges are stored in the declarations as `callGraph: [{ "verb": "<route>", "kind": "function" | "action" }]`,
  sorted by `verb`, the companion schema's `callEdge` shape. Discovery and `meta` already serve the declarations, so
  the graph is inspectable (l.951, l.1182-1184, l.1803). The member is absent when no edge is declared. A replacement of
  the code alone keeps it and a redeploy re-declares it, as with `requiresFeatures` (l.993-994).
- At run time a call is admitted only when its target, parsed by the same function, equals the `verb` of one of the
  running definition's edges. Anything else is `403` `not-declared` before any store read (l.1182-1183, l.1672). A
  target that fails the parse, unescaped braces included (the #31 follow-up), can never equal an edge, so it is
  `not-declared` as well: the declared graph is checked first (l.1231-1232). A target is never percent-decoded
  (l.539-540), so `a%2Fb:v` names the object `a%2Fb`. A stored `callGraph` of the wrong shape counts as no edges, and
  an edge kind other than `action` counts as `function`.

### 2. A child call's authority and the order of its checks

The child runs as the tree's principal, the frozen copy its root was given (ADR 0007, l.1192-1201, l.1477-1481). The
compose import checks a call in restactd's order, and each refusal is a fixed sentence that never echoes the target:

1. Not a declared edge: `403` `not-declared` (section 1).
2. The frame's 17th admitted call: `508` `composition-cycle` (section 3).
3. Input over 12 MiB: `413` `payload-too-large`, as restactd refuses an oversize import argument. The child's input
   never reaches the runner, whose own `payload-too-large` settles to `500` at a root (ADR 0009 section 5).
4. Resolution of the target (ADR 0009 section 1): none is `404` `not-found`, never `verb-not-deployed`, which is not
   advertised (l.1229-1236); a store failure is `503` `unavailable`.
5. The child is an action and the parent is a function or the edge's kind is not `action`: `403`
   `forbidden-side-effect`, and the child never runs (l.684-687, l.1219-1222).
6. `execute` on the child's definition for the tree's principal: `401` `unauthorized` for the anonymous principal,
   `403` `forbidden` otherwise, never the absent answer (l.767-769, l.1298-1302); an unparseable stored policy is
   `503`.
7. A `requiresFeatures` token not advertised: `501` `unsupported-feature` (l.995-996).
8. The target's route already on the ancestor chain, or a child depth of 8: `508` `composition-cycle` (section 3).
9. No time left on the tree: `504` `timeout`, unstarted. Source that is not UTF-8: `500` `internal`.
10. Run the child (section 4).

Each of these is a refusal the server raises in the tree (l.1714-1715), so its code reaches the parent as itself.

### 3. Tree limits

- Deadline. The tree's deadline is the root's wall limit (ADR 0009 section 4: `wall_ms` clamped to 30 s, else 2 s),
  counted from the root's runner call. The import receives `remainingMs`, the time left on the parent's own deadline,
  which is never later than the tree's. The core takes `performance.now() + remainingMs` at entry, refuses at zero
  after its store reads (check 9), and measures what is left again just before the runner call, so the child runs
  under the smaller of its own wall limit and what is left at that moment (ADR 0003, l.1202-1207). No frame outlives the tree.
  Amended by ADR 0022 (2026-11-25): a root's tree deadline is the earlier of its wall limit and the request deadline,
  not the wall limit alone, and the core clamps a child's end to the request deadline.
- Depth: 8 frames, at depths 0 to 7. A call that would run at depth 8 is refused (l.1217-1218, l.1668). restactd's
  `MAX_DEPTH` is 8, and `OPT/COMP-05` deploys a chain of nine.
- Fan-out: 16 admitted calls per frame invocation, successes and refusals alike, counted after the declared check, as
  restactd counts. An undeclared call costs no store read and is not counted. restactd's `MAX_FANOUT` is 16, and
  `OPT/COMP-06` fans out 40.
- Cycle: the target's normalized route equals one on the parent's ancestor chain, root to parent. The root's route is
  the one it was invoked by: HTTP's decoded route, or `core.invoke`'s undecoded one. Two concrete objects that resolve
  to one `{id}` definition are not a cycle, as on restactd; depth bounds that recursion.
- The three numbers are constants in the core, with no `createCore` option (ADR 0009 section 4). Discovery advertises
  none of them: the draft defines no member for depth or fan-out (l.1822-1830). The core README states them.
- A tree runs one invocation at a time under one deadline, which the pool enforces by terminating workers, and
  discovery has no `maxComputeUnits`. Those are rule 3's conditions for keeping the runner's per-invocation tick cap
  (l.1208-1216).

### 4. The pool path

- Every invocation the core starts carries `imports: { compose: { invoke } }`, a closure over its frame (route, depth,
  ancestor routes, kind, edges, fan-out count, principal, log sink and the record of section 5). On the pool the
  function is async. The pool bridges the guest's call to the main thread, where the core reads its stores and calls
  `runner.invoke` on the same pool for the child, with the child's own frame and closure. The parent's worker blocks in
  `Atomics.wait`; the main thread stays free (ADR 0003).
- A tree holds at most 8 frames, so 8 workers: 7 blocked and 1 running. The default `maxWorkers` of 9 fits one deepest
  tree. ADR 0003 and the runner README say "depth + 1"; with depth counted as restactd counts it, that is 8 frames plus
  one spare, and the README wording is corrected.
- A full pool: the child's job queues under its own deadline. With no worker freed in time it ends `timeout`, and the
  tree with it; with `maxQueue` already waiting it is `unavailable`. Every job has its own timer, so nothing hangs.
  Concurrent deep trees can starve one another into timeouts; the README tells hosts to size `maxWorkers` at about 8
  per concurrent tree.
- The child's deadline is at or before the tree's, and its job's timer terminates its worker at it, giving `timeout`.
  The parent's own timer ends the parent at its deadline, and a late import reply is dropped (ADR 0003). Every frame
  still running at the tree's deadline is therefore terminated, which is rule 3's condition (l.1210-1212).

### 5. Settlement through the tree

- The parent sees the child's output bytes, or a refusal `{ code, message }`: the child's outcome settled at the
  child's boundary (ADR 0007, ADR 0009 section 5), or a refusal of section 2.
- Every refusal the compose import throws is recorded in the parent's frame as `(code, message)` to
  `{ status, code, detail }`. At the frame's boundary, an outcome with `minted: true` whose pair is in the record is
  answered with the recorded entry. Any other outcome goes through `settle` unchanged, including its row that answers
  any other minted code `500` `internal`. The record is per frame; nothing is kept across the tree (ADR 0007).
- A settled child outcome keeps the status `settle` gave it: a child's own `out-of-stock` is `422 out-of-stock`, its
  `conflict` `409`, its `trap` `500`, its `host-error` `500 internal` with the fixed detail. A child's forged `timeout`
  is settled at its boundary to `422 invalid-input` with a detail naming `timeout` before the parent sees it, so the
  parent's minted copy is `invalid-input` too, and no frame can turn it back into `504` (#19, l.1712-1722).
- A verb that returns a handed code with another message gets `minted: false` from the runner and is settled as its
  own (ADR 0007).
- The root answers its own outcome by these rules. An `unauthorized` answer, which only a child refusing the anonymous
  principal can produce, carries the provider's challenge as `refuseAnon` gives it. `core.invoke` returns the same
  status and code. A parent that catches a refusal and returns output answers `200`.
- Per-call logs: the child's sink is bound to `{ route: logSafe(target route), depth: parent depth + 1 }`, and
  `core.invoke`'s `onLog` replaces `log` for every frame of its tree (ADR 0007, ADR 0009 section 3).

Since 2026-12-23 a site check judges a child's result before its parent sees it ([ADR 0049](0049-site-checks.md)).

### 6. The in-process path

- Composition is not advertised (the ruling). `calls` is `400` and `requires=composition` is `501` through the code
  paths T4 left: `calls` is not a recognised parameter, and `requires` is checked against the advertised features.
- The core still supplies the compose import, synchronous here. An undeclared target is `403` `not-declared`, the
  pool's answer, which `OPT/JS-COMPOSE-DENY` expects under `source-languages`. A declared edge can exist only in a
  record written where composition was advertised, such as a store shared with a pool host, and is `501`
  `unsupported-feature`. The import never returns a promise. An async store changes nothing here.
- The seam that stays: the runner's `preempts` flag (section 7), the in-process runner's `invokeSync` and ADR 0005's
  `sync` flags, none of which T5 uses for a child.
- In-process composition can be advertised once all of these hold:
  1. The pinned runner ends a running invocation at the deadline in process: a re-pin (#17) that carries restactd#1308,
     with restactd#1349 and restactd#906 fixed, so string, BigInt and array builtins reach the interrupt handler.
  2. The clock advances during synchronous code: Node without worker threads, Deno and Bun. workerd's clock is frozen,
     so workerd needs a ruling on whether its per-request CPU limit meets rule 3 (Chris's comment on #32), or a Dynamic
     Workers driver that terminates at the deadline.
  3. The VerbStore and the ObjectStore are `sync` (ADR 0005).
  4. A record for the synchronous import: resolution on `sync` store values, the child through `invokeSync`, and the
     peak of (depth + 1) times the 24 MiB heap on one thread (ADR 0003).

  The in-process driver then sets `preempts: true`, and section 7's condition gains an in-process branch.

### 7. Discovery and features

- `composition` is advertised when `runner.asyncImports === true && runner.preempts === true && runner.composes !== false`.
  `createPool` sets `preempts: true`, and `composes: false` over child processes (Deno and Bun); `createRunner` sets `preempts: false`. A host's own runner without the field gets no composition.
  `asyncImports` alone would admit a JSPI driver (#15), which cannot end a running invocation (ADR 0005).
- With it: `calls` is recognised, `requires=composition` deploys, and each verb with edges shows `callGraph`.
- Still not advertised: `compose-patterns`, `verb-not-deployed`, `runs-as-owner`. No depth or fan-out member is added
  to `defaultCapabilities` or a verb's `capabilities`.
- `compose=deny` is accepted on every driver (ruling N4). It withholds the compose import: every compose call the verb
  makes is `403` `forbidden`, checked before the declared edge. The values are `allow` and `deny`; any other is `400`
  naming `compose`. `allow` is the default and stores nothing, and redeploying with it lifts a stored `deny`. The
  withheld grant is stored in the declarations as `grants: { "compose": "deny" }`, and a verb with every grant stores no
  `grants` member. Any stored `grants.compose` withholds the grant, and so does a `grants` that is not an object; an
  object without `compose` grants it. A record written around the deploy fails closed. Discovery and `meta` never show
  `grants`; they show the grant through `capabilities.interfaces` (below), and one predicate on the stored record
  decides both the withholding and the listing (#52).
- Where `composition` is not advertised, on any runner, the compose import is synchronous and runs no child: `403`
  for a withheld grant or an undeclared target, `501` for a declared edge (section 6).
- Every verb's descriptor, its discovery entry and its `meta`, carries `capabilities.interfaces` (§discovery at
  restact/restact 254f20b). For a verb in a source-only language the list is the server's record of what the script
  is granted, enforced at the host boundary, not the runtime component's imports (§languages). The core computes it
  when it answers, from the stored record and its own features, and it replaces any stored `interfaces`; the stored
  limits stay beside it. It lists, sorted, the unversioned interface ids of `registries/capability-interfaces.md`:
  - `rest-act:plugin/host`, always;
  - `rest-act:plugin/identity` while the `identity` option is configured (ADR 0028 section 2);
  - `rest-act:plugin/compose` while `composition` is advertised and the grant is not withheld;
  - `rest-act:plugin/request` and `rest-act:plugin/response` for an HTTP verb while `verb-http-handler` is advertised
    (ADR 0011 section 10).

  Where `composition` is not advertised no compose call can run a child, so the core grants compose to no verb and
  lists it for none; the same record served by a pool core lists it. The core supplies nothing else: `event` and `llm`,
  and `identity` without the `identity` option, are the runner's stand-ins, which refuse every call, and `types` has no
  functions, so none is listed, as restactd lists no `types` for a script verb (`verb_descriptor_json_inner` in
  `host/src/discovery.rs` at 2bfea3d7). No `world` is emitted, and `defaultCapabilities` gains no `interfaces`; every
  member of a `capabilities` object is optional (§discovery).

### 8. Where the changes land

- `@restact/runner`: a `readonly preempts` on both drivers, their types and the README; the README's pool sizing text.
- `@restact/core`: the structural `VerbRunner` type gains optional `asyncImports` and `preempts`; the concrete-route parse
  (no `{` or `}`) shared by `core.invoke`, `calls` entries and the compose target; the deploy's `calls` handling and
  edge kinds; the frame, the compose import and the boundary lookup in `invoke.ts`; the feature condition in `core.ts`;
  the README's composition section.

## Threat model

| Attacker controls   | Gains                                                                                                     | Why it stays within the caller's authority                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb, as deployer | its `calls`, its kind, and so which routes it may name                                                    | edges limit only what may be named; each call is resolved and authorized as if the caller made it                                                                         |
| a verb's code       | targets and inputs for up to 16 calls per frame, the codes it returns, CPU and workers under one deadline | every child runs as the same principal under its own `execute` policy; a function never reaches an action; T5 supplies no import that carries authority besides `compose` |
| a child verb        | its output and codes, as seen by its parent                                                               | its codes are settled at its boundary, so a forgery reaches the parent as `invalid-input`                                                                                 |
| a request           | the root route, its input and its credential                                                              | the principal comes from the provider; depth, fan-out and the deadline are the server's                                                                                   |
| host code (trusted) | names principals through `core.invoke`                                                                    | by design (ADR 0007)                                                                                                                                                      |

A verb running for alice can do, through its edges, exactly what alice could do by invoking those verbs herself: the
confused-deputy bound of l.1883-1885, and declared edges make it inspectable before she calls. A tree's shape is
bounded by 16 per frame and depth 8, and its cost by one deadline of at most 30 s on one processor; at about 5 ms per
instantiation, that is a few thousand invocations and two store reads each. Per-tenant quotas (l.1871-1875) are the
host's. A tree holds up to 8 workers, so many concurrent trees can starve the pool into `504` or `503`: availability,
not authority. A deployer learns at deploy whether a route resolves to a function, through the edge kind or the `400`;
restactd discloses the same, and any authenticated deployer could find it by composing the route. A guest-chosen
target never reaches a log unencoded (`logSafe`) and never appears in a refusal's detail.

`capabilities.interfaces` (section 7) comes from the stored record and the core's features. A verb's code never
reaches it, and no deploy parameter adds an interface: `compose` only withholds, and `http=true` adds the two
interfaces every HTTP verb has. A stored `interfaces` is replaced, and the predicate that lists compose is the one that
refuses it, so the list never shows a grant the core does not honour, nor hides one it does. It is shown to whoever
may see the verb, and says nothing about the caller.

## Runtimes

The Node pool advertises composition. The pool on Deno and Bun, whose slots are child processes (ADR 0023 section 7),
reports `composes: false` and does not advertise it; advertising it there is a maintainer ruling, tracked as
[#614](https://github.com/restact/restact-js/issues/614). The in-process driver on any runtime and workerd do not
either.
Each answers a compose call `403` or `501` as in section 6. No Dynamic Workers driver exists; one would need `preempts`. Node runs
the full suite; Deno, Bun and workerd run a smoke.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process` on Node on Linux, sets `preempts: true` and `composes: true`, so it advertises composition.
The pool on Deno and Bun does too (Amendment, 2026-12-15).

## Alternatives considered

- An edge's kind resolved at every read, as restactd does: the kind drifts after the declaration, so rule 5's
  "declared as an action call" binds nothing for an action, and `meta` and the deploy's answer each need another
  store read. It lost to recording the kind at deploy (N3).
- A kind marker in the `calls` grammar: the draft gives `calls` no grammar, and restactd's conformance deploys an
  action calling an action with no marker (`OPT/COMP-01`). It is a spec question instead (below).
- A fixed status per code in `settle` for minted codes the compose import hands: a second table to keep in step with
  every refusal, and an unknown minted code would no longer fail closed to `500`.
- A record of refusals across the tree (restactd's `TreeRefusals`): ADR 0007.
- Depth and cycle checked before resolution: one store read cheaper per refused call, but a cyclic call the caller may
  not execute would be `508` here and `403` on restactd.
- A cycle by resolved definition: it refuses recursion over distinct objects (`a/1:walk` to `a/2:walk`), which
  restactd admits.
- The compose import only where composition is advertised: in process a verb calling `compose` would get `501` from
  the runner, and `OPT/JS-COMPOSE-DENY` would fail. The import costs one closure per call.
- `asyncImports` as the feature condition: it admits JSPI without preemption.
- `invalid-input` for an oversize compose input: restactd answers an oversize import argument `payload-too-large`.
- Refusing a child at once when no worker is free: it refuses trees that would finish once a worker frees, against
  ADR 0003's queue under the deadline.
- Advertising depth and fan-out in `service`: no registered member, so no client could rely on it.
- `grants` beside `interfaces` (#52): two members saying one thing, and the companion schema's `verb` object is
  `additionalProperties: false` with no `grants` (`$defs.verb` in restactd `openapi/x-restact-extension.schema.json`
  at 2bfea3d7). Nothing is deployed, so no member is kept for compatibility.
- `interfaces` stored at deploy: it would freeze the deploying core's features into a record that a pool core and an
  in-process core can share, and records written by `PUT …:verb/code` or around the deploy would carry none.
- `compose` listed wherever the grant is not withheld, as restactd lists it for a script verb (restactd always
  advertises `composition`): on an in-process core it names an interface through which no call can run a child. The
  cost of the chosen rule is that a `compose=deny` does not show there, where every compose call is refused anyway.
- `world`, which restactd derives for a script verb: no component targets the world a server would name for a script,
  `interfaces` already carries the grant, and in the companion schema `world: "plugin"` forbids a `callGraph`, which a
  pool-written record served in process would then contradict.

## Consequences

- On the pool, `OPT/COMP-01` to `OPT/COMP-06` can pass once T6 ports the `conf:*` fixtures to JavaScript (the wasm demo
  waits on #27).
- In process there is no composition in v1 on any store, which is wider than plan Q4's "Workers on KV or D1". The core
  README states it.
- An action whose `function` edge's target is later redeployed as an action is refused `403` on that call until the
  action is redeployed (N3).
- `core.invoke` now refuses a route with an unescaped brace `400`, as compose does; ADR 0009 said they share a parser.
- ADR 0007's fan-out question is answered (restact/restact#114). Its "one tree gives the same result on both drivers"
  becomes the pool and a stub driver, since in process does not compose. ADR 0009's "any other minted code" row holds,
  behind the per-frame record.
- Every invocation carries a compose import, in process too, so ADR 0009's "T4 passes the runner no imports" and its
  test "the runner call carries no imports" now read "only a compose import".

Revisit when the conditions of section 6 hold, when `compose-patterns`, `verb-not-deployed` or `runs-as-owner` are
taken up, or when the spec answers the question below.

## Rulings

- N3 (Nathan, 2026-11-12). An edge's kind is recorded at deploy and enforced at run time (section 1). restactd
  resolves it at every read and enforces only that a function never calls an action. They differ only when an
  action's callee changes from function to action: restact-js refuses that call `403` until the action is redeployed,
  and restactd runs it. This is the reading of l.1219-1221 that makes "declared as an action call" bind.
- N4 (Nathan, 2026-11-12). `compose=deny`, the reference profile's grant flag (l.954), is accepted (section 7), so a
  deploy URL that declares a withheld grant on restactd declares it here too (l.950). Both values are accepted:
  superseded by the draft at restact/restact a75f4b4, Nathan, 2026-11-12.

Spec question, filed as restact/restact#128: the reference profile names `calls` (l.953) but gives no grammar, and
rule 5 requires a call to an action to be "declared as an action call" (l.1220-1221), which a list of routes cannot say.
restactd reads `calls` as a comma-separated list of routes and resolves each edge's kind at read time. Proposed text:
"`calls` is a comma-separated list of the concrete routes the verb may compose, in the form a composed call names
them; an empty value declares none. A server records each edge's kind when the verb is deployed: every edge of a
function is a function call, and an edge of an action is an action call unless its route resolves to a function at
that time."

## Amendment, 2026-11-29 (#15)

Accepted by Nathan 2026-11-29 for #15, under Nathan's rulings D11 (option a) and D12 on
[#15](https://github.com/restact/restact-js/issues/15). It takes effect with the pull request that makes
`createRunner` report `asyncImports: true` (PR-11 of the gap plan). ADR 0003's amendment of the same date holds the
runner side.

Section 6, the in-process path:

- Where the engine has JSPI, the in-process driver reports `asyncImports: true` and keeps `preempts: false` (ADR 0003,
  amendment of 2026-11-29). Composition stays unadvertised in process on every runtime and store, with JSPI or
  without. §composition rule 3 accepts a per-invocation cap only from a server that terminates a running invocation at
  the tree deadline, and ADR 0023's Runtimes table rules that the in-process driver does not stop runaway code. A
  suspending import does not change that: between two imports a verb runs on the thread until it returns, traps or
  makes its next import call.
- A deploy carrying `calls` stays `400` naming `calls`, and `requires=composition` stays `501`. A compose call stays
  as ADR 0025 left it: a script gets no compose import and its call is the runner's `501` `unsupported-feature`, and a
  component's compose binding is `stub`, which answers without a promise. `hostGrants` gives compose `unadvertised`
  because `preempts` is false, so no core source changes for this section.
- The list of conditions is read as follows. Conditions 3 and 4 describe a synchronous route: `sync` stores, the child
  through `invokeSync`, and a record for the synchronous import. With JSPI a child could run through `runOnAsync` on an
  instance of its own over any store, so those two no longer name what blocks composition. Conditions 1 and 2 stand
  and are not met. Advertising composition in process needs the in-process row of ADR 0023's Runtimes table to say
  the driver stops runaway code. That is a change to ADR 0023 and a maintainer's ruling, and no amendment here makes
  it. Until then the in-process driver serves trusted verbs (ADR 0019) and does not compose.
- In JSPI mode `invokeSync` is refused (ADR 0003, amendment of 2026-11-29). The core never calls it, so the seam that
  stays is `preempts`, ADR 0005's `sync` flags, and `invokeSync` on the synchronous build.

Section 7, discovery and features:

- The condition `runner.asyncImports === true && runner.preempts === true` is unchanged. Its second sentence already
  keeps a JSPI driver out.
- In process in JSPI mode the object tokens follow ADR 0025's `asyncImports` rows, on any store. `composition` is not
  listed, and `capabilities.interfaces` lists `rest-act:plugin/object` where it is bound and never
  `rest-act:plugin/compose`.

Runtimes. Composition is served by the drivers that end a tree at its deadline, per ADR 0023's Runtimes table as its
slices land: the pool on Node (shipped), the pool on Deno and Bun (#263), the process executor (ADR 0024, #247) and
Dynamic Workers on hosted Cloudflare (ADR 0026, ruling 25 of ADR 0023, #314). The in-process driver composes on no
runtime.

Tests, added to the list below:

- in process with `asyncImports: true` (a JSPI engine such as Node 24): discovery has no `composition`; `calls` is
  `400` and `requires=composition` is `501`; a script's compose call is `501` `unsupported-feature` and no child
  runs; `capabilities.interfaces` has no compose.
- runner: `createRunner().preempts` is `false` in both modes.

What it waits for: ADR 0023 PR B (the `Runner` type in `runner.ts`, `stubs.ts`, `dispatch.ts`) and #314 W3
(restact/restact-js#343) to merge; agreement with the #314 session on any change to `Call`, `runOnAsync` or the
import adapter, since its later slices build on them; and a ruling on question Q15-1 of ADR 0003's amendment (wasm
verbs).

## Amendment, 2026-12-15 (#614)

Ruled by Nathan Byrd on 2026-12-15 on [#614](https://github.com/restact/restact-js/issues/614): the pool on Deno and Bun
advertises composition. Composition is core to the system, so a supported runtime does not answer `501` to it. This
replaces the first clause of "Rulings in force" (composition advertised only on the Node pool; Chris Byrd, 2026-11-10).
The rest of that paragraph stands: where composition is not advertised, `calls` is `400` and `requires=composition` is
`501`; fan-out over the bound is `508`; verbs bind implicitly.

- Section 7: the condition is unchanged. `createPool` reports `composes: true` on every runtime, so `createCore` lists
  `composition` on Deno and Bun as on Node. `VerbRunner.composes` stays for a host's own runner, where only `false` acts.
  The in-process driver and workerd still advertise none.
- Runtimes: the pool on Node, Deno and Bun composes. Deno and Bun run the composition cells of the conformance suite in
  CI under Deno 2.9.7 and Bun 1.4.4 (ADR 0008, amendment of 2026-12-15); the pool's smokes check a parent that composes a
  leaf.
- The cost is memory. A slot there is a whole process, 54 to 70 MB idle and 140 to 380 MB once used (ADR 0023 section 7).
  The deepest tree, 8 frames, holds 8 slots, so one such tree holds about 1.1 to 3.0 GB; the default `maxWorkers` of 9 fits
  it with one slot over. A chain of 9 frames answers `508`, so no tree needs more. The figure of 9 slots on #614 is the
  `depth + 1` of ADR 0023 section 7, which counts the slot the next child waits for; the measurement of 2026-12-15 held
  8 slots at depth 8. The runner README carries the sizing next to `maxWorkers`.

## Tests

Each line is one rule and its draft line. "stub" drives `core.fetch` or `core.invoke` with a stub runner
`{ invoke, asyncImports, preempts }` whose `invoke` interprets a small command language from the verb's source
(return output, return a code, call a route through `opts.imports.compose.invoke` and return or catch its result,
loop until the deadline) and marks a code `minted` exactly as the runner does: raised by itself, or a pair handed to
it in that call. It records each call's arguments. "pool" uses the real `js_runner.wasm` through `createPool`, with
JavaScript verbs calling `compose(route, input)` and the helpers in `packages/runner/test/invoke-helpers.ts`. "in
process" uses `createRunner`. The issue's named tests are marked #32, the forging child #19.

Declared edges:

- stub: `calls=b:v,/a/:w,b:v` stores `callGraph` `[{a:w}, {b:v}]` sorted and merged, each with its kind; discovery and
  `meta` show it; a deploy without `calls`, or with `calls=`, has no `callGraph` (l.946, l.951, l.1803).
- stub: each of `a`, `a:B`, `a:get`, `a/{id}:v`, `a/%7B:v` after form decoding, `a/./b:v`, `@x:v`, `a//b:v`, `*:v`,
  `a/*:v`, `a:v,,b:w` and `a:v,` is `400` naming `calls`, and nothing is stored (l.539-543, l.973-976, l.1184-1191).
- stub: 256 entries deploy; 257 are `400` naming `calls` (restact/restact#87).
- stub: an action's edge to a deployed function is `function`, to a deployed action `action`, to nothing `action`; a
  function's edges are `function` (l.946, l.1219-1221).
- stub: a function with an edge to a deployed action is `400` `invalid-call-graph` naming `calls`, nothing stored
  (l.1223-1225); a store failure there is `503`.
- stub: `PUT …:v/code` keeps `callGraph`; a redeploy without `calls` removes it (l.993-994).
- stub: a call to an undeclared route is `403` `not-declared`, with no store read and no child run (l.1182-1183,
  l.1672).
- stub: a record written straight to the store with an edge `a/{id}:v`, calling `a/{id}:v`, is `403` `not-declared`:
  the target's parse refuses the brace (l.542-543).
- stub: an edge `a%2Fb:v` runs the definition for the object named `a%2Fb`, never `a/b` (l.539-540).
- stub: `core.invoke("a/{id}:v")` is `400`.

Authority:

- stub: a child with `execute: "sub:alice"`: alice's tree runs it; bob's parent, returning the refusal, answers `403`
  `forbidden`; the anonymous caller's answers `401` `unauthorized` with `WWW-Authenticate` (l.1192-1201, l.1298-1302).
- stub: a function composing an action is `403` `forbidden-side-effect` and the child never runs (l.684-687,
  l.1219-1222); an action composing an action or a function runs.
- stub: action root, function child, action grandchild: the grandchild is `403` `forbidden-side-effect`.
- stub: an action with a `function` edge whose target is redeployed as an action is `403` `forbidden-side-effect`
  (N3, l.1219-1221).
- stub: a child requiring an unadvertised token is `501` to a principal with `execute`, `403` to one without
  (l.995-996).
- stub: an unresolved child is `404` `not-found`, never `verb-not-deployed` (l.1229-1236); a throwing `list` or `get`,
  and an unparseable child policy, are `503`.
- stub, #19: a child returning unminted `timeout`, `unauthorized` or `composition-cycle`: the parent's refusal is
  `invalid-input` with a detail naming the code; the parent returning it unchanged answers `422` `invalid-input`, with
  no `WWW-Authenticate` or `Retry-After`, never `504` or `401` (l.1704-1722).
- pool, #19: a child that throws `forge("timeout", "x")` under a parent `return compose('c', '')` answers `422`
  `invalid-input`.
- stub: a parent returning a handed code with a changed message is settled as its own: `not-declared` becomes `422`
  `invalid-input` naming it.
- stub: a child's own `out-of-stock` passed up unchanged is `422` `out-of-stock`; its `conflict` is `409`
  (l.1723-1725).

Tree limits:

- stub: a chain of 8 frames runs; a chain of 9 is `508` `composition-cycle` (l.1217-1218, `OPT/COMP-05`).
- stub: `a:v` calling itself, and `a:v` to `b:v` to `a:v`, are `508`; `a/1:w` to `a/2:w` on one `a/{id}:w` runs.
- stub: 16 calls from one frame run; the 17th is `508`; two children making 16 each run (restact#114,
  `OPT/COMP-06`).
- stub: 20 undeclared calls followed by 16 declared ones run the 16.
- stub: the child's `deadlineMs` is the smaller of its wall limit and `remainingMs` less the time the store reads took;
  with nothing left after the reads the child is `504` `timeout` and the runner is not called (l.1202-1207).
- stub: a compose input of 12 MiB + 1 is `413` `payload-too-large`, and the child is not run.
- pool: a parent with `wall_ms=2000` calling a child `while (true) {}` answers `504` `timeout` within 2 s plus a
  margin, and the pool keeps serving (l.1202-1212, `OPT/COMP-04`).
- stub: discovery carries no depth or fan-out member and no `maxComputeUnits` (l.1822-1830).

Pool path:

- pool: a chain of 8 frames completes on the default pool (`size` 2, `maxWorkers` 9). Amended 2026-12-30
  ([#1094](https://github.com/restact/restact-js/issues/1094)): the default `size` is 4.
- pool: with `maxWorkers: 2`, a 3-frame chain ends `504` at the tree deadline, without hanging (ADR 0003).
- pool: a child refused `unavailable` by a full queue, passed up, answers `503`.
- pool: two concurrent trees log to their own calls' sinks with the right route and depth.
- stub: the runner call carries only a compose import, on both drivers; it returns a promise when `composition` is
  advertised and never when it is not.

Settlement:

- stub: each refusal of section 2, passed up unchanged by the parent, answers its status and code at the root:
  `not-declared` 403, `forbidden-side-effect` 403, `composition-cycle` 508, `payload-too-large` 413, `not-found` 404,
  `unavailable` 503, `forbidden` 403, `unauthorized` 401 with the challenge, `unsupported-feature` 501, `timeout` 504.
- stub: a child's runner `trap` passed up is `500` `trap`; its `host-error` is `500` `internal` with the fixed detail.
- stub: a parent that catches a child's refusal and returns output answers `200`.
- stub: a minted code the frame's import did not hand and the runner table does not name is `500` `internal`.
- stub: `core.invoke` and HTTP give the same status and code for a tree refused at each check of section 2.
- stub: log entries come with depth 0, 1 and 2 for root, child and grandchild, and the route the parent named; an edge
  route holding a newline reaches the sink percent-encoded; `core.invoke`'s `onLog` gets every frame's lines and the
  core's `log` none.
- stub and pool, #32: one tree gives the same status, code and body on the pool and on the stub, for a success chain
  and each of `not-declared`, a cycle, depth, fan-out, `forbidden-side-effect`, a child's `403` and the forging child.

In process:

- in process, #32: discovery has no `composition`; a deploy with `calls` (`calls=` included) is `400` naming `calls`;
  one with `requires=composition` is `501` naming `requires`; nothing is stored.
- in process: a verb with no edges composing `noexist:verb` is `403` `not-declared` (`OPT/JS-COMPOSE-DENY`); the same
  on the pool.
- stub with `asyncImports: false`: a record written straight to the store with an edge, calling it, is `501`
  `unsupported-feature`, no child runs, and the import returns no promise.
- stub: a runner with `asyncImports: true` and no `preempts`, or `preempts: true` and `asyncImports: false`, gets no
  `composition`.

Discovery and features:

- stub: `compose=deny` deploys on the pool and in process; `compose=Deny`, `compose=false` and `compose=` are `400`
  naming `compose` (l.954).
- stub: a verb deployed with `calls=b:v&compose=deny` calling `b:v` is `403` `forbidden` and `b:v` never runs (l.954).

- stub with `asyncImports` and `preempts` true: `composition` is listed, and `compose-patterns`, `verb-not-deployed`
  and `runs-as-owner` are not; `requires=composition` deploys.
- runner: `createPool().preempts` is `true` and `createRunner().preempts` is `false`.
