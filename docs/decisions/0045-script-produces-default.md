# 0045. A script verb without produces declares application/json

[Decision records](README.md) · [Deploy parameters](../../packages/core/README.md#deploy-parameters)

Status: Accepted, 2026-12-22, for [#691](https://github.com/restact/restact-js/issues/691), following Chris Byrd's
ruling of 2026-12-15 on [restact/restactd#2201](https://github.com/restact/restactd/issues/2201).

References: restactd PR [#2216](https://github.com/restact/restactd/pull/2216) (the same change there), ADR 0009
(invocation), ADR 0011 (HTTP verbs).

## Context

A script verb deployed without `produces` answered `application/octet-stream`, while most scripts return an object,
which the runner sends as JSON. restactd changed its default to `application/json`. The draft names no default for
`produces`, so this is a server default and no MUST is touched. restact-js matches restactd so that one deploy
answers alike on both servers.

## Decision

- `POST /act/modules` with JavaScript source and no `produces` stores `declarations.produces = "application/json"`.
  An explicit `produces` wins. A redeploy without `produces` declares `application/json` again, over an explicit type
  too, as a redeploy re-declares every other declaration.
- With `http=true` and no `produces`, `httpVerb.produces` leads with `application/json`. The verb may set
  `application/octet-stream` only when `http_produces` lists it.
- `PUT …:verb/code` over an existing record keeps its declarations. When it creates a verb from JavaScript source, the
  record declares `application/json`.
- A component deployed without `produces` and a native verb are unchanged.
- A stored record without `produces` still answers `application/octet-stream`.
- The `kind=action` check on the UI media type (ADR 0037) is unchanged, since the default is not that type.

## Reasons

- The default is stored at deploy, not applied when the verb answers. Discovery, `meta`, the MCP verb listing and the
  response all read the declaration, so they agree without each repeating a rule.
- `PUT …:verb/code` replaces the program and nothing else. Adding a default there would change the declared type of an
  existing verb, and a component replaced by script source would gain a declaration no deployer made. A record it
  creates has no declarations to keep and is a script verb deployed without `produces`.
- The same rule holds in the other direction. A component written by `PUT …:verb/code` over a script verb that
  declared the default keeps `application/json`, and the owner redeploys to change the type.
- A component's output is bytes in a format the server cannot know, and a native verb's author writes the declaration
  in code. The ruling is about script verbs.
- There is no migration and no compatibility option, because nothing is deployed.

## Consequences

- A client that relied on `application/octet-stream` from a script verb without `produces` now reads
  `application/json`.
- A script verb that returns text is labelled JSON unless it sets `produces=text/plain`, since a returned string is
  sent as it is.
- The answer-time fallback of ADR 0009 and ADR 0011 stays, and now applies to the records named above.
