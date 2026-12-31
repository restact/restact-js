# 0005. Stores

[Decision records](README.md) · [Store interfaces](../../packages/core/README.md#stores)

Status: Accepted, 2026-11-10. "Uploaded components" follows [0015](0015-wasm-verbs.md).

Amended by ADR 0018 section 5 (2026-11-20): `PUT` is a member-wise merge, not a full replace; the core-owned
`/@shared/` keys (section 8) are an exception to the store's path rule.

Amended by [ADR 0041](0041-verb-schemas.md) (2026-12-06), for #545: `verb-schemas` joins `code-management`,
`verb-reference-deployment` and `source-languages` among the tokens advertised only while the VerbStore is writable.

Amended by ADR 0021 (2026-11-24): route lookup is `VerbStore.candidates(path, name?)`, not `list(name)`; see the notes under "The
verb registry" and "Alternatives considered".

Amended 2026-11-24 (Nathan), for #242: a record keeps one artifact hash per runner pin in `artifactHashes`, in place of
`artifactSha256` and `runnerPin`.

Amended by ADR 0022 (2026-11-25): every store method takes a trailing optional `opts?: { signal?: AbortSignal }`; see
the note under the interfaces.

Amended by ADR 0033 (2026-11-30), for #166: `ObjectStore` and `VerbStore` gain an optional `usage(owner, opts?)`, which the
core's `ownerQuota` caps read.

Amended 2026-12-24, for #896: a deploy with `If-None-Match: *` creates and never replaces; see step 3 of a registration
under "The verb registry".

Amended 2026-12-04, for #404: a write by a caller who may not read an existing object runs the checks a create at a free
path runs and is `404` only where that create would succeed (see the threat model's request bullet).

## Context

The core keeps object data and a registry of deployed verbs, and each host brings its own storage: a
database in a Medusa app (#6), Durable Object or KV storage on workerd, memory in tests. The draft fixes
observable behaviour and leaves storage to the server; a server advertises the consistency level it provides
and MUST NOT claim more (§consistency-txn). restact-js serves the object data plane, code management and
invocation, so the core reads and writes both objects and verb records.

An uploaded `application/wasm` component runs on a second runner from restactd: Wasmtime with Pulley and
fuel, built as a component (restactd#1262 and its ADR-0162; the host side is [ADR 0015](0015-wasm-verbs.md)).
Its compiler build turns a component into a precompiled artifact at deploy, and its runtime build runs that
artifact on every invocation. Wasmtime's deserialize is unsafe on bytes it did not produce, and the draft lets a
server use a cached precompiled artifact only if the server produced it and verifies its integrity before use
(§security "Precompiled artifacts"). The runtime build hashes its own copy of the artifact and deserializes it
only when that hash equals the one in its run header.

On the in-process driver a composed child runs inside a synchronous import call (ADR 0007), where nothing can
await a promise.

## Decision

Three interfaces. `ObjectStore` holds object data and can be mounted: the composite store of #266 is another
`ObjectStore` that routes paths to the stores mounted in it. `VerbStore` is REST:ACT's own registry and is
never mounted. `ArtifactStore` caches precompiled wasm artifacts. A sketch, illustrative and not the
implementation:

```ts
type MaybePromise<T> = T | Promise<T>;

interface ObjectStore {
  readonly sync?: true; // every call returns a value, never a promise
  readonly consistency: "eventual" | "conditional";
  readonly atomicConditional: boolean; // a write's ifVersion check and the write are one step; false: read-only
  getObject(path: string): MaybePromise<Stored | undefined>;
  getAccess?(path: string): MaybePromise<Access | undefined>; // owner, policy and version, no members
  putObject?(
    path: string,
    next: Omit<Stored, "version">,
    ifVersion: string | null, // null: create-only
  ): MaybePromise<string | false>;
  deleteObject?(path: string, ifVersion: string): MaybePromise<boolean>;
  children?(path: string, cursor?: string): MaybePromise<Page<string>>;
}
type Access = { owner: string | null; policy?: ObjectPolicy; version: string };
type Stored = Access & { members: Record<string, Json> };

interface VerbStore {
  readonly sync?: true;
  readonly atomicConditional: boolean; // as on ObjectStore
  // headers: pattern, name, declarations, owner, policy, version
  list(verb?: string, cursor?: string): MaybePromise<Page<VerbHeader>>;
  // Amended by ADR 0021 (2026-11-24): required; every header that can match `path`, extras allowed, no paging.
  candidates(path: string, name?: string): MaybePromise<VerbHeader[]>;
  get(pattern: string, verb: string): MaybePromise<VerbRecord | undefined>;
  put?(
    rec: Omit<VerbRecord, "version">,
    ifVersion: string | null, // null: create-only
  ): MaybePromise<string | false>;
  delete?(pattern: string, verb: string, ifVersion: string): MaybePromise<boolean>;
}
type VerbRecord = VerbHeader & {
  lang: string;
  code: Uint8Array; // JavaScript source, or the uploaded component for application/wasm
  artifactHashes?: readonly { pin: string; sha256: string }[]; // application/wasm only: one trusted hash per runner pin
};

interface ArtifactStore {
  readonly sync?: true;
  get(key: string): MaybePromise<Uint8Array | undefined>; // key: component SHA-256 and runner pin
  put(key: string, bytes: Uint8Array): MaybePromise<void>;
}
```

Amended by ADR 0022 (2026-11-25): each method above takes a trailing optional `opts?: { signal?: AbortSignal }` (for
example `getObject(path, opts?)` and `candidates(path, name?, opts?)`). The core passes the request deadline's signal,
and `undefined` for an optional parameter it skips. A store written with fewer parameters still conforms, and one that
ignores the signal stays correct.

Objects:

- The core needs `getObject`, `putObject` and `deleteObject`. A store without the write methods is
  read-only, and so is one whose `atomicConditional` is false (below). The core answers a write to a
  read-only store `405` (`method-not-allowed`) with an `Allow` field, without calling the store, as for a
  method a bare object does not support (§object-noun), and `OPTIONS` on its paths leaves `PUT` and `DELETE`
  out of `Allow` (§discovery).
- `PUT` is a full replace: the stored members become the body's, and a member the body leaves out is
  removed. §object-noun lets a server choose full replace or a member-wise merge and requires it to document
  which; the core README states it. The owner and policy are not members, so a `PUT` without `$policy`
  keeps the stored policy. The exception is a `PUT` whose only member is `$policy` (`$owner` is a member): it replaces
  the policy and keeps the members (§representations). The core reads the members at the access read's version and
  answers `204`; the store sees one `putObject`. Because the body is the whole new object otherwise, the size check
  and the `ETag` a `PUT` response carries are computed from the body and need no further read.
- `children` is in the interface so that stores written now fit the Objects draft's listing. The core calls it for
  `shape` and `shapeAt` (ADR 0014). A `query` method joins the interface when the core serves the Objects draft's
  query.
- `owner` and `policy` are stored beside `members`, never inside them.
- Stores are trusted host code. They make no authorization decision and never see a path the grammar refuses.

Path length (Nathan, 2026-11-17): the core refuses an object path or a verb pattern longer than `maxPathBytes` UTF-8
bytes, default 1024. None of the refusals reaches a store first. A path in the request URL is `400`
(`invalid-input`, detail `path is longer than <n> bytes`), refused before authentication. On `POST /act/modules` an
over-long `verb` gets that answer after authentication, because the route refuses an anonymous caller before it reads
any parameter; an over-long `calls` edge is `400` (`invalid-input`) with the list's own detail. On a verb route in the
request URL, the pattern and the part after the verb are each measured against `maxPathBytes` and the name against 256
bytes, all before a second verb is answered `501`; an over-long name is `400` (`invalid-input`, detail `verb name is
longer than 256 bytes`). A composed call to a target over the cap is `403` (`not-declared`), even if a stored record
declares the edge. `core.invoke` returns `400` (`invalid-input`), and the object import gives its existing
malformed-path answer. The default is restactd's
`MAX_OBJECT_PATH_BYTES`, so a path within the cap on one implementation is within it on the other. The cap is on the
path without its leading slash, so at the default a store sees object keys of at most 1025 bytes (`/` plus 1024) and
patterns of at most 1024. A verb name is capped at 256 bytes, fixed and not an option (restactd has no such cap),
because a verb's index entry holds its name and pattern together. A host that raises `maxPathBytes` past what its
store can index gets a store failure (`503`) for the longer keys.

A write or delete on an object runs in this order (§non-reader):

1. Every refusal that does not depend on what is stored, before any store call: the path grammar (§grammar:
   no segment that begins with `@`, no `.` or `..` segment, and a path a verb names is never
   percent-decoded), the path length cap (above), a malformed body or a member no client may write, a read-only
   store's `405`, and an anonymous caller's `401` on a server with authentication configured (ADR 0006).
2. One read of the owner, the policy and the version: `getAccess` when the store has it, else `getObject`. A
   store failure here is `503` (`unavailable`), as ADR 0006 settles for every error in policy evaluation: never
   allow, and never the non-reader answer.
3. The authority decision: `403` (`forbidden`) to a caller who may read the object. One who may not gets the
   answer the same request gets at a path that holds no object (§non-reader). Under full replace that answer
   depends on the request alone (its method, its preconditions and the size of its body), so nothing stored
   shapes it. Where that answer would be a success, it is `404` (`not-found`) and nothing is written: a
   non-reader never creates or replaces the object (§non-reader).
4. Only then a precondition (`If-Match`, `If-None-Match`), the size check and the write. A precondition is
   evaluated against the current `ETag`, which needs the stored members, so on a store with `getAccess` a
   request that carries one reads them with `getObject` after the decision, and a version that moved between
   the two reads is a lost race (step 5). The size check reads nothing.
5. `putObject` and `deleteObject` always pass the version step 2 read: `ifVersion` is that version, or `null`
   (create-only) when no object was there. A `false` result means the object changed after the decision, and
   the request is evaluated again from step 2, authority first and then any precondition. After three
   attempts the core answers `409` (`conflict`).

Tying every write to the version its authority was decided on is what keeps first-writer-owns (§ownership). When
alice and bob create one path at once, one `putObject(…, null)` wins, and the other's next attempt is decided
against the winner's owner and policy instead of overwriting them. That holds only when the check and the write
are one step; where they are two, both creates can succeed and the later writer's owner replaces the first, which
§ownership forbids. A writable store must therefore have atomic conditional writes. The core treats an
`ObjectStore` or `VerbStore` whose `atomicConditional` is false as read-only whatever methods it has, answers its
writes `405` as above, and says so at construction: when such a store has write methods, `createCore` writes one
`console.warn` line naming the store and the reason. A store with no write methods is read-only by intent and
gets no warning. `memoryStore()` checks and writes in one synchronous step on one thread, so it declares
`atomicConditional: true`.

A data-plane read uses `getObject` alone, since a reader gets the members.

Timing:

- `getObject` returns the members with the owner and policy. A store without `getAccess` therefore makes a
  non-reader's refusal take longer the larger the stored object, a signal §non-reader allows only for the
  cost of the authorization decision itself. `getAccess` reads no members, which removes it.
- `getAccess` is optional so that a store keeping an object in one value, such as a KV entry, still fits; on
  such a store the signal is a known limit, which the README states.
- Recommended: every store that can read owner and policy without the members, such as a SQL table with its
  own columns for them, implements `getAccess`. `memoryStore()` does, and the contract suite checks that it
  agrees with `getObject`.

The verb registry:

- `VerbStore` holds every verb definition. The core resolves a route over `list` (§resolution; amended by ADR 0021, 2026-11-24: over `candidates`) and filters
  discovery per caller (§discovery "Per-caller listing"). It is never mounted: resolution compares every
  definition on the ancestor chain, which mounts would split, and the replacement rule (§deployment
  "Replacement", §security "Verb seizure") needs one place where a registration is authorized.
- `list` returns a `Page`, as `children` does, and the core reads every page. A cursor is opaque: it is passed back
  unchanged and only with the `verb` argument it came from. A store may return everything in one page, as
  `memoryStore` does. `next` is set while more remain, and a page is never empty while it is. Every header present
  for the whole walk appears exactly once across the pages, in an order stable across pages, and a cursor names a
  position by key, never an offset. An offset cursor drops a header when an earlier one is deleted between page
  reads, and a dropped header can let resolution pick a less specific verb, which the draft forbids
  (§resolution: resolution must not depend on the order definitions were stored). A database store
  serves `list(name)` from an index on the verb name, so resolution reads only the headers of one name.
  Discovery reads every header because the per-caller filter needs each header's policy (Nathan, 2026-11-17).
  Amended by ADR 0021 (2026-11-24): a database store no longer serves resolution from `list(name)`, which still read
  every header that shares the name. Resolution and `shape` call `candidates`, which returns the headers that can
  match the path. `list` is read in full by discovery and the deploy `calls` check only.
- A registration is a write to the definition at one path pattern and verb name, through `POST /act/modules`,
  `PUT …:verb/code`, `PUT …:verb/policy` or `DELETE …:verb/code`, and it runs the same five steps as an
  object write:
  1. Every refusal that does not depend on what is stored, before any store call: the route and name
     grammar, the path and name length caps (above), malformed declarations or code, a parameter the core does not
     support, a read-only VerbStore's `405`, and an anonymous caller's `401` (ADR 0006).
  2. One `get` of the definition there, for its owner, policy and version. A store failure is `503`. The object
     at the verb's path is not read: under `implicit` binding a verb does not depend on it (draft l.322-327, l.1944), so
     the non-reader rule for verbs the server ties to an object (l.866) does not apply, and a refused caller
     gets the verb policy's answer whether or not an object is stored there (Nathan, 2026-11-10).
  3. The authority decision against what step 2 read. With no definition there, a deploy creates
     the verb and the deployer becomes its owner, and a `PUT …:verb/policy` or `DELETE …:verb/code` is `404`
     (`not-found`). Amended 2026-12-22, for #785: a `PUT …:verb/code` there reads the inherited definition, as a `GET` of
     the code does. With one it creates a local definition the caller owns, which keeps the inherited declarations and the
     `read` and `execute` rules. It is `409` (`conflict`) where the inherited verb runs as its owner, verifies webhooks or
     holds a redirect grant, and `404` where nothing is inherited. The inherited record is a snapshot: a change to it
     after that read isn't checked at the write. With one, the existing verb's policy decides, as §deployment "Replacement" and
     §verb-properties direct for that interface.
     Amended 2026-12-24, for #896: a deploy with `If-None-Match: *` is `412` (`precondition-failed`) when step 2 read a
     definition and the deployer could have replaced it; a deployer who could not gets that refusal. A deploy that loses
     the race to create is evaluated again from step 2, so it gets the `412` too. A deploy with another `If-None-Match`, or
     any `If-Match`, is `400` (`invalid-input`) at the same point, with or without a definition there: after the binding
     and authority decisions, so a deployer who may not write the verb gets that refusal. Both answers come before the
     checks of what the deployment declares, such as its webhook reference and its calls.
  4. The write, which keeps the existing owner on a replacement (§ownership).
  5. `put` passes the version step 2 read, or `null` (create-only) when no definition was there, and
     `delete` passes that version. A `false` result means the definition changed after the decision, and the
     registration is evaluated again from step 2. After three attempts the core answers `409` (`conflict`).
- Without the version, a deploy authorized against an empty route could land after another caller's
  create there and replace that verb with its own code and owner: the seizure §security "Verb seizure"
  forbids. A VerbStore without `put` and `delete`, or whose `atomicConditional` is false, is read-only:
  deploys and verb-property writes are answered `405` with an `Allow` field, and `OPTIONS` on `…:verb/code`
  and `…:verb/policy` leaves the write methods out of `Allow` (§discovery, §verb-properties).

ETag and version:

- The `ETag` is the core's: a strong tag, the hex HMAC-SHA-256 of the object path, the RFC 8785 form of the
  members, the stored `$owner` and the stored `$policy` (§consistency-txn). It changes when any of them changes
  and tells a holder nothing about owner or policy, so a guess cannot be confirmed. Comparing two objects' tags
  tells nothing about whether their owner or policy are equal. The key is the `etagKey` option, at least 32
  bytes; instances on one store share it, and a core without one draws a random key on its first tag.
- `version` is the store's opaque compare-and-swap token and never leaves the core. `ifVersion: null` means
  create-only and a string means "only if still at this version"; every object write and every registration
  passes one (above).
- `consistency` and `atomicConditional` declare what the store guarantees. The core advertises the
  consistency level from `consistency`, and `atomic-conditional` (§consistency-txn) only when the ObjectStore
  is writable, which requires it; never more.
- Feature tokens follow writability (§discovery lists only "the feature tokens it supports"): `data-plane`,
  `atomic-conditional`, `typed-values`, `object-policy` and `conditional-requests` only when the ObjectStore is
  writable, and `code-management`, `verb-reference-deployment` and `source-languages` only when the VerbStore is
  writable; `query-input` is always advertised (ADR 0009). A core whose VerbStore is read-only serves verbs deployed
  out of band, which §conformance allows.

Synchronous stores:

- Every store method returns `MaybePromise`. The HTTP path awaits the result, which costs nothing extra when
  it is a value. A store may declare `sync: true`, promising that every call returns a value; the reads an
  in-process composed child makes, resolving the child among them, use that value directly. A `sync` store
  that returns a promise fails the call with `500` (`internal`).

What runs where:

| Runtime                          | Driver               | Root verb          | Composed child                                                | Verb-side store reads                                                   | HTTP data plane        |
| -------------------------------- | -------------------- | ------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------- |
| Node                             | pool, `asyncImports` | a worker           | another worker, through the async `compose` import (ADR 0003) | any store                                                               | any store, main thread |
| Node without the pool, Deno, Bun | in process           | the calling thread | `invokeSync`, same thread                                     | `sync` stores only                                                      | any store, awaited     |
| workerd                          | in process           | the isolate        | `invokeSync`, same isolate                                    | `sync` stores only; Durable Object SQL storage is synchronous, untested | any store, awaited     |

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the process pool,
`@restact/runner/process` on Node on Linux, runs as the first row does, with a child process where that row has a
worker: `asyncImports` is `true`, so any store serves verb-side reads. It composes, so composition is advertised on it
too ([ADR 0010](0010-composition.md)).

Composition is advertised only on the Node pool for now (ADR 0007: the in-process driver cannot end a running invocation
at the tree deadline). Once it can, it is advertised in process only when the VerbStore and the ObjectStore are both
`sync`. Where it is not advertised, discovery omits the token, a deploy that carries `calls` is refused `400`
(`invalid-input`) naming it, and one whose `requires` names `composition` is refused `501` (`unsupported-feature`)
(ADR 0007). The ObjectStore is in the condition because a composed child's object imports, once the Objects draft's
`object-data-access` arrives, run inside the same synchronous call; advertising composition and then withdrawing it
would break deployed verbs. A JSPI driver (#15) would make in-process imports async but would not let the driver end a
running invocation, so it does not by itself enable composition (ADR 0007). The object imports of ADR 0013 are supplied
in process on a `sync` ObjectStore only, and on the pool on any. `shape` and `shapeAt` follow ADR 0014.

Uploaded components:

- The uploaded component is the source of truth. It is the VerbRecord's `code`, and it is what
  `GET …:verb/code` serves (§languages).
- At deploy, the compiler build checks the component's imports and refuses a disallowed one with `403`
  (`disallowed-import`, §capabilities), and bytes that are not a component with `400`
  (`invalid-component`). It returns an envelope: the artifact's SHA-256, the component's import names and the
  artifact. The core records the envelope's SHA-256, never one it computes, in `artifactHashes` beside the runner
  pin: the sha256 of the release's `SHA256SUMS` for the pair, which fixes the compiler build, the runner build and
  `wasm-runner.json` together. The list holds one entry per pin, so replicas on different pins share the record
  (ADR 0015 section 6).
- The artifact is a cache, kept in the ArtifactStore under a key made of the component's SHA-256 and the
  runner pin. Losing an entry costs a recompile from the component, never a wrong result. A missing entry is
  recompiled and put back.
- The cache and the hash check depend on deterministic compilation: a recompile after a miss must produce the
  bytes whose hash the VerbRecord lists for this pin. restactd#1262 (item 5) requires byte-identical artifacts across
  hosts and keeps that as a test. A compiler build that breaks it fails closed here: every recompiled artifact
  mismatches, and its verb answers `500` until it is redeployed.
- The core passes the hash its own pin's compiler produced, from the record or from the build that adds the entry, as
  the run header's expected hash, never a hash computed from the bytes it loaded. The runner hashes its own copy of the
  artifact, inside its instance, and deserializes it only when the two agree, so nothing that holds the store's buffer
  can change the bytes between the check and the deserialize. On a mismatch nothing runs, and the runner's `internal`
  makes the call fail closed with `500` (`internal`).
- The ArtifactStore is shared across isolates. A per-isolate map misses on every new workerd isolate, which
  would then load the compiler build (6.2 MiB) on the invocation path.
- No artifact is ever accepted from a client: `PUT …:verb/code` and `POST /act/modules` take a component.

## Threat model

- An object value: member names beginning with `$` or `@` are refused at write and numbers are checked
  (§representations). The owner and policy live outside `members`, so a value cannot forge them, and the
  ETag is computed by the core, so a value cannot choose it.
- A request: the core validates the path and makes every refusal that does not depend on stored data before
  any store call, so a store never sees a refused path. It reads owner and policy, decides authority, and only
  then checks preconditions and size and writes. A non-reader's answer does not depend on the stored members: a
  write it may not make runs the checks a create at a free path runs (the body measured as stored, the policy, the
  ancestor-creation guard under strict binding, the owner quota) and is `404` only where that create would succeed.
  With `getAccess` its time does not depend on the stored members either. Every write is tied to the version its authority was decided on,
  and only a store with atomic conditional writes is written, so a caller racing another's create cannot take
  ownership.
- A deployer: every registration is tied to the version its authority was decided on, so one racing another
  caller's deploy at the same route cannot replace that verb's code or owner without passing the replacement
  rule against it (§security "Verb seizure").
- A verb: it reaches a store only through imports the core gates on the caller's policy decision, and
  resolving a child reads the VerbStore and writes nothing. Running a composed wasm child whose record does not list
  the core's runner pin adds that pin's hash to the child's record (ADR 0015 section 6); the verb chooses neither the
  pin nor the hash.
- Whoever can write the ArtifactStore, such as another tenant of a shared KV namespace: the hash recorded in
  the VerbStore stops a planted artifact before Wasmtime deserializes it, because the runner checks its own
  copy of the bytes against that hash. They can cause misses, which cost recompiles, and failed calls, but
  their bytes never run. The trust sits in the VerbStore, which already holds every verb's code and policy.
- `version` never leaves the core, so a caller cannot learn a store's internal identifiers or forge a token.

None of these gives a verb, a value or a caller authority beyond the caller's.

## Alternatives considered

- One store for objects and verbs: a mount, such as a Medusa product table, would have to hold verb records,
  and resolution needs every definition on the ancestor chain in one place.
- A `resolve(path, name)` method on `VerbStore` in place of `list(name)`: `list(name)` on an index is already one
  query, so a second method would add a code path to every store without saving a read (Nathan, 2026-11-17).
  Superseded in part by ADR 0021 (2026-11-24): `list(name)` reads every header of the name, so the reads grew with the
  catalog (21 for 10,000 definitions that share a name). The method that was added is `candidates`, which returns
  every possible match and leaves the choice of winner to the core. A `resolve` that returns one winner stays
  rejected, because it moves precedence into every store.
- Async-only stores: no in-process composition on any store until JSPI.
- Sync-only stores: rules out KV, D1 and SQL databases even on the HTTP path, where awaiting costs nothing.
- An unkeyed hash of the members, owner and policy: a reader could confirm a guessed owner or policy offline by
  hashing the guess (Nathan, 2026-11-13).
- An ETag from the store: a version made of row ids or timestamps would leak them.
- Writes without the version the decision read: a write that lands after another caller's create would be
  authorized against an absent object and replace that caller's owner, and a deploy would do the same to a
  verb.
- Writes to a store without atomic conditional writes, with first-writer-owns best-effort on it: two
  concurrent creates could both succeed and the later writer's owner would stand, which §ownership forbids,
  and on the VerbStore a concurrent deploy could take another's route.
- Refusing to construct with such a store: a host could not serve data it only reads, such as a catalogue
  kept in KV. Refusing only a store that has write methods and declares `atomicConditional: false` was
  weighed too; treating it as read-only keeps its reads available and the warning names the cause.
- `PUT` as a member-wise merge, as the reference host does: the size of the result and the `ETag` a `PUT`
  response carries depend on the stored members, so every `PUT` would read them.
- `getAccess` required of every store: rules out stores that keep an object in one value, such as a KV entry.
- No `getAccess` at all: every store's non-reader refusals would take longer the larger the object.
- The artifact inside the VerbRecord: every `list` for resolution and discovery would carry it, and a re-pin
  would rewrite every record.
- The artifact without the component: `GET …:verb/code` has nothing to serve and a re-pin has nothing to
  recompile.
- Cached artifacts trusted without the hash: Wasmtime would deserialize bytes chosen by anyone who can write
  the cache.
- A hash check in the core before each run frame, on a copy it owns: a second copy and SHA-256 of every
  artifact on every run, which the runner already makes on its own copy next to the deserialize, and
  WebCrypto's `digest` cannot be awaited in a synchronous in-process child.
- A per-isolate artifact cache: misses on every new workerd isolate.

## Consequences

- Store contract suites (Nathan, 2026-11-17) ship as `@restact/core/contract`, source `packages/core/src/contract/`.
  `objectStoreContract`, `verbStoreContract` and `artifactStoreContract` each take `(t, name, make)`, where `t` is
  `{ describe, it }` from the host's test runner and `make` returns a fresh, empty store. They cover the
  compare-and-swap race on a create and on a replacement, create-only, the version-tied write and registration,
  `getAccess` agreeing with `getObject`, paging order, exact keys, and the byte round trip of an artifact. The
  object and verb suites expect a writable store with atomic conditional writes. The core's refusals of a
  read-only store, including the `405`, are tested in `packages/core/test`, not in the suites. The subpath imports
  `node:assert/strict`; the main entry imports no `node:` module. #6's store runs the same suites.
- Every store keeps keys that differ only in case, a trailing space, `%`, `_` or `'` as distinct keys (Nathan,
  2026-11-17). Keys or owners holding U+0000 or an ill-formed code unit may be refused by throwing, and otherwise
  stay distinct too. The suites assert this.
- `allHeaders` throws when a `VerbStore.list` page has `next` and no items, or returns a cursor it already sent, so a
  store whose cursors loop fails the request instead of looping (Nathan, 2026-11-17).
- A write costs one read before it, two when the store has `getAccess` and the request has a precondition.
- A store without compare-and-swap, such as Workers KV, is read-only to the core. D1, Durable Object storage
  and SQL databases have one (a conditional `UPDATE` on the version). The README states both.
- A Workers deployment on KV or D1 gets no composition until JSPI (#15). The README states the cost.
- A composite store (#266) can declare no more consistency than its weakest mount provides, and atomic
  conditional writes only when every mount it writes through has them.
- A wasm verb costs its component in the VerbStore and its artifact in the ArtifactStore. The runner hashes the
  artifact on every run frame, outside the verb's fuel (ADR 0015).
- The hash check needs nothing synchronous from the core, since the runner makes it. Composing into a wasm verb
  in process would still need a `sync` ArtifactStore, because the child runs inside a synchronous import call.
- `artifactHashes` holds one hash per runner pin, four at most. After a re-pin the new pin has no artifact and the
  record lists no hash for it. ADR 0015 section 6 says how the new pin adds its entry, and what a read-only VerbStore
  does.

Revisit when:

- JSPI lands (#15): in-process composition, over sync or async stores alike. The pool already composes over any
  store (ADR 0010).
- The core serves the Objects draft's listing or query: the store interface gains a `query` method with a caller,
  and the listing reads `children` as `shape` does.
- #266 builds the composite store.

## Amendment, 2026-11-29 (#162)

The core refuses a key that no store can hold as text: one with U+0000 or a lone surrogate (`isWellFormed` false). One predicate in `path.ts` answers for every entry point, before any store call. A store keeps its own refusal as a second line.

- Object path on the data plane and the MCP facet: `400` `invalid-input`.
- `?verb=` and `calls` on `POST /act/modules`, and a `PUT` of `:code`: `400` `invalid-input`. A `:code` refusal names no parameter. The refusal precedes every store call. Under strict binding, a bad `calls` edge can answer `409` (`object-binding`) first when the binding also fails.
- A path a verb names through an object import: not client-addressable. Reads return none, writes are forbidden, and `shapeAt` is empty.
- A compose target: `403` `not-declared`. A `core.invoke` route: `400` `invalid-input`.

A U+0000 or a lone surrogate in a member name or a string value of a JSON body is outside this rule: `store-sql` keeps members as JSON text, where both are escaped.

## Amendment, 2026-12-23 (#826)

A site check can refuse the read of a stored object and leave the representation out of the response to a write that has landed ([ADR 0049](0049-site-checks.md) section 11).
