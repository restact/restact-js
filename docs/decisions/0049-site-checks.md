# 0049. Site checks on functions and errors

[Decision records](README.md) · [Shared contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#shared-contract-for-embedding-applications)

Status: Accepted, 2026-12-23, for step 1 of [#826](https://github.com/restact/restact-js/issues/826).

References: the shared contract and its
[test map](https://github.com/restact/restact/blob/main/interop/usage-constraints/README.md#how-to-test-an-implementation)
at restact/restact e0c63157, called "the contract" here. Draft-byrd-restact-protocol-00 at the same commit, sections "Errors",
"Composition", "Verb invocation", "Execution identity" and "Descriptions and schemas". ADR 0009 (invocation), ADR 0010
(composition), ADR 0018 (data properties), ADR 0036 (admission), ADR 0038 (runs as owner), ADR 0039 (accessors), ADR 0040
(native verbs), ADR 0045 (failure detail). Code references are to main at bd184811. The tasks and tests are in the
[implementation plan](../superpowers/plans/2026-12-23-826-site-checks-step-1.md).

## Context

A game club lets members edit the function at `club/rules:pick`. Anyone who may run it can call it directly, so a wrapper at
another address cannot promise what this address returns. The contract gives the embedding site that promise through
`siteChecks`, and fixes coverage, order, outcomes and codes. It leaves some choices to each host. This record holds the ones
restact-js makes for step 1, which covers functions, raised errors, `prepare` and a synchronous `check`.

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
- `filter` is refused with a message that it is not available yet. So is a `check` declared as an `async` function.
- `prepare` on a `:get` route is refused. The contract requires refusing the reads that storage answers there, and stored
  objects are step 3.

### 2. The kinds this host serves

| Kind        | Served                        | A `check` must name it in `skip` in step 1       |
| ----------- | ----------------------------- | ------------------------------------------------ |
| `errors`    | always                        | no                                               |
| `actions`   | always                        | yes                                              |
| `responses` | when `httpVerbs` is set       | yes, when served                                 |
| `objects`   | always                        | yes, when the scope is `under` or a `:get` route |
| `listings`  | never (`list_objects` is 501) | no                                               |
| `events`    | never (no event stream)       | no                                               |

Actions count as served even with a read-only verb store, because a stored record can be an action. A `route` that is not
`:get` cannot cover a stored object, so it is not asked to skip one. Naming a kind that is not served is allowed. The list of
kinds the core cannot check yet is one constant, and each later step removes its entry.

### 3. Coverage and order

The registry holds two maps, one from `path:name` and one from path. A lookup walks the called path from its deepest segment to
the root and reads both maps at each level, so its cost follows the depth of the path and not the number of registrations. The
walk gives the contract's order directly. A predicate takes its `prepare` registration's place among the checks.

A bare `GET` that a `:list` accessor answers is looked up under `:list` and `:get`. The hook's `route` is `:list`, the verb that
ran.

### 4. One place in the frame

`frameBody` judges a result after the runner or the native handler ends and before the commit. A direct call, `HEAD`, a
conditional `GET`, an accessor, an MCP tool, `core.invoke` and a composed call from a script, a component or a native handler all
receive what that frame returns, so none of them has a check of its own. The entity tag is computed later, from accepted bytes.

`serveInvoke` adds `Cache-Control: private` to any answer of a covered verb route that has no `Cache-Control`, a `POST` included.

### 5. What a hook receives

A frozen object per hook: `kind`, `route`, `caller`, `signal`, `bytes`, `mediaType`, `strings`, a `value` when the type is JSON, and
`code` and `message` for an error.

- `caller` is a copy of the request's principal, as a native handler gets one. The tree carries the original principal in place
  of its subject alone, and no switch to an owner changes it. For a webhook delivery it is the principal that sent the request.
- `bytes` is a copy made when a hook reads it. `value` and `strings` are frozen and shared. No hook can change what is sent or
  what the next hook judges.
- `mediaType` is the type the server sends, so an illegal stored type reads as `application/octet-stream`.
- JSON is parsed by `parseJson` with `anyInteger`, after a fatal UTF-8 decode that keeps a byte order mark. A type with the JSON
  essence is JSON whatever its parameters. `strings` is `null` when the bytes are not UTF-8 or the type names another charset.

A covered function's output is held to 12 MiB, the cap a native verb has. Uploaded verbs have no cap of the core's own, and a
check parses on the request's thread. Over the cap the answer is `500 internal`.

### 6. Time

Preparation, the guest and the checks share the frame's wall limit, within the tree's deadline. The guest gets the limit less
the time preparation took. A component's build stays outside the limit, as it is without checks. Preparation races the limit through
`startDeadline`, so a store that hangs does not hold the answer. A check is synchronous, so the clock is read before and after it.

The `signal` of a `prepare` hook is preparation's own and aborts at the frame's wall limit. The `signal` of a check is the
request deadline's.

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
after a failed store read. A malformed argument uses up the one read. A call after preparation has ended rejects and changes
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

A hook that throws, returns a promise from a `check` or a predicate, or returns the wrong type gives `500 internal` with a fixed
detail. The core writes one `console.error` line with the entry's index, its scope and hook, and the exception as a JSON string of
at most 4,096 characters, so content that reached the exception cannot forge a line. A returned promise is marked handled.

## Threat model

- Whoever controls the verb chooses the output, the error text and the kind of verb. An action or an HTTP verb under a broad
  scope returns unchecked answers until steps 4 and 5, which is why the site must name those kinds. On a `prepare` route both are
  refused. The verb sees its own copy of the replacement input. It gains no authority: the hooks run outside the runner, and the
  frame's principal and grants do not change.
- The verb can spend the host's time. Parsing and freezing 12 MiB of small JSON objects took 1.4 s on a developer laptop with
  Node 24, and 1 MiB took 0.13 s. ADR 0036 bounds the calls one caller holds, and `maxBytes` is applied before the parse.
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
driver, wire format, adapter or dependency changes.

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

## Consequences

- A script deployed without `produces` declares JSON (ADR 0046), and a string it returns is sent as it is. Under a check, one that
  returns plain text answers `422` until its owner declares `text/plain`. An empty JSON answer is refused too.
- A site that names `objects`, `responses` or `actions` in `skip` keeps that gap after a later release can check the kind. The release
  notes of each step tell sites to remove the name.
- A `check` is limited to synchronous work until step 2.
- A hook that blocks holds every request on the thread. The core cannot interrupt it.
- ADR 0009 section 5, ADR 0010 section 5 and ADR 0040 section 6 gain a line that names this record.

## Rulings

Nathan Byrd approved the readings of Q1 to Q8 and the choices C1 and C2 of the plan on 2026-12-23. Q1 to Q8 and C1 are in
the contract through https://github.com/restact/restact/pull/367. The 12 MiB cap of C2 is this host's own.
