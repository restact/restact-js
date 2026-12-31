# 0041. Verb input and output schemas

[Decision records](README.md) · [Verb schemas](../../packages/core/README.md#verb-schemas)

Status: Accepted, 2026-12-06, for #545. Nathan Byrd ruled Q1 to Q5 under "Rulings" as recommended. Amended 2026-12-12,
per restact/restact#282 (which closed restact/restact#265), for #580: the approved draft settles Q1, and sections 2 to 5
follow its rules. Amended 2026-12-14, per restact/restact#284: section 3's identifier rule does not count the member names
of `dependentRequired`.

References: #545 and #580. "§x" is a section of draft-byrd-restact-protocol-00 at restact/restact ca5e19d: §deployment
"Unrecognized parameters" (l.1130), "Description" (l.1157) and "Input and output schemas (OPTIONAL, feature
`verb-schemas`)" (l.1170-1251); §representations "Native representation" (l.915); §verb-properties (l.823);
§discovery (l.2285). "M l." is draft-byrd-restact-mcp-00: "Tools" (l.137-155) and "Security Considerations"
(l.208-221). The `verb-schemas` row of `registries/feature-tokens.md`. JSON Schema draft 2020-12 Core and Validation;
RFC 3986 section 3.5, RFC 6901, RFC 7493, RFC 8259. restactd's ADR-0137 is a reference for comparison, not a source of requirements.

## Context

§deployment lets a deployment declare an input schema and an output schema: JSON Schema 2020-12 documents describing
the verb's input when it is a JSON document and its invocation response when that is one. They are documentation. A
server validates no invocation and no response against them, and a verb still treats its input as untrusted. A server
that advertises `verb-schemas`:

- accepts them as the `input_schema` and `output_schema` query parameters of `POST /act/modules`, each the schema's
  JSON text, an empty value declaring none;
- refuses the deployment with `400` `invalid-input`, deploying nothing, when a value is not JSON, repeats a member
  name within an object, holds an unpaired surrogate or holds a number outside binary64 (the I-JSON rules of RFC 7493);
  is neither an object nor a boolean at a schema position; carries `$schema` other than at its root, or with a value
  other than `https://json-schema.org/draft/2020-12/schema`; carries `$id`, `$anchor`, `$dynamicAnchor`, `$dynamicRef`
  or `$vocabulary`; carries `definitions`, `dependencies`, `additionalItems`, `id`, `$recursiveAnchor` or
  `$recursiveRef`, which earlier drafts define; has a member that is neither a schema keyword nor a data keyword and
  holds, at any depth within objects and arrays, an object with a member named `$id`, `$anchor` or `$dynamicAnchor` (the
  identifier rule); or carries a `$ref` that is not `#` or `#/` followed by RFC 3986 fragment characters with no `%2F`,
  or whose percent-decoded JSON Pointer does not resolve within the document to a schema position;
- MUST NOT refuse under its own size or nesting bound, under a limit on the request target, or for a noncharacter or
  U+0000 a deployment whose request target is at most 8000 bytes when each schema value is at most 4096 bytes as sent
  (percent-encoded) and nests at most 32 levels, the root counted as level 1 (the floor of section 5);
- SHOULD refuse a schema invalid against the 2020-12 meta-schema, MAY bound a schema's size and nesting depth
  (refusing, never altering), and MAY refuse a cycle of `$ref` references that never applies another keyword to a
  different instance location;
- reflects each declared schema as `inputSchema` or `outputSchema` in the verb's discovery entry and `meta`, the same
  JSON value as I-JSON reads it (member order and number spelling aside), and omits a member not declared;
- keeps both across a replacement of the code alone, while a deployment through the profile re-declares them.

A server that does not implement the parameters refuses them as unrecognized (l.1130). Schemas are disclosed wherever
discovery is, and a client that presents one to a model attributes it to the deployer and treats it, every `title`
and `description` inside it included, as untrusted input. No MUST in the paragraph depends on anything only restactd
has: the OpenAPI and bridge parts of restactd's ADR-0137 are restactd's own.

What restact-js has, which bounds the design:

- `serveModules` in `packages/core/src/verbs.ts` recognizes the names in `PARAMS`, refuses an unknown or repeated
  name `400` naming it, and refuses a recognized value whose percent-encoded bytes are not UTF-8. Values are read with
  `URLSearchParams`, so a raw `+` reads as a space.
