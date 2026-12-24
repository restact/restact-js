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

| Command              | What it checks                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:coverage` | Runs the suite with a coverage table per package, as CI does on Node 22. There’s no coverage threshold.                                 |
| `pnpm check:pack`    | Checks the five tarballs for the licence, README, manifest and files named by `main`, `types` and `exports`.                            |
| `pnpm smoke:pack`    | Installs the tarballs in fresh Hono and Express apps outside the workspace, imports every export and serves a verb from each app.       |
| `pnpm smoke:bundle`  | Bundles a consumer with esbuild: external, `createPool` and `createRunner` serve a verb; inlined, they throw the named error.           |
| `pnpm conformance`   | Runs the REST:ACT conformance suite through Hono. [Choose the pinned binary or a local build](packages/hono/README.md#conformance-run). |

Run `pnpm build` before either packaging check. The runner rebuilds its own `dist`
during packing, so a passing pack check alone can miss an incomplete build.
The smoke test needs registry access and ports 8787 and 8788 free. It catches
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

Say why, in a line or two, where the code can't show it. Leave out history ("previously", "before this change") and internal stage, round or review-finding labels. Keep the reason a security check exists, shortened, never dropped.

## Releasing

Until the first release, each package stays at `0.0.0` with `"private": true`.
[Issue #3](https://github.com/restact/restact-js/issues/3) tracks trusted publishing from CI.

For each release, follow these steps.

1. If [`expected.ts`](packages/hono/test/conformance/expected.ts) lists an entry under [#761](https://github.com/restact/restact-js/issues/761), move the conformance pin and remove those entries first. A hono test fails when the pin or the version changes, or a package stops being private, while one is left.
2. Set the new version in the `package.json` of all five packages.
3. Move the `## Unreleased` entries of [CHANGELOG.md](CHANGELOG.md) under the new version.
4. Set `CORE_VERSION` in `packages/core/src/mcp.ts` to the shared version. A core test fails when the two differ.
5. Run `pnpm build`, `pnpm check:pack`, `pnpm smoke:pack` and `pnpm smoke:bundle`. `check:pack` packs each package and checks the tarball holds the licence, the README, `package.json` and every built file `main`, `types` and `exports` name. `smoke:pack` installs the tarballs in fresh projects and serves a verb from them. `smoke:bundle` bundles a consumer with esbuild.

For the first release, remove `"private": true` from each published package and update
the checkout and local tarball instructions in the READMEs and [mounting guide](docs/mounting.md).

### Version rule

The five packages (core, runner, hono, express and store-sql) share one version, and every release bumps all of them together. While the version is `0.x`, a breaking change bumps the minor and any other change bumps the patch. That matches npm's caret on `0.x`: `^0.3.1` accepts `0.3.1` and later `0.3` patches, and not `0.4.0`. The first release is `0.1.0`, since on `0.0.x` the caret accepts one exact version.

A change is breaking when code built against the last release can fail with it, as a caller or as an implementer of an interface such as `ObjectStore`, `VerbStore`, `ArtifactStore` or the runner driver types. That covers removing or renaming an export, narrowing what a function or option accepts, widening what it returns or passes to a callback, adding a required field to an input type or a required member to an interface users implement, changing a default, raising `engines.node` or narrowing a peer range, changing store-sql's schema in a way that needs a migration, and changing HTTP behaviour that the conformance suite, the REST:ACT draft or a package README pins. Widening what an export accepts is not breaking.

## Licence and sign-off

restact-js is licensed under the [Apache License, Version 2.0](LICENSE), and a contribution is licensed under the same terms (section 5 of the licence).

Every commit must carry a `Signed-off-by:` line with your name and email, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under the project's licence. `git commit -s` adds the line. To sign off the commits already on your branch, run `git rebase --signoff $(git merge-base HEAD upstream/main)` (where `upstream` is this repository) and force-push the branch.
