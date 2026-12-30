# 0025. Effective grants

[Decision records](README.md) · [Grant ceiling](../../packages/core/README.md#grant-ceiling)

Status: Accepted, 2026-11-25, for #245. Rulings 1 to 7 and the two on the open questions: Nathan, 2026-11-24 (#245). Accepted
by Nathan, 2026-11-25. Amended 2026-11-29 for #291 and #293: see the note at the end of section 7. Amended 2026-11-30
for #296: a failed read is `504`, not `503`, once the request deadline has passed. Amended 2026-11-29 by ADR 0031, for
#132: sections 2 and 3 for `query`, `getBytes` and `getBytesAt`. Amended 2026-11-30 by ADR 0028: sections 2 and 3
add an `identity` grant and list `rest-act:plugin/identity`, and `object-set-subject` is advertised with `object-data-access`
while the `identity` option is configured. Amended 2026-12-17 for #719, after restact/restact#295: section 5 for the
`event`, `llm` and `webhook` flags, the `imports` member of a deploy answer and a replacement that omits a flag.
Amended 2026-12-19 for #729 (ruling: Nathan, 2026-12-19): section 5 refuses `compose=allow` and `object=allow` on a
host that grants none of the kind. Amended 2026-12-22 for #749: section 3, the stored `httpProduces` is never shown.
Amended 2026-12-26 for #689: `httpVerb` also carries `requestQuery`, the stored query parameter names, read as
`requestHeaders` is, except that a name a deploy would refuse is dropped and a record with `verify` declares none; `[]`
where that record declares none ([ADR 0011](0011-http-verbs.md), amendment of that date).
Amended 2026-12-26 for #706 (ruling: Nathan Byrd, 2026-12-26): section 3 and row C3, `request.apiRoot()` on a core
without `httpVerbs`.
Amended 2026-12-26 for #703: `object-delete` joins the tokens of section 2, and `delete` and `deleteAt` the `full` tier of
section 3 (ADR 0013, amendment of 2026-12-26).

## Context

A verb in a source-only language runs in the server's shared runtime, whose imports do not describe it, so the
server's record of the verb is its capability manifest. The server MUST enforce that grant at the host boundary
(l.1047-1053) and MUST reflect it faithfully in discovery (l.1061-1064). A script's `interfaces` are "the interfaces
the server implements that the verb's record does not withhold, less any whose feature token the server does not
advertise", and `object` is listed under either `object-data-read` or `object-data-access` (l.2140-2145).

On main at d1e82e1 the core decides what discovery lists and what a run is given in different places:

- `interfacesOf` (`verbs.ts`) lists `compose` while `composition` is advertised and the record does not withhold it,
  `object` likewise with `object-data-access`, and `request` and `response` for an HTTP verb while
  `verb-http-handler` is advertised. It treats a record with an `imports` array as a component and lists its imports.
- `createCore` (`core.ts`) advertises `object-data-access`, `object-self-path`, `object-cas` and `object-remove` for
  a writable ObjectStore with `children` when the runner has `asyncImports` or both stores are `sync`, and
  `composition` when the runner has `asyncImports` and `preempts` and does not report `composes: false`.
- `objectImport` (`objectImport.ts`) gives every frame `path`, gives it the seven functions that reach a store (`get`,
  `getAt`, `set`, `setAt`, `setAtIf`, `remove`, `removeAt`) whenever
  `runner.asyncImports === true || objects.sync === true`, and gives `shape` and `shapeAt` only where
  `object-data-access` is advertised. On a store that is not writable every write is `unsupported-feature`.
- `composeImport` (`invoke.ts`) gives a frame a synchronous compose import where `composition` is not advertised. It
  answers `403` for a withheld grant or an undeclared target and `501` for a declared edge (ADR 0010 section 6).
- `runVerb` (`invoke.ts`) gives a script `request` and `response` from `httpFrame` (`frame.ts`) whatever its record
  says, and judges a component by `lang`, where discovery judges it by `imports`.
- `entryOf` (`verbs.ts`) shows a stored `httpVerb` member as stored. The frame reads it through `httpDecl`, which
  turns an unknown redirect grant into `none`.
- `validated` (`verbs.ts`) sees a component's imports by function at upload: the driver's `compile` returns
  `functions`, one `<import>#<function>` entry each. It accepts the ten object functions restact-js implements whatever
  is advertised, and the record keeps the interface ids alone.

The two answers differ on a read-only ObjectStore, a writable one without `children`, a writable `sync` one beside an
async VerbStore in process, and any async one in process (object reachable and unlisted); for a script's compose in
process; for a component whose record withholds a kind (listed, and every call refused); and for a malformed,
verify-gated or mismatched stored record. The last column of section 8's tables gives each answer.

The Objects draft now has a read tier (O l.818-875, restact/restact#202): `object-data-read` covers `get` and `get-at`
and can be advertised without `object-data-access`. #245 also asks for an operator ceiling. A host that wants no verb
to compose, or none to reach objects, has no option for it.

Line numbers are to the drafts at restact/restact 395c171: `l.` for the core draft, `O l.` for the Objects draft and
`H l.` for the HTTP Verbs draft. A verb's source, a request and a stored value are untrusted, a record in a shared
store included. Host code and its options are trusted.

Rulings (Nathan, 2026-11-24, #245):

1. One `effectiveGrants()` computes a verb's effective grants from the host's ceiling, the verb's record and what the
   runner and stores can do. Discovery, verb metadata and import binding all read its one result.
2. The ceiling is a static option, `createCore({ grants })`, built now, over `compose` and `object`. Redirects are left
   out of it. A per-principal callback is out of scope.
3. The read tier is in the standard, so a read-only store has no exception: `object-data-read` is advertised exactly
   when reads bind, and `object-data-access` only when the writes and the shape do.
4. Every other disagreement goes the draft's way: an interface whose feature token is not advertised is not granted,
   and its imports are not supplied.
5. Refusals, and the caller and property authorization of every granted call, stay as they are.
6. Nothing is published, so the rule applies with no compatibility gate and no migration shim.
7. A component's `interfaces` are its imports less the kinds its record withholds or the ceiling denies
   (restact/restact#203 asks the draft to say so).

## Decision

A host on the Node pool where no verb composes (illustrative):

```ts
createCore({
  // ...
  runner: createPool(),
  objects,
  verbs,
  grants: { compose: "deny" }, // `object` is absent, so the stores decide it
});
```

Discovery lists no `composition` token, and no verb's `interfaces` holds `rest-act:plugin/compose`. `calls` is `400`
naming `calls`, `requires=composition` is `501`, a script's compose call is `501` `unsupported-feature`, and a
component that imports `compose` is `403` `disallowed-import` at upload.

### 1. The `grants` option

1. `grants` is absent or a plain object, one whose prototype is `Object.prototype` or `null`. `undefined` is absent.
   Any other value is a `TypeError`, "createCore: grants must be a plain object": `null`, an array, a string, a
   boolean, a `Map` and a class instance among them.
2. Its members are `compose` and `object`. Any other own key is a `TypeError` that names the key and the two members,
   so a misspelled kind never leaves a grant open. `redirects` is such a key (ruling 2). H§http-location says
   "There is no server-wide switch for redirects; the operator's control is the list of origins" (H l.560-563,
   H l.752). A server MUST accept the three `redirects` values (H l.333-349) and the descriptor MUST show the grant
   (H l.771-776), so a ceiling that refuses a deploy breaks the first rule and one that clamps it breaks the second.
   `httpVerbs.redirectOrigins` stays the operator's control, empty by default.
3. Each member is `"allow"` or `"deny"`, the values of the deploy flags (l.1068-1070). `undefined` is absent and means
   `"allow"`. Any other value, `null`, `false`, `"Deny"`, `""` and `"read"` among them, is a `TypeError` naming the
   member and the two values. A ceiling that holds a full host to the read tier is out of scope.
4. `createCore` reads each member once and keeps a frozen copy, so a getter or a Proxy cannot answer differently later.
5. Absent, `{}` and every member `"allow"` build the same core, and discovery is byte for byte the same.
6. The ceiling only withholds. `"allow"` leaves the kind to the runner and the stores.

These rules follow ADR 0019's for `trustedVerbs`: one spelling, `undefined` as absent, and a `TypeError` at
construction for anything else. The draft leaves the set of permitted interfaces and the policy for granting them to
the implementation (l.1230-1234). `httpVerbs` stays the ceiling for `request`, `response` and the request-header
names (ADR 0011 section 2), and `grants` does not repeat it.

### 2. What the host can grant

`createCore` calls `hostGrants` once, from the ceiling, the runner and the stores:

- compose is `denied` when the ceiling says `deny`, else `full` when `runner.asyncImports === true` and
  `runner.preempts === true` (ADR 0010 section 7), else `unadvertised`.
- object is `none` when the ceiling says `deny`. Otherwise reads bind when `runner.asyncImports === true` or
  `objects.sync === true`: `get` and `getAt` read the ObjectStore alone, and in process they must answer synchronously
  (ADR 0013 section 2). Object is `none` where reads do not bind. Where they do, it is `full` when the store is
  writable and has `children` and either `runner.asyncImports === true` or `verbs.sync === true` (`shape` asks the
  VerbStore, ADR 0014), else `read`.
- `http` is whether `httpVerbs` is set.
- `identity` is whether the core's `identity` option is configured (ADR 0028 section 2). The ceiling has no identity
  member and refuses one.
- `query` is whether reads bind and the ObjectStore has `scan` (ADR 0031). It does not depend on whether object is `full` or `read`.

| Runner                            | ObjectStore                          | VerbStore | Object |
| --------------------------------- | ------------------------------------ | --------- | ------ |
| `asyncImports` (the Node pool)    | writable, with `children`            | any       | `full` |
| `asyncImports`                    | writable, without `children`         | any       | `read` |
| `asyncImports`                    | read-only                            | any       | `read` |
| in process                        | writable, `sync`, with `children`    | `sync`    | `full` |
| in process                        | writable, `sync`, with `children`    | async     | `read` |
| in process                        | writable, `sync`, without `children` | any       | `read` |
| in process                        | read-only, `sync`                    | any       | `read` |
| in process                        | async, writable or read-only         | any       | `none` |
| any, with `grants.object: "deny"` | any                                  | any       | `none` |

A writable store whose shape cannot be served gets the read tier. `shape` and `shape-at` are bound to
`object-data-access` (O l.686-689), so the full tier cannot be advertised there. O l.820-822 lets a server advertise
the read tier alone and gives a store it cannot write as one example of why, and ruling 3 advertises it wherever reads
bind. The writes that worked there on main without a token are refused (O l.838-839).

The features list reads this answer:

| Token                                                                | Advertised when                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------- |
| `composition`                                                        | compose is `full`                                    |
| `object-data-read`, `object-self-path`                               | object is `full` or `read`                           |
| `object-data-access`, `object-cas`, `object-remove`, `object-delete` | object is `full`                                     |
| `verb-object-query`                                                  | object is `full` or `read`, and the store has `scan` |
| `object-set-subject`                                                 | object is `full` and `identity` is configured        |

`path` is therefore offered exactly where `object-self-path` is advertised (O l.830-831), and every implication of
O l.822-834 holds in every configuration: access implies read, self-path implies read, and cas, remove and delete imply access.
restact-js advertises neither `object-binary` nor `object-binary-write`. Amended 2026-11-29
(ADR 0031, #132): `verb-object-query` is advertised where object is `full` or `read` and the store has `scan`, and it
implies `object-data-read` in every configuration. restact-js advertises `object-set-subject` exactly when it
advertises `object-data-access` and the `identity` option is configured (ADR 0028 section 2).

A kind that is not granted drops its tokens, so `requires` refuses a verb that needs one (l.340-343), `calls` is
unrecognized where `composition` is not advertised (ADR 0010 section 7), and a token never says more than a binding
gives. A script that writes can declare `requires=object-data-access`, which a read-tier host refuses `501`
(O l.859-864).

### 3. `effectiveGrants`

`packages/core/src/grants.ts` holds `checkGrants`, `hostGrants`, `effectiveGrants` and the withheld predicate, which
moves there from `frame.ts`. The signatures, illustrative:

```ts
type Ceiling = Readonly<{ compose: "allow" | "deny"; object: "allow" | "deny" }>;

type HostGrants = Readonly<{
  compose: "full" | "unadvertised" | "denied";
  object: "full" | "read" | "none";
  http: boolean;
  identity: boolean; // whether identity is configured (ADR 0028)
  query: boolean; // reads bind and the store has `scan` (ADR 0031)
}>;

type EffectiveGrants = Readonly<{
  compose: "full" | "stub" | "none";
  object: "full" | "read" | "none";
  identity: "full" | "none";
  request: "full" | "trap" | "none";
  response: "full" | "trap" | "none";
  withheld: Readonly<{ compose: boolean; object: boolean }>; // the record's own `grants`
  httpVerb?: Readonly<{ requestHeaders: string[]; produces: string[]; redirects: Grant }>;
  interfaces: readonly string[]; // sorted
}>;

function checkGrants(raw: unknown): Ceiling; // throws TypeError
function hostGrants(o: {
  ceiling: Ceiling;
  runner: Pick<VerbRunner, "asyncImports" | "preempts" | "composes">;
  objects: { writable: boolean; children: boolean; sync: boolean; scan: boolean };
  verbs: { sync: boolean };
  http: boolean;
  identity: boolean;
}): HostGrants;
function effectiveGrants(rec: Pick<VerbHeader, "declarations">, host: HostGrants): EffectiveGrants;
```

`effectiveGrants` is pure: it reads no store, no request and no clock. It takes the declarations alone, since discovery
reads headers, which carry no `lang`. A record is a component when its `declarations.imports` is an array, the test
discovery uses on main.

A binding says what a frame is given for one interface:

- `full`: the core's functions; for object, all those of ADR 0013 and ADR 0014, `delete` and `deleteAt` included.
- `read`: object only, the read tier below.
- `stub`: compose only. ADR 0010 section 6's synchronous import, which runs no child.
- `trap`: `request` and `response` of a script that is not an HTTP verb. Any call ends the frame `trap`
  (H l.303-314).
- `none`: nothing supplied. The runner's stand-in answers `unsupported-feature`: a function with a result type returns
  it to the verb, and any other ends the invocation `501`.

Amended 2026-12-26 (#706, ruling of Nathan Byrd). `request.apiRoot()` is the exception to `none` and to ruling 4. On a
core without `httpVerbs`, the frame of a script is handed a `request` import that holds `apiRoot` alone, and no
`response` import. A call of `apiRoot` records the trap: the frame ends `500` `trap` with the detail "this server does
not offer request.apiRoot()", and the verb's `catch` does not run. The reason is that the merged text of the HTTP Verbs
draft names `api-root` (H§http-features), and the spec is the authority. `method()`, `header()`, `query()`,
`queryAll()` and the setters keep the answer of row C3, so `method()` still ends the invocation `501` there. A component on such a core is handed neither
import. Discovery and `interfaces` are unchanged: `request` is not listed.

Where `withheld` names a kind whose binding is not `none`, the builder refuses as it does on main: every compose call
is `403` `forbidden` before the edge check (ADR 0010 section 7); `path`, `get` and `getAt` return none, `shape` and
`shapeAt` the empty shape, and every write is `forbidden` (ADR 0013 section 1, O l.513-517, O l.787).

Under `read` the builder supplies all twenty-one functions of the interface (O l.693-754), so no call reaches the
runner's stand-in, for a script and for a component alike (O l.845-858):

| Functions                                                                                                                                                     | Answer                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `path`, `get`, `getAt`                                                                                                                                        | as under `full` (O l.835-836), none when withheld                                               |
| `set`, `setAt`, `setAtIf`, `setSubject`, `setSubjectAt`, `remove`, `removeAt`, `setBytes`, `setBytesAt`, `removeBytes`, `removeBytesAt`, `delete`, `deleteAt` | `forbidden`, recorded as every refusal is, so the frame answers `403` when the verb lets it out |
| `shape`, `shapeAt`                                                                                                                                            | an `object-shape` with three empty lists                                                        |
| `getBytes`, `getBytesAt`                                                                                                                                      | none                                                                                            |
| `query`                                                                                                                                                       | as under `full` where the token is advertised, else no rows                                     |

Amended 2026-11-29 (ADR 0031, #132). `getBytes` and `getBytesAt` answer none under `full` as well. `query` is supplied
under `full` and `read` where the store has `scan`; without `scan`, `read` answers an empty page as the table says and
`full` ends the invocation `501`. A component or envelope importing `query` is accepted where `verb-object-query` is
advertised and `403` `disallowed-import` elsewhere, and `getBytes` and `getBytesAt` stay refused at upload.

The last four rows look at nothing (the `query` row only where `verb-object-query` is not advertised): no argument, no
kind of verb or frame, no principal, no earlier failed read, no store. A write is refused before `forbidden-side-effect`, `unsupported-consistency`, `unauthorized` and every check of
a name, a path or a value. A failed read in the same frame still makes the frame's answer `503`, or `504` once the
request deadline has passed (ADR 0013 section 5, ADR 0022 section 4).
The runner needs no change: both drivers bridge the twenty-one names (`pluginFunctions` in `load.ts`).

For a script:

| Interface         | Binding                                                                   |
| ----------------- | ------------------------------------------------------------------------- |
| compose           | `full` when the host's compose is `full`; else `none`                     |
| object            | the host's: `full`, `read` or `none`                                      |
| request, response | `none` without `http`; `full` for an HTTP verb; `trap` for any other verb |
| identity          | `full` while the `identity` option is configured; else `none`             |

Its `interfaces` are `rest-act:plugin/host`; `rest-act:plugin/identity` while the `identity` option is configured (the
`identity` grant is `full`, with no deny flag); compose where the binding is `full` and the record does not withhold it;
object where the binding is `full` or `read` and the record does not withhold it (O l.866-868, l.2143-2145); and
`request` and `response` where they are `full`; sorted.

For a component, the record's `imports` decide which interfaces are supplied at all (ADR 0015 section 4 step 6):

| Interface         | Binding                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| compose           | `none` when not imported or the host's compose is `denied`; `full` when it is `full`; else `stub` |
| object            | `none` when not imported; else the host's                                                         |
| request, response | `full` for an HTTP verb on a host with `http` whose record imports it; else `none`                |
| identity          | `full` when imported and the `identity` option is configured; else `none`                         |

Its `interfaces` are the strings of its `imports`, each once and sorted, without `identity` where its binding is `none`,
without `compose` where its binding is not
`full` or the record withholds it, and without `object` where its binding is `none` or the record withholds it (ruling 7;
for object on a host with no object token, O l.866-868). Compose bound as `stub` is left out, since every call to it is
refused (ruling of 2026-11-24, which closed open question 1 as (b)). The binding is unchanged, so upload and run do not
change.

`httpVerb` is present for an HTTP verb and is `httpDecl`'s parse: the declared names lowercased and the media types,
strings only, in stored order, and a redirect grant that is `none` unless the stored value is one of the three. For a
record this core wrote, it equals the stored member byte for byte, less `httpProduces` (ADR 0011 section 3), except that `produces` starts with the
default type of the current code when the deployer declared none ([ADR 0046](0046-script-produces-default.md)).

### 4. Callers

- `createCore` (`core.ts`) calls `checkGrants(opts.grants)` and `hostGrants(...)`, builds the object and composition
  tokens from the answer, and keeps it on `VerbsCtx` as `grants`.
- `entryOf` (`verbs.ts`) takes `interfaces` and `httpVerb` from `effectiveGrants(h, ctx.grants)`. Every descriptor
  goes through it: `verbEntries` (discovery, and the MCP facet's listing) and `metaOf` (`GET …:verb/meta`, the deploy
  answer and the code `PUT` answer). `interfacesOf` is removed.
- `validated` (`verbs.ts`) refuses a component import the host does not grant (section 6).
- `runVerb` (`invoke.ts`) calls `effectiveGrants(rec, ctx.grants)` once per frame, after authority and after the holds of
  section 7 and the `requires` check, and builds the runner's `imports` from it, leaving out each `none`, for a script
  and a component alike. Its `has(...)` test is removed.
- `composeImport` (`invoke.ts`) takes its binding and `withheld.compose` in place of reading
  `ctx.features.includes("composition")` and `composeWithheld(rec)`.
- `objectImport` (`objectImport.ts`) takes its binding and `withheld.object` in place of `objectWithheld(rec)`, the
  `asyncImports || sync` test and `ctx.features.includes("object-data-access")`. `gate` drops its `!ctx.writable` step:
  its writes are reached only under `full`, where the store is writable. Under `none` it supplies no function, and its
  `commit`, `stop` and `lostAnswer` have nothing to do.
- `httpFrame` (`frame.ts`) takes the `request` and `response` bindings and the grant from `httpVerb` in place of
  reading `ctx.http` and `httpDecl(rec).grant` itself.
- `listedTo` (`frame.ts`) and `runVerb` apply the stored-record rules of section 7.

### 5. A deploy and the ceiling

The `compose` and `object` flags only withhold: `allow` stores nothing, and `deny` withholds an otherwise granted
import (l.1061-1062, l.1068-1070). A deploy therefore cannot ask for more than the host grants, and the core never
clamps one.

A host that grants none of a kind does not implement that capability in the sense of the draft's "Capability grants"
paragraph, which has a server refuse `allow` for a capability it does not implement. The host grants none of compose
when section 2 gives `denied` or `unadvertised`: the ceiling denies it, or the runner cannot run a child. It grants
none of object when section 2 gives `none`: the ceiling denies it, or no read binds over the runner and the stores.
There a stated `compose=allow` or `object=allow` is `400` `invalid-input` naming the parameter, with the detail the
`event`, `llm` and `webhook` flags get below, and nothing is deployed. A replacement is refused the same way and the
stored verb stays as it was. The deployer learns at deploy that the verb cannot have the capability on this host, where
discovery shows it only by the missing token and the missing interface (l.2140-2143).

An omitted flag is not a request for the grant, so it deploys on every host: the verb gets what the host grants, which
there is nothing. `compose=deny` and `object=deny` are stored there as anywhere, so a host over the same store that
grants the kind still withholds what the deployer withheld. A read-tier host implements object, so `object=allow`
deploys there and leaves the verb the read tier.

The refusal reads the host, not the record. A record deployed on a host that grants the kind, and read by one that
grants none, is still judged by section 3 and gets nothing.

The ceiling and the tier are read from the host for every decision and are never written into a record.

The draft's "Capability grants" paragraph (section "Verb declaration (deployment profile)") defines five flags and
gives the rule for each. Three points of it are decided here.

- The core has no `event`, `llm` or `webhook` capability. It recognizes the three flags all the same: `deny` is
  accepted and stores nothing, since there is nothing to withhold, and `allow` is `400` `invalid-input` naming the
  parameter, with nothing deployed. Any other value is `400` as it is for `compose` and `object`. A deployer can
  therefore send one request that denies everything a verb does not need to this core and to any other server. The
  omitted-flag rule for the three (withheld unless `allow`) has no effect here, because no verb can declare them: a
  component that imports one is refused at upload, and the script runner's stand-ins are not grants (section 3).
- The answer to a deploy, and to a `PUT …:verb/code`, carries `imports`: the ids of `rest-act:plugin/compose` and
  `rest-act:plugin/object` where the verb's `capabilities.interfaces` lists them, in that order. It is computed from
  the same `effectiveGrants` answer, so it cannot disagree with discovery or `meta`. The draft also asks a deploy
  answer to name each capability withheld because its flag was omitted. Neither of the two capabilities this core has
  is withheld that way, so no such warning exists.
- A replacement through `POST /act/modules` that omits `compose` or `object` keeps what the record holds. The deploy
  reads the current record with `withheld()`, the test a run uses, and stores `deny` for a kind that is withheld
  there. A record written around the deploy whose `grants` is malformed is therefore rewritten as a plain `deny`,
  never widened. Only a stated `allow` lifts a `deny`. The kept value is decided inside the write attempt, after
  every authority decision, so a retry reads the record it replaces. A code write copies the declarations and
  changes no grant.

### 6. Components

At upload, on `POST /act/modules` and `PUT …:verb/code` alike, before any store call:

- In ADR 0015 section 3 step 4.1, an import of `rest-act:plugin/compose` on a host whose ceiling denies compose, and an
  import of `rest-act:plugin/object` on a host whose object is `none`, is `403` `disallowed-import`, "import <name> is
  not allowed", naming the import as declared (l.1226-1228). For object, O l.679-682 requires it of a server that
  implements neither token. l.1228-1230 would let a server that implements the interface without advertising it accept
  the component, and a refusal satisfies both sentences. Compose that is only unadvertised keeps that acceptance (ADR
  0015).
- In the same step, an import of `rest-act:plugin/identity` on a core without the `identity` option is `403`
  `disallowed-import` in the same form (ADR 0028 section 7). With the option the import is accepted, since identity has
  no
  deny flag.
- At the start of step 4.3, once the list and every entry pass their shape checks, on a host whose object is `read`:
  when any entry names a function of `object` outside `path`, `get` and `get-at`, `403` `disallowed-import` naming each
  (O l.841-844). The detail is "the server offers only the read tier of rest-act:plugin/object; the component also
  imports 'set', 'shape-at'", with each of the eighteen WIT names outside the tier at most once and in WIT order, so
  the uploader does not choose its length. A function name the WIT does not define falls to H15's own refusal, as on
  main. H15's loop runs next. A component whose object functions are all in the tier is not refused for them.

`object=deny` on the deploy changes neither check, which are about the component's imports.

At run the host's binding decides and the record's function imports are not needed: the frame's `object` is the same
for a component and a script. So a stored component that imports a function outside the read tier gets what a script
gets (O l.855-857). The runtime build imports the whole interface and the driver binds every function of it, so such a
component always links and `verb-unlinkable` does not arise. A stored component that imports a kind whose binding is
`none`, which only another host or a write around the deploy can hold, reaches the driver's stand-in, which refuses
every call (ADR 0015 section 4 step 6).

### 7. Stored records

A record may come from another host or from a write around the deploy. Every rule fails closed.

- `grants` absent withholds nothing. A value that is not a plain object withholds compose and object: `null`, an array,
  a string, a number, a class instance, an object from another realm, and a Proxy whose read throws. An own
  `compose` or `object` member with any value, `"allow"` included, withholds that kind (ADR 0010 section 7, ADR 0013
  section 1). A member naming a kind the core does not implement, such as `event`, changes nothing, since no such
  interface is supplied. On a read-tier host a verb whose object is withheld does not list it and its reads are none;
  its writes are `forbidden` there either way.
- The ceiling and what the runner and stores can do come from this host, never from the record. A record written
  under a wider ceiling, or on a full host, gains nothing here.
- `httpVerb`: discovery and `meta` show the parse of section 3, so a descriptor says what the frame enforces.
- A stored `httpVerb` object with a `verify` member marks a verify-gated verb, whether the member is own or inherited and
  whatever its value; a read that throws counts as gated. restact-js does not advertise `webhook-verification`, so
  `listedTo` leaves the verb out of discovery and out of `shape`'s `verbs`, and `runVerb` answers every entry `501`
  `unsupported-feature` naming `webhook-verification`, as it answers an HTTP verb on a host without
  `verb-http-handler` (H l.231-237). Both 501 holds come after authority and before the `requires` check, so a caller
  who may not run the verb learns nothing of them, and the verb never runs. Any non-null `httpVerb` marks an HTTP verb,
  so `httpVerb: true` is one that declares no names, no media types and no redirects.
- A record whose `lang` and `imports` disagree, an `application/wasm` record without an `imports` array or a script
  with one, is malformed, and so is a record whose `declarations` is not an object. `runVerb` answers `500` `internal` after
  authority and runs nothing, as ADR 0015 treats a malformed `artifactHashes`. The `declarations` check comes
  first, before the two holds, because the holds read the declarations; it is not observable, since a record without an
  object has no `httpVerb` to hold. The `lang` and `imports` check comes after the holds, because H l.231-237 makes every invocation
  of a held verb `501`, whatever else the record is. This core writes none of these.
- A stored top-level `world` member and a stored `capabilities.interfaces` are dropped, as on main: discovery and `meta`
  show the `interfaces` this host computes. A stored top-level `declarations.interfaces` is not handled on main and
  passes through like any other stored member; this record does not change that.

Amended 2026-11-29 (#291, #293; Nathan's rulings of 2026-11-28). The two classes of unreadable record are now one rule
across discovery, `meta`, invocation, policy writes and deploys. A record whose header getter throws is a failed store
read, `503` `unavailable`; a record whose `declarations` is null or not an object is malformed, `500` `internal`,
consistent with the paragraph above. Both are left out of discovery and the MCP tool listing; `meta` answers `503` or
`500`; a deploy whose `calls` names one is refused the same way and writes nothing; `core.fetch` never rejects. A
redeploy or code replacement of a record that carries `verify` is `501` `unsupported-feature` naming
`webhook-verification`, decided after every authority decision; an unreadable `declarations` getter is `503`, and a null or
non-object `declarations` proceeds, since it cannot carry `verify` (a code replacement there writes a plain action's
declarations, `{ kind: "action" }`, plus the component's `imports` for a component). A throwing `httpVerb`, `kind`,
`imports`, `capabilities` or `requiresFeatures` getter is `503` on every entry; a throwing `grants` fails closed by
withholding compose and object. `meta` omits `httpVerb` on a host without `verb-http-handler`.

### 8. Parity

`P` is the Node pool (`createPool`: `asyncImports`, `preempts`, `httpFrames`). `I` is in process (`createRunner`:
`httpFrames` only, built with `trustedVerbs: true`). An ObjectStore is writable (`W`) or read-only (`R`), `sync`
(`s`) or async (`a`), and has `children` (`c`) or not. "Unsupported" is the runner's stand-in, `501`
`unsupported-feature`. The last column gives the answer on main at d1e82e1 where it differs.

Compose, for a script:

| Row | Runner | Ceiling | Record | Listed | A compose call    | On main at d1e82e1                                            |
| --- | ------ | ------- | ------ | ------ | ----------------- | ------------------------------------------------------------- |
| A1  | P      | allow   | allow  | yes    | runs the child    | same                                                          |
| A2  | P      | allow   | deny   | no     | `403` `forbidden` | same                                                          |
| A3  | P      | deny    | either | no     | unsupported       | no ceiling                                                    |
| A4  | I      | allow   | allow  | no     | unsupported       | `403` `not-declared`; `501` from the core for a declared edge |
| A5  | I      | allow   | deny   | no     | unsupported       | `403` `forbidden`                                             |
| A6  | I      | deny    | either | no     | unsupported       | no ceiling                                                    |

Object, for a script. "The seven" are the functions named in the Context. On main every function past the ten is
unsupported, so the read tier's answers for them are new in each row that gets it.

Amended 2026-12-26 (#703): "ten" in these tables and under Tests counts the functions of the `full` tier without
`delete` and `deleteAt`, which such a frame is given too.

| Row | Runner      | ObjectStore         | VerbStore   | Ceiling | Record | Tier | Listed | Functions given         | On main at d1e82e1                                                      |
| --- | ----------- | ------------------- | ----------- | ------- | ------ | ---- | ------ | ----------------------- | ----------------------------------------------------------------------- |
| B1  | P           | W, c, s or a        | any         | allow   | allow  | full | yes    | all ten                 | same, without `object-data-read`                                        |
| B2  | P           | W, c, s or a        | any         | allow   | deny   | full | no     | all ten, withheld       | same, without the token                                                 |
| B3  | I           | W, c, s             | s           | allow   | allow  | full | yes    | all ten                 | same, without the token                                                 |
| B4  | I           | W, c, s             | s           | allow   | deny   | full | no     | all ten, withheld       | same, without the token                                                 |
| B5  | P           | W, no `children`    | any         | allow   | allow  | read | yes    | the read tier           | no tokens, unlisted; `path` and the seven, writes working               |
| B6  | P           | R                   | any         | allow   | allow  | read | yes    | the read tier           | no tokens, unlisted; `path` and the seven, writes `unsupported-feature` |
| B7  | I           | W, c, s             | a           | allow   | allow  | read | yes    | the read tier           | as B5                                                                   |
| B8  | I           | W, s, no `children` | any         | allow   | allow  | read | yes    | the read tier           | as B5                                                                   |
| B9  | I           | R, s                | any         | allow   | allow  | read | yes    | the read tier           | as B6                                                                   |
| B10 | as B5 to B9 | as B5 to B9         | as B5 to B9 | allow   | deny   | read | no     | the read tier, withheld | no tokens; `shape` and `shapeAt` unsupported, the rest the same         |
| B11 | I           | W or R, a           | any         | allow   | either | none | no     | none                    | `path`                                                                  |
| B12 | P or I      | any                 | any         | deny    | either | none | no     | none                    | no ceiling                                                              |

Request and response, for a script:

| Row | `httpVerbs` | Verb                                  | Listed                               | A call                                          | On main at d1e82e1                                |
| --- | ----------- | ------------------------------------- | ------------------------------------ | ----------------------------------------------- | ------------------------------------------------- |
| C1  | set         | HTTP verb                             | both                                 | the frame's                                     | same                                              |
| C2  | set         | not an HTTP verb                      | neither                              | ends the frame `500` `trap`                     | same                                              |
| C3  | absent      | not an HTTP verb                      | neither                              | unsupported; `apiRoot` traps (2026-12-26)       | the same code, from the core, with another detail |
| C4  | absent      | HTTP verb from another host           | the verb is not listed               | never runs: `501` naming `verb-http-handler`    | same                                              |
| C5  | set         | HTTP verb with `verify`               | the verb is not listed               | never runs: `501` naming `webhook-verification` | listed, and runs unverified                       |
| C6  | set         | HTTP verb with an unknown `redirects` | both; `httpVerb.redirects` is `none` | grant `none`                                    | discovery shows the stored value                  |

Components:

| Row | Case                                                                                          | Listed                             | Given                        | On main at d1e82e1                                         |
| --- | --------------------------------------------------------------------------------------------- | ---------------------------------- | ---------------------------- | ---------------------------------------------------------- |
| D1  | upload importing compose under a denying ceiling, or object where the host's object is `none` | refused `403` naming the import    | nothing stored               | no ceiling; object in process over an async store accepted |
| D2  | upload on a read-tier host importing a function outside the tier                              | refused `403` naming each function | nothing stored               | accepted                                                   |
| D3  | upload on a read-tier host importing only `path`, `get` and `get-at`                          | `object`                           | the read tier                | accepted and listed; `path` and the seven                  |
| D4  | a stored record importing object, on a read-tier host                                         | `object`                           | the read tier, as a script   | listed; `path` and the seven                               |
| D5  | a stored record importing a kind bound `none`                                                 | not that kind                      | `none`                       | listed; object in process over an async store got `path`   |
| D6  | importing compose, `I`, ceiling allows                                                        | not compose                        | `stub`                       | listed                                                     |
| D7  | deployed with `compose=deny` or `object=deny`                                                 | not that kind                      | refused as for a script      | listed                                                     |
| D8  | `application/wasm` without `imports`, or a script with them                                   | judged by `imports`                | never runs: `500` `internal` | runs, judged by `lang`                                     |

Rows A4, A5, B5 to B11, C5, C6, D1 to D5, D7 and D8 change what a run is given or what discovery or an upload answers.
B1 to B4 gain a token, C3 changes only a detail, and A3, A6, B12 and the ceiling half of D1 need the new option.

## Approaches

- The ceiling as part of what the host can grant (chosen). A denied kind drops its tokens, so l.2140-2143 applies as
  written, `requires` refuses a verb that needs the kind, and a component that imports it is refused at upload.
- The ceiling as a withholding added to every record, with the tokens kept. Every verb would list no compose while the
  server advertises `composition`, and `requires=composition` would deploy and run on a server where no verb may
  compose, which l.340-343 forbids.
- A refusal of every deploy on a host that grants none of a kind. A `compose` or `object` flag cannot ask above the
  ceiling, since it only withholds (l.1061-1062), and an omitted flag asks for nothing. Only a stated `allow` is
  refused (section 5).
- A redirect ceiling. It needs H§http-location to change first, letting a server bound the grant a deployment may
  declare and show the bound. An operator who must forbid same-origin redirects would raise it at restact/restact.
- A ceiling that defaults to `deny`. Every host, example and the conformance harness would need the option, and the
  draft grants a script what the server implements unless its record withholds it (l.2140-2143).
- No object capability on a writable store whose shape cannot be served. The draft allows it, and a verb would lose
  reads that the store answers.
- The full tier there, with `shape` listing no children. The token would claim a listing the server does not make
  (O l.621-625).
- Only the ten implemented functions under `read`, with the stand-in for the rest. O l.848-853 sets an answer for every
  function outside the tier, and the stand-in gives `501`.
- The function names kept in a component's record, so the tier could be enforced per record. The host's binding gives
  the same answer without a record change, and a stored record is not trusted to list them.
- A component's object import accepted on a host whose object is `none`, as main does. The component could call none of
  it, and the deployer would learn so at the first call.
- Withheld refusals (none, `forbidden`) for a kind the host does not grant, in place of `none`. They are the Objects
  draft's answers for a server that implements the capability and withholds it from one verb (O l.517, O l.787), and
  they would give the frame functions of the extension without its token (l.390-392).
- The in-process compose import kept as ADR 0010 section 6 has it, for `OPT/JS-COMPOSE-DENY`. Ruling 4 removes it for a
  script, and the draft's Composition section binds a server that permits composition (l.1404-1409).
- `effectiveGrants` reading the options on every call. `hostGrants` at construction makes the tokens and the bindings
  one value, and a verb's grant cannot change while a request is served.
- `lang` as an input of `effectiveGrants`. Discovery reads headers, which carry no `lang`. Adding it would change the
  VerbStore interface for records this core never writes, and section 7 refuses those instead.

## Threat model

| Attacker controls   | Gains                                                                              | Why it stays within the caller's authority                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verb's code       | the functions its bindings give                                                    | each given function decides for the frame's principal as on main (ruling 5); a `none` one is the runner's refusal and reaches no store; a withheld one refuses before any store read; on the read tier a read is decided as under the full one, and every other function answers the same for every argument and reaches no store, so it tells the verb nothing of an object or its policy (O l.1256-1258) |
| a verb, as deployer | `compose=deny`, `object=deny`, `http`, `redirects`, `calls`, a component's imports | the flags only withhold, and an `allow` the host cannot honor is refused before any store call; the ceiling, the tier and the tokens are the operator's and are never read from a deploy; a component import the host does not grant is refused before any store call, with a detail of bounded length                                                                                                     |
| a stored record     | any `grants`, `httpVerb`, `imports` or `lang`                                      | the ceiling and the runner's and stores' abilities come from the host; a malformed `grants`, or any stored value for a known kind, withholds; a component stored by a full host gets this host's tier; a descriptor shows what the frame enforces; a verify-gated or mismatched record never runs                                                                                                          |
| a request           | nothing new                                                                        | `effectiveGrants` reads no request                                                                                                                                                                                                                                                                                                                                                                         |
| an object value     | nothing new                                                                        | `effectiveGrants` reads no object                                                                                                                                                                                                                                                                                                                                                                          |

The read tier limits what a verb writes, not what it reads (O l.1250-1258). On a read-tier host whose store is writable
a caller can still write an object with `PUT` where the policy allows it, and a verb cannot.

## Runtimes

The option is data, and `hostGrants` reads only the runner's and the stores' flags, so the rule is the same on every
runtime.

- Node pool: compose is `full`. Object is `full` on every shipped writable store: `memoryStore`, and the SQL store over
  SQLite, Postgres or D1. It is `read` on a read-only store and on a writable one without `children`.
- In process on Node, Deno, Bun and workerd (`createRunner`): compose is `none` for a script. Object is `full` on
  `memoryStore` and on the SQL store over SQLite, whose stores are both `sync`, `read` on a `sync` store that cannot
  serve the full tier, and `none` over any async store: Postgres, D1 or Workers KV (row B11). A read-only KV store on
  workerd, the case that raised restact/restact#198, gets the read tier only from a runner with `asyncImports`: the
  Dynamic Workers driver (#16) or JSPI (#15).
- A Dynamic Workers driver (#16) or a preempting Deno or Bun driver (#263): `hostGrants` reads its `asyncImports` and
  `preempts` as for any runner.

No dependency is added.

## Consequences

- The rows named in section 8 change; every other row answers as on main.
- A host that denies a kind loses its tokens, and a verb that `requires` one is `501` at deploy and at invoke.
- A script or a stored component on a writable store without `children`, or in process beside an async VerbStore, loses
  writes that worked on main. Nathan accepted this on 2026-11-24 (#245). Adding `children`, or a `sync` VerbStore in
  process, gives the full tier. On a read-only
  store a write's answer moves from `501` `unsupported-feature` to `403` `forbidden`.
- In process over an async store a script loses `path`, and a component that imports object is refused at upload.
- A component's `interfaces` now depends on the host that answers, as a script's does. Compose is left out wherever its
  binding is not `full`, `stub` included.
- `effectiveGrants` costs one pure call per discovery entry and per frame.
- Tests that pin main's answers change: `objectRead.test.ts` (`path` alone on an async store in process),
  `objectShape.test.ts` (the stores with no token), `objectWrite.test.ts` and `objectHttp.test.ts` (a read-only store's
  `unsupported-feature`), `objectCas.test.ts` and `objectRemove.test.ts` (a read-only store's `forbidden`),
  `objectReal.test.ts` (in process over a store that is not `sync`), `composeDeploy.test.ts` (in process),
  `composeReal.test.ts` (a script's compose call in process is the runner's `501`), `composeRun.test.ts` and
  `invokeAuthority.test.ts` (the imports a frame is given), `httpInvoke.test.ts` (a core without the token hands no
  `request` or `response`), `wasmDeploy.test.ts` (a component accepted on a core
  that advertises no object token), and `conformance.test.ts` in `packages/hono` (nineteen features, where main advertises eighteen: `object-data-read` is the
  new one).
- `expected.ts` gains `object-data-read` in `REQUIRED_FEATURES` with this change, since a test holds that list equal to
  discovery. The pinned binary has no check of that token, so its run does not change.
- `OPT/JS-COMPOSE-DENY` in restactd's suite is gated on `source-languages` alone. CI runs the suite on the pool, where
  compose is `full` and the check passes as before. A host that runs the suite in process gets `501` there;
  restact/restactd#1833 asks for the check to be gated on `composition` as well.
- Records amended by this one, each with an "Amended by ADR 0025" line: ADR 0008 (the required features); ADR 0010
  sections 6 and 7 (the in-process compose import; the `interfaces` rule and the ceiling); ADR 0011 sections 3, 9 and 10
  (the descriptor is the parse; the hold at the `requires` step now comes before it; verify-gated records); ADR 0009
  section 2 (the two `501` holds and the `500` for a malformed record, between steps 5 and 6); ADR 0013 sections 1, 2
  and 6 and its code table (the functions
  each binding gives; step 3's store check is gone, and step 1 covers the read tier); ADR 0014 section 4 (the tokens; a
  store without `children`); ADR 0015 section 3 steps 4.1 and 4.3 (the host's grants at upload, which O l.841-844 sets
  over its alternative that H15 reads no token), section 4 step 6 (bindings from `effectiveGrants`) and section 7 (a
  component's `interfaces`); ADR 0018 section 7 step 3 (as ADR 0013 section 6).
- Docs that change with the code:
  - `packages/core/README.md`: a "Grant ceiling" section after "Trusted verbs"; "Deploy parameters" (the flags only
    withhold); "WebAssembly components" (the two upload refusals, the tier at run, the `interfaces` rule); "The object
    import" (the tier table, the read tier's answers in place of "a read-only store's is `unsupported-feature`" and of
    "elsewhere only `path` is", and the five tokens in its tokens paragraph); "Composition" (in process a compose call
    is the runner's `501`; the `interfaces` rule); "HTTP verbs" (the descriptor, and verify-gated records).
  - `README.md`, "What is not there yet": the object line (in process a `sync` ObjectStore for reads, and `children` and
    a `sync` VerbStore for the full tier).
  - `CHANGELOG.md`, Unreleased: the `grants` option; the read tier and the changed answers.
  - `docs/decisions/README.md`: this record's row.
  - The comment on `ObjectStore.children` in `types.ts`: without it a writable store gets the read tier.
  - `docs/getting-started.md` and `packages/store-sql/README.md` need no change.

## Open questions

1. Closed, 2026-11-24. A component that imports compose on a host that does not advertise `composition` (row D6) leaves
   it out of `interfaces`, as option (b) proposed: every call is refused, and the wording restact/restact#203 proposes
   covers it. Upload and run do not change.
2. What a read-only data plane advertises is not part of this change. `object-data-read` advertises reads that return
   typed values and apply declared properties, while `core.ts` advertises `typed-values`, `data-properties` and
   `property-inheritance` for a writable store alone (ADR 0018 section 10). It is issue #290.

## Tests

test-engineer writes these first; the implementation follows them.

Construction, in `construction.test.ts` under "grants (ADR 0025)", on the pool and in process with
`trustedVerbs: true`:

- Constructs with `grants` absent, `{}`, `{ compose: "allow" }`, `{ object: "allow" }`,
  `{ compose: "deny", object: "deny" }` and `{ compose: undefined }`. Absent, `{}` and all `"allow"` give discovery
  byte for byte the same.
- Throws a `TypeError` saying `grants` must be a plain object for `null`, `[]`, `"deny"`, `true`, `0`, `new Map()` and
  a class instance.
- Throws a `TypeError` naming the key and the two members for `{ composer: "deny" }`, `{ event: "deny" }` and
  `{ redirects: "none" }`.
- Throws a `TypeError` naming the member and the two values for `"Deny"`, `""`, `"read"`, `null`, `false`, `true`, `1`
  and `["deny"]`, under `compose` and under `object`.
- A getter member is read once, and later requests see the value it gave then.

Tokens, in `discovery.test.ts`:

- Each row of section 2's host table advertises exactly its tokens. For every combination of the parity test below,
  each implication of O l.822-834 holds over the features list: `object-data-access`, `object-self-path`,
  `object-binary` and `verb-object-query` imply `object-data-read`, and `object-cas`, `object-remove`, `object-delete`,
  `object-set-subject` and `object-binary-write` imply `object-data-access`. `path` is given exactly where
  `object-self-path` is advertised.
- `requires=object-data-read` deploys and runs on a full and on a read-tier host and is `501` elsewhere.
  `requires=object-data-access`, `object-cas`, `object-remove` and `object-delete` are `501` on a read-tier host, at
  deploy and, for a stored record, at invoke.
- With `{ compose: "deny" }` on the pool, `composition` is absent, `calls` is `400` naming `calls` and
  `requires=composition` is `501`. With `{ object: "deny" }` on `memoryStore`, and on a read-tier host, the six object
  tokens are absent, the data-plane tokens stay as they were, and `requires=object-data-read` is `501`.

Parity, in a new `grantsParity.test.ts`, table-driven from section 8, comparing the discovery answer with what a run
is given:

1. Every combination, with a capturing runner. A stub runner flagged as `P` or `I` records, for each call, the function
   names under each interface of `imports`. The combinations are the runner; the ObjectStore (`W, c, s`; `W, c, a`;
   `W, s` without `children`; `W, a` without `children`; `R, s`; `R, a`); the VerbStore (`s`, `a`); the ceiling for
   compose and for object; the record's two flags; and `httpVerbs` absent, or set with an HTTP verb or another verb. For
   each, the discovery entry, the `meta` body and the deploy answer carry the same `interfaces` and `httpVerb`, and the
   recorded functions equal the row's: ten under `full`, twenty-one under `read`, none under `none`. A listed object is
   never withheld.
2. The shipped runners, `createPool()` and `createRunner()`, for rows A1 to A6, B1 to B12 and C1 to C6. Each function
   of the row's interface that the runner's guest has is probed by a verb that calls it alone, over a seeded object `/p`
   holding `{ "k": "v" }` that the caller may read. The outcome is classed as working (the function's own answer),
   denied (none, the empty shape, an empty page, `403` `forbidden`), unsupported (`501` `unsupported-feature`, caught by
   the verb for a function with a result type) or trap (`500` `trap`). Compose, `request` and `response` are listed
   exactly when each of their functions works. Object is listed exactly when `get` and `getAt` work; under `full` every
   one of the ten works, and under `read` exactly `path`, `get` and `getAt` do.

The read tier, in a new `objectReadTier.test.ts`, over a read-only store on the pool and in process, a writable store
without `children`, and a `sync` writable store beside an async VerbStore in process:

- `path`, `get` and `getAt` answer as on a full host over the same data: text and json values, a caller the object's
  policy or the property's acl refuses (none), a shared and an inherited declaration, a store failure (`503`).
- Each of the nine functions with a result answers `forbidden`, and the frame is `403` `forbidden` when the verb lets it
  out and `200` when it catches it, with the stored value unchanged. The order: `forbidden` in a function verb (not
  `forbidden-side-effect`), for `setAtIf` in an HTTP verb (not `unsupported-consistency`), for an anonymous caller where
  authentication is configured (not `401`), for a reserved name, an invalid path and a malformed value, and under
  `object=deny`. The store spy sees no call from any of them.
- `shape` and `shapeAt` give three empty lists, `getBytes` and `getBytesAt` none and `query` an empty page, for the
  bound object, another readable one, a missing one, one the caller may not read and an invalid path, with no store
  call.
- A caught failed `get` followed by a refused write is still `503`, and no composed call runs. The `504` past the
  request deadline is pinned in `deadlineObjectRead.test.ts`.
- Under `object=deny` the reads are none with no store call and the verb does not list `object`.

Deploy and the ceiling, in `composeDeploy.test.ts`: on a compose-denied pool, and on a runner that cannot compose,
`compose=allow` is `400` `invalid-input` naming `compose` with nothing stored, alone, beside `object=deny` and on a
replacement, which leaves the stored verb as it was. A deploy with no flag is `201`, stores no `grants` and lists no
compose, and `compose=deny` stores its `grants`. A core over the same store without the ceiling then lists compose for
the first verb only, and accepts `compose=allow` for the second. The same holds for `object`, under the ceiling and in
process over an async store, and on a read-tier host `object=allow` is `201`. The parity test deploys a row whose host
grants none of a kind without that flag, and holds `allow` to `400` there.

Components, in `wasmDeploy.test.ts` and `wasmInvoke.test.ts`, on `POST /act/modules` and on `PUT …:verb/code`, with
nothing stored and no store call on a refusal:

- Under a denying ceiling, a component importing compose, and one importing object, is `403` `disallowed-import` naming
  the import. Importing object in process over an async store is `403` too, in place of main's accepting test.
- On a read-tier host, an envelope naming `path`, `get`, `get-at`, `set`, `set-at-if`, `shape` and `query` is `403`
  `disallowed-import` whose detail names `set`, `set-at-if`, `shape` and `query` once each, in WIT order, also when the
  component imports the interface under two versions, and with `object=deny`. An envelope naming only `path`, `get` and
  `get-at`, and one that imports the interface with no function, is `201` and lists `object`. H16 still comes first, and
  a missing or malformed function list is `500`.
- On a full host the ten stay accepted and the H15 cases keep their answers.
- A record written to the store that imports object, on a read-tier host, is handed the twenty-one functions a script
  gets. One that imports a kind bound `none` runs, does not list it, and a call through that import gets the driver's
  `unsupported-feature`.
- A component deployed with `compose=deny` lists no compose, and one with `object=deny` no object, in the entry, `meta`
  and the deploy answer. A component importing compose on `createRunner()` lists no compose, and a call to it is
  refused (row D6).

Stored records, written straight to the store:

- `grants` as `null`, `[]`, `"deny"` or `1` withholds both kinds; `grants: { compose: "allow" }` withholds compose;
  `grants: { event: "deny" }` changes nothing.
- `httpVerb.redirects: "anywhere"` shows `none`, and a `302` is refused. `httpVerb: true` shows
  `{ requestHeaders: [], produces: [], redirects: "none" }`.
- A set `httpVerb.verify` leaves the verb out of discovery and `shape`, and every entry (the route, a composed call,
  `core.invoke` and the MCP facet) is `501` naming `webhook-verification`, with the runner never called.
- An `application/wasm` record without `imports`, and a script with them, is `500` `internal`, with the runner never
  called.
- A record with edges written on a pool host and served in process gets unsupported for its compose call.

Conformance. No released binary includes restact/restactd#1825: the latest is `nightly-20261123` and the pin is
`nightly-20261122`, so the tests above cover `OBJ/READ-TIER-IMPLIED`, `OBJ/READ-TIER-GET` and
`OBJ/READ-TIER-WRITE-REFUSED` until the pin moves. A bump alone does not run them. They belong to the Objects document,
which `--profile core` leaves out (`checkdocs.rs` at restactd eef73b1), and the second pass is narrowed to `OPT/HTTPV-`.
The bump that brings in restactd#1825 therefore adds two passes to `main.ts`, each the full profile with
`RESTACT_CONFORMANCE_ONLY=OBJ/READ-TIER-` and its own data in `expected.ts`, and takes the first two passes' counts
again from the new run:

- Over `memoryStore()`, a full host: `OBJ/READ-TIER-IMPLIED` passes and `OBJ/READ-TIER-WRITE-REFUSED` skips.
- Over `memoryStore()` without `children`, a read-tier host that accepts the checks' seeds: `OBJ/READ-TIER-IMPLIED` and
  `OBJ/READ-TIER-WRITE-REFUSED` pass. This pass requires the first pass's features less `object-data-access`,
  `object-cas`, `object-remove` and `object-delete`.

`OBJ/READ-TIER-GET` is expected to skip on both, since it declares its property through `…:verb/props`, which the core
does not serve. None of the three may join an expected-red list.

Amendment line, 2026-12-05 (#463, #312): built instead, `OBJ/READ-TIER-GET` only, in the second pass of the existing
run, where it skips until #186 serves a verb's `/props`; ADR 0008 has the pass.

Amendment line, 2026-12-22 (#699, restact/restact#326): `GET …:verb/meta`, and with it the deploy answer and the code
`PUT` answer, carries `grants`, the flag names of the gated capabilities the verb is granted, `compose` before
`object`. It is derived from the `capabilities.interfaces` of the same `effectiveGrants` answer that `imports` lists, so
the two agree, and it is always sent, `[]` included. Discovery and `list_verbs` entries have no `grants` member, and
the stored `declarations.grants` deny record is not shown. The draft's optional `sourceMediaType` and `limits` members
of `meta` are not sent.
