# 0006. Principal provider and fail-closed policy

Status: Accepted, 2026-11-10.

## Context

A server establishes a principal for each client request through the authentication mechanisms its operator
configures: an OAuth 2.0 bearer token, or the authentication of the application the server is mounted in,
such as a Medusa app's own sessions (#6). It never takes a principal from request content that no mechanism
authenticates, answers a missing or invalid credential `401` and a refused one `403`, and gives each identity
one subject that no other identity shares (§authentication). Policy matchers read the subject, roles, groups,
scopes and claims the mechanism establishes, and evaluation is deny-overrides with default deny (§authz
"Authorization policy"). A request without an identity is the one shared anonymous principal, which may not
deploy, write a verb property or write object data on a server with any authentication configured (§authz
"The anonymous principal").

A server that accepts a credential the browser attaches on its own, or lets an anonymous caller change state,
MUST refuse unsafe cross-site requests, and a server SHOULD refuse a request whose `Host` it does not
recognize (§security "Cross-site requests"). A server that does not advertise `delegated-tokens` MUST refuse
with `401` a bearer whose `aud` contains `restact-delegated` (§extensions).

Callers are untrusted and choose the credential and every header field. Host code is trusted.

## Decision

The principal provider is the only source of identity on the HTTP path. Illustrative, not the implementation:

```ts
type Principal = Readonly<{
  sub: string | null; // null: anonymous
  roles: readonly string[];
  groups: readonly string[];
  scopes: readonly string[];
  claims: ReadonlyMap<string, string>;
}>;
interface PrincipalProvider<H> {
  authenticate(
    request: Request,
    host: H,
  ): Promise<{ principal: Principal } | { refuse: "unauthorized" }>;
  readonly configured: boolean; // establishes principals for client requests (§authentication "Anonymous")
  readonly identityFields: readonly string[]; // request header fields identity is read from, for Vary
}
```

- The core calls `authenticate` once per request, passing the `host` value the adapter gave it (ADR 0004).
  An adapter or a host route handler never names a principal.
- `core.invoke` takes the principal from trusted host code instead (ADR 0007), as §authentication lets an
  application that starts an invocation itself name the principal it runs as. Both paths share policy, limits
  and error settlement.
- The core validates the principal, copies it and freezes the copy: `sub` a non-empty string or `null`,
  `roles`, `groups` and `scopes` arrays of strings, and `claims` string values copied into a new `Map`. A
  `Map` lookup reads no prototype, so `identity.claim("__proto__")` and a `claim:constructor=…` matcher find
  only a claim of that name. Policy and the `identity` imports (§caller-identity) read only the copy, so the
  provider cannot change an identity during an invocation.

Checks before authentication:

- Host: the core refuses with `403` (`forbidden`) a request whose authority, the host and port of the request
  URL that the adapters take from `Host` (ADR 0004), is not one of the `hosts` the deployment configures. The
  default is the loopback names (`localhost`, `127.0.0.1`, `[::1]`), and `"*"` turns the check off for a
  deployment whose proxy checks `Host` already. This is §security's defence against DNS rebinding, answered
  as restactd's ADR-0117 answers it.
- Cross-site: the core refuses with `403` (`forbidden`) a cross-origin request whose method is not safe, by
  §security's test (`Sec-Fetch-Site`, else `Origin` against the request's authority), unless its origin is one
  the deployment names as allowed. It runs for every provider. The MUST covers a provider whose credential the
  browser attaches on its own, such as a host session cookie, and every server where an anonymous caller can
  change state. A configured server is one of those whenever an action's `execute` policy admits `public`,
  the born policy on a server without `verb-private-default` (§deployment "Born policy"), and the core cannot
  rule that out ahead of a request. Everywhere else, running the check meets the SHOULD.

The anonymous principal:

- When `configured` is true, the core refuses an anonymous deploy, verb-property write or data-plane write with
  `401` (`unauthorized`, §authz "The anonymous principal"). The refusal depends on nothing stored, so it comes
  before the non-reader answer (§non-reader), and it is step 3 of §grammar's "Order of refusals". Reads, and
  invocations an `execute` policy admits, stay open to the anonymous principal.

Fail closed:

- A provider that throws or rejects: `503` (`unavailable`, §errors).
- A malformed principal: `500` (`internal`).
- `refuse`: `401` (`unauthorized`).
- None of the three falls back to the anonymous principal.
- Policy evaluation returns allow, deny or error. An error is a store failure, a stored policy the core cannot
  parse, or a matcher the core does not know, in an allow rule or a deny rule; each is `503`. It is never
  allow, and never the non-reader answer (§non-reader), which would tell the caller that nothing is stored
  there. An unknown matcher read as a non-match would turn a deny rule off, so it fails closed instead.

The bearer provider:

