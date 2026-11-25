# Changelog

All notable changes to restact-js are recorded here, in the form of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The five packages share one version. The rule for what a bump means while the version is `0.x` is in [CONTRIBUTING.md](CONTRIBUTING.md#version-rule). Every package is at `0.0.0` and private.

## Unreleased

### Added

- `@restact/runner` runs REST:ACT JavaScript and WebAssembly verbs through jco.
- `@restact/core` is the core profile as a function from a Fetch `Request` to a `Response`, with the MCP facet.
- `@restact/hono` and `@restact/express` mount a core in a Hono or Express app.
- `@restact/store-sql` keeps objects, verbs and artifacts in SQLite, Postgres or Cloudflare D1.
- `@restact/runner` takes a `maxTicks` option on `createRunner` and `createPool` that lowers the runner's tick cap, so a runaway script ends `cpu-budget` sooner than the default 4,000,000 ticks (restactd#899). It is an integer of at least 1, else the constructor throws a `RangeError` ([#17](https://github.com/stackumi/restact-js/issues/17)).
- `@restact/runner` takes a `heapBytes` call option that lowers one call's heap below 24 MiB through the frame's heap-cap flag (restactd ADR-0171); a script that outgrows it ends `memory-limit`. An integer of at least 1 MiB, else the call is `host-error` ([#17](https://github.com/stackumi/restact-js/issues/17)).

### Changed

- `@restact/core` accepts a script `mem_mb` from 1 up, stores it clamped to the 24 MiB heap, and passes it to the runner as `heapBytes`, so a script that outgrows a lowered heap answers `507` `memory-limit`. It needs a runner that reports the new `VerbRunner.heapCap` flag, as `createRunner` and `createPool` do; on any other runner a `mem_mb` below 24 is still `501`. The flag's name is provisional ([#288](https://github.com/stackumi/restact-js/issues/288)).
- `@restact/runner` vendors restactd's `js_runner.wasm` from `nightly-20261123` (commit `c2bf9b5`). Heap exhaustion is now a runner-minted `memory-limit` (`507` through the core) instead of `script-error` (`422`), the linear memory declares a 160 MiB maximum, and the runner's native builtins poll its interrupt, so a looped sort, `JSON.stringify` or `RegExp` ends at the deadline in process ([#17](https://github.com/stackumi/restact-js/issues/17)).
- `@restact/core` names its structural driver types `VerbRunner` and `WasmVerbDriver`, so they no longer share names with the `Runner` and `WasmVerbs` of `@restact/runner` ([#51](https://github.com/stackumi/restact-js/issues/51)).
- `createCore` throws a `TypeError` for a runner that does not preempt (the in-process runner) unless the host sets `trustedVerbs: true`, for a writable and a read-only verb store alike. A host on the in-process runner must set the option, and the Node pool needs none ([#239](https://github.com/stackumi/restact-js/issues/239), [ADR 0019](docs/decisions/0019-trusted-verbs.md)).
- `VerbRecord.artifactHashes` in `@restact/core` replaces `artifactSha256` and `runnerPin`. It lists one trusted hash per runner pin, four at most, so replicas on different pins share one store and an invocation no longer rewrites the record to move it between pins. Concurrent builds of one component for one pin in a core run once. The verb store contract checks that `artifactHashes` round-trips in order and that `list` headers omit it. A record without the field lists no pin: its verb builds on the first call, and answers 500 on a read-only VerbStore until a writable core on that pin runs or deploys it. See [ADR 0015](docs/decisions/0015-wasm-verbs.md) ([#242](https://github.com/stackumi/restact-js/issues/242)).
- `VerbStore.candidates(path, name?)` in `@restact/core` is the route lookup: an invocation reads the headers that can match its path once, and `shape` and `shapeAt` no longer walk every header. The reads depend on the definitions that can match the path, not on how many share a verb name. This is breaking for custom `VerbStore` implementations, which must add the method, and each entry must be an object with a string `name` and `pattern` that omits `lang`, `code` and `artifactHashes`; `verbStoreContract` checks it, and `memoryStore` and `@restact/store-sql` provide it. `@restact/store-sql` adds the index `<prefix>verbs_pattern` to its schema, which Postgres and D1 hosts get by running the exported schema again; a host that has not run it can see `shape` cost many times the full read on a hostile catalog (171 ms against 5 ms at 1,256 rows on SQLite), so it must run the schema. On Postgres every point test is written as equality plus a degenerate range (`Dialect.point`), which avoids a Seq Scan per probe on fresh statistics when namespaces share a table and, at ordinary scale, JIT on large catalogs (JIT can still occur on large shared tables: 21 to 26 ms against 0.4 to 0.5 ms at 900,000 to 2 million rows, review measurements on this machine). A lookup over a small catalog costs a bounded constant more than reading the name, so it is not always cheaper than a full read. SQLite databases must use the default UTF-8 encoding. The `Dialect` type of `@restact/store-sql` gains `segments`, `empty`, `fetch` and `point`, and exports `HEADER_COLS`, which is breaking for a custom dialect. See [ADR 0021](docs/decisions/0021-indexed-route-lookup.md) ([#241](https://github.com/stackumi/restact-js/issues/241)).
- A component's run in `@restact/runner` and `@restact/core` keeps one copy of its input and artifact: the frame is built in one buffer, and the core and the driver let go of the input and the artifact once it exists. The in-process worst corner (a 12 MiB input and a 12 MiB echo after growth to the 16 MiB ceiling) totals 117.1 MiB by restactd's accounting (90.2 MiB measured here), under the 122.1 MiB a 128 MB isolate leaves ([#195](https://github.com/stackumi/restact-js/issues/195), [ADR 0015](docs/decisions/0015-wasm-verbs.md)).

### Removed

- `ObjectStore.query` and the `Query` and `QueryPage` types are removed from `@restact/core`; nothing called them ([#111](https://github.com/stackumi/restact-js/issues/111)).
- `deadlineMs` is removed from the options of `compile` on the wasm verb driver; nothing passed it, and `compile` takes `{ recompile }` only ([#255](https://github.com/stackumi/restact-js/issues/255)).

### Fixed

- `@restact/core` no longer exposes the `act` claim on a principal: a token with `act` authenticates as its subject, a `claims` mapping that reads `act` throws at construction, and `claim:act=<v>` in a policy is accepted and matches nobody ([#246](https://github.com/stackumi/restact-js/issues/246)).
- `@restact/core` passes an HTTP verb's own answer through unchanged: when a verb record written straight to a store answers `application/problem+json` at a 3xx or 4xx status, the body is no longer parsed and given `restact_verb`, so a non-JSON body no longer throws, even after a 3xx has committed, and a JSON body keeps its bytes. The core's own problems still name the verb. See [ADR 0011](docs/decisions/0011-http-verbs.md) ([#189](https://github.com/stackumi/restact-js/issues/189)).