- `description` is a member of the record's `declarations`. `entryOf` passes every stored declaration member it does
  not compute through to the descriptor, and discovery, `meta`, the deploy answer and the MCP `list_verbs` tool share
  that builder. `replaced` in `verbRecord.ts` keeps `declarations` on a code-only write, a policy write and a repin.
- `memoryStore()` clones records on every write and read. `@restact/store-sql` keeps `declarations` as JSON text in a
  `TEXT` column, written with `JSON.stringify` and read with `JSON.parse`.
- `json.ts` holds the core's JSON reader, `parseJson`: nesting at most 64 (`tooDeep`, a scan of the text with no
  recursion), no member name repeated in one object, finite numbers, integers within ±(2^53−1) unless its `anyInteger` option lifts that bound, no lone
  surrogate. The data plane reads object values with it (§representations), and `toToolResult` in `mcpResult.ts` re-reads every JSON
  tool result with it to build `structuredContent`; `list_verbs` passes `anyInteger`, so a schema with an integer beyond
  ±(2^53−1) stays structured, and `invoke_verb` output keeps the data plane's bound.
- A discovery entry holds a declaration four containers deep: the document, `verbs`, the entry, and `verb`.
- ADR 0009 section 6 lists `verb-schemas` as not advertised, and five tests use it as their example of a token the core
  does not advertise.

A verb, an object value and a request are untrusted. A schema is text a deployer writes, and it reaches every caller
who may see the verb and, through `list_verbs`, every model behind an MCP client. Host code and the stores are trusted.

## Decision

### 1. Where the check lives

A pure module, `packages/core/src/verbSchema.ts`, reads one parameter value and either returns the schema as a JSON
value or names the offending node and the rule it breaks. It does no I/O, reads no stored state and keeps no state
between calls. `serveModules` calls it for `input_schema` and then `output_schema`, right after `description` and
before `requires`. A schema refusal therefore comes after the route, kind, limit, `exec`, `produces`, HTTP and webhook
refusals and before every `501`. Both names join `PARAMS`. The check is protocol logic, so it lives in the core and
the Hono and Express adapters do not change.

The check reads the request alone. It runs before the write's authority decision, as every other parameter check
does, and a refusal tells the caller nothing about stored state.

The module's surface, illustrative only:

```ts
// Illustrative sketch of the interface, not implementation code.
export const MAX_SCHEMA_BYTES = 8192;
export const MAX_SCHEMA_DEPTH = 60;
export function readVerbSchema(
  text: string,
): { ok: true; value: Json } | { ok: false; at: string; reason: string }; // at: the JSON Pointer of the offending node, "" for the document
```

### 2. Reading the value

An absent or empty value declares none. Otherwise these steps run in order, and the first that fails refuses the
deployment:

1. Size. The value's UTF-8 encoding is at most `MAX_SCHEMA_BYTES` (8192 bytes). This runs before any parse.
2. Depth. At most `MAX_SCHEMA_DEPTH` (60) nested objects and arrays, the root counted (`{}` is depth 1), the values
   under data and unknown keywords included. `tooDeep` measures it over the text, with its limit as a parameter, so no
   parse and no recursion meets a deeper document.
3. JSON. The value parses with `parseJson(text, MAX_SCHEMA_DEPTH, { anyInteger: true })`: JSON text (RFC 8259), no
   member name repeated within one object, every number finite (a number outside binary64 reads as `Infinity` and is
   refused), no lone surrogate in a string or a member name. A schema is read as I-JSON, where a number is its nearest
   binary64, so an integer beyond ±(2^53−1) is accepted and `9007199254740993` is stored and reflected as
   `9007199254740992`. `anyInteger` lifts the integer bound alone: the data plane's reader keeps it, and so does every
   other caller of `parseJson` except the read of the `list_verbs` result. The reader builds the value from own members only, so a `__proto__` member is data and
   never reaches a prototype.
4. Shape. The value is a JSON object, `true` or `false`.
5. The profile walk (section 3).

Steps 1 and 2 are the bounds §deployment allows. Step 3 is the I-JSON rule §deployment makes a MUST: a repeated member
name, an unpaired surrogate and a number outside binary64 are refused (Q1). §deployment also lets a server refuse a
noncharacter or U+0000, and the core does neither.

