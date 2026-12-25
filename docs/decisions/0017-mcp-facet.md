# 0017. MCP facet

[Decision records](README.md) · [MCP walkthrough](../agents.md)

Status: Accepted, 2026-11-19 (Nathan), for #107. Rulings M1 to M6 (Nathan, 2026-11-19).
Conformance: the pinned restact-conformance (nightly-20261122) has MCP checks, `OPT/HTTPV-MCP-RESPONSE` and
`OPT/HTTPV-MCP-BINARY`, in its HTTPV group, which runs only when the server advertises `verb-http-handler`. The
`--profile core` pass cannot select them, since the group belongs to the HTTP Verbs document. The harness's second
pass (ADR 0008, #191) runs them against a core with `mcp: true` and `httpVerbs` on; both pass at the pin.
Done, Tasks 1 to 4: the endpoint (7d3ef61..7a5fbda), tool calls (2f0f809..041bfab), HTTP verbs (1870557,
22d041a, 552b4a9, 127a201), adapters and runtimes (727166c), docs (177b80c) and the conformance harness (15978d4).

Amended by [ADR 0035](0035-write-scope.md) (2026-12-04), for #323: a `tools/call` of `invoke_verb` reads the `Restact-Write-Scope` field of the HTTP request and the response carries its echo. On any other tool, or on any other message, the field is `400`. Section 7 of that record has the answer forms.

Amended by [ADR 0041](0041-verb-schemas.md) (2026-12-06), for #545: `list_verbs` entries carry each verb's `inputSchema` and
`outputSchema` beside its `description`. All three are written by the verb's deployer, possibly an attacker, and reach a
model only as data in a tool result, never in a tool name or description. `tools/list` does not change. A client
attributes them to the deployer and treats them, every `title` and `description` inside a schema included, as untrusted
input (§deployment, M§mcp-security).

Amended by [ADR 0036](0036-admission.md) (2026-12-04), for #248 (its ruling R10): a `/mcp` `POST` is authenticated from
its header fields before its body is read, and the body is charged to that caller's admission share. A failed credential
is an HTTP `401` before any byte is read, for every message. Sections 2, 3 and 5 carry notes, and so does the first of
the Alternatives.

Amended by [ADR 0045](0045-failure-detail.md) (2026-12-22), for #704: section 6's tool error carries `restact_failure` when
the request's principal may replace the failed verb's code.

Amended by [ADR 0047](0047-mcp-six-tools.md) (2026-12-22), for #701 and #702: the facet has six tools. `call_function`
and `call_action` take the place of `invoke_verb`, with no alias, and `get_operation` is new. Every tool but
`call_action` is annotated read-only, and a call of the wrong kind is a `405` tool error. Where this record says four
tools or `invoke_verb`, it describes the facet as first built.

Amended 2026-12-24, for [#911](https://github.com/restact/restact-js/issues/911): a request of revision `2026-07-28` is
refused unless its header fields repeat its body, and an unsupported revision gets the error that revision defines.
Section 3 has the rules and their place among the refusals. The `400` for the `MCP-Protocol-Version` header no longer
comes before authentication, as section 2 says.

Amended 2026-12-24, for [#917](https://github.com/restact/restact-js/issues/917): the facet serves the rest of revision
`2026-07-28`, and `initialize` settles on `2025-11-25` at most. Section 3 has the rules, the cache hints and their
reasons. The table in section 2 describes the older revisions.

## Context

A host that mounts restact-js cannot offer its verbs to a Model Context Protocol client, such as an agent. The MCP
facet extension (`draft-byrd-restact-mcp-00.md`, "M§x" below by section anchor) defines one fixed way to do it,
advertised with the `mcp-facet` feature token. "§x" is a section of `draft-byrd-restact-protocol-00.md` and "H§x" one
of `draft-byrd-restact-http-verbs-00.md`. The reference is restactd's `host/src/mcp_facet.rs` with its ADR-0093,
ADR-0153 (results by media type) and ADR-0161 D15 (HTTP verbs through the facet).

What the draft fixes, and so what this record does not choose:

- The endpoint is `/mcp` under the base URL, over the MCP Streamable HTTP transport (M§mcp-facet). §x reserves `/mcp`
  on every server: with the facet off, `/mcp` is answered as a path the server does not serve.
- Exactly four tools, the same for every caller and connection: `invoke_verb`, `list_verbs`, `list_objects` and
  `get_object`. A tool per verb or route is forbidden, because a verb's descriptor is written by another principal and
  a client's model reads tool names and descriptions as instructions (M§mcp-security). A verb's description and
  schemas are part of that descriptor.
- Parity: each tool's outcome is the outcome of the equivalent HTTP request by the same principal, with the same
  policies and quotas. A refusal is a tool error (`isError: true`) whose structured content is the Problem Details
  object the HTTP request would have got. A verb's output is never rewritten.
- Each `tools/call` is authenticated on its own, no decision is carried between requests, and no session state should
  be kept. `initialize` and `tools/list` may be answered without authenticating. `GET /mcp` is `405`.
- No revision earlier than MCP 2025-06-18 is negotiated.
- A cross-origin `POST /mcp` is `403 forbidden` unless its origin is allowed.
- On a server that also advertises `verb-http-handler`, `invoke_verb` of an HTTP verb returns the result H§http-entries
  sets ("The Model Context Protocol facet"), and the verb sees the synthetic request H§http-request describes.

Issue #107's text proposed a separate package and per-verb tools; the draft supersedes both.

What restact-js has, which bounds the design:

- `createCore` returns `fetch` and `invoke`. `serve` (packages/core/src/core.ts) runs the Host check, the raw-target
  check, the base path and the cross-site check (`isCrossSite`), refuses grammar errors under `/act` (400, 501), then
  calls `authenticate` for every request before it routes to discovery, `serveModules`, `serveVerb` or `serveObject`.
- The discovery document's `verbs` array is `verbEntries(verbsCtx, principal)`.
- `serveVerb` wraps `serveInvoke`'s answer in `tagged`, which adds `restact_verb` to a refusal (verbs.ts).
- Core does not advertise `object-listing`. It accepts no delegated or path-scoped token as a credential
  (packages/core/src/bearer.ts refuses `restact-delegated` tokens), so M§mcp-facet's `403` for a token below full
  authority binds nothing here today.
- Core's only runtime dependency is `jose`, and it runs on Node, workerd, Deno and Bun.

## Decision

### 1. In core, off by default (M1)

The facet lives in `@restact/core`, not a separate package (M1). `CoreOptions` gains
`mcp?: boolean | { maxRequestBytes?: number }`. When set and not `false`, `features` includes `mcp-facet` and `serve`
answers `<base>/mcp`. When absent or `false`, `<base>/mcp` takes the existing path for a path core does not serve
(after authentication, so a bad credential there is `401`, then `404 not-found`), and the token is not advertised. The
token adds no discovery member (M§mcp-facet).

A separate package would need core to export discovery, object reads and the routing order, and each host to route
`/mcp` and add the token by hand; every one of those is a place parity can drift.

### 2. Hand-written stateless JSON-RPC (M2)

No MCP SDK dependency (M2). `packages/core/src/mcp.ts` answers JSON-RPC 2.0 over `POST <base>/mcp` with a single
`application/json` response: no SSE stream, no `Mcp-Session-Id`, nothing kept between requests.

| Request                                                                        | Answer                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `GET /mcp`, any other method but `POST`                                        | `405`, `allow: POST`                                                      |
| `POST` holding a notification (no `id`)                                        | `202`, empty body                                                         |
| `initialize`                                                                   | negotiated `protocolVersion`, `capabilities: { tools: {} }`, `serverInfo` |
| `ping`                                                                         | `{}`                                                                      |
| `tools/list`                                                                   | the four tools (section 4)                                                |
| `tools/call`                                                                   | section 5                                                                 |
| unknown method                                                                 | JSON-RPC `-32601`                                                         |
| `tools/call` with an unknown tool, a non-string `name`, non-object `arguments` | JSON-RPC `-32602`                                                         |
| unparseable body, a batch array, wrong `jsonrpc`, a repeated member name       | JSON-RPC `-32700` or `-32600`, HTTP `400`                                 |

The `/mcp` branch in `serve` sits after `isCrossSite` and before `authenticate`, so `initialize`, `ping`, `tools/list`
and notifications never call the principal provider. A repeated member name is refused because core's JSON parser
refuses one elsewhere and restactd refuses it here. A cross-origin request to `/mcp` is `403 forbidden` for every
method, as restactd does; `isCrossSite` skips safe methods, so the branch checks them too.

Amended by ADR 0036 (2026-12-04): the branch still answers the cross-origin `403`, the `405` and the
`MCP-Protocol-Version` `400` before `authenticate`, since each depends on the request alone. A `POST` then calls
`authenticate` once, before its body is read, so `initialize`, `ping`, `tools/list` and notifications reach the
principal provider too, and a failed credential is an HTTP `401` problem for each of them, where they were answered.
Admission then enters the request's frame under that principal's key, and the body is read and charged to it (ADR 0036
section 16). A full caller share is HTTP `429` `quota` and a full `maxBytes` HTTP `503` `unavailable`, each "nothing
ran" with `Retry-After: 1`, as problem responses before the body is read, not tool errors: a stated parity gap, since no
message has been read to answer in (ADR 0036 section 16). Every message of the request runs as that principal; no
decision is carried to another request, and nothing is kept between requests.

### 3. Versions and the request cap (M3, M4, M5)

Supported revisions: `2025-06-18`, `2025-11-25` and `2026-07-28` (M5, matching restactd). `initialize` answers the
client's requested revision when supported, else the newest. A `2026-07-28` request may carry its revision in
`params._meta["io.modelcontextprotocol/protocolVersion"]` without a prior `initialize`; the builder follows restactd's
handling. When both are present the `_meta` revision wins over the `MCP-Protocol-Version` header, since it is the
per-request form; an unsupported `_meta` revision is JSON-RPC `-32602`. A request whose
`MCP-Protocol-Version` header names an unsupported revision is HTTP `400`.

A request with no `MCP-Protocol-Version` header is accepted (M4). The MCP transport says to assume `2025-03-26`, which
the draft forbids negotiating; restactd accepts the request and shapes its result by the older rule. Here the request is
treated as `2025-06-18`: the visible effect is the same, structured content only for a JSON object.

Amended 2026-12-24, for [#911](https://github.com/restact/restact-js/issues/911). This replaces the `_meta` precedence and
both unsupported-revision answers above. The sources are three texts of `2026-07-28`: its schema, the sections Request
Metadata and Server Validation of
[Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), and its
[`_meta` rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/index#_meta).

- **What is checked.** When the `MCP-Protocol-Version` header or `_meta` names `2026-07-28`, the header must equal the
  `_meta` revision and `Mcp-Method` must equal `method`, on every method, `initialize` and unknown ones included.
  `Mcp-Name` must equal `params.name` on `tools/call` and `prompts/get`, and `params.uri` on `resources/read`. The core
  serves neither of the last two, and checks them because the revision does.
- **How values compare.** Exactly and with case, after HTTP removes the whitespace around a field. `Mcp-Name` may be
  `=?base64?…?=`, with the markers in lowercase, and is decoded first. Unpadded or non-canonical Base64, bytes that are
  not UTF-8, a character outside ASCII and a field sent twice are refused, so that a gateway and the core cannot read
  two names from one request. `Mcp-Method` has no encoded form.
- **The refusal** is HTTP `400` with JSON-RPC `-32020` (`HeaderMismatch`) and the request's id. Its message names the
  field and repeats no value. A `2026-07-28` header with no revision in `_meta` is `-32602` at HTTP `400` instead, since
  the revision gives that code to a request without a required `_meta` member. A `_meta` revision that is not a string
  gets the same.
- **An unsupported revision,** in the header or in `_meta`, is HTTP `400` with `-32022`
  (`UnsupportedProtocolVersionError`) on every method, with `supported` and `requested` in `data`. `requested` is cut
  after 64 characters. When the other place names `2026-07-28`, the two differ and the answer is `-32020`.
- **`initialize` and notifications.** `2026-07-28` has no handshake and sets no header rules for a notification. Both
  keep the Problem Details `400` for an unsupported header, and an unsupported `_meta` revision on them is not read, so an
  older client's `initialize` gets the answer it got.
- **Older revisions.** A request that names `2025-06-18`, `2025-11-25` or no revision is served as before. `Mcp-Method`
  and `Mcp-Name` are not read, and `_meta` still wins over the header between the two older revisions.
- **Order.** The check needs the body, for the values and for the id. So it follows the cross-origin `403`, the `405`,
  authentication, the size cap, admission and the JSON-RPC envelope. It comes before every refusal about the write
  scope of a `POST`, the tool lookup and the argument checks. Those answers depend on the method and the tool, which the
  headers dispute, and a `Restact-Write-Scope` echo would say that a scope was applied. An unsupported revision with a
  refused credential is now `401`, where it was `400`.

Amended 2026-12-24, for [#917](https://github.com/restact/restact-js/issues/917). This replaces "else the newest" above. The
sources are the text of `2026-07-28` ([overview](https://modelcontextprotocol.io/specification/2026-07-28/basic/index),
[versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
[discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover),
[caching](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching)) and its
[JSON schema](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.json), which
decides names and what is required.

- **Methods.** A `2026-07-28` request may call `server/discover`, `tools/list` and `tools/call`. Every other method is
  HTTP `404` with `-32601`, `initialize` and `ping` among them, which the revision removed. The older revisions keep
  `-32601` at HTTP `200`, for `server/discover` too.
- **`_meta`.** A `2026-07-28` request whose `_meta` has no `io.modelcontextprotocol/clientCapabilities`, or one that is not
  an object, is HTTP `400` with `-32602`. The core never needs a client capability, so it checks only that the member is
  there. This follows the header checks and the revision's own `-32602`, and precedes the write scope, the method and
  the tool. `clientInfo` is optional and not checked.
- **`server/discover`** comes after authentication, admission and the size cap, as every message does. It answers the
  three revisions, `{ tools: {} }` and, in `_meta`, the server's name and version. All of it is constant: it reads
  neither the principal nor a store, so it can reveal nothing about verbs or objects. `listChanged` is left out, since
  the list never changes while the server runs and the facet sends no notification.
- **`resultType`** is `"complete"` in every `2026-07-28` result, tool errors included. No tool asks the client for input.
- **Cache hints.** The revision requires `ttlMs` and `cacheScope` on `server/discover` and `tools/list`, and defines them on
  no result of `tools/call`.
  - `cacheScope` is `"public"` on both. The word lets a gateway store the answer and give it to any other user, so it is
    right only where no byte depends on the caller. Both answers are built from constants in `mcp.ts`, and the draft
    requires `tools/list` to be the same for every caller (M§mcp-facet). A cached copy can reach a caller whose own
    credential would be refused. It tells them what this repository publishes, and the draft lets a server answer
    `tools/list` without authenticating. Every `tools/call` still authenticates.
  - `ttlMs` is five minutes on both, the figure of the revision's own `tools/list` example. The answers change only when
    the server runs another version of the core, and nothing tells a client that they did, so the figure bounds how
    long it holds the old one. A client that acts on an old copy gets `-32602` for a tool that is gone or `-32022` with
    the revisions that remain, and nothing runs.
  - A tool result carries neither member. `list_verbs` and `get_object` depend on the caller, and a client should read
    an absent `ttlMs` as `0`. An answer that ever reads the principal must not take these hints: it is `"private"` with `0`.
  - restactd answers `"private"` with `0` for its own fixed list, to be conservative. Both are allowed.
- **`initialize`** answers `2025-06-18` or `2025-11-25` when asked for it, and `2025-11-25` for anything else. Both of those
  revisions say that a server which does not support the requested revision must answer another one it supports, and
  should answer its latest. `2026-07-28` has no handshake, so for `initialize` the latest is `2025-11-25`. A client that
  took `2026-07-28` from the handshake would go on with the version header alone and be refused. An `initialize` that
  itself names `2026-07-28` in the header and `_meta` is a request of that revision, and is `404`.
- **An error whose id could not be read** leaves `id` out when the `MCP-Protocol-Version` header names `2026-07-28`: the
  schema has a string, an integer or no member. The older revisions keep `null`, as JSON-RPC 2.0 has it.
- **Older revisions.** `packages/core/test/mcpOlder.json` holds the answers recorded before this change, and the tests
  compare them byte for byte through the core and both adapters.

The body is read before authentication, bounded at `maxRequestBytes`, default 4 MiB, restactd's figure (M3). A
`Content-Length` over the cap, or a body that outgrows it, is HTTP `413 payload-too-large` as a problem response, not a
tool error, as in restactd. This is a stated parity gap: verb input between the cap and `MAX_INPUT` (12 MiB) runs over
HTTP and is refused over MCP. A host that wants larger tool inputs raises `maxRequestBytes`, and accepts that much
reading before the caller is known.

Amended by ADR 0036 (2026-12-04): the body is read after authentication and admission, and charged to the caller's share
as it arrives, so a host that raises `maxRequestBytes` accepts that much reading from a known caller or from the
anonymous share. A declared `Content-Length` is checked against the cap after authentication. The cap, its `413` and the
parity gap stay. A body beyond the caller's whole share, possible only when `maxRequestBytes` is raised above it, is
`413` as well (ADR 0036 section 18), with a detail that tells the two apart.

### 4. Tools

The four tool definitions are constants in `mcp.ts`. Each `inputSchema` has `additionalProperties: false` and admits
only the draft's members:

- `invoke_verb`: `route` (string, required), `input` (object, optional).
- `list_verbs`: no members.
- `list_objects`: `prefix` (string), `pageSize` (integer, minimum 1), `pageToken` (string), all optional.
- `get_object`: `path` (string, required).

Descriptions are fixed and name no verb or object. Arguments that fail the schema are a tool error with a `400
invalid-input` problem.

### 5. A tool call runs the HTTP path

`tools/call` calls `authenticate` with the `/mcp` request, exactly as for HTTP. A provider refusal becomes a tool error
carrying the `401` problem; the HTTP status of the `/mcp` response stays `200`.

Amended by ADR 0036 (2026-12-04): `tools/call` no longer calls `authenticate`; it runs as the principal that the request
was authenticated as before its body was read (section 2). A failed credential is therefore an HTTP `401` problem, with
its `www-authenticate`, before any byte is read, not a tool error inside a `200`; M§mcp-facet allows either. Each
message still gets the JSON-RPC checks, the schema check, the write scope's `400` tool error on a tool other than
`invoke_verb` (ADR 0035 section 7, now after authentication), and each tool's own refusals as tool errors carrying the
problem the HTTP request would get. An `invoke_verb` call runs in the request's admitted frame, and a refusal raised
inside it, such as a composed child's `quota`, is a tool error with no `Retry-After`. Section 8's parity test of a bad
credential compares an HTTP `401` with an HTTP `401`.

Neither `route` nor `path` is percent-decoded (M6, as restactd). Each tool then calls the internal function its HTTP
equivalent reaches, so policy, quota and refusal order are shared, not copied:

- `list_verbs`: `verbEntries(verbsCtx, p)`, returned as `{ verbs }`.
- `get_object`: the leading `/` of `path` is optional. The path is checked with the same grammar and length cap as a
  request path, without decoding, and read through `serveObject`'s `GET` with no conditional fields. A path that
  names a verb (`a:v`, `a:v/code`) is `400 invalid-input`: an object read runs no verb. `""` and `/` name the `act`
  root, answered after authentication as HTTP answers it.
- `list_objects`: core lacks `object-listing`, so a tool error with `501 unsupported-feature`.
- `invoke_verb`: `a/:x` is accepted as the route `a:x`, as on `/act`. Refusals match HTTP: a `.` or `..` segment is
  `400 invalid-input`, an over-long route `400 invalid-input` with the cap's `detail`, a route naming no addressable
  object `404 not-found`, a route with no verb the `404` core's HTTP gives for it (restactd says `verb-not-deployed`;
  core's HTTP answer wins, since parity is with this server). A route with a prop or extra segment (`a:v/x`,
  `a:v/code`) is the tagged `404` (`restact_verb` set), and an object-shaped route a plain `404`; an anonymous caller
  gets `404` there too, as no equivalent HTTP invocation exists. The verb is resolved as §Verb Resolution does.
  A function runs as a `GET` would and an action as a `POST`, with `input` serialized as the JSON input. The builder
  reaches the inner invoke path and applies `tagged` as `serveVerb` does, so a refusal carries `restact_verb`.
  `core.invoke` is not used: it does not know function from action and returns an `InvokeResult`, not the HTTP outcome.
- An HTTP verb (`http=true`) through `invoke_verb` runs with the synthetic request of H§http-request: no header fields,
  no query, the method its kind implies. It never sees the `/mcp` request's fields, so its frame is not the root
  `entryView` of an HTTP entry. Its result is section 6's HTTP-verb form.

### 6. Results

A non-HTTP-verb result is the HTTP `Response` the functions above return, converted once (restactd ADR-0153):

- status `>= 400` with `application/problem+json`: tool error, `structuredContent` is the problem object, and one text
  item holding the same JSON.
- success with a JSON media type: under `2026-07-28` any JSON value is `structuredContent`; under the older revisions
  only a JSON object is. One text item carries the raw bytes in every case, unrewritten.
- success, valid UTF-8, not JSON: one text item.
- success, not valid UTF-8: base64 in an `image` item for `image/*`, an `audio` item for `audio/*`, else an embedded
  resource whose `uri` is the absolute URL of the equivalent HTTP request, percent-encoded; `mimeType` is the response's
  media type with its parameters, or `application/octet-stream`.

An HTTP verb's result follows H§http-entries: structured content is the server-written `{status, location?, body?}`,
never the verb's body; a status of `400` or more is a tool error; the first text item begins "the verb answered NNN";
a body that is not valid UTF-8 goes in a second content item; `_meta["restact/http-response"]` is set. restactd's
`http_verb_result` is the reference.

### 7. ADR 0011 amendment

ADR 0011 section 9 promises the facet "the table's code for 400 or more", which H§http-entries contradicts. This
change amends section 9 to point at section 6 above.

### 8. Tests

- Conformance (`packages/hono/test/conformance`) with `mcp: true`: the pinned restact-conformance's MCP checks run in
  the second pass, with `httpVerbs` on (ADR 0008).
- Black-box through `core.fetch` (`packages/core/test/mcp.test.ts`): the token only with `mcp` set; `/mcp` `404`
  without it; `GET` `405`; cross-origin `POST` `403` before the provider is called; `tools/list` the same for
  anonymous and authenticated callers; `413` over `maxRequestBytes`; a repeated member `400`. The Hono and Express
  adapter tests (`mcp.test.ts` in each) cover the forwarding of `/mcp`, the `405` and the size cap over HTTP.
- Versions (`mcp.test.ts`, `mcpTools.test.ts`): each supported revision negotiates; an absent header is accepted; an
  unsupported header is `400`; a non-object JSON result is structured only under `2026-07-28`.
- Parity (`mcpTools.test.ts`): for each tool, the same principal's HTTP request and tool call give the same status,
  problem code and body, including a policy refusal, a `401` with a bad credential, each `invoke_verb` refusal above,
  and a verb returning non-JSON and non-UTF-8 output. Routes and paths holding `%` reach the same thing they would as
  raw names.
- HTTP verbs (`mcpHttpVerbs.test.ts`): the verb sees no header field of the `/mcp` request; the H§http-entries result
  shape for a 2xx, a 3xx with `location`, a `4xx` and a non-UTF-8 body.
- A credential carries no decision across two `tools/call` requests (`mcpTools.test.ts`).

## Alternatives

- A separate `@restact/mcp` package (section 1).
- The MCP SDK: it adds zod and ajv to a package with one dependency, its server is session-oriented where the draft
  asks for none, and its workerd support would need proving (section 2).
- A tool per verb: forbidden by the draft.
- Authenticating before reading the body, with the cap at `MAX_INPUT`: no parity gap, but it reorders `serve` and
  differs from restactd; a configurable cap covers the need (M3).
  Amended by ADR 0036 (2026-12-04): authentication now comes before the body is read, for admission; the cap stays
  `maxRequestBytes` (M3).
- Refusing `mcp` together with `httpVerbs`: two documented options would fail together at startup (M1 keeps HTTP verbs
  in scope).

## Consequences

- `Core` gains no method; `CoreOptions` gains one member. The adapters change nothing, since `/mcp` is a path under
  the base they already forward.
- `list_objects` turns on by itself when core gains `object-listing`.
- Docs: core's README gains an "MCP" section with `maxRequestBytes` and the parity gap; the root README lists
  `mcp-facet`; ADR 0011 section 9 is amended.
