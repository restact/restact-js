# 0006. Principal provider and fail-closed policy

[Decision records](README.md) · [Authentication](../../packages/core/README.md#authentication-outcomes)

Status: Accepted, 2026-11-10. Amended 2026-11-23, for #246 (the `act` claim). Amended 2026-11-30 by ADR 0028: the `identity`
imports read the frame's own frozen view, derived from the frozen copy.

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
  ): Promise<{ principal: Principal } | { refuse: "unauthorized"; challenge?: string }>;
  readonly configured: boolean; // establishes principals for client requests (§authentication "Anonymous")
  readonly identityFields: readonly string[]; // request header fields identity is read from, for Vary
  readonly challenge: string; // WWW-Authenticate on every other 401, such as an anonymous write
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
  only a claim of that name. Policy reads only the copy. The `identity` imports (§caller-identity) read the frame's view, which is derived from the
  copy and frozen in turn (ADR 0028 section 4), so the provider cannot change an identity during an invocation.

Checks before authentication:

- Host: the core refuses with `403` (`forbidden`) a request whose host is not one of the `hosts` the
  deployment configures. The default is the loopback names (`localhost`, `127.0.0.1`, `[::1]`), and `"*"`
  turns the check off for a deployment whose proxy checks `Host` already. This is §security's defence against
  DNS rebinding, answered as restactd's ADR-0117 answers it.
- The check compares the host only, never the port, as ADR-0117 does: a browser omits a default port, so an
  entry with one would never match, and in DNS rebinding the name is what differs. It reads the `hostname`
  of the request URL (ADR 0004), which the URL parser gives lowercase with an IPv6 literal in brackets.
  Matching is exact, with no trailing-dot stripping.
- An entry is a DNS name or an IP literal, an IPv6 literal in brackets, with no port, scheme, path or
  userinfo. `createCore` lowercases each entry and refuses one that is not the `hostname` the URL parser gives
  for `http://<entry>/` (so an IPv6 literal is written compressed and a name in its ASCII form), an entry
  that contains `*` (there are no wildcard entries), and a `"*"` beside other entries.
- Cross-site: the core refuses with `403` (`forbidden`) a cross-origin request whose method is not safe, by
  §security's test (`Sec-Fetch-Site`, else `Origin` against the request's authority), unless its origin is one
  the deployment names as allowed. It runs for every provider. The MUST covers a provider whose credential the
  browser attaches on its own, such as a host session cookie, and every server where an anonymous caller can
  change state. A configured server is one of those whenever an action's `execute` policy admits `public`,
  the born policy on a server without `verb-private-default` (§deployment "Born policy"), and the core cannot
  rule that out ahead of a request. Everywhere else, running the check meets the SHOULD.

The anonymous principal:

- When `configured` is true, the core refuses an anonymous deploy, verb-property write or data-plane write with
  `401` (`unauthorized`, §authz "The anonymous principal"). The refusal depends on nothing stored, so on a
  data-plane write it comes before the non-reader answer (§non-reader). On a request whose path carries a
  `:verb` segment it is step 3 of §grammar's "Order of refusals". Reads, and invocations an `execute` policy
  admits, stay open to the anonymous principal.

Fail closed:

- A provider that throws or rejects: `503` (`unavailable`, §errors).
- A malformed principal, or a `refuse` whose `challenge` is present and not a non-empty string: `500`
  (`internal`).
- `refuse`: `401` (`unauthorized`).
- None of the three falls back to the anonymous principal.
- Policy evaluation returns allow, deny or error. An error is a store failure, a stored policy the core cannot
  parse, or a matcher the core does not know; each is `503`. It is never allow, and never the non-reader answer
  (§non-reader), which would tell the caller that nothing is stored there. The core implements the simple profile
  (§simple-profile) only: an allow list per action, no deny rules, and it does not advertise `policy-deny-rules`.
  A `$policy` with a `deny` rule or any member outside the profile is refused `400` and nothing is stored, and an
  unknown matcher is `400` when written and `503` when stored. The whole stored policy is parsed before any action
  is decided, and a stored `deny` is unparseable, since the core cannot enforce it. An unknown matcher read as a
  non-match would turn a deny rule off in a server that has them, so it fails closed here too.

Challenges:

- Every `401` the core answers carries `WWW-Authenticate`. RFC 9110 §15.5.2 requires at least one challenge
  on a `401`, and §errors "Codes only the server attests" names it among the header fields a code's own
  condition carries.
- A `refuse` result's `challenge` is the field for that refusal. The provider's `challenge` is the field for
  every other `401`, the core's refusal of an anonymous deploy or write among them, and for a `refuse`
  without one. `createCore` refuses a provider whose `challenge` is not a non-empty string.
- A verb's own `unauthorized` never reaches the caller as a `401`: ADR 0007 answers an unminted code that only
  the server attests as `invalid-input`, without the header fields its condition carries.

The bearer provider:

