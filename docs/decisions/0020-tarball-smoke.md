# 0020. Tarball smoke

[Decision records](README.md) · [Packaging checks](../../CONTRIBUTING.md#additional-checks)

Status: Accepted, 2026-11-23, for #238. Approved by Nathan, 2026-11-23.

## Context

`pnpm check:pack` lists what each tarball holds. It does not install a tarball, so it cannot show that a consumer
outside the workspace gets a working package. A file missing from the tarball that the workspace still has, a
dependency a package imports but does not declare, and a `workspace:` range in a packed manifest all pass inside the
workspace and fail for a user. `packages/runner/test/pack-install.test.ts` installs the
runner's tarball only. Nothing is on npm yet, so for the other packages the first publish would be the first test.

## Decision

`pnpm smoke:pack` (`scripts/smoke-pack.mts`, run by `scripts/smoke-pack.test.mts`) packs all five packages and, for
each of the Hono and Express examples, installs all five tarballs in a fresh project under `os.tmpdir()`, outside
the workspace. The project's `package.json` holds the example's own runtime dependencies, with each `@restact/*`
pointed at its tarball. The script then runs these stages, and a failure carries the stage and the child's or pnpm's
output:

1. `pack`: `pnpm pack` of each package.
2. `manifest`: no `dependencies`, `peerDependencies` or `optionalDependencies` value in a packed manifest starts
   with `workspace:`.
3. `install`: `pnpm install --ignore-scripts` in the fresh project.
4. `import`: every `exports` entry of all five packages imports by package name, in a Node process with no
   environment but `PATH`. The same process checks that every file named in the runner's `gen/integrity.js` exists in
   the installed package and matches its hash. The wasm compiler and runner modules load only for a wasm verb, which
   the examples do not use, so this check is what covers them.
5. `start`: the example's `src/server.ts`, copied from `examples/`, runs on 8787 (Hono) or 8788 (Express). A port
   that is taken fails the stage, so the smoke cannot pass against a server from an earlier run.
6. `deploy`: an anonymous deploy gets 401, and a deploy with the printed bearer token succeeds.
7. `invoke`: the deployed verb answers 200 with its result.

Every stage except `manifest` has a deadline, and a child that exceeds it is killed with its process group. In a
process running `smoke()` or `packAll()`, a normal exit, an error, SIGINT, SIGTERM or SIGHUP, or a failed write to
stdout or stderr (a closed pipe makes the next write fail) kills the children, `pnpm pack` included, and removes the
temporary projects and the pnpm store.

The smoke needs `pnpm build` first, the npm registry for the examples' third-party dependencies, and ports 8787 and
8788 free.

### The consumer install

- **pnpm with `hoist: false` and a `virtualStoreDir` outside the project.** Node resolves an import from a package
  by walking up to the project's own `node_modules`, so with pnpm's default layout a package can import whatever the
  app installed. That was checked: `@restact/core` with `jose` removed from its `dependencies` still imported,
  because the app installs `jose` itself. With the two settings the same tarball fails at `import`. npm's flat layout
  hides an undeclared import the same way.
- **`@restact:registry` pointed at `http://127.0.0.1:9/`.** As of 2026-11-23 nobody owns the `@restact` scope on
  npm: the registry answers "Scope not found". A dependency the tarballs do not satisfy would otherwise resolve
  against the public registry and could install a stranger's package. With the dead registry it fails at `install`.
  The project sets `fetchRetries: 2` with waits of 100 ms to 1 s, so the refused lookup fails after 1.1 s. With
  pnpm's default retries it took 70 s. The setting applies to npm as well, so a flaky registry is retried twice.
- **`minimumReleaseAge` from the repository.** The consumer install runs outside the repository's lockfile, so a
  third-party transitive range floats. The project copies the `minimumReleaseAge*` keys from the root
  `pnpm-workspace.yaml`: the 3-day window of ADR 0001 (`4320`), and any `minimumReleaseAgeExclude` entry, so an
  urgent fix that ADR 0001 lets in through that entry reaches the smoke too. Blank and comment lines between the
  entries do not end a key. A `minimumReleaseAge` without a number on its line fails at `install`.
- **`--ignore-scripts`.** It stops install scripts. It does not stop code that is not in the lockfile: a floating
  transitive dependency runs at `import` and `start` with the CI host's filesystem and network. The smoke therefore
  must not run in the job that publishes (#3), where a credential would be in reach.
- **A pnpm store per run**, outside the user's store.

### Alternatives

- Fixture apps written for the smoke. A second copy of the examples would drift from them. The examples are what a
  reader copies, so they are what the smoke runs.
- `npm install`. Its flat layout lets an undeclared import resolve.
- Its own CI job. See below.

### CI

The smoke is one step of the `ci` job, after `check:pack`, with a 5-minute timeout. It is a step and not a job for
the reason in ADR 0001: a job of its own would repeat checkout, setup and install for under a minute of work. It
runs on every pull request and push to `main` that is not docs-only, because a packaging break enters with a change to
a package, its manifest or the build.

## Consequences

- `scripts/smoke-pack.test.mts` also holds the cases that must fail, each at its stage: a missing runner wasm
  (`import`), each of the wasm compiler and runner modules removed on its own (`import`), a missing `dist` file
  (`import`), an unresolvable `@restact` dependency (`install`), a `workspace:` range (`manifest`), an undeclared
  import (`import`), a taken port (`start`), a crashing handler (`deploy`, with its output), a signal to the smoke
  process (children stopped, files removed), a signal to a process running `packAll()` (`pnpm pack` stopped at
  once), a failing `pnpm pack` (`pack`, with the package name and its output), a closed stdout or stderr under
  `node:test` (`pnpm pack` and its descendants stopped) and the cooldown copy (a `minimumReleaseAge` without an
  integer fails at `install`; entries after a blank or comment line are kept).
- Two more must-fail cases cover the JSPI builds the runner now ships (#314 W5e, 2026-12-04): a missing
  `gen/js_runner_jspi/` module and a missing `gen/wasm_runner_jspi/` module, each at `import`.
- Two must-fail cases for a second copy of a core module (#334, 2026-12-24), one per runner: `import` also hashes every
  `.wasm` in the installed runner and fails when a file repeats a core module's bytes. `pnpm check:pack` makes the same
  check on each tarball (`scripts/core-copies.mts`). The core modules the JSPI builds share are covered by the cases that
  remove the synchronous builds' modules; the `gen/*_jspi/` cases remove the `conditional-host-import` ones.
- Two glue-hash must-fail cases: a changed `gen/js_runner.js` and a changed `gen/wasm_runner_jspi/wasm_runner_jspi.js`
  each fail at `import` with "does not match its hash".
- A third-party release that is older than the window can turn an unrelated pull request red, because the install
  floats. The failure names the stage and carries pnpm's output.
- The smoke does not type-check the consumer and runs only on Node and Linux. Other runtimes stay with the runner and
  core smokes, and other operating systems with #113.
- It publishes nothing and adds no dependency.
- A change to an example's dependencies or to `src/server.ts` is exercised by the smoke.

## Amendment, 2026-12-30: the process pool example

For ADR 0024 slice 9 ([#247](https://github.com/restact/restact-js/issues/247),
[#1031](https://github.com/restact/restact-js/pull/1031)).

- The smoke has a third application, `examples/process-pool-node`, a Hono server on the default process pool, on port
  8789. So the smoke needs 8787, 8788 and 8789 free.
- After `start`, the smoke judges the printed `containment`: `bubblewrap`, reach `test`, not `uncontained`.
- The test that starts it, 9f.L01, is skipped unless `RESTACT_PROOF_LIVE=1` and `RESTACT_BWRAP=1`, so `pnpm smoke:pack`
  starts no sandbox. The `ci` job runs it in a step of its own, guarded to the hosted image and held by a scope ([line
  C2](https://github.com/restact/restact-js/issues/247#issuecomment-8165599146)).
