# 0004. Core package and HTTP seam

Status: Accepted, 2026-11-10. Amended 2026-11-14 for `\` in the path (#90).

## Context

restact-js serves the REST:ACT core profile from inside other applications: Hono on any runtime, Express on
Node, and a Medusa app (#6). The rules every conformant server follows (§conformance) must hold the same way
whichever framework carries the request, on every runtime the runner supports (ADR 0003). A server mounted
inside an application sits under a path prefix beside the application's own routes, and §base-url makes that
mount point the path prefix of the server's base URL. Callers are untrusted: they choose the path, every header
field, the body and the credential.

Section references in this record and in records 0005 to 0008 are to `draft-byrd-restact-protocol-00.md` at
stackumi/restact be1b753, by section anchor and, inside a long section, by paragraph name.

## Decision

Packages:

| Package                             | Holds                                                                                                                                                                                                                         | Runtimes                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `@restact/runner`                   | the drivers (ADR 0003), plus `invokeSync` and `asyncImports` (#20) and a per-call `onLog` (#21)                                                                                                                               | all; the pool on Node only |
| `@restact/core` (`packages/core`)   | every protocol rule: base-path routing, the path grammar, the cross-site check, the call to the principal provider, policy, the data plane, deploy, discovery, invocation, composition and error mapping; and `memoryStore()` | all                        |
| `@restact/core/bearer`              | the default principal provider (ADR 0006)                                                                                                                                                                                     | all, on WebCrypto          |
| `@restact/hono`, `@restact/express` | converting requests and responses, choosing the body, mounting at the base                                                                                                                                                    | Hono all; Express Node     |

`@restact/core` imports only types from `@restact/runner` and nothing from `node:`. The Biome rules that keep
`node:` imports and Node globals out of the runner's default entry (ADR 0001) cover it too. `@restact/express`
runs only on Node, so a Biome override turns `noRestrictedImports` and `noRestrictedGlobals` off for
`packages/express/src/**`, as the existing override does for `packages/*/src/node/**`; `@restact/hono` stays
under both rules. The adapters come after the core and hold no protocol logic.

The seam is `core.fetch(request, host, target)`: a Fetch `Request` in, a `Response` out. Hono passes `c.req.raw` and its
context. Express builds a `Request` and passes `req`.

`target` is the request-target as the server received it, before URL parsing, or `null`. It is required, so every caller
decides; leaving it out cannot silently skip the check. WHATWG URL parsing removes `.` and `..` segments, `%2e` forms
included, so the `Request` alone cannot show the core a path §grammar refuses. With a target, the core refuses with
`400` (`invalid-input`) one whose path has a `.` or `..` segment, literal or percent-encoded in either case, or a `\`
anywhere, right after the `hosts` check and before the base path. The path is the target before its first `?` or `#`,
with tab, CR and LF removed, as URL parsing removes them for `http` and `https`. A target that is neither a string nor
`null` is a `500`. An adapter on Node passes the target it has (`req.originalUrl` on Express, the incoming `url` on
`@hono/node-server`), and the Hono adapter only while that target names the request it serves, so a re-dispatch or a
binding named `incoming` cannot stand in. With no target (`null`) the core looks for dot segments in the `Request`'s
own `url` (Nathan, 2026-11-12), and for a `\` there too. Deno and workerd hand that over as received, dot segments
included, so the core refuses them there too; whether they keep a `\` there is not verified. Where the runtime parsed
it first (Node's `Request`, Bun 1.4) it has none left, and the core serves the path as the platform normalized it,
which §grammar exempts (stackumi/restact#115).

The `\` (#90). It is not a URI character (RFC 3986 §2), and URL parsing reads it as `/` for `http` and `https`, so
`/restact\v1\x` is served as `/restact/v1/x` while a proxy or router in front that decides on the target sees another
path (§security "Paths a platform normalizes", stackumi/restact 254f20b). RFC 9112 §3 says a recipient of an invalid
request-line SHOULD answer `400` or redirect `301`, and SHOULD NOT correct it and process it, since one can be crafted
to pass a security filter on the way.
`@hono/node-server` already refuses it before the adapter runs; Express under a root mount, and any host that calls
`core.fetch` itself, hand it to the core. The refusal is the dot-segment check's: the same text, the same step, the
same Problem body with no detail, so the order of the two is never observable. Three forms pass:

- `%5C`, a percent-encoded name character (§grammar `pct-encoded`). URL parsing keeps it, the core decodes it into a
  name holding `\`, and the one link the core builds from a name (`Content-Location`, ADR 0009 section 1) encodes
  each segment with `encodeURIComponent`, so the `\` goes out as `%5C` again.
- A `\` in the query. URL parsing does not read it as `/` there, so nothing in front can disagree with the core, and
  a function's `?input=` JSON written unencoded carries one.
- A `\` in the fragment, which a request-target does not carry and the check already ignores.

Encoded braces (#45, ADR 0012 on its branch) read the same text. A target with a `\` is refused before anything reads
a brace in it, and brace handling does not change here.

The Express `Request`:

- The URL. An absolute-form request-target (`req.originalUrl` beginning `http://` or `https://`) is the URL
  itself, since RFC 9112 §3.2.2 requires an origin server to accept that form and to take the host from the
  target; one that does not parse is refused `400` (`invalid-input`). Otherwise the URL is the scheme, `://`,
  the `Host` field Node received (`req.headers.host`, never `X-Forwarded-Host`), then `req.originalUrl`. The
  scheme is `https` when `req.socket.encrypted` is true and `http` otherwise, never `req.protocol`, which
  under `trust proxy` follows `X-Forwarded-Proto`. This is how `@hono/node-server` builds `c.req.raw.url`
  (`newRequest` in `dist/index.mjs`, verified at 2.1.6), so the `Host` and cross-site checks (ADR 0006) see
  one URL on both frameworks.
- The header fields come from `req.rawHeaders`, so a repeated field reaches the core joined with `, ` as Fetch
  joins it. Node's `req.headers` keeps only the first of two `Authorization` fields.

`core.fetch` refuses with `400` (`invalid-input`) a request whose `Host` field value is not one `uri-host [ ":"
port ]`, whichever form the target takes, as RFC 9112 §3.2 requires, before it parses the URL, checks `hosts` or
calls the principal provider (Nathan, 2026-11-12). An empty value is refused too: `http` and `https` need a
non-empty authority, and RFC 9112 §3.3 lets a server reject a request without one. An IP literal must parse as an
IPv6 address; an IPvFuture literal (`[v1.x]`) is refused because the URL parser refuses it anyway. Fetch joins repeated
field lines with `, `, which no `uri-host` holds, so the same check refuses a repeated `Host`: `@hono/node-server` 2.1.6
and Bun 1.4 join the lines while their URL takes the first, Express joins them by building its fields from
`req.rawHeaders`, and Deno 2.9 refuses them itself. A request with no `Host` field passes to the URL checks:
HTTP/2 carries the authority in `:authority`, which `@hono/node-server` and Deno put in the URL and leave out of
the header fields; HTTP/1.0 may omit `Host`; and a `Request` built in code, such as Hono's `app.request()`, has
none. Node's parser (`requireHostHeader`) and Bun refuse an HTTP/1.1 request without `Host` with an empty `400`
before any adapter runs; Deno does not (Consequences). Express has no URL to build a `Request` from when `Host`
is missing or gives a URL that does not parse, and answers those with the same `400` itself (#67). This is HTTP
message validation and holds no REST:ACT rule. The `hosts` check reads the URL, never the `Host` field (ADR 0006).

The core treats `host` as opaque and hands it only to the principal provider (ADR 0006). Hono, Deno, Bun and
workerd use these types natively and Node 22 has them as globals, so only Express pays a conversion.

Base path:

- One core instance serves one base path, the `basePath` option of `createCore`. `createCore` refuses a value
  outside §base-url's prefix grammar: empty, or one or more segments each preceded by `/`, each a `segment-nz`
  that is neither `.` nor `..`, never ending with `/`.
- The core never takes the base path from `Host`, `X-Forwarded-Prefix` or any other request header field.
  §base-url allows a header field only from a proxy the server is configured to trust, and the core trusts
  none: the `service` object of discovery does not depend on the caller (§discovery "Per-caller listing"), and
  a prefix a caller could choose would reach other callers through every link the server writes.
- The core removes the base path from the request path only at a segment boundary: under `/restact`,
  `/restact/v1/x` is inside the base and `/restactx/v1/x` is not. A request outside the base is answered
  `404` (`not-found`) and reaches no store.
- Discovery is at `<base>/.well-known/restact` (§discovery "Under a prefix"), and objects, verbs and deploy are
  at `<base>/v1/...`. Under a prefix the core does not answer at the origin's `/.well-known/restact`.
  restact-conformance finds both once it is given the base URL.
- Object paths and routes never carry the prefix: a discovery `route`, `$name`, the path of a `readers:`
  matcher, a path a verb composes or passes to a capability interface, and every path a store sees. URI
  references always carry it: `Location`, `Link`, `$links`, `$verbs` and `service.openapi`. A `$links` or
  `$verbs` value is written as a path that begins with the prefix, never a relative reference (§base-url
  "Paths in messages"). Mounting the same stores under another prefix changes no stored data or policy.

Request bodies:

- Hono: the body of `c.req.raw`, unread.
- Express, in this order: the `Buffer` that `express.raw()` leaves in `req.body`; else a `Buffer` in
  `req.rawBody`, which a host that parses bodies and keeps the raw bytes leaves there (Medusa's
  `preserveRawBody`), since those are the bytes the caller sent, but only when the request has no
  `Content-Encoding` (the verify hook of a body parser sees the decoded bytes, not the bytes sent; with one, the
  request is the `500` setup error below, as for a parsed body); else the request stream, when nothing has read
  it; else `500` (`internal`, §errors) with a detail naming the fix: mount the adapter before
  the host's body parsers, or mount `express.raw()` on the base. The last case covers a parsed body (an object
  from `express.json()` or `express.urlencoded()`, a string from `express.text()`) and a stream that something
  read without leaving a `Buffer`. A consumed stream is never read as an empty body. The request did not cause
  the failure; the host's setup did.
- `express.raw()` on the base needs `type: () => true`, so it reads every body whatever its `Content-Type`; a
  `limit` above the core's largest request cap, so that cap answers with Problem Details; and
  `inflate: false`, so the core gets the bytes the caller sent, as on Hono. A body over that `limit`, or one
  with a `Content-Encoding` (which body-parser then refuses itself), still gets Express's own error, not
  Problem Details. Mounting the adapter before the parsers is the fix the Express README leads with.

A parsed body is refused, not re-serialised, because re-serialising loses what the core must check.
`JSON.parse` keeps the last of two members with the same name, so a duplicate name, which I-JSON (RFC 7493)
forbids, disappears. An integer outside ±(2^53−1) is rounded to the nearest double before the core sees it,
so the refusal §representations requires cannot fire and a different number would be stored. And a verb
would receive bytes the caller never sent. A string from `express.text()` has already been decoded with a
charset the parser chose, with the same last effect.

## Threat model

A caller controls the path, the header fields, the body and the credential. The base path comes from
configuration, so no header field steers discovery or the links the server writes. The prefix is removed at a
segment boundary, so `/restactx` never reaches the core's routes. The URL comes from the request-target and
`Host`, never from a forwarding field or `req.protocol`. The core refuses a repeated, malformed or unparseable
`Host` before the principal provider sees the request, and checks the URL's host against the names it is configured
with before it uses it (ADR 0006). A request without `Host` that a runtime gives a `localhost` URL (Deno, #56) gets
what sending `Host: localhost` gets; a browser always sends `Host` or `:authority`. The core reads the body
bytes the caller sent, so its number and member-name checks run on what was sent, and a body it cannot get
whole is refused, never read as empty. The path grammar and every refusal that does not depend on stored data
come before any store call (ADR 0005). A dot segment or a `\` in the path is refused before the base path and the
provider, so a component in front that matches the request-target and the core never read two paths; a caller who
wants the normalized path can send it, so the refusal takes nothing from it. The adapters only convert and mount, so
a framework difference cannot change an authorization decision. A caller gains nothing beyond its own authority.

## Alternatives considered

- The core written against Express's `req` and `res` or Hono's context: protocol logic tied to one framework,
  and Express runs only on Node.
- Protocol logic in each adapter: two copies of every MUST to keep in step.
- A request type of our own in place of Fetch: a conversion on every runtime where Fetch is native.
- The base path from the framework's mount (`req.baseUrl`, Hono's route base): a mount path with parameters
  or a pattern varies per request and the caller picks it, so discovery and links would vary with the caller.
- The base path from `X-Forwarded-Prefix`: the caller sets it unless a trusted proxy replaces it, and the core
  cannot tell which happened.
- Accepting a parsed body and re-serialising it: hides duplicate member names, rounds integers before the
  core can refuse them, and changes the bytes a verb receives.
- The Express URL's authority from `req.host` or `X-Forwarded-Host`, or its scheme from `req.protocol`: under
  `trust proxy` they follow fields the caller may set (`X-Forwarded-Host`, `X-Forwarded-Proto`), and the URL
  would differ from what Hono sees for the same request.
- Refusing an absolute-form target: RFC 9112 §3.2.2 requires a server to accept it, and `@hono/node-server`
  does, so the two frameworks would answer one request differently.
- The `Host` check in each adapter: a copy of the check and of the core's Problem Details body in every adapter,
  and none for a host that calls `core.fetch` directly.
- Refusing a request with no `Host` field: refuses HTTP/2, HTTP/1.0 and every `Request` built in code to close a
  gap on Deno alone (#56). Refusing it in the Hono adapter on Deno only: Deno hands over HTTP/2 the same way, and
  its handler info carries no HTTP version.
- Refusing a `\` in the Express adapter only (#90): no refusal for a host that calls `core.fetch` itself, and the
  dot-segment check it sits beside is already in the core.
- Refusing a `\` anywhere in the target, query included: RFC 9112 §3 allows it, but URL parsing does not move a `\`
  in the query, so it closes no gap and refuses a function's unencoded `?input=` JSON.
- Refusing `%5C` as well: it is a legal `pct-encoded` name character that no parser on the way reads as `/`.
- A `301` to the target with the `\` encoded, which RFC 9112 §3 also allows: `%5C` names another resource, not the
  path URL parsing would have served, and the dot-segment refusal beside it is a `400`.

## Consequences

- An Express app with a global `express.json()` gets `500` on every request under the base that has a JSON
  body, until it mounts the adapter first or adds `express.raw()` for the base. The Express README says so.
- The Express adapter decides by whether the request stream was read, not by the type of `req.body`:
  body-parser 1.x, which Express 4 uses, sets `req.body` to `{}` on a request it skipped.
- Express pays one `Request` and one `Response` conversion per request.
- Two mounts in one application are two cores, with two discovery documents and two sets of stores.
  §base-url lets two servers share an origin only when neither prefix is the other followed by further
  segments. No core sees the other mount, so the adapter READMEs say so.
- Under a non-empty prefix the server shares its origin with the application (§security "A server that shares
  its origin"). The Content-Security-Policy on every response whose body is a verb's output is then a MUST,
  and so are the same rules on every response that carries client-supplied content, `GET …:verb/code` among
  them. #26 tracks both.
- Behind a proxy that removes the prefix, the request path no longer carries the base the core writes into
  links. One `basePath` option cannot describe both, so that deployment is not served; #37 tracks it.
- Host middleware that runs after the adapter can replace the headers the core sets on verb output
  (§security "Verb output on the server's origin"); #26 tracks checking that on both frameworks.
- Deno 2.9.7 and 2.9.8 serve an HTTP/1.1 request without `Host` as `http://localhost:<port>`, which the default `hosts`
  accept (#56, Nathan, 2026-11-13). A `hosts` list without the loopback names refuses it `403`.
- A client that writes a raw `\` into a path, which some do for a Windows-style name, gets `400` wherever the core
  sees it; `%5C` is the spelling that reaches the object.

Revisit when:

- A deployment needs a proxy that removes the prefix (#37).
- A host can give the adapter only a parsed body, as a Medusa route may (#6).
- Deno refuses an HTTP/1.1 request without `Host`, or tells a handler the HTTP version (#56).
