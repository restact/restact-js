# Changelog

All notable changes to restact-js are recorded here, in the form of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

<!-- PLACEHOLDER: the 0.x versioning rule is pending a maintainer decision (see issue #108): what a bump means while the API is 0.x, and whether the five packages share one version -->

Two things are not decided yet: what a version bump means while the API is `0.x`, and whether the five packages share one version. Every package is at `0.0.0` and private.

## Unreleased

### Added

- `@restact/runner` runs REST:ACT JavaScript and WebAssembly verbs through jco.
- `@restact/core` is the core profile as a function from a Fetch `Request` to a `Response`, with the MCP facet.
- `@restact/hono` and `@restact/express` mount a core in a Hono or Express app.
- `@restact/store-sql` keeps objects, verbs and artifacts in SQLite, Postgres or Cloudflare D1.
- `createCore({ requestTimeoutMs })` in `@restact/core` bounds a request from `fetch` or `core.invoke` entry across lookup, body read, artifact build and commit, with an integer default of 45000 ms and a `TypeError` outside 1 to 2147483647. A request that runs out of time answers `504` (`timeout`) with a fixed detail, or `408` (`timeout`) while its body is still being read, and the core starts no new write past the deadline. Every `ObjectStore`, `VerbStore` and `ArtifactStore` method takes a trailing optional `opts` of `{ signal?: AbortSignal }`, the runner's `invoke`, `invokeSync`, `validate` and `wasmVerbs` calls take a `signal` that ends a call with `timeout`, and `@restact/store-sql` checks it before each statement. A store or runner that ignores the signal stays correct. See [ADR 0022](docs/decisions/0022-request-deadline.md) ([#240](https://github.com/stackumi/restact-js/issues/240)).

### Changed

- `@restact/core` names its structural driver types `VerbRunner` and `WasmVerbDriver`, so they no longer share names with the `Runner` and `WasmVerbs` of `@restact/runner` ([#51](https://github.com/stackumi/restact-js/issues/51)).
- `createCore` throws a `TypeError` for a runner that does not preempt (the in-process runner) unless the host sets `trustedVerbs: true`, for a writable and a read-only verb store alike. A host on the in-process runner must set the option, and the Node pool needs none ([#239](https://github.com/stackumi/restact-js/issues/239), [ADR 0019](docs/decisions/0019-trusted-verbs.md)).
- `VerbRecord.artifactHashes` in `@restact/core` replaces `artifactSha256` and `runnerPin`. It lists one trusted hash per runner pin, four at most, so replicas on different pins share one store and an invocation no longer rewrites the record to move it between pins. Concurrent builds of one component for one pin in a core run once. The verb store contract checks that `artifactHashes` round-trips in order and that `list` headers omit it. A record without the field lists no pin: its verb builds on the first call, and answers 500 on a read-only VerbStore until a writable core on that pin runs or deploys it. See [ADR 0015](docs/decisions/0015-wasm-verbs.md) ([#242](https://github.com/stackumi/restact-js/issues/242)).
- `VerbStore.candidates(path, name?)` in `@restact/core` is the route lookup: an invocation reads the headers that can match its path once, and `shape` and `shapeAt` no longer walk every header. The reads depend on the definitions that can match the path, not on how many share a verb name. This is breaking for custom `VerbStore` implementations, which must add the method, and each entry must be an object with a string `name` and `pattern` that omits `lang`, `code` and `artifactHashes`; `verbStoreContract` checks it, and `memoryStore` and `@restact/store-sql` provide it. `@restact/store-sql` adds the index `<prefix>verbs_pattern` to its schema, which Postgres and D1 hosts get by running the exported schema again; a host that has not run it can see `shape` cost many times the full read on a hostile catalog (171 ms against 5 ms at 1,256 rows on SQLite), so it must run the schema. On Postgres every point test is written as equality plus a degenerate range (`Dialect.point`), which avoids a Seq Scan per probe on fresh statistics when namespaces share a table and, at ordinary scale, JIT on large catalogs (JIT can still occur on large shared tables: 21 to 26 ms against 0.4 to 0.5 ms at 900,000 to 2 million rows, review measurements on this machine). A lookup over a small catalog costs a bounded constant more than reading the name, so it is not always cheaper than a full read. SQLite databases must use the default UTF-8 encoding. The `Dialect` type of `@restact/store-sql` gains `segments`, `empty`, `fetch` and `point`, and exports `HEADER_COLS`, which is breaking for a custom dialect. See [ADR 0021](docs/decisions/0021-indexed-route-lookup.md) ([#241](https://github.com/stackumi/restact-js/issues/241)).
- A component's run in `@restact/runner` and `@restact/core` keeps one copy of its input and artifact: the frame is built in one buffer, and the core and the driver let go of the input and the artifact once it exists. The in-process worst corner (a 12 MiB input and a 12 MiB echo after growth to the 16 MiB ceiling) totals 117.1 MiB by restactd's accounting (90.2 MiB measured here), under the 122.1 MiB a 128 MB isolate leaves ([#195](https://github.com/stackumi/restact-js/issues/195), [ADR 0015](docs/decisions/0015-wasm-verbs.md)).

- A request that outlasts `requestTimeoutMs` answers `504` where it used to run to its own limits: a root's wait for a component build is bounded by the smaller of 30 s and the request deadline, a verb's wall is capped by the time the request has left, and a store failure seen after the deadline is `504`, not `503`. `core.invoke` returns `{ ok: false, status: 504, code: "timeout" }` for the same case. See [ADR 0022](docs/decisions/0022-request-deadline.md) ([#240](https://github.com/stackumi/restact-js/issues/240)).

### Removed

- `ObjectStore.query` and the `Query` and `QueryPage` types are removed from `@restact/core`; nothing called them ([#111](https://github.com/stackumi/restact-js/issues/111)).
- `deadlineMs` is removed from the options of `compile` on the wasm verb driver; nothing passed it, and `compile` takes `{ recompile }` only ([#255](https://github.com/stackumi/restact-js/issues/255)).

### Fixed

- `@restact/core` no longer exposes the `act` claim on a principal: a token with `act` authenticates as its subject, a `claims` mapping that reads `act` throws at construction, and `claim:act=<v>` in a policy is accepted and matches nobody ([#246](https://github.com/stackumi/restact-js/issues/246)).
- `@restact/core` passes an HTTP verb's own answer through unchanged: when a verb record written straight to a store answers `application/problem+json` at a 3xx or 4xx status, the body is no longer parsed and given `restact_verb`, so a non-JSON body no longer throws, even after a 3xx has committed, and a JSON body keeps its bytes. The core's own problems still name the verb. See [ADR 0011](docs/decisions/0011-http-verbs.md) ([#189](https://github.com/stackumi/restact-js/issues/189)).
