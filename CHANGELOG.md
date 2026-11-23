# Changelog

All notable changes to restact-js are recorded here, in the form of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The five packages share one version. The rule for what a bump means while the version is `0.x` is under "Releasing" in [CONTRIBUTING.md](CONTRIBUTING.md). Every package is at `0.0.0` and private.

## Unreleased

### Added

- `@restact/runner` runs REST:ACT JavaScript and WebAssembly verbs through jco.
- `@restact/core` is the core profile as a function from a Fetch `Request` to a `Response`, with the MCP facet.
- `@restact/hono` and `@restact/express` mount a core in a Hono or Express app.
- `@restact/store-sql` keeps objects, verbs and artifacts in SQLite, Postgres or Cloudflare D1.
