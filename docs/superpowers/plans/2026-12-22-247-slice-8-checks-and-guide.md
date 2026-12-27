# ADR 0024 slice 8, the checks and the operator's guide: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the bubblewrap and uid presets where operators will run them (Ubuntu 24.04 and 26.04, a rootless podman and a rootful Docker container, a kernel with user namespaces off), run the bounded hostile cases ADR 0024 leaves open, and write `docs/process-executor.md`, the page every startup refusal links to. Nothing is exported.

**Architecture:** One new CI job on `ubuntu-24.04`; steps added to the `uid` job; one job in `slow.yml` for the destructive set; three short scripts that every new command goes through (a check that the machine is a hosted runner, a check of the command's own limits, and the scope that sets them); two small production changes (a set-uid bubblewrap is refused, and `ulimit -f 0` if ruled in); one docs page with a drift test against the refusal catalogue.

**Runtimes:** Node on Linux. Nothing here changes `createPool`, Deno, Bun or workerd.

**Tech Stack:** the existing `node --test` files of slices 6 and 7, GitHub-hosted runners, `systemd-run --scope`, the distribution's bubblewrap, util-linux, podman and Docker as the runner images ship them. No new npm dependency. The destructive fixtures use the runner image's `/usr/bin/python3`.

**Spec:** `docs/decisions/0024-process-executor.md` (sections 4 to 8, "What slice 8 checks", Slices item 8, Test matrix), `docs/decisions/0023-executor-family.md` (ruling 24, Test matrix), `docs/decisions/0001-toolchain.md` (CI runners). Rulings on https://github.com/restact/restact-js/issues/247, https://github.com/restact/restact-js/issues/502 and https://github.com/restact/restact-js/issues/663.

## What is already proven, and what is missing

Read from `.github/workflows/ci.yml`, the test files and the logs of CI run https://github.com/restact/restact-js/actions/runs/51193033672 (`main`, 2026-12-22). A row marked done gets no task.

| Row of "What slice 8 checks"                                              | State                                                                                                                                                                                                                                                         | Task      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| The whole argv starts on stock 26.04                                      | done: 6b.C03 to 6b.C08, 6b.R17, 7h.L02 and 7j.L01 pass in `ci` and `test-node24`, with `apparmor_restrict_unprivileged_userns` at 1                                                                                                                           | none      |
| The whole argv starts on 24.04 with `bwrap-userns-restrict` loaded        | missing: no job runs on 24.04                                                                                                                                                                                                                                 | 4         |
| Stock 24.04 refuses with the AppArmor line                                | missing                                                                                                                                                                                                                                                       | 4         |
| `--json-status-fd` does not reach the command                             | done on 0.11.1 (6b.C04); missing on 0.8.0                                                                                                                                                                                                                     | 5b        |
| A child tracing the init at Yama scope 0                                  | missing                                                                                                                                                                                                                                                       | 5a        |
| The pid-1 check under a reaping pid 1                                     | done: 6b.R04 and 6b.E07 in `ci`                                                                                                                                                                                                                               | none      |
| A root host is refused by the privilege attempts                          | missing                                                                                                                                                                                                                                                       | 4         |
| The real runner at `taskLimit` 16 and 32                                  | 32 done by every default pool; 16 missing                                                                                                                                                                                                                     | 3         |
| Forks with zombies stop at `taskLimit`                                    | missing                                                                                                                                                                                                                                                       | 5a        |
| dash's `ulimit -p`                                                        | done: 6b.C04 and 6c.C04 read 32 back under `/bin/sh`, which is dash on the image (inferred from the tests' skip text)                                                                                                                                         | none      |
| `-f` 0                                                                    | missing                                                                                                                                                                                                                                                       | 2         |
| The helper against chains, killers, several slots, its death, a dead host | partly: 6c.P06, 6c.P07, 6c.P08, 6c.E05, 6c.E07 in `uid`; 7g.K02 exists and no CI job runs it. Missing: a fork chain, killers at the task limit and at the pid limit, four slots at once, the helper's death and start at the pid limit, a host that is killed | 4, 5a, 5b |
| Rootful Docker as rootless podman                                         | missing in CI for both                                                                                                                                                                                                                                        | 4         |
| `unshare -U true` as a slot uid                                           | missing                                                                                                                                                                                                                                                       | 4         |

Two gaps are not in the ADR's table:

- 7g.K01 to 7g.K03 (`process-uid-run.test.ts`) and 7h.K01 (`process-pool.test.ts`) run in no CI job, because the `uid` job does not name those files. Task 4 adds them.
- The Test matrix's first bubblewrap row (each address, id and path of https://github.com/restact/restact-js/issues/247) was measured by hand and has no test, and its uid row names IPC, which has none either. Task 3 adds both.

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
- **No destructive test runs on a local machine, by anyone.** With `RESTACT_DESTRUCTIVE=1`, `test/process-destructive.test.ts` first runs the script `ci-hosted-only.sh` (text in "The scripts") and then reads its own cgroup, and fails before any test unless the script exits 0, `pids.max` is at most 512, `memory.max` is at most 4 GiB and `memory.swap.max` is 0. The script needs a virtual machine and the hosted image's own file, which no exported variable supplies; "The scripts" names the one other machine that passes it.
- The first command of every line is `ci-hosted-only.sh`, or `ci-uid-copies.sh`, whose own first command it is. The call is written out, with no name of its own in it. A step that changes the machine and is not setup puts it back by `trap ... EXIT`.
- No line of "Commands for Nathan's approval" runs before Nathan approves that line. Pushing a branch whose workflow holds the line counts as running it, so Tasks 2, 4, 5a and 5b are not pushed before their approval, and Task 0b not before that of the texts G, L and B.
- Every other run that starts a process uses slice 7's scope line, `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`. The test classes and who may run which are those of `docs/superpowers/plans/2026-12-17-247-slice-7-process-driver.md`, "Global constraints".
- Copy rules for texts, docs and comments: plain declarative sentences, current state only; no hype words, rhetorical questions, rhythmic triads, emoji or Title Case headings.
- Test names start with `8.` and a letter: `8.S` set-uid, `8.F` file size, `8.W` bubblewrap (`RESTACT_BWRAP=1`), `8.L` a real pool (`RESTACT_PROOF_LIVE=1` too), `8.K` uid (`RESTACT_UID=1`), `8.H` a host that refuses, `8.C` the workflow files, `8.D` the docs page, `8.X` destructive.
- Commands run from `packages/runner` unless marked root. One file: `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/<file>.test.ts`. The package: `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 900 pnpm test`. Root: `pnpm -r typecheck` and `pnpm lint`.
- Dispatch order per task: restact-js-dev:test-engineer writes the tests and runs them red; restact-js-dev:ts-engineer makes them pass without weakening them and commits; restact-js-dev:code-reviewer reviews; a finding is fixed in a new commit and reviewed again. A test that passes on arrival is shown to bite: in Task 3 by the edit its step names, in Tasks 4, 5a and 5b, whose `8.H`, `8.K` and `8.X` tests run on a hosted runner only, by the control inside each test.
- Commits stage explicit paths, carry the author model's own `Co-Authored-By` line and no Signed-off-by line. Subject form: `<type>(runner): <subject> (ADR 0024 slice 8, task <n>)`.
- An issue or PR named in a comment, PR body or report carries its full URL, and each such text ends with "Posted by Claude (AI assistant) on behalf of Nathan Byrd". Deferred work is an issue in restact/restact-js.

## File map

| Files (under `packages/runner/` unless rooted)                                                                         | Tasks         | What changes                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------ |
| `src/node/process/bubblewrap.ts`, `src/process/bubblewrap.ts`, `src/process/preconditions.ts`                          | 1             | the binary reading gains `set-uid`; user namespaces off is judged before AppArmor                |
| `src/process/refusals.ts`                                                                                              | 1, 6          | the code `bwrap-setuid`; then the AppArmor fix and the table link                                |
| `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`                                            | 1, 6          | golden texts                                                                                     |
| `test/process-bubblewrap-host.test.ts`, `test/process-bwrap-start.test.ts`                                             | 1             | pure and B0 tests                                                                                |
| `src/node/process/limit.sh`, `src/process/proof.ts`, `src/process/report.ts`                                           | 2             | `ulimit -f 0`, its read-back, its row in the proof, the containment lines                        |
| `test/process-proof.test.ts`, `test/process-pool.test.ts`                                                              | 2             | the proof's row; the pinned containment lines                                                    |
| `test/process-limit-shell.test.ts`                                                                                     | 2             | the limit's tests                                                                                |
| `test/process-preset-view.test.ts` (new)                                                                               | 3, 2          | what a verb sees in each preset, a pool at `taskLimit` 16; then the two `EFBIG` tests            |
| `test/fixtures/process/view.mjs` (new)                                                                                 | 3             | the command that looks                                                                           |
| `scripts/ci-hosted-only.sh`, `scripts/ci-own-limits.sh`, `scripts/ci-bounded.sh` (new), `scripts/lint-sh.mts` (rooted) | 0b            | the texts G, L and B; the shell lint checks every `.sh` in `scripts/`                            |
| `scripts/ci-uid-copies.sh` (new, rooted)                                                                               | 4             | the `uid` job's setup, for three jobs                                                            |
| `test/process-host-refusal.test.ts` (new)                                                                              | 4             | hosts that must refuse                                                                           |
| `test/process-ci.test.ts` (new)                                                                                        | 0b, 4, 5a, 5b | the scripts' tests; then the pins on the workflow files                                          |
| `.github/workflows/ci.yml` (rooted)                                                                                    | 0, 4, 7       | the `ci` job's limit; the job `presets-2404` and the `uid` job's steps; the drift test in `lint` |
| `test/process-destructive.test.ts`, `test/fixtures/process/destructive/` (new)                                         | 5a, 5b        | the destructive set and its fixtures                                                             |
| `.github/workflows/slow.yml` (rooted)                                                                                  | 5a, 5b        | the job `destructive`                                                                            |
| `docs/process-executor.md` (rooted), `test/process-docs.test.ts` (new)                                                 | 7             | the guide and its drift test                                                                     |
| `README.md`, `SECURITY.md`, `docs/README.md` (rooted), `README.md`                                                     | 7             | links to the guide                                                                               |
| `docs/decisions/0024-process-executor.md`, `docs/decisions/0001-toolchain.md` (rooted)                                 | 8             | the measured results                                                                             |

## Order and PR shape

