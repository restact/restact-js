# Contributing

Bug reports, fixes, examples and documentation changes are welcome.

## Set up

The toolchain is pinned in `mise.toml` (Node, pnpm, Deno and Bun; the last two run the runner smokes). With [mise](https://mise.jdx.dev/) installed, `mise install` fetches all four. Then, from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

Run all five before you ask for review. `pnpm check:pack` (after `pnpm build`) checks what each package's tarball holds; the runner's `prepack` rebuilds its own `dist`, so a runner pass does not prove the build was complete. `pnpm smoke:pack` (after `pnpm build`) packs the five packages, installs the tarballs in a fresh Hono and a fresh Express project outside the workspace, imports every `exports` entry, starts each example server, and deploys and calls a verb. It fails on a `workspace:` range, an undeclared dependency, or a missing JavaScript or wasm file that the packages load. It does not check type declarations, LICENSE or README; `check:pack` checks LICENSE, README and the files that `main`, `types` and `exports` name. It needs the npm registry and ports 8787 and 8788 free; [ADR 0020](docs/decisions/0020-tarball-smoke.md) gives the stages. `pnpm test` runs the suite; `pnpm test:coverage` runs it again with a coverage table per package (no threshold), which CI does on its Node 22 test step. `pnpm conformance` needs a restactd checkout; see [packages/hono/README.md](packages/hono/README.md).

## Pull requests

- Open an issue before a large change, and describe the problem before the solution.
- Keep a pull request to one concern, with its tests and docs. Name the issue it touches (`Closes #N` or `Part of #N`).
- A change to the public API or configuration updates the package README and `docs/` in the same pull request.
- A change to the wire format or a registry is a pull request to the specification repository ([stackumi/restact](https://github.com/stackumi/restact)) first.
- Report security problems privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.

By contributing you agree to the project's [code of conduct](CODE_OF_CONDUCT.md).

## Code

- TypeScript runs in strict mode. Do not use `any` without a one-line reason.
- `node:` imports and the Node globals (`process`, `Buffer`, `require`, `__dirname`, `__filename`, `global`) are allowed only under `src/node/`, `scripts/` and `test/`. Biome enforces this.
- Do not add a runtime dependency without discussing it in an issue first.

## Comments

Say why, in a line or two, where the code can't show it. Leave out history ("previously", "before this change") and internal stage, round or review-finding labels. Keep the reason a security check exists, shortened, never dropped.

## Releasing

Nothing is published until the package-name ruling (stackumi/restactd#476) is approved, and every package stays `"private": true` at version `0.0.0` until then. Publishing from CI with trusted publishing is #3.

A release will:

1. Set the new version in the `package.json` of each package being released.
2. Move the `## Unreleased` entries of [CHANGELOG.md](CHANGELOG.md) under the new version.
3. Set `CORE_VERSION` in `packages/core/src/mcp.ts` to the core's version. A core test fails when the two differ.
4. Run `pnpm build`, `pnpm check:pack` and `pnpm smoke:pack`. `check:pack` packs each package and checks the tarball holds the licence, the README, `package.json` and every built file `main`, `types` and `exports` name. `smoke:pack` installs the tarballs in fresh projects and serves a verb from them.
5. Merge, then push the `vX.Y.Z` tag. [`.github/workflows/release.yml`](.github/workflows/release.yml) reruns the checks, refuses a tag that differs from the packages' version or a package still marked private, then publishes each package with npm trusted publishing.

The first release also removes `"private": true` from each published package and the "Private and pre-release" and "not on npm" notes from the READMEs.

<!-- PLACEHOLDER: the 0.x versioning rule is pending a maintainer decision (see issue #108): what a bump means while the API is 0.x, and whether the five packages share one version -->

Two things are not decided yet: what a version bump means while the API is `0.x`, and whether the five packages share one version.

## Licence and sign-off

restact-js is licensed under the [Apache License, Version 2.0](LICENSE), and a contribution is licensed under the same terms (section 5 of the licence).

Every commit must carry a `Signed-off-by:` line with your name and email, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under the project's licence. `git commit -s` adds the line. To sign off the commits already on your branch, run `git rebase --signoff $(git merge-base HEAD upstream/main)` (where `upstream` is this repository) and force-push the branch.
