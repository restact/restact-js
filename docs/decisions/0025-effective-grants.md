# 0025. Effective grants

Status: Proposed, 2026-11-24, for #245. Rulings 1 to 6: Nathan, 2026-11-24 (#245). Open question 1 holds the
redirect part of ruling 2.

## Context

A verb in a source-only language runs in the server's shared runtime, whose imports do not describe it, so the
server's record of the verb is its capability manifest. The server MUST enforce that grant at the host boundary
(l.1045-1051) and MUST reflect it faithfully in discovery (l.1059-1062). A script's `interfaces` are "the interfaces
the server implements that the verb's record does not withhold, less any whose feature token the server does not
advertise" (l.2068-2071).

On main at 67d074b the core decides what discovery lists and what a run is given in different places:

- `interfacesOf` (`verbs.ts`) lists `compose` while `composition` is advertised and the record does not withhold it,
  `object` likewise with `object-data-access`, and `request` and `response` for an HTTP verb while
  `verb-http-handler` is advertised. It treats a record with an `imports` array as a component.
- `createCore` (`core.ts`) advertises `object-data-access`, `object-self-path`, `object-cas` and `object-remove` for
  a writable ObjectStore with `children` when the runner has `asyncImports` or both stores are `sync`, and
  `composition` when the runner has `asyncImports` and `preempts`.
- `objectImport` (`objectImport.ts`) gives every frame `path`, gives it the seven store-reaching functions whenever
  `runner.asyncImports === true || objects.sync === true`, and gives `shape` and `shapeAt` only where
  `object-data-access` is advertised.
- `composeImport` (`invoke.ts`) gives a frame a synchronous compose import where `composition` is not advertised. It
  answers `403` for a withheld grant or an undeclared target and `501` for a declared edge (ADR 0010 section 6).
- `runVerb` (`invoke.ts`) gives a script `request` and `response` from `httpFrame` (`frame.ts`) whatever its record
  says, and judges a component by `lang`, where discovery judges it by `imports`.
- `entryOf` (`verbs.ts`) shows a stored `httpVerb` member as stored. The frame reads it through `httpDecl`, which
  turns an unknown redirect grant into `none`.

The two answers differ in these configurations. Ruling 3 holds the first.

| Configuration | Discovery | The run |
| --- | --- | --- |
| A read-only ObjectStore | no `object` | `path`; the seven on the pool or a `sync` store, each write answering `unsupported-feature` |
| A writable ObjectStore without `children` | no `object` | `path`, and the seven where the runner or store allows, all working |
| In process: a writable `sync` ObjectStore beside an async VerbStore | no `object` | `path` and the seven, all working |
| In process: a writable async ObjectStore | no `object` | `path` |
| In process, any store | no `compose` | a compose import that answers `403` or `501` |
| A stored `httpVerb` that is malformed or holds an unknown `redirects` | the stored value | the parse: no names, no types, grant `none` |
| A stored `httpVerb` with a `verify` member | the verb, `verify` included | the verb runs unverified, though restact-js does not advertise `webhook-verification` (H l.231-237) |
| A record whose `lang` and `imports` disagree | judged by `imports` | judged by `lang` |

#245 also asks for an operator ceiling. A host that wants no verb to compose, or none to reach objects, has no option
for it.

Line numbers are to the drafts at stackumi/restact 7dc219b: `l.` for the core draft, `O l.` for the Objects draft and
`H l.` for the HTTP Verbs draft. A verb's source, a request and a stored value are untrusted, a record in a shared
store included. Host code and its options are trusted.