The stored value is the parsed value. What the walk checks is exactly what is stored and reflected, so the check and
the reflection never read a value differently.

### 3. The profile walk

The walk starts at the root and visits schema positions only. A schema is an object or a boolean, and a boolean has
nothing to walk. For each member of a schema object, its keyword decides what happens, looked up in a `Map`, never in
a plain object, so `constructor`, `toString` and `__proto__` are unknown keywords like any other.

Schema positions, from the 2020-12 core, applicator, unevaluated and content vocabularies:

| Form         | Keywords                                                                                                                                                | Its value                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| one schema   | `items`, `contains`, `additionalProperties`, `propertyNames`, `if`, `then`, `else`, `not`, `unevaluatedItems`, `unevaluatedProperties`, `contentSchema` | a schema                                       |
| schema map   | `$defs`, `properties`, `patternProperties`, `dependentSchemas`                                                                                          | an object whose every member value is a schema |
| schema array | `prefixItems`, `allOf`, `anyOf`, `oneOf`                                                                                                                | a non-empty array of schemas                   |

Each value in a schema position is walked as a schema. A member name inside a schema map is a name and never a
keyword: `{"properties": {"$id": {}}}` declares a property named `$id`.

Refused as a keyword of any walked schema (§deployment MUST): `$id`, `$anchor`, `$dynamicAnchor`, `$dynamicRef`,
`$vocabulary`, and `$schema` anywhere but the root. At the root, `$schema` must be the string
`https://json-schema.org/draft/2020-12/schema`, compared exactly.

Also refused as a keyword of any walked schema, whatever its value (§deployment MUST), are the six that earlier drafts
define: `definitions`, `dependencies`, `additionalItems`, `id`, `$recursiveAnchor` and `$recursiveRef`. A schema writes
`$defs` for `definitions`, `dependentSchemas` or `dependentRequired` for `dependencies`, and `items` after `prefixItems`
for `additionalItems`; `id` and the two recursive keywords have their successors refused above. The pointer in the
refusal is the keyword's location.

The identifier rule (§deployment MUST). Every member of a walked schema that is neither a schema keyword (the table
above), a data keyword, `$ref`, `$schema` nor one of the refused names is scanned: its value may not be, or hold at any
depth within objects and arrays, an object with a member named `$id`, `$anchor` or `$dynamicAnchor`, because a
consumer that collects identifiers from every object it walks would record one the deployer chose. The scan visits each
value once, without recursion, and the refusal's pointer names the identifier member itself
(`/x-meta/inner/$id`), not the keyword that holds it. A data keyword's value is never scanned, so `{"const": {"$id": 1}}`
is accepted, and a property named `$id` under `properties`, or a name in `dependentRequired`, is a name, not an
identifier. The scan still visits `dependentRequired`'s values.

`$ref` (§deployment MUST). The value is a string that is `#`, or `#/` followed by characters the `fragment` rule of
RFC 3986 section 3.5 allows: letters, digits, `-._~`, the sub-delimiters `!$&'()*+,;=`, `:`, `@`, `/`, `?` and `%`
followed by two hexadecimal digits. The rule is applied to the raw text before any decoding, so a space, a quotation
mark, `<`, `>`, `\`, `^`, a backtick, a brace, `|`, a second `#`, a bracket or a non-ASCII character is refused and a
name holding one is written percent-encoded. `%2F` in either case is refused, so a `/` inside a name is written `~1`
(or `%7E1`) and no reader splits the pointer differently before and after decoding. The fragment after `#` is then
percent-decoded as UTF-8 (`decodeURIComponent` refuses a `%` without two hexadecimal digits and bytes that are not
UTF-8), and split on `/` into RFC 6901 tokens, in which every `~` is followed by `0` or `1`. Resolution starts at the root and takes one
token at a time from a schema. A one-schema keyword moves to its value. A schema-map keyword takes the next token as a
member name. A schema-array keyword takes the next token as an index: digits only, no leading zero, below the length.
Every step reads own members only (`Object.hasOwn`), and every value it reaches must be a schema. The deployment is
refused for any other token (an unknown keyword, a data keyword, `definitions`), a missing member, an index out of
range, and a pointer that ends on a map or an array. `#` resolves to the root. Resolution never follows the `$ref` of
the schema it reaches, so no reference is expanded into its target.

