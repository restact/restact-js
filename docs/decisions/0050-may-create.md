# 0050. A host can limit who creates objects

[Decision records](README.md) · [Object binding](0027-object-binding.md)

Status: Accepted, for [#949](https://github.com/restact/restact-js/issues/949).

## Context

With authentication configured, every signed-in caller can create an object at any free path. A filter in front of the
core sees a `PUT` and not an object that a verb creates. The draft permits a server to limit who may create an object
that no policy above it governs, and gives the limit no feature token.

## Decision

- `createCore({ mayCreate })` takes a synchronous function `(principal, path) => boolean`. Unset, any signed-in caller
  may create at a free path. A value that is not a function, or the option without a configured principal provider,
  throws a `TypeError` at construction.
- The core asks it before it creates an object, wherever the write comes from: a `PUT`, a verb's write, a native verb's
  write and a call through `/mcp`. A write that is held until its verb ends is asked at the call and again at the
  commit. A write to a stored object is not asked, unless the caller may neither read nor write that object.
- Creating a secret at `/secrets/P` asks it as creating an object at `P` does.
- It covers every new object, below a stored one too. restact-js has no inherited policy, so no object above decides for
  a new one. The path is an argument, so a host can admit a caller below one prefix only.
- The principal is the one the write runs as. A verb that runs as its owner has the owner's subject and no roles, groups,
  scopes or claims. A delegated request is judged as the person it acts for.
- Only `true` admits. Any other value, a promise included, or a throw refuses.
- The refusal is `403` `forbidden`. A verb gets `forbidden`. An object that the caller may neither read nor write is
  asked about and answered as a free path is, so the refusal does not tell the two apart.
- The core's own shared records are not asked about, and neither is a record a host writes to its store directly.
- There is no feature token.

## Reasons

- A function fits `operator` and needs no matcher language. It gets the whole principal, because a role or a group is a
  common way to say who may create, and creating gives less than root scope does.
- A rule for paths with no object above them would let anybody create below any stored object, and its answer would
  depend on whether a parent is stored, which tells a caller about a parent they may not read.

## Consequences

- Under `strict` binding a verb needs an object that its deployer owns, so a caller who may not create cannot deploy at a
  new path either.