- `@restact/core/bearer` is the default provider: an OAuth bearer JWT, verified with `jose`. `configured` is
  true and `identityFields` is `["authorization"]`.
- Its configuration requires the issuer, the audience, an algorithm allowlist and the key or JWKS URL, and the
  provider refuses to construct without them. `jose` checks `iss` and `aud` only when it is given them, and
  the allowlist keeps a key from being used with an algorithm it was not issued for.
- No `Authorization` field gives the anonymous principal. Any `Authorization` field the provider cannot verify
  gives `refuse`, so `401`, never anonymous: another scheme, `Bearer` with an empty or malformed token, a
  repeated field (which arrives joined with `, `, as Fetch joins repeats, and no token contains that), and a
  token that fails verification, has expired, or carries `restact-delegated` in `aud` beside any other
  audience.
- It maps `sub`, the `roles` and `groups` arrays, the space-delimited `scope` claim and other scalar claims
  onto the principal under the names §authz binds.

`jose` costs:

- One package, MIT, no dependencies of its own, about 222 KB unpacked across 80 files (6.2.16). The provider
  imports only what JWT verification needs.
- It uses WebCrypto only, so it runs on Node, Deno, Bun, workerd and browsers and breaks no runtime the core
  supports.
- It has a single maintainer (panva). The 3-day release-age rule (ADR 0001) applies: the newest version past
  that age is pinned when #28 starts, and 6.2.16, published 2026-11-08, clears it on 2026-11-11.
- It is a dependency of `@restact/core`, so it installs with the core, but only `@restact/core/bearer`
  imports it. A host with its own provider never loads it.

## Threat model

A caller controls the credential and every header field. A request naming a host the deployment did not
configure is refused before anything else reads it, so a page reached through DNS rebinding cannot pass the
origin comparison. A credential that fails verification is `401`, a provider fault `503`, and neither ever
becomes anonymous, so breaking the identity backend cannot turn a caller into a different principal. An
anonymous caller cannot deploy or write on a configured server. A cross-site unsafe request is refused `403`
before any policy runs, whatever the provider. Claims live in a `Map`, so a claim name cannot reach an
object's prototype. A verb reads identity only from the frozen copy through the `identity` imports and cannot
change it. Host code names principals through `invoke` by design: the host is the identity chain, and neither
verbs nor callers can reach `invoke`.

## Alternatives considered

- JWT verification written here on WebCrypto: no dependency, but algorithm confusion, `alg: none`, `crit`
  headers and JWK parsing are where JWT libraries have had their vulnerabilities, and it would be a few
  hundred lines of security code to own.
- `jsonwebtoken`: needs `node:crypto` and has its own dependency tree, so it breaks Deno and workerd.
- Issuer, audience and algorithms optional in the bearer provider: a deployment that left them out would
  accept any token its key verifies, for any audience.
- Falling back to anonymous when the provider fails: an outage of the identity backend would quietly serve
  every caller under public policy.
- The principal passed per route by host handlers: identity logic in every adapter and handler, with nothing
  to keep it the same across routes.
- The cross-site check in each provider: a cookie provider that forgot it would open the server to cross-site
  writes.
- The cross-site check only for a browser-attached credential or a server with no authentication configured:
  it would miss a configured server whose anonymous callers invoke a public action.
- A policy error answered as a denial: it would hide an outage behind an authorization answer, and the
  non-reader form would claim the object is absent.
- An unknown matcher read as a non-match: in a deny rule it widens access.
- `Vary: Authorization` alone: a provider that reads `Cookie` would let a shared cache replay one session's
  discovery document to another.

## Consequences

- A host provider that combines mechanisms, such as bearer tokens and the host's sessions, keeps their
  subjects apart itself (§authentication "Subjects are unique"), for instance by qualifying each by kind of
  account. The core takes one provider and cannot see which mechanism produced a subject.
- An identity backend outage fails requests with `503` instead of serving them anonymously.
- A stored policy the core cannot parse, or one with a matcher it does not know, answers `503` even to a
  caller who may not read the object, which tells that caller something is stored there. That deviates from
  §non-reader's rule that such a caller's answer does not depend on anything stored with the object. Only a
  host fault triggers it, since the core validates every policy it writes and refuses an unknown matcher with
  `400`.
- Discovery and function responses `Vary` on `Authorization` and the provider's `identityFields` (§discovery
  "Per-caller listing", §taxonomy). A provider that reads a field it does not name is a bug the core cannot
  see.
- Until a deployment lists its host names, every request to a non-loopback name is refused `403`.
- The core refuses some cross-site requests that a server meeting only the MUST could accept: those to a
  configured server with no public action and no browser-attached credential.
- `jose` is supply chain for the code that decides who a caller is.

Revisit when:

- The core advertises `delegated-tokens`, path-scoped sub-tokens or client actors.
- `jose` has a major release, or a runtime the core supports drops a WebCrypto algorithm the provider needs.
