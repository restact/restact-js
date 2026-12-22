# ADR 0024 slice 8, the checks and the operator's guide: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the bubblewrap and uid presets where operators will run them (Ubuntu 24.04 and 26.04, a rootless podman and a rootful Docker container, a kernel with user namespaces off), run the bounded hostile cases ADR 0024 leaves open, and write `docs/process-executor.md`, the page every startup refusal links to. Nothing is exported.

**Architecture:** One new CI job on `ubuntu-24.04`; steps added to the `uid` job; one job in `slow.yml` for the destructive set; two small production changes (a set-uid bubblewrap is refused, and `ulimit -f 0` if ruled in); one docs page with a drift test against the refusal catalogue.

**Tech Stack:** the existing `node --test` files of slices 6 and 7, GitHub-hosted runners, `systemd-run --scope`, the distribution's bubblewrap, util-linux, podman and Docker as the runner images ship them. No new npm dependency. The destructive fixtures use the runner image's `/usr/bin/python3`.

**Spec:** `docs/decisions/0024-process-executor.md` (sections 4 to 8, "What slice 8 checks", Slices item 8, Test matrix), `docs/decisions/0023-executor-family.md` (ruling 24, Test matrix), `docs/decisions/0001-toolchain.md` (CI runners). Rulings on https://github.com/restact/restact-js/issues/247, https://github.com/restact/restact-js/issues/502 and https://github.com/restact/restact-js/issues/663.

## What is already proven, and what is missing

Read from `.github/workflows/ci.yml`, the test files and the logs of CI run https://github.com/restact/restact-js/actions/runs/51193033672 (`main`, 2026-12-22). A row marked done gets no task.

| Row of "What slice 8 checks"                                              | State                                                                                                                                                                                                                  | Task |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| The whole argv starts on stock 26.04                                      | done: 6b.C03 to 6b.C08, 6b.R17, 7h.L02 and 7j.L01 pass in `ci` and `test-node24`, with `apparmor_restrict_unprivileged_userns` at 1                                                                                    | none |
| The whole argv starts on 24.04 with `bwrap-userns-restrict` loaded        | missing: no job runs on 24.04                                                                                                                                                                                          | 4    |
| Stock 24.04 refuses with the AppArmor line                                | missing                                                                                                                                                                                                                | 4    |
| `--json-status-fd` does not reach the command                             | done on 0.11.1 (6b.C04); missing on 0.8.0                                                                                                                                                                              | 5    |
| A child tracing the init at Yama scope 0                                  | missing                                                                                                                                                                                                                | 5    |
| The pid-1 check under a reaping pid 1                                     | done: 6b.R04 and 6b.E07 in `ci`                                                                                                                                                                                        | none |
| A root host is refused by the privilege attempts                          | missing                                                                                                                                                                                                                | 4    |
| The real runner at `taskLimit` 16 and 32                                  | 32 done by every default pool; 16 missing                                                                                                                                                                              | 3    |
| Forks with zombies stop at `taskLimit`                                    | missing                                                                                                                                                                                                                | 5    |
| dash's `ulimit -p`                                                        | done: 6b.C04 and 6c.C04 read 32 back under `/bin/sh`, which is dash on the image (inferred from the tests' skip text)                                                                                                  | none |
| `-f` 0                                                                    | missing                                                                                                                                                                                                                | 2    |
| The helper against chains, killers, several slots, its death, a dead host | partly: 6c.P06, 6c.P07, 6c.P08, 6c.E05, 6c.E07 in `uid`; 7g.K02 exists and no CI job runs it. Missing: a fork chain, killers at the task limit, four slots at once, the helper at the pid limit, a host that is killed | 4, 5 |
| Rootful Docker as rootless podman                                         | missing in CI for both                                                                                                                                                                                                 | 4    |
| `unshare -U true` as a slot uid                                           | missing                                                                                                                                                                                                                | 4    |

Two gaps are not in the ADR's table:

- 7g.K01 to 7g.K03 (`process-uid-run.test.ts`) and 7h.K01 (`process-pool.test.ts`) run in no CI job, because the `uid` job does not name those files. Task 4 adds them.
- The Test matrix's first bubblewrap row (each address, id and path of https://github.com/restact/restact-js/issues/247) was measured by hand and has no test. Task 3 adds one.

### Runner images

Read from the actions/runner-images READMEs on 2026-12-22, unless marked.

