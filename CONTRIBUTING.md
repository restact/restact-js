# Contributing to restact-js

[Documentation](docs/README.md) · [Project overview](README.md)

If you tried to give a site a new verb, we’d like to hear how it went. A small example
that shows where you got stuck makes a useful issue. Fixes, tests and clearer docs
are welcome too. [Report security problems privately](SECURITY.md#report-a-vulnerability).

## Find your way around

- Start with [one verb and two callers](examples/two-principal-node/README.md) to see
  how the core decides what someone can read. The example includes a test.
- For request handling, follow the [Hono](packages/hono/src/index.ts) or
  [Express](packages/express/src/index.ts) adapter into [the core](packages/core/src/core.ts).
- For how code runs, see the [runner](packages/runner/README.md). For persistence,
  see [the SQL stores](packages/store-sql/README.md).
- The [decision records](docs/decisions/README.md) explain why the pieces fit together
  this way. Propose protocol changes in [restact/restact](https://github.com/restact/restact).

## Set up

[The toolchain file](mise.toml) pins Node, pnpm, Deno, Bun and ShellCheck.
Deno and Bun run the runtime smoke tests. ShellCheck checks the script that applies
process limits. If you use [mise](https://mise.jdx.dev/), `mise install` fetches all five.

Run these commands from the repository root before asking for review.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

### Additional checks

| Command              | What it checks                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:coverage` | Runs the suite with a coverage table per test lane, three for `@restact/hono` and two for `@restact/express`, as CI does on Node 22. No threshold.                      |
| `pnpm check:pack`    | Checks the five tarballs for the licence, README, manifest and files named by `main`, `types` and `exports`, and the runner's for its third-party licence texts.        |
| `pnpm smoke:pack`    | Installs the tarballs in fresh Hono and Express apps outside the workspace, imports every export and serves a verb from each app. CI adds a server on the process pool. |
| `pnpm smoke:bundle`  | Bundles a consumer with esbuild: external, `createPool` and `createRunner` serve a verb; inlined, they throw the named error.                                           |
| `pnpm conformance`   | Runs the REST:ACT conformance suite through Hono. [Choose the pinned binary or a local build](packages/hono/README.md#conformance-run).                                 |

Run `pnpm build` before either packaging check. The runner rebuilds its own `dist`
during packing, so a passing pack check alone can miss an incomplete build.
`pnpm conformance:process` and `pnpm conformance:external` each start a real process pool and run its memory proof.
Run one at a time on Linux with bubblewrap and about 12 GiB of free memory. The external run also needs
`kernel.yama.ptrace_scope` set to 1, 2 or 3.

The smoke test needs registry access and ports 8787, 8788 and 8789 free. It catches
unresolved `workspace:` references, undeclared dependencies and missing JavaScript
or WebAssembly at runtime. Use `check:pack` for declarations, licence and README.
See [the smoke test design](docs/decisions/0020-tarball-smoke.md) for details.

For runner changes, see the [driver contract suite](packages/runner/README.md#driver-contract-suite)
and [how to rebuild the Wasm fixtures](packages/runner/test/fixtures/wasm/README.md).
The [Cloudflare test kit](packages/runner/test/hosted/README.md) separates local checks
from runs that need a paid Workers account.

## Pull requests

Use the [pull request template](.github/pull_request_template.md) to describe the
change, how you tested it and which docs you updated.

- Open an issue before a large change, and describe the problem before the solution.
- Keep a pull request to one concern, with its tests and docs. Name the issue it touches (`Closes #N` or `Part of #N`).
- A change to the public API or configuration updates the package README and `docs/` in the same pull request.
- A change to the wire format or a registry is a pull request to the specification repository ([restact/restact](https://github.com/restact/restact)) first.
- Report security problems privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.

By contributing you agree to the project's [code of conduct](CODE_OF_CONDUCT.md).

## Code

- TypeScript runs in strict mode. Do not use `any` without a one-line reason.
- `node:` imports and the Node globals (`process`, `Buffer`, `require`, `__dirname`, `__filename`, `global`) are allowed only under `src/node/`, `scripts/` and `test/`. Biome enforces this.
- Do not add a runtime dependency without discussing it in an issue first.

## Comments

Use a sentence or two to explain a decision the code can’t show. Leave out
history ("previously", "before this change") and internal stage, round or
review labels. When shortening a comment, keep the reason for any security check.

## Releasing

Until the first release, each package stays at `0.0.0` with `"private": true`.
[Issue #3](https://github.com/restact/restact-js/issues/3) tracks trusted publishing from CI.

For each release, follow these steps.

1. Set the new version in the `package.json` of all five packages.
2. Move the `## Unreleased` entries of [CHANGELOG.md](CHANGELOG.md) under the new version.
3. Set `CORE_VERSION` in `packages/core/src/mcp.ts` to the shared version. A core test fails when the two differ.
4. Run `pnpm build`, `pnpm check:pack`, `pnpm smoke:pack` and `pnpm smoke:bundle`. `check:pack` packs each package and checks the tarball holds the licence, the README, `package.json` and every built file `main`, `types` and `exports` name. `smoke:pack` installs the tarballs in fresh projects and serves a verb from them. `smoke:bundle` bundles a consumer with esbuild.
5. Merge, wait for the CI run on `main` to pass, then push the `vX.Y.Z` tag. [`.github/workflows/release.yml`](.github/workflows/release.yml) refuses a commit that is not on `main` or that CI has not tested there (a docs-only change skips the tests), a tag that differs from the packages' version or a package still marked private, then publishes each package with npm trusted publishing.

### The first release

The release commit also does the following. Delete this section in the same commit.

- Remove `"private": true` from each published package, and the assertion in `packages/runner/test/pack.test.ts` that the runner is private.
- Update the assertion in `packages/runner/test/external-guide-checks.ts` that the external executor guide links to the pack steps.
- Replace the steps that build and pack a checkout with an npm install: [mounting guide](docs/mounting.md#use-the-packages-outside-this-checkout), [external executor](docs/external-executor.md), [docs index](docs/README.md), [project overview](README.md#add-it-to-your-app), and the READMEs of [hono](packages/hono/README.md) and [store-sql](packages/store-sql/README.md) (SQLite and Postgres).
- Update the text that calls the packages pre-release or says they are not on npm: the introduction of the [project overview](README.md), [SECURITY.md](SECURITY.md) (the bounty sentence and the supported versions), the [core](packages/core/README.md) introduction, the [runner](packages/runner/README.md#status) status and the head of [CHANGELOG.md](CHANGELOG.md).
- Point the project overview's changelog link at the new version, since it names `#unreleased`.
- Remove "Until the first release" from the start of [Releasing](#releasing).

### Version rule

The five packages (core, runner, hono, express and store-sql) share one version, and every release bumps all of them together. While the version is `0.x`, a breaking change bumps the minor and any other change bumps the patch. That matches npm's caret on `0.x`: `^0.3.1` accepts `0.3.1` and later `0.3` patches, and not `0.4.0`. The first release is `0.1.0`, since on `0.0.x` the caret accepts one exact version.

A change is breaking if it can break an existing caller or an implementation of
`ObjectStore`, `VerbStore`, `ArtifactStore` or a runner driver. Compare against
the last release. Check for these changes in particular.

- Removing or renaming an export, narrowing its inputs or widening its return or callback types.
- Adding a required input field or a required member to an interface users implement.
- Changing a default, raising `engines.node` or narrowing a peer dependency range.
- Requiring a migration for the store-sql schema.
- Changing HTTP behavior specified by the conformance suite, the REST:ACT draft or a package README.

An export can accept more inputs without breaking existing callers.

In `@restact/runner/process`, a new refusal code or event kind, and a changed refusal text, refusal value,
classification word or `notContained` line, is not a breaking change
([what stays the same](packages/runner/README.md#what-stays-the-same-between-releases)).

## Licence and sign-off

restact-js is licensed under the [Apache License, Version 2.0](LICENSE), and a contribution is licensed under the same terms (section 5 of the licence).

Every commit must carry a `Signed-off-by:` line with your name and email, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under the project's licence. `git commit -s` adds the line. To sign off the commits already on your branch, run `git rebase --signoff $(git merge-base HEAD upstream/main)` (where `upstream` is this repository) and force-push the branch.
