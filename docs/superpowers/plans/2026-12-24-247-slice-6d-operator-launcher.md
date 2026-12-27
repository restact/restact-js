# ADR 0024 slice 6d, an operator's own launcher: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an operator start the process pool under a command of their own, `launcher: { argv, end?, env?, node?, root? }` with `trustedLauncher: true`, tested as a preset is, or held to the privilege floor under `uncontained: true`. Close https://github.com/restact/restact-js/issues/893 in the same slice. Nothing is exported.

**Architecture:** The option check copies and freezes the launcher. `launchers.ts` gives it to the same spawn, proof and executor the presets use. Three parts are new: the `end` command, which replaces the group kill in the proof and at run time; the floor, a comparison of each child's privileges with the host's; and a limit shell that shows its test reached the last line. An operator's launcher takes no part in step 5 of the proof and has no `taskLimit`.

**Runtimes:** Node on Linux. Nothing here changes `createPool`, Deno, Bun or workerd. Off Linux the pool refuses as today (`not-linux`).

**Tech Stack:** the existing `node --test` files, `/bin/sh`, the distribution's bubblewrap, and on hosted machines podman, sudo and systemd as the runner image ships them. No new dependency.

**Spec:** `docs/decisions/0024-process-executor.md` sections 1, 4, 6, 7 and 8, Threat model, Slices item 6d and Test matrix, read as amended by https://github.com/restact/restact-js/pull/920. `docs/decisions/0023-executor-family.md`, rulings 6, 7, 9, 16, 17, 18, 20, 21 and 22. The core profile has no MUST on how an implementation isolates verbs, so no spec text changes.

## What the ADR rules, and where it is silent

| Point                    | Ruled, and where                                                                                                                                                                                                                                                                         | Built today                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Which combinations start | section 4's table: an argv needs `trustedLauncher: true`; `taskLimit` and `uidBase` beside it are a `TypeError`                                                                                                                                                                          | yes, in `options.ts` (6a)                  |
| What the launcher holds  | section 7: copied once and frozen, `{ argv, end?, env?, node?, root? }`; `{id}` replaced in argv and end; `node` and `root` absolute, normalised, no white space or backslash                                                                                                            | argv's shape alone; `launchers.ts` throws  |
| The reach test           | ruling 9: every attempt, in every child, as under a preset                                                                                                                                                                                                                               | the shell has it                           |
| The floor                | ruling 16 and section 4: CapPrm within the host's, NoNewPrivs not lower, uid 0 only if the host's is, a root-host attempt failing wherever it fails for the host                                                                                                                         | no; the pool treats it as "skip"           |
| The end                  | ruling 7 and section 8: `end` runs alone first, in a group of its own; the group SIGKILL is the fallback after 1 s; the end is the exit and an `end` that exited 0; after the SIGKILL only an `end` started after the exit counts; 10 s bound; reruns at once, then 1 s doubling to 30 s | the timing, for presets; no command is run |
| Without `end`            | section 8: group SIGKILL, and the exit is the end                                                                                                                                                                                                                                        | yes, for no wrapper                        |
| The proof                | section 6, steps 1 to 4; step 3 needs the exit, `end` and the found process gone within 1 s without the fallback                                                                                                                                                                         | steps 1 to 4 without `end`                 |
| Warnings                 | rulings 6 and 20: none for an opt-out                                                                                                                                                                                                                                                    | yes                                        |
| Who answers              | Threat model: the operator answers for what section 4 does not show                                                                                                                                                                                                                      | to be written in the report and the guide  |

The ADR is silent on the seven points below. The plan decides each, Task 7 writes them into the ADR, and Nathan can overrule any of them on that pull request.

1. **The limit shell's environment** (https://github.com/restact/restact-js/issues/893, point 1). An operator's argv is followed by `/usr/bin/env -i /bin/sh -c ...`, so the shell starts with an empty environment. Refusing names in `launcher.env` loses: it cannot see what the wrapper or its image sets, and podman always sets some. Cost: one more exec per child. A preset's argv does not change, since its environment is empty already.
2. **An early exit of the reach test** (the same issue, point 2). The shell sets a flag on the last line of its test and checks it before it sets any limit. The new refusal is `shell-unfinished`, under every launcher. Its opt-out is `uncontained: true` without an argv, where no test runs.
3. **An `end` without `{id}`** is a `TypeError`: it cannot name one child, and one that ends everything ends other callers' children. An argv without it is valid, since the id is an argument of each child anyway.
4. **The first word of argv and end** is an absolute path. A bare name would be looked up in the host's `PATH`. A file that is absent or cannot be run is the static refusal `launcher-absent`. Who owns the file is not checked: the operator answers for it.
5. **The floor's refusal** is one new code, `launcher-floor`. The reach codes say "where all zeros are required", which is not the floor's rule.
6. **`end` for a child that never said hello** runs too. A group SIGKILL of a container's client leaves the container.
7. **An `end` that the host cannot kill**, such as one behind `sudo`. Section 8 sends an `end` that still runs at 10 s a `SIGKILL` and runs it again, one at a time. Where that signal is refused, the host leaves the command running and goes on to the next attempt. A slot never has more than two `end` commands: while two are left, an attempt starts none, and the slot stays held until the process group of one of them is gone and a later attempt counts.

**One point amends the ADR.** Section 8 defines the end of a child as its exit and an `end` that exited 0. The plan adds a third condition for an operator's `end`: the child's Node process, where the host identified it, is gone from `/proc`. The proof checks that at startup, and the plan checks it after every call. The pull request of this plan names the amendment for Nathan. If he refuses it, `child-left` and its half of 6d.R02 leave Task 5, and nothing else changes.

**One point was put to Nathan:** a host that is pid 1 of its container is refused (Question 2, answered 2026-12-25).

## Global constraints

- Base: every branch starts from `origin/main` (`3a8445da` when this was written) or from the merge of the task before it. One PR per task, opened with `gh pr create --draft`; its body says "Part of https://github.com/restact/restact-js/issues/247".
- Node: `pnpm exec node -v` prints `v22.23.4` before a local run counts.
- Nothing is exported: `packages/runner/package.json` `exports` gains no entry. No new dependency. No option or variable turns a check off.
- **Until Task 5 the pool refuses an operator's launcher** with today's "slice 6d" text, before the proof. Tasks 1 to 4 build parts that no pool can reach.
- No run on a development machine uses podman, docker, sudo or an install, sets `RESTACT_UID`, `RESTACT_PROOF_LIVE`, `RESTACT_OPERATOR` or `RESTACT_DESTRUCTIVE`, or calls a script of `scripts/ci-*.sh`. No test exhausts forks, memory, descriptors or disk.
- Every local run that starts a process uses the scope line `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`. The classes are slice 7's: pure; B2, real children that never grow, at most 4 at once; bubblewrap B tests behind `RESTACT_BWRAP=1`, at most 4 sandboxes at once; B3 behind `RESTACT_PROOF_LIVE=1`, anything that starts a real pool or grows a child. An agent runs the first three. B3 tests of this slice run in CI alone, in the `ci` and `test-node24` jobs that set the variable already, so no local line is asked for.
- The lines under "Commands for Nathan's approval" run only on GitHub-hosted machines, after Nathan approves them. Pushing a branch whose workflow holds one counts as running it, so Task 6 is not pushed before that.
- Test names start with `6d.` and a letter: `6d.S` limit shell, `6d.O` options, `6d.C` launcher and spawn, `6d.E` `end`, `6d.F` floor, `6d.X` executor, `6d.R` report and pool, `6d.W` bubblewrap (`RESTACT_BWRAP=1`), `6d.L` B3, `6d.P` hosted (`RESTACT_OPERATOR`), `6d.D` guide and workflow. No test uses the prefix today.
- A task that adds a refusal code adds, in the same PR, its row in `test/fixtures/process/refusal-texts.json` and its heading, Fix and Opt-out in `docs/process-executor.md`, because 8.D01 to 8.D02b compare the page with the catalogue.
- A changed test keeps what it proved. Where a test asserts that an operator's launcher throws, it is changed in the task that removes the throw and gains the new assertion in the same place.
- Commands run from `packages/runner` unless marked root. One file: `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/<file>.test.ts`. The package: the scope line with `timeout 900 pnpm test`. Root: `pnpm -r typecheck` and `pnpm lint`.
- Each task is one test dispatch and one implementer dispatch of about 150 turns each. A dispatch that runs out writes a state brief: done, not done, `git diff --stat`, the next command.
- Dispatch order per task: restact-js-dev:test-engineer writes the tests and runs them red; restact-js-dev:ts-engineer makes them pass without weakening them; restact-js-dev:code-reviewer reviews; a finding is fixed in a new commit and reviewed again. The reviewer applies the edit named under "Fails without" to a scratch copy, or restores the saved bytes, and sees the test fail.
- Copy rules for texts, comments and docs: plain declarative sentences, current state only, no hype words, no em-dash chains, no emoji, no Title Case headings.
- Commits stage explicit paths, carry the author model's own `Co-Authored-By` line and no Signed-off-by line. Subject form: `<type>(runner): <subject> (ADR 0024 slice 6d, task <n>)`. An issue or PR is named by its full URL, and each GitHub text ends with "Posted by Claude (AI assistant) on behalf of Nathan Byrd".

## File map

