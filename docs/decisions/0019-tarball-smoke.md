# 0019. Tarball smoke

Status: Accepted, 2026-11-23, for #238. Approved by Nathan, 2026-11-23.

## Context

`pnpm check:pack` lists what each tarball holds. It does not install a tarball, so it cannot show that
a consumer outside the workspace gets a working package. A file missing from the tarball that the workspace still
has, a dependency a package imports but does not declare, and a `workspace:` range in a packed manifest all pass
inside the workspace and fail for a user. Nothing is on npm yet, so the first publish would be the first test.

## Decision

`pnpm smoke:pack` (`scripts/smoke-pack.mts`, run by `scripts/smoke-pack.test.mts`) packs all five packages and,
for each of the Hono and Express examples, installs the tarballs in a fresh project under `os.tmpdir()`, outside the
workspace. The project's `package.json` holds the example's own runtime dependencies, with each `@restact/*` pointed
at its tarball. The script then runs these stages, and a failure carries the stage and the child's or pnpm's output:

1. `pack`: `pnpm pack` of each package.
2. `manifest`: no `dependencies`, `peerDependencies` or `optionalDependencies` value in a packed manifest starts
   with `workspace:`.
3. `install`: `pnpm install --ignore-scripts` in the fresh project.
4. `import`: every `exports` entry of all five packages imports by package name, in a Node process with no
   environment but `PATH`.
5. `start`: the example's `src/server.ts`, copied from `examples/`, runs on 8787 (Hono) or 8788 (Express). A port
   that is taken fails the stage, so the smoke cannot pass against a server from an earlier run.
6. `deploy`: an anonymous deploy gets 401, and a deploy with the printed bearer token succeeds.
7. `invoke`: the deployed verb answers 200 with its result.

Each stage has a deadline, and a child that exceeds it is killed with its process group. A normal exit, an error, or
SIGINT, SIGTERM or SIGHUP kills the children and removes the temporary projects and the pnpm store.

The smoke needs `pnpm build` first, the npm registry for the examples' third-party dependencies, and ports 8787 and
8788 free.

### The consumer install

- **pnpm with `hoist: false` and a `virtualStoreDir` outside the project.** Node resolves an import from a package
  by walking up to the project's own `node_modules`, so with pnpm's default layout a package can import whatever the
  app installed. That was checked: `@restact/core` with `jose` removed from its `dependencies` still imported,
  because the app installs `jose` itself. With the two settings the same tarball fails at `import`. npm's flat layout
  hides an undeclared import the same way.
- **`@restact:registry` pointed at `http://127.0.0.1:9/`.** As of 2026-11-23 nobody owns the `@restact` scope on npm: the registry answers "Scope not found". A dependency
  the tarballs do not satisfy would otherwise resolve against the public registry and could install a stranger's
  package. With the dead registry it fails at `install`. `fetchRetries: 0` makes that failure immediate; with the
  default retries it took 70 s.
- **`minimumReleaseAge: 4320`.** The consumer install runs outside the repository's lockfile, so a third-party
  transitive range floats. The setting is the same 3-day window as the repository's (ADR 0001).
- **`--ignore-scripts`.** The code under test and the dependencies it floats to do not run install scripts on the
  runner.
- **A pnpm store per run**, outside the user's store.

### Alternatives

- Fixture apps written for the smoke. A second copy of the examples would drift from them. The examples are what a
  reader copies, so they are what the smoke runs.
- `npm install`. Its flat layout lets an undeclared import resolve.
- Its own CI job. See below.

### CI

The smoke is one step of the `ci` job, after `check:pack`, with a 5-minute timeout. It is a step and not a job for
the billing reason in ADR 0001: a hosted job bills by the rounded-up minute. It runs on every pull request and push to
`main` that is not docs-only, because a packaging break enters with a change to a package, its manifest or the build.

## Consequences

- `scripts/smoke-pack.test.mts` also holds the cases that must fail, each at its stage: a missing runner wasm
  (`deploy`), a missing `dist` file (`import`), an unresolvable `@restact` dependency (`install`), a `workspace:`
  range (`manifest`), an undeclared import (`import`), a taken port (`start`), a crashing handler (`deploy`, with its
  output) and a signal to the smoke process (children stopped, files removed).
- The smoke does not type-check the consumer and runs only on Node and Linux. Other runtimes stay with the runner and
  core smokes, and other operating systems with #113.
- It publishes nothing and adds no dependency.
- A change to an example's dependencies or to `src/server.ts` is exercised by the smoke.
