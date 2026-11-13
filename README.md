# restact-js

The [REST:ACT](https://github.com/stackumi/restact) core profile in TypeScript, as npm packages. The first package
is `@restact/runner`, which loads the pinned `js_runner.wasm` verb runner, validates verb source and invokes verbs
in process or on a Node worker pool. See [its README](packages/runner/README.md). `@restact/hono` mounts the core
in a Hono app. See [its README](packages/hono/README.md).

## Status

Private and pre-release. Nothing is published on npm, and `@restact/runner` has no stable public API yet.

## Develop

The toolchain is pinned in `mise.toml` (Node 22.23.4, pnpm 12.15.0). From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

`pnpm conformance` runs restactd's conformance binary against the core; see [packages/hono/README.md](packages/hono/README.md).

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Licence

[Apache-2.0](LICENSE).
