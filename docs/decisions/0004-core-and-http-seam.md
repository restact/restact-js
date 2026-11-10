# 0004. Core package and HTTP seam

Status: Accepted, 2026-11-10, approved by Chris.

## Context

restact-js serves the REST:ACT core profile from inside other applications: Hono on any runtime, Express on
Node, and a Medusa app (#6). The rules every conformant server follows (§conformance l.255-265) must hold the
same way whichever framework carries the request, on every runtime the runner supports (ADR 0003). A server
mounted inside an application sits under a path prefix beside the application's own routes.
stackumi/restact#95 gives such a server a base URL; its text is on the `spec/95-base-path` branch of
stackumi/restact, not yet merged. Callers are untrusted: they choose the path, every header field, the body
and the credential.

Line numbers in this record and in records 0005 to 0008 are to `draft-byrd-restact-protocol-00.md` at
stackumi/restact f045aff.

## Decision

Packages:

| Package                             | Holds                                                                                                                                                                                                                         | Runtimes                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `@restact/runner`                   | the drivers (ADR 0003), plus `invokeSync` and `asyncImports` (#20) and a per-call `onLog` (#21)                                                                                                                               | all; the pool on Node only |
| `@restact/core` (`packages/core`)   | every protocol rule: base-path routing, the path grammar, the cross-site check, the call to the principal provider, policy, the data plane, deploy, discovery, invocation, composition and error mapping; and `memoryStore()` | all                        |
| `@restact/core/bearer`              | the default principal provider (ADR 0006)                                                                                                                                                                                     | all, on WebCrypto          |
| `@restact/hono`, `@restact/express` | converting requests and responses, choosing the body, mounting at the base                                                                                                                                                    | Hono all; Express Node     |

`@restact/core` imports only types from `@restact/runner` and nothing from `node:`. The Biome rules that keep
`node:` imports and Node globals out of the runner's default entry (ADR 0001) cover it too. The adapters come
after the core and hold no protocol logic.

The seam is `core.fetch(request, host)`: a Fetch `Request` in, a `Response` out. Hono passes `c.req.raw` and
its context. Express builds a `Request` from `req.originalUrl` and passes `req`. The core treats `host` as
opaque and hands it only to the principal provider (ADR 0006). Hono, Deno, Bun and workerd use these types
natively and Node 22 has them as globals, so only Express pays a conversion.

Base path:

- One core instance serves one base path, the `basePath` option of `createCore`.
- The core never takes the base path from `Host`, `X-Forwarded-Prefix` or any other request header field. The
  `service` object of discovery does not depend on the caller (§discovery l.1534-1535), and a prefix a caller
  could choose would reach other callers through every link the server writes.
- The core removes the base path from the request path only at a segment boundary: under `/restact`,
  `/restact/v1/x` is inside the base and `/restactx/v1/x` is not. A request outside the base is answered
  `404` (`not-found`) and reaches no store.
- Discovery is at `<base>/.well-known/restact` (§discovery l.1514-1516), and objects, verbs and deploy are
  at `<base>/v1/...`, where restact-conformance looks once it is given the base URL.
- Object paths and routes never carry the prefix: a discovery `route`, `$name`, the path of a `readers:`
  matcher, a path a verb composes, and every path a store sees. URI references always carry it: `Location`,
  `Link`, `$links`, `$verbs` and `service.openapi`. Mounting the same stores under another prefix changes no
  stored data or policy.

Request bodies:

- Hono: the body of `c.req.raw`, unread.
- Express: the request stream when nothing has read it, or the `Buffer` that `express.raw()` leaves in
  `req.body`. Any other body a parser has already read (an object from `express.json()` or
  `express.urlencoded()`, a string from `express.text()`) is refused with `500` (`internal`, §errors l.1440)
  and a detail naming the fix: mount `express.raw()` on the base, or mount the adapter before the host's body
  parsers. The request did not cause the failure; the host's setup did.

A parsed body is refused, not re-serialised, because re-serialising loses what the core must check.
`JSON.parse` keeps the last of two members with the same name, so a duplicate name, which I-JSON (RFC 7493)
forbids, disappears. An integer outside ±(2^53−1) is rounded to the nearest double before the core sees it,
so the refusal §Native representation requires (l.676-678) cannot fire and a different number would be
stored. And a verb would receive bytes the caller never sent. A string from `express.text()` has already been
decoded with a charset the parser chose, with the same last effect.

## Threat model

A caller controls the path, the header fields, the body and the credential. The base path comes from
configuration, so no header field steers discovery or the links the server writes. The prefix is removed at a
segment boundary, so `/restactx` never reaches the core's routes. The core reads the body bytes the caller
sent, so its number and member-name checks run on what was sent. The path grammar and the authority a request
needs are decided before any store call (ADR 0005). The adapters only convert and mount, so a framework
difference cannot change an authorization decision. A caller gains nothing beyond its own authority.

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

## Consequences

- An Express app with a global `express.json()` gets `500` on every request under the base that has a JSON
  body, until it mounts the adapter first or adds `express.raw()` for the base. The Express README says so.
- The Express adapter decides by whether the request stream was read, not by the type of `req.body`:
  body-parser 1.x, which Express 4 uses, sets `req.body` to `{}` on a request it skipped.
- Express pays one `Request` and one `Response` conversion per request.
- Two mounts in one application are two cores, with two discovery documents and two sets of stores.
- Behind a proxy that removes the prefix, the request path no longer carries the base the core writes into
  links. One `basePath` option cannot describe both, so that deployment is not served; #26 tracks it.
- Host middleware that runs after the adapter can replace the headers the core sets on verb output
  (§security l.1758-1774); #26 tracks checking that on both frameworks.

Revisit when:

- stackumi/restact#95 merges: cite its Base URL section and check the rules above against the merged text.
- A deployment needs a proxy that removes the prefix (#26).
- A host can give the adapter only a parsed body, as a Medusa route may (#6).
