# Decision records

[Documentation](../README.md) · [Project overview](../../README.md)

Each record explains a design choice, the alternatives considered and the consequences.
Numbers stay fixed. When a decision changes, a new record supersedes the old one.

## Start with a question

- [Where does a framework adapter hand off to the core?](0004-core-and-http-seam.md)
- [Who can install code on an object?](0027-object-binding.md)
- [Whose permissions does a verb use?](0006-principal-provider.md)
- [What can a verb do when it calls another verb?](0010-composition.md)
- [When is it safe to use an in-process runner?](0019-trusted-verbs.md)
- [How do verbs become available to agents?](0017-mcp-facet.md)

## All records

- [0001. Toolchain and CI](0001-toolchain.md)
- [0002. Runner provenance and integrity](0002-runner-provenance.md)
- [0003. Runner drivers and bounds](0003-drivers-and-bounds.md)
- [0004. Core package and HTTP seam](0004-core-and-http-seam.md)
- [0005. Stores](0005-stores.md)
- [0006. Principal provider and fail-closed policy](0006-principal-provider.md)
- [0007. Invocation trees](0007-invocation-trees.md)
- [0008. Conformance in CI](0008-conformance-ci.md)
- [0009. Invocation](0009-invocation.md)
- [0010. Composition](0010-composition.md)
- [0011. HTTP verbs and webhook verification](0011-http-verbs.md) (accepted)
- [0013. Object imports for verbs](0013-object-imports.md) (accepted)
- [0014. Object shape](0014-object-shape.md) (accepted)
- [0015. Wasm verbs](0015-wasm-verbs.md) (accepted)
- [0016. SQL store](0016-sql-store.md) (accepted)
- [0017. MCP facet](0017-mcp-facet.md) (accepted)
- [0018. Declared data properties](0018-data-properties.md) (accepted)
- [0019. Trusted verbs and runners that cannot preempt](0019-trusted-verbs.md) (accepted)
- [0020. Tarball smoke](0020-tarball-smoke.md) (accepted)
- [0021. Indexed route lookup](0021-indexed-route-lookup.md) (accepted)
- [0022. Request deadline](0022-request-deadline.md) (accepted)
- [0023. Executor family](0023-executor-family.md) (accepted; question 1 ruled 2026-11-29)
- [0024. Process executor](0024-process-executor.md) (accepted)
- [0025. Effective grants](0025-effective-grants.md) (accepted)
- [0026. Dynamic Workers executor](0026-dynamic-workers-executor.md) (accepted)
- [0027. Object binding](0027-object-binding.md) (accepted)
- [0028. Caller identity and setSubject](0028-caller-identity.md) (accepted)
- [0029. Request ledger and Idempotency-Key](0029-request-ledger.md) (accepted)
- [0030. The mediated secrets mount](0030-secrets-mount.md) (accepted)
- [0031. Verb object query, getBytes and getBytesAt](0031-verb-object-query.md) (accepted)
- [0032. Webhook verification](0032-webhook-verification.md) (accepted)
- [0033. Owner quota](0033-owner-quota.md) (accepted)
- [0034. ownedByCaller writers](0034-owned-by-caller-writers.md) (accepted)
- [0035. Invocation write scope](0035-write-scope.md) (accepted)
- [0036. Admission](0036-admission.md) (accepted)
- [0037. Presentation verbs](0037-presentation-verbs.md) (accepted)
- [0038. Runs as owner](0038-runs-as-owner.md) (accepted)
- [0039. Active properties](0039-active-properties.md) (accepted)
- [0040. Native verbs](0040-native-verbs.md) (accepted)
- [0041. Verb input and output schemas](0041-verb-schemas.md) (accepted)
- [0042. Lent authority reaches only owners its lender chose](0042-lent-reach.md) (proposed, pending Nathan's ruling)
