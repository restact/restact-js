# 0009. Invocation

[Decision records](README.md) · [Invoking verbs](../../packages/core/README.md#verbs-resolution-and-invocation)

Status: Accepted, 2026-11-11, for #31 (task T4). N1 and N2 ruled by Nathan, 2026-11-11 (under "Rulings"). Amended
2026-11-14 for repeated `requires` tokens (#47, section 6), and 2026-11-15 for `{id}` in verb-property writes
(#45, section 1). Amended by ADR 0021 (2026-11-24): section 1 reads `candidates`, not `list(v)`.
Amended by [ADR 0041](0041-verb-schemas.md) (2026-12-06), for #545: section 6's list of tokens not advertised does not
hold `verb-schemas`, which is advertised with `code-management` while the VerbStore is writable.
Amended by ADR 0025 (2026-11-25): section 2, between steps 5 and 6: a stored HTTP verb on a core without `verb-http-handler` and a stored record whose `httpVerb` has a `verify` member are `501` after authority and before the `requires` check, a stored record whose `declarations` is not an object is `500` `internal` right after authority, before those holds, and one whose `lang` and `imports` disagree is `500` after them.

Amended by ADR 0022 (2026-11-25): section 4's wall clock is capped by the request deadline.

Amended by ADR 0029 (2026-12-03): section 6 honors `Idempotency-Key` when the `idempotency` option is set.

Amended by ADR 0028 (2026-11-30): section 6 advertises `caller-identity`, `identity-subject-kind`, `caller-groups`
and, with `discloseRealIdentity`, `identity-real` while the `identity` option is configured.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: with `runsAsOwner` on, `runs-as-owner` is
advertised and `POST /act/modules` takes `runs_as`. The lists of tokens not advertised hold only with the option off.

Amended by [ADR 0040](0040-native-verbs.md) (2026-12-13), for #530: section 2's single invocation path gains a branch
at the driver call. A path that resolves to a native verb calls the host's handler there. The steps before it run as for
an uploaded verb, a native verb's `maxConcurrent` `503` is checked just before the call, and the answer after it follows
the outcome rules of ADR 0040 section 6 (steps 14 to 18 of its section 4).

Amended by [ADR 0045](0045-failure-detail.md) (2026-12-22), for #704: section 5's `trap`, `script-error` and runner-minted
`invalid-verb-response` rows answer a fixed `detail`, and the runtime's message goes in `restact_failure` to a caller who may replace the failed verb's code.

Amended 2026-12-25, for #689: section 2, a query parameter the draft does not admit on a verb's route is `400`, and
`?input=` on an action is judged after `execute`.

Amended 2026-12-26, for #689: section 2, an HTTP verb may declare query parameters.

Amended 2026-12-24, for #897: a new verb is its owner's alone, a stored rule that is absent reads the same way, and
section 6 advertises `verb-private-default` (see "Amendment, 2026-12-24" at the end).

## Context

The core resolves, authorizes and runs verbs for HTTP callers and for host code through `core.invoke`. ADR 0007
already decides `core.invoke`'s shape, the per-frame `settle`, per-call logs and composed children. This record fixes
what ADR 0007 left to #31: resolution, the method taxonomy and `?input=`, authority, limits, the runner-code table,
the feature tokens, two grammar questions from the #30 review, and the success response. Composition stays
unadvertised until T5 (#32), and a deploy that carries `calls` stays `400`.

Line numbers are to `draft-byrd-restact-protocol-00.md` at restact/restact 9a6a28b. Verbs bind `implicit`ly, so an
act on a verb never reads the object at its path (ADR 0005). The pinned runner is not patched; where it falls short,
the core refuses or the gap is a restactd issue. A verb, an object value and a request are untrusted; host code is
trusted.

## Decision

### 1. Resolution

- The core resolves over the concrete object path of the request, decoded and split as §grammar allows (l.551-558),
  and the verb name. A segment that arrived as `%7Bid%7D` is the concrete name `{id}` and matches only a wildcard
  (l.559-563).
- `/:v` resolves only the root pattern, with no walk (l.769-770). Any other path walks from the full path up to and
  including the root pattern `""` (l.758-760): at depth k the candidates are the definitions named `v` whose pattern
  has k segments, each equal to the concrete segment (case-sensitive) or `{id}`. The deepest depth with a candidate
  wins, even a wildcard over a shallower literal (l.784-787). Within it, the candidates are compared from the left,
  and at the first segment where one has a literal and the other `{id}`, the literal wins (l.776-783). The VerbStore
  key is (pattern, name), so two candidates are never equal and storage order never matters (l.783).
- The core reads every page of `verbs.list(v)`, picks the winner from the headers, then `verbs.get(pattern, v)`. A store
  error is `503` (`unavailable`). A `get` that misses after `list` listed the pattern means a delete raced the call, and
  is
  answered `404`.
  Amended by ADR 0021 (2026-11-24): the core calls `verbs.candidates(pattern, v)` once, not `list(v)` page by page, then
  picks the winner with the same rules and calls `get`. The store answers with every header that can match the path
  and may add others. An answer that is not an array, a throw, or a malformed header is `503` (`unavailable`), because
  a skipped header could be the definition that wins. The winner is still chosen before authority.
- Resolution reads no object and ignores policy (l.763-764). A more specific definition the caller may not execute
  is refused `401` or `403` (section 3), never passed over for a less specific one the caller may execute
  (l.767-769). A route with no definition is `404` (`not-found`); the core does not advertise `verb-not-deployed`.
- `GET` and `HEAD` on `…:v/code`, `…:v/meta` and `…:v/policy` resolve the same way, with the request's object path
  as the concrete path, and the effective definition's `read` action decides them (l.795-796; restactd decides the
  three reads on the resolved definition too). When the definition's pattern is not the request's own path, the
  answer carries `Content-Location: <base>/act/<pattern>:<v>/<property>`, each pattern segment percent-encoded as a
  path segment (`{id}` as `%7Bid%7D`). Writes keep targeting the exact pattern (l.789-790). On the verb-property
  plane a segment whose decoded text is `{id}` names the wildcard, however it was spelled (§grammar at
  restact/restact 69adc27, restact/restact#141), so `PUT …/pets/%7Bid%7D:feed/code` writes `pets/{id}:feed`.
- Amended 2026-12-25 (ruling by Nathan Byrd), for #925: no property defines a query parameter, so a request on one that
  carries any is `400` (`invalid-input`) naming it, on every method but `OPTIONS`. It is judged from the request alone,
  before authentication and before the `405` of a method the property lacks. A name that is no property, and a further
  segment, keep their `404` (`_cascade` is `400` there too, ADR 0027 section 7).

### 2. Method taxonomy and input

- A function is invoked with `GET` or `HEAD`, an action with `POST` (l.669-702). `HEAD` runs the function and
  answers the `GET` status and header fields with no body, as `core.fetch` already strips it.
- On a route that resolves, any other method is `405` (`method-not-allowed`) with `Allow: GET, HEAD, OPTIONS` for a
  function and `Allow: POST, OPTIONS` for an action. `OPTIONS` answers `204` with the same `Allow` (l.1783-1786).
  On a route that resolves to nothing, every method, `OPTIONS` included, is `404`.
- The `input` query parameter of a `GET` or `HEAD` (l.689-698):
  - is parsed as `application/x-www-form-urlencoded` (`+` is a space) and percent-decoded to bytes, which become the
    verb's input. Bytes that are not UTF-8 are refused `400` (`invalid-input`) rather than replaced with U+FFFD.
  - is present when any parameter is named `input`, with or without `=` and whatever its value (l.693-694). `?input`
    alone is an empty input. With no `input` parameter the input is empty.
  - repeated (`?input=a&input=b`) is refused `400`.
- A `GET` or `HEAD` carries content when `Content-Length` is present and not `0`, or `Transfer-Encoding` is present.
  The Fetch standard forbids a body on a `GET` or `HEAD` `Request`, so the core never sees the content itself. With
  `?input=` such a request is refused `400` (l.693-695). Without it the request is refused `400` too, with a detail
  that names `?input=` (N2): the core cannot read the content, and running without it would discard input the
  client sent (l.696-697). An HTTP/2 or HTTP/3 request with DATA frames and neither field is not detected.
- An action's input is the request body. A `POST` whose query has an `input` parameter is refused `400` naming it;
  the draft is silent, and the refusal keeps a client's input from being dropped. Amended 2026-12-25, for #689: the draft
  now requires it. A `POST` to an action with
  `If-Match` or `If-None-Match` is refused `400` and the verb does not run (l.1551-1553).
- A function's output gets the weak entity tag `W/"<hex SHA-256 of the output>"` (l.677). After the run, an
  `If-None-Match` that lists that tag (weak comparison) or `*` gives `304`; an `If-Match` of `*` passes and any
  listed tag gives `412`, since a weak tag never matches strongly (RFC 9110 §13.1.1; l.678-682).
- The core answers a bare verb path in this order, after the grammar's `400` and `501` and the `401` for a credential
  that fails verification (core.ts):
  1. for a `GET` or `HEAD`, the `input` and content refusals (`400`), before any store read, as restactd checks both
     inputs before resolving;
  2. resolution (`404`);
  3. the method against the kind (`405`), where `OPTIONS` is also answered, as restactd checks the kind before
     execute;
  4. for a `POST`, the preconditions (`400`);
  5. the `execute` decision (`401`, `403`, section 3);
  6. the features the verb requires (`501`, section 3);
  7. the input size (`413`), the body read stopping at the cap;
  8. the run and `settle` (section 5).
- Amended 2026-12-25, for #689, by the ruling on restact/restact#289 (Nathan Byrd, 2026-12-17): a query parameter the draft
  does not admit on a verb's route is `400` (`invalid-input`) naming it, and the verb does not run. No verb declares a
  parameter yet, so a function takes `input` and an action takes nothing. The refusal is in two places:
  - `access_token` and a `_` name the draft does not define depend on the request alone. They are refused on `GET`, `HEAD`
    and `POST` before step 1, after the `401` of a credential that fails. The draft leaves the place open; this is
    restactd's (its ADR-0207), and the other methods keep their `405` and `404` as there. `_cascade` is judged earlier
    (ADR 0027 section 7).
  - Any other name, and `input` on an action, depends on the verb. It is refused after steps 2 to 6 and admission, and
    before the body is read, an `Idempotency-Key` is claimed or replayed, and the run. A caller refused earlier gets the
    answer it gets without the parameter. `input` on an action was judged at step 4, before `execute`, which told a caller
    without `execute` that the verb is an action.
  - A name in the refusal is cut at 64 characters, as restactd cuts it, and a value is never repeated.
- Amended 2026-12-26, for #689: an HTTP verb may declare query parameters with `request_query` ([ADR 0011](0011-http-verbs.md),
  amendment of that date), so "no verb declares a parameter yet" above no longer holds. A declared name is accepted on its
  verb, and `*` there drops the rest. The second bullet's place is unchanged, and it also refuses a declared value that is
  not UTF-8.

### 3. Authority

- The effective definition's stored policy decides the `execute` action for the request's principal under the
  simple profile (default `public`). The record's owner is the `owner` matcher's subject, and a record with no owner
  belongs to the anonymous identity. A stored policy the core cannot parse is `503` (ADR 0006).
  Amended 2026-12-24 (#897): the default is `owner`, not `public`.
- A refused anonymous caller gets `401` (`unauthorized`) with the provider's challenge, and any other caller `403`
  (`forbidden`) (l.1298-1302), never the absent answer (l.767-769). restactd answers the same. The rule applies to
  the effective-definition reads of section 1 as well.
- After `execute`, a verb whose `requiresFeatures` names a token the core does not advertise is refused `501`
  (`unsupported-feature`) (l.306-309, l.995-996), as restactd orders it, so a caller who may not run the verb learns
  nothing of its requirements.
- The verb runs as the caller (l.1477-1481). T4 passes the runner no imports, so a verb reaches its input, its
  output, its log lines and CPU, and nothing that carries the principal.
- One internal function serves both entry points, from the parsed route, the principal, the input bytes and `onLog`
  through steps 2, 5, 6, 7 and 8 above. HTTP adds only what a request carries: the method (`405`), `?input=` and
  content (`400`), preconditions (`400`, `304`, `412`) and the response's header fields. For one principal, both
  entry points therefore give the same status and code at every shared step.
- `core.invoke(route, input, { principal, onLog? })` takes the route in discovery's form (`a/b:v`, `:v`) and never
  percent-decodes it, as a path a verb names is never decoded (l.539-540), so T5's `compose` import shares the
  parser. A route with a property or a further segment is `400`. It runs either kind, since it has no method. The
  principal is validated, copied and frozen as a provider's is, and a malformed one is `500` (`internal`) (ADR 0006).
- `createCore` refuses a `runner` without an `invoke` function. The core declares the structural type it calls,
  `invoke(source, input, { deadlineMs, imports?, onLog? })`, itself, and both drivers satisfy it, so `@restact/core`
  gains no dependency. The root frame's sink is bound to the invoked route and depth 0, and `VerbLog` becomes
  ADR 0007's `(entry, { route, depth })`. The route comes from the caller's path, so every byte of its UTF-8 form
  outside 0x21-0x7E, and `%`, is percent-encoded before it reaches a sink: a decoded newline or escape cannot forge
  a log line (restactd pins the same attack). A route with U+0000 or a lone surrogate is refused with `400`
  `invalid-input` before anything is logged (ADR 0005).

### 4. Limits

- Wall clock: the runner's `deadlineMs` is the verb's wall limit: `wall_ms` as declared, or 2000 ms when it is not.
  A deploy clamps `wall_ms` to a ceiling of 30000 ms, and meta and discovery show the clamped value (l.949-951: what is
  enforced). These are restactd's default and ceiling (`DEFAULT_MAX_VERB_WALL_MS`), and the conformance runner's
  JavaScript fixtures declare `wall_ms=30000`. The deadline counts from the runner call; the store reads before it do
  not (ADR 0003). The pool preempts at the deadline. In process the deadline ends a pure loop at the next interrupt
  tick, and workerd's clock does not advance, so there the wall limit holds only at imports, clock reads and
  return (ADR 0003).
  Amended by ADR 0022 (2026-11-25): the runner's `deadlineMs` is the smaller of the verb's wall limit and the time the
  request has left. A wall that ends first is `504` `timeout`; the request deadline's own `504` carries a fixed detail.
- Memory: a script's `mem_mb` is its heap (l.1158). A deploy stores `mem_mb` times 1 MiB as `maxMemoryBytes`, clamped
  to the runner's 24 MiB QuickJS heap (`25165824`) as `wall_ms` is, and the core passes the stored value as
  `heapBytes` on every call to a runner that reports `heapCap`. With no `mem_mb` the call has the full heap and the
  core passes no `heapBytes`. The core accepts a `mem_mb` below 24 only from a runner that reports `heapCap`, as both
  drivers of `@restact/runner` do. On a runner without it, such a `mem_mb` asks for a limit the core cannot enforce:
  the deploy is refused `501` (`unsupported-feature`) naming the parameter, deploying nothing, as l.980-984 refuses an
  unenforceable `fuel`, and a stored record that holds one is `501` at invoke without running (N1). Heap exhaustion
  surfaces as `memory-limit` (`507`) (restactd#1239).
- Input: 12 MiB, the runner's `MAX_INPUT_BYTES`, for a body or an `input` value. Larger is `413`
  (`payload-too-large`) before the run. A URL is also bounded by the platform's request-line limit (16 KiB on Node).
- Source: a deploy refuses code over 256 KiB, the runner's `MAX_SOURCE_BYTES`, with `413` (`payload-too-large`), so
  a verb the core stored never hits the runner's source cap. `maxObjectBytes` still applies when it is smaller.
- Syntax: when the runner has `validate`, a deploy of JavaScript parses the source after every `400`, `415`, `501` and
  `invalid-call-graph` refusal and before the write, and skips it for source over the cap (`413` at the write). With
  `calls=` the parse runs after the store listing that resolves edge kinds; that listing is not path-specific, so ADR
  0005's "before any store call" purpose still holds. The runner's `syntax-error` is `422` `invalid-source` (draft
  l.1905), as restactd answers it, and its detail is the runner's message, which names the line and column where the
  parser reports one. A `memory-limit` outcome means the source nests deeper than the parser's stack
  holds (about 500 levels in process and 3000 in a pool worker, a bound that moves with the engine and its JIT tier), so
  the source has to change: it is `422` `invalid-source` with the fixed detail
  "the runtime ran out of memory parsing the source". Every other outcome of `validate`, a throw or rejection included,
  is `503` `unavailable`, with nothing stored and no runner text in the response. A runner without `validate` stores the
  source unparsed. Nathan, 2026-11-16, #106.
- Output: no cap beyond the heap, and no `maxOutputBytes`.
- Compute: the runner's tick cap per invocation, with no `maxComputeUnits` (l.1826-1830). `fuel` stays `501`.
- `service.defaultCapabilities` is `{ networkAccess: "none", maxDurationSeconds: 2, maxMemoryBytes: 25165824,
  maxInputBytes: 12582912 }` (l.1166, l.1800-1801, l.1822-1830).
- The core keeps these numbers as its own constants, since it imports nothing from the runner at run time
  (ADR 0004). No `createCore` option sets them; one is added when a host needs it.

### 5. The runner-code table and `settle`

`settle` is ADR 0007's function. T4 builds it, uses it at the root, and fixes the table. T5's `compose` import calls
the same function, and #19 closes with T5's forging-child test.

| Runner outcome                                                 | `minted` | Answer                                                                           |
| -------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------- |
| `timeout`                                                      | true     | `504` `timeout`, fixed detail (l.1163-1165)                                      |
| `cpu-budget`                                                   | true     | `429` `cpu-budget` (l.1164-1165, l.1214-1215)                                    |
| `memory-limit` (stack overflow)                                | true     | `507` `memory-limit`                                                             |
| `trap`                                                         | true     | `500` `trap`, the runner's message                                               |
| `script-error`                                                 | false    | `422` `script-error`, the verb's own, its message                                |
| `invalid-input` (a forged runner tag, or no `invoke` function) | false    | `422` `invalid-input`                                                            |
| `unsupported-feature` (an import T4 does not supply)           | true     | `501` `unsupported-feature`                                                      |
| `unavailable` (closed, pool full, build failed)                | true     | `503` `unavailable`, fixed detail                                                |
| `host-error`, `internal`                                       | true     | `500` `internal`, fixed detail (restactd ADR-0150 D1)                            |
| `payload-too-large`                                            | true     | `500` `internal`: the core capped the input, so the stored source failed the cap |
| `syntax-error`                                                 |          | from `validate` only, never from `invoke`                                        |
| any other minted code                                          | true     | `500` `internal`; T4 supplies no import that could hand one                      |

A code the verb returns, `minted` false, is answered by these rules, in order:

1. A code outside the `restact_code` token grammar (lower-kebab-case, a-z and 0-9, single interior hyphens, at most
   64 bytes) is `invalid-input`, its message kept, as restactd's `guest_error` does.
2. `verb-not-deployed`, minted or not, is `404` `not-found` (l.1233-1235).
3. `forbidden`, `not-found`, `conflict` and `invalid-input` are the verb's: `403`, `404`, `409`, `422` (l.1704-1706).
4. Any other code in the §errors table (`internal` among them), and `host-error`, `script-runtime` and `script-frame`,
   the unregistered codes restact-js uses for its own conditions, is `422` `invalid-input` with the detail
   `the verb returned <code>, a code only the server attests: <message>`, and none of the header fields the code's
   condition carries (l.1710-1719).
5. Any other code is the verb's own, answered `422` with that code and its message (l.1696-1699, l.1723-1725).

`script-error` is an uncaught exception, which no registered code names, so it stays the verb's own code, as on
restactd (ADR-0150 D3). Answering heap exhaustion `507` by reading the message is not done: a verb can throw that
message. `422` for `invalid-input` and for a verb's own code is restactd's status (ADR-0147). Every problem the core
builds on a verb path carries `restact_verb`, the path from the colon onward: `:v` on the bare path, `:v/code`,
`:v/meta` or
`:v/policy` on a property path (l.1658-1660). A verb's own `application/problem+json` output is its result and is
never tagged.

Since 2026-12-23 a site check judges a frame's settled result, and `result-refused` is a code only the server attests while one is registered ([ADR 0049](0049-site-checks.md)).

### 6. Feature tokens

- `query-input`, always (l.699-700).
- `conditional-requests` whenever `data-plane` is advertised: the data plane already evaluates `If-Match` and
  `If-None-Match`, and a function's preconditions and an action's refusal hold with or without it (l.680, l.1551).
- `source-languages`, and `service.acceptedSourceLanguages: ["text/javascript"]`, whenever the VerbStore is writable,
  since only then is a language accepted on upload (l.299-301, l.1791-1792). `application/wasm` is listed first when
  the runner has `wasmVerbs` and the core has an ArtifactStore (ADR 0015); otherwise it is `501`.
- Not advertised: `composition` (T5, the pool only, ADR 0007), `verb-not-deployed`, `object-data-access`,
  `runs-as-owner`, `verb-private-default` (the born
  policy is the simple profile's default), `operations`, `verb-conditional-requests`, `verb-schemas`. `Idempotency-Key`
  and `Prefer: respond-async` are ignored, as l.704-705 and l.1589-1590 allow a server that does not honor them.
  Amended by ADR 0029 (2026-12-03): `Idempotency-Key` is ignored only when `createCore` has no `idempotency` option;
  with it, a signed-in `POST` to an action route honors the key.
  Amended 2026-12-24 (#897): `verb-private-default` is advertised with `code-management` while the VerbStore is
  writable.
- `caller-identity`, `identity-subject-kind` and `caller-groups` while the `identity` option is configured, and
  `identity-real` while that option also sets `discloseRealIdentity: true` (ADR 0028 section 2). Without the option none
  of the four is advertised.
- A deploy's `requires` (§deployment "Required features" at restact/restact 254f20b) is split on `,`, and an empty
  value declares none. Any entry that is not a feature-token name, an empty one included, is `400` naming `requires`.
  A feature-token name is lower kebab case (`registries/feature-tokens.md`), the form `TOKEN` in `settle.ts` and
  restactd's `is_feature_token` check, so `requires=Data-Plane` is `400`.
  The entries are then merged and sorted, and the first of them that the core does not advertise is `501` naming
  `requires`, so `requiresFeatures` holds each token once (#47). A repeat is not refused: the draft refuses only a
  value that is not a list of token names, and the companion schema's `requiresFeatures` is `uniqueItems`
  (`$defs.verb` in restactd `openapi/x-restact-extension.schema.json` at 2bfea3d7). restactd merges and sorts the same
  way (`parse_requires` in `host/src/management.rs`). Every stored token is one the core advertised at the deploy, so
  the stored list is never longer than `service.features` and needs no count cap; restactd's cap of 256 counts
  repeats, so a value of more than 256 entries deploys here and is `400` there. A repeated `requires` key stays
  `400`, as for every parameter.

### 7. Path grammar

- `/a/:x` is the verb `x` on `/a`: l.526-528 binds a verb with an empty name to the preceding object. It resolves as
  `/a:x` does, walking from `/a`. l.769 speaks only of `/:verb` at the root. The core accepts it on every verb path,
  invocation and properties alike, and in `POST /act/modules?verb=a/:x`, normalized to `a:x` before storage, so the
  store and discovery hold one route. `/a//:x` stays `400` (an empty segment, l.519). Asked of the spec in
  restact/restact#127.
- A space or `?` in a pattern is a name character sent percent-encoded (`pchar-nc` includes `pct-encoded`, l.522).
  The core decodes paths before splitting (l.553-558), so it stores and matches decoded names: `verb=a%20b:x`
  deploys a verb that `POST /act/a%20b:x` invokes. Accepting them is correct and nothing changes. The `verb` parameter
  is form-decoded, so a literal `+` is sent as `%2B`, as on restactd.

### 8. The success response

- `200`, with the output bytes as the body and `Content-Type` the verb's `produces`, else `application/octet-stream`,
  as restactd. A script verb deployed without `produces` declares a type ([ADR 0046](0046-script-produces-default.md)).
- A deploy refuses `400` naming `produces` a value that is not exactly one media type (already in T3) or not a legal
  header value: a quoted parameter with a control character passes the media-type pattern today.
- Every response whose body is a verb's output carries `X-Content-Type-Options: nosniff` (l.1998) and the
  Content-Security-Policy of l.2001-2002, which the draft makes a MUST under a prefix and a SHOULD otherwise
  (l.2020-2021). A script-capable `produces` other than `text/html` adds `Content-Disposition: attachment`
  (l.2003-2012). `GET …:v/code` serves client-supplied content and gets the same fields (l.2022-2023). Host
  middleware that can replace them is in ADR 0004 (consequences).
- Every answer to a `GET` or `HEAD` on a bare verb path, success or refusal, carries `Cache-Control: private` and
  `Vary` on `Authorization` and the provider's identity fields (l.671-676): a verb's own `404` is otherwise
  cacheable by a shared cache. A success adds `no-cache` and the entity tag, so a client revalidates. An action's
  answer carries no caching fields (l.701-702).
- The `shortcut:` `404` for a bare verb path in `verbs.ts` (`serveVerb`) is replaced.

## Threat model

- A verb controls its output bytes, its error code and message, its log lines and its CPU up to the deadline (in
  process, plus one native builtin call past it) and the 24 MiB heap. Its output is served with `nosniff`, a policy that
  runs no script, and `attachment` for a script-capable type, so it cannot run script as the server's origin. Its codes
  pass `settle`: a server-attested code it was not handed becomes `invalid-input` with no `WWW-Authenticate` or
  `Retry-After`, a malformed code becomes `invalid-input`, and a message reaches only the problem's `detail`, a JSON
  string. It gets no imports in T4, so it reaches no store and no identity. A core with the object imports (ADR 0013)
  lets a
  verb reach the ObjectStore, and a core with the `identity` option lets it read a view of its caller through the
  `identity` import (ADR 0028).
- A deployer chooses `wall_ms` (clamped to 30 s), `mem_mb` (1 to 24 MiB, clamped), `produces` (one media type, a legal
  header value) and source up to 256 KiB. It cannot raise a limit past the ceiling or choose a header the core sets.
- A caller chooses the route, the method, the input (12 MiB, or what the URL holds), the preconditions and the
  credential. Resolution never depends on the caller, so a caller cannot steer which code runs. `execute` is decided
  on the effective definition for the caller's own principal, a refusal is `401` or `403`, and a function's answers
  are private to the caller. Input that the core cannot read in full is refused rather than run without.
- Host code names principals through `core.invoke`, and is trusted (ADR 0007).

None of them gains authority beyond the caller's: the verb runs as the caller and T4 gives it nothing that carries
authority.

## Runtimes

The design holds on the Node pool and on the in-process driver (Node without the pool, Deno, Bun, workerd). The
differences are the runner's (ADR 0003): only the pool ends a pure loop at the deadline. The content detection of
section 2 reads `Content-Length` and `Transfer-Encoding`, which every Fetch runtime keeps as request header fields.
Node runs the full suite; Deno, Bun and workerd run a smoke.

## Alternatives considered

- Resolution that skips a definition the caller may not execute: l.763-769 forbid it, and the caller's policy would
  pick which code runs.
- The `execute` decision before the kind check: it would hide a verb's kind from a caller who may not run it, but the
  existence of the verb is already disclosed by its `403` (l.767-769), and restactd answers `405` first.
- Carrying a `GET`'s content across the seam: adapters on Node could read it (Express's stream,
  `@hono/node-server`'s `c.env.incoming`), but workerd and Deno give no body, so one request would be answered
  differently by runtime, and ADR 0004's seam would change.
- Running a `GET` that carries content with an empty input: it discards what the client sent (l.696-697).
- Lossy `URLSearchParams` decoding of `input`: `%FF` would reach the verb as U+FFFD, bytes the client never sent.
- `mem_mb` below 24 accepted and raised to 24 on a runner without `heapCap`: a deployer would believe a lower limit
  holds. Refused `400`: the declaration is well formed, only unenforceable.
- `wall_ms` over the ceiling refused: the conformance fixtures declare 30000, and restactd clamps.
- `script-error` as `trap` or `internal`: `trap` names a WebAssembly trap, `internal` says the request did not cause
  the failure, and restactd keeps it the verb's.
- A strong entity tag over a function's output, as restactd sends: l.677 asks for a weak one.
- Refusing script-capable `produces` at deploy: it would rule out SVG or XML output that `attachment` serves safely.
- `core.invoke` decoding its route: T5 would need a second parser for `compose`, whose paths are never decoded.
- `@restact/runner` as a dependency of the core for its types: a structural type of one method does the same.

## Consequences

- Reads of `code`, `meta` and `policy` now resolve up, so T3's tests that read a child path move to the effective
  definition.
- A deploy now refuses source over 256 KiB and, on a runner without `heapCap`, `mem_mb` below 24, clamps `wall_ms` and `mem_mb`, normalizes `a/:x`,
  and refuses a `produces` that is not a legal header value.
- Each function call hashes its output once for the entity tag.
- Expected reds in T6, beside E3 (#27): `CORE/LIM-01` (heap exhaustion is `507`, restactd#1239); `CORE/LIM-02`
  (a SHOULD, warns: the tick cap outlasts every wall limit); and, under N2, every core check that sends a
  function's input as `GET` content: `CORE/METH-01`, `CORE/RES-02`, `CORE/RES-04` and `CORE/RES-05`.

Rulings (Nathan, 2026-11-11):

- N1: `mem_mb` below 24 is refused `501` naming the parameter, as above; restactd is asked for a per-call heap cap
  in the run frame (restact/restactd#1428), after which the core honours lower values. In the conformance suite only
  CORE/LIM-05, a SHOULD check from nightly-20261120 on, sets `mem_mb` (16). restactd#1239 only turns the later heap
  exhaustion into a `507`.
- Amendment line, 2026-11-25 (#288; Chris on #17): restactd#1428 is in the runner pin as `heapBytes`, so the floor is
  the runner's 1 MiB minimum and the core passes the stored `mem_mb` as the heap cap, on a runner that reports
  `heapCap`. On one that does not, N1's `501` stands. CORE/LIM-05 passes.
- N2: a function's input sent as `GET` content is refused `400` naming `?input=`, the form l.689-691 requires
  (content is a MAY, l.691). restactd is asked to move `CORE/METH-01`, `CORE/RES-02`, `CORE/RES-04` and
  `CORE/RES-05` to `?input=` (restact/restactd#1429, closed 2026-11-12). All four pass at the pin
  (ADR 0008). The answer is the same on every runtime, which the seam change above could not give.

Revisit when restactd#1428 or restactd#1239 is re-pinned.

## Tests

Each line is one rule and its draft line. "stub" drives `core.fetch` or `core.invoke` with a stub runner whose
`invoke` returns a chosen outcome and records its arguments; "runner" uses the real `js_runner.wasm` through
`createRunner` (and the pool where marked), with the helpers in `packages/runner/test/invoke-helpers.ts`
(`verb`, `forge`). The four tests #31 names are marked #31.

Resolution:

- stub, #31: most-specific match: `counters/2:v` beats `counters/{id}:v` for `/counters/2:v`, deployed in both
  orders; `/counters/3:v` runs the wildcard (l.776-783).
- stub: `ws/1/{id}/{id}` beats `ws/{id}/pages/{id}` for `/ws/1/pages/9:v` (l.780).
- stub: a deeper wildcard beats a shallower literal (l.784-787).
- stub: a definition on `a` runs for `/a/b:v`; a root definition runs for `/a/b:v`; `/:v` runs only the root
  definition (l.758-760, l.769-770).
- stub: `/x/%7Bid%7D:v` runs a `x/{id}` definition and never a literal one (l.559-563).
- stub: a more specific definition the caller may not execute is `403` (anonymous `401`), with a less specific one it
  may execute deployed (l.767-769).
- stub: an unresolved route is `404` `not-found`; a throwing `list` or `get` is `503`.
- stub: `GET /a/b:v/code`, `/meta` and `/policy` with `v` on `a` answer the ancestor's, with `Content-Location`
  naming `<base>/act/a:v/<property>`; on `/a:v/code` there is none; the ancestor's `read` decides (l.795-796).
- stub: `PUT /a/b:v/code` with `v` on `a` creates `a/b:v` and leaves `a:v` (l.789-790); with no `v` inherited it is `404`
  (#785).

Methods and input:

- stub, #31: `GET` on an action is `405` with `Allow: POST, OPTIONS`, and the runner is not called (l.669-702).
- stub: `POST` on a function is `405` with `Allow: GET, HEAD, OPTIONS`; `PUT` and `DELETE` on either are `405` with
  its `Allow`.
- stub: `OPTIONS` on a bare verb path is `204` with the kind's `Allow`; on an unresolved route, `404` (l.1783-1786).
- stub: `HEAD` on a function runs it and answers `200` with `Content-Type` and `ETag` and no body.
- stub: `?input=alpha%20beta` and `?input=alpha+beta` hand the verb `alpha beta`; `?input` hands it empty input
  (l.689-691).
- stub: `?input=%FF` and `?input=a&input=b` are `400`, and the runner is not called.
- stub: `GET` with `?input=x` and `Content-Length: 5`, or `Transfer-Encoding: chunked`, is `400` and the runner is not
  called (l.693-695); with `Content-Length: 0` it runs.
- stub: `GET` with `Content-Length: 5` and no `input` parameter is `400` with a detail naming `?input=`.
- stub: `POST` to an action with `?input=x` is `400` naming `input`.
- stub (#689): on a function, an action, an HTTP, a native and an inherited verb, a plain, encoded, repeated or empty name,
  `access_token` and a `_` name are `400` naming the parameter, and nothing runs, is claimed or is read; a caller without
  `execute`, an absent verb, the wrong method and a full admission share answer as without a plain name.
- stub: `POST` to an action with `If-Match` or `If-None-Match` is `400`, and the runner is not called (l.1551-1553).
- stub: a function answered with `ETag: W/"…"`: `If-None-Match` with it, or `*`, gives `304` with `ETag`,
  `Cache-Control` and `Vary`; `If-Match` with it gives `412`; `If-Match: *` gives `200` (l.676-682).
- stub: order: a `GET` with both inputs on an unresolved route is `400`; a `GET` on an action by a caller without
  `execute` is `405`; a `POST` with `If-Match` by a caller without `execute` is `400`.

Authority:

- stub: `execute: "sub:alice"`: alice runs, bob is `403`, the anonymous `401` with `WWW-Authenticate`
  (l.1298-1302).
- stub: a record with no owner and `execute: "owner"`: the anonymous runs, alice is `403`.
- stub: an unparseable stored verb policy is `503`.
- stub: a verb requiring an unadvertised token is `501` to a caller with `execute` and `403` to one without
  (l.995-996).
- stub, #31: `invoke` and HTTP refuse alike for one principal: for an unresolved route (`404`), a refused caller
  (`403`), the anonymous refused (`401`), an unadvertised requirement (`501`), input over 12 MiB (`413`), a runner
  `timeout` (`504`) and a forged `timeout` (`422`), `core.invoke` and the HTTP invocation give the same status and
  code.
- stub: `core.invoke` runs a function and an action; refuses `a:v/code` with `400`; does not decode `a%2Fb:v`; a
  malformed principal is `500`.
- stub: the runner call carries no imports, and its `onLog` reports route and depth 0.
- stub: `createCore` throws on a runner without `invoke`.

Limits:

- stub: `deadlineMs` is 2000 with no `wall_ms`, 500 with `wall_ms=500`, and 30000 with `wall_ms=60000`, whose meta
  shows `maxDurationSeconds: 30` (l.949-951, l.1158).
- stub: `mem_mb=64` deploys with `maxMemoryBytes: 25165824` and the runner gets `heapBytes: 25165824`; `mem_mb=8`
  stores and passes 8 MiB; with no `mem_mb` the runner gets no `heapBytes`.
- stub without `heapCap`: `mem_mb=8` is `501` naming `mem_mb`, nothing stored; a stored 8 MiB record is `501` at invoke
  and the runner is not called.
- real runner, both drivers: a script deployed with `mem_mb=2` that retains 8 MiB answers `507` `memory-limit`.
- stub: a body of 12 MiB runs; 12 MiB + 1 is `413` `payload-too-large` and the runner is not called.
- stub: a deploy of 256 KiB of source succeeds; 256 KiB + 1 is `413`, nothing stored.
- stub: the core's input and source caps equal the runner's `MAX_INPUT_BYTES` and `MAX_SOURCE_BYTES`.
- stub: `defaultCapabilities` carries the four members of section 4 and no `maxComputeUnits` (l.1166, l.1822-1830).
- runner, pool: `while (true) {}` with `wall_ms=300` is `504` `timeout` (l.1163-1165).
- runner: unbounded recursion is `507` `memory-limit`.
- runner: heap exhaustion is `507` `memory-limit` (l.1164; restactd#1239, in the pin since nightly-20261123).

Settlement:

- stub: each row of the runner-code table gives its status, code and detail; `host-error` does not echo its message.
- stub, #31: a forged reserved code settles to `invalid-input`: unminted `timeout`, `unauthorized`, `unavailable`,
  `memory-limit` and `host-error` are `422` `invalid-input`, the detail names the code, and there is no
  `WWW-Authenticate` or `Retry-After` (l.1704-1719).
- runner: a verb forging `unauthorized` with `forge` is `422` `invalid-input` with no `WWW-Authenticate`.
- stub: unminted `forbidden`, `not-found`, `conflict` and `invalid-input` are `403`, `404`, `409` and `422` with their
  own code (l.1704-1706).
- stub: `verb-not-deployed`, minted or not, is `404` `not-found` (l.1233-1235).
- stub: codes `Bad`, `a--b`, `-a`, an empty code and a 65-byte code are `422` `invalid-input` with the message kept.
- stub: `out-of-stock` is `422` `out-of-stock` (l.1723-1725).
- runner: a verb that throws is `422` `script-error` with its message.
- runner: a verb that calls an `identity` function and returns the refusal is `501` `unsupported-feature`.
- stub: every problem on a bare verb path carries `restact_verb: ":v"`, the `404` for an unresolved route included
  (l.1658-1660); on a property path it is `:v/code`, `:v/meta` or `:v/policy`.
- stub: a verb whose `produces` is `application/problem+json` has its output passed on unchanged, JSON or not, and
  `core.fetch` resolves.
- stub: an anonymous caller refused a read of `code`, `meta` or `policy` gets `401` with the challenge
  (l.1298-1299).
- stub: a newline or escape in the invoked route reaches the log sink percent-encoded; a route with a lone surrogate is `400` `invalid-input` and logs nothing.

Features:

- stub: discovery lists `query-input` always, `conditional-requests` with `data-plane`, `source-languages` with
  `code-management` and `acceptedSourceLanguages: ["text/javascript"]`, and none of `composition`,
  `verb-not-deployed`, `caller-identity`, `runs-as-owner` or `verb-private-default` (l.699-700, l.306).
  Amended 2026-12-24 (#897): it lists `verb-private-default` with `code-management`.
- stub: with a read-only VerbStore, neither `source-languages` nor `acceptedSourceLanguages`, and `query-input` still.

Grammar:

- stub: `POST /act/a/:x` runs `a:x`; `GET /act/a/:x/meta` reads it; `/act/a//:x` is `400` (l.519, l.526-528).
- stub: `POST /act/modules?verb=a/:x` stores and lists `a:x`.
- stub: `verb=a%20b:x` and `verb=a%3Fb:x` deploy, and `POST /act/a%20b:x` and `POST /act/a%3Fb:x` run them
  (l.522, l.553-558).

Response:

- stub: a success is `200` with the output and `Content-Type` from `produces`, else `application/octet-stream`.
- stub: a success carries `X-Content-Type-Options: nosniff` and the policy of l.2001-2002;
  `produces=image/svg+xml` adds `Content-Disposition: attachment`, `text/html` does not (l.1996-2012).
- stub: a function's `200`, and its `403` and verb-own `404`, carry `Cache-Control: private` and `Vary` on
  `Authorization` and the identity fields; the `200` adds `no-cache` (l.671-676).
- stub: a deploy refuses `produces=text/plain, text/html` and `produces=text/plain;a="x<CR>y"` with `400` naming
  `produces`.
- stub: `GET …:v/code` carries `nosniff` and the policy (l.2022-2023).
- runner: a JavaScript echo action and word-count function answer through `core.fetch` on `createRunner` and on the
  pool.

## Amendment, 2026-12-22: the process pool

For ADR 0024 slice 7 ([#247](https://github.com/restact/restact-js/issues/247)), as ADR 0023's Amendments list has it.
The process pool is built and not exported. On it, sections 4 and 5 read as on the pool, with these differences:

- Wall clock: the pool preempts at the deadline by ending the child. A child serves one call, so a call can wait for a
  child to start, and that wait counts against its `deadlineMs`.
- Memory: a script's `mem_mb` is its heap, as above. Each child also has a data limit, `memoryLimitBytes`. A run whose
  child ends with V8's out-of-memory line is `memory-limit` (`507`, minted), "the executor ran out of memory during the
  call".
- Output: a result that does not fit the channel's 64 MiB frame is `memory-limit` (`507`). The largest output is
  67,108,850 bytes.
- `unavailable` (`503`) also covers a child that failed to start, the uid preset's helper being down and every slot
  lost. A child that dies in `validate`, out of memory included, is `host-error`, which section 4 answers `503` at deploy.

Amended 2026-12-28 ([#247](https://github.com/restact/restact-js/issues/247)): the pool is exported from `@restact/runner/process`.

## Amendment, 2026-12-24: a new verb is its owner's alone

For [#897](https://github.com/restact/restact-js/issues/897). Nathan Byrd ruled on 2026-12-24, on
[restact/restact#377](https://github.com/restact/restact/issues/377), that a new verb starts owner-only on every server.
The rules are the draft's, under "Creating a verb", "Overriding an inherited verb by saving code" and "Editing an
existing verb", and the `verb-private-default` row of the feature-token registry.

- `POST /act/modules` creates a verb with `read`, `execute` and `write` each `owner`. `exec=public` sets `execute`
  alone.
- A replacement keeps the stored policy, the owner's own replacement included. The owner's `exec` sets `execute` alone.
- An override through `PUT …:verb/code` keeps the inherited `read` and `execute` rules, in which `owner` now names the
  new owner. Its `write` rule is its owner's alone.
- With no authentication configured, the anonymous principal owns every verb and every caller matches `owner`, so a
  verb there stays usable by everyone.
- A webhook verb must be deployed with `exec=public` (ADR 0032 section 4). Leaving `exec` out is now that section's
  `400`.

A create and an override store all three rules, so what a record means does not depend on a default. That leaves a
stored record that lacks a rule, or the whole policy: one written under the public default, or by something other than
the core. **An absent rule admits the owner alone.** This is the draft's own reading of a policy that omits an action
("Complete policies" in the simple profile).

- It never opens a verb that its owner did not open. Nothing in such a record shows that anyone chose `public`.
- It closes a record stored under the public default to everyone but its owner, until the owner sends
  `PUT …:verb/policy`. The packages are unreleased, so nothing is migrated.
- A native verb is not affected. Its registration requires `execute`, `read` falls back to `execute`, and its record
  states all three rules (ADR 0040).

Rejected: reading an absent rule as `public`, which keeps the old records as they were. A store that loses a policy, or a
host that seeds a record without one, would then publish the verb and its source, and `exec=owner` records written under
the old default, which hold `execute` alone, would keep their source public.
