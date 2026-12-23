# 0049. Site checks

[Decision records](README.md) · [Shared contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#shared-contract-for-embedding-applications)

Status: Accepted, 2026-12-23, for step 1 of [#826](https://github.com/restact/restact-js/issues/826), which covers functions,
raised errors, `prepare` and a synchronous `check`. Accepted, 2026-12-23, for steps 2 to 5: slow hooks, stored objects, HTTP responses and
actions. The record states the rules as they hold after step 5. A rule marked "(step N)" takes effect with that step.

References: the shared contract and its
[test map](https://github.com/restact/restact/blob/main/interop/usage-constraints/README.md#how-to-test-an-implementation)
at restact/restact e0c63157, called "the contract" here. Draft-byrd-restact-protocol-00 at the same commit, sections "Errors",
"Composition", "Verb invocation", "Execution identity" and "Descriptions and schemas". ADR 0009 (invocation), ADR 0010
(composition), ADR 0018 (data properties), ADR 0036 (admission), ADR 0038 (runs as owner), ADR 0039 (accessors), ADR 0040
(native verbs), ADR 0045 (failure detail). Steps 2 to 5 also use the contract at 00af28da, draft-byrd-restact-http-verbs-00, ADR 0011
(HTTP verbs), ADR 0013 (object imports), ADR 0022 (request deadline), ADR 0029 (request ledger) and ADR 0032 (webhooks). The tasks
and tests are in the plans for [step 1](../superpowers/plans/2026-12-23-826-site-checks-step-1.md) and for
[steps 2 to 5](../superpowers/plans/2026-12-23-826-site-checks-steps-2-to-5.md).

## Context

A game club lets members edit the function at `club/rules:pick`. Anyone who may run it can call it directly, so a wrapper at
another address cannot promise what this address returns. The contract gives the embedding site that promise through
`siteChecks`, and fixes coverage, order, outcomes and codes. It leaves some choices to each host. This record holds the ones
restact-js makes.

## Decision

### 1. Registration

`createCore` reads `siteChecks` once into frozen copies, as it reads `nativeVerbs`. Any mistake is a `TypeError` that names the
entry's index and member. An absent or empty list leaves the core without a registry, and every frame takes the path it takes
without the option.

- A `route` is parsed by `concreteRoute` with the accessor names allowed, whatever `accessors` says, since the contract keeps
  a `:get` route in force when accessor dispatch is off. An `under` path is `/` or an object path. Both drop one leading `/`,
  and the canonical key decides whether two `prepare` hooks share a route.
- `{id}` and `*` are refused in either scope. A `*` is legal in an object name, but a site that writes one means a pattern, and
  a registration that covers nothing would fail open. An object whose name holds `*` is covered through an ancestor.
- A percent escape, a control character, a backslash, `?`, `#` and a space at the start or end of a path segment or verb name
  are refused in either scope. No canonical address holds them, or the decoded address differs, so the registration would cover
  nothing.
- `filter` is refused with a message that it is not available yet.
- An `async` `check` is accepted (step 2). `prepare` on a `:get` route is accepted and covers stored reads as section 11 says
  (step 3).

### 2. The kinds this host serves

| Kind        | Served                        | Checked from | Before that, a `check` must name it in `skip` |
| ----------- | ----------------------------- | ------------ | --------------------------------------------- |
| `errors`    | always                        | step 1       |                                               |
| `objects`   | always                        | step 3       | when the scope is `under` or a `:get` route   |
| `responses` | when `httpVerbs` is set       | step 4       | when served                                   |
| `actions`   | always                        | step 5       | always                                        |
| `listings`  | never (`list_objects` is 501) |              |                                               |
| `events`    | never (no event stream)       |              |                                               |

Actions count as served even with a read-only verb store, because a stored record can be an action. A `route` that is not
`:get` cannot cover a stored object, so it is not asked to skip one. Naming any kind is allowed, served or not, and leaves it
unchecked. The list of kinds the core cannot check yet is one constant. Each step removes its entry, and step 5 removes the
constant with the startup refusal. A test fails when listings or events are served, since either needs its check first.

### 3. Coverage and order

The registry holds two maps, one from `path:name` and one from path. A lookup walks the called path from its deepest segment to
the root and reads both maps at each level. It starts no deeper than the deepest scope, so its cost follows neither the length of
the called path nor the number of registrations. The walk gives the contract's order directly. A predicate takes its `prepare` registration's place among the checks.

A bare `GET` that a `:list` accessor answers is looked up under `:list` and `:get`. The hook's `route` is `:list`, the verb that
ran. A plain read that storage answers is looked up as `:get` at the object's path (step 3).

### 4. One place in the frame

`frameBody` judges a result after the runner or the native handler ends and before the commit. A direct call, `HEAD`, a
conditional `GET`, an accessor, an MCP tool, `core.invoke` and a composed call from a script, a component or a native handler all
receive what that frame returns, so none of them has a check of its own. The entity tag is computed later, from accepted bytes.
Stored objects run no frame, and section 11 gives their place.

`serveInvoke` adds `Cache-Control: private` to any answer of a covered verb route that has no `Cache-Control`, a `POST` included. The
core does the same for every answer on a covered object path, with `Vary` (step 3). Both hold for a kind the site skips. An answer
given before the address is served (a malformed address or `Restact-Write-Scope`, a cross-site request, a failed authentication)
is not marked, nor is the version that `:seal` answers. None of them holds a stored value.

### 5. What a hook receives

A frozen object per hook: `kind`, `route`, `caller`, `signal`, `bytes`, `mediaType`, `strings`, a `value` when the type is JSON,
`code` and `message` for an error, and `status` and `headers` for a response.

- `caller` is a copy of the request's principal, as a native handler gets one. The tree carries the original principal in place
  of its subject alone, and no switch to an owner changes it. For a webhook delivery it is the principal that sent the request.
- `bytes` is a copy made when a hook reads it. `value` and `strings` are frozen and shared. No hook can change what is sent or
  what the next hook judges.
- `mediaType` is the type the server sends, so an illegal stored type reads as `application/octet-stream`.
- JSON is parsed by `parseJson` with `anyInteger`, after a fatal UTF-8 decode that keeps a byte order mark. A type with the JSON
  essence is JSON whatever its parameters. `strings` is `null` when the bytes are not UTF-8 or the type names another charset.
- An action or a response with no body is judged with no `value`, and its body adds nothing to `strings` (steps 4 and 5). A function
  with no body and a JSON type is malformed.

The output of a covered function, action or response is held to 12 MiB, the cap a native verb has. Uploaded verbs have no cap of
the core's own, and a check parses on the request's thread. Over the cap the answer is `500 internal`. A stored object is held to
`maxObjectBytes` when it is written.

### 6. Time

Preparation, the guest and the checks share the frame's wall limit, within the tree's deadline. The guest gets the limit less
the time preparation took. A component's build stays outside the limit, as it is without checks. Preparation races the limit through
`startDeadline`, so a store that hangs does not hold the answer.

`siteCheckTimeMs` is an option of `createCore`, an integer from 0 to 30,000 with a default of 0 (step 2). Judging ends at the frame's
limit plus that time, and never after the request deadline or what a parent has left. The guest's limit does not move. A
parent's clock runs while its child is judged, since the draft gives a tree one deadline, so a covered child gains only the time
its parent has left.

`judge` is one function for every kind. It calls the hooks in order and stays synchronous until a hook returns a promise (step 2).
It then waits through the `gate` of a deadline that ends when judging ends, and goes on with the next hook. The clock is read
before and after each one. A synchronous hook costs one microtask per judged result beyond its own work, and no timer.

The `signal` of a `prepare` hook is preparation's own and aborts when preparation ends, at the frame's wall limit at the latest. The `signal` of a check aborts when
judging ends. A predicate gets one as `accept(value, { signal })`. It is made when a hook first reads it or first returns a
promise. It does not abort when the client disconnects.

While a hook is pending the guest has ended and no import of the frame is answered. Held writes stay in memory and lock
nothing, and the commit decides each again on a fresh read. The admission slot stays taken. A root's worker is free, and a
parent's waits as for any slow child. Where judging used extra time, the commit of held writes to other objects runs to the end of
judging (step 4).

### 7. Preparation

A target is eligible when it is an uploaded function that is not an HTTP verb, does not run as its owner and declares
`application/json` with no charset other than UTF-8. The test runs after the execute check and the composition limits.

`read({ path, member, owner })` makes one `getObject` call and decides on that record alone: the owner equals `owner`, the object's
policy admits the original caller, the member is stored on the record, and a declaration of that member admits the caller. A
value from an ancestor, a default, a shared property and any path under a secrets mount count as missing, the last without a
store call. It does not use `represent`, which would fall back to an ancestor with another owner. A store failure is
`503 unavailable`.

A hook may call `read` once, during preparation. A failed read rejects, and the frame keeps the failure whether the hook catches
it, ignores it or never awaits it. A misuse, which is a second call or an argument that is not an object path, a member name and
an owner, rejects, reads nothing and is kept the same way. It answers `500 internal` with one log line, after the deadline and
after a failed read. A malformed argument uses up the one read. A call after preparation has ended rejects and changes
nothing.

### 8. Raised errors

A frame's error reaches the checks when a verb raised it or let out a refusal it was handed. `settle` runs first, so a hook sees
the code and the text that the caller would. A script's uncaught error shows the fixed text of ADR 0045, never the runtime's
message, which stays beside the answer for a caller who may replace the code. A failure that the host found in the frame itself
(a limit, a trap, a lost store read) skips the hooks. Two codes the driver mints do reach them with no import having recorded
them, `invalid-verb-response` and `unsupported-feature`, since both name what the verb did.

A `prepare` route needs to know whether a refusal came from the host or from the code of a called verb. The composition import
hands the parent both in one form, so the core marks an answer whose code a verb chose, beside the `Response`, as it carries the
failure and the retry hint.

On a `prepare` route an error keeps its detail where the verb did not raise it and the detail is one of four fixed host texts:
the caller's admission limit, a webhook owner's admission limit, a call too large to hold, and a failed runner. The answer at
the root adds "the verb may have written" to those, and a caller needs that warning before retrying.

Refusals that children pass up share one record entry per code and text. A script that catches a refusal of child a, then one of
child b, and rethrows a's, gets b's entry, so the owner of a gets no `restact_failure`. Nothing of b's source reaches anyone who
may not read it.

### 9. The code

`result-refused` has one detail, "the site's rules refused this result", for every refusal. While a registry exists `settle` counts
it among the codes only the server attests, at covered and uncovered addresses and for native verbs.

### 10. Hook failures

A hook that throws, whose promise rejects, or that yields anything but a boolean from a `check` or a predicate gives `500 internal`
with a fixed detail. The core writes one `console.error` line with the entry's index, its scope and hook, and the exception as a
JSON string of at most 4,096 characters, so content that reached the exception cannot forge a line. A hook still pending when
judging ends gives `504 timeout` and one line that names the entry and holds no content (step 2). What its promise does later
changes nothing, and a late rejection is handled.

### 11. Stored objects (step 3)

A plain read is judged as kind `object` at the route `<path>:get`, after authorization, on the representation this caller would get.
`value` is parsed from the bytes that would be sent, so a hook never holds the store's own object. `404` and `503` come first. A
refusal has no entity tag and comes before any precondition, so it cannot become a `304` or a `412`. `GET`, `HEAD`, MCP
`get_object` and a read that no accessor takes share this code.

No verb's limit applies here. Judging ends 2,000 ms plus `siteCheckTimeMs` after it starts, within the request deadline. A read
or a write takes no admission slot, as without checks.

A `PUT` is judged after its write has landed, on whatever members the response would carry, the echo to a writer who may not read
included. If a hook refuses, fails or is late, the write stands. The answer is `201` for a new object and `204` for an existing one,
with no body, media type or tag, and one log line names the path without the content. A policy-only `PUT` sends no members. `:seal`
answers a version the server minted. Neither is judged.

Where a `prepare` covers `:get`, a read that storage would answer is `422` after authorization and the hook is not called. A `:get`
accessor, or a `:list` accessor that answers a bare read, is prepared like any function. A write's response leaves its representation
out.

### 12. HTTP responses (step 4)

An HTTP verb's answer is a `response` whatever the verb's kind. It is judged once, after the server's own checks of status and
headers, before the return at 400 or more and before the commit. `headers` is a frozen object from lower-case names to the values the
verb set, as the server's checks left them. `Content-Type` is `mediaType` alone. `strings` holds the body's strings, then the
header values in the order set, then the decoded name of an encoded `filename*`. For a body that is not UTF-8 text it is `null`, and a
hook finds the header text in `headers`.

An HTTP verb's writes are all held, so a refused, failed or late answer writes nothing. For a webhook delivery it also releases the
claim. The sender gets `422`, `500` or `504` and may send the delivery again. `caller` is the principal that sent the request.

### 13. Actions (step 5)

An action's output is judged before the commit, on the uploaded and the native path. A refused, failed or late answer discards what
the frame still holds, which is its writes to its own object and to shared properties. Writes to other objects by `setAt` and
`removeAt`, every `setAtIf`, a child action that finished and anything a native handler did outside its context stay. The contract
allows this below the `transactional` level.

A claim under `Idempotency-Key` is released, so a retry runs the action again. A replay repeats the approved answer and is not
judged.

## Threat model

- Whoever controls the verb chooses the output, the error text and the kind of verb. An action or an HTTP verb under a broad
  scope returns unchecked answers until steps 4 and 5, which is why the site must name those kinds until then. On a `prepare`
  route both are refused. The verb sees its own copy of the replacement input. It gains no authority: the hooks run outside the
  runner, and the frame's principal and grants do not change.
- The verb can spend the host's time. Parsing and freezing 12 MiB of small JSON objects took 1.4 s on a developer laptop with
  Node 24, and 1 MiB took 0.13 s. ADR 0036 bounds the calls one caller holds, and `maxBytes` is applied before the parse. A
  covered read of a 1 MiB object took up to 0.6 s, against 0.38 s without a check, for the slowest shape measured (empty objects).
- A read or a write held by a slow check keeps the bytes, the parsed value and the strings: 19 MB for a 1 MiB object of small
  members. No limit of this server counts held requests for objects, so a few hundred can end the process. A hook at its limit
  should refuse and not queue, and a site whose hook has to wait needs an outside limit on concurrent reads and writes.
- The caller decides how often a hook runs. Admission allows 8 verb calls at once per caller, and 8 for all anonymous callers
  together, and it does not count reads and writes of stored objects. A hook that pays per call must remember its verdicts by content and bound
  its own calls. A hung hook fails closed.
- Whoever may write an object can make it unreadable by storing refused content. That includes a writer whom a declaration limits
  to one member, because the contract judges the whole representation. They gain no read or write. A hook can admit the owner by
  `caller` so that the object can be repaired.
- An action that is refused may have written to other objects already. Those writes were within the authority it ran with. A refused
  delivery writes nothing, and each redelivery is charged to the owner's webhook share.
- A caller learns that a result was refused and nothing about the rule or the value. A missing, unreadable and wrongly owned
  catalog give the same answer.
- Whoever writes a catalog object decides what is accepted, so `owner` is required and the site keeps write access. A record at the
  same path with another owner is refused.
- A parent that runs as its owner receives an answer chosen from the original caller's list. The contract accepts this and tells
  sites to register a live catalog only where it is acceptable.
- A hook is the site's code. It sees the real subject and claims, so the replacement input must not carry them.

## Runtimes

The change is in `@restact/core` and uses no runtime API beyond the timers and `AbortController` that ADR 0022 already needs. It
covers the Node pool, Deno and Bun, the process and external executors, the Dynamic Workers driver and the in-process runner. No
driver, wire format, adapter or dependency changes. On workerd the clock stands still during synchronous work, so a hook's own
computing is not measured there. Time spent waiting for a promise is.

## Alternatives considered

- Check in each delivery path. Lost: HTTP, MCP, `core.invoke` and the composition import would each have to remember it.
- Wrap `runner.invoke`. Lost: native verbs do not pass through it, and it has neither the caller nor the address.
- Ask every `check` to skip every kind the host cannot check. Lost: a `route` check would name `objects`, which it cannot cover. The
  cost of the chosen rule is a table that later steps must keep right.
- Start with a warning when a kind is not named. Lost: the contract refuses, and a silent gap is the failure this option exists
  to prevent.
- Resolve a failed `read` to `undefined`. Lost: a hook could treat it as an empty catalog. The outcome would still hold, but the hook
  would run on.
- No cap on a covered output. Lost: the process executor allows 64 MiB, which would block the thread for several seconds.
- Run hooks in a worker so a deadline can stop them. Lost: functions do not cross that boundary, and no such primitive exists on
  every runtime.
- Run asynchronous hooks at the same time. Lost: the contract ends at the first refusal, so that a cheap check spares a paid one.
  The cost is that their times add up.
- Give each registration its own time. Lost: the members of a registration are shared with restactd, and the time is this host's
  configuration. One figure for the core cannot tell a fast check from a slow one.
- Tell sites to raise `wall_ms` for model checks. Lost: the uploader sets it, and it lets the guest run longer too.
- Keep preparation's `signal` alive for the predicate. Lost: a component's build and the extra time both move the end after
  preparation, so it would abort too early.
- Judge a `PUT` before its write. Lost: a slow hook would delay the write and widen the race for it, and the write stands anyway.
- Answer `422` to a `PUT` whose representation is refused. Lost: the client would take the write for a failed one.
- Give covered reads an admission slot. Lost: a page that loads more than 8 objects at once would get `503`. The cost is that only
  the hook bounds a paid check on reads.
- Treat an action's missing body as malformed JSON. Lost: a script declares JSON by default, so every action that returns nothing
  would be refused and lose its writes.

## Consequences

- A script deployed without `produces` declares JSON (ADR 0046), and a string it returns is sent as it is. Under a check, one that
  returns plain text answers `422` until its owner declares `text/plain`. A function's empty JSON answer is refused too.
- A site that names `objects`, `responses` or `actions` in `skip` keeps that gap after a later release can check the kind. The release
  notes of each step tell sites to remove the name.
- A hook that blocks holds every request on the thread. The core cannot interrupt it.
- A model that hangs gives `504` on every covered address, and the callers' shares stay full until each limit passes.
- A public object under a check gets `Cache-Control: private`, so a shared cache no longer keeps it.
- A client must accept a `PUT` answer without a body. A stored value that is not strict JSON, or has more than 64 levels with its
  object, cannot be read at a covered path.
- ADR 0009 section 5, ADR 0010 section 5 and ADR 0040 section 6 gain a line that names this record. ADR 0005 and ADR 0039 gain
  an amendment that does.

## Rulings

Nathan Byrd approved the readings of Q1 to Q8 and the choices C1 and C2 of the plan on 2026-12-23. Q1 to Q8 and C1 are in
the contract through https://github.com/restact/restact/pull/367. The 12 MiB cap of C2 is this host's own.

Nathan Byrd approved the answers to Q9 to Q15 and C3 to C6 of the plan for steps 2 to 5 on 2026-12-23. Q9 to Q15 are in the
contract through https://github.com/restact/restact/pull/368. C3 to C6 are this host's own. Sections 5, 6 and 11 to 13 state
them.