| Files (under `packages/runner/` unless rooted)                                                                                                                          | Tasks         | What changes                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/node/process/limit.sh`, `src/process/shell.ts`                                                                                                                     | 1             | the finish flag, the floor mode, two line ids                                                                 |
| `src/process/refusals.ts`, `test/fixtures/process/refusal-texts*.json`                                                                                                  | 1, 2, 3       | three codes and two changed fixes                                                                             |
| `src/process/options.ts`                                                                                                                                                | 2             | the launcher's content                                                                                        |
| `src/node/process/launchers.ts`, `src/node/process/spawn.ts`                                                                                                            | 2, 3, 4       | the operator's launcher, `{id}`, `env`, `env -i`; `awaitStart` without its own kill; the floor's mode         |
| `src/process/preconditions.ts`                                                                                                                                          | 2             | `launcher-absent`, `host-pid-one`, the operator's `StaticInput`                                               |
| `src/node/process/operator.ts` (new)                                                                                                                                    | 3, 4, 5       | the `end` command, the host's floor reading, the runtime                                                      |
| `src/process/proof.ts`, `src/node/process/proof.ts`                                                                                                                     | 2, 3, 4       | the operator's `StaticInput`; `end` in step 3 and in the clean-up; the floor after identity and before step 4 |
| `src/process/floor.ts` (new)                                                                                                                                            | 4             | the floor's judge, pure                                                                                       |
| `src/node/process/executor.ts`                                                                                                                                          | 1, 5          | which refusals are security events; an end for every spawned child, two repairs of the end ladder             |
| `src/node/process/pool.ts`, `src/process/report.ts`                                                                                                                     | 5             | the wiring and the containment report                                                                         |
| `test/fixtures/process/launchers/session.sh`, `end-by-id.sh`, `end-client.sh` (new)                                                                                     | 3             | a launcher whose child leaves the group, and two ends                                                         |
| `test/process-operator-hosted.test.ts`, `test/process-operator-helpers.ts` (new); rooted `.github/workflows/ci.yml`, `scripts/tap-check.mts`; `test/process-ci.test.ts` | 6             | lines O1 and O2, and the `uid` job's limit                                                                    |
| rooted `docs/process-executor.md`                                                                                                                                       | 1, 2, 3, 5, 7 | the codes' entries, then the launcher's section                                                               |
| rooted `docs/decisions/0024-process-executor.md`, `0042-external-executor.md`, `CHANGELOG.md`                                                                           | 7             | the amendment, a stale sentence, the entry                                                                    |

## Order, and slice 9

Tasks 1 to 5 run one after another: 1 and 2 share `refusals.ts`, its fixtures and the guide, and 3 and 4 share `proof.ts`. Task 6 waits for Task 5 and Question 1. Task 7 waits for Task 5. Its recipe says "by reading" until Task 6 is green.

Slice 9 exports `createProcessPool` and freezes its option types, so it starts after Task 5 and merges after Task 7. If Nathan refuses the lines of Task 6, slice 9 does not wait for it: the recipe stays "by reading".

## Where each check runs

| What                                                                | Local, by an agent                          | `ci` and `test-node24` (26.04) | Hosted lines, `uid` job |
| ------------------------------------------------------------------- | ------------------------------------------- | ------------------------------ | ----------------------- |
| Options, texts, judges, end ladder with a fake child                | yes                                         | yes                            | no                      |
| The limit shell's new mode and flag, real `/bin/sh` and bash        | yes                                         | yes                            | no                      |
| `end` against a real child that left the group (`setsid`)           | yes, B2                                     | yes                            | no                      |
| Bubblewrap given as the operator's own argv                         | yes, `RESTACT_BWRAP=1`                      | yes                            | no                      |
| The whole proof and a pool under an operator's launcher             | no                                          | yes, B3                        | O1, O2                  |
| A container engine, its `end`, a container that outlives its client | no                                          | no                             | O1                      |
| A launcher that adds root or a capability                           | the judge alone, with recorded texts        | the same                       | O2                      |
| `systemd-run --user --scope` alone                                  | no: its children leave the test's own scope | no                             | O2                      |

Every test of this slice behind `RESTACT_BWRAP` goes into `process-bwrap-start.test.ts`, `process-bwrap-end.test.ts` or `process-bwrap-run.test.ts`, which line A2 of slice 8 names already: 8.C01 fails for a gated file that A2 does not name. A2's name pattern does not select `6d.`, so they do not run on 24.04, and A2 does not change.

## Threat model

The attacker controls a verb's source, a request's input and an object value, and in the worst case has escaped the engine and runs as the child. The operator writes the launcher and is trusted.

- **Attacker's data in the launcher.** None reaches it. `argv`, `end`, `env`, `node` and `root` are read once at startup, and the only substitution is the host's own 32 hexadecimal characters. No shell of the host's is started.
- **Before the job.** The reach test, the floor and the identity check of a child finish before a job is sent, so no verb runs in a child that is being judged.
- **After an escape, with the reach test.** The escape cannot read the host's environment, signal it or write the package, as under a preset. What the test does not show is the operator's: the network, siblings, other files, survivors. The containment report lists it.
- **After an escape, under `uncontained`.** The escape has at most the host's uid and capabilities. That exceeds the caller's authority, which is why it needs two named opt-outs, both `false` by default.
- **Survivors.** An escape can leave a process past its call only where the operator's `end` exits 0 too early. The host refuses that for the child's Node process and cannot see others.
- **The wrapper's `env`.** An escape may read it. The guide says to keep secrets out.
- **The channel.** It is the child's stdin and stdout, so a wrapper that logs its command's output keeps verbs' inputs and outputs. Podman does so by default. The recipe turns it off, and the guide says why.
- **Availability.** A caller can make children fail but not free a slot early: a slot is free only after the exit and a counted `end`. By reading, a caller without an escape cannot make an `end` hang. One that hangs holds its slot, and a slot has at most two, each counted until its whole process group is gone. Before Task 5 the ladder has two gaps here ("Where the ADR and the code disagree", 1 and 2), which no preset can reach.

---

## Task 1: the limit shell shows that its test finished, and knows the floor

**Files:** modify `src/node/process/limit.sh`, `src/process/shell.ts`, `src/process/refusals.ts`, `src/node/process/executor.ts` (which refusals are security events), `docs/process-executor.md` (two entries under "Refusals", and the `reach-failed` row under "Events"). Tests: `process-limit-shell.test.ts`, `process-shell.test.ts`, `process-refusals.test.ts`, `process-executor.test.ts` (6d.S10), `refusal-texts.json`.

**Interfaces** (names are pinned by the tests; the text is illustrative):

```ts
// shell.ts
type FloorSkip = "core-pattern" | "dev-null-owner"; // an attempt that also works for the host
// ShellInput gains the mode and one optional member; its other members stay as they are
type ShellInputChange = { mode: "test" | "floor" | "skip"; floorSkips?: readonly FloorSkip[] };
// the shell's mode argument: reach | skip | floor | floor+core-pattern | floor+dev-null-owner | floor+core-pattern+dev-null-owner
// line ids that are their own codes: "shell-unfinished": ["mode"], "launcher-floor": ["check", "got", "host"]
// refusals.ts
function isReachRefusal(code: RefusalCode): boolean; // a reach- code, shell-unfinished or launcher-floor
```

- In floor mode the shell makes the two root-host attempts, `core-pattern` and `dev-null-owner`, except those named after `+`. One that works writes `refuse launcher-floor check=<name> got=<opened or the uid> host=refused`. It makes no other attempt and no check of the paths' characters. It also leaves out the `[ -w /dev/null ]` control of step 2, as skip mode does (`limit.sh:176`): no attempt of the floor uses `-w`, and a host whose filter blocks that call must still start. The contract number stays 1, since host and shell ship as one package.
- A variable is set empty before the test, set to 1 by the last line of the reach test and of the floor test, and compared right after the call. If it is not 1, the shell writes `refuse shell-unfinished mode=<reach or floor>` and ends as for any refusal. The empty value is set in the script, so an inherited variable of that name is no answer. Skip mode has no test and no check.
- **At run time both codes are security events.** `executor.ts` marks a refused start as a reach refusal where the code starts with `reach-` (`executor.ts:414` and `:432`), and the scheduler makes `reach-failed` with `security: true` of it. Both places ask `isReachRefusal` instead. The kind stays `reach-failed` and no new one is added, because that event tells an operator that a child had more reach than its test allows, or that the test cannot say, and both codes mean that. The classification names the code.

**Texts:**

- `shell-unfinished`, placed before `shell-ulimit`. Cause: "the limit shell left its <mode> test before the last line, so nothing shows what the child can reach". Fix: "use dash or bash as /bin/sh, with nothing that changes how a function runs". Opt-out: the privilege kind, "`uncontained: true` with no `launcher` or a preset", since skip mode runs no test. With an operator's argv `uncontained` runs the floor's test, so it does not clear the code there.
- `launcher-floor`, placed after `reach-secret-readable`. Cause: "the launcher gives the child more than the host has: " and one of: "it runs with uid 0 (<got>), and the host does not (<host>)"; "its CapPrm is <got>, and the host's is <host>"; "its NoNewPrivs flag is <got>, and the host's is <host>"; "it could open /proc/sys/kernel/core_pattern to append, and the host cannot"; "it owns /dev/null as uid <got>, and the host does not". Fix: "start the child as the host's own uid with no added capability: give `systemd-run` a `--uid` or run it as `systemd-run --user`, or use a rootless container". Opt-out: the privilege kind, "`uncontained: true` with no `launcher` or a preset", with its cost.

**Attacker gains:** nothing new. The lines are written before Node starts, so no verb can forge one: the host reads the report only from a child that never said hello.

| Test   | What                                                                                                                                                                                                                                                                 | Fails without                                       |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 6d.S01 | a copy of the script whose reach test returns after its controls: exit 3, one line `shell-unfinished mode=reach`, and the reporter never starts. Under `/bin/sh` and bash                                                                                            | the comparison                                      |
| 6d.S02 | the same copy with the flag's variable set to 1 in the environment: the same refusal                                                                                                                                                                                 | the empty start value                               |
| 6d.S03 | the same for the floor test, `mode=floor`                                                                                                                                                                                                                            | the flag on the floor's last line                   |
| 6d.S04 | the unchanged script in reach, floor and skip mode under a clean tree: no `shell-unfinished` line                                                                                                                                                                    | a flag set too early or never (this is the control) |
| 6d.S05 | floor mode with a script copy whose `core_pattern` path is a writable scratch file: `launcher-floor check=core-pattern`; with `floor+core-pattern` no line                                                                                                           | the attempt, or the suffix                          |
| 6d.S06 | floor mode with `/dev/null` in that test's own line replaced by a scratch file the test owns: `check=dev-null-owner got=<uid>`; with its suffix no line                                                                                                              | the same                                            |
| 6d.S07 | floor mode where the package is writable and the host's pid answers signal 0: the child starts                                                                                                                                                                       | an attempt of the reach test left in floor mode     |
| 6d.S08 | pure: `shellArgs` for every set of `floorSkips`; a skip name outside the two throws; `floorSkips` beside another mode throws                                                                                                                                         | the exact mapping                                   |
| 6d.S09 | pure: both lines parsed, with a missing value and an unknown key each giving `shell-usage`                                                                                                                                                                           | the key tables                                      |
| 6d.S10 | fake child after startup: it exits 3 with the line of `shell-unfinished`, and one with that of `launcher-floor`: the exit's `start` holds the code and `reach: true`, from which the scheduler makes the event (7c.09). With a `shell-limits` line it has no `reach` | `isReachRefusal` at the exit                        |
| 6d.S11 | a script copy whose `[ -w /dev/null ]` is false: floor and skip mode start the child, reach mode refuses with `dev-null-write`                                                                                                                                       | the control left out in floor mode                  |
| golden | the two texts, each `check` value once                                                                                                                                                                                                                               | the catalogue                                       |

Two tests pin "floor" as an unknown mode today: the row "mode floor" in `process-limit-shell.test.ts` and 6a.L04 in `process-shell.test.ts`. Each keeps its assertion with the word `flooring`, and `floor+other` joins the first.

- [ ] Step 1 (test-engineer): write the tests above; run red: `pnpm exec node --test --test-name-pattern='^6d\.S' test/process-limit-shell.test.ts test/process-shell.test.ts` under the scope line. Expected: 6d.S04's reach and skip parts pass, the rest fail.
- [ ] Step 2 (ts-engineer): implement; add the two guide entries and the event's row; run the five files, `process-docs.test.ts`, then the package; `pnpm lint` runs shellcheck on `limit.sh`.
- [ ] Step 3 (code-reviewer): review, and check that no attempt of the reach test changed and `reach-spec.json` is untouched.

**Exit:** the package green; the `uid` and `presets-2404` jobs green on the pull request, since every preset runs this script.

---

## Task 2: the launcher's content and its spawn

**Files:** modify `src/process/options.ts`, `src/node/process/launchers.ts`, `src/node/process/spawn.ts`, `src/node/process/pool.ts` (the refusal moves here), `src/process/preconditions.ts`, `src/node/process/proof.ts` (`prove` builds `StaticInput` at lines 867 to 876), `src/node/process/readings.ts`, `src/process/refusals.ts`, the guide (one entry). Tests: `process-options.test.ts`, new `process-operator-spawn.test.ts`, `process-preconditions.test.ts`, `process-bwrap-start.test.ts` (6b.C01, 6d.W01), `process-uid-start.test.ts` (6c.C02), the golden file.

**Interfaces** (illustrative):

```ts
// options.ts: own properties, each read once, copied and frozen to the last string
export type OperatorLauncher = Readonly<{
  argv: readonly string[];
  end?: readonly string[];
  env: Readonly<Record<string, string>>; // no prototype, empty when absent
  node?: string;
  root?: string;
}>;
// launchers.ts
export type OperatorPreset = Readonly<{
  k: "operator";
  end?: readonly string[];
  env: OperatorLauncher["env"];
}>;
// spawn.ts: the operator's prefix is argv with {id} replaced, then "/usr/bin/env", "-i"
// preconditions.ts: a third form of StaticInput.preset; Program is a path with its reading, as the presets' binary has
type OperatorStatics = Readonly<{ k: "operator"; argv: Program; end?: Program }>;
```

- Every problem is a `TypeError` that names `launcher` and the member, and never prints a value of `env`: argv or end not a non-empty array of strings; a NUL in any string; a first word that is not absolute, or that holds `{id}` (Nathan, 2026-12-26: `argv must not hold {id} in its first word`, and the same for `end`); an `end` with no `{id}` in any later element; `env` not an object of strings, or a name that is empty or holds `=` or NUL; `node` or `root` not absolute, not normalised (an empty segment, `.`, `..` or a final `/`), or with white space or a backslash. An unknown member is ignored, as an unknown option is.
- `{id}` is replaced wherever it stands in argv and end, by the id that `childArgv` gets.
- The spawn's environment is an object with no prototype, for every launcher: Node copies inherited names too, so a name on `Object.prototype` reaches a child's wrapper today. The operator's `env` is copied into it. `NODE_V8_COVERAGE` stays undefined unless `env` names it.
- `node` and `root` default to the host's. With a `root`, the package files and the entry are named under it, by the `insidePath` the bubblewrap preset uses.
- `launcher-absent` is static, for `argv[0]` and `end[0]`: Cause: "`launcher.<argv or end>` starts with <path>, which is <absent, not a regular file or not executable>". Fix: "install that program, or give its absolute path". Opt-out: "`uncontained: true` with no `launcher`". It stands after `uid-tmp-writable` in the catalogue. A path the host cannot read is `host-file-unreadable`.
- `prove` reads both files and fills `OperatorStatics` where it builds `StaticInput`. Without that `evaluateStatic` sees no preset, and neither `launcher-absent` nor `host-pid-one` can come up.
- `host-pid-one` applies to an operator's launcher too, by Question 2.
- `launcherFor` returns the launcher, and `startPool` throws the present "slice 6d" text right after it, so 7h.03 stays green unchanged.

**Attacker gains:** nothing. A verb or caller supplies none of these values. The checks keep an operator's mistake (a relative program, a pattern in place of the id) from reaching other children, and a polluted `Object.prototype` from setting a member, an opt-out or a variable.

| Test   | What                                                                                                                                                                            | Fails without                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 6d.O01 | one valid launcher with all five members gives equal, frozen copies; a later write to the caller's object, array or env changes nothing                                         | the copy or a freeze                        |
| 6d.O02 | a table of bad values, one per rule above, each a `TypeError` naming the member                                                                                                 | that rule                                   |
| 6d.O03 | a bad env value `s3cret`: the message holds the name and not the value                                                                                                          | the message rule                            |
| 6d.O04 | getters and a Proxy: each member is read once; a throwing read is a `TypeError`; members on a prototype are not read                                                            | `readOwn`                                   |
| 6d.O05 | the table of section 4: every combination of launcher, `trustedLauncher` and `uncontained`, with `taskLimit` and `uidBase` beside an argv                                       | a cell                                      |
| 6d.C01 | pure: the prefix, the paths under `root` and `shellInputOf` agree with the child's argv                                                                                         | the mapping                                 |
| 6d.C02 | B2, 1 child: a launcher that prints its arguments: `{id}` is replaced in the first, middle and last word, twice in one word, and equals the child's `--restact-id`              | a missed replacement                        |
| 6d.C03 | B2, 1 child: `print-env.sh` sees the names of `env` and no other, with a name on `Object.prototype` and `NODE_V8_COVERAGE` set in the host                                      | the object without a prototype              |
| 6d.C04 | B2, 1 child: a launcher that exports `FUNCNEST=1`, `BASHOPTS=failglob` and `BASH_FUNC_test%%`, with a script copy that prints `/proc/$$/environ`: empty, for `/bin/sh` and bash | `env -i`                                    |
| 6d.C05 | B2, no child, through `prove`: `/dev/null`, a directory and an absent path as `argv[0]` and as `end[0]`: `launcher-absent` with the right word, and nothing is spawned          | the static check, or the reading in `prove` |
| 6d.C06 | pure: hostPid 1 with an operator's launcher is `host-pid-one`; with no launcher it is not                                                                                       | the condition                               |
| 6d.W01 | W, 1 child: the reference bubblewrap argv without `--json-status-fd`, given as an operator's, with `node` and `root` inside: the reach test passes and the child says hello     | the path mapping                            |

6b.C01 and 6c.C02 assert that `launcherFor` throws for an operator. Each asserts the returned launcher instead, and 7h.03 keeps the pool's refusal.

- [ ] Step 1 (test-engineer): write the tests; run red under the scope line, `RESTACT_BWRAP=1` for 6d.W01. Expected: 6d.O05 passes, since 6a built the table; the rest fail.
- [ ] Step 2 (ts-engineer): implement; add `launcher-absent` to the guide; run the package.
- [ ] Step 3 (code-reviewer): review, and read that no message prints a value of `env`.

**Exit:** the package green; `createProcessPool` still rejects an operator's launcher.

---

## Task 3: the `end` command, and the proof with it

**Files:** create `src/node/process/operator.ts` and the three launcher fixtures; modify `src/process/proof.ts` (`judgeEnd`), `src/node/process/proof.ts`, `src/node/process/spawn.ts` (`awaitStart`), `src/process/refusals.ts` (two fixes), the guide (two entries). Tests: new `process-operator-end.test.ts`, `process-bwrap-end.test.ts` (6d.W02), the golden file, `process-docs.test.ts` (`VARYING` and `PHRASES`).

**Interfaces** (illustrative):

```ts
// operator.ts
export type EndRun =
  | {
      k: "exited";
      code: number | null;
      signal: string | null;
      startedAtMs: number;
      atMs: number;
      stderrHead: string;
    }
  | { k: "not-started"; errno: string }
  | { k: "left"; pid: number } // the bound passed and the command's group still has a member, killed or not
  | { k: "full" }; // two commands are left already, so none was started