Rulings (Nathan, 2026-11-24, #245):

1. One `effectiveGrants()` computes a verb's effective grants from the host's ceiling, the verb's record and what the
   runner and stores can do. Discovery, verb metadata and import binding all read its one result.
2. The ceiling is a static option, `createCore({ grants })`, built now. It covers every grant kind the core records:
   `compose`, `object` and the HTTP redirect grant at least. A per-principal callback is out of scope.
3. Held exception: on a read-only ObjectStore the object reads stay bound and discovery does not list the interface,
   until stackumi/restact#198 decides whether the draft gains a read-only tier.
4. Every other disagreement goes the draft's way: an interface whose feature token is not advertised is not granted,
   and its imports are not supplied.
5. Refusals, and the caller and property authorization of every granted call, stay as they are.
6. Nothing is published, so the rule applies with no compatibility gate and no migration shim.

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

Discovery lists no `composition` token, and no script's `interfaces` holds `rest-act:plugin/compose`. `calls` is `400`
naming `calls`, `requires=composition` is `501`, a script's compose call is `501` `unsupported-feature`, and a
component that imports `compose` is `403` `disallowed-import` at upload.

### 1. The `grants` option

1. `grants` is absent or a plain object, one whose prototype is `Object.prototype` or `null`. `undefined` is absent.
   Any other value is a `TypeError`, "createCore: grants must be a plain object": `null`, an array, a string, a
   boolean, a `Map` and a class instance among them.
2. Its members are `compose` and `object`. Any other own key is a `TypeError` that names the key and the two members,
   so a misspelled kind never leaves a grant open. `redirects` is such a key until open question 1 is answered.
3. Each member is `"allow"` or `"deny"`, the values of the deploy flags (l.1066-1067). `undefined` is absent and means
   `"allow"`. Any other value, `null`, `false`, `"Deny"` and `""` among them, is a `TypeError` naming the member and
   the two values.
4. `createCore` reads each member once and keeps a frozen copy, so a getter or a Proxy cannot answer differently later.
5. Absent, `{}` and every member `"allow"` build the same core, and discovery is byte for byte the same.
6. The ceiling only withholds. `"allow"` leaves the kind to the runner and the stores.

These rules follow ADR 0019's for `trustedVerbs`: one spelling, `undefined` as absent, and a `TypeError` at
construction for anything else. The draft leaves the set of permitted interfaces and the policy for granting them to
the implementation (l.1229-1232). `httpVerbs` stays the ceiling for `request`, `response` and the request-header
names (ADR 0011 section 2), and `grants` does not repeat it.

### 2. What the host can grant

`createCore` calls `hostGrants` once, from the ceiling, the runner and the stores:

- compose is `denied` when the ceiling says `deny`, else `full` when `runner.asyncImports === true` and
  `runner.preempts === true` (ADR 0010 section 7), else `unadvertised`.
- object is `denied` when the ceiling says `deny`, else `read-only` when the ObjectStore is not writable, else `full`
  when the store has `children` and either the runner has `asyncImports` or both stores are `sync` (ADR 0014), else
  `unadvertised`.
- `objectStoreCalls` is `runner.asyncImports === true || objects.sync === true`: whether the seven store-reaching
  object functions can be given at all (ADR 0013 section 2).
- `http` is whether `httpVerbs` is set.

The features list reads this answer. `composition` is advertised exactly when compose is `full`, and the four object
tokens exactly when object is `full`. A denied kind drops its tokens, so `requires` refuses a verb that needs one
(l.338-341), `calls` is unrecognized where `composition` is not advertised (ADR 0010 section 7), and a token never
says more than a binding gives.

### 3. `effectiveGrants`

`packages/core/src/grants.ts` holds `checkGrants`, `hostGrants`, `effectiveGrants` and the withheld predicate, which
moves there from `frame.ts`. The signatures, illustrative:

```ts
type Ceiling = Readonly<{ compose: "allow" | "deny"; object: "allow" | "deny" }>;

type HostGrants = Readonly<{
  ceiling: Ceiling;
  compose: "full" | "unadvertised" | "denied";
  object: "full" | "read-only" | "unadvertised" | "denied";
  objectStoreCalls: boolean;
  http: boolean;
}>;

type EffectiveGrants = Readonly<{
  compose: "full" | "stub" | "none";
  object: "full" | "partial" | "none";
  request: "full" | "trap" | "none";
  response: "full" | "trap" | "none";
  withheld: Readonly<{ compose: boolean; object: boolean }>; // the record's own `grants`
  httpVerb?: Readonly<{ requestHeaders: string[]; produces: string[]; redirects: Grant }>;
  interfaces: readonly string[]; // sorted
}>;

function checkGrants(raw: unknown): Ceiling; // throws TypeError
function hostGrants(o: {
  ceiling: Ceiling;
  runner: Pick<VerbRunner, "asyncImports" | "preempts">;
  objects: { writable: boolean; children: boolean; sync: boolean };
  verbs: { sync: boolean };
  http: boolean;
}): HostGrants;
function effectiveGrants(rec: Pick<VerbHeader, "declarations">, host: HostGrants): EffectiveGrants;
```

`effectiveGrants` is pure: it reads no store, no request and no clock. It takes the declarations alone, since discovery
reads headers, which carry no `lang`. A record is a component when its `declarations.imports` is an array, the test
discovery uses on main.

A binding says what a frame is given for one interface:

- `full`: the core's functions; for object, all ten of ADR 0013 and ADR 0014.
- `partial`: object only. `path`, the seven when `objectStoreCalls`, never `shape` or `shapeAt`: ADR 0013 section
  2's set.
- `stub`: compose only. ADR 0010 section 6's synchronous import, which runs no child.
- `trap`: `request` and `response` of a script that is not an HTTP verb. Any call ends the frame `trap`
  (H l.303-314).
- `none`: nothing supplied. The runner's stand-in answers `unsupported-feature`: a function with a result type returns
  it to the verb, and any other ends the invocation `501`.

Where `withheld` names a kind whose binding is not `none`, the builder refuses as it does on main: every compose call
is `403` `forbidden` before the edge check (ADR 0010 section 7); `path`, `get` and `getAt` return none, `shapeAt` the
empty shape, and every write is `forbidden` (ADR 0013 section 1, O l.502-506, O l.775).

For a script:

| Interface | Binding |
| --- | --- |
| compose | `full` when the host's compose is `full`; else `none` |
| object | `full` when the host's object is `full`; `partial` when it is `read-only` (held exception); else `none` |
| request, response | `none` without `http`; `full` for an HTTP verb; `trap` for any other verb |

Its `interfaces` are `rest-act:plugin/host`; compose and object where the binding is `full` and the record does not
withhold them; and `request` and `response` where they are `full`; sorted. A `partial` object is never listed
(ruling 3).

For a component, the record's `imports` decide which interfaces are supplied at all (ADR 0015 section 4 step 6):

| Interface | Binding |
| --- | --- |
| compose | `none` when not imported or the host's compose is `denied`; `full` when it is `full`; else `stub` |
| object | `none` when not imported or the host's object is `denied`; `full` when it is `full`; else `partial` |
| request, response | `full` for an HTTP verb on a host with `http` whose record imports it; else `none` |

A component's `interfaces` stay its record's `imports` (ADR 0015 section 7), pending open question 2.

`httpVerb` is present for an HTTP verb and is `httpDecl`'s parse: the declared names lowercased and the media types,
strings only, in stored order, and a redirect grant that is `none` unless the stored value is one of the three. For a
record this core wrote, it equals the stored member byte for byte.

### 4. Callers

- `createCore` (`core.ts`) calls `checkGrants(opts.grants)` and `hostGrants(...)`, builds the object and composition
  tokens from the answer, and keeps it on `VerbsCtx` as `grants`.
- `entryOf` (`verbs.ts`) takes `interfaces` and `httpVerb` from `effectiveGrants(h, ctx.grants)`. Every descriptor
  goes through it: `verbEntries` (discovery, and the MCP facet's listing) and `metaOf` (`GET …:verb/meta`, the deploy
  answer and the code `PUT` answer). `interfacesOf` is removed.
- `validated` (`verbs.ts`) refuses a component import that the ceiling denies (section 6).
- `runVerb` (`invoke.ts`) calls `effectiveGrants(rec, ctx.grants)` once per frame and builds the runner's `imports`
  from it, leaving out each `none`, for a script and a component alike. Its `has(...)` test is removed.
- `composeImport` (`invoke.ts`) takes its binding and `withheld.compose` in place of reading
  `ctx.features.includes("composition")` and `composeWithheld(rec)`.
- `objectImport` (`objectImport.ts`) takes its binding and `withheld.object` in place of `objectWithheld(rec)`, the
  `asyncImports || sync` test and `ctx.features.includes("object-data-access")`. Under `none` it supplies no
  function, and its `commit`, `stop` and `lostAnswer` have nothing to do.
- `httpFrame` (`frame.ts`) takes the `request` and `response` bindings and the grant from `httpVerb` in place of
  reading `ctx.http` and `httpDecl(rec).grant` itself.
- `listedTo` (`frame.ts`) and `runVerb` apply the stored-record rules of section 7.

### 5. A deploy and the ceiling

A deploy cannot ask for more than the ceiling allows, so the core neither refuses nor clamps. The `compose` and
`object` flags only withhold: `allow`, the default, stores nothing, and `deny` withholds an otherwise granted import
(l.1059-1060, l.1066-1067). On a host whose ceiling denies compose, `compose=allow` deploys, and the verb gets no
compose because the host grants none, which discovery shows by the missing token and the missing interface
(l.2068-2071). `compose=deny` is stored there as anywhere, so a host over the same store without the ceiling still
withholds what the deployer withheld. The `object` flag works the same way.

The ceiling is read from the host for every decision and is never written into a record.

### 6. Components

At upload, a component that imports `rest-act:plugin/compose` or `rest-act:plugin/object` on a host whose ceiling
denies that kind is `403` `disallowed-import`, "import <name> is not allowed", naming the import as declared: the
server does not permit it (l.1224-1226, O l.666-671). The check is part of ADR 0015 section 3 step 4.1, before the
store read, on `POST /v1/modules` and `PUT …:verb/code` alike, and nothing is stored.

At run, a component record that imports a denied kind, which only another host or a write around the deploy can hold,
gets `none` for it: the driver's stand-in refuses every call (ADR 0015 section 4 step 6), as if the component did not
import it.

Where the kind is not denied, a component keeps ADR 0015's behaviour, `stub` and `partial` included where a token is
not advertised. The draft lets a server accept such a component, and a call through the import then behaves as the
feature's own section says (l.1226-1228).

### 7. Stored records

A record may come from another host or from a write around the deploy. Every rule fails closed.

- `grants` absent withholds nothing. A value that is not a plain object withholds compose and object. An own
  `compose` or `object` member with any value, `"allow"` included, withholds that kind (ADR 0010 section 7, ADR 0013
  section 1). A member naming a kind the core does not implement, such as `event`, changes nothing, since no such
  interface is supplied.
- The ceiling and what the runner and stores can do come from this host, never from the record. A record written
  under a wider ceiling gains nothing here.
- `httpVerb`: discovery and `meta` show the parse of section 3, so a descriptor says what the frame enforces.
- A stored `httpVerb` object with a `verify` member marks a verify-gated verb. restact-js does not advertise
  `webhook-verification`, so `listedTo` leaves the verb out of discovery and out of `shape`'s `verbs`, and `runVerb`
  answers every entry `501` `unsupported-feature` naming `webhook-verification`, after authority and before the verb
  runs, as it answers an HTTP verb on a host without `verb-http-handler` (H l.231-237).
- A record whose `lang` and `imports` disagree, an `application/wasm` record without an `imports` array or a script
  with one, is malformed. `runVerb` answers `500` `internal` after authority and runs nothing, as ADR 0015 treats a
  malformed `artifactHashes`. This core writes neither.
- A stored `interfaces` or `world` member is dropped, as on main.

### 8. Parity

`P` is the Node pool (`createPool`: `asyncImports`, `preempts`, `httpFrames`). `I` is in process (`createRunner`:
`httpFrames` only, built with `trustedVerbs: true`). An ObjectStore is writable (`W`) or read-only (`R`), `sync`
(`s`) or async (`a`), and has `children` (`c`) or not. "Unsupported" is the runner's stand-in, `501`
`unsupported-feature`. The last column gives the answer on main at 67d074b where it differs.

Compose, for a script:

| Row | Runner | Ceiling | Record | Listed | A compose call | On main at 67d074b |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | P | allow | allow | yes | runs the child | same |
| A2 | P | allow | deny | no | `403` `forbidden` | same |
| A3 | P | deny | either | no | unsupported | no ceiling |
| A4 | I | allow | allow | no | unsupported | `403` `not-declared`; `501` from the core for a declared edge |
| A5 | I | allow | deny | no | unsupported | `403` `forbidden` |
| A6 | I | deny | either | no | unsupported | no ceiling |

Object, for a script. "The seven" are `get`, `getAt`, `set`, `setAt`, `setAtIf`, `remove` and `removeAt`.

| Row | Runner | ObjectStore | VerbStore | Ceiling | Record | Listed | Functions given | On main at 67d074b |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | P | W, c, s or a | any | allow | allow | yes | all ten | same |
| B2 | P | W, c | any | allow | deny | no | all ten, withheld | same |
| B3 | I | W, c, s | s | allow | allow | yes | all ten | same |
| B4 | I | W, c, s | s | allow | deny | no | all ten, withheld | same |
| B5 | I | W, s | a | allow | either | no | none | `path` and the seven, working |
| B6 | I | W, a | any | allow | either | no | none | `path` |
| B7 | P | W, no `children` | any | allow | either | no | none | `path` and the seven, working |
| B8 | I | W, s, no `children` | s | allow | either | no | none | `path` and the seven, working |
| B9 | P | R | any | allow | allow | no | HELD: `path`, `get`, `getAt`; writes `unsupported-feature` | same (held, restact#198) |
| B10 | I | R, s | any | allow | allow | no | HELD: as B9 | same (held) |
| B11 | I | R, a | any | allow | allow | no | HELD: `path` | same (held) |
| B12 | P or I | R | any | allow | deny | no | HELD, withheld: `path` and reads none, writes `forbidden` | same (held) |
| B13 | P or I | any | any | deny | either | no | none | no ceiling |

Request and response, for a script:

| Row | `httpVerbs` | Verb | Listed | A call | On main at 67d074b |
| --- | --- | --- | --- | --- | --- |
| C1 | set | HTTP verb | both | the frame's | same |
| C2 | set | not an HTTP verb | neither | ends the frame `500` `trap` | same |
| C3 | absent | not an HTTP verb | neither | unsupported | the same code, from the core, with another detail |
| C4 | absent | HTTP verb from another host | the verb is not listed | never runs: `501` naming `verb-http-handler` | same |
| C5 | set | HTTP verb with `verify` | the verb is not listed | never runs: `501` naming `webhook-verification` | listed, and runs unverified |
| C6 | set | HTTP verb with an unknown `redirects` | both; `httpVerb.redirects` is `none` | grant `none` | discovery shows the stored value |

Components:

| Row | Case | Listed | Given | On main at 67d074b |
| --- | --- | --- | --- | --- |
| D1 | upload importing compose or object under a ceiling that denies it | refused `403` `disallowed-import` | nothing stored | no ceiling |
| D2 | a stored record importing a denied kind | its imports (open question 2) | `none` for that kind | no ceiling |
| D3 | importing compose, `I`, ceiling allows | its imports | `stub` | same |
| D4 | importing compose, deployed with `compose=deny` | its imports (open question 2) | `403` `forbidden` | same |
| D5 | `application/wasm` without `imports`, or a script with them | judged by `imports` | never runs: `500` `internal` | runs, judged by `lang` |

Rows A4, A5, B5 to B8, C5, C6 and D5 change what a run is given or what discovery shows; C3 changes only a detail.
The held rows B9 to B12 keep their behaviour and depart from the draft until stackumi/restact#198 is answered: the
frame is given `get` and `getAt`, functions of the Objects extension, while the core does not advertise
`object-data-access`, which l.388-390 and l.2068-2071 do not allow.

## Approaches

- The ceiling as part of what the host can grant (chosen). A denied kind drops its tokens, so l.2068-2071 applies as
  written, `requires` refuses a verb that needs the kind, and a component that imports it is refused at upload.
- The ceiling as a withholding added to every record, with the tokens kept. Every verb would list no compose while the
  server advertises `composition`, and `requires=composition` would deploy and run on a server where no verb may
  compose, which l.338-341 forbids.
- A refusal of a deploy above the ceiling. A `compose` or `object` flag cannot ask above it, since it only withholds
  (l.1059-1060), and refusing `allow` would refuse the default.
- A silent clamp. There is nothing to clamp for `compose` and `object`. For `redirects` it would hide the declared
  grant (l.1061-1062, H l.758-763); see open question 1.
- A ceiling that defaults to `deny`. Every host, example and the conformance harness would need the option, and the
  draft grants a script what the server implements unless its record withholds it (l.2068-2071).
- Unknown keys ignored. A misspelled kind would leave the grant open without a word.
- The withheld refusals (none, `forbidden`) for an interface whose token is not advertised, in place of `none`. They are
  the Objects draft's answers for a server that implements the capability and withholds it from one verb (O l.506,
  O l.775), and they would give the frame functions of the extension without its token (l.388-390).
- The in-process compose import kept as ADR 0010 section 6 has it, for `OPT/JS-COMPOSE-DENY`. Ruling 4 removes it, and
  §Composition binds a server that permits composition (l.1401-1406); see Consequences.
- `path` kept on every frame. Ruling 4 removes it where object is not granted. The Objects draft's `path` rule binds a
  server that advertises its token (O l.127-134), and l.388-390 asks for the token wherever the function is offered.
- `object` listed on a read-only store, the first direction on #245. l.2068-2071 leaves out an interface whose token is
  not advertised, and stackumi/restact#198 asks whether a read-only tier should exist.
- `effectiveGrants` reading the options on every call. `hostGrants` at construction makes the tokens and the bindings
  one value, and a verb's grant cannot change while a request is served.
- `lang` as an input of `effectiveGrants`. Discovery reads headers, which carry no `lang`. Adding it would change the
  VerbStore interface for records this core never writes, and section 7 refuses those instead.

## Threat model

| Attacker controls | Gains | Why it stays within the caller's authority |
| --- | --- | --- |
| a verb's code | the functions its bindings give | each given function decides for the frame's principal as on main (ruling 5); a `none` one is the runner's refusal and reaches no store; a withheld one refuses before any store read; the held reads use the caller's read authority, and the held writes refuse |
| a verb, as deployer | `compose=deny`, `object=deny`, `http`, `redirects`, `calls` | the flags only withhold; the ceiling and the tokens are the operator's and are never read from a deploy; a component import the ceiling denies is refused before any store call |
| a stored record | any `grants`, `httpVerb`, `imports` or `lang` | the ceiling and the runner's and stores' abilities come from the host; a malformed `grants`, or any stored value for a known kind, withholds; a descriptor shows what the frame enforces; a verify-gated or mismatched record never runs |
| a request | nothing new | `effectiveGrants` reads no request |
| an object value | nothing new | `effectiveGrants` reads no object |

## Runtimes

The option is data, and `hostGrants` reads only the runner's and the stores' flags, so the rule is the same on every
runtime.

- Node pool: compose and object are `full` on every shipped writable store with `children`: `memoryStore`, and the SQL
  store over SQLite, Postgres or D1.
- In process on Node, Deno, Bun and workerd (`createRunner`): compose is `none`. Object is `full` on `memoryStore` and
  on the SQL store over SQLite, whose stores are both `sync`, and `none` over Postgres or D1, where a frame is given
  no `path` (row B6).
- A Dynamic Workers driver (#16) or a preempting Deno or Bun driver (#263): `hostGrants` reads its `asyncImports` and
  `preempts` as for any runner.

No dependency is added.

## Consequences

- The rows named in section 8 change; every other row answers as on main.
- A host that denies a kind loses its tokens, and a verb that `requires` one is `501` at deploy and at invoke.
- `effectiveGrants` costs one pure call per discovery entry and per frame.
- Tests that pin the answers of main change: `composeDeploy.test.ts` ("403 not-declared in process"),
  `objectRead.test.ts` ("an async store in process", `path` alone), and any test of a writable store without
  `children` that expects the seven.
- `OPT/JS-COMPOSE-DENY` in restactd's suite is gated on `source-languages` alone. CI runs the suite on the pool, where
  compose is `full` and the check passes as before. A host that runs the suite in process gets `501` there. A
  stackumi/restactd issue should ask to gate the check on `composition` as well, since §Composition binds a server
  that permits composition (l.1401-1406).
- The held exception stays a known departure from l.388-390 and l.2068-2071, pinned by one marked test.
- Records amended by this one, each with an "Amended by ADR 0025" line: ADR 0010 sections 6 and 7 (the in-process
  compose import; the `interfaces` rule and the ceiling); ADR 0011 sections 3 and 10 (the descriptor is the parse;
  verify-gated records); ADR 0013 sections 1 and 2 (`path` and the seven only under `full` or `partial`); ADR 0014's
  Consequences (a store without `children`); ADR 0015 section 3 step 4.1 and section 4 step 6 (the ceiling at upload;
  bindings from `effectiveGrants`).
- Docs that change with the code:
  - `packages/core/README.md`: a "Grant ceiling" section after "Trusted verbs"; "Deploy parameters" (the flags only
    withhold); "WebAssembly components" (the upload refusal and `none` at run); "The object import" (given only where
    the tokens are advertised, with the read-only store held, in place of "elsewhere only `path` is") and its tokens
    paragraph; "Composition" (in process a compose call is the runner's `501`; the `interfaces` rule); "HTTP verbs"
    (the descriptor, and verify-gated records).
  - `README.md`, "What is not there yet": the in-process object line.
  - `docs/decisions/README.md`: this record's row.
  - `docs/getting-started.md` needs no change: its outputs come from `memoryStore`, whose stores are both `sync`.

## Open questions

1. The redirect ceiling (ruling 2). H§http-location says "There is no server-wide switch for redirects; the operator's
   control is the list of origins" (H l.560-563, and the rule table at H l.739), and ADR 0011 section 2 records the
   same. A server that serves the reference profile MUST accept `redirects` as `none`, `same-origin` or
   `listed-origins` (H l.333-349), and the descriptor MUST show the grant (H l.758-763, l.1061-1062). A ceiling that
   refuses such a deploy breaks the first, and one that clamps it breaks the second. This record builds no
   `redirects` member.
   - (a) Leave `redirects` out of the ceiling. `httpVerbs.redirectOrigins` stays the operator's control: with the
     default empty list, `listed-origins` admits what `same-origin` admits, and no verb can send a browser off the
     server's origin.
   - (b) Change H§http-location first, letting a server bound the redirect grant a deployment may declare, refuse a
     deployment above the bound with `400` `invalid-input` naming `redirects`, and show the bound in
     `service.httpVerbs`. Then add `grants.redirects`.
   - Recommendation: (a). Take (b) only if an operator must forbid same-origin redirects, the case a shared origin
     raises (ADR 0011's threat model), and as a stackumi/restact issue before any code.
2. A component's `interfaces` when its record or the ceiling withholds an import. They stay its `imports` (ADR 0015
   section 7; rows D2 and D4), so a withheld `compose` is listed while every call is refused. l.2060 calls
   `interfaces` "the imported capability interface ids", and l.1061-1062 asks for the grant to be reflected faithfully.
   - (a) Keep the imports.
   - (b) List the imports less the withheld and denied kinds, from `effectiveGrants`, amending ADR 0015 section 7.
   - Recommendation: (b), with a stackumi/restact issue asking l.2060 to say so for a component.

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
- Throws a `TypeError` naming the member and the two values for `"Deny"`, `""`, `null`, `false`, `true`, `1` and
  `["deny"]`, under `compose` and under `object`.
- A getter member is read once, and later requests see the value it gave then.

Tokens, in `discovery.test.ts`: with `{ compose: "deny" }` on the pool, `composition` is absent, `calls` is `400`
naming `calls` and `requires=composition` is `501`. With `{ object: "deny" }` on `memoryStore`, the four object
tokens are absent, the data-plane tokens stay, and `requires=object-data-access` is `501`.

Parity, in a new `grantsParity.test.ts`, table-driven from section 8, comparing the discovery answer with what a run
is given:

1. Every combination, with a capturing runner. A stub runner flagged as `P` or `I` records, for each call, the function
   names under each interface of `imports`. The combinations are the runner; the ObjectStore (`W, c, s`; `W, c, a`;
   `W, s` without `children`; `R, s`; `R, a`); the VerbStore (`s`, `a`); the ceiling for compose and for object; the
   record's two flags; and `httpVerbs` absent, or set with an HTTP verb or another verb. For each, the discovery
   entry, the `meta` body and the deploy answer carry the same `interfaces` and `httpVerb`; the recorded functions
   equal the row's; and every listed interface is given all its functions and is not withheld.
2. The shipped runners, `createPool()` and `createRunner()`, for rows A1 to A6, B1 to B13 and C1 to C6. Each function
   of the row's interface is probed by a verb that calls it alone, over a seeded object `/p` holding
   `{ "k": "v" }` that the caller may read. The outcome is classed as working (the function's own answer), withheld
   (none, the empty shape, `403` `forbidden`), unsupported (`501` `unsupported-feature`, caught by the verb for a
   function with a result type) or trap (`500` `trap`). Listed holds exactly when every function of the interface
   works, except in the held rows.
3. The held rows B9 to B12 are one entry, `HELD_READ_ONLY`, citing stackumi/restact#198. Its expectation (not listed,
   reads working) is written once, so the spec's answer flips it in one place.

Deploy and the ceiling: on a compose-denied pool, `compose=allow` is `201`, stores no `grants` and lists no compose,
and `compose=deny` stores its `grants`. A core over the same store without the ceiling then lists compose for the first
verb only. The same holds for `object`.

Components, in `wasmDeploy.test.ts` and `wasmInvoke.test.ts`: under a denying ceiling, a component importing compose,
and one importing object, is `403` `disallowed-import` naming the import on `POST /v1/modules` and on
`PUT …:verb/code`, and nothing is stored. A record written to the store importing a denied kind runs, and a call
through that import gets the driver's `unsupported-feature`. Rows D3 and D4 keep their answers.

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