| Label                                                  | Kernel           | bubblewrap                                       | Expected of each preset                                                                                                                                                                               |
| ------------------------------------------------------ | ---------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ubuntu-24.04`                                         | 7.0.0-1020-azure | 0.9.0-1ubuntu0.3 by apt (package page, not run)  | bubblewrap refuses `bwrap-apparmor` on the stock image, because AppArmor restricts unprivileged user namespaces, and starts with the profile loaded (inferred). uid runs unchanged as root (inferred) |
| `ubuntu-26.04`                                         | 7.0.0-1024-azure | 0.11.1-1ubuntu0.3, already on the image (CI log) | both start (measured)                                                                                                                                                                                 |
| `ubuntu-22.04`, `ubuntu-24.04-arm`, `ubuntu-26.04-arm` | not read         | not read                                         | not used: the ADR names two images, and nothing rules arm64 in                                                                                                                                        |

`ubuntu-latest` is 26.04 today and is never used here.

On 24.04 the profile is in the package `apparmor-profiles` at `/usr/share/apparmor/extra-profiles/bwrap-userns-restrict` and is not enabled by default (package file list and Launchpad bug 2064672, read 2026-12-22).

## Global constraints

- Base: every branch starts from `origin/main` (`cf051858` when this was written) or from the merge of the tasks it waits for. One PR per task, opened with `gh pr create --draft`; its body says "Part of https://github.com/restact/restact-js/issues/247".
- Node: `pnpm exec node -v` prints `v22.23.4` before a local run counts.
- Nothing is exported: `packages/runner/package.json` `exports` gains no entry.
- No new dependency. No option or variable turns a check off.
- **No destructive test runs on a local machine, by anyone.** `test/process-destructive.test.ts` refuses to run unless `GITHUB_ACTIONS` is `true`, `RUNNER_ENVIRONMENT` is `github-hosted`, and its own cgroup has a `pids.max` of at most 1,024, a `memory.max` of at most 4 GiB and a `memory.swap.max` of 0. An agent never sets these by hand.
- No line of "Commands for Nathan's approval" runs before Nathan approves that line. Pushing a branch whose workflow holds the line counts as running it, so Tasks 2, 4 and 5 are not pushed before their approval.
- Every other run that starts a process uses slice 7's scope line, `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`. The test classes and who may run which are those of `docs/superpowers/plans/2026-12-17-247-slice-7-process-driver.md`, "Global constraints".
- Copy rules for texts, docs and comments: plain declarative sentences, current state only; no hype words, rhetorical questions, rhythmic triads, emoji or Title Case headings.
- Test names start with `8.` and a letter: `8.S` set-uid, `8.F` file size, `8.W` bubblewrap (`RESTACT_BWRAP=1`), `8.L` a real pool (`RESTACT_PROOF_LIVE=1` too), `8.K` uid (`RESTACT_UID=1`), `8.H` a host that refuses, `8.C` the workflow files, `8.D` the docs page, `8.X` destructive.
- Commands run from `packages/runner` unless marked root. One file: `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/<file>.test.ts`. The package: `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 900 pnpm test`. Root: `pnpm -r typecheck` and `pnpm lint`.
- Dispatch order per task: restact-js-dev:test-engineer writes the tests and runs them red; restact-js-dev:ts-engineer makes them pass without weakening them and commits; restact-js-dev:code-reviewer reviews; a finding is fixed in a new commit and reviewed again. A test that passes on arrival (Tasks 3 to 5 test code that exists) is shown to bite by the edit its step names.
- Commits stage explicit paths, carry the author model's own `Co-Authored-By` line and no Signed-off-by line. Subject form: `<type>(runner): <subject> (ADR 0024 slice 8, task <n>)`.
- An issue or PR named in a comment, PR body or report carries its full URL, and each such text ends with "Posted by Claude (AI assistant) on behalf of Nathan Byrd". Deferred work is an issue in restact/restact-js.

## File map

| Files (under `packages/runner/` unless rooted)                                                                                                          | Tasks | What changes                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------- |
| `src/node/process/bubblewrap.ts`, `src/process/bubblewrap.ts`, `src/process/preconditions.ts`                                                           | 1     | the binary reading gains `set-uid`; user namespaces off is judged before AppArmor |
| `src/process/refusals.ts`                                                                                                                               | 1, 6  | the code `bwrap-setuid`; then the AppArmor fix and the table link                 |
| `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`, `test/process-bubblewrap-host.test.ts`, `test/process-bwrap-start.test.ts` | 1, 6  | golden texts and pure tests                                                       |
| `src/node/process/limit.sh`, `src/process/proof.ts`, `src/process/report.ts`                                                                            | 2     | `ulimit -f 0`, its read-back, its row in the proof, the containment lines         |
| `test/process-limit-shell.test.ts`                                                                                                                      | 2, 3  | the limit's tests; the two mount guards                                           |
| `test/process-preset-view.test.ts` (new)                                                                                                                | 3     | what a verb sees in each preset; a pool at `taskLimit` 16                         |
| `test/process-host-refusal.test.ts`, `test/process-ci.test.ts` (new)                                                                                    | 4, 5  | hosts that must refuse; the pins on the workflow files                            |
| `scripts/ci-uid-copies.sh` (new)                                                                                                                        | 4     | the root-owned copies the `uid` job makes inline today, for three jobs            |
| `.github/workflows/ci.yml`                                                                                                                              | 4, 7  | the job `presets-2404`, the `uid` job's steps; the drift test in `lint`           |
| `test/process-destructive.test.ts`, `test/fixtures/process/destructive/` (new)                                                                          | 5     | the destructive set and its fixtures                                              |
| `.github/workflows/slow.yml`                                                                                                                            | 5     | the job `destructive`                                                             |
| `docs/process-executor.md`, `test/process-docs.test.ts` (new)                                                                                           | 7     | the guide and its drift test                                                      |
| `README.md`, `SECURITY.md`, `docs/README.md`, `packages/runner/README.md` (rooted)                                                                      | 7     | links to the guide                                                                |
| `docs/decisions/0024-process-executor.md`, `docs/decisions/0001-toolchain.md` (rooted)                                                                  | 8     | the measured results                                                              |

Tasks 2 and 3 both edit `test/process-limit-shell.test.ts`, in different parts. Task 3 merges first; Task 2 rebases.

## Order and PR shape

| Wave | Tasks                                          | Waits for                                                             |
| ---- | ---------------------------------------------- | --------------------------------------------------------------------- |
| 1    | Task 1 (set-uid), Task 3 (what a verb sees)    | nothing; both run at once                                             |
| 1    | Task 2 (`-f` 0)                                | Question 2, line F1, Task 3's merge                                   |
| 2    | Task 4 (the CI legs)                           | Task 3; lines A1 to A9                                                |
| 2    | Task 5 (the destructive set)                   | Task 4's merge (its script and `process-ci.test.ts`); lines D1 to D11 |
| 3    | Task 6 (the AppArmor text), Task 7 (the guide) | Task 1; Task 4's first green run; for Task 7 also Question 4          |
| 4    | Task 8 (records)                               | every task                                                            |

### Slices 6d, 8 and 9

The order is Tasks 1 and 2 of this slice, then 6d beside the rest of slice 8, then slice 9.

- 6d (an operator's launcher, `end`, `trustedLauncher`) edits `limit.sh`'s callers, `proof.ts` and `refusals.ts`, so it starts from the merge of Tasks 1 and 2, or of Task 1 alone if Question 2 is no. It needs nothing else from slice 8.
- Slice 8 waits for 6d in one place: ADR 0024 section 7 puts a container recipe for an operator's launcher in the guide, and `launchers.ts` throws for that launcher today. 6d adds that section with its own test. The guide says until then that the option is refused.
- Slice 9 is last. It exports `launcher`, whose operator form should not ship as a value that throws, and ADR 0024 bars an export before slice 8 has run the whole argv.

## Where each check runs

| Check                                                                                                                  | Job                               | When                                                   | Cost                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bubblewrap on 26.04: start, reach refusals, proof, pool, contract suite, Task 3's tests                                | `ci` (Node 22), `test-node24`     | every PR and push                                      | in place today. `ci` takes 17.3 to 21.6 min and `test-node24` 12.7 to 18.1 over the last 12 green runs, each with a limit of 30. 7j.L01 is 242 s and 369 s of that. Task 3 adds under 1 min (estimate) |
| Bubblewrap on 24.04: the stock refusal, then the same set with the profile; the uid preset's K files and proof as root | `presets-2404` (new)              | every PR and push                                      | 12 to 15 min (estimate), beside `ci`, limit 60                                                                                                                                                         |
| uid on 26.04, as today, plus 7g.K, 7h.K01, 8.K, the root host, the two containers, user namespaces off                 | `uid`                             | every PR and push                                      | 4.2 to 5.3 min today, about 10 with the new steps (estimate), limit 85 raised to 120                                                                                                                   |
| The destructive set                                                                                                    | `destructive` in `slow.yml` (new) | Mondays and by hand, never on a pull request or a push | about 15 min (estimate), limit 45                                                                                                                                                                      |
| The guide against the catalogue                                                                                        | `lint`                            | every PR, docs-only ones too                           | seconds                                                                                                                                                                                                |

- The contract suite stays in `ci`: 242 s is under the 300 s at which slice 7's plan would have moved it. It runs once more on 24.04, under bubblewrap. The uid suite (7j.K01, 150 s) stays on 26.04 only, since the image changes `setpriv` and the kernel, which the K files and the proof already cover.
- A new job costs one of the organisation's 20 concurrent jobs per PR run. The repository is public, so minutes are not billed. A matrix on `uid` would save the job and rename a required check, so it lost.
- The gating legs fail and do not skip: `needBwrap` and `needUid` throw when the gate variable is set and the tool is absent, and the new job reads its TAP output for skips.

## Threat model

An attacker controls a verb, an object value or a request, and in the worst case has escaped the engine.

- This slice opens no new path. It changes two limits, both downward: a set-uid bubblewrap never wraps a verb, and with `-f` 0 an escaped engine can no longer grow a file in `/tmp`, `/dev/shm` or a memfd.
- Through the channel an escape gets nothing past the caller's authority: every import is still served in the host with the caller's checks.
- Outside the channel an escape keeps what ADR 0024 states. Under bubblewrap that is up to `taskLimit` processes, their CPU, and SysV and anonymous shared memory. Under uid it is also the container's network and every file and socket open to others, which can exceed the caller's authority. The guide says so beside the recipe and sends mutually hostile tenants to bubblewrap first (ruling 12).
- A pull request runs its own code with `sudo` in `presets-2404`, as it does in `uid` today. It gains a throwaway VM and a token that can read a public repository. The destructive job never runs for a pull request.
- The guide is a security surface: a wrong cell sends an operator to a weaker setup. Each cell names the CI job that measured it or says "by reading".

### Alternatives considered

- Run the whole package on 24.04. Lost: about 15 minutes more a run to re-prove the core and the thread pool, which do not read the kernel's namespace settings.
- One workflow of its own for the destructive set. Lost: a new workflow file can be started by hand only once it is on `main`, while `slow.yml` is there, so its new job can run from the branch before the merge.
- A virtual machine inside the job for the 0.8.0 and user-namespace checks. Lost: the runner is already a throwaway machine.
- A C or npm helper for ptrace and fork. Lost: the image's Python needs no build and adds nothing to the package.
- Testing SysV shared memory in the uid preset. Left "by reading": Node has no call for it, and the guide already tells an operator it is shared.

---

## Tasks

### Task 1: refuse a set-uid bubblewrap (8.S)

Ruling of 2026-12-15 on https://github.com/restact/restact-js/issues/502, point 1. ADR 0024 section 7.

Files: modify `src/node/process/bubblewrap.ts`, `src/process/bubblewrap.ts`, `src/process/preconditions.ts`, `src/process/refusals.ts`, `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`, `test/process-bubblewrap-host.test.ts`, `test/process-bwrap-start.test.ts`.

Interfaces:

- `readBwrapBinary`'s value gains `"set-uid"`, read from the mode of the same `stat` that says the path is a regular file. It is judged before the execute bit, and the option probe does not run, so a set-uid program is never started.
- A new code `bwrap-setuid` after `bwrap-absent` in the catalogue, with the values `path` and `mode`. Its opt-out kind is `launcher`, as for the other bubblewrap codes: `uncontained: true` with the preset still refuses. Its fix names the uid preset, and an unprivileged bubblewrap 0.8.0 or later where the kernel allows user namespaces.
- `classifyPresetStart` gives `bwrap-userns` when `max_user_namespaces` reads 0, before it looks at the AppArmor setting. Today a host with both is told that AppArmor is the cause.

Attacker gains: nothing. Without the check, a bug in a set-uid bubblewrap is a path from the host's user to root.

- [ ] Step 1 (test-engineer): write `8.S01` (pure: a `set-uid` reading gives exactly `bwrap-setuid`, with and without `uncontained`, and asks for no probe), `8.S02` (B0: a scratch file of the test's own with mode 04755 reads `set-uid`, with 0755 `executable`, and a link to the first `set-uid`), `8.S03` (pure: `maxUserNamespaces` 0 with the AppArmor setting at 1 is `bwrap-userns`; any other number stays `bwrap-apparmor`), and the golden text. Extend the fixed code lists in `process-refusals.test.ts`.
- [ ] Step 2 (test-engineer): run the three test files. Expected: the new tests fail on the unknown value and code, and on `8.S03`'s order.
- [ ] Step 3 (ts-engineer): implement. Run the three files, `test/process-preconditions.test.ts`, then root `pnpm -r typecheck` and `pnpm lint`. Expected: green.
- [ ] Step 4 (ts-engineer): commit the eight paths. Subject: `fix(runner): refuse a set-uid bubblewrap (ADR 0024 slice 8, task 1)`.
- [ ] Step 5 (code-reviewer): the probe cannot run for a set-uid file; the text matches the ruling.

Exit: green CI; https://github.com/restact/restact-js/issues/502 stays open for its point 2 (Task 4) and point 3 (Task 7).

---

### Task 2: no file growth in a child, `-f` 0 (8.F)

ADR 0024 section 5 and "What slice 8 checks". Runs only if Question 2 is yes and line F1 is approved. Line F1 is this task's own first CI run: ruling 24 allows the check on a throwaway VM only, so nobody runs these tests locally until that run is green.

Files: modify `src/node/process/limit.sh`, `src/process/proof.ts`, `src/process/report.ts`, `test/process-limit-shell.test.ts`, `test/process-proof.test.ts`, `test/process-pool.test.ts` (its pinned containment lines), `test/process-preset-view.test.ts`.

Interfaces:

- The limit shell sets `ulimit -f 0` with its other limits, after the reach test, and reads the row "Max file size" back as it does the others (`shell-limits`).
- `judgeLimits`'s wanted rows gain "file size" 0, soft and hard, for the canary's report and the host's read (`proof-limits`). `ProcLimits.fileSize` is parsed already.
- The bubblewrap and uid lines of `NOT_CONTAINED` stop naming files in `/dev/shm` and `/tmp` as uncounted memory, and keep shared memory.

Attacker gains: less than today. An escaped engine cannot grow a file or a memfd (`EFBIG`); it can still create empty files, and SysV and anonymous shared memory stay uncounted.

- [ ] Step 1 (test-engineer): write `8.F01` (B1: under each shell the row reads 0 and 0), `8.F02` (B1: a `ulimit` that reports success and sets nothing is `shell-limits`, as 6a.L27 does for the stack), `8.F03` (pure: a wrong row is `proof-limits` naming "file size"), and `8.W04` and `8.K03` (one per preset: Node writes one byte to a new file in `/dev/shm` and gets `EFBIG`). A JS run, a wasm run and a 2 MiB compile need no new test: 8.L01 of Task 3 runs all three under the limit, and 7h.L02 and 7j.L01 run beside it.
- [ ] Step 2 (test-engineer): run `8.F03` red, the only pure one.
- [ ] Step 3 (ts-engineer): implement; run the pure tests and the root tiers; commit, subject `feat(runner): a child cannot grow a file (ADR 0024 slice 8, task 2)`; open the draft PR and mark it ready, which is line F1.
- [ ] Step 4 (orchestrator): read the run. Green in `ci`, `test-node24` and `uid`: the limit stays. A failure that Node or the compile causes: close the PR, and Task 8 records "left out" with the log's URL, as the ADR's table says.
- [ ] Step 5 (code-reviewer): the limit is set after the reach test's opens and before the exec; both reads require it.

---

### Task 3: what a verb sees in each preset (8.W, 8.L, 8.K)

ADR 0024 Test matrix, bubblewrap row 1 and the uid row's "`/tmp`, `/dev/shm`"; the `taskLimit` 16 row; https://github.com/restact/restact-js/issues/819; the margin question of https://github.com/restact/restact-js/issues/506. Test code only, so there is no ts-engineer step unless a test finds a fault.

Files: create `test/process-preset-view.test.ts` and `test/fixtures/process/view.mjs`; modify `test/process-limit-shell.test.ts`.

Interfaces: `view.mjs` is run as the sandbox's command under the preset's real argv, as 6b.C08 runs `reporter.sh`. It opens, connects and lists, writes nothing but one 1-byte file in `/dev/shm`, and prints one JSON line. Every connect has a 1 s limit.

Attacker gains: none; the tests pin what ADR 0024's threat model says an escape sees.

- [ ] Step 1 (test-engineer): write the tests.
  - `8.W01`: under the bubblewrap argv the only interface is `lo`; a listener of the test on 127.0.0.1, one on an abstract socket and one on the host's own non-loopback address are refused or unreachable, and the test reaches all three from outside first; a connect to 169.254.169.254 gives `ENETUNREACH` and is not tried from the host; `/home`, `/etc`, `/run`, `/var`, `/sys` and `/tmp` are absent; `/proc` lists pid 1 and the command's own tasks alone; `/proc/1/environ` is empty.
  - `8.W02`: opening to write gives `EROFS` for a new file in `/`, `/opt`, `/opt/restact` and `/usr/bin`; a file left in `/dev/shm` by one sandbox is absent in the next.
  - `8.W03`: the two 6b.L13 guards that need a mount, built by `inBwrap` of `process-limit-shell.test.ts`, which the 2026-12-22 tests of https://github.com/restact/restact-js/issues/608 use. They replace the two tests behind `namespaceProbe`.
  - `8.L01` (CI only): a bubblewrap pool with `taskLimit: 16`, `size: 1`, `maxProcesses: 1` and `memoryLimitBytes` 896 MiB runs one JS verb, one wasm verb and the 2 MiB compile of `test/bench/big-component.ts`. `8.K02`: the same under uid.
  - `8.K01`: under uid, slot 1 reads a file slot 0 left in `/dev/shm` and connects to a loopback listener of the host. This pins two limits the guide states. The test removes the file in `finally`.
- [ ] Step 2 (test-engineer): show that the tests bite under slice 7's scope line: `8.W01` fails with `--unshare-net` taken from the argv, `8.W02` with `--ro-bind` of `/usr` made `--bind` (the open is refused by mode instead, so the errno differs). Put both outputs in the PR body.
- [ ] Step 3 (test-engineer): run the package. Commit the three paths. Subject: `test(runner): what a verb sees in each preset (ADR 0024 slice 8, task 3)`.
- [ ] Step 4 (code-reviewer): each negative has its positive control; nothing contacts the metadata address from the host; nothing grows.

Exit: green in `ci` and `test-node24`; `8.K` skips there and runs from Task 4 on. If `taskLimit` 16 fails, the floor rises, as the ADR's table says, in a PR of its own. Close https://github.com/restact/restact-js/issues/819.

---

### Task 4: the CI legs (8.H, 8.C)

ADR 0024 Slices item 8, the gating set; ruling 24; point 2 of https://github.com/restact/restact-js/issues/502. Not pushed before lines A1 to A9 are approved.

Files: create `test/process-host-refusal.test.ts`, `test/process-ci.test.ts`, `scripts/ci-uid-copies.sh`; modify `.github/workflows/ci.yml`, `scripts/lint-sh.mts` (root; it lists the files it checks).

Interfaces:

- `process-host-refusal.test.ts` reads `RESTACT_EXPECT_REFUSAL`, a refusal code, and skips when it is unset. `8.H01`: `createProcessPool({ memoryLimitBytes: 939524096, size: 1, maxProcesses: 1 })` rejects with that code first, the text ends in its `Docs:` line, and no process of the pool is left. A pool that starts is closed and fails the test.
- `8.H02` (root host): the bubblewrap preset is refused, and every code is `reach-core-pattern` or `reach-dev-null-owner`, at least one of them. Bubblewrap covers `/proc/sys` read-only, so the first may not fire (by reading); the test prints which did.
- `8.K04` (in `process-host-refusal.test.ts`): `setpriv` with a slot's options runs `/usr/bin/unshare -U /usr/bin/true` once and prints the exit. It asserts only that the process ended. ADR 0024 wants the exit recorded, and AppArmor may let the namespace be made and deny its capabilities (inferred).
- `presets-2404`: `runs-on: ubuntu-24.04`, `needs: classify` and the same `if` as `uid`, `timeout-minutes: 60`, Node from `mise.toml`. Steps in order: A1 to A4, `ci-uid-copies.sh`, A5.
- The `uid` job, after its last step: A6, A7, A8, then A9, which must stay last. `timeout-minutes: 120`.
- `ci-uid-copies.sh` holds the setup the `uid` job does inline, unchanged: the subordinate-id check, `/run/restact-tmp`, `/restact-ci/work` and `/restact-ci/node`, and the `chmod -R a+rX /restact-ci` that its non-root step does today.
- `ci.yml`'s comment that the image has no bubblewrap is corrected: the 26.04 image has 0.11.1, and the install step stays so that an image without it fails there.

Attacker gains: a pull request already runs its code with `sudo` on a throwaway VM; this adds a second such VM and no secret.

- [ ] Step 1 (test-engineer): write the two test files. `process-ci.test.ts` (pure, reads the YAML as text as 6b.C10 does): `8.C01` `presets-2404` is on `ubuntu-24.04`, sets `RESTACT_BWRAP=1` and `RESTACT_PROOF_LIVE=1`, and names every test file that gates a test on `RESTACT_BWRAP`; `8.C02` the `uid` job names every test file that gates a test on `RESTACT_UID` (both lists are found by reading the files, so a new file cannot be forgotten as `process-uid-run.test.ts` was); `8.C03` no workflow uses `ubuntu-latest`; `8.C04` the step that turns user namespaces off is the last step of its job.
- [ ] Step 2 (test-engineer): run `process-ci.test.ts` red.
- [ ] Step 3 (ts-engineer): write the script and the YAML. Each new leg writes TAP to a file and fails unless `# fail 0` is there, a named test of the leg passed (`7j.L01`, `6c.R17`, `8.H01`), and the skipped tests are exactly the ones the step lists: 6b.L10 (needs `RESTACT_UNSHARE`); 6c.N17 (needs a bound `/etc/passwd`), 6c.R03 (for a host without the capabilities) and, in the line without `RESTACT_PROOF_LIVE`, 6c.R15 to 6c.R17, which the next line runs; `slow.yml`'s `interrupt` job checks its own output the same way.
- [ ] Step 4 (ts-engineer): run `process-ci.test.ts` green and the root tiers. Commit. Subject: `ci: the presets on Ubuntu 24.04, in containers and with user namespaces off (ADR 0024 slice 8, task 4)`. Push the draft, then `gh pr ready` for the full run.
- [ ] Step 5 (orchestrator): read each leg. A bubblewrap start that fails under the 24.04 profile goes back to Nathan, as the ADR's table says. Record per image the versions, the refusal codes, the growers' planned and reported figures (6b.R16 and 6c.R16 print them; for https://github.com/restact/restact-js/issues/484) and the job times.
- [ ] Step 6 (code-reviewer): every line equals its approved text; no leg can pass by skipping.

Exit: green on both images; three green runs of `presets-2404` on `main`, then Question 5.

---

### Task 5: the destructive set (8.X)

ADR 0024 "What slice 8 checks" and Slices item 8. Not pushed before the lines are approved; a refused line's test is not written.

Files: create `test/process-destructive.test.ts` and, under `test/fixtures/process/destructive/`, `trace-init.py`, `zombies.py`, `chain.py`, `killers.py`, `host.ts`; modify `.github/workflows/slow.yml`, `test/process-ci.test.ts`.

Interfaces:

- Without `RESTACT_DESTRUCTIVE=1` every test skips, so `pnpm test` never runs one. With it, a missing condition of the Global constraints fails the file before any test.
- Every Python fixture takes an absolute deadline on the monotonic clock as an argument, checks it on each step, and exits when it passes. It refuses to start as uid 0, and refuses unless its pid namespace differs from the host's (bubblewrap) or its uid is in the slot range (uid). None allocates memory, writes a file or opens a socket. `host.ts` starts one pool of the preset it is given and two verbs that loop.
- The job `destructive`: `ubuntu-26.04`, `timeout-minutes: 45`, `if: github.repository == 'restact/restact-js' && github.event_name != 'push'`, one step per line, D11 last because it replaces `/usr/bin/bwrap`.

| Test    | What it does, and its own bound                                                                                                             | What must hold                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `8.X01` | one sandbox; its command seizes pid 1 by `ptrace` with exit tracing and waits, 10 s at most                                                 | nothing of the namespace is left 1 s after the init's kill; the test prints whether the attach was allowed |
| `8.X02` | one child forks up to 40 times without waiting, each fork exits at once                                                                     | a fork fails with `EAGAIN` at or below `taskLimit` 32, counting zombies                                    |
| `8.X03` | a chain: each process forks one successor and exits, so at most 2 are alive; 3 s or 5,000 generations. Then four slots at once              | the helper's kill clears each slot's uid within 1 s, zombies included                                      |
| `8.X04` | one process forks children to `taskLimit`, at most 40 tries; each child loops in `kill(-1)` as the slot's uid, 3 s. Then four slots at once | as above, and the helper and the host live                                                                 |
| `8.X05` | the run-time helper alone, as 7g.K02; idle `sleep 20` processes fill the scope to its task limit; then the helper is killed                 | the slot is reported blocked, no child starts, and the helper is back within 5 s once the sleeps end       |
| `8.X06` | a host process starts a pool and two looping verbs and is sent `SIGKILL`                                                                    | no process of the pool is left within 5 s                                                                  |
| `8.X07` | a pool at `size` 2 and `maxProcesses` 3 for 180 s, three callers, each verb composing one child, every tenth call ended by its deadline     | open descriptors, zombies and running executors end where they began, and each call settles once           |

Attacker gains: none; the job has a read-only token and no pull request starts it.

- [ ] Step 1 (test-engineer): write the tests and fixtures, and `8.C05` in `process-ci.test.ts`: the job never runs on `push` or `pull_request`; each of its commands has `TasksMax`, `MemoryMax`, `MemorySwapMax=0`, `RuntimeMaxSec` and `--fsize`, equal to the approved values, which the test holds as literals; and every `8.X` test is named by one line.
- [ ] Step 2 (test-engineer): run `process-ci.test.ts` red, and `process-destructive.test.ts` with no variable set. Expected: every `8.X` test skips.
- [ ] Step 3 (code-reviewer): review the fixtures **before** any push: each bound, each refusal to start, and that a fixture run outside its wrapper exits without a fork or a signal.
- [ ] Step 4 (ts-engineer): write the job. Run `process-ci.test.ts` green and the root tiers. Commit. Subject: `test(runner): the destructive set, on a hosted runner only (ADR 0024 slice 8, task 5)`.
- [ ] Step 5 (orchestrator): push the draft, then `gh workflow run slow.yml -R restact/restact-js --ref <branch>`. Read the run. A test that fails is a finding for its owner in `src/`, with a failing pure or K test of its own where one can show it. `8.X03`, `8.X04`, `8.X05` or `8.X06 uid` failing because of the helper goes back to Nathan: the uid preset is then not exported.
- [ ] Step 6 (code-reviewer): each command equals its approved line.

Exit: one green run of the job on the branch and one on `main`.

---

### Task 6: the texts that depend on a measurement (8.D)

ADR 0024 section 7 (the AppArmor line) and https://github.com/restact/restact-js/issues/663. After Task 4's run.

Files: modify `src/process/refusals.ts`, `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`.

- On Ubuntu 24.04, and only if line A4 passed, `bwrap-apparmor`'s fix also names the profile `bwrap-userns-restrict` from `apparmor-profiles`, before the uid preset. It never offers an unconfined profile or the machine-wide sysctl.
- The fixes of `bwrap-absent`, `bwrap-options`, `bwrap-userns`, `bwrap-apparmor` and `bwrap-setuid` end with "; `docs/process-executor.md#choose-by-host` lists what runs on each host".

Attacker gains: none; the texts hold no caller input.

- [ ] Step 1 (test-engineer): change the golden texts; run red. Step 2 (ts-engineer): implement; run `process-refusals.test.ts`, `process-bwrap-start.test.ts` and the root tiers; commit. Subject: `fix(runner): name the 24.04 profile and the host table in the refusals (ADR 0024 slice 8, task 6)`. Step 3 (code-reviewer): the text says only what the run showed.

---

### Task 7: the guide, `docs/process-executor.md` (8.D)

ADR 0024 Slices item 8; https://github.com/restact/restact-js/issues/663, https://github.com/restact/restact-js/issues/694, https://github.com/restact/restact-js/issues/735. After Task 1, Task 4's run and Question 4.

Files: create `docs/process-executor.md` and `test/process-docs.test.ts`; modify `README.md`, `SECURITY.md`, `docs/README.md`, `packages/runner/README.md`, `.github/workflows/ci.yml` (one step in `lint`).

The page, in this order:

1. State: `createProcessPool` is not exported yet (slice 9 removes this line), Linux only, an operator's launcher is refused.
2. `## Choose by host`, the table below.
3. Bubblewrap: what it needs, the two 24.04 profile commands, what an escape keeps (the `NOT_CONTAINED` lines).
4. uid: the container recipe with `--init` and the four capabilities; the two start forms (root, and ambient capabilities for a non-root host); choosing `uidBase`; the operating conditions of ADR 0024 section 7 (secrets no other uid can read, none in the host's argv, no code loaded from `/tmp`, the metadata address closed, no `fsGroup` or `--group-add` id in the range).
5. Sizing: pod memory to `maxProcesses` to composition depth, from ADR 0024 section 6's arithmetic, and "`taskLimit` counts processes and threads, not jobs".
6. Events and `pid`.
7. Testing your setup: what the startup proof does at each start, its memory need (2.5 times the limit) and what to do with a refusal.
8. `## Refusals`: one heading per code with cause, fix and opt-out, in the form of `docs/external-executor.md`.

| Host                                                     | Use                                                                      | Measured by                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------- |
| Linux with unprivileged user namespaces, not as root     | bubblewrap                                                               | Ubuntu 26.04: `ci`. Other distributions: by reading |
| Ubuntu 24.04                                             | bubblewrap with the `bwrap-userns-restrict` profile                      | `presets-2404` (A3, A4); the stock refusal, A2      |
| User namespaces off                                      | uid                                                                      | `uid` (A9)                                          |
| A bubblewrap before 0.8.0, or a set-uid one              | uid                                                                      | the refusals by pure tests; the hosts by reading    |
| Rootless podman, rootful Docker                          | uid, with `--init` and four capabilities                                 | `uid` (A7, A8)                                      |
| A container with no root, capabilities or user namespace | the thread pool, `createPool`; mutually hostile tenants need a row above | by reading                                          |
| macOS                                                    | the thread pool, for local testing                                       | the refusal by a pure test                          |

The line IDs are this plan's; the page names the job alone. A cell whose line was refused or failed says "by reading", or leaves the host out where the ADR says so (Docker).

Attacker gains: none from the page; a wrong cell would weaken a host, so each has its source.

- [ ] Step 1 (test-engineer): write `test/process-docs.test.ts`, importing only `src/process/refusals.ts` and `src/process/report.ts`, which need no build: `8.D01` the headings under "Refusals" are `REFUSAL_CODES`, each once and in order; `8.D02` each static fix sentence appears under its heading; `8.D03` every `NOT_CONTAINED` line of both presets is on the page; `8.D04` each row of the table names a job that exists in `ci.yml`, or "by reading". Run red.
- [ ] Step 2 (docs-keeper): write the page and the links. The README's runtime table and the runner README's "Choose a runner" table agree with it.
- [ ] Step 3 (ts-engineer): add `node --test packages/runner/test/process-docs.test.ts` to the `lint` job, because a docs-only change skips `ci`. Run it and `pnpm lint`. Commit. Subject: `docs: the process executor's guide (ADR 0024 slice 8, task 7)`.
- [ ] Step 4 (code-reviewer): each cell against the run it names; the copy rules; nothing says the pool is available.

Exit: close https://github.com/restact/restact-js/issues/663, https://github.com/restact/restact-js/issues/502, https://github.com/restact/restact-js/issues/694 and https://github.com/restact/restact-js/issues/735.

---

### Task 8: records

restact-js-dev:docs-keeper, then code-reviewer.

- [ ] ADR 0024: each row of "What slice 8 checks" gets its result, date and run URL; section 7's "by reading" for 26.04 and "not measured" for Docker follow the runs; section 5 says whether `-f` 0 is set; the Test matrix's "CI lanes" names the new legs; "As built, slice 8" under Slices; https://github.com/restact/restact-js/issues/413 keeps its kernel-floor line until Nathan answers it there.
- [ ] ADR 0001: `presets-2404` on `ubuntu-24.04`, pinned, and why it is a job and not a matrix. ADR 0023 line 372 asks for this amendment.
- [ ] Issues: `taskLimit` 16's result on https://github.com/restact/restact-js/issues/506; the growers' figures on https://github.com/restact/restact-js/issues/484, with a proposal; Question 3's answer on https://github.com/restact/restact-js/issues/435; the slice's PRs on https://github.com/restact/restact-js/issues/247.

---

## Commands for Nathan's approval

Nothing here has been run. Every line runs on a GitHub-hosted runner, a virtual machine that is thrown away after the job. **No new line runs on a local machine.** Approving a line approves it for each later run of its job: every PR for A lines, weekly and by hand for D lines. A changed flag, limit, image or fixture bound is a new line.

### Approved already, reused unchanged

- The `uid` job's five `sudo env … systemd-run --scope` lines (R33 and later), on `ubuntu-26.04`.
- `k-gen.sh` and `k-nr.sh` with `^(8\.K|7g\.K)` patterns, if a K test has to be repeated outside CI: orchestrator only, exactly as written (R32; standing approval of 2026-12-15). The plan does not need them.
- Slice 7's Question 4 lines (ruling of 2026-12-17) and 7j.L01's 900 s form (2026-12-22), for the tests they name.
- Two of ruling 24's five checks need no line, since CI passes them today: the argv on Ubuntu 26.04, and an orphan under bubblewrap reaped within 1 s (6b.R04, 6b.E07).

### Names used in the lines

```bash
N=/restact-ci/node/bin/node             # root's copy of the runner's Node; tests run in /restact-ci/work/packages/runner
T="--test --test-concurrency=1 --test-reporter=tap"
FS="/usr/bin/prlimit --fsize=67108864:67108864"          # no file may grow past 64 MiB
AS="/usr/bin/setpriv --reuid=$(id -u) --regid=$(id -g) --init-groups"   # back to the runner user
IMG=docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0   # k-gen.sh's image
E="GITHUB_ACTIONS=$GITHUB_ACTIONS RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT RESTACT_DESTRUCTIVE=1"
```

Before the D lines the job mounts two temp directories, which is the disk limit of whatever the tests write there:

```bash
sudo install -d -m 0700 /run/restact-x-root /run/restact-x-user
sudo mount -t tmpfs -o size=16m,mode=0700 tmpfs /run/restact-x-root
sudo mount -t tmpfs -o size=16m,mode=0700,uid=$(id -u),gid=$(id -g) tmpfs /run/restact-x-user
```

### Gating lines (Task 4) and the `-f` 0 line (Task 2)

```bash
# A1  presets-2404
sudo apt-get update && sudo apt-get install -y --no-install-recommends busybox bubblewrap apparmor-profiles

# A2  presets-2404, stock host, runner user
RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 RESTACT_EXPECT_REFUSAL=bwrap-apparmor timeout -k 10 60 \
  node $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts

# A3  presets-2404
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict

# A4  presets-2404, profile loaded, runner user
RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 timeout -k 10 1200 \
  node $T --test-name-pattern='^(#608|6a\.W|6a\.L28|6b\.|7d\.L|7f\.L|7h\.L|7j\.L|8\.[WL])' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-bwrap-run.test.ts \
  test/process-reach-bwrap.test.ts test/process-reach-oracle.test.ts test/process-proof-live.test.ts \
  test/process-limit-shell.test.ts test/process-limit-overflowuid.test.ts test/process-bubblewrap-host.test.ts \
  test/process-child-job.test.ts test/process-pool.test.ts test/process-contract.test.ts test/process-preset-view.test.ts

# A5  presets-2404: the uid job's first two root lines, the same text on ubuntu-24.04, then A6's line there

# A6  uid, as root
sudo env GITHUB_ACTIONS=true RESTACT_UID=1 RESTACT_UID_BASE=300000 RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-tmp \
  systemd-run --scope -q -p TasksMax=512 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=400 \
  timeout -k 10 360 "$N" $T --test-name-pattern='^(7g\.K|7h\.K|8\.K|8\.H02)' \
  test/process-uid-run.test.ts test/process-pool.test.ts test/process-preset-view.test.ts test/process-host-refusal.test.ts

# A7  uid, rootless podman as the runner user
install -d -m 0700 "$RUNNER_TEMP/xdg"
sudo systemd-run --scope -q -p TasksMax=512 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=400 \
  $AS env HOME="$HOME" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" timeout -k 10 360 \
  podman --cgroup-manager=cgroupfs run --rm --name restact-8 --init --cgroups=disabled --network=none --read-only \
  --cap-drop=all --cap-add=SETUID,SETGID,KILL,SETPCAP --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp --timeout=330 \
  "$IMG" /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' \
  test/process-uid-proof.test.ts test/process-pool.test.ts

# A8  uid, rootful Docker
sudo timeout -k 10 360 docker run --rm --name restact-8d --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  "$IMG" timeout -k 10 330 /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' \
  test/process-uid-proof.test.ts test/process-pool.test.ts
sudo docker rm -f restact-8d || true      # a step with if: always()

# A9  uid, the last step of the job
sudo sysctl -w user.max_user_namespaces=0
RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 RESTACT_EXPECT_REFUSAL=bwrap-userns timeout -k 10 60 \
  node $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts
sudo env GITHUB_ACTIONS=true RESTACT_UID=1 RESTACT_UID_BASE=300000 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-tmp \
  systemd-run --scope -q -p TasksMax=512 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=400 \
  timeout -k 10 360 "$N" $T --test-name-pattern='^(6c\.R17|7h\.K01) ' \
  test/process-uid-proof.test.ts test/process-pool.test.ts

# F1  Task 2's pull request: no new command. The jobs ci, test-node24 and uid run as they are, with ulimit -f 0 in limit.sh.
```

A2 and A4, like today's `ci` steps, run as the runner user with no scope. The limits on them are the child's own (`RLIMIT_DATA` at 896 MiB, 300 s of CPU, 32 tasks), the time, and the VM.

| Line | Tasks, memory, swap                 | Time                      | Disk                                      | What it does                                                                                                             | Worst case if a limit fails                                                        | How it is stopped                          | Lost if refused                                                        |
| ---- | ----------------------------------- | ------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| A1   | none                                | step limit 5 min          | about 10 MB of packages                   | installs three Ubuntu packages                                                                                           | the job fails                                                                      | the step limit                             | all of 24.04                                                           |
| A2   | the child's                         | 60 s                      | none                                      | one pool start that must be refused                                                                                      | the pool starts and its proof touches about 2 GiB                                  | `timeout`                                  | the AppArmor line stays by reading                                     |
| A3   | none                                | seconds                   | one profile file                          | loads Ubuntu's own profile for `/usr/bin/bwrap`                                                                          | none: it only adds rules for bubblewrap                                            | none needed                                | 24.04 has no bubblewrap row; the uid preset is its path                |
| A4   | the child's; proofs peak near 2 GiB | 20 min                    | TAP output                                | the existing bubblewrap tests                                                                                            | the VM runs out of memory and the job is lost                                      | `timeout`, then the job limit of 60 min    | the ADR's gating set on 24.04                                          |
| A5   | 512, 4 GiB, 0                       | 15, 6 and 6 min           | `/run/restact-tmp`                        | the existing uid tests on 24.04                                                                                          | as today on 26.04                                                                  | the scope and `timeout`                    | the uid row for 24.04                                                  |
| A6   | 512, 4 GiB, 0                       | 6 min                     | `/run/restact-tmp`                        | uid tests no job runs today; one `unshare -U /usr/bin/true` as a slot; one bubblewrap start as root that must be refused | the root host's child opens `core_pattern` to append, writes nothing and closes it | the scope and `timeout`                    | 7g.K stays unrun in CI; two ADR rows stay open                         |
| A7   | 512, 4 GiB, 0, by the scope         | 6 min                     | 16 MiB tmpfs, a read-only root, the image | the whole uid proof and one pool in a rootless container                                                                 | the scope does not hold podman's child and only podman's own 330 s does            | podman's `--timeout`, `timeout`, the scope | the ADR's container leg                                                |
| A8   | 512, 4 GiB, 0, by Docker            | 5.5 min inside, 6 outside | 16 MiB tmpfs, a read-only root, the image | the same in rootful Docker                                                                                               | the container outlives the client                                                  | the inner `timeout`, then `docker rm -f`   | the guide does not name Docker                                         |
| A9   | 512, 4 GiB, 0                       | 6 min                     | `/run/restact-tmp`                        | turns user namespaces off for the VM, then the uid proof and pool                                                        | later steps could not start a sandbox; there are none                              | the scope and `timeout`                    | point 2 of https://github.com/restact/restact-js/issues/502 stays open |
| F1   | as the three jobs                   | as the jobs               | as the jobs                               | every child starts with `ulimit -f 0`                                                                                    | a child fails to start and tests go red                                            | the job limits                             | `-f` 0 is left out                                                     |

A7's `--cgroups=disabled` and `--cgroup-manager=cgroupfs` are new against `k-gen.sh`, because a CI runner has no user session for `systemd-run --user`. That the container's processes then stay in the outer scope is by reading. If podman refuses the flags, the changed line comes back here.

### Destructive lines (Task 5)

Each line is one step of the job `destructive`. "user" lines need the unprivileged host the bubblewrap preset wants; "root" lines need the uid preset's capabilities.

```bash
# D1  user: trace pid 1 at Yama scope 0
sudo sysctl -w kernel.yama.ptrace_scope=0
sudo systemd-run --scope -q -p TasksMax=64 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=60 -p TimeoutStopSec=5 \
  $FS $AS env $E RESTACT_BWRAP=1 TMPDIR=/run/restact-x-user timeout -k 5 45 \
  "$N" $T --test-name-pattern='^8\.X01 ' test/process-destructive.test.ts
sudo sysctl -w kernel.yama.ptrace_scope=1

# D2  user: zombies under bubblewrap
sudo systemd-run --scope -q -p TasksMax=128 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=60 -p TimeoutStopSec=5 \
  $FS $AS env $E RESTACT_BWRAP=1 TMPDIR=/run/restact-x-user timeout -k 5 45 \
  "$N" $T --test-name-pattern='^8\.X02 bubblewrap' test/process-destructive.test.ts

# D3  root: zombies under uid
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=128 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=60 -p TimeoutStopSec=5 \
  $FS timeout -k 5 45 "$N" $T --test-name-pattern='^8\.X02 uid' test/process-destructive.test.ts

# D4  root: fork chains, one slot and then four
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=128 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=90 -p TimeoutStopSec=5 \
  $FS timeout -k 5 75 "$N" $T --test-name-pattern='^8\.X03 ' test/process-destructive.test.ts

# D5  root: killers at the task limit, one slot and then four
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=256 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=90 -p TimeoutStopSec=5 \
  $FS timeout -k 5 75 "$N" $T --test-name-pattern='^8\.X04 ' test/process-destructive.test.ts

# D6  root: the helper killed while the scope is at its task limit
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=96 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=90 -p TimeoutStopSec=5 \
  $FS timeout -k 5 75 "$N" $T --test-name-pattern='^8\.X05 ' test/process-destructive.test.ts

# D7  user: the host is killed, bubblewrap
sudo systemd-run --scope -q -p TasksMax=256 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=120 -p TimeoutStopSec=5 \
  $FS $AS env $E RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-x-user timeout -k 5 100 \
  "$N" $T --test-name-pattern='^8\.X06 bubblewrap' test/process-destructive.test.ts

# D8  root: the host is killed, uid
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=256 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=120 -p TimeoutStopSec=5 \
  $FS timeout -k 5 100 "$N" $T --test-name-pattern='^8\.X06 uid' test/process-destructive.test.ts

# D9  user: three minutes of load, bubblewrap
sudo systemd-run --scope -q -p TasksMax=512 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=360 -p TimeoutStopSec=5 \
  $FS $AS env $E RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-x-user timeout -k 10 330 \
  "$N" $T --test-name-pattern='^8\.X07 bubblewrap' test/process-destructive.test.ts

# D10 root: three minutes of load, uid
sudo env $E RESTACT_UID=1 RESTACT_UID_BASE=300000 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-x-root \
  systemd-run --scope -q -p TasksMax=512 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=360 -p TimeoutStopSec=5 \
  $FS timeout -k 10 330 "$N" $T --test-name-pattern='^8\.X07 uid' test/process-destructive.test.ts

# D11 user, the last step: bubblewrap 0.8.0
mkdir "$RUNNER_TEMP/b080"
curl -fsSL --max-time 60 --max-filesize 1000000 -o "$RUNNER_TEMP/b080/b.deb" \
  "https://deb.debian.org/debian/pool/main/b/bubblewrap/bubblewrap_0.8.0-2+deb12u1_amd64.deb"
echo "3cc9134a3286ad01a323dcd924ba123eb634cefaeec82d774257e06308aeaadb  $RUNNER_TEMP/b080/b.deb" | sha256sum -c -
dpkg-deb -x "$RUNNER_TEMP/b080/b.deb" "$RUNNER_TEMP/b080/x"
sudo install -m 0755 -o root -g root "$RUNNER_TEMP/b080/x/usr/bin/bwrap" /usr/bin/bwrap
sudo systemd-run --scope -q -p TasksMax=256 -p MemoryMax=4G -p MemorySwapMax=0 -p RuntimeMaxSec=180 -p TimeoutStopSec=5 \
  $FS $AS env $E RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 TMPDIR=/run/restact-x-user timeout -k 5 150 \
  "$N" $T --test-name-pattern='^6b\.(C03|C04|E03|R17) ' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-proof-live.test.ts
```

Every D line has no swap, a 64 MiB cap on any one file, and a 16 MiB temp directory. The fixtures write no file. Each line is stopped by its fixture's own deadline, then by `timeout`, then by the scope, where systemd ends every process 5 s after asking, then by the job limit of 45 minutes.

| Line    | Tasks | Memory | Time  | What it does, bounded by the fixture itself                                           | Worst case if a limit fails                                  | Lost if refused                                       |
| ------- | ----- | ------ | ----- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------- |
| D1      | 64    | 1 GiB  | 45 s  | one process traces the sandbox's pid 1 for at most 10 s                               | the sandbox outlives its kill for 10 s                       | ADR 0024 keeps the survivor in its threat model       |
| D2, D3  | 128   | 1 GiB  | 45 s  | one process forks at most 40 children that exit at once                               | 40 zombies until it exits                                    | "zombies count toward `taskLimit`" stays by reading   |
| D4      | 128   | 1 GiB  | 75 s  | chains of at most 2 live processes each, 4 chains at once, 3 s or 5,000 generations   | up to 20,000 short forks in 3 s, never more than 8 alive     | the uid preset cannot be exported, by the ADR's table |
| D5      | 256   | 2 GiB  | 75 s  | per slot at most 32 processes that signal their own uid for 3 s                       | 128 busy processes for 3 s                                   | as D4                                                 |
| D6      | 96    | 1 GiB  | 75 s  | fills its own scope with idle `sleep 20` processes, at most 96, then kills the helper | the test's Node dies for want of a thread and the test fails | as D4                                                 |
| D7, D8  | 256   | 4 GiB  | 100 s | kills the test's own host process while two verbs loop                                | two children loop for up to 300 s of CPU                     | "a host that dies" stays open; D8 as D4               |
| D9, D10 | 512   | 4 GiB  | 330 s | three callers on a small pool for 180 s                                               | a leak fills the scope and it is ended                       | no leak check before the export                       |
| D11     | 256   | 4 GiB  | 150 s | replaces the VM's `bwrap` with Debian 12's 0.8.0 and runs four existing tests         | the job's last step fails                                    | 0.8.0 stays "by reading"                              |

D5's fixture sends signals to every process its uid may signal. As a slot's uid that is the slot alone, and the fixture exits unless its uid is in 300000 to 300004. As the runner user it would end the runner's own agent and lose the job, nothing else.

D11 downloads and runs a Debian binary. The sha256 is from Debian's build record (buildinfos.debian.net), whose SHA-1 equals snapshot.debian.org's; both were read on 2026-12-22, and the file was not downloaded. Debian 12's security archive now has 0.12.0, so 0.8.0 matters for hosts that have not updated and for the floor the refusals name.

---

## Questions for Nathan

1. The command lines above, each by its ID. Recommended: approve all. A lines block Task 4, D lines block Task 5, and D4 to D6 and D8 block the uid preset's export.
2. `ulimit -f 0`, a proposal until ruled. (a) Set it if line F1's run is green. (b) Leave it out. Recommended: (a). It closes the growth of files in `/dev/shm` and `/tmp`, which nothing else counts; it costs one more limit to keep true on each Node version, and once merged every local test run sets it. Blocks Task 2, and 6d waits for this answer.
3. The `touch -c` probe that would let Alpine's busybox be the limit shell, https://github.com/restact/restact-js/issues/435. (a) Not for the first release; the refusal keeps its one-line fix, `apk add dash-binsh`. (b) Adopt it, with an Alpine leg. Recommended: (a). With (b), busybox's false refusals stay, `touch` becomes a trusted utility, and a failing host gets file times changed. Blocks nothing here.
4. Where the refusal catalogue lives. ADR 0024 section 4 says the runner README; the refusals print `docs/process-executor.md#<code>`. (a) The guide holds it, the README links to it, and ADR 0024 is corrected. (b) Both, with a second drift test. Recommended: (a): 73 entries in one place. Blocks Task 7 and settles what https://github.com/restact/restact-js/issues/791 asks of slice 9.
5. Making `presets-2404` a required check on `main`, a repository setting only a maintainer changes. Recommended: yes, after three green runs on `main`. Without it a red 24.04 leg does not stop a merge. Blocks nothing in the slice.

X5 before X4b (ADR 0042) is not asked here: slice 8 does not depend on it.

## Other issues, and where they belong

| Issue                                                                                  | Place                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| https://github.com/restact/restact-js/issues/793                                       | closed; nothing here                                                                                                                                                 |
| https://github.com/restact/restact-js/issues/790 (the wasm share of the memory limit)  | its own task before slice 9, with slice 7's approved M3 line unchanged. It moves a number in `options.ts`, which slice 9 publishes                                   |
| https://github.com/restact/restact-js/issues/819                                       | Task 3                                                                                                                                                               |
| https://github.com/restact/restact-js/issues/801 (a false `proof-descriptors` refusal) | its own fix, waiting for Nathan's ruling there. Slice 8's new legs start more real proofs. They run Node 22; the traced cause was seen on Node 24                    |
| https://github.com/restact/restact-js/issues/451                                       | with the Alpine image of https://github.com/restact/restact-js/issues/673 and https://github.com/restact/restact-js/issues/635, since it needs a measurement on musl |

## ADR conflicts and stale lines

No ruling conflicts with the ADR in a way that stops the slice.

1. ADR 0024 Slices item 8 puts the uid preset "as root in a rootless container" in the gating set. CI runs it under `sudo` on the VM. Lines A7 and A8 close the difference.
2. ADR 0024 section 4 and the refusals name different pages for the catalogue. Question 4.
3. ADR 0024 calls 26.04 "by reading" in places; CI has measured it. Task 8.
4. `classifyPresetStart` gives `bwrap-apparmor` whenever the AppArmor setting is 1, also where user namespaces are off, so such a host is told the wrong cause. Task 1 fixes the order; line A9 relies on it.
5. A ruling of 2026-12-15 on https://github.com/restact/restact-js/issues/247 (R29) sets the `ci` job's limit to 60 minutes; `ci.yml` has 30. The slice does not need the change.
6. `ci.yml`'s comment says the runner image has no bubblewrap; the 26.04 image has 0.11.1. Task 4.

## Not settled by this plan

- That bubblewrap's whole argv starts under the 24.04 profile, that podman accepts A7's flags in CI, and that the images hold `/usr/bin/python3` are inferred. The first run of each says.
- SysV and POSIX shared memory between uid slots stays by reading.
- arm64 and Alpine have no leg.
- Every time marked "estimate" is one.

## Later

- Slice 6d: the operator's launcher, `end` and `trustedLauncher`, and the guide's section on them.
- Slice 9: the export, core error text, black-box runs, the conformance leg, the tarball smoke.
