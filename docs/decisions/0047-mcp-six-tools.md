# 0047. The MCP facet has six tools, split by kind

[Decision records](README.md) · [MCP](../../packages/core/README.md#mcp)

Status: Accepted, 2026-12-22, for [#701](https://github.com/restact/restact-js/issues/701) and
[#702](https://github.com/restact/restact-js/issues/702). It amends ADR 0017 and ADR 0035.

Amended 2026-12-22, for [#696](https://github.com/restact/restact-js/issues/696): the facet neither lists nor calls the
`seal` verb of a secrets mount. `list_verbs` has no entry for it, and `call_function` and `call_action` answer its route
`404` `not-found` ([ADR 0030](0030-secrets-mount.md), amendment of 2026-12-22).

Amended 2026-12-23 (Nathan Byrd), for [#847](https://github.com/restact/restact-js/issues/847): on a mount path both tools
answer a `:seal` route with a `403` `forbidden` tool error, not the `404` of the line above, and `call_function` gives no
`405` there. Off a mount path the answer is `404` ([ADR 0030](0030-secrets-mount.md), amendment of 2026-12-23).

References: Nathan Byrd's ruling of 2026-12-17 on [restact/restact#305](https://github.com/restact/restact/issues/305)
and [restact/restact#307](https://github.com/restact/restact/issues/307), Chris Byrd's ruling of 2026-12-21 on the
argument of `get_operation` ([restact/restact#347](https://github.com/restact/restact/pull/347)), the "Write scope",
"Tools", "Annotations", "Parity" and "Asynchronous operations" paragraphs of draft-byrd-restact-mcp-00, ADR 0017 (MCP
facet) and ADR 0035 (write scope).

## Context

An MCP host decides whether to ask its user before a call from the tool's annotations. One tool that runs both
functions and actions cannot be annotated truthfully, so a host either asks before every read or approves every write.
Separately, a call whose HTTP equivalent starts an asynchronous operation would hand the client an operation with no
tool to read it.

The draft now fixes six tools, their arguments and their annotations. The two rulings are one change to the tool list
and land together. The list is a fixed MUST, so changing it after a release would cost every client both forms.

## Decision

### 1. Six tools, no alias

`tools/list` returns `call_function`, `call_action`, `get_operation`, `list_verbs`, `list_objects` and `get_object`, in
that order, the same for every caller. `call_function` runs a function as `GET` would and `call_action` runs an action
as `POST` would. Both take `route` and an optional object `input`, and everything else about a call is as ADR 0017 and
the records that amend it set for the tool they replace. `invoke_verb` is removed with no alias, and a call of it is an
unknown tool (JSON-RPC `-32602`).

Every tool but `call_action` carries `annotations.readOnlyHint: true`. `call_action` carries neither
`readOnlyHint: true` nor `destructiveHint`, so a client reads `destructiveHint` at MCP's default.

`Restact-Write-Scope` is read on a call of `call_function` or `call_action`. On any other tool, `get_operation`
included, it stays the `400` tool error of ADR 0035.

### 2. The wrong kind is a `405`, decided before policy

A call of `call_function` on an action, or of `call_action` on a function, is a tool error with a `405`
`method-not-allowed` problem, tagged with `restact_verb`, whose `detail` names the other tool. The draft fixes the
refusal and the naming and leaves the problem open ([restact/restact#347](https://github.com/restact/restact/pull/347)).
`405` is what HTTP answers to the same request.

It is decided where HTTP decides its `405`: after the route resolves, and before the `execute` policy, the admission of
the body, the webhook preflight and the verb. Nothing runs and nothing is written. A route that resolves to no verb
keeps its `404`.

A caller with no `execute` right therefore learns the verb's kind. HTTP already tells that caller. In
`packages/core/src/invoke.ts` the check that `frameBody` calls straight after resolution answers `OPTIONS` with the
`Allow` of the verb's kind, and a method of the other kind with `405` and the same `Allow`, both before the `execute`
policy is read.

### 3. `get_operation` answers as `GET <base>/operations/<id>` does

`name` is `operations/` followed by one non-empty id segment, the `name` an operation resource carries over HTTP
(Chris Byrd's ruling). Any other shape is a `400` `invalid-input` tool error. A well-formed name gets the outcome of
`GET <base>/operations/<id>` by the same principal. This server starts no asynchronous operation, so no caller owns one
and the outcome is `404` `not-found` for every id and every caller. The name is raw and never percent-decoded, so an id
that no URL can carry, such as `..`, is a `404` like any other, where HTTP refuses that target with `400`.

### 4. No wait loop

The draft has the server wait for an operation that a call starts, and name the operation if the time bound passes
first. This server starts none: it does not support `Prefer: respond-async`, advertises no verb as `asyncOperation`,
and the facet passes no header field of the `/mcp` request to the verb. A call runs to its end within the request
deadline (ADR 0022). That is the wait the draft asks for, and the "still running" result cannot arise.

The shape of that result is open in the draft, and this record does not choose it. A change that lets this server start
operations has to add the wait, settle the shape of the result with the draft, and give `get_operation` operations to
read.

## Alternatives considered

- Keep `invoke_verb` as an alias. Lost: the ruling removes it, and no third-party client of either host is known
  ([restact/restact#305](https://github.com/restact/restact/issues/305)). An alias would keep the tool that cannot be
  annotated.
- Decide the wrong kind after the `execute` policy. Lost: the same request would be refused with a different status
  over HTTP and over `/mcp`, against the draft's parity rule, and would hide nothing that `OPTIONS` does not show.
- A wait loop now. Lost: nothing here produces an operation, so it would be code no request reaches and no test can
  drive, and it would pick a result shape the draft has not.
- Leave `get_operation` out, or answer it `501`. Lost: `tools/list` MUST return the six tools, and a tool's outcome
  MUST be that of the HTTP request, which is a `404` here.

## Consequences

- Breaking for a client that calls `invoke_verb`. It reads the verb's `kind` from `list_verbs` and calls
  `call_function` or `call_action`.
- The conformance binary pinned at restactd v0.1.0-rc.1 calls `invoke_verb`, so `OPT/HTTPV-MCP-RESPONSE` and
  `OPT/HTTPV-MCP-BINARY` fail against this facet and are listed as expected failures until
  [#761](https://github.com/restact/restact-js/issues/761) moves the pin to a release with
  [restact/restactd#2305](https://github.com/restact/restactd/pull/2305). Until then the core's own
  [HTTP verb tests](../../packages/core/test/mcpHttpVerbs.test.ts) are what cover those results, and the weekly
  `conformance-pin` job reports a stale pin ([ADR 0008](0008-conformance-ci.md), amendment line of 2026-12-22).
- The `seal` verb of a mediated secrets mount, which the draft keeps out of the facet, is
  [#696](https://github.com/restact/restact-js/issues/696).
- Docs: the core README's MCP section and [the agent walkthrough](../agents.md). ADR 0017 and ADR 0035 carry an
  amendment line naming this record.
