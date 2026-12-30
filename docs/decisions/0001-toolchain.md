# 0001. Toolchain and CI

[Decision records](README.md) · [Development setup](../../CONTRIBUTING.md#set-up)

Status: Accepted, 2026-11-08, approved by Chris.

Amended 2026-11-29 for #15 (accepted by Nathan): the JSPI revisit. See the amendment of 2026-11-29 (#15).

Amended 2026-12-04 for #499 (approved by Chris): the Node 24 run is a job of its own, beside the coverage run.

Amended 2026-12-08 for #565: CI runs on `ubuntu-26.04`, and the runner reasoning no longer rests on billing.
See the amendment of 2026-12-08 (#565).

Amended 2026-12-08 for #567: a classify job replaces the workflow's paths filter, so `ci`, `test-node24`,
`conformance` and `lint` can be required checks. See the amendment of 2026-12-08 (#567) at the end.

Amended 2026-12-13 (accepted by Nathan): the JSPI revisit no longer keeps the synchronous build for Bun. See the
amendment of 2026-12-13 at the end.

## Context

restact-js runs untrusted verbs (QuickJS compiled to wasm, restactd's `js_runner.wasm`) for untrusted callers,
on Node, Deno, Bun and Cloudflare `workerd`. Two toolchain choices sit on that boundary. The WASI host the guest
links against decides what ambient authority a verb sees, and the draft gives it none (§capabilities). Every
build and development dependency is supply chain for code that enforces caller authority. The packages are
`private: true` and not on npm, so this record covers building, testing and CI. Publishing is out of scope.

## Decision

Node:

- `engines` is `>=22.18`, the first 22.x that strips TypeScript types without a flag, so Node runs our `.ts`
  directly in tests and scripts.
- `mise.toml` pins Node 22.23.4. Local development runs on the oldest supported major, so an API newer than the
  floor fails on a developer's machine first.
- CI runs the test step under Node 22 and again under Node 24. That is not one check run twice: wasm
  compilation, worker `terminate()` and JSPI are engine behaviour that differs between majors, and the pool's
  deadline depends on them. The Node 22 run (with coverage) is in the `ci` job and the Node 24 run is the
  `test-node24` job, side by side. Each takes about 16 minutes on a hosted runner, so in one job they came close
  to the timeout; as two jobs the second setup costs about half a minute and one more of the org's concurrent jobs.
  Work of a minute or less (the runtime and tarball smokes) stays a step of `ci`, since a job of its own would repeat
  checkout, setup and install for it.

Packages, build and tests:

- pnpm 12.15.0, restactd's version, with `minimumReleaseAge: 4320` (3 days in minutes). It matches Dependabot's
  cooldown and also covers versions that arrive through a manual `pnpm add` or a transitive range.
- typescript 7.0.2 with `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax` and
  `rewriteRelativeImportExtensions`. The middle two keep every source file runnable under Node's type
  stripping; the last lets source import `./x.ts` while `tsc` emits JS importing `./x.js`, plus `.d.ts`.
- node:test, built into Node, so tests add no dependency. Tests do not use `mock.timers`: the deadline tests
  (a wasm loop stopped at the deadline, a hung async import whose worker is replaced, and a late in-process
  result) need a real clock, and a faked clock would only show the fake works.
- @biomejs/biome 2.6.5 for lint and format, one binary with no plugin tree. Its `noRestrictedImports` rule
  confines `node:` imports to `src/node/`, `scripts/` and `test/`. The default entry of `@restact/runner` stays
  loadable on Deno, Bun, workerd and browsers, and a stray import fails lint rather than a workerd deploy. A
  `noRestrictedGlobals` rule confines `process`, `Buffer`, `require`, `__dirname`, `__filename` and `global` the
  same way, and `useNodejsImportProtocol` rejects bare `fs`-style imports.
- @types/node 22.19.0, a development dependency held at the Node 22 major to match `engines`; Dependabot ignores
  its major bumps.
- @bytecodealliance/jco 1.44.0 as a build-only devDependency. It transpiles `js_runner.wasm` at build, and `prepack`
  transpiles only when `gen/` is stale; the output ships in `gen/` and jco never reaches a user's install. ADR 0002 covers how that output
  is pinned and checked.
- workerd 1.20261029.1, a devDependency of `packages/runner`, pinned exactly and used by the runner's and the core's workerd smokes.
  Its install script is denied (`allowBuilds`): the harness runs the platform binary from the optional dependency,
  and the script's fallback downloads outside the lockfile.
- Our own deny-by-default WASI stubs, not `@bytecodealliance/preview2-shim`. The shim's Node build passes
  `process.env`, `argv` and `cwd` to the guest and starts a worker thread for stdio, and Deno and Bun resolve
  that build. The stubs give an empty environment and no preopens, drop stdout, send stderr to `onLog`, and seed
  `insecure-seed` from `crypto.getRandomValues`, so QuickJS hash seeds differ per instance and a verb cannot
  predict them to flood object-key hashes. ADR 0003 covers the runtime side.

A verb under these stubs sees no environment, files, arguments or working directory, only the imports the
embedder wired for its caller. A compromised dependency release waits out the 3-day window before it can install.

## CI runners

CI runs on GitHub-hosted `ubuntu-26.04` (Chris, 2026-11-08; the label pinned 2026-12-08). The repository is public, so
hosted minutes are not billed. The org has no self-hosted runner set for it. The real-time deadline tests here
need a runner with more than one shared CPU, which a hosted runner on a public repository gives (4 vCPUs).

`.github/workflows/slow.yml` runs the runner's `RESTACT_SLOW` interrupt test on `ubuntu-26.04`, outside pull request CI:
when the pinned runner or the test changes on main, weekly, and on demand. Its `conformance-pin` job, weekly and on
demand only, fails when the conformance pin is stale (ADR 0008, amendment line of 2026-12-22).

The label is pinned because the process executor's tests depend on the image: its AppArmor user-namespace setting
and the busybox and bubblewrap it serves (ADR 0024). A move to the next image is one PR that changes the label and
shows the run.

## Dependabot

`.github/dependabot.yml` covers two ecosystems with restactd's cooldowns. npm uses `default-days: 3`,
`semver-patch-days: 3`, `semver-minor-days: 5` and `semver-major-days: 7`. github-actions uses `default-days: 3`
only, since that ecosystem rejects the semver keys and a rejected key stops every ecosystem in the file. Both join
restactd's `weekly-tooling` multi-ecosystem group (weekly, Monday), so low-risk bumps arrive as one PR and one CI
run. jose has its own entry for `/packages/core` (allow list, own schedule and PR), and the root entry ignores it,
so its bumps are reviewed apart from the group. The jose and jco ignores name all three `update-types`, which leaves
security updates for those two packages on. Actions are pinned by commit SHA with the version in a comment.

## Alternatives considered

- preview2-shim: it hands the guest ambient authority and starts a thread, as above.
- Vitest or Jest: a dependency tree for what node:test already does.
- ESLint, typescript-eslint and Prettier: more packages, and typescript-eslint does not support TS 7 yet.
- A Node 20 floor: no unflagged type stripping, and Node 20 reached end of life on 2026-04-30.
- Both runs as steps of one job: about 31 minutes in series, close to any timeout that still catches a hang.
- A matrix over Node versions: the Node 22 leg also carries the lint, pack and runtime smokes, so the two legs
  are not the same job; two named jobs say so.
- A self-hosted runner: the restact org has none, and on a public repository it would run fork pull requests' code.

## Consequences

- Differences between Node 22 and 24 in wasm, workers or JSPI show up in CI, not in a user's report.
- We own the WASI surface. A jco or WASI interface bump can need stub changes the shim would have carried, and
  the WASI stub tests are the check.
- Lint has no type-aware rules such as floating-promise detection; `strict` and review cover that gap.
- A version under 3 days old does not resolve, a security fix included. An urgent fix goes in through a
  `minimumReleaseAgeExclude` entry in the same PR, with the reason in the PR description.

Revisit when:

- Node 22 reaches end of life on 2027-04-30: the floor and `mise.toml` move to 24, and the next even major becomes
  the second CI step.
- typescript-eslint supports TS 7: weigh its type-aware rules against Biome alone.
- JSPI ships unflagged in the floor major, which changes what the in-process driver can run.
- The first package is published: release tooling and npm provenance get their own record.
- GitHub retires `ubuntu-26.04` or ships a newer LTS image: the label moves in one PR.

## Amendment, 2026-11-29 (#15)

Accepted by Nathan 2026-11-29 for #15. It takes effect with PR-11 of the gap plan and replaces the revisit item "JSPI ships
unflagged in the floor major".

- #15 does not wait for the floor. `createRunner` checks for `WebAssembly.Suspending` and `WebAssembly.promising` at
  construction and selects the JSPI build where both exist (ADR 0003, amendment of 2026-11-29). The runner passes no
  engine flag, and the docs do not ask a host to pass one.
- Node 22, the floor, lacks `WebAssembly.Suspending` even behind `--experimental-wasm-jspi` (`jspi-run.test.ts`), so it
  runs the synchronous build until its end of life on 2027-04-30. Node 24 has it.
- CI's two Node steps therefore cover both modes: the Node 22 step the synchronous build, the Node 24 step JSPI mode. A
  case written for one mode skips on the other with the reason, as `jspi-run.test.ts` does. One test runs in both
  steps and asserts the mode each major is expected to have (Node 22 synchronous, Node 24 and later JSPI), so a change
  in engine behaviour fails the step instead of turning every case of one mode into a skip.
- No dependency is added. JSPI is the engine's, and its glue is jco output already in `gen/` (#314 W2).

Revisit when Node 22 reaches end of life: the floor moves to 24 and JSPI becomes the Node default, while the
synchronous build stays for Bun and for `asyncImports: false`. Revisit the synchronous build itself when no supported
runtime lacks JSPI.

## Amendment, 2026-12-08 (#565)

CI hygiene, with no change to what the jobs test.

- The repository is public, so hosted jobs are not billed. The arc-light move is dropped: arc-light serves only
  another org, and the restact org has no self-hosted runners. The limit that remains is the org's
  20-concurrent-job cap, which argues the same way as the billed minute did: fewer, longer jobs, so the cheap smokes
  stay steps of `ci`.
- `runs-on` is `ubuntu-26.04` in `ci.yml` and `slow.yml`, instead of `ubuntu-latest`.
- The ShellCheck download retries and has a transfer deadline. The apt steps carry a 5-minute timeout and keep the
  runner image's own retry and mirror-failover settings: the image sets a low retry count and a 15 s timeout on purpose,
  so a stalled mirror fails over fast. Tests are never retried.

## Amendment, 2026-12-08 (#567)

Required checks on `main`, with no change to what the jobs test.

- The workflow had `paths-ignore` for `docs/**` and `**/*.md` on both triggers. That cannot stay once checks are
  required: a workflow that does not start leaves its required checks pending on a docs-only pull request. It also meant
  a docs-only pull request never ran Biome, which checks Markdown (#326).
- A `classify` job (5-minute timeout, no install) lists the changed paths and runs `scripts/docs-only.mts`, whose own
  tests run first on every run. A change is docs-only when every path is under `docs/` or is Markdown outside
  `packages/`. Nothing under `packages/` is docs: a package README ships in its tarball and `check:pack` requires it,
  and package tests list some fixture directories. `LICENSE` is not docs-only either, since `check:pack` and the tarball
  smoke look for it in each tarball. An empty list, a first push, a history that lacks the base commit or any git error
  gives "false". So does a pull request whose base is not `main`: changing a pull request's base starts no new run, so
  checks classified against another base would follow it to main. Git runs with `core.quotePath=false`, so a non-ASCII
  path is classified by its real name.
- `ci`, `uid`, `test-node24`, `restactd-asset` and `conformance` need `classify` and run unless it says "true", also
  when it failed or an earlier job failed (`!cancelled()`). A skipped required job reports as passing, so a skip must come
  only from a docs-only answer. `conformance` also needs `restactd-asset`; if that one fails, `conformance` fails at the
  artifact download instead of being skipped.
- A `lint` job runs `biome check .` on every pull request and push, docs included. `ci` still runs `pnpm lint`, which
  adds the shell lint, so Biome runs twice on a code change at a cost of seconds.
- A push to `main` is classified against the previous head of `main`: a docs-only push skips the five heavy jobs and
  runs `classify` and `lint`. `slow.yml` has its own path filter, a weekly schedule and no required check, so it is
  unchanged.
- The required checks are the job names `ci`, `test-node24`, `conformance` and `lint`, set in the `main` ruleset after
  this change merges.

## Amendment, 2026-12-13

Accepted by Nathan 2026-12-13. It corrects the revisit item of the amendment of 2026-11-29 (#15), which kept the
synchronous build for Bun. Bun 1.4 has `WebAssembly.Suspending` and `WebAssembly.promising` (ADR 0013, amendment of
2026-12-13). The revisit item now reads:

Revisit when Node 22 reaches end of life: the floor moves to 24 and JSPI becomes the Node default, while the
synchronous build stays for `asyncImports: false`. Revisit the synchronous build itself when no supported runtime
lacks JSPI.

## Amendment, 2026-12-15 (#247)

Accepted by Nathan Byrd 2026-12-05 (ruling R33: the `RESTACT_UID` gate and a CI job under `sudo`; the runner image is the
repo's current pin, `ubuntu-26.04`). A `uid` job joins the heavy jobs, from slice 6c of ADR 0024.

- It runs on `ubuntu-26.04` and needs `classify`, as the other heavy jobs do. Its tests start slot processes under other
  uids by `setpriv`, which needs a host with four capabilities (ADR 0024 section 7), so it runs them under `sudo` as
  root of the runner's disposable VM, in copies of the workspace and of Node that root owns, with `GITHUB_ACTIONS=true`
  passed on the `sudo env` line.
  The five process-executor test files run in one step bounded by `systemd-run --scope` (512 tasks, 4 GiB, no swap) and
  `timeout`; the proof's live tests, which reach about 2 GiB resident, run in a second step of their own. The same five
  files run a second time as a non-root host (uid and gid 299000, started by `setpriv` with the four capabilities
  inheritable and ambient and the bounding set cut to them; ADR 0024 section 7, issue #671), and the whole proof
  (6c.R17) runs as that host in a step after it. The non-root steps first ran green on #686, 2026-12-15.
- It is a required check from 2026-12-15 (Nathan, after its first green run on #656): the required checks are `ci`,
  `test-node24`, `conformance`, `lint` and `uid`.

## Amendment, 2026-12-24 (#247)

The jobs of ADR 0024 slice 8, planned in [the slice's plan](../superpowers/plans/2026-12-22-247-slice-8-checks-and-guide.md)
and approved by Nathan in [his rulings](https://github.com/restact/restact-js/issues/247#issuecomment-8014183810).

- `presets-2404` in `ci.yml` runs on `ubuntu-24.04`, pinned, on every pull request and push that is not docs-only, with a
  90 minute limit. It is the only job on that image, where AppArmor stops the stock bubblewrap (ADR 0024 section 7). It
  is a job of its own and not a matrix on `uid`: a matrix runs as many jobs and would rename a required check.
- It becomes a required check after three green runs on `main`, and a maintainer changes the setting. On 2026-12-24
  the `main` ruleset does not require it.
- The `uid` job's limit goes from 85 to 120 minutes for the container, Alpine and no-user-namespace steps, and the
  `ci` job's from 30 to 60.
- `slow.yml` gains the job `destructive` on `ubuntu-26.04`: hostile children against both presets, weekly and by hand,
  never on a push or a pull request.

Amended 2026-12-28 (issue #319): `slow.yml` gains the job `external-arm64` on `ubuntu-24.04-arm`, weekly and by hand,
and it gates nothing (ADR 0042, X6).

## Amendment, 2026-12-30: the lines C1 and C2

[Approved by Nathan](https://github.com/restact/restact-js/issues/247#issuecomment-8165599146) on 2026-12-28, as
[slice 9's plan](../superpowers/plans/2026-12-27-247-slice-9-export.md) writes them, for every pull request and every
push to `main`, on GitHub-hosted machines. A changed flag, limit or image needs a new approval.

- C1, job `conformance`: the conformance leg on the process pool ([ADR 0008](0008-conformance-ci.md)). The job's limit
  goes from 30 to 60 minutes.
- C2, job `ci`: the live test of the tarball smoke on the process pool ([ADR 0020](0020-tarball-smoke.md)).
