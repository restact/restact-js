# 0035. Invocation write scope

[Decision records](README.md) · [Write scope](../../packages/core/README.md#write-scope)

Status: Accepted, 2026-12-04, for #323, with the four rulings of section "Rulings". It amends ADRs 0011, 0017, 0018 and
0029. PR #442 holds 0034; if it lands second, it renumbers.

Amended by [ADR 0036](0036-admission.md) (2026-12-04), for #248: section 7's answers that depend on the message, the
HTTP `400` on a message that is not a `tools/call` and the `400` tool error on a tool other than `invoke_verb`, come
after authentication, since a `/mcp` `POST` is now authenticated before its body is read; with a failed credential the
answer is the HTTP `401`. The `400` on a request that is not a `POST` still comes before authentication, and over HTTP
the field's `400` does too (section 2).

Amended by [ADR 0039](0039-active-properties.md) (2026-12-06), for #532: in section 4, with the `accessors` option on,
`PATCH` and `POST` to an object path can dispatch to an accessor. `PUT`, `PATCH` and `DELETE` are checked against the
scope before the body is read; `POST` names no target, so only the accessor's own writes are checked.

References: #323, restact/restact#227 (the draft text), restact/restactd#1849 (restactd's ADR-0187 as amended),
restact/restactd#1853 (restactd's implementation and the `OPT/WSCOPE-` cells), ADR 0008 (conformance), ADR 0011 (HTTP
verbs), ADR 0013 (object imports), ADR 0017 (MCP facet), ADR 0018 (data properties), ADR 0029 (request ledger).

Draft citations: "P l." is draft-byrd-restact-protocol-00.md, "O l." draft-byrd-restact-objects-00.md, "M l."
draft-byrd-restact-mcp-00.md, "E l." draft-byrd-restact-events-00.md and "C l." draft-byrd-restact-connectors-00.md,
all at restact/restact c7d4109. Code references are to main at 6690563.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: a frame whose verb runs as its owner is refused
when that owner is not the request's authenticated subject (ADR 0038 section 7). The statements that no frame runs as
another owner and that no subject comparison is needed hold only with the option off.

Amended by [ADR 0047](0047-mcp-six-tools.md) (2026-12-22), for #701 and #702: on `/mcp` the field is read on a
`tools/call` of `call_function` or `call_action`, which take the place of `invoke_verb`. What this record says of
`invoke_verb` holds for both, and every other tool, `get_operation` included, answers the `400` tool error.

