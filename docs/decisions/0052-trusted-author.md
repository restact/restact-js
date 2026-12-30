# 0052. A host decides whose code runs with a caller's authority

[Decision records](README.md) · [Runs as owner](0038-runs-as-owner.md) · [Lent reach](0043-lent-reach.md)

Status: Accepted, for [#950](https://github.com/restact/restact-js/issues/950).

## Context

A verb runs with its caller's authority unless it runs as its owner. Where several people deploy verbs, a signed-in
person who calls somebody else's verb lends that code what they may read and write.

## Decision

- `createCore({ trustedAuthor })` takes a synchronous function `(sub: string | null) => boolean`. Unset, every author is
  trusted. A value that is not a function, or the option without a configured principal provider, throws a `TypeError`
  at construction.
- When it is set, a verb runs only if one of these holds:
  1. It is native, or it runs as its owner.
  2. The principal it would run as is anonymous.
  3. It is granted neither `object` nor `compose`. A capability added later counts as `object` and `compose` do, unless
     its own record says why not.
  4. That principal owns it and saved its current code.
  5. Its owner saved its current code with full authority, and `trustedAuthor` answers `true` for the owner.
  6. It has no owner and no recorded writer, and `trustedAuthor` answers `true` for `null`.
- Otherwise nothing of it runs: `403` `forbidden`, with the detail "a verb in this request would run with the authority
  of someone who did not save its code, and this server allows that only for authors its operator trusts".
- It is asked for every verb in a call, after the `execute` check and the checks on lent authority: root calls, composed
  calls, accessors, `/mcp` and `core.invoke`. An accessor that is refused does not fall back to the stored data.
- Discovery, the MCP list and `shape` leave out a verb this rule refuses to the caller. Its owner still sees it.
- A deploy whose stored verb would be refused to signed-in callers other than its owner says so in `warnings`. The
  function is asked about the owner then too.
- Only `true` trusts. Any other value, a promise included, or a throw does not.
- The rule holds for the whole path tree. There is no feature token.

## Reasons

- The author is the owner and the writer together. A `write` grant lets somebody else replace the code, so the owner
  alone is not enough.
- The function gets a subject and nothing else, because that is all a record keeps of its author. A role would stay in the
  record after the person lost it.
- A record that has an owner and no recorded writer is refused, as it is for lent authority.

## Consequences

- The option does not cover what a caller types into a verb, or what a trusted author's code does.
- After somebody other than the owner saves the code, a verb with `object` or `compose` is refused to every signed-in
  caller. Its owner ends that by saving it again: it then runs for the owner, and for others if the owner is trusted.