// The commands left behind for one slot, or for one canary, by process group: runEnd adds one whose group still has a
// member when it answers, and drops it once signal 0 to the group gives ESRCH.
export type EndsLeft = Set<number>;
export function runEnd(
  o: {
    end: readonly string[];
    env: OperatorLauncher["env"];
    id: string;
    keepStderr: boolean;
    left: EndsLeft;
    kill?: (group: number) => void; // a seam for tests; it throws as process.kill does
  },
  signal: AbortSignal,
): Promise<EndRun>;
// spawn.ts: awaitStart(sp, host, o) gains o.kill?: boolean, true when absent
```

- `runEnd` starts the command with no shell, directory `/`, the launcher's `env` alone, a process group of its own, no stdin and no stdout, and does not keep the host's event loop alive. On abort it sends `SIGKILL` to that group while the command has not exited. `keepStderr` holds the first 4,096 bytes; without it stderr is ignored.
- **`runEnd` always settles.** At most 250 ms after the abort it answers `left` if the command's group still has a member, whether the signal was refused (`EPERM`, as for a command behind `sudo`), had no effect yet or reached only a part of the group. It closes its end of the command's stderr and holds nothing else of it, so a left command does not keep the host alive. The next attempt can then start, at run time (`executor.ts:356` to `:364` waits for this answer) and in the proof's clean-up.
- **What bounds the commands left.** `left` is one set for each slot, kept across the children of that slot, and one for each canary. A command counts as left while its process group has any member, and not only while the command itself runs: where `end` is a script that calls `sudo`, the group `SIGKILL` ends the script and is refused for the root process below it. Signal 0 to the group tells: `ESRCH` means gone, and success or `EPERM` means a member is left. `runEnd` asks this for each entry before it starts a command, and adds a command that exited by itself but left a member too. While the set holds two, it starts nothing and answers `full` at once. A process that leaves the group is not counted: the guide tells the operator that `end` starts nothing that outlives it. So a pool never has more than 2 × `maxProcesses` `end` commands, and a proof two for each canary, each with the processes that the command itself started. Without the bound a hung `sudo` would be added about every 40 s for each lost slot.
- `awaitStart` sends the group `SIGKILL` itself when a start is refused by its window or by `not-started` (`spawn.ts:331`), which is before the clean-up and so before `end`. For an operator's launcher with an `end` the proof passes `kill: false`: the refusal goes to the clean-up, and `end` is the first thing that ends the child (ruling 7). A preset, no wrapper and an argv without an `end` keep the kill.
- In step 3 an operator's canary with an `end` is ended by it alone. Within `END_WAIT_MS` (1,000 ms) of its start all three must hold: the command exited 0, the spawned process exited, and the process found at hello is gone by its start time. The refusal is `proof-end` with check `end`, `exit` or `gone`, the first that fails in that order, and for `end` the command's stderr as the Raw line. No group kill is sent inside the window. Without an `end` the group kill is the end, as today.
- The clean-up of a failed or finished proof ends every canary that was spawned, identified or not, all at once and in section 8's order. The canary's stdin is closed, as today. Then `end` runs alone, with the 10 s bound; after 1 s the group `SIGKILL` where the spawned process has not exited; then, for each whose `end` did not count or began before that kill's exit, one more `end`, also where the first was left running. The start-time kill of an identified process stays as the last step, and so does the scan for strays of a canary that said hello and was not identified (`node/process/proof.ts:1101` to `:1107`). With two hung ends the rejection comes about 21 s after the refusal. A canary whose `end` never counted adds `proof-end` with check `end` to the rejection, after the first refusal, as the uid preset's clean-up does.
- No step 5: `startProof` gets no preset name for an operator, so the plan has no reap canary.
- `proof-end`'s Fix for check `end`: "make `end` exit 0 within 1 s, and only once nothing of that child is left, also when it finds none". `host-file-unreadable`'s Fix for reason `permission` on `/proc/<pid>/fd` or `environ` of a child: "run the children as the host's own uid, or in a user namespace that the host's uid made; for children under another uid use the uid preset".

**The fixtures:** `session.sh` runs the child by `setsid` with `--wait`, so the child leaves the process group, keeps descriptors 0 to 2, and the spawned process stays until it ends, as an engine's client does. `end-by-id.sh <id>` sends `SIGKILL` to every process whose command line holds the exact argument `--restact-id=<id>`, waits until none is left for at most 1 s, and exits 0, also when it finds none. `end-client.sh <id>` ends the waiting client alone and exits 0. The id is 128 random bits of this test's own child, so no other process matches. Every test calls `end-by-id.sh` for each child it spawned in `finally`.

**Attacker gains:** nothing at startup, where no verb runs. The proof is what keeps an operator's faulty `end` from leaving a verb's process running past its call.

| Test   | What (B2, at most 4 idle children)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Fails without                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 6d.E01 | `runEnd` in `/` with `env` alone, a group of its own, `{id}` replaced, no stdin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | each property, asserted alone                                                              |
| 6d.E02 | `/bin/sleep 30` aborted after 200 ms: its group is gone within 1 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | the group kill on abort                                                                    |
| 6d.E03 | a host script that starts `runEnd` on `sleep 5` and has nothing else to do exits within 1 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | the unref                                                                                  |
| 6d.E04 | an absent program is `not-started` with `ENOENT`; no throw, no unhandled rejection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | the error path                                                                             |
| 6d.E05 | `session.sh` and `end-by-id.sh`: the canary's end passes, and no group kill was sent (a spy on `killGroup`)                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `end` in place of the group kill                                                           |
| 6d.E06 | `session.sh` with no `end`: `proof-end`, check `gone`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the start-time check                                                                       |
| 6d.E07 | ends that do nothing (`/usr/bin/true`), name another id or end the client alone (`end-client.sh`): `proof-end`, checks `exit`, `exit` and `gone`                                                                                                                                                                                                                                                                                                                                                                                                                        | each of the three conditions                                                               |
| 6d.E08 | an `end` that exits 1 with a message, and one that hangs: check `end`, the message in the Raw line, the hung one's group gone                                                                                                                                                                                                                                                                                                                                                                                                                                           | the exit status, the bound                                                                 |
| 6d.E09 | a stand-in for Node under `session.sh` that never says hello, and one whose first line is no hello, with the hello window shortened by a seam: the start is refused, and the record of calls shows `end` started first and no group kill, by `awaitStart` or by the clean-up, in the 1,000 ms after it. No process with the id is left                                                                                                                                                                                                                                  | `kill: false` in `awaitStart`; the order in the clean-up; `end` for an unidentified canary |
| 6d.E10 | the clean-up with an `end` that fails once and then works: nothing left and one refusal; with one that always fails: `proof-end` added                                                                                                                                                                                                                                                                                                                                                                                                                                  | the second try, the added refusal                                                          |
| 6d.E11 | pure: `judgeEnd` at 1,000 and 1,001 ms for each of the three times, and their order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | a bound                                                                                    |
| 6d.E12 | pure: the plan for an operator's launcher has no reap canary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | the preset name passed on                                                                  |
| 6d.E13 | an `end` that cannot be killed: `/bin/sleep 30` with a `kill` seam that throws `EPERM` and signals nothing, aborted after 200 ms: `left` with its pid within 500 ms of the abort, while it still runs, and a host script with nothing else to do exits. A second one is left too; a third call answers `full` and starts nothing; after one of the two exits a call starts again. The same with an `end` that is a script whose child stays when the seam kills the leader alone: `left`, counted until that child is gone. The test ends its own commands in `finally` | the answer without an exit; the bound of two; the count going down                         |
| 6d.E14 | the clean-up of a refused start with that `end`, its 10 s bound shortened by a seam, for 2 canaries: the rejection arrives, holds the first refusal and then `proof-end` with check `end`, and two commands were started for each canary and no third                                                                                                                                                                                                                                                                                                                   | the clean-up waiting for an exit                                                           |
| 6d.W02 | W, 2 children: the bubblewrap argv as an operator's, no `end`: the group kill ends both and their inits within 1 s                                                                                                                                                                                                                                                                                                                                                                                                                                                      | none: a control that the plain path still works                                            |

- [ ] Step 1 (test-engineer): write the fixtures and tests; run red under the scope line. Expected: 6d.W02 passes on arrival.
- [ ] Step 2 (ts-engineer): implement; the guide's two entries; run the package.
- [ ] Step 3 (code-reviewer): review; ask of each path in `proof.ts` that can throw whether every spawned canary still gets its `end`, and of each `killGroup` in `proof.ts` and `spawn.ts` whether it can come before that `end`.

**Exit:** the package green; after the file has run no process's command line holds the id of a child it started, which its last test checks.

---

## Task 4: the privilege floor

**Files:** create `src/process/floor.ts`; modify `src/node/process/operator.ts`, `src/node/process/proof.ts`, `src/node/process/spawn.ts` (the mode and `floorSkips`), `src/process/proof.ts` (`ContainmentProof.reach` gains `"floor"`). Tests: new `process-floor.test.ts`, `process-bwrap-start.test.ts` (6d.W03).

**Interfaces** (illustrative):

```ts
// floor.ts, pure. Every field as the host reads it from its own /proc
export type Privileges = Readonly<{
  uids: readonly number[];
  capPrm: bigint;
  noNewPrivs: 0 | 1;
  uidMap: readonly IdRange[] | undefined; // undefined: a map that does not parse
}>;
export function judgeFloor(child: Privileges, host: Privileges): Refusal | undefined; // launcher-floor
// operator.ts
export type FloorHost = Readonly<{ own: Privileges; skips: readonly FloorSkip[] }>;
export function readFloorHost(): FloorHost | Refusal;
```

The rule, in this order:

1. **uid:** the child has 0 in any of its four uids and the host has it in none. The kernel shows `/proc/<pid>/status` in the reader's user namespace, so the host's read of the child is ADR 0024's "as the host's user namespace sees them", and a uid 0 that a namespace maps to the host's own uid reads as the host's uid.
2. **NoNewPrivs:** the child's is 0 and the host's is 1.
3. **CapPrm:** a bit the host does not have, unless the child's user namespace lies below the host's and does not map the host's uid 0. The bits are raw and carry no namespace, so `uid_map` decides: the bits count where the map equals the host's own reading of its own map (the same namespace), where an outer range holds 0, and where it does not parse. A namespace below with an equal map is counted too, which refuses more and never less.

- **The host reads itself for each child.** It reads its status and `uid_map` right before it judges the child, and, when it builds the child's argv, whether it can open `core_pattern` to append (opened and closed, nothing written) and whether it owns `/dev/null` with a uid that is not the overflow uid. The last two become `floorSkips`; an attempt that the host could not make for itself is not skipped. One reading at startup would save a few file reads a child, and would be wrong for a host that gives up its uid after the pool has started (`process.setuid`): that host would go on accepting uid 0.
- Under `reach: "floor"` the proof judges every canary right after `identify()` and before step 4's `state()`. `state()` reads the canary's descriptors and environment, which the kernel refuses for a process with another uid or more capabilities than the host. After it, such a launcher would get `host-file-unreadable` and never `launcher-floor`. A child's status and `uid_map` are open to every uid. Where the host cannot read them, as with a `/proc` that hides other users' processes, the refusal is `host-file-unreadable`.
- **The kernel's own answer (ruling, Nathan, 2026-12-26).** After the three rules the host must be able to read the link `/proc/<pid>/ns/mnt` of the child. The kernel allows that read only to a process that has at least the child's authority (ptrace_may_access, PTRACE_MODE_READ_FSCREDS). The three rules cannot tell a user namespace above the host's from one below: where the host runs in a user namespace of its own, a child started outside it can have an equal or unremarkable map, and root there reads as the overflow uid. A denial is `launcher-floor` with the check `host-read`. Any other failure of the read is `host-file-unreadable`, and a child that is gone is `proof-canary-lost`. Step 4's read of the child's environment needs the same permission. One case is refused that step 4 may let pass: from about Linux 6.15 (by reading, not measured) CAP_PERFMON or CAP_SYS_ADMIN also opens the environment, so a root host with one of them and without CAP_SYS_PTRACE whose launcher moves the child to another uid. The kernel also denies the read for a child with less than the host, where the child has another uid or gid or is not dumpable, so the text does not say that the child has more. Task 5 makes the same check for each child, through the same function.
- The three rules say nothing about groups, other uids, the network or files. The guide and the report say so.

**Attacker gains:** the floor stops an argv that would give an escape root or a capability the host lacks. With both opt-outs set, an escape has the host's own authority, by ruling 16, and never more.

| Test   | What                                                                                                                                                                                                                                                                                                                                    | Fails without                                              |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 6d.F01 | pure: equal privileges pass, for a plain host, a root host and a host with NoNewPrivs 1                                                                                                                                                                                                                                                 | a rule that refuses equality                               |
| 6d.F02 | pure: uid 0 as real, effective, saved and file-system uid, each alone                                                                                                                                                                                                                                                                   | one of the four fields                                     |
| 6d.F03 | pure: NoNewPrivs in its four pairs                                                                                                                                                                                                                                                                                                      | the direction                                              |
| 6d.F04 | pure: one added bit with the host's map, with a map that holds outer 0, with one that does not, with a map that does not parse, and with the outer id 4294967295, which the kernel shows for an id that the host's namespace does not map, so the child's namespace is not below the host's: refused, refused, passes, refused, refused | each branch; `parseIdMap` taking the unmapped id for an id |
| 6d.F05 | pure: recorded `/proc` texts: `sudo systemd-run` without `--uid` refuses by uid; a user scope, a systemd service with `--uid` and a rootless container pass. The texts are recorded by hand on a host that has them, with ids replaced, or written from proc(5) and marked so                                                           | the parse and the rule together                            |
| 6d.F06 | B2, 1 child under `/usr/bin/env` as the whole argv: the real reads pass. With a host reading that says NoNewPrivs 1, and with one that lacks a bit the child is given, `launcher-floor`, also where a seam makes step 4's reads of the child fail with `EACCES`                                                                         | the wiring in the proof; the floor judged after `state()`  |
| 6d.F07 | B2: `readFloorHost` on this machine gives no skips; with injected reads that succeed, both; `core_pattern`'s text is the same before and after                                                                                                                                                                                          | the mapping                                                |
| 6d.F08 | B2: a spawn under the floor passes the shell `floor` and its suffixes, and a spawn under the reach test never does                                                                                                                                                                                                                      | the mode                                                   |
| 6d.F09 | pure: a host reading that changes between two children, from uid 0 to another uid: a uid 0 child passes under the first and is refused under the second, and the second spawn has no skip                                                                                                                                               | one reading for the pool's life                            |
| 6d.W03 | W, 1 child: bubblewrap as an operator's argv with `--cap-add ALL` in its own user namespace, which maps no uid 0 of the host's: starts under the floor, refuses with `reach-cap-prm` without `uncontained`                                                                                                                              | rule 3's exception; the reach test under an argv           |

- [ ] Step 1 (test-engineer): write the tests; run red under the scope line, `RESTACT_BWRAP=1` for 6d.W03.
- [ ] Step 2 (ts-engineer): implement; run the package.
- [ ] Step 3 (code-reviewer): review the rule against section 4's paragraph, word by word.

**Exit:** the package green.

---

## Task 5: the executor, the pool and the report

**Files:** modify `src/node/process/executor.ts`, `src/node/process/operator.ts` (`operatorRuntime`), `src/node/process/pool.ts`, `src/process/report.ts`, the guide. This task makes the launcher start, so line 3's sentence that it is refused goes here, "Events" gains the four words below, and a section "Your own launcher" begins with what the option is and the list the report prints. Task 7 completes it. Tests: `process-executor.test.ts`, `process-pool.test.ts` (7h.03, 7h.17), new `process-operator-run.test.ts`, `process-bwrap-run.test.ts` (6d.L02), `process-docs.test.ts` (8.D03), `external-wire.test.ts` (a hello with `operator` and `floor`).

**Interfaces** (illustrative):

```ts
// executor.ts, a new member of PresetRuntime; a runtime with both it and end is a TypeError at creation
endSpawned?(c: { slot: number; spawned: Spawned; found?: Found }, signal: AbortSignal): Promise<EndVerdict>;
// report.ts
NOT_CONTAINED.operator: readonly string[];
```

- `endSpawned` is asked for every child that was spawned, identified or not, and runs before any group kill: a failed start under it sends no kill of its own first. `operatorRuntime` gives it when the launcher has an `end`, and gives `afterHello` under the floor. Without an `end` the end is the group SIGKILL and the exit.
- Its verdict counts when the command exited 0 and, where the child was identified, its Node process is gone by start time, read at once and then every 10 ms for at most 250 ms. The words in an `end-rerun` event are `end-failed`, `end-not-started`, `child-left` and, for `full`, `end-running`. An attempt that reached the 10 s bound is the executor's own `end-timeout`, whether its command was killed or left. `operatorRuntime` keeps one `EndsLeft` for each slot.
- **Two repairs of the ladder**, for any end. A group SIGKILL clears an answer that counted before it, and a new attempt starts after the exit. And the 1 s to `lost` starts at the fallback also where the signal could not be sent, as when the spawned process is `sudo`.
- **A floor refusal after hello is a security event.** The path that takes `afterHello`'s refusal (`executor.ts:478`) sets no reach flag today, so it would emit `start-failed` with `security: false`. It asks `isReachRefusal` (Task 1), as the two others do, and the event is `reach-failed` with `security: true`. No preset's `afterHello` answers with such a code.
- `pool.ts` passes `o.reach` on as it is, judges each child under the floor by Task 4's one function, the read of `ns/mnt` included, and loses the "slice 6d" throw.
- The report says `preset: "operator"`, `presetVersion: "none"` and `reach` `test` or `floor`. Under the floor `notContained` also gets the line that the reach test did not run.

**The report's lines**, each at most 256 bytes of printable ASCII:

- "The network is not tested: an escaped verb has what the launcher leaves open."
- "The child's groups are not compared with the host's: a group that the launcher adds, such as docker, gives an escaped verb its files and sockets."
- "Other children, processes that outlive the call, and the host's other files and processes are not tested."
- "An escaped verb can exhaust the host's memory: each process has its own data limit, no task limit applies, and shared memory is not counted."
- "An escaped verb may read the launcher's env, in /proc/1/environ for one: put no secret in it."
- "Cgroup files that the child can write are not tested."
- "The launcher's programs, and the /bin/sh, env, cat, readlink and libraries inside it, are trusted; startup does not check who can write them."
- "Where end exits 0 while a process of the child runs, that process keeps running after the call."
- "No filter on system calls is tested: a kernel bug is open to an escaped verb."

**Attacker gains:** without the repairs, a caller who makes a start fail while a container's client is still creating it could leave the container running with its slot free, so more children would run than `maxProcesses` allows. With them the slot waits for an `end` that began after the exit.

| Test   | What                                                                                                                                                                                                                                                                                                                                                                                                     | Fails without                                                                |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 6d.X01 | fake child: a refused start (bad hello, no identity, `ready-timeout`, exit before hello) runs `endSpawned` once with `found` absent, and no group kill before 1,000 ms                                                                                                                                                                                                                                   | the hook, the order                                                          |
| 6d.X02 | fake child: an attempt counts at 50 ms with no exit, the fallback goes at 1,000 ms, the exit comes at 1,010 ms: not ended until an attempt that began after the exit counts                                                                                                                                                                                                                              | the first repair                                                             |
| 6d.X03 | the same with `killGroup` answering false: `lost` at 2,000 ms with the child's pid                                                                                                                                                                                                                                                                                                                       | the second repair                                                            |
| 6d.X04 | a preset's `end` keeps its rules: 7e.05 to 7e.08 and 7e.25 to 7e.28 pass unchanged. 7e.29 answers before the fallback and exits a minute later, so under the repair a second attempt has to run: it keeps its assertions and gains that one                                                                                                                                                              | none: the guard on this change                                               |
| 6d.X05 | both `end` and `endSpawned`: `TypeError`; either on `Object.prototype` is ignored                                                                                                                                                                                                                                                                                                                        | the own-property read                                                        |
| 6d.R01 | B2 with a canned proof: a pool under `session.sh` and `end-by-id.sh`: a JS run is ok, a looping verb is `timeout`, each child is gone within 1 s, the slot is used again                                                                                                                                                                                                                                 | the runtime                                                                  |
| 6d.R02 | the same with an `end` that fails twice and then works: two `end-rerun` events `end-failed`, the slot held until the third; with one that exits 0 and does nothing: `child-left`, then `lost`                                                                                                                                                                                                            | the verdict                                                                  |
| 6d.R03 | the same after `close()`: `end` runs on, and the host process exits though `end` hangs                                                                                                                                                                                                                                                                                                                   | the unref at run time                                                        |
| 6d.R04 | the floor at run time, through the pool: `afterHello` refuses a child with injected reads. No job is written, the call answers `unavailable`, and the one event is `reach-failed` with `security: true`, classification `launcher-floor` and the slot. There is no `start-failed`                                                                                                                        | the hook; the flag on `afterHello`'s path                                    |
| 6d.R05 | the report for `test` and `floor`, its lines, ASCII and length; the external wire takes it; the guide lists the lines (8.D03)                                                                                                                                                                                                                                                                            | each field                                                                   |
| 6d.R06 | an operator's launcher reads no Yama setting and emits no event of its own (7h.17's case)                                                                                                                                                                                                                                                                                                                | rulings 6 and 20                                                             |
| 6d.R07 | pure, fake clock and a fake `runEnd`: the first child's `end` is never seen to exit: `end-timeout` at 10 s, and the next attempt starts at once and counts. The slot's second child leaves another: the attempt after it starts nothing and is `end-running`, and the slot is held and lost. When one of the two exits, the next attempt starts, counts and frees the slot. Another slot is not affected | the rerun after `left`; the set kept across children and apart for each slot |
| 6d.L01 | B3, in CI: a real pool under `session.sh` and `end-by-id.sh` with `uncontained: true` and 896 MiB, `size` 2, `maxProcesses` 3: report `operator` and `floor`, a run, a timeout, `close()`, and no process with any of its ids                                                                                                                                                                            | the parts together                                                           |
| 6d.L02 | B3 and `RESTACT_BWRAP=1`, in CI, in `process-bwrap-run.test.ts`: a real pool under the bubblewrap argv as an operator's: report `operator` and `test`                                                                                                                                                                                                                                                    | the reach test under an argv                                                 |

7h.03 becomes the case that an operator's launcher reaches `prove` with the reach and launcher it was given.

- [ ] Step 1 (test-engineer): write the tests; run red under the scope line, 6d.L alone left to CI.
- [ ] Step 2 (ts-engineer): repair the ladder in one commit, with 6d.X02 and 6d.X03; the hook, runtime, pool and report in the next. Run the package.
- [ ] Step 3 (code-reviewer): review the ladder against section 8's "After the group `SIGKILL` only an `end` started after the exit counts".

**Exit:** the package and both B3 tests green in `ci` and `test-node24`; `package.json`'s `exports` unchanged. If a dispatch runs out of turns, split after the first commit of Step 2, never inside the ladder.

---

## Task 6: the hosted legs

**Files:** create `test/process-operator-launchers.ts` (the launchers below, as functions of the image, the two directories and the uid; it imports nothing, because the lint job reads it), `test/process-operator-helpers.ts` and `test/process-operator-hosted.test.ts`; modify rooted `.github/workflows/ci.yml` (two steps in the `uid` job, after the Alpine step and before the step that turns user namespaces off, which stays last; the job's limit and the comment above it, as below), rooted `scripts/tap-check.mts` with its test (the lines O1 and O2), `test/process-ci.test.ts` (8.C02's order and texts, and the job's limit in 8.C01). Waits for Task 5 and Question 1.

Every test is skipped unless `RESTACT_OPERATOR` is `podman` or `systemd`, and with it set a missing program fails and does not skip. With it set, and only then, the file's first act runs `ci-hosted-only.sh` and checks the scope's limits, as `process-destructive.test.ts` does, and stops if either fails. Without it the file runs no script and starts nothing, so `pnpm test` on a development machine skips every test in it.

**The job's limit.** The `uid` job's step limits come to 122 minutes today under a job limit of 120. The two steps add 12 and 8, which makes 142, so the job's `timeout-minutes` goes from 120 to 140. The comment above it (`ci.yml:332` and `:333`) lists each limit and is rewritten: the setup step and the twelve test steps have 5, then 18, 8, 18, 18, 8, 8, 8, 8, 13, 12, 8 and 10 minutes, 142 in all, and if nearly all of them hang, the job's limit ends the job first. Cost: a job in which nearly every step hangs runs 20 minutes longer.

**The launchers the tests start.** `U` and `G` are the runner's uid and gid. These are part of what Question 1 approves.

```text
podman  argv  /usr/bin/podman --cgroup-manager=cgroupfs run --rm -i --name=restact-{id} --cgroups=disabled --pull=never
              --log-driver=none --network=none --read-only --cap-drop=all --security-opt=no-new-privileges
              --volume=/restact-ci/node:/opt/node:ro --volume=/restact-ci/work/packages/runner:/opt/restact:ro IMG
        end   /usr/bin/podman --cgroup-manager=cgroupfs rm -f -i -t 0 restact-{id}
        node  /opt/node/bin/node      root  /opt/restact
        env   PATH=/usr/bin:/bin, HOME, USER and XDG_RUNTIME_DIR as the line gives them
