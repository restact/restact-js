# 0051. A host can refuse a subject

[Decision records](README.md) · [Runs as owner](0038-runs-as-owner.md)

Status: Accepted, for [#951](https://github.com/restact/restact-js/issues/951).

## Context

A host can refuse a sign-in in its principal provider. A verb that runs as its owner uses that owner's authority when
somebody else calls it, and the provider is not asked about the owner. The draft lets an operator refuse a subject: its
credentials are answered as failing verification and no code starts with its authority.

## Decision

- `createCore({ refuseSubject })` takes a function `(sub: string) => boolean | Promise<boolean>`. `true` refuses the
  subject. Unset, no subject is refused. A value that is not a function, or the option without a configured principal
  provider, throws a `TypeError` at construction.
- The core asks it in two places: with the subject of each authenticated request, and with the owner's subject before a
  verb runs with that owner's authority. The second covers direct calls, composed calls, accessors, native verbs,
  webhook deliveries and the verbs a verb that runs as its owner calls. It is asked each time and the core keeps no
  answer.
- A refused sign-in gets the `401` of a credential that fails verification. It never continues as anonymous. A provider
  names that answer's challenge in the optional `invalidChallenge`, as `bearerProvider` does; without it the core sends
  the provider's `challenge`.
- A verb whose owner is refused does not run: `503` `unavailable`, after the `execute` check, with the detail "a verb in
  this request runs as its owner, and this server runs nothing as that owner now". It names no verb and no person.
- A throw, a rejection, a value that is not a boolean, or no answer before the request's deadline refuses with `503`
  `unavailable` in both places.
- A webhook delivery refused this way claims nothing, so the sender's next try is judged again.
- Nothing is deleted. The owner's work runs again when the function stops refusing.
- There is no feature token.

## Reasons

- One option serves both places, so a host cannot stop one and forget the other.
- The host already has the list of accounts. A list in the core's stores would be a second one to keep in step.

## Consequences

- A refused person's verbs that run as their caller still run for others.
- The core sees the subject of a delegated request and not its actor. A provider that accepts delegated credentials
  refuses a refused actor itself.
