# 0048. The CORS field lists and restactCors

[Decision records](README.md) · [Mounting guide](../mounting.md)

Status: Accepted, 2026-12-22, for [#705](https://github.com/restact/restact-js/issues/705), following Nathan Byrd's
ruling of 2026-12-17 on [restact/restact#310](https://github.com/restact/restact/issues/310).

References: draft §Cross-origin scripts and §Security Considerations; the
[CORS Header Fields registry](https://github.com/restact/restact/blob/ddf416bcce77047e844d66b17eb352b1d98151ac/registries/cors-header-fields.md);
ADR 0004 (adapters), ADR 0006 (Host and cross-site checks), ADR 0011 section 11 (CORS stays the host's); restactd
ADR-0213.

Amended 2026-12-24, for [#898](https://github.com/restact/restact-js/issues/898): the registry has request rows for
`MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`, bound to `mcp-facet`, so `allowHeaders` holds them while the MCP
facet is on. The registry link above and the fixture name the commit that has the three rows.

## Context

The core sends no CORS field. Its `origins` option names the origins whose unsafe requests it accepts, and a page on one
of them still cannot pass a preflight or read an answer. The draft puts the CORS requirements on the application that
embeds a server, and requires a server built to be mounted to give that application the request and response field
lists as they bind the features it advertises. So the lists depend on how the core is configured, and a constant
exported by the package would not meet the requirement.

A preflight is an `OPTIONS` with both `Origin` and `Access-Control-Request-Method`. `hono/cors` 4.13.19 and the npm
`cors` package answer every `OPTIONS` with an empty `204`, which hides the core's own answer and its `Allow`. Both
default to origin `*`.

## Decision

`Core` gains one member, and each adapter one export. `fetch` still sends no CORS field. The sketch is illustrative.

```ts
export interface CoreCors {
  readonly origins: readonly string[]; // the `origins` option
  readonly allowMethods: readonly string[];
  readonly allowHeaders: readonly string[];
  readonly exposeHeaders: readonly string[];
  readonly preflight: (request: Request) => Response | null;
}
// Core: readonly cors: CoreCors
// @restact/hono:    restactCors(core: Pick<Core, "cors">): MiddlewareHandler
// @restact/express: restactCors(core: Pick<Core, "cors">): (req, res, next) => void
```

- `allowHeaders` and `exposeHeaders` hold the registry rows that bind every server and the rows whose token is in
  `service.features`. `allowMethods` is always `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`.
- `cors` and its arrays are frozen. It is an own property and `preflight` does not use `this`, so a core wrapped by
  spreading keeps it.
- `preflight` returns the `204` for a preflight whose origin is listed and whose `Host` the core accepts. For any other
  request it returns `null` and the request goes on to the core. It calls no principal provider and no store. `fetch`
  and `preflight` share one Host check, so a preflight with an unknown `Host` gets the core's own refusal, which comes
  before authentication.
- The application mounts the middleware in front of the core with one line: `app.use("/restact/*", restactCors(core))`
  in Hono, `app.use("/restact", restactCors(core))` in Express. The mounting guide says an application that allows
  cross-origin calls must use it or send the lists itself.

| Request                                       | Answer                                                  |
| --------------------------------------------- | ------------------------------------------------------- |
| preflight, listed origin, accepted `Host`     | `204` with the origin, the methods and both field lists |
| any other, listed origin, plain `OPTIONS` too | the core's, with the origin and the expose list         |
| unlisted, `null` or absent `Origin`           | the core's, with no CORS field                          |

- Every answer adds `Origin` to `Vary` and keeps the names already there. Hono sets the fields after `next()`, because
  fields set before it replace the core's `Vary`. Express sets them before `next()`, so an error page has them too.
- An empty `origins` allows no origin.
- Version 1 has no option for credentials, further request fields, `Access-Control-Max-Age` or a second origin list, and
  `Access-Control-Allow-Credentials` is never sent. An application that needs one writes its own handler from
  `core.cors`, and may add fields to the response `preflight` returns.
- The registry rows, each with its Binds value, are a test fixture that names the commit linked above. A test compares
  the core's table with it, and others compare `core.cors` with the rows that discovery's features select. No test uses
  the network. The rows for `event-subscriptions` and `targeted-invalidation` are in the table but in neither list, since
  the core advertises neither token. They join the lists when it does.

## Reasons

- The preflight decision is in the core, so the two adapters and an application that serves `core.fetch` on Deno or Bun
  share it. ADR 0004 already refused a copy of the Host check in each adapter.
- The middleware runs in front of the adapter, so a refusal by a rate limiter or a body limit mounted between them also
  carries the fields the draft requires on refusals.
- Naming a method the core does not serve is allowed. The page then reads the core's `405` instead of a network error.
- `httpVerbs.requestHeaders` is not added to `allowHeaders`. It says what a verb may read, and most of its defaults are
  webhook fields that no page sends.

## Security

CORS is not authorization. The core authenticates and applies `origins` to every request as before, whatever the
middleware sent. A caller who forges a listed `Origin` outside a browser gains only the lists. The origin sent back
always equals an entry of `origins`. The preflight answer is the same on every path, so it tells nothing about a
resource. A verb may set four response fields (ADR 0011) and none is a CORS field or `Vary`, so neither a verb nor an
object value can allow an origin.

## Alternatives considered

- Options for `hono/cors` and npm `cors`. Both hide the core's `OPTIONS`, answer a preflight for any `Host`, and allow
  `*` when the options are left out. Express would need another dependency.
- `restact(core, { cors: true })`. It needs no second mount, but refusals made before the adapter lack the fields.
- CORS fields sent by `core.fetch`. The ruling leaves the preflight to the application.
- Lists without `preflight`. Each adapter would hold the Host check and the preflight rule.

## Consequences

- The core part uses only the Fetch API, so it runs on Node, `workerd`, Deno and Bun. No dependency is added.
- One list means that an origin allowed to read may also write. An application that wants them apart writes its own
  handler.
- `Vary: Origin` splits a shared cache's entries for public verb output by origin.
- The mount path sets the reach. Mounted on the whole application, the middleware lets listed origins read the
  application's own answers too.
- Another CORS middleware that covers the mount can answer the preflight first or allow other origins. The guide says to
  keep it off the mount.
- A browser MCP client on a listed origin passes its preflight with no change to the application, since the lists hold
  the MCP request fields while the facet is on. The facet needs no response row of its own: it sends no
  `Mcp-Session-Id`, and the fields a page reads from its answers have rows.
- A new registry row reaches the core when someone updates the fixture and the table. No test reports that the registry
  has moved.