service argv  /usr/bin/sudo -n /usr/bin/systemd-run --pipe --wait --collect -q --expand-environment=no
              --unit=restact-{id} -p TasksMax=64 -p MemoryMax=512M -p MemorySwapMax=0 -p RuntimeMaxSec=30 --
        end   /usr/bin/sudo -n /usr/bin/systemctl stop restact-{id}*.service
added   argv  /usr/bin/sudo -n /usr/bin/setpriv --reuid=U --regid=G --init-groups --inh-caps=+net_raw --ambient-caps=+net_raw --
        end   /usr/bin/sudo -n /bin/sh /restact-ci/work/packages/runner/test/fixtures/process/launchers/end-by-id.sh {id}
scope   argv  /usr/bin/systemd-run --user --scope -q --collect --expand-environment=no --unit=restact-{id}
              -p TasksMax=64 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=240 --
        env   XDG_RUNTIME_DIR as the line gives it
```

`--expand-environment=no` matters: systemd-run expands variables in the command's arguments by default (its manual), and the limit shell's text is one of them. `systemctl stop` with a pattern that matches no unit is not an error (its manual), so that `end` exits 0 when it finds none. `--log-driver=none` matters: a container's stdout is the channel, and podman's default log driver is `journald` (its manual), so verbs' inputs and outputs would be kept in the host's journal. `--cgroup-manager=cgroupfs` and `--cgroups=disabled` keep the containers inside the line's own scope and are for CI alone.

| Test   | Line  | What                                                                                                                                                                                                                                                                                                                                                                                  | Fails without                              |
| ------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 6d.P01 | O1    | a real pool under the podman launcher, 896 MiB, `size` 2, `maxProcesses` 3: report `operator` and `test`; the cgroup of a waiting child, read by the host, is the line's own scope; a JS run and a wasm run; a looping verb is `timeout` and its container is gone within 2 s; after `close()` `podman ps -a` names no `restact-` container. The slowest end of the proof is recorded | the recipe, `end`                          |
| 6d.P02 | O1    | the same launcher with no `end`, and with an `end` for another name: `proof-end` both times. The test removes the containers and asserts none is left                                                                                                                                                                                                                                 | step 3's checks on a real engine           |
| 6d.P03 | O1    | a host process with an idle pool is killed: whether its containers end within 30 s is recorded, either way passes, and the test removes what is left. The guide says which it was                                                                                                                                                                                                     | none: a measurement                        |
| 6d.P04 | O2    | the service launcher under `uncontained`: `launcher-floor` with check `core-pattern` first and `dev-null-owner` after it, both from the shell before its hello, and no unit `restact-*` left                                                                                                                                                                                          | the floor's two attempts on a root service |
| 6d.P05 | O2    | the added capability under `uncontained`: `launcher-floor` with check `cap-prm`, and no process with the id left                                                                                                                                                                                                                                                                      | the CapPrm rule on a real process          |
| 6d.P06 | O2    | the scope launcher under `uncontained`, `size` 1, `maxProcesses` 2: starts, report `floor`, a run is ok                                                                                                                                                                                                                                                                               | the floor refusing too much                |
| 6d.P07 | O2    | the scope launcher without `uncontained`: refused, the first code starting with `reach-`                                                                                                                                                                                                                                                                                              | the reach test under an argv               |
| 6d.D06 | local | pure: the two steps hold the lines below word for word, behind the guard, in this order; each `6d.P` test is selected by one line; the file gated on `RESTACT_OPERATOR` is the one the lines name; the job's limit is 140 and its comment lists the steps' own limits in order                                                                                                        | the pins of 8.C01 and 8.C02                |

In 6d.P04 the shell refuses before the host has a process to judge, so the host's own uid rule on a real root process stays tested by 6d.F05's recorded texts, whatever the answer to Question 1.

**Attacker gains:** nothing. These jobs get no secret, as the `uid` job today.

- [ ] Step 1 (test-engineer): write the helpers, the tests, 6d.D06 and the changed 8.C01 and 8.C02; run 6d.D06 red locally. The `6d.P` tests are read, not run.
- [ ] Step 2 (ts-engineer): the workflow steps and `tap-check` entries.
- [ ] Step 3 (code-reviewer): compare each line and launcher with this plan, character by character, before the push.
- [ ] Step 4 (orchestrator): push after the approval; read both steps' output, and the `uid` job's duration before and after.

**Exit:** O1 and O2 green on the pull request. If P01 fails because `--rm` and `end` remove one container at the same time, `--rm` leaves the recipe, which is a changed line and needs a new approval.

---

## Task 7: the guide, the ADR and the changelog

**Files:** rooted `docs/process-executor.md`, `docs/decisions/0024-process-executor.md`, `docs/decisions/0042-external-executor.md`, `CHANGELOG.md`; `test/process-docs.test.ts`. By restact-js-dev:docs-keeper. Waits for Task 5; the recipe's "by reading" goes when Task 6 is green.

**The guide.**

- The second paragraph says that a launcher of your own is a third way, and links to its section. "Choose by host" gains no row, and 8.D04 holds their number.
- The section "Your own launcher", which stands after "The uid preset", holds:
  - What it is for: a host where neither preset fits, such as one with rootless podman. It needs `trustedLauncher: true`, because you answer for what startup does not test. The pool never picks it by itself.
  - The five members, as a table: what each is, its rule, its default.
  - What the launcher must do, from section 7: pass descriptors 0 to 2 unchanged and its arguments unchanged; give `/bin/sh` (dash or bash), `/usr/bin/env`, `cat`, `readlink`, a `/proc` of its own, Node and the same version of the package read-only; run the child as the host's own uid or in a user namespace the host made; and end everything within 1 s of a group `SIGKILL`, or of `end`.
  - `end`: exits 0 only when nothing of that child is left or will start, also when it finds none. It is run again until it does. An engine's client needs one, since killing the client leaves the container.
  - The container recipe below, with a sentence for each flag that is easy to leave out: `--log-driver=none`, `--network=none`, `--read-only`, `--cap-drop=all`, `--pull=never`, and an `end`. It says to add `--memory` and `--pids-limit` where podman may manage cgroups, by reading. It says rootless only: under a rootful engine the child is the machine's root, and startup refuses it.
  - What CI ran, under the recipe: "CI runs this launcher with `--cgroup-manager=cgroupfs` added to both commands and `--cgroups=disabled` to the first, which keep its containers inside the test's own limits. Without them, as printed here, it has not been run."
  - A host that is process 1 of its container, by Question 2's answer. On Kubernetes the fix is an init such as tini in the image, or `shareProcessNamespace: true` with its cost, that the pod's containers see and signal each other's processes. `--init` is a flag of Docker and podman.
  - `end` starts nothing that outlives it. A process it leaves in its group counts as a left command, and two of those hold the slot. Startup does not show this, because such an `end` can exit 0.
  - An `end` behind `sudo`: the host cannot kill it, so give it a time limit of its own, such as `/usr/bin/timeout -k 1 8` after `sudo -n`.
  - With `uncontained: true` the reach test does not run, and a child may hold nothing the host lacks. For internal systems, trusted code and development.
  - "What an escape keeps under your own launcher": the report's lines, from Task 5 (8.D03 checks them).
- "Testing your setup": the reach test runs under your own launcher too.

The recipe, as the guide prints it. Image, directories, home and uid are the reader's:

```js
{
  trustedLauncher: true,
  launcher: {
    argv: [
      "/usr/bin/podman", "run", "--rm", "-i", "--name=restact-{id}", "--pull=never", "--log-driver=none",
      "--network=none", "--read-only", "--cap-drop=all", "--security-opt=no-new-privileges",
      "--volume=/opt/node:/opt/node:ro", "--volume=/srv/app/runner:/opt/restact:ro",
      "docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
    ],
    end: ["/usr/bin/podman", "rm", "-f", "-i", "-t", "0", "restact-{id}"],
    env: { PATH: "/usr/bin:/bin", HOME: "/home/app", USER: "app", XDG_RUNTIME_DIR: "/run/user/1000" },
    node: "/opt/node/bin/node",
    root: "/opt/restact",
  },
}
```

**ADR 0024**, each dated and marked as this record's design: section 4, the floor is judged from the host's own `/proc` before a child gets a job, with rule 3's reading of `uid_map`, the read of the child's `ns/mnt` link that the kernel has to allow (Nathan, 2026-12-26, https://github.com/restact/restact-js/issues/247#issuecomment-8085185109), and the code `launcher-floor`; section 2, the finish flag and `shell-unfinished`; section 8's list of events, `reach-failed` for `shell-unfinished` and `launcher-floor` too; section 7, `env -i` in front of the limit shell under an operator's argv, the absolute first words, the `{id}` an `end` needs, `launcher-absent`, and what podman's log driver would write; section 8, `end` for a child never identified, an `end` that the host cannot kill and the two commands a slot may have, that a group `SIGKILL` clears an earlier answer, and, marked as an amendment and only if Nathan approved it, the third condition of an end; section 6, step 4 refuses a launcher that changes the uid under a host that is not root, and Question 2's answer; Evidence, what O1 and O2 showed. **ADR 0042** lines 38 to 40: the sentence that the uid preset and an operator's launcher are not built is dated and corrected.

**CHANGELOG**, under Added: the launcher, its two options, the three refusal codes. It says the pool is not exported.

| Test   | What                                                                                                                                                                                                                                      | Fails without                          |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 6d.D07 | the recipe's argv and end equal the podman launcher of the hosted tests, less `--cgroup-manager=cgroupfs` and `--cgroups=disabled` and with the three reader's values put back; the sentence on what CI ran names exactly those two flags | a recipe that drifts from what CI runs |
| 6d.D08 | the section names each member of `OperatorLauncher` and the four event words                                                                                                                                                              | a member added without its text        |

- [ ] Step 1 (test-engineer): the two tests, red.
- [ ] Step 2 (docs-keeper): the pages; `pnpm lint`; `process-docs.test.ts`.
- [ ] Step 3 (code-reviewer): each sentence against the code, and the copy rules.
- [ ] Step 4 (orchestrator): file the issue on `memory.oom.group` (item 8 under "Where the ADR and the code disagree"), part of https://github.com/restact/restact-js/issues/247.

**Exit:** both open points of https://github.com/restact/restact-js/issues/893 are answered in the ADR and tested (6d.S01 to 6d.S04, 6d.C04), so the pull request says "Closes" for it.

---

## Commands for Nathan's approval

Two new lines, O1 and O2, both in the `uid` job on `ubuntu-26.04`, and with them the four launchers in Task 6. The scripts `ci-hosted-only.sh` and `ci-bounded.sh` are the ones approved with slice 8, unchanged: the first stops the line anywhere but on a GitHub-hosted machine of that image, the second runs the command under fixed limits and ends what is left. `IMG` and `T` are the job's own names: the Debian image of line A5, by digest, and `--test --test-concurrency=1 --test-reporter=tap`. `N` is `/restact-ci/node/bin/node`, and both lines run in `/restact-ci/work/packages/runner`, the root-owned copies. No local command is asked for. The job's own limit goes from 120 to 140 minutes, for the reason in Task 6.

```bash
# O1  an operator's launcher: one rootless podman container per child
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
sudo chmod -R a+rX /restact-ci
install -d -m 0700 "$RUNNER_TEMP/xdg"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 120 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" podman --cgroup-manager=cgroupfs pull -q "$IMG"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 420 \
  env USER="$(id -un)" XDG_RUNTIME_DIR="$RUNNER_TEMP/xdg" RESTACT_OPERATOR=podman RESTACT_OPERATOR_IMAGE="$IMG" \
  "$N" $T --test-name-pattern='^6d\.P0[1-3] ' test/process-operator-hosted.test.ts
)

