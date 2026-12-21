# 0044. The API root is /act

[Decision records](README.md) · [Getting started](../getting-started.md)

Status: Accepted by Nathan Byrd, 2026-12-17, for [#717](https://github.com/restact/restact-js/issues/717): the root is `/act`, switched outright.

References: [restact/restact#296](https://github.com/restact/restact/issues/296) (the ruling, 2026-12-17),
[restact/restact#320](https://github.com/restact/restact/pull/320) (the spec text),
[restact/restactd#2251](https://github.com/restact/restactd/issues/2251) (restactd makes the same change), ADR 0004
(core and HTTP seam).

## Context

Object, verb and verb-property paths were served under a fixed first segment, `/v1`. The segment read as a version and
was none. What a server serves under it is whatever is deployed, capability is stated by feature tokens in discovery,
and an incompatible revision of the protocol would not have to move the root. The segment has one job: it separates the
object tree from the server's other paths (`<base>/mcp` and `<base>/.well-known/restact` are not objects). `/act`
carries the protocol's name, which is also the name of the grammar's `act-path` production.

## Decision

The API root is `/act`.

```
GET  <base>/act/shelf:fits?input=5
POST <base>/act/modules?verb=shelf:fits&kind=function
GET  <base>/v1/shelf                    # 404, as for any unserved path
```

- The core serves objects, verbs and verb properties at `<base>/act/<path>` and deploy at `<base>/act/modules`.
- It does not answer `/v1` as well. A request to `<base>/v1/...` gets the `404` of any other path it does not serve.
- There is no feature token, no transition period and no compatibility shim.
- The change is breaking on the wire for every client and every stored link. It is accepted because it lands before the
  first release, when nothing is deployed that depends on the old root.

Ruled by Nathan Byrd on restact/restact#296, 2026-12-17. The spec text is restact/restact#320. restactd makes the same
change in restact/restactd#2251, so a client written against one server works against the other.

## What keeps `v1`

These strings are not the API root and do not change:

- the domain-separation strings `restact-js/tree-tenant/v1`, `restact-js/workerd-slot/v1` and
  `restact-js/integrity-digest/v1`, which version a byte format that is hashed or signed;
- the webhook signature element `v1` of the `stripe` and `standard-webhooks` schemes, which the sender defines.

## Consequences

- Every path literal in the README, the package READMEs, the guides and the other records names `/act`. Records keep
  their dates and rulings; only their example paths follow the server.
- The examples, the conformance harness and the tests address `/act`.
- The paths outside the root are unchanged: `<base>/.well-known/restact` and `<base>/mcp`.
