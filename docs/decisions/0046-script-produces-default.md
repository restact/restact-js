# 0046. A verb without produces answers the default type of its current code

[Decision records](README.md) · [Deploy parameters](../../packages/core/README.md#deploy-parameters)

Status: Accepted, for [#691](https://github.com/restact/restact-js/issues/691) and
[#960](https://github.com/restact/restact-js/issues/960).

References: [restact/restactd#2201](https://github.com/restact/restactd/issues/2201) and
[restact/restactd#2409](https://github.com/restact/restactd/issues/2409) (the same rule there), ADR 0009 (invocation),
ADR 0011 (HTTP verbs).

## Context

A deploy may leave out `produces`. Most scripts return an object, which the runner sends as JSON, while a component's
output is bytes in a format the server cannot know. The draft names no default for `produces`, so this is a server
default and no MUST is touched. restact-js matches restactd so that one deploy answers alike on both servers.

## Decision

- A record holds `declarations.produces` only when the deployer sent `produces`. No default is stored.
- Without one, the type is worked out from the current code at each read: `application/json` for a script,
  `application/octet-stream` for a component. One function does it, and the deploy answer, discovery, `meta`, the MCP
  verb listing and results, the response's `Content-Type` and `core.invoke`'s `contentType` all use it.
- Discovery, `meta` and the MCP verb listing show a script's `application/json`. They show no `produces` for a
  component that declares none, since octet-stream says only that the type is unknown.
- `PUT …:verb/code` keeps a declared `produces`. Without one the default follows the new code, so a component over a
  script answers `application/octet-stream` and a script over a component answers `application/json`. An override of an
  inherited verb follows the same rule.
- A redeploy without `produces` declares none, whatever the verb declared before.
- An HTTP verb's `httpVerb.produces` is shown and enforced with the default first when none is declared, then the
  `http_produces` types. A script verb may set `application/octet-stream` only when one of the two parameters names it.
- A stored record without `produces` follows the same rule, whoever wrote it.
- A native verb without `produces` shows none and answers `application/octet-stream`: its author writes the declaration
  in code.
- A record is a component when its `imports` is an array, the test of ADR 0025 section 3, because a list header carries
  no language. An `imports` that cannot be read counts as a component's.
- The `kind=action` check on the UI media type (ADR 0037) reads the declared type only, since no default is that type.

## Reasons

- A stored default outlives the code it was right for: a component written over a script would be labelled JSON, by a
  declaration no deployer made.
- One function keeps discovery, `meta`, the MCP listing and the response in agreement without a stored copy.

## Consequences

- A script verb that returns text is labelled JSON unless it sets `produces=text/plain`, since a returned string is
  sent as it is.
- A `PUT …:verb/code` in the other language changes the type of a verb that declares none. An owner who wants a fixed
  type declares it.