# O2  an operator's launcher: a root service and an added capability refused, a user scope started
(
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-hosted-only.sh" ubuntu-26.04 || exit 1
set -eu
u=$(id -u)
was=$(systemctl is-active "user@$u.service" || true)
trap '[ "$was" = active ] || sudo systemctl stop "user@$u.service"' EXIT
[ "$was" = active ] || sudo systemctl start "user@$u.service"
/bin/sh "$GITHUB_WORKSPACE/scripts/ci-bounded.sh" ubuntu-26.04 user 512 4096 300 \
  env XDG_RUNTIME_DIR="/run/user/$u" RESTACT_OPERATOR=systemd \
  "$N" $T --test-name-pattern='^6d\.P0[4-7] ' test/process-operator-hosted.test.ts
)
```

| ID  | Runs as                                                          | Tasks                              | Memory                                                          | Seconds                             | Step limit, minutes |
| --- | ---------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------- | ----------------------------------- | ------------------- |
| O1  | the runner's user                                                | 512                                | 4 GiB                                                           | 120, then 420                       | 12                  |
| O2  | the runner's user, with `sudo` for the manager and two launchers | 512; the service 64; each scope 64 | 4 GiB; the service 512 MiB; each scope 2 GiB, at most 2 at once | 300; the service 30; each scope 240 | 8                   |

| ID  | What it does                                                                                                                                                                                                                                                                                                                                | Worst case if a limit fails                                                                                                                                                                                                                                        | Lost if refused                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| O1  | downloads the Debian image, then starts pools whose children are containers: about 40 short containers (estimate), at most 3 at once, growing to about 2 GiB as every proof does. The tests remove their containers. The image and podman's storage stay in the runner's home, and `$RUNNER_TEMP/xdg` stays, until the machine is discarded | the scope does not hold the containers' processes, which 6d.P01 checks; podman is given no time limit of its own here, so a container that the tests do not remove then runs until the machine is discarded, or the machine runs out of memory and the job is lost | the recipe stays "by reading", and no container engine is tested                                    |
| O2  | starts the user's systemd manager if none runs, and stops it again; one process as root that must be refused before it is given work; one with `CAP_NET_RAW`, the same; one pool of two children in scopes of their own                                                                                                                     | the root process idles for 30 s; two children use 4 GiB beside the line's 4 GiB                                                                                                                                                                                    | ruling 16's two examples, `sudo systemd-run` and a user scope, are tested with recorded texts alone |

O2's service and scopes run outside the line's own scope, because systemd moves them, which is why each carries limits of its own. As in slice 8, the first command that fails ends a line, the other lines still run, and each step has `if: ${{ !cancelled() && steps.copies.outcome == 'success' }}`.

## Questions for Nathan

1. **May the two lines O1 and O2, with the four launchers of Task 6, run on GitHub's throwaway machines?** Background: your approval of slice 8's lines covers exactly those, and these are new. O1 is the only test of the setup most people will want from this feature, a container per call. O2 tests the two examples in your ruling 16: a root service, which must be refused, and a user scope, which must start. They also raise the `uid` job's time limit from 120 to 140 minutes, which only a job that hangs would use. (a) Both. (b) O1 alone. (c) Neither. Recommended: (a). With (b) the check that refuses a root service rests on recorded texts. With (c) the guide's recipe says "by reading" as well. Waits on it: Task 6 only. **Answer (Nathan, 2026-12-24): (a), exactly as written here, on GitHub-hosted machines only, with the job limit of 140 minutes.** A changed character in a line or a launcher needs a new approval.
2. **Should an operator's own launcher be refused where the host is process 1 of its container?** Background: process 1 has to collect every process whose parent died, and Node does not. You ruled that both presets refuse there (rulings 14 and 17). The rulings do not name an operator's launcher. It matters for a launcher that leaves a process behind when a call ends. By reading, podman leaves its monitor, and a sandbox whose outer process is killed, such as bubblewrap, leaves its first process. Each call then adds one dead entry, until the container or the machine can start no more processes. A launcher that turns into the child, such as setpriv, leaves nothing. (a) Refuse there, whatever the launcher. (b) Start, and warn in the guide. Recommended: (a). A child under the host's own uid passes the reach test only in a process namespace of its own, so by reading nearly every launcher that you would trust with untrusted code is of the kind that leaves an entry, and ordinary traffic would use up the container. What (a) refuses without need is a launcher like setpriv, mostly under `uncontained: true`. Its cost is an init above the host. With Docker or podman that is the flag `--init`. Kubernetes has no such flag: there it is an init such as tini in the image, or `shareProcessNamespace: true`, which lets the pod's containers see and signal each other's processes. Waits on it: one condition and test 6d.C06 in Task 2; the rest of Task 2 does not wait. **Answer (Nathan, 2026-12-25): (a).** Discussed and rejected: to start there when the startup proof leaves no dead entry. A proof shows what well-behaved children leave, not what a crash or an escaped verb leaves. The guide shows an init such as tini in the image for a platform with no flag for it, by reading.

## Where the ADR and the code disagree

Read at `2af7b73e`, and `packages/runner` is the same at `3a8445da`; none was run. The first three matter only once an operator's launcher starts, and no preset reaches them.

1. Section 8: after the group `SIGKILL` only an `end` started after the exit counts. `executor.ts` keeps an answer that counted before its own group `SIGKILL`, and the exit then frees the slot. Task 5.
2. Section 8: a child whose end is unknown 1 s after its group `SIGKILL` is lost. `executor.ts` starts that second only if the signal could be sent. A child whose whole group belongs to another uid, as under `sudo`, is then never reported lost. Task 5.
3. Section 8: `end` ends every child. The executor and the proof's clean-up run a launcher's own end only for a child they identified, and `awaitStart` sends the group `SIGKILL` itself on a refused start. Tasks 3 and 5.
4. Section 4 rules the floor. `pool.ts` turns it into "skip", and the report can say neither `operator` nor `floor`, though the wire has both words. `launchers.ts` throws first. Tasks 4 and 5.
5. Sections 4 and 7 record that another uid by `setpriv` and a systemd service started. Step 4 of the proof, written later, has the host read the child's descriptors and environment, which a host that is not root cannot do for another uid. Such a launcher is refused. The plan keeps the refusal, gives it a Fix, and Task 7 says so in the ADR.
6. Section 7: "the argv is otherwise the proven one". `env -i` joins it, in the proof's children and in real ones alike.
7. The opt-out text of the four privilege codes was written for the floor, and their cause describes the reach test. `launcher-floor` takes the floor over; their texts do not change.
8. Section 6 judges `memory.oom.group` only on levels the host shares with a child. `preconditions.ts` judges every level of the host's, which refuses more; `commonLevels` is exported and unused. A launcher that puts children in another cgroup can meet a refusal it does not need. Not changed here; Task 7 files an issue.
9. Section 7 says an operator's argv replaces a preset that does not start. The preset codes name `uncontained: true` alone as the opt-out. Not changed: an opt-out line that names an untested launcher would point past the safer fix.
10. The guide's `proof-end` entry leaves out that a launcher starting a new session needs an `end`, which the refusal prints. Task 3.
11. ADR 0042 lines 38 to 40 say neither the uid preset nor an operator's launcher is built. Task 7.
12. https://github.com/restact/restact-js/issues/893 is labelled `oss:post-release`, and this slice, which is before slice 9, closes it.

## Alternatives considered

- **Refuse shell settings in `launcher.env`** in place of `env -i`: it cannot see what the wrapper or image sets, and a list of names is never complete.
- **Judge the floor in the child's shell alone:** simpler, and wrong. In a user namespace of its own a child reads uid 0 for the host's own uid, and cannot tell whose root it is.
- **Reuse the four reach codes for the floor:** no new code, but each would print a cause that is false there.
- **Always send the group `SIGKILL` beside `end`:** quicker for a client that hangs. Ruling 7 says `end` runs alone first, and a killed client can leave a container half created.
- **Wait for an `end` that cannot be killed:** the slot would never try again, although the next `end` may work.
- **Start another `end` each time without a bound:** a lost slot would add a hung command about every 40 s for the host's life.
- **Look for dead processes after each canary's end in place of Question 2's refusal:** exact, since setpriv would start. Podman's monitor ends a moment after `end`, so the look could miss it, and it is one more check to keep true.
- **Read the host's own privileges once:** wrong for a host that gives up its uid after the pool has started.
- **Take `end` as a function:** ADR 0024 rejects a function per spawn, since the proof could not show what a later call does.
- **Trust an `end` that exits 0 without looking:** the look is one read of `/proc`, and it finds the commonest mistake, an `end` that stops a client.
- **A new CI job for O1 and O2:** it would need its own setup and its own place among the required checks. Two steps cost less.
- **Podman, sudo or a user scope in local tests:** a scope moves its children out of the test's own limits, and the other two are not run on a development machine.

## Not settled by this plan

- That podman's `--rm` and `end` can remove one container at the same time without an error, that podman accepts O1's flags for one container per child inside the line's scope, and that a user manager may move a process out of the line's scope, are inferred. The first run of each line says, by 6d.P01 and 6d.P06.
- That podman's monitor and a sandbox's first process stay as dead entries under a host that is process 1 is by reading (Question 2). No line runs a pool there.
- The recipe's end took 155 ms for one container and 272 to 386 ms for nine on one machine (https://github.com/restact/restact-js/issues/247). The proof allows 1 s, so a slow host needs a smaller `size` and `maxProcesses`.
- What a container does after its host process is killed is not known until 6d.P03.
- SELinux hosts may need a label option on the two volumes. No job runs one.

## Later

- https://github.com/restact/restact-js/issues/275: more presets, a container preset among them, and a fuller reach test.
- Slice 9: the export, with `OperatorLauncher` among its public types.
