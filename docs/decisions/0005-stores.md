# 0005. Stores

Status: Accepted, 2026-11-10, approved by Chris.

## Context

The core keeps object data and a registry of deployed verbs, and each host brings its own storage: a
database in a Medusa app (#6), Durable Object or KV storage on workerd, memory in tests. The draft fixes
observable behaviour and leaves storage to the server (§consistency-txn l.1271-1276, l.1310-1315); a server
advertises the consistency level it provides and MUST NOT claim more (l.1275-1276). restact-js serves the
object data plane, code management and invocation, so the core reads and writes both objects and verb
records.

An uploaded `application/wasm` component runs on a second runner from restactd: Wasmtime with Pulley and
fuel, built as a component (restactd#1262; the host side is #27, which gets its own record). Its compiler
build turns a component into a precompiled artifact at deploy, and its runtime build runs that artifact on
every invocation. Wasmtime's deserialize is unsafe on bytes it did not produce, and the draft lets a server
use a cached precompiled artifact only if the server produced it and verifies its integrity before use
(§security l.1696-1699).

On the in-process driver a composed child runs inside a synchronous import call (ADR 0007), where nothing can
await a promise.

## Decision

Three interfaces. `ObjectStore` holds object data and can be mounted: the composite store of #6 is another
`ObjectStore` that routes paths to the stores mounted in it. `VerbStore` is REST:ACT's own registry and is
never mounted. `ArtifactStore` caches precompiled wasm artifacts. A sketch, illustrative and not the
implementation:

```ts
type MaybePromise<T> = T | Promise<T>;

interface ObjectStore {
  readonly sync?: true; // every call returns a value, never a promise
  readonly consistency: "eventual" | "conditional";
  readonly atomicConditional: boolean; // putObject's ifVersion is one compare-and-swap
  getObject(path: string): MaybePromise<Stored | undefined>;
  putObject?(
    path: string,
    next: Omit<Stored, "version">,
    ifVersion?: string | null,
  ): MaybePromise<string | false>;
  deleteObject?(path: string, ifVersion?: string): MaybePromise<boolean>;
  children?(path: string, cursor?: string): MaybePromise<Page<string>>;
  query?(q: Query): MaybePromise<QueryPage>;
}
type Stored = {
  members: Record<string, Json>;
  owner: string | null;
  policy?: ObjectPolicy;
  version: string;
};

interface VerbStore {
  readonly sync?: true;
  list(verb?: string): MaybePromise<VerbHeader[]>; // pattern, name, declarations, owner, policy, version
  get(pattern: string, verb: string): MaybePromise<VerbRecord | undefined>;
  put(rec: VerbRecord, ifVersion?: string | null): MaybePromise<string | false>;
  delete(pattern: string, verb: string): MaybePromise<boolean>;
}
type VerbRecord = VerbHeader & {
  lang: string;
  code: Uint8Array; // JavaScript source, or the uploaded component for application/wasm
  artifactSha256?: string; // application/wasm only
  runnerPin?: string; // application/wasm only
};

interface ArtifactStore {
  readonly sync?: true;
  get(key: string): MaybePromise<Uint8Array | undefined>; // key: component SHA-256 and runner pin
  put(key: string, bytes: Uint8Array): MaybePromise<void>;
}
```

Objects:

- The core needs `getObject`, `putObject` and `deleteObject`. A store without the write methods is read-only,
  and the core answers a write to it `405` without calling the store, as for a method a bare object does not
  support (§object-noun l.520-522). That refusal does not depend on what is stored, so it comes before the
  non-reader rule (§non-reader l.760-765).
- `children` and `query` are in the interface so that stores written now fit the Objects draft's listing and
  query. The core does not call them until it serves those features.
- `owner` and `policy` are stored beside `members`, never inside them.
- The core calls a store only after it has validated the path (§grammar l.428-439: no segment that begins
  with `@`, no `.` or `..` segment, and a path a verb names is never percent-decoded) and decided the
  authority the request needs (§non-reader l.752-756: before any precondition, size check or backend call).
  Stores are trusted host code. They make no authorization decision and never see a path the grammar refuses.

The verb registry:

- `VerbStore` holds every verb definition. The core resolves a route over `list` (§resolution l.622-651) and
  filters discovery per caller (§discovery l.1531-1532). It is never mounted: resolution compares every
  definition on the ancestor chain, which mounts would split, and the replacement rule (§deployment
  l.889-905, §security l.1700-1705) needs one place where a registration is authorized.

ETag and version:

- The `ETag` is the core's: a strong tag, the SHA-256 of the RFC 8785 form of the caller-readable members
  (§consistency-txn l.1280-1282). Every store gives the same tag for the same data.
- `version` is the store's opaque compare-and-swap token and never leaves the core. `ifVersion: null` means
  create-only, a string means "only if still at this version", and a `false` result means the store lost a
  race, which the core answers `412`.
- `consistency` and `atomicConditional` declare what the store guarantees. The core advertises the
  consistency level and `atomic-conditional` (l.1288-1294) from them and never more.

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

Composition is advertised when `runner.asyncImports` is true, or when the VerbStore and the ObjectStore are
both `sync`. Otherwise discovery omits the token and a deploy that declares a call graph is refused `501`
(`unsupported-feature`), since a server MUST refuse a verb whose requirements it cannot meet (§conformance
l.274-277). The ObjectStore is in the condition because a composed child's object imports, once the Objects
draft's `object-data-access` arrives, run inside the same synchronous call; advertising composition and then
withdrawing it would break deployed verbs. A JSPI driver (#15) sets `asyncImports` and changes no seam.

Uploaded components:

- The uploaded component is the source of truth. It is the VerbRecord's `code`, and it is what
  `GET …:verb/code` serves (§languages l.785-790).
- At deploy, the compiler build checks the component's imports and refuses a disallowed one with `403`
  (`disallowed-import`, §capabilities l.928-932), and bytes that are not a component with `400`
  (`invalid-component`). It returns the artifact. The core records the artifact's SHA-256 as
  `artifactSha256` and the pin of the runner build it was compiled for as `runnerPin`, in the VerbRecord.
- The artifact is a cache, kept in the ArtifactStore under a key made of the component's SHA-256 and the
  runner pin. Losing an entry costs a recompile from the component, never a wrong result. A missing entry is
  recompiled and put back.
- Before every run frame the core hashes the artifact bytes it is about to pass and compares the result with
  `artifactSha256`. On a mismatch nothing runs and the call fails closed with `500` (`internal`).
- The ArtifactStore is shared across isolates. A per-isolate map misses on every new workerd isolate, which
  would then load the compiler build (5.2 MB, restactd#1262) on the invocation path.
- No artifact is ever accepted from a client: `PUT …:verb/code` and `POST /v1/modules` take a component.

## Threat model

- An object value: member names beginning with `$` or `@` are refused at write (§Native representation
  l.686-688) and numbers are checked (l.676-678). The owner and policy live outside `members`, so a value
  cannot forge them, and the ETag is computed by the core, so a value cannot choose it.
- A request: the core validates the path and decides authority before any store call, so a store never sees
  a refused path and a non-reader's answer does not wait on what is stored.
- A verb: it reaches a store only through imports the core gates on the caller's policy decision, and
  resolving a child reads the VerbStore and writes nothing.
- Whoever can write the ArtifactStore, such as another tenant of a shared KV namespace: the hash recorded in
  the VerbStore stops a planted artifact before Wasmtime deserializes it. They can cause misses, which cost
  recompiles, and failed calls, but their bytes never run. The trust sits in the VerbStore, which already
  holds every verb's code and policy.
- `version` never leaves the core, so a caller cannot learn a store's internal identifiers or forge a token.

None of these gives a verb, a value or a caller authority beyond the caller's.

## Alternatives considered

- One store for objects and verbs: a mount, such as a Medusa product table, would have to hold verb records,
  and resolution needs every definition on the ancestor chain in one place.
- Async-only stores: no in-process composition on any store until JSPI.
- Sync-only stores: rules out KV, D1 and SQL databases even on the HTTP path, where awaiting costs nothing.
- An ETag from the store: tags differ between stores for the same data, and a version made of row ids or
  timestamps would leak them.
- The artifact inside the VerbRecord: every `list` for resolution and discovery would carry it, and a re-pin
  would rewrite every record.
- The artifact without the component: `GET …:verb/code` has nothing to serve and a re-pin has nothing to
  recompile.
- Cached artifacts trusted without the hash: Wasmtime would deserialize bytes chosen by anyone who can write
  the cache.
- A per-isolate artifact cache: misses on every new workerd isolate.

## Consequences

- Store contract suites (`test/contract/objectStore.ts`, `test/contract/verbStore.ts`: the compare-and-swap
  race, create-only, read-only refusals) take a factory, so #6's store runs the same files.
- A Workers deployment on KV or D1 gets no composition until JSPI (#15). The README states the cost.
- A composite store (#6) can declare no more consistency than its weakest mount provides.
- A wasm verb costs its component in the VerbStore, its artifact in the ArtifactStore, and a SHA-256 over the
  artifact on every run frame.
- The check uses WebCrypto, whose `digest` returns a promise. That works on the HTTP path and on the pool,
  where the main thread checks the artifact before posting it, but a synchronous in-process child cannot
  await it. #27's record decides how such a child is checked.
- `artifactSha256` and `runnerPin` describe one runner pin. After a re-pin of the wasm runner every key
  misses, and the recorded hash belongs to the old pin. #27's record decides how a record moves to the new
  pin, whether on its next invocation or in a migration at the re-pin.

Revisit when:

- JSPI lands (#15): composition on async stores.
- #27's record is written: the synchronous hash check and the re-pin path.
- The core serves the Objects draft's listing or query: `children` and `query` get callers.
- #6 builds the composite store.
