# 0019. Trusted verbs and runners that cannot preempt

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

- Deno, Bun, workerd and Node in process need `trustedVerbs: true`, and serve only code the operator trusts.
- ADR 0015 places untrusted wasm verbs on the pool or on workerd. This record narrows that to a preempting runner:
  fuel bounds a wasm RUN, but the core's deadline ends neither an in-process compile nor an escaped verb. On workerd
  only the platform's CPU limit does, and it ends the request with no `504`.
- The option does not isolate tenants or authorize deployment (#244, #247).
- The primary quickstart stays on the Node pool.

## Tests

- Throws, for `preempts` absent and `false`: a writable store; a store without `put` and `delete`; a store whose
  `atomicConditional` is false. The message names `createPool` and `trustedVerbs`.
- `trustedVerbs: true` constructs on each of those stores, with no warning about preemption.
- A preempting runner constructs with the option absent, `false` and `true`.
- A non-boolean `trustedVerbs` throws with either runner.
- Discovery is byte-for-byte the same with and without the option on a preempting runner.
