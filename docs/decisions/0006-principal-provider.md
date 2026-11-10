# 0006. Principal provider and fail-closed policy

Status: Accepted, 2026-11-10, approved by Chris.

## Context

The draft authenticates a caller with an OAuth 2.0 bearer token and answers a missing or invalid credential
`401` and a refused one `403` (§authz l.1060-1066). Policy matchers read the subject, roles, groups, scopes and
claims the authentication establishes (l.1073-1090). A request without an identity is the one shared anonymous
principal, which may not perform an owner-gated mutation on a server with any authentication configured
(l.1128-1139). Evaluation is deny-overrides with default deny (l.1141-1144). A server that accepts a
credential the browser attaches on its own, or lets an anonymous caller change state, MUST refuse unsafe
cross-site requests (§security l.1741-1757). A server that does not advertise `delegated-tokens` MUST refuse
with `401` a bearer whose `aud` contains `restact-delegated` (§extensions l.387-389).

An embedding host such as a Medusa app (#6) authenticates its own users, often by a cookie or session.
stackumi/restact#96 proposes that a host may establish the principal through its own authentication; it is
open. Callers are untrusted and choose the credential and every header field. Host code is trusted.

## Decision

The principal provider is the only source of identity on the HTTP path. Illustrative, not the implementation:

```ts
type Principal = Readonly<{
  sub: string | null; // null: anonymous
  roles: readonly string[];
  groups: readonly string[];
  scopes: readonly string[];
  claims: Readonly<Record<string, string>>;
}>;
interface PrincipalProvider<H> {
  authenticate(
    request: Request,
    host: H,
  ): Promise<{ principal: Principal } | { refuse: "unauthorized" }>;
  readonly configured: boolean; // authentication is configured (§authz l.1132-1136)
  readonly ambient: boolean; // the credential is one the browser attaches on its own (§security l.1747-1750)
}
```

- The core calls `authenticate` once per request, passing the `host` value the adapter gave it (ADR 0004).
  An adapter or a host route handler never names a principal.
- `core.invoke` takes the principal from trusted host code instead (ADR 0007). Both paths share policy,
  limits and error settlement.
- The core validates the principal, copies it and freezes the copy: `sub` a non-empty string or `null`,
  `roles`, `groups` and `scopes` arrays of strings, `claims` a record of string values. Policy and the
  `identity` imports (§caller-identity l.956-981) read only the copy, so the provider cannot change an
  identity during an invocation.

Fail closed:

- A provider that throws or rejects: `503` (`unavailable`, §errors l.1441).
- A malformed principal: `500` (`internal`, l.1440).
- `refuse`: `401` (`unauthorized`).
- None of the three falls back to the anonymous principal.
- Policy evaluation returns allow, deny or error. An error, such as a store failure or a stored policy the
  core cannot parse, is `503`. It is never allow, and never the non-reader answer (§non-reader l.726-735),
  which would tell the caller that nothing is stored there.
- A matcher the core does not know never matches.

The cross-site refusal of §security (l.1741-1757) runs in the core, from the provider's flags, with the
origins the host names as allowed. It is a MUST when the provider is `ambient` or not `configured`, since a
server with no authentication configured lets the anonymous principal change state, and a SHOULD the core
follows when the provider is `configured` and not `ambient`.

The bearer provider:

- `@restact/core/bearer` is the default provider: an OAuth bearer JWT, verified with `jose`. `configured` is
  true and `ambient` false.
- No credential gives the anonymous principal. A credential that fails verification, has expired, or carries
  `restact-delegated` in `aud` gives `refuse`, so `401`.
- It maps `sub`, the `roles` and `groups` arrays, the space-delimited `scope` claim and other scalar claims
  onto the principal under the names §authz binds (l.1076-1090).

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

A caller controls the credential and every header field. A credential that fails verification is `401`, a
provider fault `503`, and neither ever becomes anonymous, so breaking the identity backend cannot turn a
caller into a different principal. A cross-site request with a browser-attached credential is refused `403`
before any policy runs. A verb reads identity only from the frozen copy through the `identity` imports and
cannot change it. Host code names principals through `invoke` by design: the host is the identity chain, and
neither verbs nor callers can reach `invoke`.

## Alternatives considered

- JWT verification written here on WebCrypto: no dependency, but algorithm confusion, `alg: none`, `crit`
  headers and JWK parsing are where JWT libraries have had their vulnerabilities, and it would be a few
  hundred lines of security code to own.
- `jsonwebtoken`: needs `node:crypto` and has its own dependency tree, so it breaks Deno and workerd.
- Falling back to anonymous when the provider fails: an outage of the identity backend would quietly serve
  every caller under public policy.
- The principal passed per route by host handlers: identity logic in every adapter and handler, with nothing
  to keep it the same across routes.
- The cross-site check in each provider: a cookie provider that forgot it would open the server to cross-site
  writes, while the core already knows from `ambient` when it is required.
- A policy error answered as a denial: it would hide an outage behind an authorization answer, and the
  non-reader form would claim the object is absent.

## Consequences

- A deployment that authenticates through the host (#6) cannot be called conformant until
  stackumi/restact#96 merges. Conformance runs on the bearer provider (ADR 0008).
- An identity backend outage fails requests with `503` instead of serving them anonymously.
- A stored policy the core cannot parse answers `503` even to a caller who may not read the object, which
  tells that caller something is stored there. Only a host fault produces such a policy, since the core
  validates every policy it writes.
- Discovery and function responses `Vary` on the header fields identity is read from (§discovery
  l.1536-1538, §taxonomy l.546-548). The bearer provider reads `Authorization`. A provider that reads another
  field, such as `Cookie`, needs a way to name it to the core, and the interface has none yet.
- `jose` is supply chain for the code that decides who a caller is.

Revisit when:

- stackumi/restact#96 merges: cite its text, and add the provider member for the header fields identity is
  read from.
- The core advertises `delegated-tokens`, path-scoped sub-tokens or client actors.
- `jose` has a major release, or a runtime the core supports drops a WebCrypto algorithm the provider needs.