`$ref` chains (§deployment MAY). A schema with a `$ref` member points at the schema its reference resolves to. The
deployment is refused when following those pointers from any such schema comes back to one already on the path,
whatever other members the schemas hold: `{"$ref": "#"}` at the root, or `$defs` entries A and B that refer to each
other, reachable or not. Each schema with a `$ref` is marked unvisited, on the path, or done, and is followed once, so
the check is linear in the number of references. A cycle that passes through any other keyword
(`{"properties": {"next": {"$ref": "#"}}}`, `{"allOf": [{"$ref": "#"}]}`) is accepted (question Q3).

The meta-schema check (§deployment SHOULD, question Q2). Every other keyword of the 2020-12 vocabularies is checked
against the type its meta-schema gives it:

| Keywords                                                                                                         | Its value must be                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `type`                                                                                                           | one of `array`, `boolean`, `integer`, `null`, `number`, `object`, `string`, or a non-empty array of distinct names from that list |
| `maxLength`, `minLength`, `maxItems`, `minItems`, `maxContains`, `minContains`, `maxProperties`, `minProperties` | an integer of at least 0 (`1.0` reads as `1`)                                                                                     |
| `maximum`, `exclusiveMaximum`, `minimum`, `exclusiveMinimum`                                                     | a number                                                                                                                          |
| `multipleOf`                                                                                                     | a number above 0                                                                                                                  |
| `pattern`, `format`, `title`, `description`, `contentEncoding`, `contentMediaType`, `$comment`                   | a string                                                                                                                          |
| `uniqueItems`, `deprecated`, `readOnly`, `writeOnly`                                                             | a boolean                                                                                                                         |
| `enum`, `examples`                                                                                               | an array                                                                                                                          |
| `required`                                                                                                       | an array of distinct strings                                                                                                      |
| `dependentRequired`                                                                                              | an object whose every member value is an array of distinct strings                                                                |
| `const`, `default`                                                                                               | any value                                                                                                                         |

The same rule refuses a one-schema keyword whose value is not a schema, a schema-map keyword whose value is not an
object or holds a member that is not a schema, and a schema-array keyword whose value is not a non-empty array of
schemas. `items` holding an array, the tuple form of earlier drafts, is refused here. `pattern` is not compiled and
`format` is not asserted.

Data keywords (`const`, `default`, `enum`, `examples`) and unknown keywords (`x-*`, `example`, `discriminator`,
`nullable`) are accepted and not walked. A value under one is data: a `$ref` or `$schema` inside it is not a keyword and
is not checked, no `$ref` may point into it, and under an unknown keyword the identifier rule above still applies.
JSON Schema 2020-12 treats an unknown keyword as an annotation, and real schemas carry them. The values under them
still meet section 2's limits.

### 4. What a refusal looks like

Every refusal in sections 2 and 3 is `400` `invalid-input` and deploys nothing, and a refused replacement leaves the
stored record as it was. The problem's `detail` names the parameter and its `errors` entry carries
`source.parameter`, as every deploy-parameter refusal does (§deployment "Unrecognized parameters"). For a walk refusal
the detail also gives the JSON Pointer of the offending node, written `(root)` when it is the document, cut to its
first 256 characters, and the rule. A repeated parameter and a value that is not UTF-8 keep their existing `400`.

| Refusal                                                                                                                                                       | Source          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| over 8192 bytes                                                                                                                                               | MAY bound size  |
| nested deeper than 60                                                                                                                                         | MAY bound depth |
| not JSON: a syntax error, a repeated name, a number outside binary64, a lone surrogate                                                                        | MUST            |
| not an object or a boolean                                                                                                                                    | MUST            |
| `$schema` below the root, or other than the 2020-12 URI                                                                                                       | MUST            |
| `$id`, `$anchor`, `$dynamicAnchor`, `$dynamicRef`, `$vocabulary`                                                                                              | MUST            |
| `definitions`, `dependencies`, `additionalItems`, `id`, `$recursiveAnchor`, `$recursiveRef`                                                                   | MUST            |
| an object with an `$id`, `$anchor` or `$dynamicAnchor` member under a member that is no schema or data keyword                                                | MUST            |
| a `$ref` that is not a string, not `#` or `#/…`, holds a character outside the fragment rule or a `%2F`, is badly escaped, or does not resolve to a subschema | MUST            |
| a cycle of `$ref` alone                                                                                                                                       | MAY, Q3         |
| a keyword value the meta-schema refuses                                                                                                                       | SHOULD, Q2      |

