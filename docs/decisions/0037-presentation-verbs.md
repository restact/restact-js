# 0037. Presentation verbs

[Decision records](README.md) · [Presentation verbs](../../packages/core/README.md#presentation-verbs)

Status: Accepted, 2026-12-05, for #531.

References: #531, draft-byrd-restact-presentation-00 (sections "A presentation verb", "The media type", "Conformance
requirements", "Discovery").

## Context

The presentation extension defines a verb that returns a user-interface description as
`application/vnd.restact.ui+json`. It asks a server to advertise the feature token `presentation-verbs`, to mark such a
verb in discovery with `role: "view"`, and to require `kind=function` for a verb that produces the type.

## Decision

1. The core does the server side only. The renderer belongs to client products (Nathan, 2026-12-05); the core serves the
   verb's output as it serves any `produces`.
2. `presentation-verbs` is in `service.features` for every configuration, a read-only verb store included. The
   invocation path already returns any declared `produces` inline with `nosniff` and a restrictive policy, so the token
   is true wherever the core runs.
3. A discovery descriptor gets `role: "view"` when the stored kind is `function`, the declared `produces` has the
   essence `application/vnd.restact.ui+json`, and the name is not reserved. The role is computed and a stored `role`
   never passes through. The builder is shared, so `meta` and the MCP verb listing show the role too.
4. The type is compared by essence, as the core compares media types elsewhere. restactd compares the exact string and
   the draft is silent. Essence also closes the bypass of the kind rule by a changed case or an added parameter.
5. The deploy rule applies to the effective kind, which is the deployed kind: an HTTP verb keeps it. A deploy whose
   kind is `action`, named or by default, is `400` `invalid-input` when `produces` or any `http_produces` entry has the
   essence, naming the parameter that carried it. No HTTP verb is exempt.
6. A stored `action` record with that `produces` gets no role. Such a record comes from a store written around the
   deploy route or from a verb deployed before the rule, and the role check covers any of them. The role follows the
   MUST.
7. No accessor or lifecycle-hook roles. No draft requires them; they are a restactd habit.

## Alternatives considered

- Gate the token on the object-read grant. The invocation path serves the type with or without object reads, so the
  token would be false for some configurations that serve it.
- Compare the exact string, as restactd does. A different case or an added parameter would slip an action past the kind
  rule, and the core already compares media types by essence.
- Tag stored actions as views. The draft allows a view only as a function, and an action can have side effects that a
  client would then run to draw a screen.
- Exempt HTTP verbs from the deploy rule. An HTTP verb keeps its deployed kind, so HTTP actions exist and would send the
  type with no function guarantee.

## Consequences

A client lists navigation entries from discovery by `role`. A reserved name never becomes one, whatever its `produces`.
