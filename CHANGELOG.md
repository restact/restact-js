# Changelog

All notable changes to restact-js are recorded here, in the form of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Versioning

<!-- PLACEHOLDER: the 0.x version-bump rule is pending a maintainer decision (see issue #108) -->

The rule for how versions move while the API is `0.x` is not decided yet. Every package is at `0.0.0` and private.

## Unreleased

Nothing is published yet. The workspace has five packages:

- `@restact/runner` runs REST:ACT JavaScript and WebAssembly verbs through jco.
- `@restact/core` is the core profile as a function from a Fetch `Request` to a `Response`, with the MCP facet.
- `@restact/hono` and `@restact/express` mount a core in a Hono or Express app.
- `@restact/store-sql` keeps objects, verbs and artifacts in SQLite, Postgres or Cloudflare D1.