### 5. Bounds and cost

A schema is attacker input, so each bound is stated against what an attacker could make the server do.

- Size: 8192 bytes per schema, two schemas per deploy, measured on the decoded value. It matches restactd's bound, so a
  schema that fits there fits here, and it is a fixed constant (question Q5). It is larger than `description`'s 4096
  characters because a schema carries structure a description does not. The request URL carries both schemas,
  `description` and the route, and the runtime's own limit on a request line applies first. Node's HTTP server, which
  the Hono Node server and Express run on, refuses a request line and header block over 16 KiB by default with `431`
  (`http.maxHeaderSize`), and Cloudflare documents a 16 KB URL limit for Workers. Compact JSON percent-encodes to
  about twice its size, so on a default Node server a schema near the bound never reaches the core; a host that wants
  the full bound raises `maxHeaderSize`.
- The floor. §deployment sets what a server MUST NOT refuse: a request target of at most 8000 bytes, each schema value at
  most 4096 bytes as sent (percent-encoded), nesting of at most 32 levels, and no refusal for a noncharacter or U+0000.
  The core's bounds sit above it. The size bound of 8192 bytes is measured on the decoded value, and a value of at most
  4096 bytes as sent decodes to at most 4096 bytes. The depth bound of 60 is above 32. The core sets no limit on the
  request target, which belongs to the runtime, and Node's 16 KiB default and the Workers URL limit are both above 8000
  bytes.
- Depth: 60, not 64. Discovery and `list_verbs` hold a schema four containers deep, and `toToolResult` re-reads the
  `list_verbs` result with the core's reader, whose limit is 64. A schema 61 deep would make `list_verbs` lose its
  `structuredContent` for every caller who may see the verb, so one deployer could break the facet's structured result
  for others. `meta` and the deploy answer hold it two deep.
- Work: every step is linear in the size of the value. The byte count, the depth scan and the parse read the text
  once; the walk visits each node once; each `$ref` resolves in one step per token, and the tokens of every reference
  together are shorter than the value; the cycle check follows each referring schema once. No step expands a
  reference into its target, so a ladder of `$defs` that each refer twice to the next costs what its text costs. No
  regular expression is compiled and nothing is fetched.
- Stack: the depth bound holds before the parse, so the reader, the walk and any recursion in them stay within 60
  frames, and `JSON.stringify` of a descriptor meets at most 64 levels.
- Stored size: the parsed value is stored, and `JSON.stringify` can spell a number longer than the declared text did
  (`1e20` becomes `100000000000000000000`, 21 characters for 4). One schema's stored and reflected form is at most
  about 4.4 times the bound, under 36 KiB.

### 6. Storage

Each declared schema is a member of the record's `declarations`, `inputSchema` or `outputSchema`, holding the parsed
value, `true` and `false` included. An undeclared schema is no member, never `null` or `{}`.

Neither store changes. `memoryStore()` clones the value. `@restact/store-sql` writes it inside the `declarations` text
and reads it back with `JSON.parse`, which keeps a `__proto__` member as an own member, and `JSON.stringify` writes a
U+0000 in a string as an escape, which a Postgres `TEXT` column holds. No schema version, migration or compatibility
read is needed: no deployed record holds the members, and a record without them declares none. `verbStoreContract`
gains a case (section 13) in which every `VerbStore`, a host's own included, round-trips such a value.

`ownerQuota.verbBytes` counts stored code alone (ADR 0033), so schemas are not charged to it, as `description` is not.
The `verbs` cap bounds them per owner at two schemas a verb.

### 7. Lifecycle

The description's lifecycle (§deployment):

- Every `POST /act/modules` re-declares both. A replacement that omits one, or sends it empty, clears it. A replacement
  refused for any reason leaves both as they were.
- A caller the verb's `write` action admits may set and clear them, as with `description`. `exec` stays the owner's
  alone. The deploy records the caller in `declBy`, as for every declaration (ADR 0034).
