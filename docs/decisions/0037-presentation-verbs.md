# 0037. Presentation verbs

Status: Accepted, 2026-12-05, for #531.

References: #531, draft-byrd-restact-presentation-00 (sections "A presentation verb", "The media type", "Conformance requirements", "Discovery").

## Context

The presentation extension defines a verb that returns a user-interface description as `application/vnd.restact.ui+json`. It asks a server to advertise the feature token `presentation-verbs`, to mark such a verb in discovery with `role: "view"`, and to require `kind=function` for a verb that produces the type.

## Decision

1. The core does the server side only. The renderer belongs to client products (Nathan, 2026-12-05); the core serves the verb's output as it serves any `produces`.
2. `presentation-verbs` is in `service.features` for every configuration, a read-only verb store included. The invocation path already returns any declared `produces` inline with `nosniff` and a restrictive policy, so the token is true wherever the core runs.
3. A discovery descriptor gets `role: "view"` when the stored kind is `function`, the declared `produces` has the essence `application/vnd.restact.ui+json`, and the name is not reserved. The builder is shared, so `meta` and the MCP verb listing show the role too.
4. The type is compared by essence, as the core compares media types elsewhere. restactd compares the exact string and the draft is silent. Essence also closes the bypass of the kind rule by a changed case or an added parameter.
5. The deploy rule applies to the effective kind. A deploy whose `produces` has the essence and whose kind is `action`, named or by default, is `400` `invalid-input` on `produces`. An HTTP verb is a function and is not refused.
6. A stored `action` record with that `produces` gets no role, since it can only come from a store written around the deploy route. The role follows the MUST.
7. No accessor or lifecycle-hook roles. No draft requires them; they are a restactd habit.

## Consequences

A client lists navigation entries from discovery by `role`. A reserved name never becomes one, whatever its `produces`.
