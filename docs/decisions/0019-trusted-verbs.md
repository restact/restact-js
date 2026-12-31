# 0019. Trusted verbs and runners that cannot preempt

[Decision records](README.md) · [Trusted verbs](../../packages/core/README.md#trusted-verbs)

Status: Accepted, 2026-11-23, approved by Nathan (#239).

## Context

A server ends an invocation at its wall-clock limit (§limits), and verb code is untrusted. A runner that reports
`preempts: true` (the Node pool) terminates a running verb at the deadline. The in-process runner cannot: a native
builtin never polls the interrupt, and on workerd the clock does not advance during a run, so the deadline is not
enforced there (ADR 0003).

Whether the VerbStore is writable does not say who wrote the code. A read-only store may hold verbs that an untrusted
publisher deployed through another host on the same database. The core cannot see provenance, so the host states it.

## Decision

```ts
createCore({
  // ...
  runner: createRunner(), // preempts: false
  trustedVerbs: true, // every verb this store can return is the operator's own code
});
```

1. `createCore` throws a `TypeError` when `runner.preempts !== true` and `trustedVerbs` is not `true`. The rule is
   the same for a writable and a read-only VerbStore.
2. `trustedVerbs` is a boolean, default `false`. Any other value, `null` and `"true"` among them, is a `TypeError`;
   `undefined` is absent.
3. The error says that the runner cannot preempt a running verb, names `createPool` from `@restact/runner/node`, and
   names `trustedVerbs: true` for code the operator trusts.
   Amended 2026-12-13 (#314 W6b): when the runner has a non-empty string `preemptsReason`, the message ends with
   "The runner says: <reason>.", the reason cut to 300 characters with each character outside printable ASCII replaced by
   `?`. A runner without one gets the message as before.
   Amended 2026-12-28 ([#792](https://github.com/restact/restact-js/issues/792)): the message names the three
   preempting drivers: `createPool` from `@restact/runner/node`, `createProcessPool` from `@restact/runner/process` and
   `createWorkerdDriver` from `@restact/runner/workerd`.
   Amended 2026-12-28 ([#319](https://github.com/restact/restact-js/issues/319), ADR 0042 X7): the message names a
   fourth, `createExternalDriver` from `@restact/runner/workerd/external`, for self-hosted workerd.
4. The throw replaces the construction warning. An accepted opt-in logs nothing.
5. `trustedVerbs` changes nothing else: no check, limit, import or discovery token reads it. Composition still needs
   `preempts` (ADR 0010).
6. `trustedVerbs: true` with a preempting runner is allowed and has no effect.

With a writable store, `trustedVerbs: true` also says that everyone policy lets deploy is trusted.

## Approaches

- One opt-in for any store (chosen). It fails closed, and a host that forgets it is told at construction. The D1 Worker
  examples, which read verbs from a shared table, carry the line.
- `verbProvenance: "trusted" | "untrusted"`, where an unset read-only store passes. The Worker examples stay as they
  are, but a host that forgets the option gets no protection.
- Inferring trust from a read-only store: wrong when another host writes the same table.

## Consequences

- workerd (until its hosted contract job passes) and the in-process runner on every runtime need `trustedVerbs: true`, and
  serve only code the operator trusts. The pool preempts on Node, Deno and Bun (ADR 0023 section 7) and needs none.
- ADR 0015 places untrusted wasm verbs on the pool or on workerd. This record narrows that to a preempting runner:
  fuel bounds a wasm RUN, but the core's deadline ends neither an in-process compile nor an escaped verb. On workerd
  only the platform's CPU limit does, and it ends the request with no `504`.
- The option does not isolate tenants or authorize deployment (#244, #247).
- The primary quickstart stays on the Node pool.
- Amended 2026-12-28 ([#319](https://github.com/restact/restact-js/issues/319), ADR 0042 X7): on self-hosted workerd the external driver preempts ([ADR 0042](0042-external-executor.md)), so a host
  that uses it needs no `trustedVerbs`.

## Tests

- Throws, for `preempts` absent and `false`: a writable store; a store without `put` and `delete`; a store whose
  `atomicConditional` is false. The message names `createPool` and `trustedVerbs`.
- `trustedVerbs: true` constructs on each of those stores, with no warning about preemption.
- A preempting runner constructs with the option absent, `false` and `true`.
- A non-boolean `trustedVerbs` throws with either runner.
- Discovery is byte-for-byte the same with and without the option on a preempting runner.

## Amendment, 2026-11-29

For #16 (ruled by Nathan Byrd, 2026-11-29; see [ADR 0023](0023-executor-family.md) rulings 25 to 29 and
[ADR 0026](0026-dynamic-workers-executor.md)):

- The first Consequences bullet's workerd clause is replaced: on workerd outside hosted Cloudflare, and wherever the
  runner is in process, a host needs `trustedVerbs: true`; on hosted Cloudflare the Dynamic Workers driver preempts
  (ADR 0023 section 6). The driver is planned (#314); until it ships, hosted Cloudflare hosts need `trustedVerbs: true`
  too.
- The Context's "on workerd the clock does not advance during a run" still holds for the in-process runner. The Dynamic
  Workers driver does not rely on that clock: its deadline lives in the front (ADR 0026 section 4).
- Item 1 is unchanged. If spec question S2 is refused (restact/restact#221), a driver fact `boundsGuest` (a proposed
  name) is added here by a further amendment (ADR 0023 ruling 25).
- ADR 0015's claim that untrusted wasm verbs belong on "the pool only" gains the Dynamic Workers driver once it passes
  its hosted contract job (ADR 0015, Amendment 2026-11-29).

## Amendment, 2026-12-24

For [#843](https://github.com/restact/restact-js/issues/843). The Dynamic Workers driver's gate is open
([ADR 0026](0026-dynamic-workers-executor.md), amendment 2026-12-24). On hosted Cloudflare it reports `preempts: true`,
so a host needs no `trustedVerbs` for it. The in-process runner needs it on every runtime, Cloudflare included, and so
does the Dynamic Workers driver where the clock advances (local workerd, `wrangler dev`, self-hosted workerd). Item 1 is
unchanged.