- `PUT …:verb/code`, a component repin and `PUT …:verb/policy` keep them, through `replaced`. A
  `PUT …:verb/code` that overrides an inherited verb keeps the inherited ones (#785).
- The core has no rollback (`verb-history` is not advertised), so §deployment's rollback rule binds nothing here.

### 8. Reflection

`entryOf` passes `inputSchema` and `outputSchema` through as it passes `description`, and the builder does not
change. Discovery, `GET …:verb/meta`, the deploy answer and `list_verbs` carry each declared schema and omit the member
when none is declared.

- Value-equal, not byte-equal. The core writes the stored value with `JSON.stringify`, so whitespace, string escapes
  and number spelling may differ from the declared text, and member order holds except that names that are array
  indices (`"2"`, `"10"`) come first, in ascending order. §deployment allows this ("member order and number spelling
  aside").
- The listing rules decide who sees a schema, unchanged. Discovery and `list_verbs` list a verb to a caller its policy
  admits for `read` or `execute` and to its owner (§discovery), and `meta` answers a caller `read` admits. A caller
  who cannot see the verb sees none of its schemas.
- No token gate on reflection. A store written by another instance or by host code can hold the members, and the core
  shows them as it shows any stored declaration member. The store is trusted.
- The schemas change nothing about resolution, authorization, invocation or the response. No invocation input and no
  verb output is validated against them (§deployment), so no caller can make the server evaluate a deployer's schema.

### 9. The feature token

`verb-schemas` is advertised beside `code-management`, `verb-reference-deployment`, `source-languages` and
`verb-owned-by-caller`: while the VerbStore is writable, which is when `POST /act/modules` is served. It needs no
option and has no off switch, and a deploy that declares no schema behaves as before. A verb may declare
`requires=verb-schemas`.

The tests that use `verb-schemas` as their unadvertised token (two in `composeRun.test.ts`, one in
`invokeLimits.test.ts`, two in `invokeAuthority.test.ts`) use `x-no-such-feature`, a token-shaped name no registry
row holds, as restact-conformance uses `x-conformance-no-such-feature` (question Q4). The unrecognized-parameter table
in `deploy.test.ts` uses `no_such_param=1`, a name no registry row holds, so the row does not move when a feature
lands.

### 10. MCP

`tools/list` does not change. The facet's four tools are fixed and the same for every caller (M l.137-155), with fixed
descriptions, so no deployer text reaches a tool definition. A schema reaches an agent only as data in a `list_verbs`
result, and section 5's depth bound keeps that result structured. `list_verbs` reads its result with `anyInteger`, so a schema
with an integer beyond ±(2^53−1) is carried in `structuredContent` too.

ADR 0017 carries this amendment line under its status:

> Amended by ADR 0041 (2026-12-06): `list_verbs` entries carry each verb's `inputSchema` and `outputSchema`
> beside its `description`. All three are written by the verb's deployer, possibly an attacker, and reach a model only
> as data in a tool result, never in a tool name or description. A client attributes them to the deployer and treats
> them, every `title` and `description` inside a schema included, as untrusted input (§deployment, M§mcp-security).

Its context bullet on tools per verb ("A tool per verb or route is forbidden, because a verb's descriptor is written by
another principal ...") carries the sentence "A verb's description and schemas are part of that descriptor."

### 11. Runtimes

The check is pure TypeScript over the value `JSON.parse` builds, using `TextEncoder` and `decodeURIComponent`, and
runs alike on Node, workerd (in process, and in front of the Dynamic Workers driver), Deno and Bun. Nothing of a schema
reaches a runner or an executor. The runtimes differ only in the request-line limit that applies before the core
(section 5); Deno's and Bun's limits are not measured here.

### 12. What an attacker gains

- A deployer who controls a schema needs the authority to deploy at the route, as before. The server spends linear,
  bounded work on the schema at deploy and none at invocation; it fetches nothing, compiles no pattern and evaluates no
  schema against data. The value is built from own members and read through `Map` lookups and `Object.hasOwn`, so a
  `__proto__` or `constructor` member is data. The stored size per verb is bounded (section 5). The schema reaches
  only callers who may already see the verb, attributed to its deployer, and only as data. What the deployer can do to
  a client is what a description already allows: put text in front of a model, and in a client that resolves `$ref`
  outside schema positions (inside `const`, `default`, `examples` or an unknown keyword), name a URL for it to fetch.
  Section 2's reader keeps every schema readable by the core's own reader and free of lone surrogates, so a strict
  consumer of discovery does not fail on one deployer's schema.
- A write-grantee can set or clear the schemas of a verb whose `write` admits it, as it can replace the code. That is
  within the authority the owner granted.
- A caller who controls a request gains nothing: the server validates no invocation against a schema, and discovery,
  `meta` and `list_verbs` show schemas only under the existing listing rules.
- A verb's code cannot read a schema: no import returns a descriptor.
- An object value plays no part.

### 13. Tests

Tests come first (`.superpowers/sdd/545-verb-schemas/PLAN.md` has the briefs):

- `packages/core/test/verbSchema.test.ts`, the module alone: each refusal of sections 2 and 3 with the pointer it names;
  each acceptance, including keyword-shaped property names, data and unknown keywords holding `$id` and remote
  `$ref`s, `__proto__` and `constructor` members, and cycles through applicators; the bounds at exactly 8192 bytes and
  60 levels and one past each; and inputs built to explode a naive check (a doubling `$ref` ladder, a long `$ref`
  chain and the same chain closed into a cycle, 8192 bytes of `[`), each answered within a time bound without throwing.
- `packages/core/test/deploySchemas.test.ts`, through `core.fetch`: acceptance and reflection in discovery, `meta` and
  the deploy answer; every refusal of restact-conformance's `OPT/VERB-SCHEMAS-02` and section 4, nothing deployed; the
  order against other refusals; the lifecycle of section 7; the listing rules; no validation at invocation; the token
  with a writable and a read-only VerbStore.
- `packages/core/test/mcpSchemas.test.ts`: `tools/list` byte-equal before and after a schema is deployed;
  `list_verbs` carrying the schemas as `structuredContent`, a 60-deep schema included.
- A `verbStoreContract` case, run by `memoryStore()` and every `@restact/store-sql` driver; a store-sql black-box case
  that reads the schemas back after a restart; Hono and Express black-box cases over real HTTP.
- Existing tests: the replacement token (section 9), the feature lists in `discovery.test.ts` and
  `invokeResponse.test.ts`, and the conformance data: `OPT/VERB-SCHEMAS-01` and `-02` turn from SKIP to PASS, so
  `EXPECTED_PASSES` is 128, `EXPECTED_SKIPS` is 70, and `verb-schemas` joins the required features.

## Alternatives considered

- Read with plain `JSON.parse`. Lost: the draft makes a repeated member name, an unpaired surrogate and a number outside
  binary64 a MUST to refuse, and `JSON.parse` collapses the first, passes the second and reads the third as `Infinity`,
  which reflects as `null`, a different value. A schema 61 to 64 deep would also make `list_verbs` lose its structured
  result for every caller.
- Refuse an integer beyond ±(2^53−1) in a schema, as the data plane does. Lost: the draft reads a schema as I-JSON, where
  `9007199254740993` is its nearest binary64 and a server may write it back as `9007199254740992`, restactd accepts the
  value, and the data plane's bound exists for object values the core compares and stores exactly, which a schema is
  not.
- Depth 64 as restactd accepts it, with `list_verbs` handing its value to the result without re-reading it. Lost: it
  amends ADR 0017 section 6's one conversion rule for one tool, and the core would then emit in a descriptor a value its
  own reader refuses.
- A JSON Schema library for the meta-schema check. Ajv compiles validators with `new Function`, which workerd refuses
  unless the validators are generated at build time, and it is over 100 KB minified. `@cfworker/json-schema` runs on
  every runtime here and is smaller, but it evaluates a meta-schema against attacker input. Either adds a supply-chain
  dependency to a core whose only runtime dependency is `jose`. The table in section 3 covers the SHOULD for the
  keywords it names, with no dependency.
- Store and serve the declared text, so reflection is byte-equal. The core builds its documents as values and writes
  them with `JSON.stringify`. Splicing raw text into them needs `JSON.rawJSON` or a hand-written serializer, a second way
  of writing every descriptor, and §deployment asks for value equality only.
- A record field or a verb property (`:verb/schemas`) for the schemas. A field outside `declarations` changes the
  `VerbStore` interface, every store and the contract, for no gain over the path `description` already takes. A
  property makes deploy two requests, so a verb can be live without its schema, and conflicts with re-declaring every
  declaration per deploy.
- Refuse `$id`, `$schema` and `$ref` wherever they appear in the document, not only as keywords of a walked schema.
  Lost: it refuses an ordinary schema for an object with a property named `$id`, and schemas describing JSON
  Reference data, which restactd and the 2020-12 meta-schema accept.
- Refuse unknown keywords. Lost: `x-` extensions, `example` and `nullable` are common in real schemas, the
  meta-schema accepts them, and restactd does.
- Refuse every cycle that stays at one instance location, through `allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`,
  `else` and `dependentSchemas` as well as `$ref`. Lost (Q3): it refuses schemas restactd accepts, and the draft's MAY
  names only cycles of `$ref`. JSON Schema Core section 9.4.1 says a schema SHOULD NOT recurse this way and leaves the
  outcome undefined, so the wider rule is defensible if a maintainer prefers it.
- Show the schemas only while this instance advertises the token. Lost: two instances over one store would disagree,
  and the core shows every other stored declaration member as stored.
- A registered token the core does not implement (`verb-private-default`) in the tests of section 9. Lost (Q4): those
  tests break again the day the core implements it, as they break today.
- Validate invocations against the input schema. Lost: §deployment forbids it, it would run a deployer's schema against
  a caller's input on host CPU outside any verb's limits, and it needs a validator.
- A `createCore` option for the bound. Lost (Q5): restactd's bound is fixed, and a larger bound only matters to a host
  that also raises its runtime's request-line limit.

## Rulings

Nathan Byrd ruled each question as recommended on 2026-12-06. The approved draft (restact/restact#282, closing
restact/restact#265) settles Q1 on 2026-12-12.

- Q1. Settled by the draft. A server MUST refuse a value that is not JSON, repeats a member name within an object, holds
  an unpaired surrogate or holds a number outside binary64, which I-JSON (RFC 7493) forbids or advises against. The
  draft has no integer bound for a schema, so section 2 applies none; the data plane keeps its own. Nesting past 60
  is the draft's MAY on depth. restactd accepts repeated names and depth 64, so a schema that deploys there and holds
  one of these is refused here.
- Q2. Ship the meta-schema check now, or defer the SHOULD to a follow-up issue. Recommendation: now. It costs one table
  and its tests, it matches restactd's accepted set, and it keeps a meta-schema-invalid schema from reaching a client
  that builds tool definitions from discovery, where one deployer's schema can break other principals' agent sessions.
- Q3. Refuse cycles made of `$ref` alone (recommended, the set restactd refuses), or every cycle that stays at one
  instance location.
- Q4. A token-shaped name no registry row holds, `x-no-such-feature` (recommended), or a registered token the core does
  not implement.
- Q5. A fixed 8192-byte bound (recommended) or a `createCore` option.

## Consequences

- A verb author's schemas that deploy on restactd deploy here, apart from a repeated member name, a nesting past 60 and
  the refusals of sections 3 and 4, and read back in discovery,
  `meta` and `list_verbs`. A deploy without the parameters behaves as before.
- `verb-schemas` is in the features of every core with a writable VerbStore. ADR 0009 section 6 and ADR 0005's list of
  writable-store tokens carry amendment lines, and so does ADR 0008 for the counts in section 13.
- `verbStoreContract` has a new case a custom `VerbStore` must pass: `declarations` round-trip nested JSON with
  `__proto__` and `constructor` members and a U+0000 in a string. A store that rebuilds objects by assignment, or keeps
  `declarations` in a Postgres `jsonb` column, fails it.
- Discovery and `list_verbs` grow by up to two schemas a verb. Discovery is not paginated, so a deployer with many verbs
  makes it larger for every caller who may see them; `ownerQuota.verbs` is the host's bound.
- Residual risks. A schema can lie or drift from its code, as a description can. A client that resolves `$ref` outside
  schema positions can be led to fetch a URL the deployer chose; the draft scopes its rule to schema positions, and the
  ADR 0017 amendment tells clients to treat schemas as untrusted. A schema near the bound does not reach the core
  through a runtime at its default request-line limit. The meta-schema check covers the keywords section 3 names.
- Docs: the core README's "Discovery document" and "Deploy parameters" sections (the parameters, the bound, the
  request-line limit, `%2B` for `+`) and its "MCP" section (deployer-written schemas in `list_verbs`); the root README's
  status list; the CHANGELOG; the ADR index; the amendment lines above.