Amended 2026-12-24, for [#911](https://github.com/restact/restact-js/issues/911): section 7. The revision and header checks of
`/mcp` ([ADR 0017](0017-mcp-facet.md) section 3) come before each of its refusals but the one for a request that is not a
`POST`, with no echo. An unsupported `_meta` protocol version is JSON-RPC `-32022` at HTTP `400`, not `-32602`.
For [#917](https://github.com/restact/restact-js/issues/917), so does the `-32602` for a `2026-07-28` request without
`clientCapabilities`. The field on `server/discover` is the `400` of any message that is not a `tools/call`.

## Context

A verb acts with its caller's authority (P l.2405-2408). A caller who invokes a verb someone else wrote lets that code
write anything the caller may write. The `invocation-write-scope` feature (P l.1767-1845) lets the caller bound that
for one request: the request names up to 16 object path prefixes in the `Restact-Write-Scope` field, or the token
`none`, and the server refuses every write made with the caller's authority outside them, anywhere in the call tree.

The MUSTs this record implements:

- The field's value is a List of 1 to 16 Strings, each an object path as written after `/act/` with no leading `/`, every
  segment concrete and no verb; or the single Token `none` (P l.1775-1783). Anything else is `400` `invalid-input`, and
  nothing runs (P l.1785-1789).
- A member that begins with `/` is read as the member without that `/`, before any check, and the response field
  carries no member with one ("A leading `/` in a name" in the draft's "API root" section). One `/` only is removed:
  `//ws/1`, `/` alone and an empty member are `400`. The `/` is matched as sent, so `%2Fws/1` is `400` as an
  empty first segment.
- The field is read on a verb invocation and on an object's data. Any other request that carries it is `400`
  (P l.1791-1797).
- Inside the tree, every write with the scoping caller's authority whose target is outside the scope is refused
  `403` `forbidden`: the request's own `PUT`, `PATCH` or `DELETE`, and every write, removal or creation through the
  `object` interface (P l.1799-1811, O l.826-832). The target of a `shared` name is the object the property is declared
  on (O l.831).
- The refusal is decided before anything stored at the target is read (P l.1827-1830), it is given to a verb as the
  error of its call (P l.1825-1827), and it admits nothing that would be refused without it (P l.1830-1833).
- A server that applied a scope echoes it on every response but the `400`, sends it nowhere else, lists it in `Vary` on
  a response a cache may store, and replays an `Idempotency-Key` result with the original's scope (P l.1839-1845).
- On `/mcp` the field is read on a `tools/call` of `invoke_verb` only; on any other tool it is a `400` tool error
  (M l.128-133).

Three parts of the text do not apply to restact-js today. No frame runs as another owner (every frame runs as the
caller, `invoke.ts:546`; `runs-as-owner` is never advertised), so the frame-entry refusal of P l.1819-1823 has nothing
to refuse. Deploy refuses a component that imports `event`, `llm` or `webhook` (`verbs.ts:631`), so no publication
(E l.224-228) and no connector call (C l.375-381) exists to bound. `set-bytes` and `set-bytes-at` are not served
(`objectImport.ts:888-890`).

## Decision

### 1. The parse

A new module, `packages/core/src/writeScope.ts`, holds a hand-written scan of the subset of RFC 9651 section 4.2 the
draft admits: optional leading SP; either the bare item `none` alone, or 1 to 16 sf-strings with no parameters,
separated by commas with optional SP or HTAB around them. Any other item type, a parameter, an inner list, a second
token, a trailing comma, a 17th member or an empty value is `400`. The scan stops at the 17th string, so its work is
bounded whatever the field holds.

Each member must consist only of the characters a path segment may hold unencoded (ALPHA, DIGIT, `-._~!$&'()*+,;=@`,
`/`) and `%` with two hex digits. It is then percent-decoded once and passed to `splitObjectPath`, the same grammar
check the data plane runs after `parseObjectPath` decodes, which must answer `kind: "object"`. A decoded member that holds `*`, `{` or `}` is refused, because a verb target
pattern uses them and no object path does. The decoded path `/modules` is refused, because `<base>/act/modules` is the deploy endpoint. A member therefore names exactly the
object `<base>/act/<member>` names (P l.641-648).

The scope keeps the decoded paths in storage-key form (`/a/b`) and an echo text: each member as received, quoted and
joined with `, `, or `none`. A target is inside when it equals a member or begins with the member and `/`.

The `400` details are fixed sentences that name no member.

### 2. Where the field is read

`serve` reads the field once, after `grammarRefusal` and before `authenticate`, on a verb invocation (a verb route with
no property and no further segment, every method) and on an object path other than `/modules` (every method). Every
other request under the base path that carries it is `400`: discovery, deploy, a verb property, `<base>/act`, an unknown
path, and `/mcp` while the facet is off. The `/mcp` facet reads it itself (section 7). A request refused before its
route is known (Host, `hosts`, a rewritten path, outside the base, cross-site) never reads it.

The `400` comes before authentication because it depends on the request alone.

### 3. The carrier

The parsed scope is a frozen value under a required key, `writeScope`, on the per-request object and verb contexts.
The long-lived contexts omit the key, as they omit the deadline, so every site that builds a per-request context states
a scope: `serve` the parsed one, the MCP tool call the parsed one, `core.invoke` none. `composeImport` runs each child
with its parent's context, so the whole tree reads one value.

Every frame runs as the authenticated principal, so every frame is bound (P l.1813-1817) and no subject comparison is
needed. A runs-as-owner feature, when one is added, adds that comparison and the refusal to enter another owner's
frame.

No verb API carries the scope. `compose.invoke(target, input, call)` takes none, the child's context comes from the
host's closure, `restact-write-scope` joins the fixed deny of request fields an HTTP verb may declare (ADR 0011), and the
response field is outside the allowlist an HTTP verb may set.

### 4. The write checks

In the object import, `write` and `unset` check the scope after `gate` and `sharedAt` and before the value parse. In the
order of ADR 0018 section 7 that is a step 5a, after the path and name check and before the value check. Steps 1 to 5
and 5a read no store; step 7 is the first read. The target is `/<path>`, or `/<declaring pattern>` for a `shared` name.
The refusal is recorded as a catchable `forbidden` with a fixed detail: a verb that lets it out answers `403`, and one
that catches it carries on. `setSubject` and `setSubjectAt` reach the same check through `write`.

The verb's own `path` argument is never percent-decoded (ADR 0013 section 4), so it is compared as it is.
`setAt("a b", ...)` is inside the member `a%20b`, which is the object a client addresses at `<base>/act/a%20b`.

In `serveObject`, a `PUT` or `DELETE` on a writable store checks the scope on the object's path after `refuseAnon` and
before the body is read or the store is called. `PATCH`, `POST` and writes to a read-only store stay `405`.

There is no second check at commit.

### 5. The echo and Vary

`core.fetch` creates one applied-state cell per request and applies it to everything that leaves it, the `504` of its
deadline catch included. A set cell puts the field on the response and adds `Restact-Write-Scope` to `Vary`; an unset
cell removes any such field. The `400` for the field leaves the cell unset.

### 6. The Idempotency-Key replay

The ledger stores the response with the field already applied, so a scoped original's record holds the field and an
unscoped one's does not. A replay sets the cell from the record. The claim's fingerprint is unchanged, so a repeat with
another scope replays. A malformed field is refused before any claim. The ledger contract of ADR 0029 does not change.

### 7. The MCP facet

`serveMcp` receives the raw field. Present on a request that is not a `POST`, or on a message that is not a
`tools/call`: an HTTP `400` problem. On a `tools/call` of any tool but `invoke_verb`: a `400` tool error, before the
schema check and authentication. On `invoke_verb`: a malformed value is a `400` tool error with no field; a valid one
sets the cell, goes on the context of the tool's invocation, and every later answer carries the field on the HTTP
response.

- An `invoke_verb` call whose arguments fail the JSON-RPC argument check (non-object arguments, an unsupported
  `_meta` protocol version) answers that `-32602` error even when the field is malformed. Nothing runs and nothing is
  echoed.
- `invoke_verb` on a property route or on `modules`, with a valid field, answers a `404` tool error with the echo,
  where HTTP answers `400`.

### 8. Discovery

The `invocation-write-scope` token is always advertised. No option turns it off, and no store, grant or executor
condition gates it: the field is parsed, checked and echoed wherever no write is possible.

## Threat model

An attacker who writes a verb that a scoped caller invokes can write only inside the scope and only where the caller
could. It can read whatever the caller can, copy it inside the scope, catch the refusal and answer `200`, and spend the
caller's compute (P l.2408-2417). It cannot read, widen or forge the scope: the value is immutable, it is checked in
import functions that run in the core for every executor, `compose` passes none, and the field is denied to verbs on
both the request and the response.

An attacker who controls a stored value learns nothing from the decision. It depends on the target path and the scope
alone and is made before any store call, so the answer is the same whether the target exists, is readable or holds a
given value. An out-of-scope `setAtIf` never compares `expected`.

An attacker who controls the request can make it `400`, before authentication and with a fixed detail, or narrow it.
A member admits nothing a policy refuses. The parse is linear and stops at 17 members.

An intermediary that strips the field runs the request unbounded; the response then lacks the echo, which a client
reads as unbounded (P l.1841-1843). One that adds a field can only narrow the request or make it `400`.

## Runtimes

All of it is in `@restact/core` and uses no Node API, so it covers Node, Cloudflare Workers and `workerd` (the Dynamic
Workers driver included), Deno and Bun. Object import calls run in the core for every executor. Neither adapter changes:
Express joins repeated field lines with `, ` as Fetch does, and unions the core's `Vary` with host middleware's. A host
that serves browsers cross-origin lists the field in its own CORS configuration.

## Alternatives considered

- A Structured Fields package from npm. It would parse what the draft refuses (other item types, parameters, inner
  lists) and need a second pass to refuse it, and it adds a supply-chain entry for one header. Lost to a scan of the
  subset.
- Comparing members undecoded. The data plane decodes before it splits, so `a%20b` would then name a different object
  in the field than in the URL. Lost.
- The scope on the `Principal`. The principal is frozen host input that policy and identity also read, and a
  runs-as-owner frame would need a different scope for the same principal. Lost to a context key.
- `AsyncLocalStorage`. A missed propagation would leave a tree unscoped with no type error, and it needs
  `nodejs_compat` on Workers. Lost to a required key.
- A refusal that ends the frame, as an `acl` refusal does (ADR 0018 section 9). P l.1825-1827 gives the refusal to the
  verb as the error of its call. Lost.
- A second check at commit, as restactd does before it takes locks. Every buffered write passed the single check and the
  scope cannot change, so the check could never refuse and no test could reach it. Lost.
- An echo at each answer site. `serveInvoke`, `serveObject`, every problem helper and the deadline catch would each need
  it, and one missed site breaks P l.1839-1841. Lost to one exit point.
- The scope in the claim fingerprint, so a repeat with another scope is `422`. P l.1844-1845 makes the replay carry the
  original's scope, which presumes a replay. Lost.
- A wrapped ledger record, as restactd stores. It changes the ledger contract of ADR 0029 for every host-supplied ledger,
  and the stored headers already hold the field. Lost.
- An operator switch, or a token gated on a writable store. The feature only narrows, the field must still be parsed and
  echoed where no write is possible, and a switch is surface that the conformance cells never run. Lost; ruling R3.
- Reading the field after authentication. The `400` would then depend on the credential, and the principal provider
  would see requests that are refused anyway. Lost.

## Consequences

- A client that sends the field on discovery, deploy or a verb property gets `400` where it got an answer.
- Every per-request context states a scope; a new construction site that forgets is a type error.
- `core.invoke` runs unscoped. A `writeScope` option there is a separate change, which no MUST requires.
- A runs-as-owner feature, `event.publish`, a connector and `set-bytes` each add a check that uses this module and this
  record's order when they land.
- The `OPT/WSCOPE-` conformance cells reach CI with the first nightly that holds restact/restactd#1853. Five of them
  stay red until restactd and the draft settle the items below.
- ADR 0029's sentence that restact-js does not advertise the write scope no longer holds; it gets an amendment line.

## Rulings

Nathan Byrd, 2026-12-04.

- R1. A member that holds `*` is `400` `invalid-input`, as in restactd. `OPT/WSCOPE-400-ADDRESSABLE` expects `400`.
- R2. A member that decodes to `{` or `}` is `400` `invalid-input`. No member can equal a `shared` target that holds
  `{id}`.
- R3. The token is always advertised, with no operator switch, as ruled for restactd on 2026-11-29.
- R4. `restact-write-scope` is on the fixed deny of request fields an HTTP verb may declare.

Items for restact/restactd's cells: `OPT/WSCOPE-SETBYTES` and `-SETBYTESAT` are not gated on
`object-binary-write`; `OPT/WSCOPE-PATCH` needs accessor dispatch; `OPT/WSCOPE-SHARED` declares its property
with `PUT ...:act/props`, which `OPT/DATAPLANE-04` already skips for. Items for restact/restact: the form of a
malformed value on `invoke_verb` (M l.130-133), and whether a refusal made before the field is read carries it.

## Slices

Four code slices, each with its failing tests first, then docs in the same PR:

1. The parse, the routes that read the field and those that refuse it, the carrier, the echo and `Vary`, and the
   request field deny (sections 1, 2, 3 and 5).
2. The write checks in the object import and the data plane (section 4).
3. The MCP facet (section 7).
4. The replay and the token (sections 6 and 8), with a suite that runs both adapters on the real runner.

The token goes in last, once every site enforces, because it is the promise.