- `@restact/core/bearer` is the default provider: an OAuth bearer JWT, verified with `jose`. `configured` is
  true and `identityFields` is `["authorization"]`.
- Its configuration requires the issuer, the audience, an algorithm allowlist and the key or JWKS URL, and the
  provider refuses to construct without them. `jose` checks `iss` and `aud` only when it is given them, and
  the allowlist keeps a key from being used with an algorithm it was not issued for. It also passes
  `requiredClaims: ["sub", "exp"]`, so a token without an expiry never verifies.
- The key must fit every allowlisted algorithm, checked at construction: a byte key takes `HS*`; every HMAC key is
  at least the hash output long and an RSA key at least 2048 bits (`jose` refuses shorter ones only at verify
  time); a `CryptoKey` is public or secret with the `verify` usage and takes only its own algorithm, and an
  Ed25519 key takes `EdDSA` or `Ed25519` (`jose` verifies no Ed448). A
  JWK key is imported once per algorithm, so construction is async for it and synchronous for `jwksUrl` or a byte or
  `CryptoKey` key. `createCore` rejects a Promise as `principal`.
- No `Authorization` field gives the anonymous principal. Any `Authorization` field the provider cannot verify
  gives `refuse`, so `401`, never anonymous: another scheme, `Bearer` with an empty or malformed token, a
  repeated field (which arrives joined with `, `, as Fetch joins repeats, and no token contains that), and a
  token that fails verification, has expired, or carries `restact-delegated` in `aud` beside any other
  audience.
- A verified token gives a principal only when its claims have the forms §authz "Authorization policy" binds:
  `sub` a non-empty string, `roles` and `groups` absent or arrays of strings, and `scope` absent or a string.
  Any other form is `refuse`, `401`, not a malformed principal: the token's issuer chose those claims, and the
  `500` is kept for a provider that breaks its own contract.
- `sub`, `roles` and `groups` map onto the principal under those names, and `scope` splits on spaces into
  `scopes`. Every claim whose value is a string, a number or a boolean, `sub` and `scope` included, also goes
  into `claims` as a string, except `act` (Amendment, 2026-11-23), so `claim:sub=<v>` and
  `identity.claim("sub")` see it (§authz, §caller-identity): a string as it is, a number or a boolean as its
  RFC 8785 JSON text (`42`, `true`). So
  `claim:email_verified=true` matches the boolean an OpenID provider sends, and the string `"true"` as well.
  A `null`, an array or an object is not a scalar claim: it gets no entry, and no `claim:` matcher matches it.
- `claims` renames the claims the provider reads, for an identity provider that does not use `roles`, `groups`
  and `scope` (§authz allows mapping a differently-named claim at the authentication boundary). A claim is named by
  a `ClaimPath`: a string is one top-level claim name taken exactly, never split on dots (`"cognito:groups"`,
  `"https://example.com/roles"`), and an array of strings is a nested path (`["realm_access", "roles"]`)
  (Nathan, 2026-11-15). Paths walk own properties only, so `["constructor", "name"]` reads nothing. A missing
  step is an absent claim, an empty list. An intermediate step that is present and not an object, `null`
  included, is `refuse`, `401` (Nathan, 2026-11-15). A mapping replaces the default name: with `roles` mapped, the
  top-level `roles` claim is not read or validated. A mapped value takes the forms above, and a claim named
  through `claims.scopes` may also be an array of strings (Okta `scp`); without a `scopes` mapping the `scope`
  claim is a string (Nathan, 2026-11-15). Each array element is one RFC 6749 §3.3 scope-token, so an element
  containing whitespace is `refuse`, `401` (Nathan, 2026-11-15).
  Construction throws on a `claims` that is not a plain object, an unknown key, an empty string, an empty array,
  or a segment that is not a non-empty string; an `undefined` value is absent. It also
  throws on a mapping that reads `act` (Amendment, 2026-11-23). The `claims` map used by `claim:` holds top-level
  scalars only.
- Its `challenge` is `Bearer`. A refused credential of the `Bearer` scheme carries
  `Bearer error="invalid_token"` (RFC 6750 §3.1), and a credential of another scheme the bare `Bearer`, since
  RFC 6750 §3.1 sends no error code to a request that used another method.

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
becomes anonymous, so breaking the identity backend cannot turn a caller into a different principal. A token
whose claims do not have the forms §authz binds is refused, so a `roles` string cannot be read as a list. An
anonymous caller cannot deploy or write on a configured server. A cross-site unsafe request is refused `403`
before any policy runs, whatever the provider. Claims live in a `Map`, so a claim name cannot reach an
object's prototype, and a mapped path walks own properties only. A verb reads identity only from the frame's frozen
view of that copy through the `identity` imports and cannot change it. Host code names principals through `invoke` by
design: the host is the identity chain, and neither verbs nor callers can reach `invoke`.

## Alternatives considered

