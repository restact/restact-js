# 0011. HTTP verbs and webhook verification

[Decision records](README.md) · [HTTP verbs](../../packages/core/README.md#http-verbs)

Status: Accepted, 2026-11-15, for #74. Pre-release; rulings N5 to N8 (Nathan, 2026-11-12), N11 and N12 (Nathan,
2026-11-14). Tasks T0 to T6 are done: T0 (PR #123, pin nightly-20261114, ADR 0002), T1 and T2 (PR #77), T3 and T4 (PR
#78), T5 (PR #144) and T6 (this record's close and the READMEs; its PR also closes #140, #146 and #147). Accepted first
2026-11-12; amended 2026-11-14 for `interfaces` (#52, section 10), N11 and N12. T0 landed 2026-11-14, pin
nightly-20261114 (ADR 0002).

Amended 2026-11-15: restact/restact#131, #134 and #142 were answered (restact#135 and #145), which supersedes N6 and
the non-HTTP part of N11 and N12. Sections 4, 5 and 11, the rulings and the tests below describe the answered state; the
rulings keep their words and are marked. See "Amendment, 2026-11-15" before the tests.

Amended by [ADR 0039](0039-active-properties.md) (2026-12-06), for #532: with the `accessors` option on, accessor names
can be deployed and bare object paths dispatch to them. Section 9's "accessor dispatch is not served" and the accessor
notes in the deploy section hold only with the option off, except the status rule: the frame checks a status against the
verb's name whatever the option (ADR 0039 section 5), so "cannot arise" in the accessor rules is false with the option
off too, for a record another writer stored at an accessor name.

Amended by ADR 0025 (2026-11-25): sections 3, 9 and 10: the `httpVerb` in discovery and `meta` is the parse the frame enforces; a stored record whose `httpVerb` has a `verify` member is held `501` and left out of discovery; and the hold of section 9, "at the `requires` step", comes after authority and before the `requires` check.

Amended 2026-12-22, for #749: section 3's stored shape gains `httpProduces`, the `http_produces` list as sent, which a
redeploy that keeps the declaration reads (Nathan Byrd's ruling of 2026-12-22).

Amended 2026-12-23, for #706: sections 2, 6 and 10 gain the relative `Location` (form 3) and the token
`verb-relative-location`. See "Amendment, 2026-12-23 (#706)".

Amended 2026-12-26, for #706: sections 2, 4 and 10 gain `request.apiRoot()` and the token `request-api-root`. See
"Amendment, 2026-12-26 (#706)".

Amended 2026-12-26, for #689: sections 2, 3, 4 and 10 gain declared query parameters (`request_query`, `request.query`,
`request.queryAll`) and the token `verb-http-query`. See "Amendment, 2026-12-26 (#689)".

Amended by ADR 0029 (2026-12-03): section 2's fixed deny gains `idempotency-key`.

Amended by [ADR 0035](0035-write-scope.md) (2026-12-04), for #323: section 2's fixed deny of request fields gains `restact-write-scope`, and the response field of that name is outside the allowlist a verb may set. The core owns the field.

Amended by ADR 0033 (2026-11-30), for #166: section 12's cost bullet says the webhook account is separate from the `ownerQuota` caps.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: a verified delivery of a verb that runs as its
owner runs as that owner's attenuated principal, not the anonymous one (ADR 0038 section 8). The authority bullet holds
for a verb that runs as its caller.

Amended 2026-12-27, for [#982](https://github.com/restact/restact-js/issues/982) and
[#983](https://github.com/restact/restact-js/issues/983): section 12. `webhook-verification` needs the `secrets` option in either
form and not the token `secrets-management`, which a host's own lookup does not advertise. No path is a mount: a key is a secret
at `/secrets` ([ADR 0030](0030-secrets-mount.md)) or comes from that lookup. See the two amendments of 2026-12-27 in
[ADR 0032](0032-webhook-verification.md).

Amended by [ADR 0045](0045-failure-detail.md) (2026-12-22), for #704: section 1's minted `invalid-verb-response` row
answers a fixed `detail` for a `handle` return whose shape is wrong, and the runner's message goes in `restact_failure`
to a caller who may replace the failed verb's code.

## Context

The HTTP Verbs extension lets a verb deployed with `http=true` read the request header fields it declared and set its
own status, four response header fields and a content type, under fixed rules (`verb-http-handler`). A second token,
`webhook-verification`, has the server check a webhook signature before the verb runs. Restactd implements both
tokens. The conformance job (#33) runs the pinned binary's `OPT/HTTPV-` checks for `verb-http-handler` in a second
pass (ADR 0008, #191); it selects none for `webhook-verification`.

References: "H§x" is a section of `draft-byrd-restact-http-verbs-00.md`, "§x" one of
`draft-byrd-restact-protocol-00.md` and "C§x" one of `draft-byrd-restact-connectors-00.md`, all by section anchor at
restact/restact 254f20b. restactd references are to `wit/http.wit`,
`spec/decisions/0161-http-shaped-verbs-in-the-reference-host.md` (ADR-0161) and its plan
`spec/decisions/board-0161/plan.md` at 2bfea3d7.

What restact-js has today, which bounds this design:

- The pinned runner is restactd's `js_runner.wasm` at 58c2d805 (ADR 0002). It is never patched; a gap is a restactd
  issue and arrives here as a re-pin.
- The core supplies one import, `compose` (ADR 0010). No verb can write an object, publish an event, read an identity,
  call a model or reach the network. Composition runs only on the Node pool.
- `Idempotency-Key` and `Prefer: respond-async` are ignored (ADR 0009 section 6). Amended by ADR 0029 (2026-12-03):
  `Idempotency-Key` is honored when `createCore` has `idempotency`.
- The grammar refuses the reserved names `get`, `list`, `set`, `create`, `update`, `delete` and `on*` (`path.ts`), so no
  accessor verb or lifecycle hook can be deployed. There is no MCP facet, subscription or schedule.
- The seam is a Fetch `Request` (ADR 0004). Every Fetch runtime combines repeated field lines into one value joined by
  `, ` before the core sees it.

A verb, an object value and a request are untrusted. Host code and the operator's configuration are trusted.

## Decision

### 1. The pinned runner cannot carry `verb-http-handler`

`wasm-tools component wit packages/runner/vendor/js_runner.wasm` shows a world that imports `types`, `llm`, `event`,
`object`, `identity`, `compose` and `host` of `rest-act:plugin@0.1.0` and exports only
`invoke: func(input: payload) -> result<payload, invocation-error>`. It imports neither `request` nor `response`
(H§http-guest), and its frame knows modes `0x01` and `0x02` only (`frame.ts`). A verb on it has no channel to read a
header field, since its input is its only inbound data, and no channel to set a status, a field or a content type,
since its only outbound data is the payload or an `invocation-error`. Anything else would be a convention restact-js
invents, which section "Alternatives considered" rejects.

What restactd must add is already decided there: ADR-0161 D16, task T12 of its plan (restactd#975). The WIT interfaces
and the four `-http-handler` worlds landed in T1 (restactd#1350, merged 2026-11-11), and the JS runner is bound to the
superset world `plugin-object-compose-event-llm-http-handler` with no script surface yet. T12 adds:

- the `request` and `response` globals (`request.method()`, `request.header()`, `response.setStatus()`,
  `setHeader()`, `setContentType()`) in both frame modes;
- frame mode `0x03`, in which the runner calls the script's `handle(input)` when it defines one and applies the
  returned `{status, headers, body}` through the setters, and otherwise calls `invoke(input)`;
- a rebuilt runner and its pins.

On 2026-11-12 T12 has no pull request. restact-js needs a `runners` artifact built at or after T12's merge, pinned by
the ADR 0002 process (task T0 below). No restactd issue is filed for it: restactd#975 tracks T12.

Amendment line, 2026-11-14 (T0): `RUNNER_CODES` is the runner's list at `1f40d0d`, `cpu-budget`, `memory-limit`,
`internal` and `invalid-verb-response` (`script-runtime` and `script-frame` became `internal`), and `internal` joins
the frame's hard failures in section 4. `settle`'s minted table gains `invalid-verb-response`: `500`. N12 records the
refusals `method()` and `header()` throw as the frame's answer.

At the re-pin, `@restact/runner` changes in these places and nowhere else:

- `pluginFunctions` gains `request: ["method", "header"]` and `response: ["setStatus", "setHeader",
  "setContentType"]`, with stand-ins as for the other interfaces.
- `encodeFrame` admits `FRAME_HTTP = 0x03`, the value restactd's `frame.rs` uses after T12.
- `invoke` and `invokeSync` take `http?: boolean` and frame the call with `0x03` when it is `true`; the pool posts it
  to the worker. Both drivers set `readonly httpFrames = true`.
- jco lowers a thrown `{ code, message }` to `err` only for a function with a `result` type. `method()` has none, so a
  throw there ends the invocation. In a core without the token the core's `method()` throws `unsupported-feature`
  (checked first); in a verb that is not an HTTP verb it records the trap and throws a plain `Error` (section 4).
- If the T12 runner reports a malformed `handle` return as its own tagged `invalid-verb-response`, that code joins
  `RUNNER_CODES` and `settle`'s minted table answers it `500`. The re-pin checks first that a verb returning
  `{ code: "invalid-verb-response" }` itself is not marked minted.

### 2. The switch, the ceiling and the fixed deny

H§http-request, H§http-rule-kinds, H§http-reference-defaults.

- `createCore` gains `httpVerbs?: { requestHeaders?: readonly string[]; redirectOrigins?: readonly string[] }`. Without
  it the core advertises none of these tokens (N5). With it the core advertises `verb-http-handler` and, always beside
  it, `verb-relative-location` (section 6), `request-api-root` (Amendment, 2026-12-26, #706) and `verb-http-query`
  (Amendment, 2026-12-26, #689), and `createCore` throws a
  `TypeError` when `runner.httpFrames !== true`: a runner without the interfaces cannot frame an HTTP verb's call or
  carry its header reads and setters, so the token would promise what no verb could do (H§http-features).
- The ceiling is the reference default (`accept`, `accept-language`, `content-type`, `x-hub-signature-256`,
  `x-github-event`, `x-github-delivery`, `x-github-hook-id`, `stripe-signature`, `x-slack-signature`,
  `x-slack-request-timestamp`, `x-slack-retry-num`, `webhook-id`, `webhook-timestamp`, `webhook-signature`) plus
  `requestHeaders`. The default is restactd's, so a deploy URL that declares one of these names deploys on both
  servers. Names are exact RFC 9110 tokens, stored lowercase; a pattern or a name that is not a token throws.
- The fixed deny is `authorization`, `proxy-authorization`, `cookie` and `cookie2`; the principal provider's
  `identityFields` (ADR 0006: the fields identity is read from); the ten proxy fields H§http-request lists; and the
  connection-specific fields `connection`, `proxy-connection`, `keep-alive`, `te`, `transfer-encoding` and `upgrade`
  (RFC 9110 §7.6.1); and `idempotency-key`, added by restact-js (ADR 0029, 2026-12-03), which the core owns when
  `idempotency` is set. A name in `requestHeaders` that is on the deny throws: the server refuses to start. A default name
  that is on the deny, because a provider reads identity from it, leaves the ceiling without a word.
- `redirectOrigins` are the origins of the `listed-origins` grant. Each must be an `https` origin that serializes to
  itself (`new URL(o).origin === o`), or `createCore` throws. The list is empty by default and there is no other
  redirect switch (H§http-location).
- The startup notice of verbs that a lowered ceiling affects is a SHOULD and is not done; the route's `501` names the
  field (section 5).

### 3. Deployment

H§http-deploy, H§http-content-type, H§http-entries, §deployment.

`POST /act/modules` recognizes `http`, `request_headers`, `http_produces` and `redirects` only while `verb-http-handler`
is advertised. Elsewhere each stays an unrecognized parameter, `400` naming it (H§http-features). `request_query` joins
them, and the stored shape gains `requestQuery` (Amendment, 2026-12-26, #689).

- `http`: `true` or `false`, exactly.
- `request_headers`: split on `,`, never trimmed; an empty value declares none. Each entry is a token, compared
  lowercase, at most 16 names as written, duplicates included; duplicates are then merged.
  The checks run in restactd's order: the count of names as written first ("request_headers names more
  than 16 header fields"), then each name's syntax ("request_headers must be a comma-separated list of header field
  names"), then the ceiling and the deny. Every detail starts with `request_headers`, and the allowlist refusal reads
  "request_headers: '<name as written>' is not in this server's request-header allowlist", the same for a deny name
  and a name outside the ceiling. `errors[].source.parameter` names `request_headers` for each.
- `http_produces`: split on `,`. Each entry is one media type that is a legal header value (the `produces` check of
  ADR 0009 section 8) and whose essence is not `application/problem+json`, `application/problem+xml` or
  `text/event-stream`. At most 16.
- `redirects`: `none` (the default), `same-origin` or `listed-origins`.
- Any of the last three without `http=true` is `400` naming it. An HTTP verb whose `produces` is one of the three
  server types is `400` naming `produces`.
- An accessor name with `redirects` other than `none` is `400` naming `redirects` (H§http-deploy); any other accessor
  name stays `400` naming `verb`.
- An HTTP verb's `calls` edges are recorded `function`, as a function's are, and an edge that resolves to a deployed
  action is `400` `invalid-call-graph` naming `calls` (ADR 0010 section 1, run for every HTTP verb). `compose-patterns`
  is not advertised, so no `*:` edge exists to refuse.

These are `400`s and sit with the other `400`s of a deploy, before its `415` and `501` (ADR 0009, ADR 0010). The record
stores `declarations.httpVerb = { requestHeaders, produces, redirects, httpProduces }`: the declared names sorted, then the declared
`produces` type, if any, followed by the `http_produces` types not already listed, then the grant. When none is declared,
discovery, `meta` and the frame put the default of the current code first
([ADR 0046](0046-script-produces-default.md)). `httpProduces` is the `http_produces` list as sent, present only when the
parameter was sent. Discovery and `meta` never show it; a redeploy that keeps the declaration reads it
([ADR 0032](0032-webhook-verification.md) section 4). A verb that is not an HTTP verb has no `httpVerb` member. `PUT …:verb/code` keeps it and a
redeploy re-declares it, which `replaced()` and `serveModules` already do (H§http-deploy last paragraph).

The accessor rules (no `3xx`, `201` only for `create`) cannot arise: the grammar refuses accessor names (a redirect
grant on one is refused naming `redirects` first). A component that imports `request` or `response` without the `http`
declaration is refused at deploy (ADR 0015 section 3 step 4.2, H16): `403` on a core without `verb-http-handler`, and
the `400` naming `http` that H§http-guest asks for on a core with it (amended 2026-11-20, Nathan). A component
deployed with `http=true` is an HTTP verb and runs in mode `0x03` (ADR 0015 section 4).

### 4. The frame

H§http-guest "Frames" and "Setters", H§http-request "Which frame sees the request".

The `request` interface also has `query` and `queryAll` (Amendment, 2026-12-26, #689).

`runVerb` builds one frame per invocation, holding the request view and the response state, and passes the runner the
`request` and `response` interfaces beside `compose`. Illustrative only:

```ts
// Sketch, not the implementation.
type View = { method: string; fields: ReadonlyMap<string, string> | null }; // null: the synthetic request
type HttpState = {
  status?: number;
  fields: Map<string, string>;
  contentType?: string;
  refused?: string;
  trap?: string;
};
```

- The root of an HTTP request is the only frame given a real view: `serveInvoke` passes the method and the declared
  fields it read at entry (section 5). Every other frame, a composed child or a `core.invoke` call, gets the synthetic
  view: no fields, and `GET` for a function or `POST` for an action. The view is a parameter of that one `runVerb`
  call and never shared state, so no frame reads another's.
- `request.apiRoot()` returns the server's API root path in every frame of an HTTP verb. It is not part of the view
  (Amendment, 2026-12-26, #706).
- `request.method()` returns the view's method in a frame of an HTTP verb. A frame of a verb that is not an HTTP verb
  holds neither `request` nor `response`: any call to `method`, `header` or a setter ends the invocation (H§http-guest,
  answered in restact#145). The import object stays, because the frame's import set is fixed (N11); its functions
  record the trap and throw a plain `Error`, which the runner treats as a host failure that the verb's `catch` cannot
  see (Amendment, 2026-11-15).
- `request.header(name)` matches `name` lowercase against the declared names. A declared name returns its value or
  `undefined` (none), always `undefined` in the synthetic view. Any other name throws `invalid-input` with the detail
  "the field is not declared in request_headers"; the verb can catch it.
- Each setter validates its argument (section 6). A refusal sets `refused` if it is empty, so the first one is kept,
  and throws `invalid-verb-response` with the refusal's detail. A later call replaces an earlier value.
- A frame of a verb that is not an HTTP verb gets the same imports; calling any of them is the trap of the first
  bullet, with the detail "the verb is not an HTTP verb; deploy it with http=true".
- While the token is not advertised, `method`, `header`, `query`, `queryAll` and the setters throw
  `unsupported-feature`, so no code the token covers is emitted (H§http-features). `request.apiRoot()` is the exception: it ends the call `500` `trap`
  (Amendment, 2026-12-26, #706).
- The runner call carries `http: true` for an HTTP verb's frame (mode `0x03`) and nothing otherwise (mode `0x01`).

At the frame's boundary the outcome is decided in this order, after a failed object read, which outranks all of
them (ADR 0013 section 5):

0. A call of `request` or `response` by a verb that is not an HTTP verb: `500` `trap` with that detail. It wins over
   every later outcome, a timeout included, because the call recorded it first, and the verb's `catch` does not run.
1. A trap or limit failure (`trap`, `timeout`, `cpu-budget`, `memory-limit`) or a runner failure (`unavailable`,
   `host-error`, `internal`), minted: settled as ADR 0009 section 5. H§http-guest lets a trap or
   limit failure outrank a refused setter; the runner's own failures are not the verb's either.
2. A refused setter: `500` `invalid-verb-response` with the first refusal as its detail, whatever the verb returned.
   The refusal is `500` even when the verb catches the setter's throw. The refusal of `header()` of an undeclared name
   is not a setter's (N12): it is recorded as the pair it throws, `422` `invalid-input` with its detail, and answers
   only when that pair is the verb's final error. A verb that catches it carries on, and its own return is the answer.
3. Any other error return: settled as today, a Problem Details response.
4. A success of an HTTP verb: the assembled checks of section 6. A refusal there is `500` `invalid-verb-response`;
   otherwise the frame's outcome is `{ status, fields, contentType, body }`.
5. A success of another verb: as today.

### 5. Request header values

H§http-request "Values" and "A lowered ceiling".

At a route entry of an HTTP verb, after `execute` and `requires` (ADR 0009 section 2, steps 5 and 6) and before the
input is read (step 7):

1. A declared name that is no longer in the ceiling, or is now on the deny, is `501` `unsupported-feature` before the
   verb runs. The detail names the field and `httpVerbs.requestHeaders`, unless the name is on the deny, when it names
   neither. The verb stays in discovery with its descriptor unchanged.
2. For each declared name the request carries, the core reads `request.headers.get(name)`, which Fetch has already
   trimmed. A character other than visible ASCII, space and tab is `400` `invalid-input`. A field sent on more than one
   field line arrives combined with `, ` and reaches the verb so (H§http-request "Values", answered in restact#135);
   there is no `400` for it.
3. The values become the root's view.

The combined value is what the Fetch API gives, whether the lines came from one list field or any other. A runtime
that sees the lines apart combines them the same way: `@hono/node-server` appends each raw line to a `Headers`, and
ADR 0004's Express conversion joins `req.rawHeaders` the same way, so one request is answered alike on every runtime.
List fields (RFC 9110 and 9111: `accept`, `accept-charset`, `accept-encoding`, `accept-language`,
`cache-control`, `content-encoding`, `content-language`, `if-match`, `if-none-match`, `pragma`, `trailer`, `vary`,
`via`) need no special handling: every field is combined the same way. A verb that needs the lines apart cannot have
them.

These checks come after authority, so a caller who may not run the verb learns nothing of the names it declared. A
composed call and `core.invoke` read no request and run none of them.

### 6. The response rules

H§http-status, H§http-headers, H§http-location, H§http-content-type.

A new pure module, `packages/core/src/http.ts`, holds every rule, as restactd's `response.rs` does. Its inputs are the
verb's kind, its grant, its declared types and the operator's listed origins. Each setter calls it on its argument
alone; `checkResponse` runs the rules that need more than one part. A refusal's detail names the rule and the field
name and never repeats a value.

Status:

- Function baseline `200`, `204`, `302`, `400`, `403`, `404`, `409`, `410`, `415`, `422`; action baseline `200`, `201`,
  `202`, `204`, `303`, `400`, `403`, `404`, `409`, `410`, `415`, `422`. `302` and `303` need a grant other than
  `none`, checked at `setStatus`.
- Every other status is refused with its reason from H§http-status: `1xx`; `401` and `407`; `408`, `421` and `425`;
  `429` and `5xx`; `304` and `412`; `301`, `307` and `308`; `302` from an action or `303` from a function, whose detail
  says which applies; `206` and `416`; anything that is not an integer from `100` to `599`.
- With no status set the status is `200`.

Fields:

- Only `Content-Disposition`, `Cache-Control`, `Content-Language` and `Location`, compared case-insensitively. A value
  is visible ASCII, space and tab. The names and values set total at most 8192 bytes, counted on the verb's values and
  again on the values the server will send, except that a relative `Location` counts only as the verb wrote it.
- `Content-Disposition` is parsed into `inline` or `attachment` and an optional file name from `filename` (token or
  quoted string) or `filename*` (RFC 8187, `UTF-8` only; it wins when both are present). Any other or repeated parameter
  is refused, and so is a decoded name over 255 bytes of UTF-8 or holding `/`, `\`, `"`, `%`, a character of category
  Cc, Cf, Cn, Co, Zl or Zp, or a Zs character other than U+0020 (restact#134). Both names are checked. An empty name is
  dropped: the server sends `filename*` when it is non-empty, else `filename`, else no file name (N13). The server sends
  its own build: the type, then `; filename="<name>"` when the name is printable ASCII, or `;
  filename*=UTF-8''<percent-encoded>` otherwise.
- `Cache-Control` from a function only: a comma-separated list of `no-store` and `must-revalidate`, case-insensitive.
  The refusal's detail names the two directives.
- `Content-Language`: a comma-separated list of language tags, each `alpha{1,8}` followed by `-alphanum{1,8}` parts.
- `Location`: form 1 (a path) is checked as text against every rule of H§http-location, then resolved with the WHATWG
  parser against the fixed origin `https://origin.invalid`. It is accepted when the result keeps that origin and its
  path does not begin with `//`. H§http-location allows any fixed `https` origin and says every one gives the same
  result for this form, so the check does not depend on `Host`. Form 2 (an absolute `https` URL) needs the
  `listed-origins` grant, passes the same text rules plus no `userinfo`, and its WHATWG origin must equal a listed one.
  Form 3 (a relative reference) is a value that is not empty, does not begin with `/`, matches RFC 3986 `relative-ref`,
  passes the text rules of form 1 and is at most 2048 bytes. It is resolved with the WHATWG parser against the fixed
  origin followed by the base: the path and query of the request as the client sent it, with the public prefix
  (`publicBasePath` when set, else `basePath`) in place of the routing prefix. It is accepted when the result keeps the
  origin and its path does not begin with `//`. The text rules apply to the verb's value only, so a `%2F` or `\` that the
  base carries in its query refuses nothing. A value whose first segment (up to the first `/`, `?` or `#`) holds `:` is
  refused, under every grant, and the detail says that such a reference begins with `./`. An `https://` value under
  `listed-origins` is form 2.
  The value sent is the checked serialization, `pathname + search + hash` for forms 1 and 3 and `href` for form 2, in the
  HTTP response and as the `location` of an MCP result. Forms 1 and 2 are checked again for 2048 bytes and a leading
  `//`. A `201` takes forms 1 and 3 under every grant and form 2 under `listed-origins`; a `302` or `303` takes forms 1
  and 3 under `same-origin`, all three under `listed-origins` and none under `none`.
- The base is configuration and the request line; nothing is read from `Host` or a forwarded field. A frame that sees
  the synthetic request (a composed call, an MCP call, `core.invoke`) uses the URL that a request to its own route would
  have, `<public prefix>/act/<route pattern, percent-encoded>:<name>`, with no query. An accessor dispatched from a bare
  object path (ADR 0039) is the root of the request, so its base is the object path the client requested.

Content type: exactly one media type that is a legal header value, whose essence equals the essence of a declared type
(the `produces` type or its default, or one of `http_produces`), parameters kept.

Assembled: a `204` has an empty body; `Location` comes only with `201`, `302` or `303`, so a `202` never has one; a
`302` or `303` needs a `Location`.

### 7. Building the response

H§http-caching, H§http-content-type, §security.

For the root's HTTP outcome the core answers:

- the verb's status and the stored field values;
- `Content-Type`: the type the verb set, else its `produces`, else the default of its code
  ([ADR 0046](0046-script-produces-default.md));
- the hardening of `outputHeaders` after the verb's fields: `nosniff`, the policy, and for a script-capable type other
  than `text/html` a disposition of `attachment`, rebuilt with the verb's file name (§security "Verb output on the
  server's origin");
- for a function, `Cache-Control: private, no-cache` followed by the verb's directives, and `Vary` on `Authorization`,
  the provider's identity fields and the declared names; for an action, `Cache-Control: no-store`;
- for a function's `200` only, `ETag: W/"<hex SHA-256>"` over a length-prefixed framing of the content type, the
  content language, the disposition as sent and the body, and `If-None-Match` and `If-Match` evaluated as ADR 0009
  section 2 does. Any other status ignores both fields and sends the verb's response. A verb that is not an HTTP verb
  keeps the body-only tag;
- the verb's body for every status, `400` or more included (E12, §extensions). It is never Problem Details, since
  section 3 refuses those types, so `tagged()` leaves it alone.

`core.fetch` already strips the body of a `HEAD` answer.

### 8. The commit predicate

H§http-commit, §consistency-txn.

A status of `400` or more is the verb's error return. restact-js supplies no import that writes or publishes, and an
HTTP verb calls functions only (sections 3 and 9), which write nothing. A `4xx` from an HTTP verb therefore has no write
to discard, no `Idempotency-Key` result to withhold, no event to drop, no hook to suppress and, until section 12, no
replay claim to release.

The rule stays an invariant for later work: an import that writes or publishes must, in an HTTP verb's frame and every
frame beneath it, hold its writes and events until the frame returns and commit them only for a status below `400`,
and refuse a conditional write it cannot include in that commit. A test pins that an HTTP verb's frame receives exactly
`compose`, `request` and `response`, so the first writer that is added fails it.

Amendment, 2026-11-19: the `object` import now writes in an HTTP verb's frame under this invariant: bound-object
writes are held and committed only for a status below `400`, and `setAtIf` is refused (ADR 0013, amendment
2026-11-19). Amendment, 2026-11-23: a `setAt` or `removeAt` of another path is held and committed the same way (ADR
0013, amendment 2026-11-23). The first paragraph's "supplies no import that writes" and the pinned import list
describe the state before that change.

### 9. Other entries

H§http-entries, H§http-request, H§http-features.

- A composed call from an HTTP verb to an action is `403` `forbidden-side-effect` at ADR 0010's check 5, and the child
  never runs.
- A composed HTTP child sees the synthetic view. A status below `400` returns its body to the parent; its fields and
  type are dropped. A status of `400` or more throws the composition table's code (`400`, `415`, `422`:
  `invalid-input`; `403`: `forbidden`; `404`, `410`: `not-found`; `409`: `conflict`) with the message
  "the verb answered NNN". The frame's record (ADR 0010 section 5) holds it at that code's own status, `403`, `404`,
  `409` or `422`, so a parent that passes it up answers as if it had returned the code itself. A child refused
  `invalid-verb-response` reaches its parent as any refusal raised in the tree does.
- `core.invoke` is an entry the server starts, so its frame sees the synthetic view. For an HTTP verb it returns
  `{ ok: true, output, contentType, status }` for a status below `400`, and otherwise
  `{ ok: false, status, code, detail }` with the verb's status, the table's code and "the verb answered NNN".
- A stored HTTP verb on a core that does not advertise the token, as in a store shared with another host, is `501`
  `unsupported-feature` naming `verb-http-handler` on every entry, at the `requires` step, and is left out of
  discovery (H§http-features). Amended by ADR 0025 (2026-11-25): the hold comes after authority and before the `requires` check, and a null-`declarations` `500` comes before it.
- Lifecycle hooks, subscriptions, schedules and accessor dispatch are not served (accessor dispatch is served with the
  `accessors` option, ADR 0039, amended 2026-12-06). Each gives an HTTP verb the
  synthetic view and the table's code for `400` or more when it arrives.
- Amended 2026-11-19 for #107: the MCP facet now serves an HTTP verb through `invoke_verb`, with the result form of
  ADR 0017 section 6.

### 10. Discovery and codes

H§http-discovery, H§http-codes, §errors.

- `service.httpVerbs: { requestHeaders }` while the token is advertised: the ceiling, lowercase and sorted, never a deny
  name. `webhookSchemes` joins it with section 12.
- `verb-relative-location` is advertised exactly when `verb-http-handler` is (Amendment, 2026-12-23, #706).
- `request-api-root` is advertised exactly when `verb-http-handler` is (Amendment, 2026-12-26, #706).
- `verb-http-query` is advertised exactly when `verb-http-handler` is, and `httpVerb` carries `requestQuery`
  (Amendment, 2026-12-26, #689).
- A verb's descriptor and `meta` carry `httpVerb` from its declarations (section 3).
- The core serves no OpenAPI document, so the OpenAPI SHOULD has nothing to describe.
- `settle`'s server-only set gains `invalid-verb-response` and `signature-invalid`. A verb that returns either itself
  is `422` `invalid-input` naming it, on every server.
- An HTTP verb's `capabilities.interfaces` lists `rest-act:plugin/request` and `rest-act:plugin/response` while the
  token is advertised, and a verb that is not an HTTP verb lists neither (ADR 0010 section 7, #52): for a source-only
  verb the declaration alone decides (H§http-guest). `request.method()` answers only in the frame of an HTTP verb
  (section 4); it returns the method of the request that started the frame, or the synthetic one, and carries no
  authority. No `world` is emitted (ADR 0010 section 7).

### 11. Adapters

- Hono, now: no change. `c.req.raw` arrives unread with its fields combined, the core builds the whole `Response`,
  and the adapter returns it.
- Express (#67), later: no protocol logic, and the same `Request` as ADR 0004 builds. Its response write copies the
  status and every field and must not go through `res.send`, whose automatic `ETag` and freshness check would add a
  strong tag and answer `304` for statuses H§http-caching excludes. #67's brief carries this.
- CORS stays the host's. A host that exposes response fields to cross-origin scripts should expose
  `Content-Disposition` and `Location`, and must not vary the list by verb (H§http-caching); the core README says so.

### 12. Webhook verification

Amended 2026-12-27, for #982 and #983: the `secrets` option in either form is enough, `secrets-management` is not needed, and
there is no mount. See the amendment line at the top and [ADR 0032](0032-webhook-verification.md).

H§http-webhooks and its subsections, C§secrets-mount, C§egress-codes.

`webhook-verification` is a separate program after #4's secrets mount (N7). `verb-http-handler` does not wait for it.
The core advertises it only while `verb-http-handler` and `secrets-management` are advertised and a durable webhook
store is configured (H§http-features). The decisions the program starts from:

- From #4 it needs: the operator's mount pattern; reference objects under it with `$owner`, an owner-only `$policy`
  from birth and a write-only `value`; a backend that resolves a reference to its key bytes in the core, never in a
  verb, behind a short cache; and the reference's `verifiers` member, written by the reference's owner and compared
  byte for byte (H§http-verifiers).
- Schemes: all four registered ones at once (`github`, `stripe`, `slack`, `standard-webhooks`). They share one
  pipeline and differ in a header parser and a signed-content builder; the registry's vectors test each. Handshakes
  that MAC sender-chosen content are not supported (H§http-handshakes).
- The MAC is WebCrypto HMAC-SHA256 with a non-extractable key, available on every runtime of ADR 0003, compared with
  the decoded candidate in a constant-time loop over 32 bytes. No dependency is added.
- The store seam extends ADR 0005 with a `WebhookStore` (illustrative): `durable: true`, `claim(identity, holder,
  leaseUntil, retainUntil)` answering claimed, in flight, accepted or full in one atomic step; `accept` and `release`
  by holder; and `charge(owner, window)`, an atomic count against the owner's bound. `memoryStore()` is not durable and
  never enables the token (H§http-replay: kept across a restart).
- The identity is the SHA-256 of a length-prefixed framing of the verb's route as defined, the reference path and the
  computed MAC (H§http-replay), so the raw MAC is never stored. Retention is the timestamp plus 360 seconds for a
  scheme with one and 72 hours from acceptance for `github`, the reference defaults. A claim's lease is the tree's wall
  limit plus a margin, after which a crashed holder's claim lapses.
- Cost (E13, H§http-webhook-cost): the webhook account is its own account, separate from the `ownerQuota` caps on stored
  objects and verbs (ADR 0033), and it cannot draw on the owner's own compute. Its bound is a count of deliveries per
  owner per day, 65536 by default, held by `charge`; each delivery is also bounded by its wall limit and heap.
  Exhaustion is `429` `quota` with a detail naming the webhook account, and the claim is released.
- Authority: restact-js has no `runs-as-owner`, so a verified delivery runs as the anonymous principal
  (§exec-identity).
- The owner's `read` on the reference is evaluated for a principal holding only the owner's subject, since restact-js
  holds no record of another principal's roles or claims. A reference that grants its reader through a role fails
  closed with the step 5 `503` (Q3).
- The entry gate: a composed call and `core.invoke` to a verify-gated verb are `403` `forbidden` with the detail "this
  verb accepts only signed deliveries at its own route", and so is a request whose path reaches the verb by
  inheritance or through `{id}` (H§http-entry-gate, H§http-verify-order step 2).
- Adapters: Hono hands the core the body unread, and ADR 0004's Express rules accept only bytes as sent, so the MAC is
  computed over the content as received. A runtime that decodes `Content-Encoding` before the application sees the
  body fails such a delivery closed, with `mismatch`.

The pipeline's order, the deployment invariants, the failure answers and the audit record are in
[ADR 0032](0032-webhook-verification.md).

## Threat model

| Attacker controls             | Gains                                                                                                                                         | Why it stays within the caller's authority                                                                                                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code                 | a status in its kind's baseline, four fields under fixed rules, a declared type, its body; the declared fields of the request that started it | it never reads `Authorization`, cookies, identity or proxy credential fields; a child or `core.invoke` frame reads nothing; it cannot claim a server refusal (`401`, `407`, `429`, `5xx`, Problem Details types, the two new codes); it makes a function's answer less cacheable, never more |
| a verb, as deployer           | which ceiling names it reads, which types it may set, its redirect grant                                                                      | the ceiling and listed origins are the operator's; every choice is in the descriptor; an HTTP verb cannot call an action                                                                                                                                                                     |
| a request                     | the method and every field value, repeated lines included                                                                                     | the principal comes from the provider; a repeated or malformed declared field is `400` before the verb runs; the view is per frame                                                                                                                                                           |
| an object value               | nothing new                                                                                                                                   | no import reads an object, and no rule reads one                                                                                                                                                                                                                                             |
| a composed HTTP child         | its status, as seen by its parent                                                                                                             | the parent gets a fixed code and the body, never its fields                                                                                                                                                                                                                                  |
| a webhook sender (section 12) | a run of the verb as the anonymous principal, once per signed delivery                                                                        | only with a MAC under a key bound to the route; the key never reaches a verb; receiver-side failures share one `503`; cost is bounded per owner                                                                                                                                              |

Header leakage. The ceiling is the primary control and the deny the backstop (H§http-request). A verb owned by mallory
and run by alice reads only fields in alice's request that the operator put in the ceiling. Today a verb also has no
way to send what it read anywhere but back to alice: no writes, no events, no network, and log lines go to the host.
Object writes or egress (#4) would open that path, which is why the ceiling stays narrow and its default holds no
credential.

Response splitting. A field value is checked for visible ASCII, space and tab before it reaches `Headers.set`, the
names are a fixed four, `Content-Disposition` is the server's own build, and the content type passes the `produces`
check. No verb byte can end a field or start one.

Open redirects. The default grant is `none` and the listed origins are empty. Form 1 is checked as text and as the
WHATWG parser reads it, and the value sent is the checked serialization, so the vectors of H§http-location hold for
every client. A `same-origin` redirect can still point at the host application's own paths on a shared origin
(§security "A server that shares its origin"); the grant in the descriptor shows it.

Cache poisoning. A function's answer is always `private, no-cache` with `Vary` on the credential, the identity fields
and the declared names. A verb adds only `no-store` or `must-revalidate`, never `max-age`, `public` or `s-maxage`. The
entity tag covers the three representation fields as well as the body, and preconditions run only on `200`.

Writes on error. None exist (section 8); the invariant and its test keep it so.

Replay. Section 12: the identity is signed material only, kept across a restart, claimed before the run and released
only when the verb cannot have committed.

None of these gives a verb more than the caller's authority: it runs as the caller (or, for a delivery, as the
anonymous principal), with no import that carries authority besides `compose`.

## Runtimes

`verb-http-handler` needs no async import: `request` and `response` are synchronous and read no store. It therefore
runs on every driver of ADR 0003, the Node pool and the in-process driver on Node, Deno, Bun and workerd, once the
re-pinned runner is loaded there; composition stays pool-only (ADR 0010). A Dynamic Workers driver (#16) needs only to
carry the frame mode and the two interfaces. The `, ` rule of section 5 gives one answer on every runtime. Node
runs the full suite; Deno, Bun and workerd run a smoke.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): `verb-http-handler` also runs on
the process pool, `@restact/runner/process`, where the conformance leg runs the HTTP verbs pass ([ADR
0008](0008-conformance-ci.md)).

`webhook-verification` uses WebCrypto, present on every runtime, and needs a durable `WebhookStore`: a SQL table on
Node, a Durable Object on workerd, nothing on the in-memory store.

## Alternatives considered

- An envelope on the pinned runner: an HTTP verb's `invoke` returns `{status, headers, body}` as JSON and the core
  applies it. It cannot deliver a request field to the verb, a binary body needs base64, the payload stops being the
  body (H§http-guest), and the verb's API would differ from restactd's `handle` and globals, so a verb would not move
  between servers. Lost.
- Delivering request fields through `identity.claim` or a prefix on the input: it changes the meaning of interfaces
  and input every verb already uses, and a verb that is not an HTTP verb would see them. Lost.
- Patching the wasm: ADR 0002 forbids it.
- Exact field-line counts from the adapters that have them (Express's `rawHeaders`, `@hono/node-server`'s
  `incoming.rawHeaders`) and the `, ` rule elsewhere: one request would be answered differently by runtime, which ADR
  0009 rejected for `GET` content, and the seam of ADR 0004 would change. Not needed, because Q1 was
  answered to match the Fetch combination.
- Accepting combined values on Fetch runtimes: rejected on 2026-11-12 as against the MUST of H§http-request, and taken
  after the spec's answer of 2026-11-15 (Amendment).
- Resolving `Location` against the origin built from `Host`: the result would depend on a field the caller sends, and
  H§http-location gives the same answer for any fixed origin.
- Sending the verb's `Location` text: the value checked would not be the value sent.
- Webhook verification in this program: it needs #4's mount, labelled post-release, and a durable store, and would
  hold `verb-http-handler` back. Lost (N7).
- Advertising the token whenever the runner has the interfaces: every host on the new pin would offer redirects,
  downloads and header reads without choosing to (N5).
- `core.invoke` returning the fields of an HTTP verb's response: host code that wants the HTTP response uses
  `core.fetch`; the status alone says what composition's view leaves out.

## Consequences

- Nothing HTTP-shaped runs end to end before the re-pin (T0), which waits on restactd's T12. Tasks T1 to T4 build and
  test the core against a stub runner meanwhile (N8).
- `@restact/runner` gains a frame mode, two interfaces, an `http` call option and the `httpFrames` flag. `@restact/core`
  gains `http.ts`, a `createCore` option, four deploy parameters, two descriptor members and two interfaces per frame.
  No dependency is added: the WHATWG URL parser and WebCrypto are platform APIs.
- A verb that calls a setter on a core without the token gets `unsupported-feature`, and on a core with it, if it is
  not an HTTP verb, `500` `trap`.
- Every frame on the new pin receives two more interfaces, one closure each.
- #33's conformance job has no checks for either token. restactd's plan adds them (T16, T22); they run here when the
  pinned nightly carries them (#70).
- `webhook-verification` waits for #4 and a durable store implementation.

Revisit when an import that writes arrives
(section 8), or when #4 starts.

## Rulings

All by Nathan; N5 to N8 on 2026-11-12, N11 and N12 on 2026-11-14, N13 on 2026-11-15.

- N5: `verb-http-handler` is off unless the host passes `httpVerbs` to `createCore`. Turning it on lets every deployer
  redirect within the origin, offer downloads under any file name and read the ceiling's fields, and the host chooses
  that.
- N6 (superseded 2026-11-15, see the amendment): a declared non-list field whose combined value contains `, ` counts
  as repeated (section 5) until restact/restact#131 is answered: it fails closed and answers the same on every runtime,
  and a rare single-line value is refused.
- N7: `webhook-verification` is its own issue, #76 (post-release, blocked by #4). #74 keeps `verb-http-handler`.
- N8: tasks T1 to T4 start now against a stub runner, with nothing advertised until T0 (the re-pin, #17, which must
  carry restact/restactd#975 task T12).
- N11 (Nathan, 2026-11-14; the non-HTTP part superseded 2026-11-15): `request.method()` throws in a frame of a verb
  that is not an HTTP verb, as an absent import would (section 4).
- N12 (Nathan, 2026-11-14, two rulings; the non-HTTP part superseded 2026-11-15): a verb that is not an HTTP verb and
  calls `request.method()` keeps N11's refusal detail, and the refusal is the frame's answer. Second ruling: that answer
  is `422` `invalid-input`, not `500` `invalid-verb-response`, because protocol §errors has a refused capability call
  raise its refusal's code in the tree (restact/restact#142). `header()` of an undeclared name is the same, so uncaught
  it answers `422` `invalid-input` with its detail.
- N13 (Nathan, 2026-11-15): an empty `Content-Disposition` file name is dropped, as restactd does, until
  restact/restact#149 answers whether the draft refuses or drops it.

## Amendment, 2026-11-15

Rulings N6, N11 and N12 held until the spec answered. It answered on 2026-11-15, and the code follows it
(restact-js #140, #146 and #147):

- #131 (Q1), answered by restact#135 (H§http-request "Values"): a field sent on two lines reaches the verb combined
  with `, `, as the Fetch API combines them. No `400`, no list table. N6 is superseded.
- #142, answered by restact#145 (H§http-guest): a verb deployed without `http` that calls any `request` or `response`
  function ends the invocation. The answer is `500` `trap` with the detail "the verb is not an HTTP verb; deploy it
  with http=true"; the verb's `catch` does not run; it wins over a later timeout. The non-HTTP part of N11 and N12 is
  superseded. In an HTTP verb nothing changes: `header()` of an undeclared name throws `invalid-input` ("the field is
  not declared in request_headers"), catchable and `422` uncaught, and a refused setter is `500`
  `invalid-verb-response` even when caught.
- The runner follows: a host failure in any import (an embedder throw that is not a `{code, message}` refusal, a
  deadline, an overflow) ends the invocation for result-typed imports too, because jco lowers an error to the guest's
  `err` only for a refusal that carries a payload. `{code, message}` refusals and `unsupported-feature` stay catchable
  `err`. `HostAbort` in `packages/runner/src/runner.ts` is that path.
- #134, answered by restact#135 as well (H§http-headers): a `Content-Disposition` file name is refused when it holds
  `/`, `\`, `"`, `%`, a character of category Cc, Cf, Cn, Co, Zl or Zp, or a Zs character other than U+0020. restact-js
  #147 follows it in `packages/core/src/http.ts`.

## Spec questions

Filed on restact/restact as #131 (Q1), #132 (Q2) and #133 (Q3); all three are closed, answered by restact#135
(2026-11-15), and N12 raised #142 (`method()` in a verb that is not an HTTP verb), closed 2026-11-15 and answered by
restact#145. The text below is what was asked.

Q1. Field lines on a server that sees combined fields. H§http-request "Values" requires refusing a non-list field on
more than one field line, and step 4 of H§http-verify-order calls such a scheme field malformed. A server built on the
Fetch API receives the lines already combined with `, ` and cannot tell them from one line. Proposed text for
H§http-request "Values", after the second bullet: "A server that receives header fields only after its platform has
combined their field lines, as the Fetch API combines them with a comma and a space, treats a value of a field that is
not a list as occurring on more than one field line when the value contains a comma followed by a space. Such a server
therefore also refuses a single field line holding that sequence." The same sentence applies to step 4.

Q2. `Location` under a base URL with a path prefix. H§http-location resolves a path against the server's origin, and
§base-url puts a prefixed server's resources under its prefix, but a verb has no way to learn the prefix. A verb
written for a server without one that answers `201` with `Location: /act/orders/1` points outside a prefixed server.
Proposed informative text for H§http-location: "On a server whose base URL has a path prefix, a path that names one of
the server's resources includes the prefix. A verb learns it only from its deployer, since no interface carries it."

Q3. "The verb's owner may read the reference" (H§http-verify-deploy, H§http-verify-order step 5) when the owner is not
the caller. A server that authenticates principals per request holds no record of the owner's roles, groups, scopes or
claims. Proposed text for step 5: "The server evaluates the reference's `read` for a principal that holds the owner's
subject and no roles, groups, scopes or claims, unless it holds a current record of them."

## Tests

"stub" drives `core.fetch` or `core.invoke` with the stub runner of ADR 0010, extended to call the `request` and
`response` imports from a command in the verb's source. "pure" calls `http.ts` directly. "runner" uses the real
re-pinned `js_runner.wasm`. "hono" mounts `restact(core)` on a Hono app served by `@hono/node-server` on 127.0.0.1:0
and drives it over HTTP, with a raw `node:net` socket where a test needs two field lines.

Response rules, pure:

- Each baseline status is admitted per kind; `302` and `303` only under a grant; each refused status of H§http-status
  is refused with its reason, and `302` from an action names `303`.
- Every row of H§http-location's vector table, under each grant; `/a/./b` is sent as `/a/b`; `/a/../..//x` is refused
  after resolution; a value of 2048 bytes passes and 2049 is refused.
- Form 3, against the base `/restact/act/orders:place`: `orders/17`, `17?x=1#y`, `./orders:view`, `evil.example/x`,
  `../../x` (sent as `/x`) and `..//evil.example/` are accepted and sent resolved; `orders:view` (the detail names
  `./`), `../..//evil.example/`, `.\evil.example/` and `%2F%2Fevil.example/` are refused. A `302` or `303` under
  `none` refuses a relative reference. The 2048 and 8192 byte limits count the verb's text: `#y` on a base with a
  9000-byte query is accepted.
- `Content-Disposition`: `attachment; filename="a.txt"` is rebuilt; `inline`; a `filename*` with UTF-8 is sent as
  `filename*`; both forms present takes `filename*`; a `size` parameter, a repeated `filename`, a name with `/`, `\`,
  `"`, `%` or a control character, and a 256-byte name are refused; the refusal never contains the value.
- `Cache-Control`: `no-store`, `must-revalidate` and `No-Store, must-revalidate` pass for a function; `max-age=60` and
  `public` are refused and the detail names the two directives; any value from an action is refused.
- `Content-Language`: `en`, `en-US, fr` pass; `en_US` and an empty value are refused.
- Field names `Set-Cookie`, `ETag`, `Restact-Webhook-Replay`, `X-Foo` and `Content-Length` are refused; fields over
  8192 bytes in total are refused; a value with CR, LF, NUL, DEL or a byte over 0x7E is refused.
- Content type: a declared type with `; charset=utf-8` passes; an undeclared one, two types and a control character are
  refused; the essence comparison ignores case.
- Assembled: `204` with a body; `Location` with `200` or `202`; `303` without `Location` under `same-origin`.

Deployment and configuration, stub:

- Without `httpVerbs`, `http`, `request_headers`, `http_produces` and `redirects` are each `400` naming the parameter,
  and discovery has no `httpVerbs` member (H§http-features).
- `createCore` with `httpVerbs` and a runner without `httpFrames` throws; with `requestHeaders: ["cookie"]`, or a name
  in the provider's `identityFields`, throws; with a pattern or a non-token throws; `redirectOrigins` with `http:` or a
  path throws.
- `http=true&request_headers=accept,X-GitHub-Event,accept` stores `["accept", "x-github-event"]`; 17 names are `400`;
  `authorization`, `x-forwarded-access-token` and a name outside the ceiling are each `400` with the same detail.
- `http_produces=application/problem+json`, `produces=application/problem+json` on an HTTP verb, `text/event-stream`, a
  value with a comma inside a quoted parameter, and 17 types are `400` naming the parameter.
- `request_headers` without `http=true`, and `http=TRUE`, are `400`; `redirects=all` is `400`.
- `a:get` with `redirects=same-origin` is `400` naming `redirects`; `a:get` with `http=true` alone, or `a//:get` with
  the grant, is `400` naming `verb`.
- An HTTP action with `calls` to a deployed action is `400` `invalid-call-graph`; to a function it deploys with a
  `function` edge.
- Discovery and `meta` carry `httpVerb` with the sorted names, `produces` first and the grant;
  `service.httpVerbs.requestHeaders` is the ceiling, lowercase, without a deny name.
- `PUT …:v/code` keeps `httpVerb`; a redeploy without `http` removes it.
- A record with `httpVerb` in a core without the token is `501` naming `verb-http-handler` on HTTP and on
  `core.invoke`, and is absent from discovery.

Invocation, stub:

- The root reads a declared field; `header("Accept")` matches `accept`; an undeclared name is `invalid-input` ("the
  field is not declared in request_headers"); an absent field is none; `method()` is `GET`, `HEAD` or `POST` as sent.
- A composed child and a `core.invoke` call of an HTTP verb see no fields and `GET` or `POST` by kind.
- `X-GitHub-Event` sent on two lines reaches the verb as `a, b`, as does `Accept`; a value with byte 0x01 or 0xE9 is
  `400` and the runner is not called.
- A declared name removed from the ceiling is `501` naming the field and `httpVerbs.requestHeaders`; one now in the
  provider's `identityFields` is `501` naming neither; both after `execute`, so a caller without it gets `403`.
- `setStatus(201)` with `setHeader("Location", "/x")` answers `201` with `Location: /x`; the default status is `200`.
- A refused setter followed by a valid return is `500` `invalid-verb-response` whose detail is the first refusal; the
  same followed by a `timeout` is `504`; followed by the verb's own `conflict` is `500` `invalid-verb-response`.
- A call of `method()`, `header()` or a setter in a verb that is not an HTTP verb is `500` `trap` with the detail "the
  verb is not an HTTP verb; deploy it with http=true", also when the verb wraps the call in `try`/`catch` and when a
  timeout follows. In a core without the token the setter throws `unsupported-feature`, as does `method()`, and a verb
  that returns it answers `501`. `header()` of an undeclared name in an HTTP verb throws `invalid-input` and, uncaught,
  answers `422` `invalid-input`; a verb that catches it returns its own answer. A refused setter in an HTTP verb is
  `500` `invalid-verb-response` also when caught.
- The runner call has `http: true` for an HTTP verb and no `http` otherwise, and its imports are exactly `compose`,
  `request` and `response` (section 8).
- A function's `200` carries `private, no-cache, no-store` when the verb set `no-store`, and `Vary` with the declared
  names; an action's answer carries `no-store`.
- Two `200`s with one body and different `Content-Language` have different entity tags; `If-None-Match` with the tag is
  `304` on a `200`; on a `404` the verb's body is sent and `If-Match: "x"` is ignored.
- A `4xx` keeps the verb's body and content type and has no `restact_verb`; `image/svg+xml` with
  `inline; filename="a.svg"` is sent as `attachment; filename="a.svg"`.
- A verb returning `invalid-verb-response` or `signature-invalid` unminted is `422` `invalid-input` naming it.
- `core.invoke` of an HTTP action answering `201` returns `ok: true, status: 201`; answering `410` returns `ok: false,
  status: 410, code: "not-found"`.

Composition, stub:

- An HTTP verb composing an action is `403` `forbidden-side-effect` and the child never runs.
- An HTTP child answering `201` returns its body to the parent; answering each of `400`, `403`, `404`, `409`, `410`,
  `415` and `422` hands the parent the table's code with "the verb answered NNN"; a parent returning it answers `422`,
  `403`, `404`, `409`, `404`, `422` and `422`.
- An HTTP child refused `invalid-verb-response`, passed up, is `500` `invalid-verb-response` at the root.

Runner, after T0:

- A host failure in a result-typed import (an embedder throw, not a `{code, message}` refusal) ends the invocation and
  the verb's `catch` does not run; a `{code, message}` refusal and `unsupported-feature` stay catchable.
- A verb calling `request.header("accept")` reaches the `request.header` import with `"accept"`; one calling
  `response.setStatus(201)` reaches `response.setStatus` with `201`.
- In mode `0x03`, `handle` returning `{status: 201, headers: {Location: "/x"}, body: "ok"}` calls `setStatus`,
  `setHeader` and returns `ok`; in mode `0x01` a script with `handle` and `invoke` runs `invoke`.
- A `handle` returning `{statusCode: 201}` ends as the T12 runner reports it, and a verb forging that code is not
  minted.
- `encodeFrame(0x03, …)` frames; mode `0x04` throws; the pool carries `http` to the worker.

Black box, hono, after T0:

- A JavaScript HTTP action answers `201` with `Location`, `Content-Disposition` and its body; a function answers `302`
  under `same-origin`, and `//evil.example/` is `500` `invalid-verb-response`.
- `X-GitHub-Event` on two field lines over a raw socket reaches the verb combined with `, `; on one line the verb
  echoes it.
- A function answering `404` with `text/plain` is served as the verb's content with `private, no-cache` and no
  `ETag`.
- `Authorization` cannot be declared; a verb that asks for it with `header("authorization")` gets `invalid-input`.
- The same HTTP verb on `createRunner` and on `createPool` gives the same status, fields and body.

## Tasks

Each task is one specialist's. test-engineer writes the task's failing tests first from the matching group above;
ts-engineer makes them pass; code-reviewer reviews against this record and the draft sections it cites.

- T0. Re-pin `js_runner.wasm` at restactd's T12 (ADR 0002 process; it can close #17 too if restactd#485 and
  restactd#899 have landed). Files: `packages/runner/vendor/*`, `src/load.ts` (`pluginFunctions`), `src/frame.ts`,
  `src/runner.ts`, the pool, `src/node/*`, README. Tests first: the "Runner, after T0" group and the existing suite on
  the new bytes, heap guard included. Depends on restactd T12's artifact. Done when the suite is green on the new pin
  and the README lists the two interfaces and the `http` option.
- T1. `packages/core/src/http.ts`, pure. Tests first: the "Response rules, pure" group. Depends on nothing. Done when
  every vector of H§http-location passes.
- T2. Configuration, deploy and discovery: `types.ts` (`httpVerbs` option, `Runner.httpFrames`, the `http` call
  option), `core.ts` (ceiling, deny, origins, the token), `verbs.ts` (the four parameters, `httpVerb`, the `calls`
  rule, omission when unadvertised), `settle.ts` (the two codes). Tests first: "Deployment and configuration". Depends
  on nothing; it runs beside T1.
- T3. Invocation: `invoke.ts` (the frame, the two interfaces, the entry checks of section 5, the outcome order of
  section 4, the response of section 7, `core.invoke`'s result), and, in `http.ts`, `checkHeader` passing `Location` raw
  and `checkResponse` matching field keys case-sensitively. Until T3 lands, every stored HTTP verb is 501. Tests
  first: "Invocation". Depends on T1 and T2.
- T4. Composition: `invoke.ts`'s compose import (the action refusal, the table, the recorded status). Tests first:
  "Composition". Depends on T3.
- T5. Black box through Hono on the real runner. Tests first: "Black box". Depends on T0, T3 and T4. Done when the
  group passes on Node 22 and 24.
- T6. Docs (docs-keeper): the core and runner READMEs (the option, the ceiling, the CORS note, the combined-value
  rule), this record to Accepted with the rulings, the Express note on #67. Depends on T5.

`webhook-verification`, after N7 and #4, each blocked on the one before unless stated: W1, a record for the
`WebhookStore` seam and the verification pipeline (architect); W2, the schemes and the MAC, pure, against the registry
vectors (needs only W1's interface); W3, `verify` and `verify_secret` at deployment with H§http-verify-deploy's
invariants; W4, the pipeline, the entry gate, replay, the webhook account and the audit record; W5, a black box through
Hono with signed deliveries for each scheme.

## Amendment, 2026-12-23 (#826)

Section 8: a site check judges an HTTP verb's answer at every status before the commit, and a refused, failed or late answer writes nothing ([ADR 0049](0049-site-checks.md) section 12).

## Amendment, 2026-12-23 (#706)

A verb may answer with a reference relative to the request URL (form 3 of H§http-location, restact/restact#343;
ruling of Nathan Byrd on #706). Sections 2, 6 and 10 and the pure tests state the rules.

The spec leaves open whether the server sends the verb's text or the resolved value. restact-js sends the resolved path,
query and fragment. The value checked is then the value sent. An MCP client has no request URL of the verb's route to
resolve a relative reference against. Form 1 already sends its normalized path. The cost is that a wrong
`publicBasePath` gives a wrong link, where the client would have resolved the verb's own text correctly.

The size limits count what the verb wrote. The resolved value can carry the client's own path and query, and a long
request must not make the server refuse a short reference.

`request-api-root`, the other half of #706, is covered by the amendment of 2026-12-26.

## Amendment, 2026-12-26 (#706)

`request.apiRoot()` returns `publicBasePath` (else `basePath`) followed by `/act`, with no scheme, authority or trailing
slash (H§http-request "The API root's path"). It is for the links a verb writes into a body. The core advertises
`request-api-root` exactly when it advertises `verb-http-handler`. A component that imports `api-root` deploys with
`http=true`. Without the token the deploy is `403` `disallowed-import`, and without `http=true` it is `400` naming
`http`. Where the token is advertised, a script deployed without `http=true` that calls it ends `500` `trap`, as for
`request.method()`.

Nathan Byrd ruled on 2026-12-26 that on a core without `httpVerbs` a script's call of `request.apiRoot()` ends `500`
`trap` too, uncatchable, with the detail "this server does not offer request.apiRoot()". The merged text names
`api-root` (H§http-features), and the spec is the authority. The rule is for that function only: `method()`, `header()`
and the setters answer as section 4 states. ADR 0025 section 3 records the mechanism.

The value is not a member of the frame's `View` (section 4). The view differs between the root of an HTTP request and
every other frame, while the API root is the server's and is the same in every frame.

## Amendment, 2026-12-26 (#689)

An HTTP verb may declare the query parameters it reads (restact/restact#289; ruled by Nathan Byrd, 2026-12-17,
[the ruling](https://github.com/restact/restact/issues/289#issuecomment-7821201741)). The core advertises
`verb-http-query` exactly when it advertises `verb-http-handler`. Without the `httpVerbs` option `request_query` is an
unrecognized deploy parameter, `400` naming it. The
[core README](../../packages/core/README.md#http-verbs) states the behavior; what follows is what it adds to this record.

- **Deploy (section 3).** `request_query` needs `http=true`. It is a comma-separated list of at most 16 names, each 1 to
  64 characters from `A-Z a-z 0-9 . _ ~ -` and never `input`, `access_token` or a name starting with `_`, and may hold
  the entry `*`, which is not counted. The count is judged first. Each refusal is `400` naming `request_query` and stores
  nothing. It is stored as `httpVerb.requestQuery`, in the order declared with `*` last, and is `[]` when the verb
  declares none. A redeploy that leaves it out declares none and `PUT …:verb/code` keeps it. A verb gated by `verify` may
  not declare a name or `*` ([ADR 0032](0032-webhook-verification.md)).
- **Request (section 4).** `access_token` and a `_` name are refused from the request alone. Any other name the verb did
  not declare is refused at the place [ADR 0009](0009-invocation.md) section 2 gives, unless `*` is declared, which
  drops it. `input` on an action is refused either way. A declared value that is not UTF-8 is `400`. A repeat of a
  declared name is accepted.
- **Reading (section 4).** `request.query(name)` gives the first value and `request.queryAll(name)` every value in order.
  An undeclared name, `*` included, is a catchable `invalid-input` whose detail names `request_query` and repeats
  neither the name nor a value. Only the root frame of a request, and an accessor a bare object path dispatched to,
  see values. A composed call, an MCP call and `core.invoke` read none. A verb that is not an HTTP verb traps as for
  `header()`. The `query` and `query-all` imports of a component are accepted where `header` is.
- **Discovery (section 10).** `requestQuery` is present on every HTTP verb, including a record stored before this
  amendment.
- **Warning.** A deploy of a function that is an HTTP verb, lists `text/html` in `produces` or `http_produces` and
  declares no `*` carries an entry in `warnings`: a shared link that gains a parameter will be refused.

The ruling leaves these to the server.

- **A stored entry that a deploy would refuse is dropped.** Another host may have written anything, so a stored `input`,
  `access_token` or `_` name is never declared, and a record with a `verify` member declares none. A value of the wrong
  type, or a member that throws on read, declares none. Refusing the whole record instead would take a verb offline for
  one bad entry, and reading the entry as written would admit a name the server reserves.
- **Entries are not trimmed**, as for `request_headers`. A space or an encoded space is not an unreserved character, so
  the deploy is `400` rather than storing a repaired name. The `400` states the rule and names `request_query`; it does
  not repeat the entry.
- **A deployed accessor may declare any name a verb may.** The draft bars only names the server answers before it chooses
  an accessor. This core answers none that `request_query` admits.
