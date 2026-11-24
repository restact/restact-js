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

### Changed

- `@restact/core` names its structural driver types `VerbRunner` and `WasmVerbDriver`, so they no longer share names with the `Runner` and `WasmVerbs` of `@restact/runner` ([#51](https://github.com/stackumi/restact-js/issues/51)).
- `createCore` throws a `TypeError` for a runner that does not preempt (the in-process runner) unless the host sets `trustedVerbs: true`, for a writable and a read-only verb store alike. A host on the in-process runner must set the option, and the Node pool needs none ([#239](https://github.com/stackumi/restact-js/issues/239), [ADR 0019](docs/decisions/0019-trusted-verbs.md)).

### Removed

- `ObjectStore.query` and the `Query` and `QueryPage` types are removed from `@restact/core`; nothing called them ([#111](https://github.com/stackumi/restact-js/issues/111)).

### Fixed

- `@restact/core` no longer exposes the `act` claim on a principal: a token with `act` authenticates as its subject, a `claims` mapping that reads `act` throws at construction, and `claim:act=<v>` in a policy is accepted and matches nobody ([#246](https://github.com/stackumi/restact-js/issues/246)).