- A dotted-path syntax for `claims` (`"realm_access.roles"`): Auth0 names claims by URL, so real claim names contain
  dots, and a string would have to be both a name and a path. An array is a path; a string is a name.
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
- An unknown matcher read as a non-match: in a deny rule, on a server that has them, it widens access.
- `Vary: Authorization` alone: a provider that reads `Cookie` would let a shared cache replay one session's
  discovery document to another.
- The port in the `Host` comparison: a browser omits a default port, so `example.com:443` would never match
  a request to `https://example.com`, and the port adds nothing against DNS rebinding.
- A token with claims of the wrong form answered `500`: it would call a caller's token a fault of the server.
- Only string claims matchable by `claim:`: `claim:email_verified=true` could never match the boolean an
  OpenID provider sends.
- A development provider that maps fixed bearer strings to principals (#103, Nathan, 2026-11-17): it would be a
  second, weaker way to authenticate that a deployment could ship by mistake. The README example instead
  generates an HS256 key at start, gives it to `bearerProvider` and prints a token it signed, so local use runs
  the production code path and the token stops working when the process ends.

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
- A data-plane read whose answer depends on the caller, a `GET` or `HEAD` on an object whose read decision does
  not admit every principal (an object whose `read` list lacks `public`), carries `Cache-Control: private` and
  the same `Vary`. RFC 9111 §3.5 keeps a shared cache from storing a response only to a request with
  `Authorization`, so without them a cookie provider's object reads could be stored and replayed to another
  session. A non-reader's `404` carries the header fields of a `404` at a path that holds no object
  (§non-reader), so every data-plane `404` carries both as well.
- Only the owner may set `$policy`, and the owner needs no `write` grant for it (§representations). A non-owner
  who may read the object is refused `403`; one who may not read it gets the answer a free path gives. That tells
  it the path is taken, as §non-reader allows, and nothing about the object's members or policy.
- A caller who may not read but is authorized to write or delete: the request proceeds, and with no
  representation visible to that caller an `If-Match` never matches (`412`), an `If-None-Match` tag never
  matches, and `If-None-Match: *` is judged against existence (draft l.941-946).
- Until a deployment lists its host names, every request to a non-loopback name is refused `403`.
- The core refuses some cross-site requests that a server meeting only the MUST could accept: those to a
  configured server with no public action and no browser-attached credential.
- `jose` is supply chain for the code that decides who a caller is.

Revisit when:

- The core advertises `delegated-tokens`, path-scoped sub-tokens or client actors.
- `jose` has a major release, or a runtime the core supports drops a WebCrypto algorithm the provider needs.

## Amendment, 2026-11-23

Decided for #246. §authentication says an `act` claim on a credential the server did not issue under an extension that
gives it a meaning confers no identity and no authority, and that the server MUST NOT expose it to a verb or match a
policy on it. This core advertises no extension that gives `act` a meaning (the draft names `delegated-tokens`), so
the rule applies to every `act`.

- The principal's `claims` never holds the exact key `act`, whatever the type of its value. Only that name is
  reserved.
- One point enforces it: `validPrincipal` in `core.ts`, which the HTTP `authenticate()` and `invoke` both pass
  through. It drops `act` from its copy of `claims` before it checks that a claim is a string, so a structured `act`
  from a custom provider is not a `500`. Any other non-string claim value is still `500` over HTTP and
  `{ ok: false, status: 500, code: "internal" }` from `invoke`.
- `toPrincipal` in `bearer.ts` never writes `act`. A token with `act` authenticates as its `sub` with the same
  roles, groups, scopes and claims as without it, and none is refused for carrying it: the spec says to authenticate
  as the subject, not to reject.
- `bearerProvider` throws at construction when a `claims` mapping is `"act"` or an array whose first segment is
  `"act"`. Such a mapping could only make roles, groups or scopes come from the actor, which the rule forbids, and a
  mapping is host configuration, so the host learns at start rather than per request. A nested `act` under another
  claim is a different claim and stays allowed.
- A policy with `claim:act=<v>` stays valid. The draft's matcher vocabulary, `claim:<k>=<v>` included, is normative,
  so refusing one key with `400` is not licensed, and a stored policy that holds it must not turn into `503`.
  The matcher never admits anyone, and the other matchers in its list are unaffected. This profile has no deny rules,
  so a non-match fails closed. It applies to object `$policy`, verb policy and data-property access lists alike.
- An extension that gives `act` a meaning (the draft names `delegated-tokens`) would change this. The core
  advertises none, and this amendment does not cover a core that does.
- A custom provider must not derive `sub`, `roles`, `groups` or `scopes` from `act`. The core cannot see that, so
  it is the host's responsibility.

## Amendment, 2026-11-29 (#162)

`validPrincipal` refuses a `sub` that holds U+0000 or a lone surrogate, for every provider and for the principal passed to `core.invoke`. The answer is the one a malformed principal already gets: `500` `internal` over HTTP, and `{ ok: false, status: 500, code: "internal" }` from `core.invoke`. No stored owner can come from such a subject, and a UTF-8 encoding of a well-formed `sub` stays injective.