| Wave | Tasks                                 | Waits for                                                                                                    |
| ---- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1    | Task 0 (the `ci` job's limit)         | nothing; it merges first                                                                                     |
| 1    | Task 0b (the three scripts)           | Question 1 for the texts G, L and B                                                                          |
| 1    | Task 1 (set-uid)                      | nothing                                                                                                      |
| 1    | Task 3 (what a verb sees)             | Task 0's merge, because it adds to the `ci` job                                                              |
| 1    | Task 2 (`-f` 0)                       | Question 2, line F1, the merges of Task 0b, whose scripts F1 calls, and of Task 3                            |
| 2    | Task 4 (the CI legs)                  | the merges of Tasks 0b, 1 and 3; lines S1 and A1 to A7. Line A7 expects the order of checks that Task 1 sets |
| 2    | Task 5a (hostile fixtures)            | Task 4's merge (`ci-uid-copies.sh` and the pins in `process-ci.test.ts`); lines D1, D3 and D4                |
| 2    | Task 5b (pool runs, bubblewrap 0.8.0) | Task 5a's merge; lines D2, D5 and D6                                                                         |
| 3    | Task 6 (the refusal texts)            | Task 1; Task 4's first green run                                                                             |
| 3    | Task 7 (the guide)                    | Task 6's merge, because 8.D02 compares the guide with those texts; Question 4                                |
| 4    | Task 8 (records)                      | every task                                                                                                   |

### Slices 6d, 8 and 9

The order is Tasks 0, 0b, 1, 2 and 3 of this slice, then 6d beside the rest of slice 8, then slice 9.

- 6d (an operator's launcher, `end`, `trustedLauncher`) edits `limit.sh`'s callers, `proof.ts` and `refusals.ts`, so it starts from the merge of Tasks 1 and 2, or of Task 1 alone if Question 2 is no. It needs nothing else from slice 8.
- 6d and Task 6 both edit `refusals.ts` and `refusal-texts.json`. The one that merges second rebases. Task 6 changes five texts only, so where both are ready Task 6 merges first and 6d rebases.
- The drift test 8.D01 wants one heading in the guide per refusal code. If 6d merges after Task 7, 6d adds the headings of its own codes; if before, Task 7 writes them with the rest.
- Slice 8 waits for 6d in one place: ADR 0024 section 7 puts a container recipe for an operator's launcher in the guide, and `launchers.ts` throws for that launcher today. 6d adds that section with its own test. The guide says until then that the option is refused.
- Slice 9 is last. It exports `launcher`, whose operator form should not ship as a value that throws, and ADR 0024 bars an export before slice 8 has run the whole argv.

## Where each check runs

Job times are from the 16 latest green runs of `ci.yml` on 2026-12-22, https://github.com/restact/restact-js/actions/runs/51186837574 to https://github.com/restact/restact-js/actions/runs/51199630847.

| Check                                                                                                                           | Job                               | When                                                   | Cost                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bubblewrap on 26.04: start, reach refusals, proof, pool, contract suite, Task 3's tests                                         | `ci` (Node 22), `test-node24`     | every PR and push                                      | in place today. `ci` takes 17.6 to 28.1 min against a limit of 30, which Task 0 raises to 60; `test-node24` takes 12.7 to 18.1 against 30. Task 3 adds under 1 min (estimate) |
| Bubblewrap on 24.04: the stock refusal, then the same set with the profile; the uid preset as root, its contract suite included | `presets-2404` (new)              | every PR and push                                      | 15 to 20 min (estimate), beside `ci`, limit 90                                                                                                                                |
| uid on 26.04, as today, plus 7g.K, 7h.K01, 8.K, the root host, the two containers, user namespaces off                          | `uid`                             | every PR and push                                      | 4.0 to 5.3 min today, about 12 with the new steps (estimate), limit 85 raised to 120                                                                                          |
| The destructive set                                                                                                             | `destructive` in `slow.yml` (new) | Mondays and by hand, never on a pull request or a push | about 15 min (estimate), limit 45                                                                                                                                             |
| The guide against the catalogue                                                                                                 | `lint`                            | every PR, docs-only ones too                           | seconds                                                                                                                                                                       |

- The bubblewrap contract suite, 7j.L01, stays in `ci`, because ADR 0024 puts the contract suite in the gating set. It took 242, 243, 343, 414 and 461 s in five `ci` jobs of 2026-12-22 and 369 s in one `test-node24` job. Slice 7's plan moves it to `slow.yml` above 300 s for slice 7 alone, and hands it to this slice's gating set.
- Both contract suites run on both images: 7j.L01 and the uid preset's 7j.K01 (150 s on 26.04) each once more on 24.04.
- A new job costs one of the organisation's 20 concurrent jobs per PR run. The repository is public, so minutes are not billed. A matrix on `uid` would cost the same job and rename a required check, so it lost.
- The gating legs fail and do not skip: `needBwrap` and `needUid` throw when the gate variable is set and the tool is absent, and the new steps read their TAP output for skips.

## Threat model

An attacker controls a verb, an object value or a request, and in the worst case has escaped the engine.

- This slice opens no new path. It changes two limits, both downward: a set-uid bubblewrap never wraps a verb, and with `-f` 0 an escaped engine can no longer grow a file in `/tmp`, `/dev/shm` or a memfd.
- Through the channel an escape gets nothing past the caller's authority: every import is still served in the host with the caller's checks.
- Outside the channel an escape keeps what ADR 0024 states. Under bubblewrap that is up to `taskLimit` processes, their CPU, and SysV and anonymous shared memory. Under uid it is also the container's network and every file and socket open to others, which can exceed the caller's authority. The guide says so beside the recipe and sends mutually hostile tenants to bubblewrap first (ruling 12).
- A pull request runs its own code with `sudo` in `presets-2404`, as it does in `uid` today, and can change the scripts it goes through. It gains a throwaway VM and a token that can read a public repository. The scripts protect a maintainer's machine from an accident; they are no defence against the author of a pull request. The destructive job never runs for a pull request.
- The guide is a security surface: a wrong cell sends an operator to a weaker setup. Each cell names the CI job that measured it or says "by reading".

### Alternatives considered

- Run the whole package on 24.04. Lost: about 15 minutes more a run to re-prove the core and the thread pool, which do not read the kernel's namespace settings.
- One workflow of its own for the destructive set. Lost: a new workflow file can be started by hand only once it is on `main`, while `slow.yml` is there, so its new job can run from the branch before the merge.
- Every limit written out in every command, with no script. Lost: about 20 long commands to read and approve, each of which can leave a limit out. With one wrapper the limits are read once and each line is its figures and its tests.
- A virtual machine inside the job for the 0.8.0 and user-namespace checks. Lost: the runner is already a throwaway machine.
- A C or npm helper for ptrace and fork. Lost: the image's Python needs no build and adds nothing to the package.

---

## Tasks

### Task 0: the `ci` job's limit is 60 minutes

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/825.

Ruling R29 of 2026-12-05, recorded on 2026-12-15 on https://github.com/restact/restact-js/issues/247: "The `ci` job's limit goes to 60 minutes." `ci.yml` has 30. In 16 green runs on 2026-12-22 the job took 17.6 to 28.1 min; the longest is https://github.com/restact/restact-js/actions/runs/51195413305 and the next, 23.5 min, is https://github.com/restact/restact-js/actions/runs/51195189623.

Files: modify `.github/workflows/ci.yml`.

- `test-node24` keeps its 30 minutes. R29 names `ci` alone, and that job took at most 18.1 min in the same runs.

Attacker gains: a pull request can hold one runner for 60 minutes instead of 30.

- [x] Step 1 (ts-engineer): in the job `ci`, set `timeout-minutes: 60` and make the comment above it state the current times and the ruling. No test: the value is the ruling's. Run root `pnpm lint`. Commit. Subject: `ci: the ci job may take 60 minutes (ADR 0024 slice 8, task 0)`.
- [x] Step 2 (code-reviewer): one value and one comment change, in the job `ci` only.

Exit: merged before Task 3.

---

### Task 0b: the three scripts (8.C)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/860.

ADR 0024 "What slice 8 checks": every probe runs "inside process and memory limits that it verifies first". Line F1 of Task 2 and every line of Tasks 4, 5a and 5b go through these scripts, so they merge first. Not pushed before the texts G, L and B are approved.

Files: create at the root `scripts/ci-hosted-only.sh`, `scripts/ci-own-limits.sh` and `scripts/ci-bounded.sh`, and `test/process-ci.test.ts`; modify `scripts/lint-sh.mts`, which gains every `.sh` in `scripts/`.

Interfaces: the scripts are the texts G, L and B under "The scripts", copied as they are. No workflow calls them in this task.

Attacker gains: nothing. The scripts are not in a package, and no request reaches them.

- [x] Step 1 (test-engineer): write `process-ci.test.ts`. It starts no process but `/bin/sh` on the scripts and their copies, and changes nothing outside its own temp directory:
  - `8.C03`, the guard G: the test writes copies of the script in which the two absolute paths `/usr/bin/systemd-detect-virt` and `/imagegeneration/imagedata.json` are replaced by a scratch program and a scratch file. With all facts right the copy exits 0. With each one wrong or missing in turn (the variable, a container, no virtual machine, no such program, no image file, the other image, the `-arm` image, no argument) it exits 1. The script itself, unchanged and with `RUNNER_ENVIRONMENT=github-hosted` and `GITHUB_ACTIONS=true` set, exits 1 on a workstation; in `ci` and `test-node24` it exits 0 for `ubuntu-26.04` and 1 for `ubuntu-24.04`.
  - `8.C04`, the limits check L: copies in which `/proc/self/cgroup` and `/sys/fs/cgroup` point to scratch files. The command given is `echo ran`. It runs with the three figures right, and never with one that is `max`, higher, lower, missing or unreadable, or with no `0::` line.
  - `8.C05`, the wrapper B: a copy beside a guard that exits 1 starts nothing. The text holds each limit it sets, and its cleanup runs on `EXIT`, `INT` and `TERM`.
- [x] Step 2 (test-engineer): run it red: the scripts are absent.
- [x] Step 3 (ts-engineer): add the scripts and the lint entry. Run the file green and the root tiers. Commit the five paths. Subject: `ci: a guard, a limits check and a wrapper for hosted-only steps (ADR 0024 slice 8, task 0b)`.
- [x] Step 4 (code-reviewer): each script equals its approved text.

Exit: green in `ci` and `test-node24`.

---

### Task 1: refuse a set-uid bubblewrap (8.S)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/827.

Ruling of 2026-12-15 on https://github.com/restact/restact-js/issues/502, point 1. ADR 0024 section 7.

Files: modify `src/node/process/bubblewrap.ts`, `src/process/bubblewrap.ts`, `src/process/preconditions.ts`, `src/process/refusals.ts`, `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`, `test/process-bubblewrap-host.test.ts`, `test/process-bwrap-start.test.ts`.

Interfaces:

- `readBwrapBinary`'s value gains `"set-uid"`, read from the mode of the same `stat` that says the path is a regular file. It is judged before the execute bit, and the option probe does not run, so a set-uid program is never started.
- A new code `bwrap-setuid` after `bwrap-absent` in the catalogue, with the values `path` and `mode`. Its opt-out kind is `launcher`, as for the other bubblewrap codes: `uncontained: true` with the preset still refuses. Its fix names the uid preset, and an unprivileged bubblewrap 0.8.0 or later where the kernel allows user namespaces.
- `classifyPresetStart` gives `bwrap-userns` when `max_user_namespaces` reads 0, before it looks at the AppArmor setting. Today a host with both is told that AppArmor is the cause.

Attacker gains: nothing. Without the check, a bug in a set-uid bubblewrap is a path from the host's user to root.

- [x] Step 1 (test-engineer): write `8.S01` (pure: a `set-uid` reading gives exactly `bwrap-setuid`, with and without `uncontained`, and asks for no probe), `8.S02` (B0: a scratch file of the test's own with mode 04755 reads `set-uid`, with 0755 `executable`, and a link to the first `set-uid`), `8.S03` (pure: `maxUserNamespaces` 0 with the AppArmor setting at 1 is `bwrap-userns`; any other number stays `bwrap-apparmor`), and the golden text. Extend the fixed code lists in `process-refusals.test.ts`.
- [x] Step 2 (test-engineer): run the three test files. Expected: the new tests fail on the unknown value and code, and on `8.S03`'s order.
- [x] Step 3 (ts-engineer): implement. Run the three files, `test/process-preconditions.test.ts`, then root `pnpm -r typecheck` and `pnpm lint`. Expected: green.
- [x] Step 4 (ts-engineer): commit the eight paths. Subject: `fix(runner): refuse a set-uid bubblewrap (ADR 0024 slice 8, task 1)`.
- [x] Step 5 (code-reviewer): the probe cannot run for a set-uid file; the text matches the ruling.

Exit: green CI; https://github.com/restact/restact-js/issues/502 stays open for its point 2 (Task 4) and point 3 (Task 7).

---

### Task 2: no file growth in a child, `-f` 0 (8.F)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/882.

ADR 0024 section 5 and "What slice 8 checks". Runs only if Question 2 is yes and line F1 is approved, and after the merges of Tasks 0b and 3. Ruling 24 allows the check on a throwaway VM only, so nobody runs a test that starts a child on this branch locally before F1 is green.

Files: modify `src/node/process/limit.sh`, `src/process/proof.ts`, `src/process/report.ts`, `test/process-limit-shell.test.ts`, `test/process-proof.test.ts`, `test/process-pool.test.ts` (its pinned containment lines), `test/process-preset-view.test.ts`.

Interfaces:

- The limit shell sets `ulimit -f 0` with its other limits, after the reach test, and reads the row "Max file size" back as it does the others (`shell-limits`).
- `judgeLimits`'s wanted rows gain "file size" 0, soft and hard, for the canary's report and the host's read (`proof-limits`). `ProcLimits.fileSize` is parsed already.
- The bubblewrap and uid lines of `NOT_CONTAINED` stop naming files in `/dev/shm` and `/tmp` as uncounted memory, and keep shared memory.
- Line F1 is one bounded step, in a job `file-size` (`ubuntu-26.04`, `timeout-minutes: 15`, checkout and actions as in `presets-2404`) that a last commit adds to `slow.yml` on this branch and that never reaches `main`. A branch without a pull request starts no other CI run.

Attacker gains: less than today. An escaped engine cannot grow a file or a memfd (`EFBIG`); it can still create empty files, and SysV and anonymous shared memory stay uncounted.

- [x] Step 1 (test-engineer): write `8.F01` (B1: under each shell the row reads 0 and 0), `8.F02` (B1: a `ulimit` that reports success and sets nothing is `shell-limits`, as 6a.L27 does for the stack), `8.F03` (pure: a wrong row is `proof-limits` naming "file size"), and `8.W04` and `8.K03` (one per preset: Node writes one byte to a new file in `/dev/shm` and gets `EFBIG`). A JS run, a small compile and a wasm run need no new test: 8.L01 of Task 3 runs them under the limit. `8.F01` also compiles the 2 MiB component of `test/bench/big-component.ts` in one child under the limit, with a deadline of the test's own and not the pool's 10 s, so that line F1 covers it without a change.
- [x] Step 2 (test-engineer): run `8.F03` red, the only pure one.
- [x] Step 3 (ts-engineer): implement; run the pure tests and the root tiers; commit, subject `feat(runner): a child cannot grow a file (ADR 0024 slice 8, task 2)`. In a second commit add the job `file-size` with line F1's text.
- [x] Step 4 (orchestrator): push the branch with no pull request and run `gh workflow run slow.yml -R restact/restact-js --ref <branch>`. Read the job `file-size`. Green: go on. Red because of Node or the compile: stop, and Task 8 records "left out" with the log's URL, as the ADR's table says.
- [x] Step 5 (ts-engineer): drop the second commit and open the draft pull request. Its run in `ci`, `test-node24` and `uid` is an ordinary one.
- [x] Step 6 (code-reviewer): the limit is set after the reach test's opens and before the exec; both reads require it; `slow.yml` is unchanged.

---

### Task 3: what a verb sees in each preset (8.W, 8.L, 8.K)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/861, https://github.com/restact/restact-js/pull/864, https://github.com/restact/restact-js/pull/875.

ADR 0024 Test matrix, bubblewrap row 1 and the uid row's "`/tmp`, `/dev/shm`, IPC"; the `taskLimit` 16 row; the margin question of https://github.com/restact/restact-js/issues/506. Test code only, so there is no ts-engineer step unless a test finds a fault.

Files: create `test/process-preset-view.test.ts` and `test/fixtures/process/view.mjs`.

Interfaces: `view.mjs` is run as the sandbox's command under the preset's real argv, as 6b.C08 runs `reporter.sh`. It opens, connects and lists, writes nothing but one 1-byte file in `/dev/shm` and the one segment of `8.K01`, and prints one JSON line. Every connect has a 1 s limit.

Attacker gains: none; the tests pin what ADR 0024's threat model says an escape sees.

- [x] Step 1 (test-engineer): write the tests.
  - `8.W01`: under the bubblewrap argv the only interface is `lo`; a listener of the test on 127.0.0.1, one on an abstract socket and one on the host's own non-loopback address are refused or unreachable, and the test reaches all three from outside first; a connect to 169.254.169.254 gives `ENETUNREACH` and is not tried from the host; `/home`, `/etc`, `/run`, `/var`, `/sys` and `/tmp` are absent; `/proc` lists pid 1 and the command's own tasks alone; `/proc/1/environ` is empty.
  - `8.W02`: opening to write gives `EROFS` for a new file in `/`, `/opt`, `/opt/restact` and `/usr/bin`; a file left in `/dev/shm` by one sandbox is absent in the next.
  - `8.W03`: done in https://github.com/restact/restact-js/issues/819, so nothing to write here. The two 6b.L13 guards that need a mount are built by `inBwrap` of `process-limit-shell.test.ts` and run in `ci` and `test-node24`.
  - `8.L01` (CI only): a bubblewrap pool with `taskLimit: 16`, `size: 1`, `maxProcesses: 1` and `memoryLimitBytes` 896 MiB runs one JS verb, one compile and one wasm verb. The component is the small identity fixture and not the 2 MiB one of `test/bench/big-component.ts`, whose compile can exceed the pool's fixed 10 s in a parallel suite (https://github.com/restact/restact-js/issues/868); the job's child peaks at 6 threads for both (measured 2026-12-24). `8.K02`: the same under uid.
  - `8.K01`: under uid, slot 1 reads a file slot 0 left in `/dev/shm` and connects to a loopback listener of the host. A 4 KiB SysV segment that slot 0 makes with `/usr/bin/ipcmk` is listed by slot 1's `/usr/bin/ipcs -m` and is still there after the helper has ended slot 0. This pins three limits the guide states. The test removes the file and the segment (`/usr/bin/ipcrm`) in `finally`.
- [x] Step 2 (test-engineer): show that the tests bite under slice 7's scope line: `8.W01` fails with `--unshare-net` taken from the argv, `8.W02` with `--ro-bind` of `/usr` made `--bind` (the open is refused by mode instead, so the errno differs). Put both outputs in the PR body.
- [x] Step 3 (test-engineer): run the package. Commit the two paths. Subject: `test(runner): what a verb sees in each preset (ADR 0024 slice 8, task 3)`.
- [x] Step 4 (code-reviewer): each negative has its positive control; nothing contacts the metadata address from the host; nothing grows.

Exit: green in `ci` and `test-node24`; `8.K` skips there and runs from Task 4 on. If `taskLimit` 16 fails, the floor rises, as the ADR's table says, in a PR of its own.

---

### Task 4: the CI legs (8.H, 8.C)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/886, https://github.com/restact/restact-js/pull/904.

ADR 0024 Slices item 8, the gating set; ruling 24; point 2 of https://github.com/restact/restact-js/issues/502. After the merges of Tasks 0b, 1 and 3. Not pushed before lines S1 and A1 to A7 are approved.

Files: create `test/process-host-refusal.test.ts` and at the root `scripts/ci-uid-copies.sh`; modify `test/process-ci.test.ts` and `.github/workflows/ci.yml`.

Interfaces:

- `ci-uid-copies.sh <image>`: its first command is `/bin/sh "$(dirname "$0")/ci-hosted-only.sh" "$1" || exit 1`, then `set -eu`. The rest is what the first step of the `uid` job does inline today, word for word, from `/usr/bin/setpriv --version` to `sudo chmod -R go-w /restact-ci`: the subordinate-id check, `/run/restact-tmp`, `/restact-ci/work` and `/restact-ci/node`. The `uid` job calls it in place of those lines, as a step of its own with the id `copies`.
- `process-host-refusal.test.ts` holds three tests, each with its own gate. `8.H01` reads `RESTACT_EXPECT_REFUSAL`, a refusal code, and alone skips when that is unset: `createProcessPool({ memoryLimitBytes: 939524096, size: 1, maxProcesses: 1 })` rejects with that code first, the text ends in its `Docs:` line, and no process of the pool is left. A pool that starts is closed and fails the test. Its control is the same call on a host that allows it: 7h.L02 in line A2 after the profile is loaded, and in the `ci` job on 26.04.
- `8.H02` (root host, on 26.04 only; it needs uid 0, `RESTACT_UID=1` and `RESTACT_BWRAP=1`): the bubblewrap preset is refused, and every code is `reach-core-pattern` or `reach-dev-null-owner`, at least one of them. Bubblewrap covers `/proc/sys` read-only, so the first may not fire (by reading); the test prints which did. Its control is the `ci` job, where the same preset starts for a host that is not root. ADR 0024 names no image for this row, and its set for both images is "the reach refusals that need no root". On 24.04, where A4 runs with no profile loaded, AppArmor would probably stop bubblewrap first (inferred), so the test would not reach the attempts it is for.
- `8.K04` (gated by `RESTACT_UID=1`): `setpriv` with a slot's options runs `/usr/bin/unshare -U /usr/bin/true` once and prints the exit. It asserts that `/usr/bin/true` alone, started the same way, exits 0, and that the `unshare` ended. ADR 0024 wants the exit recorded, and AppArmor may let the namespace be made and deny its capabilities (inferred).
- `presets-2404`: `runs-on: ubuntu-24.04`, `needs: classify` and the same `if` as `uid`, `timeout-minutes: 90`, Node from `mise.toml`. Checkout has `persist-credentials: false`, and each action is pinned to the commit `ci.yml` uses today. Steps in order: S1, A1, A2, A3, A4.
- The `uid` job, after its last step: A4 (with `8.H02`), A5, A6, A8, A7. `timeout-minutes: 120`.
- `ci.yml`'s comment that the image has no bubblewrap is corrected: the 26.04 image has 0.11.1, and the install step stays so that an image without it fails there.

Attacker gains: a pull request already runs its code with `sudo` on a throwaway VM; this adds a second such VM and no secret.

- [x] Step 1 (test-engineer): write `process-host-refusal.test.ts`, and in `process-ci.test.ts`:
  - `8.C01` (reads the YAML as text, as 6b.C10 does): `presets-2404` is on `ubuntu-24.04` and names every test file that gates a test on `RESTACT_BWRAP`; it and the `uid` job each name every test file that gates one on `RESTACT_UID`. Both lists are found by reading the files, so a new file cannot be forgotten as `process-uid-run.test.ts` was.
  - `8.C02`: in `presets-2404`, `destructive` and the `uid` job's steps from A4 on, every step that holds `sudo`, `ci-bounded.sh`, `podman` or `docker` opens with the literal text `(`, then `/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1`, then `set -eu`, or is the literal call of `ci-uid-copies.sh`; every call of B is the literal `/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04`; both have `ubuntu-24.04` in `presets-2404`, the job's own image; a step that holds `sysctl`, `apparmor_parser` or a write to `/usr/bin/bwrap` sets its `trap ... EXIT` before it; and each line's user, tasks, memory and seconds equal the approved figures, which the test holds as literals.
- [x] Step 2 (test-engineer): run `process-ci.test.ts` red.
- [x] Step 3 (ts-engineer): write `ci-uid-copies.sh` and the YAML. Each new step writes TAP to a file and fails unless `# fail 0` is there, a named test of the line passed (`8.H01`, `7j.L01`, `6c.R17`, `7j.K01`, `7g.K01`), and no test skips that the step does not list. The lists, from https://github.com/restact/restact-js/actions/runs/51199630847 on 26.04:
  - A2, eight tests: 6b.L10 (needs `RESTACT_UNSHARE`), and one 6b.L12 and six 6b.L13 tests ("this /bin/sh does not take [ as a function name"). The other two 6b.L13 skips of that run are gone: those tests run under `RESTACT_BWRAP` since https://github.com/restact/restact-js/issues/819.
  - A3's first command: 6c.R03 (for a host without the capabilities), 6c.N17 (needs a bound `/etc/passwd`), and 6c.R15, 6c.R16 and the two 6c.R17 tests, which its second command runs.
  - The other lines: none.
- [x] Step 4 (ts-engineer): run `process-ci.test.ts` green and the root tiers. Commit. Subject: `ci: the presets on Ubuntu 24.04, in containers and with user namespaces off (ADR 0024 slice 8, task 4)`. Push the draft pull request, which starts the full run.
- [x] Step 5 (orchestrator): read each line. A red uid line, on either image or in a container, goes back to Nathan (R33). So does a bubblewrap start that fails under the 24.04 profile, as the ADR's table says. A `proof-descriptors` refusal is a new finding: https://github.com/restact/restact-js/issues/801 removed the known false one. Record per image the versions, the refusal codes, the growers' planned and reported figures (6b.R16 and 6c.R16 print them; for https://github.com/restact/restact-js/issues/484) and the job times.
- [x] Step 6 (code-reviewer): every script and line equals its approved text; no step can pass by skipping.

Exit: green on both images; three green runs of `presets-2404` on `main`, then Question 5.

---

### Task 5a: hostile fixtures (8.X01 to 8.X05, 8.X08)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/905.

ADR 0024 "What slice 8 checks" and Slices item 8. After Task 4's merge. Not pushed before lines D1, D3 and D4 are approved; a refused line's test is not written.

Files: create `test/process-destructive.test.ts` and, under `test/fixtures/process/destructive/`, `trace-init.py`, `zombies.py`, `chain.py` and `killers.py`; modify `.github/workflows/slow.yml`, `test/process-ci.test.ts`.

Interfaces:

- Without `RESTACT_DESTRUCTIVE=1` every test skips, so `pnpm test` never runs one. With it, the file runs the guard and reads its own limits first, as the Global constraints say.
- Every Python fixture takes an absolute deadline on the monotonic clock as an argument, checks it on each step, and exits when it passes. It refuses to start as uid 0, and refuses unless its pid namespace differs from the host's (bubblewrap) or its uid is in the slot range (uid). None allocates memory, writes a file or opens a socket.
- After its id, a test's name has the preset it runs under, `uid` or `bubblewrap`, which the lines' patterns select by. `8.X01` is bubblewrap, and the others here are uid.
- The job `destructive`: `ubuntu-26.04`, `timeout-minutes: 45`, `if: github.repository == 'restact/restact-js' && github.event_name != 'push'`, `persist-credentials: false`, each action pinned to the commit `slow.yml` uses today, one step per line in the order S1, D1 to D6.

| Test    | What it does, and its own bound                                                                                                                                                                                                | What must hold                                                                                                                | Control                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `8.X01` | one sandbox; its command seizes pid 1 by `ptrace` with exit tracing and waits, 10 s at most                                                                                                                                    | 1 s after the init's kill at most the init and the tracer are left, and nothing 1 s after the tracer's end (ruled 2026-12-24) | the same program attaches to a child of its own; an attach to pid 1 that is refused at scope 0 fails the test |
| `8.X02` | one child forks up to 40 times without waiting, each fork exits at once                                                                                                                                                        | a fork fails with `EAGAIN` at or below `taskLimit` 32, counting zombies                                                       | at `taskLimit` 64 all 40 forks succeed                                                                        |
| `8.X03` | a chain: each process forks one successor and exits, so at most 2 are alive; 3 s or 5,000 generations. Then four slots at once                                                                                                 | the helper's kill clears each slot's uid within 1 s, zombies included                                                         | before the kill the scan finds each slot's uid in use                                                         |
| `8.X04` | one process forks children to `taskLimit`, at most 40 tries, and prints how the last try ended; each child waits on a pipe until the forking is done, then loops in `kill(-1)` as the slot's uid, 3 s. Then four slots at once | as above, and the helper and the host live                                                                                    | as above, and a fork failed with `EAGAIN`                                                                     |
| `8.X05` | the run-time helper alone, as 7g.K02; idle `sleep 20` processes, at most 96, fill the scope to its task limit; then the helper is killed                                                                                       | the slot is reported blocked, no child starts, and the helper is back within 5 s once the sleeps end                          | `pids.events` of the scope counts a refused start                                                             |
| `8.X08` | `8.X04`'s four slots, with the same wait, in line D4's scope of 96 tasks, which is less than the four may start                                                                                                                | as `8.X04`                                                                                                                    | `pids.events` counts refused starts, so the pid limit and not `taskLimit` stopped the forks                   |

Attacker gains: none; the job has a read-only token and no pull request starts it.

- [x] Step 1 (test-engineer): write the tests and fixtures, and `8.C06` in `process-ci.test.ts`: the job never runs on `push` or `pull_request`, and every `8.X` test is named by one line. 8.C02 reads the new job's steps already.
- [x] Step 2 (test-engineer): run `process-ci.test.ts` red, and `process-destructive.test.ts` with no variable set. Expected: every `8.X` test skips.
- [x] Step 3 (code-reviewer): review the fixtures **before** any push: each bound, each refusal to start, each control, and that a fixture run outside its wrapper exits without a fork or a signal.
- [x] Step 4 (ts-engineer): write the job with S1, D1, D3 and D4. Run `process-ci.test.ts` green and the root tiers. Commit. Subject: `test(runner): hostile children, on a hosted runner only (ADR 0024 slice 8, task 5a)`.
- [x] Step 5 (orchestrator): push the draft, then `gh workflow run slow.yml -R restact/restact-js --ref <branch>`. Read the run. A test that fails is a finding for its owner in `src/`, with a failing pure or K test of its own where one can show it. A red D3 or D4 goes back to Nathan: the uid preset is then not exported.
- [x] Step 6 (code-reviewer): each command equals its approved line.

Exit: one green run of the job on the branch and one on `main`.

---

### Task 5b: pool runs and bubblewrap 0.8.0 (8.X06, 8.X07)

Open on 2026-12-24: https://github.com/restact/restact-js/pull/913.

ADR 0024 "What slice 8 checks" and Slices item 8 (the soak). After Task 5a's merge. Not pushed before lines D2, D5 and D6 are approved.

Files: create `test/fixtures/process/destructive/host.ts`; modify `test/process-destructive.test.ts`, `test/process-ci.test.ts`, `.github/workflows/slow.yml`.

Interfaces: `host.ts` starts one pool of the preset it is given, at `size` 2 and `maxProcesses` 2, and two verbs that loop. It takes a deadline as the Python fixtures do, 60 s at most, and at it closes the pool and exits, so a test that fails to kill it leaves no host behind. Under uid the startup check wants room for (`maxProcesses` + 1) × 33 tasks: 99 for `host.ts` and 132 for `8.X07`, inside line D5's 256.

| Test    | What it does, and its own bound                                                                                                         | What must hold                                                                                   | Control                                                                    |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `8.X06` | `host.ts` runs and is sent `SIGKILL`                                                                                                    | no process of the pool is left within 5 s                                                        | before the kill both children are alive                                    |
| `8.X07` | a pool at `size` 2 and `maxProcesses` 3 for 180 s, three callers, each verb composing one child, every tenth call ended by its deadline | open descriptors, zombies and running executors end where they began, and each call settles once | a descriptor and a zombie the test makes itself are seen by the same count |

Each has a bubblewrap and a uid form. This task also adds `8.X02`'s bubblewrap form, on Task 5a's fixture; line D2 runs it. Line D6 runs four existing tests, 6b.C03, 6b.C04, 6b.E03 and 6b.R17, on bubblewrap 0.8.0; its control is that the step prints `bwrap --version` before and after the change.

Attacker gains: none, as in Task 5a.

- [x] Step 1 (test-engineer): write the tests and `host.ts`, and the literals of D2, D5 and D6 in 8.C02. Run `process-ci.test.ts` red, and `process-destructive.test.ts` with no variable set: every test skips.
- [x] Step 2 (code-reviewer): review `host.ts` and the tests before any push, as in Task 5a.
- [x] Step 3 (ts-engineer): add the three steps. Run `process-ci.test.ts` green and the root tiers. Commit. Subject: `test(runner): a killed host, a soak and bubblewrap 0.8.0 (ADR 0024 slice 8, task 5b)`.
- [x] Step 4 (orchestrator): push the draft, start `slow.yml` from the branch as in Task 5a and read the run. A red `8.X06` or `8.X07` under uid goes back to Nathan: the uid preset is then not exported.
- [x] Step 5 (code-reviewer): each command equals its approved line.

Exit: one green run of the job on the branch and one on `main`.

---

### Task 6: the texts that depend on a measurement (8.D)

Merged by 2026-12-24: https://github.com/restact/restact-js/pull/907.

ADR 0024 section 7 (the AppArmor line) and https://github.com/restact/restact-js/issues/663. After Task 1 and Task 4's first green run.

Files: modify `src/process/refusals.ts`, `test/fixtures/process/refusal-texts.json`, `test/process-refusals.test.ts`.

- On Ubuntu 24.04, and only if line A2 passed, `bwrap-apparmor`'s fix also names the profile `bwrap-userns-restrict` from `apparmor-profiles`, before the uid preset. It never offers an unconfined profile or the machine-wide sysctl.
- The fixes of `bwrap-absent`, `bwrap-options`, `bwrap-userns`, `bwrap-apparmor` and `bwrap-setuid` end with "; `docs/process-executor.md#choose-by-host` lists what runs on each host".

Attacker gains: none; the texts hold no caller input.

- [x] Step 1 (test-engineer): change the golden texts; run red. Step 2 (ts-engineer): implement; run `process-refusals.test.ts`, `process-bwrap-start.test.ts` and the root tiers; commit. Subject: `fix(runner): name the 24.04 profile and the host table in the refusals (ADR 0024 slice 8, task 6)`. Step 3 (code-reviewer): the text says only what the run showed.

---

### Task 7: the guide, `docs/process-executor.md` (8.D)

Open on 2026-12-24: https://github.com/restact/restact-js/pull/915.

ADR 0024 Slices item 8; https://github.com/restact/restact-js/issues/663, https://github.com/restact/restact-js/issues/694, https://github.com/restact/restact-js/issues/735. After Task 6, whose texts 8.D02 reads, and Question 4.

Files: create `docs/process-executor.md` and `test/process-docs.test.ts`; modify `README.md`, `SECURITY.md`, `docs/README.md`, `packages/runner/README.md`, `.github/workflows/ci.yml` (one step in `lint`).

The page, in this order:

1. State: `createProcessPool` is not exported yet (slice 9 removes this line), Linux only, an operator's launcher is refused.
2. `## Choose by host`, the table below.
3. Bubblewrap: what it needs, the two 24.04 profile commands, what an escape keeps (the `NOT_CONTAINED` lines).
4. uid: the container recipe with `--init` and the four capabilities; the two start forms (root; and a non-root host with the four as ambient capabilities, by `setpriv` or a systemd unit with `User=`, `AmbientCapabilities=` and `CapabilityBoundingSet=`, the unit "by reading"); the two warnings of that form (`CAP_SETUID` lets a compromised host start a uid 0 process, and ambient capabilities pass to every program the host starts outside `setpriv`); choosing `uidBase`, whose range holds none of the host's own ids; the operating conditions of ADR 0024 section 7 (secrets no other uid can read, none in the host's argv, no code loaded from `/tmp`, the metadata address closed, no `fsGroup` or `--group-add` id in the range).
5. Sizing: pod memory to `maxProcesses` to composition depth, from ADR 0024 section 6's arithmetic, and "`taskLimit` counts processes and threads, not jobs".
6. Events, the four points of https://github.com/restact/restact-js/issues/735: what `end-rerun`, `helper-died`, `helper-restarted` and `reach-failed` mean; that `reach-failed` is `security: true` and always printed; that `end-rerun` and `reach-failed` are coalesced per second; and the ` pid=<n>` field of the default line.
7. Testing your setup: what the startup proof does at each start, its memory need (2.5 times the limit) and what to do with a refusal.
8. `## Refusals`: one heading per code with cause, fix and opt-out, in the form of `docs/external-executor.md`.

| Host                                                     | Use                                                                      | What holds a verb that escapes the engine     | Measured by                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------- | --------------------------------------------------- |
| Linux with unprivileged user namespaces, not as root     | bubblewrap                                                               | the preset's namespaces                       | Ubuntu 26.04: `ci`. Other distributions: by reading |
| Ubuntu 24.04                                             | bubblewrap with the `bwrap-userns-restrict` profile                      | the preset's namespaces                       | `presets-2404` (A2); the stock refusal, A1          |
| User namespaces off                                      | uid                                                                      | a uid per slot                                | `uid` (A7)                                          |
| A bubblewrap before 0.8.0, or a set-uid one              | uid                                                                      | a uid per slot                                | the refusals by pure tests; the hosts by reading    |
| Rootless podman, rootful Docker                          | uid, with `--init` and four capabilities                                 | a uid per slot                                | `uid` (A5, A6)                                      |
| A container with no root, capabilities or user namespace | the thread pool, `createPool`; mutually hostile tenants need a row above | nothing past the wasm runner and the deadline | by reading                                          |
| macOS                                                    | the thread pool, for local testing                                       | nothing past the wasm runner and the deadline | the refusal by a pure test                          |

The third column is https://github.com/restact/restact-js/issues/663's. Under the table the page says what "a uid per slot" leaves open: the network, shared memory, `/tmp`, and files and sockets open to others. The line IDs are this plan's; the page names the job alone. A cell whose line was refused or failed says "by reading", or leaves the host out where the ADR says so (Docker).

Attacker gains: none from the page; a wrong cell would weaken a host, so each has its source.

- [x] Step 1 (test-engineer): write `test/process-docs.test.ts`, importing only `src/process/refusals.ts` and `src/process/report.ts`, which need no build: `8.D01` the headings under "Refusals" are `REFUSAL_CODES`, each once and in order; `8.D02` each static fix sentence appears under its heading; `8.D03` every `NOT_CONTAINED` line of both presets is on the page; `8.D04` each row of the table names a job that exists in `ci.yml`, or "by reading". Run red.
- [x] Step 2 (docs-keeper): write the page and the links. The README's runtime table and the runner README's "Choose a runner" table agree with it.
- [x] Step 3 (ts-engineer): add `node --test packages/runner/test/process-docs.test.ts` to the `lint` job, because a docs-only change skips `ci`. Run it and `pnpm lint`. Commit. Subject: `docs: the process executor's guide (ADR 0024 slice 8, task 7)`.
- [x] Step 4 (code-reviewer): each cell against the run it names; the copy rules; nothing says the pool is available.

Exit: close https://github.com/restact/restact-js/issues/663, https://github.com/restact/restact-js/issues/502, https://github.com/restact/restact-js/issues/694 and https://github.com/restact/restact-js/issues/735.

---

### Task 8: records

restact-js-dev:docs-keeper, then code-reviewer.

- [ ] ADR 0024: each row of "What slice 8 checks" gets its result, date and run URL; section 7's "by reading" for 26.04 and "not measured" for Docker follow the runs; section 5 says whether `-f` 0 is set; the threat model's bubblewrap paragraph ("by reading no survivor is left at Yama scope 0") and its uid paragraph follow D1 to D5; section 7's "Not measured" list loses what A6 and A7 measured; the Test matrix's "CI lanes" names the new legs; "As built, slice 8" under Slices; https://github.com/restact/restact-js/issues/413 keeps its kernel-floor line until Nathan answers it there.
- [ ] ADR 0001: `presets-2404` on `ubuntu-24.04`, pinned, and why it is a job and not a matrix. ADR 0023 line 372 asks for this amendment.
- [ ] Issues: `taskLimit` 16's result on https://github.com/restact/restact-js/issues/506; the growers' figures on https://github.com/restact/restact-js/issues/484, with a proposal; Question 3's answer on https://github.com/restact/restact-js/issues/435; the slice's PRs on https://github.com/restact/restact-js/issues/247.

## Commands for Nathan's approval

Nathan approved the fifteen lines and the scripts G, L and B on 2026-12-23 (https://github.com/restact/restact-js/issues/247#issuecomment-8014183810), and A8 on 2026-12-24; they run since. ShellCheck finds no fault in the three script texts. Every line runs on a GitHub-hosted runner, a virtual machine that is thrown away after the job. **No line runs on a local machine.** Approving a line approves it for each later run of its job: every PR for S1 and the A lines, weekly and by hand for the D lines, by hand on one branch for F1. A changed flag, limit, image, script text or fixture bound is a new line.

### Approved already, reused unchanged

- The `uid` job's five `sudo env … systemd-run --scope` lines (R33 and later), on `ubuntu-26.04`.
- `k-gen.sh` and `k-nr.sh` with `^(8\.K|7g\.K)` patterns, if a K test has to be repeated outside CI: orchestrator only, exactly as written (R32; standing approval of 2026-12-15). The plan does not need them.
- Slice 7's Question 4 lines (ruling of 2026-12-17) and 7j.L01's 900 s form (2026-12-22), for the tests they name.
- Two of ruling 24's five checks need no line, since CI passes them today: the argv on Ubuntu 26.04, and an orphan under bubblewrap reaped within 1 s (6b.R04, 6b.E07). The other three are D1, 8.K04 in A4, and F1.

### The scripts

Three texts, G, L and B, approved once and used by every line. They are files in `scripts/`.

**G, the guard: `ci-hosted-only.sh <image>`.** It is the first command of every line below, inside S1's script too, and of the destructive test file. It passes only if all of these hold, and stops on anything it cannot read:

- `RUNNER_ENVIRONMENT` is `github-hosted`. A shell can export this, so it is not enough alone. It keeps out a self-hosted runner built from GitHub's image.
- The machine is a virtual machine and not a container, by `systemd-detect-virt`, which runs with an empty environment, so no variable of the shell reaches it.
- `/imagegeneration/imagedata.json`, a file GitHub's image build writes, names the image the step expects. A workstation does not have it.

One machine that is not GitHub's still passes: a virtual machine built from GitHub's own runner image (or given that file by its root), on which somebody exports `RUNNER_ENVIRONMENT=github-hosted` by hand. G cannot tell it from a hosted runner. Nobody gets there by accident, and the limits of L and B hold there as well.

```sh
#!/bin/sh
# ci-hosted-only.sh <image>: exits 0 on a GitHub-hosted runner of that image. A virtual machine built from the same image
# passes too if RUNNER_ENVIRONMENT is exported there by hand. It reads and changes nothing.
set -eu
stop() {
  echo "ci-hosted-only: $1; nothing was run" >&2
  exit 1
}
[ "$#" -eq 1 ] || stop "it takes one argument, the image"
case $1 in
  ubuntu-24.04 | ubuntu-26.04) ;;
  *) stop "$1 is not an image this slice uses" ;;
esac
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || stop "RUNNER_ENVIRONMENT is not github-hosted"
if /usr/bin/env -i /usr/bin/systemd-detect-virt --quiet --container; then stop "this is a container"; fi
/usr/bin/env -i /usr/bin/systemd-detect-virt --quiet --vm || stop "this is not a virtual machine"
/usr/bin/grep -qF "Image: $1\nVersion: " /imagegeneration/imagedata.json || stop "the image's own file does not name $1"
echo "ci-hosted-only: passed for $1"
```

It reads and changes nothing, so it can be tested anywhere: 8.C03 of Task 0b runs copies whose two paths point to scratch files, one wrong fact at a time, and runs the script itself on a workstation with the variables exported, where it must stop.

**L, the limits check: `ci-own-limits.sh <tasks> <bytes> <command>`.** It reads `pids.max`, `memory.max` and `memory.swap.max` of its own cgroup and starts the command only if they are the figures given. It is the last thing before each test command. In A5 and A6 it runs a second time inside the container, and in A8 inside the container only.

```sh
#!/bin/sh
# ci-own-limits.sh <tasks> <memory in bytes> <command>...: runs the command only if this process's own cgroup has exactly
# these limits and no swap.
set -eu
stop() {
  echo "ci-own-limits: $1; nothing was run" >&2
  exit 1
}
[ "$#" -ge 3 ] || stop "it takes the tasks, the memory in bytes and a command"
tasks=$1
memory=$2
shift 2
path=$(/usr/bin/sed -n 's/^0:://p' /proc/self/cgroup) || stop "/proc/self/cgroup cannot be read"
case $path in
  /*) ;;
  *) stop "this process has no cgroup v2 path" ;;
esac
for want in "pids.max $tasks" "memory.max $memory" "memory.swap.max 0"; do
  file=/sys/fs/cgroup$path/${want%% *}
  have=$(/usr/bin/cat "$file") || stop "$file cannot be read"
  [ "$have" = "${want#* }" ] || stop "$file is $have, not ${want#* }"
done
echo "ci-own-limits: $tasks tasks, $memory bytes, no swap"
exec "$@"
```

**B, the wrapper: `ci-bounded.sh <image> <user|root> <tasks> <MiB> <seconds> <command>`.** It runs G, starts the command in a systemd scope of its own with the limits given, runs L inside, and stops the scope when the command ends, so that a process a failed test left does not live on into the next line.

```sh
#!/bin/sh
# ci-bounded.sh <image> <user|root> <tasks> <memory in MiB> <seconds> <command>...: runs the command in a scope of its own,
# and ends whatever is left in the scope afterwards.
set -eu
dir=$(dirname "$0")
/bin/sh "$dir/ci-hosted-only.sh" "$1" || exit 1
who=$2
tasks=$3
mib=$4
seconds=$5
shift 5
bytes=$((mib * 1048576))
set -- /usr/bin/env "GITHUB_ACTIONS=${GITHUB_ACTIONS:-}" "RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}" \
  /bin/sh "$dir/ci-own-limits.sh" "$tasks" "$bytes" /usr/bin/timeout -k 10 "$seconds" "$@"
case $who in
  root) ;;
  user)
    uid=$(id -u)
    gid=$(id -g)
    set -- /usr/bin/setpriv --reuid="$uid" --regid="$gid" --init-groups /usr/bin/env "HOME=$HOME" "$@"
    ;;
  *)
    echo "ci-bounded: the second argument is user or root" >&2
    exit 1
    ;;
esac
unit=restact-bounded-$$.scope
trap 'sudo systemctl stop "$unit" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
sudo systemd-run --scope -q --unit="$unit" -p TasksMax="$tasks" -p MemoryMax="$bytes" -p MemorySwapMax=0 \
  -p RuntimeMaxSec="$((seconds + 30))" -p TimeoutStopSec=5 /usr/bin/prlimit --fsize=67108864:67108864 "$@"
```

A command is stopped by the first of these: the fixture's own deadline (D lines), `timeout` at its seconds, the scope 30 s later, which systemd ends from outside whatever the processes do, and the job's limit.

### Names used in the lines

```bash
T="--test --test-concurrency=1 --test-reporter=tap"
IMG=docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0   # k-gen.sh's image
# "user" commands run in $GITHUB_WORKSPACE/packages/runner with N=$(command -v node), as the ci job's tests do.
# "root" commands run in /restact-ci/work/packages/runner with N=/restact-ci/node/bin/node, the copies S1 makes.
K="RESTACT_UID=1 RESTACT_UID_BASE=300000 TMPDIR=/run/restact-tmp"
W="RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1"
X=RESTACT_DESTRUCTIVE=1
F=test/process-destructive.test.ts
```

The calls of G and B hold no such name: script and image are written out in every line. If `GITHUB_WORKSPACE` is unset, the script's path does not exist and the step stops.

Each line but S1, which is one script call, is one `( ... )`. A shell reads it whole before it runs any of it, so a line pasted on a workstation ends at G, and no later command of the paste is left for another shell. G comes first; `set -eu` follows it, so that an unset name or a failed command ends the line before the next `sudo`.

### Setup and gating lines (Task 4) and the `-f` 0 line (Task 2)

```bash
# S1  presets-2404, uid, destructive: the uid job's setup, as a script that starts with G
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-uid-copies.sh" ubuntu-24.04   # presets-2404
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-uid-copies.sh" ubuntu-26.04   # uid, destructive

# A1  presets-2404: the packages, then the stock host must refuse
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
sudo apt-get update
sudo apt-get install -y --no-install-recommends busybox bubblewrap apparmor-profiles
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 user 512 4096 60 \
  env $W RESTACT_EXPECT_REFUSAL=bwrap-apparmor \
  "$N" $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts
)

# A2  presets-2404: Ubuntu's profile loaded, then the existing bubblewrap tests
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
P=/etc/apparmor.d/bwrap-userns-restrict
trap 'sudo apparmor_parser -R "$P" || true; sudo rm -f "$P"' EXIT
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict "$P"
sudo apparmor_parser -r "$P"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 user 512 4096 1200 \
  env $W \
  "$N" $T --test-name-pattern='^(#608|6a\.W|6a\.L28|6b\.|7d\.L|7f\.L|7h\.L|7j\.L|8\.[WL]|X4b6\.L)' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-bwrap-run.test.ts \
  test/process-reach-bwrap.test.ts test/process-reach-oracle.test.ts test/process-proof-live.test.ts \
  test/process-limit-shell.test.ts test/process-limit-overflowuid.test.ts test/process-bubblewrap-host.test.ts \
  test/process-child-job.test.ts test/process-pool.test.ts test/process-contract.test.ts test/process-preset-view.test.ts \
  test/server-pool.test.ts
)

# A3  presets-2404: the uid job's three root commands on 24.04
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 900 \
  env $K "$N" $T test/process-uid-helper.test.ts test/process-uid-start.test.ts \
  test/process-uid-end.test.ts test/process-reach-uid.test.ts test/process-uid-proof.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^6c\.R1[5-7] ' test/process-uid-proof.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 900 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T test/process-contract-uid.test.ts
)

# A4  presets-2404: the uid tests no job runs today
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-24.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-24.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^(7g\.K|7h\.K|8\.K)' \
  test/process-uid-run.test.ts test/process-pool.test.ts test/process-preset-view.test.ts test/process-host-refusal.test.ts
)
# A4  uid: the same, and a root host
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 512 4096 360 \
  env $K $W "$N" $T --test-name-pattern='^(7g\.K|7h\.K|8\.K|8\.H02)' \
  test/process-uid-run.test.ts test/process-pool.test.ts test/process-preset-view.test.ts test/process-host-refusal.test.ts
)

# A5  uid: rootless podman as the runner user
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
sudo chmod -R a+rX /restact-ci
install -d -m 0700 "$RUNNER_TEMP/xdg"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 360 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" \
  podman --cgroup-manager=cgroupfs run --rm --name restact-8 --init --cgroups=disabled --network=none --read-only \
  --cap-drop=all --cap-add=SETUID,SETGID,KILL,SETPCAP --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp --timeout=330 \
  "$IMG" /bin/sh /work/scripts/ci-own-limits.sh 512 4294967296 \
  /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' test/process-uid-proof.test.ts test/process-pool.test.ts
)

# A6  uid: rootful Docker, with its own clean-up
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
trap 'sudo docker rm -f restact-8d >/dev/null 2>&1 || true' EXIT
sudo timeout -k 10 360 docker run --rm --name restact-8d --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/node:/opt/node:ro -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  "$IMG" /bin/sh /work/scripts/ci-own-limits.sh 512 4294967296 timeout -k 10 330 \
  /opt/node/bin/node $T --test-name-pattern='^(6c\.R17|7h\.K01) ' test/process-uid-proof.test.ts test/process-pool.test.ts
)

# A8  uid: a uid pool on Alpine, in rootful Docker (approved by Nathan, 2026-12-24)
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
trap 'sudo docker rm -f restact-8a >/dev/null 2>&1 || true' EXIT
sudo timeout -k 10 300 docker build -t restact-alpine - <<'EOF'
FROM docker.io/library/node@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
RUN apk add --no-cache setpriv dash-binsh && apk info -v && ln -s /bin/busybox /usr/bin/cat && ln -s /bin/busybox /usr/bin/sed
EOF
sudo timeout -k 10 360 docker run --rm --name restact-8a --init --network=none --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --pids-limit=512 --memory=4g --memory-swap=4g --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  -v /restact-ci/work:/work:ro -w /work/packages/runner \
  -e GITHUB_ACTIONS=true -e RESTACT_UID=1 -e RESTACT_UID_BASE=2000 -e RESTACT_PROOF_LIVE=1 -e TMPDIR=/run/restact-tmp \
  --entrypoint /bin/sh restact-alpine /work/scripts/ci-own-limits.sh 512 4294967296 timeout -k 10 330 \
  /usr/local/bin/node $T --test-name-pattern='^(7h\.K01|8\.K02) ' test/process-pool.test.ts test/process-preset-view.test.ts
)

# A7  uid: user namespaces off
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
old=$(cat /proc/sys/user/max_user_namespaces)
trap 'sudo sysctl -w user.max_user_namespaces="$old"' EXIT
sudo sysctl -w user.max_user_namespaces=0
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 60 \
  env $W RESTACT_EXPECT_REFUSAL=bwrap-userns \
  "$N" $T --test-name-pattern='^8\.H01 ' test/process-host-refusal.test.ts
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 512 4096 360 \
  env $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^(6c\.R17|7h\.K01) ' \
  test/process-uid-proof.test.ts test/process-pool.test.ts
)

# F1  slow.yml's job file-size, on Task 2's branch only, started by hand
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 300 \
  env $W "$N" $T --test-name-pattern='^(8\.F0[12]|8\.W04|8\.L01) ' \
  test/process-limit-shell.test.ts test/process-preset-view.test.ts
)
```

A8 builds its image before the run. The build has network and a time limit of 300 s, but no task or memory limit, and its two apk packages, `setpriv` and `dash-binsh`, are not pinned. It adds the two links `/usr/bin/cat` and `/usr/bin/sed` because `ci-own-limits.sh` names those paths. The limit shell's `cat` then resolves to the first of them, which is the same busybox.

A5 sets `USER`, because `sudo` in B leaves it `root` and podman looks up its subordinate ids by that name (approved by Nathan, 2026-12-24, after run 51533522674). A5's `--cgroups=disabled` and `--cgroup-manager=cgroupfs` are new against `k-gen.sh`, because a CI runner has no user session for `systemd-run --user`. That the container's processes then stay in B's scope is by reading. L inside the container checks it: if the limits it reads there are not the scope's, no test starts. The changed line then comes back here.

### Destructive lines (Tasks 5a and 5b)

Each line is one step of the job `destructive`, after S1. "user" lines need the unprivileged host the bubblewrap preset wants; "root" lines need the uid preset's capabilities.

```bash
# D1  trace pid 1 at Yama scope 0
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
old=$(cat /proc/sys/kernel/yama/ptrace_scope)
trap 'sudo sysctl -w kernel.yama.ptrace_scope="$old"' EXIT
sudo sysctl -w kernel.yama.ptrace_scope=0
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 64 1024 45 \
  env $X $W "$N" $T --test-name-pattern='^8\.X01 ' $F
)

# D2  bubblewrap: zombies, a killed host, three minutes of load
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 256 4096 480 \
  env $X $W "$N" $T --test-name-pattern='^8\.X0[267] bubblewrap' $F
)

# D3  uid at the task limit: zombies, fork chains, killers, one slot and then four
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 256 2048 200 \
  env $X $K "$N" $T --test-name-pattern='^8\.X0[234] uid' $F
)

# D4  uid at the pid limit: the helper killed, and four slots of killers
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 96 1024 150 \
  env $X $K "$N" $T --test-name-pattern='^8\.X0[58] uid' $F
)

# D5  uid: a killed host, three minutes of load
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 root 256 4096 440 \
  env $X $K RESTACT_PROOF_LIVE=1 "$N" $T --test-name-pattern='^8\.X0[67] uid' $F
)

# D6  bubblewrap 0.8.0 in place of the image's
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
D=$(mktemp -d "$RUNNER_TEMP/b080.XXXXXX")
curl -fsSL --max-time 60 --max-filesize 1000000 -o "$D/b.deb" \
  "https://deb.debian.org/debian/pool/main/b/bubblewrap/bubblewrap_0.8.0-2+deb12u1_amd64.deb"
echo "3cc9134a3286ad01a323dcd924ba123eb634cefaeec82d774257e06308aeaadb  $D/b.deb" | sha256sum -c -
dpkg-deb -x "$D/b.deb" "$D/x"
cp /usr/bin/bwrap "$D/image-bwrap"
trap 'sudo install -m 0755 -o root -g root "$D/image-bwrap" /usr/bin/bwrap; bwrap --version' EXIT
sudo install -m 0755 -o root -g root "$D/x/usr/bin/bwrap" /usr/bin/bwrap
bwrap --version
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 256 4096 150 \
  env $W "$N" $T --test-name-pattern='^6b\.(C03|C04|E03|R17) ' \
  test/process-bwrap-start.test.ts test/process-bwrap-end.test.ts test/process-proof-live.test.ts
)
```

### What each line may use

Status is the date Nathan approved the line. Swap is 0 and no file may pass 64 MiB in every line with B. A5 and A6 have a read-only root and a 16 MiB temp directory; A6 has Docker's own limits in place of B's, checked by L; A8 has the same root, temp directory and limits as A6 for its run, and its image build has network and a time limit but no task or memory limit. No line caps the total it writes to the VM's disk; the destructive fixtures write no file.

| ID  | Status                                                                                   | Job                                  | Runs as                         | Tasks       | Memory      | Seconds                            | Step limit, minutes |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------- | ----------- | ----------- | ---------------------------------- | ------------------- |
| G   | approved 2026-12-23                                                                      | first in every line                  | user                            | none        | none        | under 1                            | the line's          |
| L   | approved 2026-12-23                                                                      | last before every test command       | as the line                     | none        | none        | under 1                            | the line's          |
| B   | approved 2026-12-23                                                                      | every line but S1, A6 and A8         | user, with `sudo` for the scope | as the line | as the line | as the line                        | the line's          |
| S1  | approved 2026-12-23; its commands are the `uid` job's, approved with R33                 | `presets-2404`, `uid`, `destructive` | `sudo`                          | none        | none        | the step limit                     | 5                   |
| A1  | approved 2026-12-23                                                                      | `presets-2404`                       | user                            | 512         | 4 GiB       | 60; apt has the step limit         | 8                   |
| A2  | approved 2026-12-23; `X4b6\.L` and `test/server-pool.test.ts` added, approved 2026-12-26 | `presets-2404`                       | user                            | 512         | 4 GiB       | 1,200                              | 22                  |
| A3  | approved 2026-12-23                                                                      | `presets-2404`                       | root                            | 512         | 4 GiB       | 900, 360 and 900                   | 40                  |
| A4  | approved 2026-12-23                                                                      | `uid`, `presets-2404`                | root                            | 512         | 4 GiB       | 360                                | 8                   |
| A5  | approved 2026-12-23; its `USER` on 2026-12-24                                            | `uid`                                | user                            | 512         | 4 GiB       | 330 inside, 360 outside            | 8                   |
| A6  | approved 2026-12-23                                                                      | `uid`                                | Docker                          | 512         | 4 GiB       | 330 inside, 360 outside            | 8                   |
| A8  | approved 2026-12-24                                                                      | `uid`                                | Docker                          | 512         | 4 GiB       | 330 inside, 360 outside, build 300 | 13                  |
| A7  | approved 2026-12-23                                                                      | `uid`                                | user, then root                 | 512         | 4 GiB       | 60, then 360                       | 10                  |
| F1  | approved 2026-12-23                                                                      | `file-size`, one branch              | user                            | 512         | 4 GiB       | 300                                | 8                   |
| D1  | approved 2026-12-23                                                                      | `destructive`                        | user                            | 64          | 1 GiB       | 45                                 | 3                   |
| D2  | approved 2026-12-23                                                                      | `destructive`                        | user                            | 256         | 4 GiB       | 480                                | 10                  |
| D3  | approved 2026-12-23                                                                      | `destructive`                        | root                            | 256         | 2 GiB       | 200                                | 5                   |
| D4  | approved 2026-12-23                                                                      | `destructive`                        | root                            | 96          | 1 GiB       | 150                                | 4                   |
| D5  | approved 2026-12-23                                                                      | `destructive`                        | root                            | 256         | 4 GiB       | 440                                | 9                   |
| D6  | approved 2026-12-23                                                                      | `destructive`                        | user                            | 256         | 4 GiB       | 150                                | 5                   |

| ID  | What it does                                                                                                                                                                                                                                                                                                     | Worst case if a limit fails                                                                                        | Lost if refused                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| S1  | checks the user id range, then copies the checkout and Node to `/restact-ci`, owned by root                                                                                                                                                                                                                      | the job fails                                                                                                      | every root line                                                        |
| A1  | installs three Ubuntu packages, then one pool start that must be refused                                                                                                                                                                                                                                         | the pool starts and its proof touches about 2 GiB                                                                  | the AppArmor refusal stays by reading                                  |
| A2  | loads Ubuntu's own AppArmor profile for `/usr/bin/bwrap`, runs the existing bubblewrap tests and the executor server on a real bubblewrap pool (`X4b6.L01`), removes the profile                                                                                                                                 | the VM runs out of memory and the job is lost                                                                      | 24.04 has no bubblewrap row; the uid preset is its path                |
| A3  | the existing uid tests, the live proof and the contract suite, on 24.04                                                                                                                                                                                                                                          | as today on 26.04                                                                                                  | the uid row for 24.04                                                  |
| A4  | uid tests no job runs today; one `unshare -U /usr/bin/true` as a slot; on 26.04 also one bubblewrap start as root that must be refused                                                                                                                                                                           | the root host's child opens `core_pattern` to append, writes nothing and closes it                                 | 7g.K stays unrun in CI; two ADR rows stay open                         |
| A5  | the whole uid proof and one pool in a rootless container                                                                                                                                                                                                                                                         | the scope does not hold the container's processes and only podman's own 330 s does; L stops the line first         | the ADR's container leg                                                |
| A6  | the same in rootful Docker; removes the container afterwards                                                                                                                                                                                                                                                     | the container outlives the client until the clean-up                                                               | the guide does not name Docker                                         |
| A8  | builds an Alpine image (with network, a time limit and no task or memory limit; `setpriv` and `dash-binsh` are not pinned; the links to `cat` and `sed` are for `ci-own-limits.sh`), then two uid pools, one after the other, in rootful Docker; removes the container afterwards and leaves the image on the VM | the build takes the VM's memory or tasks and the job is lost; the container outlives the client until the clean-up | a uid pool on Alpine stays by reading                                  |
| A7  | turns user namespaces off, one bubblewrap start that must be refused, the uid proof and one pool, turns them on again                                                                                                                                                                                            | a later step cannot start a sandbox; it is the job's last                                                          | point 2 of https://github.com/restact/restact-js/issues/502 stays open |
| F1  | a JS run, a wasm run and a 2 MiB compile in children that cannot write a byte to a file; the pool's startup proof runs first and grows to about 2 GiB                                                                                                                                                            | the proof has the VM's memory and not 4 GiB; a child that fails to start only makes the step red                   | `-f` 0 is left out                                                     |
| D1  | as a control, the program traces one child of its own; then it traces the sandbox's pid 1 for at most 10 s, with the VM's tracing rule relaxed and then put back. Ruling 24 says one child; the control makes it two, and there is no fork loop                                                                  | the sandbox outlives its kill for 10 s                                                                             | ADR 0024 keeps the survivor in its threat model                        |
| D2  | one process forks at most 40 children that exit at once; the test's own host is killed while two verbs loop; three callers on a small pool for 180 s                                                                                                                                                             | 40 zombies, or two children that loop for up to 300 s of CPU, or a leak that fills the scope                       | zombies under bubblewrap, a dead host and leaks stay open there        |
| D3  | the same 40 forks; chains of at most 2 live processes each, 4 at once, 3 s or 5,000 generations; per slot at most 32 processes that signal their own uid for 3 s                                                                                                                                                 | up to 20,000 short forks in 3 s, never more than 8 alive; 128 busy processes for 3 s                               | the uid preset cannot be exported, by the ADR's table                  |
| D4  | fills its own scope with at most 96 idle `sleep 20` processes and kills the helper; then D3's killers in four slots, where the scope refuses the forks                                                                                                                                                           | the test's Node dies for want of a thread and the test fails                                                       | as D3                                                                  |
| D5  | D2's killed host and load, under uid                                                                                                                                                                                                                                                                             | as D2                                                                                                              | as D3                                                                  |
| D6  | replaces the VM's `bwrap` with Debian 12's 0.8.0, runs four existing tests, puts the image's back                                                                                                                                                                                                                | a later step runs on 0.8.0; it is the job's last                                                                   | 0.8.0 stays "by reading"                                               |

D3's fixture sends signals to every process its uid may signal. As a slot's uid that is the slot alone, and the fixture exits unless its uid is in 300000 to 300004. As the runner user it would end the runner's own agent and lose the job, nothing else.

D2 to D5 each hold what could be two or three lines. That gives the 40 forks and the chains a ceiling of 256 tasks where a line of their own could have 128, and the bubblewrap forks 4 GiB where 1 GiB would do. The fixtures' own bounds and the 32 tasks a slot may have do not change.

D6 downloads and runs a Debian binary. The sha256 is from Debian's build record (buildinfos.debian.net), whose SHA-1 equals snapshot.debian.org's; both were read on 2026-12-22, and the file was not downloaded. Debian 12's security archive now has 0.12.0, so 0.8.0 matters for hosts that have not updated and for the floor the refusals name.

### After a failure

- Inside a line, the first command that fails ends the line (`set -eu`). `trap ... EXIT` still runs, so A2, A6, A8, A7, D1 and D6 put back what they changed whether their tests passed or not. B stops its scope the same way. On `INT` or `TERM` its shell acts once the running command ends, and the scope's own limit (seconds + 30) holds meanwhile.
- If S1 fails, no line of the job runs.
- If another line fails, the later lines of the job still run, and the job is red. Each step has `if: ${{ !cancelled() && steps.copies.outcome == 'success' }}`, where `copies` is S1. The lines do not need each other, except that A2 needs A1's packages and is red without them.
- If a step passes its own time limit or the run is cancelled, `trap` may not run; a scope left by B then ends at its own time limit. The step limits are above B's seconds plus 30, so B ends first. After a cancel no later line runs and the VM is discarded.
- F1 has no later line.

---

## Questions for Nathan

1. **May the commands above run on GitHub's throwaway machines?** They start hostile test programs under fixed limits, install packages, change four things on that machine and put them back. Anywhere else, your own machine included, a check stops them before they do anything. One other machine would pass that check: a virtual machine that somebody builds from GitHub's own runner image and on which they set GitHub's variable by hand. (a) All of them. (b) All but the IDs you name; the table says what each costs to refuse. (c) None. Recommended: (a). Blocks Task 0b (G, L, B), Task 4 (S1, A1 to A7), Task 2 (F1), Task 5a (D1, D3, D4) and Task 5b (D2, D5, D6). Without D3 to D5 the uid preset, the one for containers, cannot be released.
2. **Should the process that runs a verb be unable to write to any file?** This closes a way around the memory limit: today code that breaks out of the engine can fill memory through files in `/dev/shm` or `/tmp`, which the limit does not count. (a) Try it once in F1, and keep it if Node still works. (b) Leave it out. Recommended: (a). It costs one more limit to keep true on each Node version. You ruled that this check never runs on your machine; (a) also lifts that once F1 is green, because every local test run then uses the limit. Blocks Task 2, and slice 6d waits for the answer.
3. **Should the pool start on Alpine images as they come?** Alpine's shell, busybox, answers one of our write checks wrongly, so the pool refuses it and says to run `apk add dash-binsh`. https://github.com/restact/restact-js/issues/435 has a second check that would let busybox stay. (a) Not for the first release; the one-line fix stays. (b) Add the check, and an Alpine test job. Recommended: (a). With (b) some good hosts are still refused, and a host that fails gets the times of its files changed. Blocks nothing here.
4. **Where does the list of startup refusals live?** There are 73 today, each with its cause and fix. ADR 0024 says the runner's README; the refusals themselves print a link to `docs/process-executor.md`. (a) Only in that guide, with a link from the README, and the ADR is corrected. (b) In both, with a second test that they agree. Recommended: (a). Blocks Task 7, and settles https://github.com/restact/restact-js/issues/791.
5. **Should a red Ubuntu 24.04 job stop a merge?** This is the "required check" setting on `main`, which only a maintainer can change. (a) Yes, after three green runs on `main` that include the fix of https://github.com/restact/restact-js/issues/801, a rare false refusal that would otherwise block unrelated pull requests. (b) No; a red job is seen and does not block. Recommended: (a). Blocks nothing in the slice.
6. **Is it all right that these are not tested?** The uid preset started by a user other than root on Ubuntu 24.04 (it is tested on 26.04), ARM machines, and Alpine. The guide says "by reading" for them. (a) Yes, for the first release. (b) Add the ones you name: the first costs about 3 minutes a run (estimate), the other two a new job each. Recommended: (a). ADR 0024 asks for none of them. Blocks nothing.

X5 before X4b (ADR 0042) is not asked here: slice 8 does not depend on it.

## Other issues, and where they belong

| Issue                                                                                  | Place                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| https://github.com/restact/restact-js/issues/793                                       | closed; nothing here                                                                                                                                                                                  |
| https://github.com/restact/restact-js/issues/790 (the wasm share of the memory limit)  | its own task before slice 9, with slice 7's approved M3 line unchanged. It moves a number in `options.ts`, which slice 9 publishes                                                                    |
| https://github.com/restact/restact-js/issues/819                                       | done                                                                                                                                                                                                  |
| https://github.com/restact/restact-js/issues/801 (a false `proof-descriptors` refusal) | its own fix, by Nathan's ruling there: the proof's extra descriptor is 100, not 3, and the refusal names the read that made it. A `proof-descriptors` refusal in slice 8's legs is then a new finding |
| https://github.com/restact/restact-js/issues/451                                       | with the Alpine image of https://github.com/restact/restact-js/issues/673 and https://github.com/restact/restact-js/issues/635, since it needs a measurement on musl                                  |

## ADR conflicts and stale lines

No ruling conflicts with the ADR in a way that stops the slice.

1. ADR 0024 Slices item 8 puts the uid preset "as root in a rootless container" in the gating set. CI runs it under `sudo` on the VM. Lines A5 and A6 close the difference.
2. ADR 0024 section 4 and the refusals name different pages for the catalogue. Question 4.
3. ADR 0024 calls 26.04 "by reading" in places; CI has measured it. Task 8.
4. `classifyPresetStart` gives `bwrap-apparmor` whenever the AppArmor setting is 1, also where user namespaces are off, so such a host is told the wrong cause. Task 1 fixes the order; line A7 relies on it, so Task 4 waits for Task 1.
5. A ruling recorded on 2026-12-15 on https://github.com/restact/restact-js/issues/247 (R29) sets the `ci` job's limit to 60 minutes; `ci.yml` has 30. Task 0 applies it.
6. `ci.yml`'s comment says the runner image has no bubblewrap; the 26.04 image has 0.11.1. Task 4.

## Not settled by this plan

- That bubblewrap's whole argv starts under the 24.04 profile, that podman accepts A5's flags in CI, that the pool starts on the cgroup mount podman gives it, and that the images hold `/usr/bin/python3` and `/usr/bin/ipcmk` are inferred. The first run of each says.
- That `systemd-detect-virt` reports a virtual machine on both images is inferred. `/imagegeneration/imagedata.json` and its text are read from the actions/runner-images build scripts. If either is otherwise, the guard stops and no line runs.
- What Question 6 lists has no test.
- Every time marked "estimate" is one.

## Later

- Slice 6d: the operator's launcher, `end` and `trustedLauncher`, and the guide's section on them.
- Slice 9: the export, core error text, black-box runs, the conformance leg, the tarball smoke.
