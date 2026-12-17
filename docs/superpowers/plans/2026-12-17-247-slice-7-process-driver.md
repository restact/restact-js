# ADR 0024 slice 7, the process driver: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `createProcessPool` over the shared scheduler (slices 2, 5 and 6): one job per child, version checks, the end and loss of section 8 and 9, attribution, the contract suite run black-box against it, ADR 0042's internal forwarding mode and `startForwardingPool`, and the measurements slice 7 owes ADR 0024 section 5 and Consequences. Nothing is exported.

**Architecture:** `createProcessPool` checks its options, proves its limits (slice 6's `prove`), starts the uid preset's run-time helper, and hands a process executor factory to `createScheduler`, as `createPool` hands it threads. Each executor is one child that speaks slice 5's frames over stdin and stdout, runs one job and is ended by its preset. The scheduler gains a few seams a process needs (a loss the executor judges, an out-of-memory exit, a start refused by reason, a blocked factory, executor-owned events) and the forwarding branch at its import lookup. The child gains its job mode: the runner behind a synchronous bridge over its own stdin.

**Tech Stack:** TypeScript on Node 22.23.4 with type stripping and `node --test`; slice 5's `process/frames.ts`, `process/channel.ts`, `process/reader.ts` and `dispatch.ts`; slice 6's `node/process/spawn.ts`, `proof.ts`, `launchers.ts`, `bubblewrap.ts` and `uid.ts`; `scheduler.ts` and `events.ts`. No new dependency.

**Spec:** `docs/decisions/0024-process-executor.md` (sections 1, 2, 3, 5, 8, 9, Slices item 7, Test matrix, Consequences), `docs/decisions/0023-executor-family.md` (sections 1, 2, 3, 5; Amendments of 2026-12-04, 2026-12-13 and 2026-12-15; rulings 30 to 36; Test matrix), `docs/decisions/0042-external-executor.md` (section 10, R6, R9, R10), `docs/decisions/0036-admission.md` (Consequences). Code is named by content, not line, except where an ADR conflict cites a line.

## Global constraints

- Base: every branch starts from `origin/main` (at the time of writing `207945ef`), or from the merge of the tasks it waits for, as "Order and PR shape" says. One PR per task, opened with `gh pr create --draft` and its body says "Part of https://github.com/restact/restact-js/issues/247" and "Refs https://github.com/restact/restact-js/issues/319".
- Node: `pnpm exec node -v` prints `v22.23.4` before a local run counts (a Claude shell may put Node 26 first on PATH).
- No `node:` import outside `packages/runner/src/node/`. Pure modules (`src/process/*`, `src/scheduler.ts`, `src/events.ts`, `src/dispatch.ts`, `src/contract/*`) stay free of it.
- No new dependency.
- Nothing is exported: `packages/runner/package.json` `exports` gains no entry, no package entry reaches `src/node/process/` (test 6a.C16's second test stays green), and tests import `src/node/process/pool.ts` by relative path. Exports are slice 9.
- Untrusted is the default: every new path refuses by default and names its opt-out. A non-empty `extraReachTargets` is refused until ADR 0042 X5 builds the reach test for it. No option, call field or environment variable turns the proof off.
- Values the spec pins (ADR 0024 sections 1 to 3, 5, 8, 9; ADR 0023 sections 1, 5 and the Amendment of 2026-12-04; ADR 0042 section 10):
  - `memoryLimitBytes` 1,073,741,824 (1024 MiB) by default, a whole number from 939,524,096 (896 MiB) to 2,818,572,288 (2688 MiB). `taskLimit` 32, from 16 to 1024, with a preset only.
  - `size` 2, `maxProcesses` 9, `maxQueue` 64, `maxQueuedBytes` 268,435,456 (from 16,777,216 to 9,007,199,254,740,991). The ranges of the first three are Question 1; the tests read them from one constant each.
  - `maxRunningPerKey`: an integer from 1 to `size`, default `max(1, size − 1)`; a wrong type is a `TypeError`, out of range a `RangeError`.
  - The wasm clamp: `wasmVerbs.maxMemoryBytes = min(536,870,912, floor((memoryLimitBytes − 671,088,640) / 4 / 65,536) × 65,536)`. 671,088,640 is 640 MiB, the 512 MiB code range plus the 128 MiB share Task 11 measures; it is one named constant, `CHILD_BASE_BYTES`. That gives 67,108,864 at 896 MiB, 100,663,296 at 1024 MiB and 536,870,912 at 2688 MiB. `wasmMaxMemoryBytes` lowers it (65,536 to 536,870,912); a higher value is a `RangeError` naming the `memoryLimitBytes` it needs, `ceil((671,088,640 + 4 × wasmMaxMemoryBytes) / 1 MiB)` MiB.
  - `wasmVerbs.maxComponentBytes` 2,097,152. `maxOutputBytes` 67,108,850 (`MAX_OUTPUT_BYTES`); a frame's cap 67,108,864 (`MAX_FRAME_BYTES`). A compose input over 12,582,912 bytes is cut to 12,582,913 in the child.
  - `correlationId` 1 to 128 printable ASCII (`/^[\x21-\x7e]{1,128}$/`), else `host-error` before anything runs, as on `createPool`.
  - Timers: a start's hello within 10,000 ms (`HELLO_MS`, `READY_MS`); a preset's `end` runs alone first and the group `SIGKILL` follows after 1,000 ms without an exit; a child is lost when its end is unknown 1,000 ms after its group `SIGKILL` or after an exit that does not show it, checked after a poll turn; an `end` that fails, or still runs at 10,000 ms and is sent `SIGKILL` as a group, runs again at once and then after 1,000 ms doubling to 30,000 ms; a failed start backs off 1,000 ms doubling to 30,000 ms; `validate` and `compile` have the driver's 10,000 ms (`VALIDATE_MS`); no timer above 2,147,483,647 ms.
  - Logs: at most 64 lines a call; a raw line is cut by `cutRaw` just past 4,096 bytes (`MAX_LINE_BYTES`); the stderr head kept is 4,096 bytes (`STDERR_HEAD_BYTES`).
  - V8's out-of-memory line (section 9): a stderr line that starts `FATAL ERROR:` or `# Fatal` and contains `out of memory`, wherever it falls in stderr, never read from the exit status.
- Safety block, copied into every dispatch brief that runs a process:
  - Every run that starts a process is under `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300` (a whole-package run: `timeout 900`).
  - No fork loop, no unbounded memory, descriptor or disk probe. A looping verb has a deadline of at most 2,000 ms. Nothing is written outside a fresh `mkdtemp` scratch directory, removed in `finally`. A socket lives only in a `mkdtemp` directory of mode 0700 under `$XDG_RUNTIME_DIR`, never under `/tmp`; a test that needs one skips with that reason when `$XDG_RUNTIME_DIR` is unset.
  - Test classes are slice 6's (design notes of 6a and 6c): pure; B2 (real children that never grow: at most 4 at once, each under the shell's `RLIMIT_DATA` and `--max-old-space-size=128`, ended in `finally` by group `SIGKILL`); bubblewrap B tests behind `RESTACT_BWRAP=1`, at most 4 sandboxes at once; B3 behind `RESTACT_PROOF_LIVE=1` (anything that starts a real pool, which runs the growing proof, or grows a child's memory); K behind `RESTACT_UID=1`.
  - Who runs what: an agent runs pure, B2 and bubblewrap B tests under the scope line. B3 tests and the measurement probes run only by the orchestrator, by the command lines Question 4 asks Nathan to approve, and in CI. K tests run only in the orchestrator's container line (`k-gen.sh` for a root host, `k-nr.sh` for the uid 1000 host) and in CI's `uid` job, never on the host.
- Copy rules for every error text, event fix, doc line and comment: plain declarative sentences; no seamless, robust, leverage, powerful, unlock, delve, "simply", "not just X, but Y", rhythmic triads, rhetorical-question openers, emoji, bold on every bullet label, em-dash chains or Title Case headings.
- Commands run from `packages/runner` of the executing worktree unless marked root:
  - one file: `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/<file>.test.ts`, with `--test-name-pattern '^7c\.'` to narrow;
  - one file that starts processes: the same with `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300` before `pnpm exec node --test`;
  - the package: `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 900 pnpm test`;
  - root: `pnpm -r typecheck` and `pnpm lint`.
- Test names start with the task's id (`7a.01`, `7e.L02`, `7g.K01`): the letter after the number is L for a B3 or bubblewrap live test and K for a uid test, so `--test-name-pattern '^7e\.[0-9]'` selects what an agent may run. The probes of Tasks 11 and 12 name their tests `M1` to `M6` and `P1` to `P5`.
- Dispatch order per task: restact-js-dev:test-engineer writes the failing tests and runs them red (Steps 1 and 2); restact-js-dev:ts-engineer makes them pass without weakening them, runs the tiers, files any issue the task names and commits (Steps 3 to 5); the orchestrator runs the task's B3 and K lines; restact-js-dev:code-reviewer reviews the commit (the last step), and a finding is fixed in a new commit and reviewed again. Each dispatch is sized for about 150 turns; a task that runs out writes a state brief (done, not done, `git diff --stat`, the next command).
- Commits stage explicit paths, never `git add -A`:

  ```bash
  git add <new files of the task>
  git commit -F - -- <every path of the task> <<'EOF'
  <type>(runner): <subject> (ADR 0024 slice 7, task <n>)

  Part of #247. Refs #319.

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  EOF
  ```

  No Signed-off-by line.
- Context hygiene in every brief: read a log with `grep -niE 'fail|error|mismatch|EXIT=' LOG | tail -50` and widen with `-B5 -A20`; search with `rg -n -M 200`; read an ADR by heading (`grep -n '^##' FILE`, then a bounded read).
- An issue or PR named in a comment, a PR body or a report carries its full URL. Every issue body, PR body and comment ends with "Posted by Claude (AI assistant) on behalf of Nathan Byrd". Deferred work is a GitHub issue (`gh issue create -R restact/restact-js`), linked from https://github.com/restact/restact-js/issues/247.

## Review focus

1. The forwarding branch is reachable only through the internal job field: an option or call field named `forwarding`, `__forwarding` or `rawLog`, and a polluted `Object.prototype.forwarding`, reach neither the forwarder nor the raw sink on `createPool` or `createProcessPool`, and the import lookup and escaped log lines stay in force. Tests: Task 2, `7b.09`; Task 8, `7h.08`.
2. A child that exits unasked still gets its preset's `end` at once, and its slot is not reused until that end counts (promise 5). An `end` that began before the group `SIGKILL` and exits 0 late does not count. Tests: Task 5, `7e.07` and `7e.08`.
3. V8's out-of-memory line split across two stderr chunks past the 4 KiB head gives `memory-limit` for a run, `invalid-component` for a deploy's compile, `internal` for a recompile and a lost executor for a `validate`; a line that only contains the words, or starts elsewhere, gives nothing. Tests: Task 3, `7c.04` to `7c.07`; Task 5, `7e.10` to `7e.14`.
4. Loss follows ADR 0024 section 8, not the thread pool's 1 s from the kill: with a preset `end` the slot is lost 1,000 ms after the group `SIGKILL` (2,000 ms after the end was asked), after a poll turn, and the `slot-lost` event names the pid. A thread executor keeps today's timing. Tests: Task 3, `7c.01` to `7c.03`; Task 5, `7e.05`.
5. While the uid preset's helper is down no child starts, a call that needs one is the operator's `unavailable` with no `retryAfterMs`, an `end` sends the group `SIGKILL` at once and counts only by the host's `/proc` scan, and no text says the pool "did not start" (#560). Tests: Task 3, `7c.10`; Task 7, `7g.03` to `7g.06`.

---

## File map

| File                                                                                                           | Task    | Responsibility                                                                             |
| -------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `src/process/options.ts`                                                                                       | 1       | slice 7's options in the one checker, the clamp, `MAX_PROCESSES`                           |
| `src/process/uid.ts`                                                                                           | 1       | `MAX_RANGE_SLOTS` becomes `MAX_PROCESSES` (#555)                                           |
| `src/scheduler.ts`                                                                                             | 2, 3    | the forwarding branch, the unavailable reasons; then the process seams                     |
| `src/dispatch.ts`                                                                                              | 2       | the log verdict carries the raw line beside the escaped one                                |
| `src/events.ts`                                                                                                | 3       | four event kinds, `pid`, the default line                                                  |
| `src/node/process/child.ts`, `src/process/shell.ts`                                                            | 4       | the child's job mode; the `precompile` argument                                            |
| `src/process/oom.ts`                                                                                           | 5       | the pure out-of-memory line scanner                                                        |
| `src/node/process/executor.ts`, `src/node/process/spawn.ts`                                                    | 5       | the process executor factory, the end ladder, loss; stderr chunks and stdio release (#425) |
| `src/node/process/bwrapRun.ts`                                                                                 | 6       | the bubblewrap preset at run time: the init read before the job, the init kill first       |
| `src/node/process/uidRun.ts`                                                                                   | 7       | the uid preset at run time: the per-start scan, the helper's kill and the `/proc` scan     |
| `src/node/process/bubblewrap.ts`, `src/node/process/uid.ts`                                                    | 6, 7    | `endBubblewrap` and `endUid` take a running child, not only a canary                       |
| `src/node/process/helperRuntime.ts`                                                                            | 7       | the uid preset's run-time helper: start, death, restart, close                             |
| `src/poolCalls.ts`                                                                                             | 8       | the call-option checks both pools share, moved out of `node/pool.ts`                       |
| `src/process/report.ts`                                                                                        | 8       | the containment report and each preset's `notContained` list                               |
| `src/node/process/pool.ts`                                                                                     | 8       | `createProcessPool`, `startForwardingPool`, the internal `startPool`                       |
| `src/contract/faults.ts`                                                                                       | 9       | the fault hook and its checks, not in `./contract`'s export                                |
| `src/node/pool.ts`                                                                                             | 2, 8, 9 | read-only for Task 2's pin; Task 8 moves the call checks out; Task 9's fault seams         |
| `test/bench/process-measure.test.ts`, `test/bench/big-component.ts`, `test/bench/process-pool-measure.test.ts` | 11, 12  | the measurement probes; run only by explicit path, never by `pnpm test`                    |
| `.github/workflows/ci.yml`                                                                                     | 10      | the uid contract step in the `uid` job                                                     |
| `docs/decisions/0024-process-executor.md` and others                                                           | 13      | the measured lines and the amendments                                                      |

Tests: `test/process-options.test.ts` (1), `test/scheduler-forwarding.test.ts` (2), `test/scheduler-process.test.ts` (3), `test/process-child-job.test.ts` and `test/process-start.test.ts`'s 6a.C16 (4), `test/process-executor.test.ts` (5), `test/process-bwrap-run.test.ts` (6), `test/process-uid-run.test.ts` (7, pure and K), `test/process-pool.test.ts` (8), `test/contract-faults.test.ts` (9), `test/process-contract.test.ts` and `test/process-contract-uid.test.ts` (10).

## Order and PR shape

| Wave | Tasks, each its own worktree and PR                                                                                                                                         | Waits for                                                         |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1    | Task 1 (options), Task 2 (forwarding and reasons), Task 4 (the child's job), Task 6 (bubblewrap at run time), Task 7 (uid at run time), Task 9 (fault hook on `createPool`) | nothing; all six run at once                                      |
| 2    | Task 3 (scheduler seams)                                                                                                                                                    | Task 2 (both edit `scheduler.ts`)                                 |
| 2    | Task 11 (child measurements)                                                                                                                                                | Task 4                                                            |
| 3    | Task 5 (the executor)                                                                                                                                                       | Tasks 3 and 4                                                     |
| 4    | Task 8 (the pool)                                                                                                                                                           | Tasks 1, 5, 6 and 7                                               |
| 5    | Task 10 (the suite on the process pool), Task 12 (pool measurements)                                                                                                        | Task 8; Task 10 also Task 9                                       |
| 6    | Task 13 (docs close)                                                                                                                                                        | every task, and Nathan's answer on the spares choice (Question 5) |

Tasks 5, 6 and 7 share one interface, `PresetRuntime` (Task 5's Interfaces, written here so the three can run apart): Tasks 6 and 7 implement it in their own files and test it against fake children, and Task 5 tests its executor against a fake one. Task 9 may add fault seams to `node/pool.ts`; Task 2 only reads that file.

Task 11's numbers decide Question 5. If Nathan picks spares per kind, a Task 14 (a kind-aware pick in the shared scheduler, both pools) is planned then; the choices that need no scheduler change are one constant in Task 8 (the `precompile` value the pool passes).

## Design summary

### What runs where

Node on Linux only. `createProcessPool` rejects off Linux with the proof's `not-linux` refusal, which is also the macOS answer (ruling 4: the thread pool serves local testing there). Deno and Bun keep the child-process pool (ADR 0023 section 7); hosted Cloudflare keeps Dynamic Workers (ADR 0026); self-hosted workerd reaches this pool through ADR 0042's server, whose connections (X4b) wait for this slice.

### Threat model

An attacker controls a verb (its source or component), an object value or a request.

- A verb runs inside a child that holds only the limits slice 6 proved. A verb that stays in its engine gains nothing past the caller's authority: every import is served in the host by the same scheduler bridge and `dispatch.ts` checks as on the thread pool (ADR 0023 section 3), and every frame it can make is decoded with the caps of slice 5.
- A verb that escapes its engine owns its child's process, as ADR 0024's Threat model has it per preset. This slice adds what it can then do to the host: write any bytes to the child's stdout (decoded as hostile; a breach ends the call `host-error` and the child), write any bytes to stderr (kept escaped as `untrustedHead` for a subscriber; V8's out-of-memory line, which it can forge, gives `memory-limit` for its own call only, section 9), refuse to exit (the preset's end, the fallback and loss), make its `end` fail (reruns, coalesced events, and at worst a lost slot: availability), and use up memory so the uid helper dies (no child starts until a new helper runs). None of these reaches another call's data, the host's environment or the caller's credentials.
- An object value or request reaches the child only as the job's input or as an import result, each capped (12 MiB input, 64 MiB frame); an import result over the cap is not sent and ends the call `host-error`.
- Options come from the operator, not an attacker, but are read once, own properties only, so a polluted prototype sets nothing (Task 1).
- Forwarding mode (ADR 0042 section 10): the forwarder replaces the import lookup, so a verb on the executor server reaches no server-side function by name; the front serves the import with its caller's authority. Raw log lines are counted and checked before they are handed, so a verb gains only the 64 lines of 4 KiB it already has; the front escapes them once (ADR 0023 section 3).

### Alternatives considered (plan level)

- Spares (Question 5). (A) Lazy module compiles: one kind of spare; a child compiles its job's modules after the job arrives. Costs a compile on every frame of every kind. (B) Spares per kind: a kind-aware pick in the shared scheduler, which both pools run, and spares that sit idle for kinds nobody calls. (C) Spares precompile the JS runner and wasm kinds stay lazy: the JS kinds, the common ones, start warm; costs the JS runner's memory in every idle spare and its compile at every start. Task 4 builds A with an internal `precompile` argument that makes C a one-constant change, and Task 11 measures all three, B by the per-kind compile cost it would save. Sharing compiled modules between children is out: Node 22 has no API that hands a compiled `WebAssembly.Module` to another process (by reading; Task 11 records the check).
- The forwarding mode as a second scheduler: lost, it would duplicate the limits, fairness and loss rules ADR 0023 keeps in one place. As a catch-all `imports` Proxy: lost, `compose` would still gain `remainingMs`, results would still be copied, and a Proxy is reachable through the public `imports` option.
- The process executor judging loss itself (Task 3's `Executor.lost`) against a per-factory `endMs` number: a number cannot express "1 s after the group `SIGKILL`, after a poll turn", which depends on when the preset's `end` gave up.
- The uid run-time helper (Question 2): a second helper started after the proof, against the proof's helper handed over.
- Running the contract suite on the real pool only: each check makes a fresh pool, and each pool runs the growing proof (about 2 GiB resident at 896 MiB), so 29 proofs per run. Task 10 runs the suite on the internal `startPool` with a canned proof and real children as B2, and once on the real pool as a B3 line.

---

## Tasks

### Task 1: slice 7's options (7a)

Pure. ADR 0024 section 1 and 5; ADR 0023 Amendment 2026-12-04 "Drivers"; issue #555.

Files:

- Modify: `packages/runner/src/process/options.ts` (the header's "Slice 7's options ... are not read here" goes), `packages/runner/src/process/uid.ts` (`MAX_RANGE_SLOTS` is `MAX_PROCESSES`, imported).
- Test: `packages/runner/test/process-options.test.ts`.

Interfaces:

- Consumes: `MIN_MEMORY` and `MAX_MEMORY` from `src/wasmFrame.ts`; `MIN_QUEUED_BYTES` from `src/scheduler.ts` (export it if it is not).
- Produces (illustrative):

  ```ts
  // src/process/options.ts
  export const MAX_PROCESSES = 1024; // shared with the uid range's slot bound (#555)
  export const POOL_RANGES = { size: { min: 1 }, maxProcesses: { min: 1, max: MAX_PROCESSES }, maxQueue: { min: 0, max: 4096 } } as const; // Question 1
  export const CHILD_BASE_BYTES = 640 * MIB; // the code range and the share Task 11 measures
  export function wasmClamp(memoryLimitBytes: number): number; // min(512 MiB, floor((limit - 640 MiB) / 4 / 64 KiB) * 64 KiB)
  export type CheckedProcessOptions = Readonly<{
    /* today's fields */ size: number; maxProcesses: number; maxQueue: number; maxQueuedBytes: number;
    maxRunningPerKey: number; maxTicks?: number; wasmMaxMemoryBytes: number;
    onLog?: (e: LogEntry) => void; onEvent?: (e: ExecutorEvent) => unknown;
  }>;
  ```

  `checkProcessOptions` stays the one checker and throws one error that names every bad option. `ORDER` becomes: launcher, trustedLauncher, uncontained, taskLimit, uidBase, memoryLimitBytes, size, maxProcesses, maxQueue, maxQueuedBytes, maxRunningPerKey, maxTicks, wasmMaxMemoryBytes, onLog, onEvent. `size` is checked against the `maxProcesses` given (or its default), and `maxRunningPerKey` against the `size` given; when either reference is itself bad, the dependent check uses the default.

Attacker gains: nothing; options are the operator's. A polluted `Object.prototype` or a getter that changes between reads cannot set a bound or an opt-out, since each option is an own data property read once (today's `readOwn`).

- [ ] Step 1 (test-engineer): Write the failing tests in `test/process-options.test.ts`.
  - `7a.01` defaults: `checkProcessOptions({ uncontained: true })` has size 2, maxProcesses 9, maxQueue 64, maxQueuedBytes 268435456, maxRunningPerKey 1, wasmMaxMemoryBytes 100663296, and no maxTicks, onLog or onEvent; with `size: 5`, maxRunningPerKey 4; with `size: 1`, 1.
  - `7a.02` size: 0, 1.5 and 10 (maxProcesses default) are each a `RangeError` whose text contains `size: must be a whole number from 1 to maxProcesses (9), not 10` for 10; `"2"` is a `TypeError` containing `size: must be a number, not string`; `{ size: 12, maxProcesses: 12 }` passes.
  - `7a.03` maxProcesses: 0 and 1025 are a `RangeError` containing `maxProcesses: must be a whole number from 1 to 1024, not 1025`; 1024 passes for every preset.
  - `7a.04` maxQueue: -1 and 4097 are a `RangeError` (`from 0 to 4096`); 0 passes. The test reads the bounds from `POOL_RANGES`, so Question 1's answer changes one constant.
  - `7a.05` maxQueuedBytes: 16777215 and 2 \*\* 53 are a `RangeError` containing `from 16777216 to 9007199254740991`; 16777216 passes.
  - `7a.06` maxRunningPerKey: `"1"` is a `TypeError`; 0 and 3 at size 2 are a `RangeError` containing `maxRunningPerKey: must be a whole number from 1 to size (2), not 3`; 2 at size 2 passes (the share is off).
  - `7a.07` maxTicks: `"5"` is a `TypeError`; 0, 1.5 and 2 \*\* 53 are a `RangeError` containing `maxTicks: must be a whole number of at least 1`; 1 passes.
  - `7a.08` the clamp: `wasmClamp` of 939524096 is 67108864; of 939524097 is 67108864; of 1048576000 (1000 MiB) is 94371840; of 1073741824 is 100663296; of 2818572288 is 536870912; every result is a multiple of 65536.
  - `7a.09` wasmMaxMemoryBytes: 65536 passes and is returned; 100663296 at the default passes; 100728832 at the default is a `RangeError` whose text is `wasmMaxMemoryBytes: 100728832 needs a memoryLimitBytes of at least 1025 MiB (640 MiB plus four times it); at 1024 MiB it can be at most 100663296`; 65535 is a `RangeError` (`from 65536 to 536870912`); `"x"` is a `TypeError`.
  - `7a.10` onLog and onEvent: a string is a `TypeError` containing `onLog: must be a function, not string`; a function passes and is the same function.
  - `7a.11` one error for all: `{ uncontained: true, onLog: 1, size: 0, maxQueue: -1 }` is a `TypeError` whose text starts `restact: invalid process options: ` and names size, maxQueue and onLog in that order (assert by the positions of the three names).
  - `7a.12` own properties, read once: an options object whose prototype has `size: 0` and `maxRunningPerKey: 99` gets the defaults; a getter on `maxProcesses` that counts reads is read once; a getter that throws gives a `TypeError` containing `maxProcesses: reading it threw`.
  - `7a.13` #555: `{ launcher: "uid", uidBase: 300000, maxProcesses: 1025 }` is the `RangeError` of 7a.03 from `checkProcessOptions` (never `launcherFor`'s `Error`), and `MAX_RANGE_SLOTS === MAX_PROCESSES`.
  - `7a.14` no option this checker does not know is read: a Proxy options object records every key read by `get`, `has` and `getOwnPropertyDescriptor`; the set is exactly the fifteen names of ORDER. (Task 8's `7h.08` reuses this Proxy.)
- [ ] Step 2 (test-engineer): Run them red. Run: the one-file command for `test/process-options.test.ts` with `--test-name-pattern '^7a\.'`. Expected: 7a.01 to 7a.14 fail (missing fields, exports or messages); every existing test still passes.
- [ ] Step 3 (ts-engineer): Implement in `options.ts` and `uid.ts`. Keep `readWhole`'s message form; add a `readFunction` reader beside `readBoolean`. The clamp is integer arithmetic on whole bytes.
- [ ] Step 4 (ts-engineer): Run the file, then `pnpm -r typecheck` and `pnpm lint` (root). Expected: all green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/process/options.ts packages/runner/src/process/uid.ts packages/runner/test/process-options.test.ts`. Subject: `feat(runner): the process pool's slice 7 options (ADR 0024 slice 7, task 1)`. The PR body adds "Closes https://github.com/restact/restact-js/issues/555".
- [ ] Step 6 (code-reviewer): Review against ADR 0024 sections 1 and 5 and this task: one error, ORDER, own properties read once, the clamp's arithmetic at both ends, `MAX_PROCESSES` shared.

---

### Task 2: the forwarding mode and the unavailable reasons (7b)

Pure. ADR 0042 section 10, R6 and R9; ADR 0023 section 3.

Files:

- Modify: `packages/runner/src/scheduler.ts` (the job field, the bridge branch, the log branch, the reason tags), `packages/runner/src/dispatch.ts` (the log verdict's raw line).
- Test: `packages/runner/test/scheduler-forwarding.test.ts` (fake executors, as `test/scheduler-helpers.ts` builds them; one `createPool` test for the pin).

Interfaces:

- Consumes: `Forwarding`, `Forwarder` and `UnavailableReason` from `src/external/pool.ts` (X1); `cutRaw` from `src/stubs.ts`; `LogLine` from `src/process/frames.ts`.
- Produces (illustrative):

  ```ts
  // src/scheduler.ts
  export const FORWARD: unique symbol = Symbol("restact.forward"); // imported by src/node/process/pool.ts and tests only
  export type SchedulerJob = { /* today's fields */ [FORWARD]?: Forwarding };
  export function unavailableReason(error: object): UnavailableReason | undefined; // a module-private WeakMap
  // src/dispatch.ts: the log verdict gains the raw line, cut and checked
  type LogVerdict = { k: "log"; entry: LogEntry; raw: LogLine }; // raw.line = cutRaw(line)
  ```

  In the bridge, after dispatch has accepted the request and before the import lookup: when the job has `[FORWARD]`, the scheduler calls `forward(m.iface, m.fn, m.args)` with the child's arguments as they came (no `remainingMs`), keeps the `composing` count for `compose` as today, and hands the resolved `Reply` to `exec.reply` and to `replied` unchanged (the same object, no copy of `v`). A forwarder that throws or rejects gives `{ k: "host" }`. In the log branch, a forwarding job's line goes to `forwarding.rawLog(verdict.raw)` and to no `onLog`. A job with both `[FORWARD]` and `imports` settles `host-error` before it is queued.

  Reason tags at each `unavailable` the scheduler mints: `"the pool is closed"` (at submit and for a queued job at close) is `closed`; `"the pool is at capacity"` (maxQueue, maxQueuedBytes) and the stall refusal (`COMPOSE_STALLED_MESSAGE`) are `queue-full`; `refusedForBackoff` is `backoff`; `START_FAILED` outside a backoff is `child-start-failed`; `ALL_LOST_MESSAGE` is `operator`. `PARENT_ENDED` is untagged until Question 3 is answered. The tag lives in the WeakMap, never as a property, so no outcome of either pool changes shape.

Attacker gains: a verb on the server controls the call frames and log lines it sends. The forwarder runs only after dispatch's checks (one request outstanding, the argument table, the id), so a verb reaches only the front's imports, each served with its caller's authority, and no server-side function by name. A raw line is cut and has passed the count, stream and level checks; the front escapes it once. A caller of either public pool cannot reach the mode, since the field is a symbol no entry exports.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `7b.01` a job with `[FORWARD]`: a bridge request `{ iface: "object", fn: "get", args: ["k"] }` calls the forwarder once with `("object", "get", ["k"])` and no import function; the forwarder's `{ k: "ok", v: new Uint8Array([1, 2]) }` reaches `exec.reply(id, r)` as the same object (`===`).
  - `7b.02` `compose`: the forwarder receives exactly the child's arguments (same length; no `remainingMs` object appended).
  - `7b.03` parity: a sequence where the forwarder resolves `{ k: "refuse", code: "not-found", message: "x" }` and the child's `done` claims that pair gives the outcome that the same sequence gives with an import function that throws `{ code: "not-found", message: "x" }` (deep-equal, `minted` included).
  - `7b.04` a forwarder that throws, and one that rejects: the child gets `{ k: "host" }`, and the outcome deep-equals the one an import that throws an `Error` gives.
  - `7b.05` raw logs: a 5,000-byte line that holds the control byte 0x07 reaches `rawLog` once as `{ stream, level, line: cutRaw(line) }`; neither the job's nor the pool's `onLog` is called; a 65th line and a line with stream `"nope"` are breaches exactly as without the mode.
  - `7b.06` the composing count: a nested run job whose forwarded `compose` is still pending when the job settles delivers its outcome only after the forwarder's promise settles (as #593 holds it for an import).
  - `7b.07` reasons, one test per site: closed at submit; queued at close; `maxQueue`; `maxQueuedBytes`; the stall refusal; a backoff refusal (with `retryAfterMs`); a failed start outside a backoff; every slot lost. Each: `unavailableReason(outcome.error)` is the name above. `PARENT_ENDED`: `undefined`, with a comment naming Question 3.
  - `7b.08` invisible: for each site of 7b.07 on `createPool` where one can be driven (closed, maxQueue), `Object.keys(outcome.error)` is `["code", "message", "minted"]` (plus `retryAfterMs` for a backoff) and `JSON.stringify(outcome)` holds no `reason`.
  - `7b.09` the pin (R6), on a real `createPool({ size: 1 })`: options `{ forwarding: f, __forwarding: f, rawLog: r }`, `Object.prototype.forwarding = f` (removed in `finally`), and call options `{ forwarding: f, rawLog: r }` on `invoke`, `validate`, `wasmVerbs.compile` and `wasmVerbs.invoke`: `f` and `r` are never called, a verb's `object.get` reaches the `imports` given, and its log line reaches `onLog` escaped (`escapeAndCut`'s form). And a test that reads the source tree finds `FORWARD` named only in `src/scheduler.ts` (and, once Task 8 lands, `src/node/process/pool.ts`), never in an entry file of 6a.C16's list.
- [ ] Step 2 (test-engineer): Run red. Run: the one-file command for `test/scheduler-forwarding.test.ts` (7b.09 starts a worker thread, no process). Expected: 7b.01 to 7b.08 fail; 7b.09's first half passes today (nothing reaches a mode that does not exist) and its second half fails until `FORWARD` exists; say so in the step's report.
- [ ] Step 3 (ts-engineer): Implement. Keep the branch to one `if` at the lookup. Tag at the sites through one helper (for example `unavailable(message, reason)`) so a later site cannot forget the tag.
- [ ] Step 4 (ts-engineer): Run the file, `test/scheduler*.test.ts` and `test/pool*.test.ts` (the existing suites), then the root tiers. Expected: green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/scheduler.ts packages/runner/src/dispatch.ts packages/runner/test/scheduler-forwarding.test.ts`. Subject: `feat(runner): the scheduler's internal forwarding mode and unavailable reasons (ADR 0024 slice 7, task 2)`.
- [ ] Step 6 (code-reviewer): Review against ADR 0042 section 10's paragraph on the mode word by word: one branch, no `remainingMs`, the `Reply` unchanged, the raw line after the checks, the field internal; the tags complete over every `failed("unavailable"` in `scheduler.ts` (list them by `rg -n 'unavailable' src/scheduler.ts` and check each against 7b.07).

---

### Task 3: the scheduler's seams for a process (7c)

Pure. ADR 0024 sections 8 and 9; ADR 0023 sections 5 and 9. After Task 2 (same file).

Files:

- Modify: `packages/runner/src/scheduler.ts`, `packages/runner/src/events.ts`.
- Test: `packages/runner/test/scheduler-process.test.ts` (fake executors and a fake clock, as `test/scheduler-helpers.ts`).

Interfaces:

- Consumes: `VALIDATE_TRAP` from `src/wasmFrame.ts`; `WORKER_FAILED` from `src/dispatch.ts`; Task 2's `unavailable(message, reason)` helper.
- Produces (illustrative):

  ```ts
  // src/scheduler.ts
  export type ExecutorExit = {
    cause: "exit" | "error" | "messageerror";
    message?: string;
    oom?: true; // V8's out-of-memory line was on stderr (ADR 0024 section 9)
    start?: { classification: string; reach?: true }; // a start the executor knows failed, and why
  };
  export type Executor = { /* today's members */ readonly lost?: Promise<{ pid: number }> };
  export type ExecutorFactory = {
    start(slot: number): Executor;
    blocked?(): { message: string; fix: string } | undefined; // no child may start now
  };
  export type Scheduler = { /* today's members */ emit(e: PendingEvent): void };
  export const EXECUTOR_OOM = "the executor ran out of memory during the call";
  // src/events.ts
  export type PoolEventKind = /* today's nine */ | "end-rerun" | "helper-died" | "helper-restarted" | "reach-failed";
  export type ExecutorEvent = { /* today's fields */ readonly pid?: number };
  ```

  - Loss: an executor with `lost` gets no `END_MS` timer at retire; the scheduler marks its slot lost when `lost` resolves before `ended`, and the `slot-lost` event carries `pid`. Without `lost` (threads, Deno and Bun children) nothing changes.
  - Out of memory, in `exited()` for a started executor with `oom`: a `run` job, JS or wasm, settles `memory-limit` with `EXECUTOR_OOM`, `minted: true`; a compile (`kind: "validate"` with `wasm.op === "compile"`) settles `VALIDATE_TRAP.recompile` when `recompile` is true, else `VALIDATE_TRAP.outOfMemory`'s code with the text `compiling the component needs more memory than this host allows (memoryLimitBytes = <n> MiB)`, `n` from a new `SchedulerOptions.memoryLimitBytes`; a JS `validate` is a lost executor as today. The `executor-lost` event's classification is `out-of-memory`.
  - A refused start: `exited()` before `started` with `start` uses `start.classification` for the `start-failed` event; with `start.reach` it emits `reach-failed` instead, `security: true`. Both enter the backoff as any failed start does.
  - Blocked: before a start, when `factory.blocked?.()` returns a value, a job that needs the start settles `unavailable` with its `message` (reason `operator`, no `retryAfterMs`), and neither `start-failed` nor a backoff follows. A job that finds a ready spare still runs.
  - `emit` passes an executor-owned event to the pool's emitter. `end-rerun` and `reach-failed` are coalesced per second; `helper-died` and `helper-restarted` are state changes, emitted once each.
  - `formatEvent` appends ` pid=<n>` after the classification when `pid` is set.

Attacker gains: an escaped verb can write V8's line and get `memory-limit` or `invalid-component` for its own call (section 9), never for another's; it can make its own end fail, which the coalesced `end-rerun` reports at most once a second. The `pid` is the host's own reading, never the child's text.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `7c.01` `lost`: an executor with `lost` retired at t = 0 gives no `slot-lost` at 1,000 ms; its `lost` resolving with `{ pid: 4242 }` at 2,000 ms gives one `slot-lost` with `pid: 4242` and `executors.lost === 1`; `ended` at 3,000 ms gives `slot-recovered` and `executors.lost === 0`.
  - `7c.02` without `lost`: `slot-lost` at 1,000 ms after retire, as today (regression).
  - `7c.03` `lost` resolving after `ended`: no `slot-lost`.
  - `7c.04` `oom` in a JS run: outcome `{ ok: false, error: { code: "memory-limit", message: EXECUTOR_OOM, minted: true } }`; one `executor-lost` with classification `out-of-memory`.
  - `7c.05` `oom` in a wasm run (`wasm.op: "run"`): the same outcome.
  - `7c.06` `oom` in a compile: with `recompile: false` and `memoryLimitBytes` 1073741824, `{ code: "invalid-component", message: "compiling the component needs more memory than this host allows (memoryLimitBytes = 1024 MiB)", minted: true }`; with `recompile: true`, `{ code: "internal", message: "the host could not compile the component", minted: true }`.
  - `7c.07` `oom` in a JS `validate`: `host-error` with `WORKER_FAILED`.
  - `7c.08` a refused start `{ cause: "exit", start: { classification: "shell-ulimit" } }` before ready: one `start-failed` classified `shell-ulimit`, then `backoff-entered`; the job settles `unavailable` with `retryAfterMs` 1000.
  - `7c.09` a reach refusal `{ start: { classification: "reach-host-environ", reach: true } }`: one `reach-failed` with `security: true` and that classification, printed by the default sink even with a subscriber (a `console.warn` spy sees `restact: reach-failed`); three in one second deliver one and the next carries `dropped: 2`; the backoff is entered.
  - `7c.10` blocked: while `blocked()` returns `{ message: "operator: the process pool cannot start a child while its helper is down; read the host's log", fix }`, a job with no spare settles `{ code: "unavailable", message: <that text>, minted: true }` with no `retryAfterMs` and `unavailableReason` `operator`; no `start-failed` and no `backoff-entered`; a job submitted while a ready spare waits runs on it.
  - `7c.11` `emit`: a `helper-died` event reaches `onEvent` once with `dropped: 0`; four `end-rerun` events in one second deliver the first and then one with `dropped: 2`.
  - `7c.12` the default line: `formatEvent` of a `slot-lost` with `pid: 4242` is `restact: slot-lost slot=3 correlation=c1 classification=end-not-observed pid=4242`; without `pid` the line is today's.
- [ ] Step 2 (test-engineer): Run red: the one-file command for `test/scheduler-process.test.ts`. Expected: all twelve fail on the missing seams; 7c.02 and the no-`pid` half of 7c.12 pass (regressions).
- [ ] Step 3 (ts-engineer): Implement. `createPool` passes nothing new; `SchedulerOptions.memoryLimitBytes` is optional and read only for the compile text.
- [ ] Step 4 (ts-engineer): Run the file, every `test/scheduler*.test.ts`, `test/pool*.test.ts`, `test/events.test.ts` and `test/child-pool.test.ts`, then the root tiers. Expected: green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/scheduler.ts packages/runner/src/events.ts packages/runner/test/scheduler-process.test.ts`. Subject: `feat(runner): the scheduler's seams for a process executor (ADR 0024 slice 7, task 3)`. If the runner README's events table lists `ExecutorEvent`'s fields (`rg -n untrustedHead packages/runner/README.md`), the same commit adds `pid` there with "set by the process executor (not exported yet) on `slot-lost`".
- [ ] Step 6 (code-reviewer): Review: a thread executor's timing and events unchanged; the OOM mapping per job kind against ADR 0024 section 9's table; `reach-failed` is `security: true` and always printed; a blocked factory never enters the backoff.

---

### Task 4: the child's job (7d)

ADR 0024 sections 2 and 3; ADR 0002 (the child's own hash check, per ADR 0023's Amendments); ADR 0042 R10. B2 tests.

Files:

- Modify: `packages/runner/src/node/process/child.ts` (the job mode after the hello), `packages/runner/src/process/shell.ts` (`parseChildArgs` and `childArgv` take `precompile`).
- Modify: `packages/runner/test/process-start.test.ts` (6a.C16's closure list).
- Test: `packages/runner/test/process-child-job.test.ts`.

Interfaces:

- Consumes: `createChildChannel` (`next("first" | "job" | "result")`), `encode*` of `process/frames.ts`; `createRunner`, `poolCap`, `warmUp` and `failed` from `src/runner.ts`; `pluginFunctions` from `src/load.ts`; `MAX_INPUT_BYTES` (12,582,912) from `src/frame.ts`. `worker.ts` is the model: the same `createRunner` options, the same bridge semantics, `readSync` on descriptor 0 in place of `Atomics.wait`.
- Produces (illustrative):

  ```ts
  // src/process/shell.ts
  export type Precompile = "none" | "js" | "wasm-run" | "compile";
  // childArgv({ ..., precompile }) adds it; parseChildArgs rejects any other value (setup error before the hello).
  ```

  The child, after its hello: the first frame is a probe (canary mode, unchanged) or a job. With a job it builds the runner from its own `gen/`, read with `readFileSync` from the package root it was given (`createRunner({ wasm: { bytes }, ... })`, whose load checks every module's hash against `gen/integrity.js`), so it compiles the bytes it hashed. Precompile `js` calls `runner[warmUp]()` before the hello; `wasm-run` and `compile` compile those modules before the hello. A hash failure before the hello is the `integrity` start error; after it, the job's outcome is the one `createRunner` gives for `RunnerIntegrityError` (find it: `rg -n RunnerIntegrityError src/runner.ts`).

  The bridge: each import writes a `call` frame (a fresh id, counting up for the child's life) and blocks in `readSync` until the `result` frame; a result for another id ends the child at once (exit 8, as `worker.ts`'s `desynced`), and `ok`, `refuse`, `unsupported` and `host` map as in `worker.ts`. A `compose` input over 12,582,912 bytes is cut to 12,582,913 before the frame is written. Logs go out as raw `log` frames (`rawLog: true`). The job ends with one `done` frame whose `stray` is true when the channel holds any byte after the run. The child then reads until end of file and exits 0; any frame after `done` ends it with exit 8 and nothing written.

Attacker gains: inside the engine, a verb reaches only what the bridge serves, as on a thread. A verb that escapes owns this one child, which has run no other caller's job and runs no later one (ruling 1). Its stdout bytes reach the host's channel, which treats them as hostile (slice 5).

- [ ] Step 1 (test-engineer): Write the failing tests. Each starts the real child through `spawnChild` with no preset (`uncontained`, B2), at most 2 children at once, and group-kills in `finally`.
  - `7d.01` a JS run: the echo verb that `test/helpers.ts` uses (find it with `rg -n 'echo' test/helpers.ts`), input `[1, 2, 3]`: one `done` whose outcome is `{ ok: true, value: [1, 2, 3] }`.
  - `7d.02` an import: a verb that calls `object.get("k")` sends one `call` frame `{ iface: "object", fn: "get", args: ["k"] }`; the test's `result` `{ k: "ok", v: <bytes> }` comes back in the outcome. A `result` with another id: the child exits 8 and writes no further byte.
  - `7d.03` raw logs: a verb that logs a line holding the byte 0x07 sends a `log` frame whose `line` holds that byte unescaped.
  - `7d.04` the compose cut: a verb composing with a 12,582,920-byte input sends a `call` whose `args[1]` is 12,582,913 bytes.
  - `7d.05` a compile: `test/fixtures/wasm/identity.wasm` as a compile job: `done` ok, and its envelope equals `createPool().wasmVerbs.compile`'s for the same bytes (the artifact's SHA-256 and the envelope's fields).
  - `7d.06` a wasm run: 7d.05's artifact in a second child: the outcome equals `createPool().wasmVerbs.invoke`'s for the same input.
  - `7d.07` the hash check: a copy of the package (the pristine copy `RESTACT_PRISTINE_ROOT` gives, copied to a scratch directory) with one byte of `gen/js_runner.core.wasm` flipped: under `precompile: "none"` the hello arrives and a JS run's outcome is the integrity failure; under `precompile: "js"` no hello comes and the host channel yields `{ k: "not-started", why: "gen-hash" }`.
  - `7d.08` `precompile`: `parseChildArgs` accepts the four values and refuses `"all"` (pure); a child started with each value answers a JS run (B2).
  - `7d.09` one job: after `done`, end of file gives exit 0; a second `job` frame after `done` gives exit 8 and no byte.
  - `7d.10` 6a.C16: the child's closure is exactly the new list (the test-engineer computes it with `importClosure` and writes it out), and contains none of `src/process/refusals.ts`, `src/process/options.ts`, `src/process/proof.ts`, `src/node/process/spawn.ts`, `src/node/process/proof.ts`.
  - `7d.L01` (bubblewrap, `RESTACT_BWRAP=1`): one JS run and one compile of `identity.wasm` in children under the bubblewrap launcher, both ok: the job mode works under the shell's flags (`--permission`, `--disallow-code-generation-from-strings`, `--max-old-space-size=128`).
- [ ] Step 2 (test-engineer): Run red under the scope line with `--test-name-pattern '^7d\.[0-9]'`, then 7d.L01 with `RESTACT_BWRAP=1`. Expected: all fail (the child ends after its hello today); 7d.08's pure half fails on the argument.
- [ ] Step 3 (ts-engineer): Implement. The child stays free of the refusal text, the options and the proof; anything it needs from `worker.ts` is shared by a small module both import, not copied, if it is more than the bridge's four-way mapping.
- [ ] Step 4 (ts-engineer): Run the file (agent's lines), `test/process-start.test.ts`, `test/process-spawn.test.ts` and `test/process-proof*.test.ts` at their B levels, then the root tiers. Expected: green; the canary mode unchanged.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/node/process/child.ts packages/runner/src/process/shell.ts packages/runner/test/process-child-job.test.ts packages/runner/test/process-start.test.ts` (and the shared module if one is made). Subject: `feat(runner): the process child runs one job (ADR 0024 slice 7, task 4)`.
- [ ] Step 6 (code-reviewer): Review: one job per child; the hash check over the bytes compiled; the bridge's id discipline; nothing written after `done`; the closure list.

---

### Task 5: the process executor (7e)

ADR 0024 sections 2, 3, 8 and 9; ADR 0023 sections 1 (promises 3 to 5) and 5. After Tasks 3 and 4. Pure tests with a fake `Spawned`, B2 tests with real children.

Files:

- Create: `packages/runner/src/node/process/executor.ts`, `packages/runner/src/process/oom.ts` (pure).
- Modify: `packages/runner/src/node/process/spawn.ts` (a stderr chunk listener; `release()` of stdin, stdout and stderr, #425).
- Test: `packages/runner/test/process-executor.test.ts` (the fakes `fakeChild` and `fakeClock` that `test/process-start.test.ts` uses; move them to `test/process-helpers.ts` if they are local).

Interfaces:

- Consumes: Task 3's seams; Task 4's `Precompile`; `spawnChild`, `awaitStart`, `HELLO_MS`; `createHostChannel` (its `ChildMessage` is the shape `dispatch.accept` reads); the proof's identity reads (step 3: the child found in the host's `/proc` by command line and `NSpid`; `readProcEntries` in `node/process/proof.ts`).
- Produces (illustrative; Tasks 6 and 7 implement `PresetRuntime`):

  ```ts
  // src/node/process/executor.ts
  export type RunningChild = Readonly<{
    slot: number; spawned: Spawned; helloPid: number;
    found: { pid: number; startTime: bigint }; // the Node process in the host's /proc (step 3's identity)
  }>;
  export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>; // fallbackAt: when this attempt sent the group SIGKILL
  export type PresetRuntime = Readonly<{
    beforeStart?(slot: number): Refusal | undefined;                 // uid: the slot's uid holds no process
    afterHello?(c: RunningChild): Promise<Refusal | undefined>;      // bubblewrap: the init read and checked
    end?(c: RunningChild): Promise<EndVerdict>;                      // runs alone; absent: the group SIGKILL is the end
    blocked?(): { message: string; fix: string } | undefined;        // uid: the helper is down
  }>;
  export function createProcessFactory(i: Readonly<{
    spec(slot: number): SpawnSpec; pin: string; integrity: string; preset: PresetRuntime;
    precompile: Precompile; emit(e: PendingEvent): void; clock?: Clock;
  }>): ExecutorFactory;
  // src/process/oom.ts
  export function createOomScanner(): { push(chunk: Uint8Array): void; readonly seen: boolean };
  ```

  - Start: `beforeStart`, then `spawnChild`, then the hello within 10,000 ms, then the identity read, then `afterHello`; then `ready` resolves. Any failure reports `onExit({ cause: "exit", start: { classification, reach? } })`: the channel's `not-started` reason, the limit shell's refusal code (`reach: true` for a `reach-*` code), `proof-identity`, or the preset's refusal code. `ready` never resolves then.
  - Messages: every `ChildMessage` goes to the scheduler unchanged; a channel breach goes as a message `dispatch.accept` refuses, so the scheduler's one breach path runs. `send(job)` writes `channel.job` of the job's wire form (no `mods`). `reply(id, r)` writes `channel.reply`; a result over 67,108,864 bytes falls back to `host` there.
  - The end: `end()`, or an exit nobody asked for (which gets one at once), runs `preset.end` alone, one attempt at a time. With no `preset.end` the executor sends the group `SIGKILL` and the end is the spawned process's exit. An attempt that is not counted runs again at once, then after 1,000 ms doubling to 30,000 ms, each rerun one `end-rerun` event (classification `why`); an attempt unsettled at 10,000 ms is not counted. After a group `SIGKILL`, only an attempt started after the spawned process's exit counts. `ended` resolves when the exit is seen and an attempt counted. `lost` resolves with `{ pid: found.pid }` when neither holds 1,000 ms after the first group `SIGKILL` or after an exit that did not show the end, checked after a `setImmediate` turn. Rerun and loss timers are `unref`'d and go on after `close()`.
  - Out of memory: every stderr chunk goes to the scanner; an exit with `seen` reports `oom: true`. The head kept for `untrustedHead` stays 4,096 bytes.
  - `reusable` is false. After `ended`, `spawned.release()` (#425).

Attacker gains: an escaped child writes hostile frames (a breach ends its call `host-error` and the child), forges V8's line (its own call's code only), holds its group open (the preset's end, then the fallback, then loss) and makes its end fail (reruns at most every 30 s, coalesced events). It cannot pick its pid's meaning: the identity read is the host's, by command line and `NSpid`, and no group is signalled after the spawned process's exit.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `7e.01` ready after a hello and the identity read; `send` of a `WorkerJob` writes one `job` frame whose decode matches the job field by field (kind, source, input, http, heapBytes, log, ms, maxTicks, wasm), with no `mods`.
  - `7e.02` a hello with another pin: `onExit` once with `{ cause: "exit", start: { classification: "runner-pin" } }`, `ready` pending, the group killed once.
  - `7e.03` the limit shell's `reach-host-environ` line before any hello: `start: { classification: "reach-host-environ", reach: true }`.
  - `7e.04` `beforeStart` returning `uid-range-busy`: no spawn, `start.classification` `uid-range-busy`.
  - `7e.05` no preset end: `end()` sends one group `SIGKILL`; `ended` resolves on the exit; no exit by 1,000 ms gives `lost` `{ pid }` after one `setImmediate` turn; an exit queued in the same turn as that timer gives no `lost`.
  - `7e.06` a preset end that is not counted four times, each failing at once, and then counts: attempts at 0, 0, 1,000, 3,000 and 7,000 ms (at once, then 1 s, 2 s, 4 s after each failure); four `end-rerun` events reach the emitter; with eight failures the gaps cap at 30,000 ms; an attempt still pending at 10,000 ms is not counted and the next starts.
  - `7e.07` an unasked exit after ready: `onExit({ cause: "exit" })` once and `preset.end` called once without `end()`; `ended` only after that attempt counts (promise 5).
  - `7e.08` after a group `SIGKILL` (an attempt that reports `fallbackAt`), an attempt that began before the exit and later reports `counted` does not resolve `ended`; the next attempt, begun after the exit, does.
  - `7e.09` #425: `release()` is called once, after `ended`.
  - `7e.10` to `7e.14` the scanner (pure): `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory` split at byte 4,090 of a 4,200-byte stderr whose first 4,096 bytes are other lines: seen; `# Fatal process out of memory: Zone`: seen; `FATAL ERROR: something else`: not seen; `x FATAL ERROR: out of memory` (not at a line start): not seen; a 100,000-byte line that starts `FATAL ERROR:` and ends `out of memory`, fed in 1-byte, 7-byte and 64 KiB chunks: seen each time, and the scanner holds at most 16 bytes between chunks (a test-only `held` count).
  - `7e.15` `reply(id, { k: "ok", v: new Uint8Array(67108851) })`: the child's next frame read is a `result` of kind `host`.
  - `7e.16` an exit with the scanner's `seen`: `onExit` carries `oom: true`.
  - `7e.L01` (B2, launcher none): a JS run through the executor and the scheduler (`createScheduler` with this factory, size 1, maxWorkers 2): ok; `ended` within 1,000 ms of the outcome; the child's pid gone from `/proc` by start time.
  - `7e.L02` (B2): a looping verb with `deadlineMs: 2000`: `timeout` within 3,000 ms; the pid gone within 1,000 ms more.
  - `7e.L03` (B3, orchestrator): a fixture child script (`test/fixtures/process/oom.mjs`, run by the limit shell with no preset) that fills V8's old space under `--max-old-space-size=128` until V8 aborts: the exit reports `oom: true`.
- [ ] Step 2 (test-engineer): Run red: pure and B2 under the scope line (`--test-name-pattern '^7e\.[0-9]'` and `'^7e\.L0[12] '`). Expected: all fail (no module). The orchestrator runs 7e.L03 red by its line.
- [ ] Step 3 (ts-engineer): Implement. The end ladder is one state machine in `executor.ts` with the clock injected; `oom.ts` keeps a flag "this line started with a marker" and at most 16 bytes of tail across chunks.
- [ ] Step 4 (ts-engineer): Run the file, `test/process-spawn.test.ts`, `test/process-start.test.ts`, the root tiers. Expected: green. The orchestrator runs 7e.L03 green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/node/process/executor.ts packages/runner/src/process/oom.ts packages/runner/src/node/process/spawn.ts packages/runner/test/process-executor.test.ts packages/runner/test/fixtures/process/oom.mjs` (and `test/process-helpers.ts` if the fakes moved). Subject: `feat(runner): the process executor, its end and its loss (ADR 0024 slice 7, task 5)`. The PR body adds "Closes https://github.com/restact/restact-js/issues/425" if `release()` covers that issue's text; else "Part of".
- [ ] Step 6 (code-reviewer): Review against ADR 0024 section 8 sentence by sentence (one end at a time, at once for an unasked exit, the 10 s bound, reruns 1 s to 30 s, only an end after the exit counts, no group signal after the exit, lost after a poll turn, timers that do not hold the host) and section 9's line rule.

---

### Task 6: the bubblewrap preset at run time (7f)

ADR 0024 section 8 (the init kill first). Wave 1: needs only slice 6b's code and the `PresetRuntime` type above (Task 6 declares it locally if Task 5 has not landed, and Task 8 joins them).

Files:

- Create: `packages/runner/src/node/process/bwrapRun.ts`.
- Modify: `packages/runner/src/node/process/bubblewrap.ts` (`endBubblewrap` takes `{ spawned }`, the part of `LiveCanary` it reads, so a running child and a canary both pass).
- Test: `packages/runner/test/process-bwrap-run.test.ts`.

Interfaces:

- Consumes: `parseStatusStream`, `judgeInit` (`src/process/bubblewrap.ts`), `endBubblewrap`, `statEntry`, `readStatFile`.
- Produces: `bwrapRuntime(io?: EndIo): PresetRuntime` with `afterHello` (read `child-pid` from descriptor 4's stream, check it as the outer's child with `NSpid` ending in 1, record its start time from the host's `/proc` before the job is sent; a failure is `bwrap-init`) and `end` (`endBubblewrap`'s result as an `EndVerdict`: counted when it returns no refusal; `fallbackAt` when it sent the group kill).

Attacker gains: an escaped child inside the namespace can fork, trace its init (Yama scope 0) or try to outlive the kill. The init's `SIGKILL` ends the namespace by reading of the kernel source (ADR 0024 section 8); the start-time re-check keeps a reused pid from being signalled, with the residual the ADR names.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `7f.01` `afterHello` with a fake stream `{"child-pid": 77}`, a fake `/proc` where 77's `PPid` is the outer and `NSpid` is `77 1`: no refusal, the start time recorded; `PPid` another pid: `bwrap-init`; no `child-pid`: `bwrap-init`.
  - `7f.02` `end`: the init alive with its recorded start time: a fake `kill` sees the init's pid first and no group kill; the outer exits and the init leaves `/proc` within 1,000 ms: `{ counted: true }` with no `fallbackAt`.
  - `7f.03` the outer reaped before the kill: no signal at all; the init still in the fake `/proc` at 1,000 ms: `counted: false`.
  - `7f.04` the init's start time changed: no signal to that pid.
  - `7f.05` a canary's end still passes through the changed `endBubblewrap` (6b's end tests run unchanged; name them in the report).
  - `7f.L01` (`RESTACT_BWRAP=1`, with Task 4 merged; skip with that reason before): a real child under the preset runs a JS job; `end` counts within 1,000 ms; no process of its namespace is left in the host's `/proc`.
- [ ] Step 2 (test-engineer): Run red (pure under the plain command; 7f.L01 under the scope line with `RESTACT_BWRAP=1`). Expected: fail on the missing module.
- [ ] Step 3 (ts-engineer): Implement. No change to what 6b's proof does.
- [ ] Step 4 (ts-engineer): Run the file, `test/process-bwrap-end.test.ts`, `test/process-bwrap-start.test.ts` (with `RESTACT_BWRAP=1`), the root tiers. Expected: green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/node/process/bwrapRun.ts packages/runner/src/node/process/bubblewrap.ts packages/runner/test/process-bwrap-run.test.ts`. Subject: `feat(runner): the bubblewrap preset ends a running child (ADR 0024 slice 7, task 6)`.
- [ ] Step 6 (code-reviewer): Review against section 8's bubblewrap paragraph: the init found by the stream and checked, never by command line; its start time read before the job; no blind signal.

---

### Task 7: the uid preset at run time (7g)

ADR 0024 sections 7 (the scan before each start) and 8 (the helper); issue #560. Wave 1. Builds Question 2's option A; option B changes this task (the proof hands its helper over and its close step moves to the pool's close).

Files:

- Create: `packages/runner/src/node/process/uidRun.ts`, `packages/runner/src/node/process/helperRuntime.ts`.
- Modify: `packages/runner/src/node/process/uid.ts` (`endUid` takes `{ spawned }` as Task 6's change does).
- Test: `packages/runner/test/process-uid-run.test.ts` (pure with a fake `Helper`; K tests gated by `RESTACT_UID=1` with `needUid` as the 6c files use it).

Interfaces:

- Consumes: `startHelper`, `Helper`, `holdersOfIds`, `endUid`, `CLOSE_SLOT_MS`; the `uid-range-busy` and `helper-start` refusals.
- Produces (illustrative):

  ```ts
  // src/node/process/helperRuntime.ts
  export type RuntimeHelper = Readonly<{
    current(): Helper | undefined;               // undefined while it is down
    blocked(): { message: string; fix: string } | undefined;
    close(): Promise<void>;                      // after every end is known; never throws
  }>;
  export function startRuntimeHelper(o: StartHelperOptions & { emit(e: PendingEvent): void; clock?: Clock }): Promise<RuntimeHelper>; // rejects as helper-start at startup only
  // src/node/process/uidRun.ts
  export function uidRuntime(o: { range: UidRange; helper: RuntimeHelper; io?: UidEndIo }): PresetRuntime;
  ```

  - Start (option A): after the proof has closed its own helper, the pool starts the run-time helper, which scans for any process but itself under the spare uid first. A refusal there rejects the pool's start (a startup refusal, catalogue text unchanged).
  - `beforeStart(slot)`: a process (zombies included) holding the slot's uid refuses the start with `uid-range-busy`, naming its pids and saying that the container, not the host process, must restart.
  - `end(c)`, helper up: the helper's kill of the slot, then a host `/proc` scan begun after the kill answered ok; counted when the spawned process has exited and no process holds the uid. A refused or missing answer is not counted.
  - Helper down (exited, or ended itself after a refused kill line): `helper-died` once (classification `exited` or `kill-refused`); `blocked()` returns `{ message: "operator: the process pool cannot start a child while its helper is down; read the host's log", fix: "the helper that ends the uid preset's children stopped; the pool starts another after 1 s, doubling to 30 s; if it never comes back, restart the container" }`; a new helper is tried after 1,000 ms doubling to 30,000 ms (timers `unref`'d); a success emits `helper-restarted` and unblocks. Meanwhile `end(c)` sends the group `SIGKILL` at once (`fallbackAt` now) and counts only by the `/proc` scan.
  - `close()` after every end is known: the helper's close (its bound: the reply wait plus 10 ms a slot). A refusal there is a `helper-died` event classified `close-refused` with the fix "some slots may keep their processes until a new helper clears the range or the container restarts"; `close()` still resolves.
  - No text on these paths says the pool did not start, and none is a `ProcessPoolRefusedError` (#560).

Attacker gains: a slot's escape can use up memory until the helper dies (ADR 0024 section 8's one way). Then no child starts, an end is the group kill plus the scan, and a survivor keeps its slot lost: availability, never another uid's data. A slot cannot signal or read the helper (section 8). A slot uid is reused only after the scan shows it empty.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `7g.01` `beforeStart`: fake holders for uid 300003 `[5555]`: refusal `uid-range-busy` whose values name 5555; `[]`: none.
  - `7g.02` the end's order: the fake records `kill(3)` resolved before the first holders read; holders `[]` and the exit seen: `counted: true`; holders `[5556]`: `counted: false, why: "uid-holders"`.
  - `7g.03` a kill line refused: `counted: false`; `helper-died` `kill-refused` once; `blocked()` returns the text above; no further kill line is sent to that helper.
  - `7g.04` helper exit: `helper-died` `exited`; restarts tried at 1,000, 3,000, 7,000 ms (each failing) and gaps capped at 30,000 ms; the first success emits `helper-restarted` and `blocked()` is `undefined`.
  - `7g.05` blocked end: the group `SIGKILL` at 0 ms on the fake clock and no kill line; counted once holders are `[]` and the exit is seen.
  - `7g.06` #560: every text from 7g.03 to 7g.07 contains neither `did not start` nor `could not start`, and nothing thrown is a `ProcessPoolRefusedError`.
  - `7g.07` close: `helper.close()` once, after the last end; a close that resolves a refusal gives `helper-died` `close-refused` with the fix text; `close()` resolves.
  - `7g.K01` (container): a slot child runs a JS job and ends by the helper; no process of its uid after.
  - `7g.K02` (container): the test sends `SIGKILL` to the helper's group: `helper-died`; a call that needs a start gets the operator answer; `helper-restarted` within 2,000 ms; the next call runs.
  - `7g.K03` (container): a `sleep 30` started as slot 2's uid by setpriv before a start: that start fails `uid-range-busy` naming its pid; the test kills it in `finally`.
- [ ] Step 2 (test-engineer): Run the pure tests red. The orchestrator runs the K tests red in the container (`k-gen.sh <worktree> '^7g\.K0[1-3] ' test/process-uid-run.test.ts 150 130 120 2g`, the 6c form).
- [ ] Step 3 (ts-engineer): Implement. The helper's own program (`helper.ts`) does not change.
- [ ] Step 4 (ts-engineer): Run the pure tests, `test/process-uid*.test.ts` at their pure level, the root tiers. The orchestrator runs the K lines (root host and uid 1000 host).
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/node/process/uidRun.ts packages/runner/src/node/process/helperRuntime.ts packages/runner/src/node/process/uid.ts packages/runner/test/process-uid-run.test.ts`. Subject: `feat(runner): the uid preset's helper and end at run time (ADR 0024 slice 7, task 7)`. The PR body adds "Closes https://github.com/restact/restact-js/issues/560" if every case of that issue is covered by 7g.03, 7g.06 and 7g.07; else "Part of".
- [ ] Step 6 (code-reviewer): Review against section 8's uid paragraphs: the scan begun after the answer, the answer never passing an end, no kill after a refusal, the close's bound and refusals, no "did not start" text at run time.

---

### Task 8: `createProcessPool` and the forwarding pool (7h)

ADR 0024 sections 1, 6 and Slices item 7; ADR 0023 section 1, Amendment 2026-12-04 "Drivers"; ADR 0042 section 10, R6, R9. After Tasks 1, 5, 6 and 7.

Files:

- Create: `packages/runner/src/node/process/pool.ts`, `packages/runner/src/process/report.ts` (pure), `packages/runner/src/poolCalls.ts` (pure; moved from `node/pool.ts`).
- Modify: `packages/runner/src/node/pool.ts` (imports the moved checks; no behaviour change).
- Test: `packages/runner/test/process-pool.test.ts`.

Interfaces:

- Consumes: Task 1's `checkProcessOptions` and `wasmClamp`; Task 2's `FORWARD` and `unavailableReason`; Task 3's seams; Task 5's `createProcessFactory`; Tasks 6 and 7's runtimes; `prove`, `readHostFacts`, `launcherFor`, `readSystemLayout`; `createScheduler`; X1's `StartForwardingPool`, `ForwardingPool`, `PoolOutcome` and `Containment`.
- Produces (illustrative):

  ```ts
  // src/node/process/pool.ts
  export type ProcessPool = Readonly<{
    containment: ContainmentReport; memoryLimitBytes: number; maxOutputBytes: 67_108_850;
    validate: Pool["validate"]; invoke: Pool["invoke"]; wasmVerbs: PoolWasmVerbs; // createPool's call shapes: tree, correlationId, signal
    executors: ExecutorCounts; httpFrames: true; heapCap: true; asyncImports: true; preempts: true; composes: true;
    close(): Promise<void>;
  }>;
  export function createProcessPool(options?: unknown): Promise<ProcessPool>;
  export const startForwardingPool = (async (options, internal) => { /* ... */ }) satisfies StartForwardingPool;
  // internal: the one core both entries call; tests pass deps (a canned proof, fake factories). No entry reaches it.
  export function startPool(options: unknown, internal: { extraReachTargets: readonly string[] }, deps: PoolDeps, mode: "plain" | "forwarding"): Promise<ProcessPool | ForwardingPool>;
  // src/process/report.ts
  export type ContainmentReport = Containment & Readonly<{
    limits: { memoryLimitBytes: number; taskLimit?: number; stackBytes: 8388608 };
    wasmMaxMemoryBytes: number; uidRange?: { first: number; last: number; helper: number };
  }>;
  export const NOT_CONTAINED: Readonly<Record<"bubblewrap" | "uid" | "none", readonly string[]>>;
  ```

  Start order: options (Task 1; any error rejects before anything else is read or run); `extraReachTargets` (a non-empty list rejects with `restact: extra reach targets need ADR 0042 X5, which is not built`); host facts; the launcher (an operator's `{ argv }` rejects with `launcherFor`'s slice 6d text); `prove` (its `ProcessPoolRefusedError` rejects unchanged; off Linux this is `not-linux`, the macOS answer too); the uid run-time helper (Task 7); the factory and `createScheduler({ factory, size, maxWorkers: maxProcesses, maxQueue, maxQueuedBytes, maxRunningPerKey, onEvent, onLog, memoryLimitBytes })`; then the promise resolves and the scheduler starts `size` spares. The pool passes `precompile: "none"` until Question 5 is answered.

  The four calls do what `createPool`'s do (the moved checks: options read once, `correlationId`, `tree` through `parseTree`, `signal`, the frame and header checks, the 10 s `VALIDATE_MS` for `validate` and `compile`) and submit to the scheduler with no `mods`. `wasmVerbs.pin` is `gen/integrity.js`'s; `maxComponentBytes` 2,097,152; `maxMemoryBytes` the clamp or the lower `wasmMaxMemoryBytes`.

  The forwarding pool is the same core with `mode: "forwarding"`: each call takes X1's `ForwardedCall`, sets `[FORWARD]: o.forwarding` and `log: true`, takes no `imports` or `onLog`, and returns a new error object with `reason: unavailableReason(error)` added when the code is `unavailable`. Its `containment` is the same report (a `Containment` by structure).

  `NOT_CONTAINED` holds, per preset, ADR 0024 Threat model's residuals as short printable-ASCII lines (at most 32 lines of at most 256 bytes, the wire's caps): for `none`, that an escape runs as the host's user with its files, network, environment and memory; for `bubblewrap`, memory outside `RLIMIT_DATA` (shared memory, `/dev/shm`), `taskLimit` processes per child, no seccomp filter, and the package's files readable; for `uid`, the network, files a slot can write outside the package, memory outside `RLIMIT_DATA`, no seccomp or Landlock filter, and binaries a slot runs (setpriv, `/bin/sh`, `env`, `cat`, `readlink`) trusted to be root-owned and closed (#635). The code-reviewer checks each line against the Threat model.

Attacker gains: none beyond Tasks 2 to 7. A caller cannot reach `startPool`'s `deps` or the forwarding mode, since `createProcessPool` calls `startPool` with the real dependencies and reads only the fifteen options, and no package entry reaches `src/node/process/`. The containment report holds no secret and is never put in discovery, `/openapi.json` or a response (ADR 0024 section 1).

- [ ] Step 1 (test-engineer): Write the failing tests. Pure ones pass `deps` with a canned `ContainmentProof` and a fake factory; B2 ones use the canned proof with the real factory and launcher none.
  - `7h.01` an option error rejects with the `TypeError` or `RangeError` of Task 1, and `deps.prove` is never called.
  - `7h.02` `extraReachTargets: ["/run/x"]` rejects with the X5 text; `prove` never called; `[]` starts.
  - `7h.03` `{ trustedLauncher: true, launcher: { argv: ["/bin/true"] } }` rejects with `launcherFor`'s text naming slice 6d; `prove` never called.
  - `7h.04` a `ProcessPoolRefusedError` from `prove` is the rejection, the same object.
  - `7h.05` the report, per preset from canned proofs: `preset`, `presetVersion` (at most 64 bytes), `reach` (`test`, or `skip` with `uncontained`), `uncontained`, `notContained` equal to `NOT_CONTAINED[preset]` and within the wire's caps, `limits` (`taskLimit` only with a preset; `stackBytes` 8388608), `wasmMaxMemoryBytes`, and under uid `uidRange` `{ first: 300000, last: 300009, helper: 300009 }` at `uidBase: 300000, maxProcesses: 9`; the report is frozen; `pool.memoryLimitBytes` equals the option; `maxOutputBytes` 67108850; `wasmVerbs.maxComponentBytes` 2097152; `wasmVerbs.maxMemoryBytes` 100663296 at the default.
  - `7h.06` `tree` and `maxRunningPerKey` reach the scheduler: at `size: 3, maxRunningPerKey: 1`, two running trees of tenant `a` hold one executor while tenant `b`'s call starts (the fake factory records starts), as `test/scheduler-fair.test.ts` shows for `createPool`.
  - `7h.07` a malformed `tree` and a 129-character `correlationId` resolve `host-error` with no executor started.
  - `7h.08` the pin (R6) for this pool: Task 1's Proxy given to `createProcessPool` records exactly the fifteen option names (the call rejects on a bad `size` placed in the Proxy, after every option is read); `startPool`'s B2 run with call options `{ forwarding: f, rawLog: r }` on all four calls: `f` and `r` never called, the job the factory receives has no `FORWARD` key, the import given is called.
  - `7h.09` the forwarding pool (fake factory): a call's job carries `FORWARD` and `log: true` and no `imports`; after `close()` a call resolves `{ ok: false, error: { code: "unavailable", reason: "closed", ... } }`; the plain pool's same call has no `reason` key.
  - `7h.10` the X1 shape at run time: `startForwardingPool`'s pool has `containment`, `memoryLimitBytes`, `maxOutputBytes`, `invoke`, `validate`, `wasmVerbs.maxComponentBytes`, `wasmVerbs.maxMemoryBytes`, `wasmVerbs.compile`, `wasmVerbs.invoke`, `close` (the type check is the `satisfies`, run by `pnpm -r typecheck`).
  - `7h.11` `close()` (B2): a queued call resolves `unavailable` `the pool is closed`; a running call reaches its deadline; `close()` resolves when every child has ended; no child of the pool in `/proc` after.
  - `7h.12` entries: 6a.C16's second test unchanged and green; the `exports` keys unchanged.
  - `7h.L01` (B3, orchestrator): `createProcessPool({ uncontained: true, memoryLimitBytes: 939524096, size: 2, maxProcesses: 3 })` resolves with `containment.preset` `none`; a JS invoke is ok; `close()` resolves and leaves no child.
  - `7h.L02` (B3 and `RESTACT_BWRAP=1`, orchestrator): the same with the default preset: `preset` `bubblewrap` and `presetVersion` equal to `bwrap --version`'s version; a JS invoke, a compile of `identity.wasm` and a wasm invoke are ok; a looping verb at `deadlineMs: 2000` is `timeout` within 3,000 ms and its child is gone within 1,000 ms more.
  - `7h.K01` (container, orchestrator): 7h.L02's calls under `launcher: "uid"` at `RESTACT_UID_BASE`, `maxProcesses: 4`.
- [ ] Step 2 (test-engineer): Run the pure and B2 tests red under the scope line (`'^7h\.[0-9]'`). The orchestrator runs 7h.L01, 7h.L02 and 7h.K01 red by their lines.
- [ ] Step 3 (ts-engineer): Implement. Move the call checks to `src/poolCalls.ts` in one commit of their own inside the PR (a move: the thread pool's suites stay green unchanged), then the pool.
- [ ] Step 4 (ts-engineer): Run the file, every `test/pool*.test.ts` and `test/contract-suite.test.ts` (the moved checks), the root tiers including `pnpm -r typecheck` (the `satisfies`). The orchestrator runs the B3 and K lines.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/node/process/pool.ts packages/runner/src/process/report.ts packages/runner/src/poolCalls.ts packages/runner/src/node/pool.ts packages/runner/test/process-pool.test.ts`. Subject: `feat(runner): createProcessPool and the internal forwarding pool (ADR 0024 slice 7, task 8)`. The executor server's stub (`src/node/external/server.ts`, "needs ADR 0024 slice 7's forwarding pool") stays: X4b replaces it.
- [ ] Step 6 (code-reviewer): Review against ADR 0024 section 1 (options, the report, the platform), ADR 0023's "Drivers" bullet for this pool, ADR 0042 section 10's pool interface and R9, and the untrusted default (no path past the proof).

---

### Task 9: the fault hook (7i)

ADR 0023 section 2 ("the fault-injection checks stay internal until slice 7 defines the hook that a third-party driver implements") and section 1's promises 3 to 5. Wave 1, against `createPool`. Not exported: slice 9 adds it to `./contract` with a CHANGELOG line, since a new check can fail a driver that passed (ADR 0023 section 2).

Files:

- Create: `packages/runner/src/contract/faults.ts`.
- Modify, only if a fault cannot be driven through today's seams (`__crashFirstWorker`, `__lateNotify`, `__extraReply`, `__validateMs`): `packages/runner/src/node/pool.ts` (one `__` seam per fault, each able only to make the pool fail).
- Test: `packages/runner/test/contract-faults.test.ts`.

Interfaces:

- Consumes: `ContractDriver`, `ContractCheck`, `ContractReport` and the suite's runner helpers in `src/contract/`.
- Produces (illustrative):

  ```ts
  // src/contract/faults.ts
  export type ContractFault =
    | { kind: "exit-in-run" }               // the next call's executor ends mid-run, no import served
    | { kind: "exit-in-import" }            // ... ends while its first import is outstanding
    | { kind: "fail-starts"; count: number } // the next count starts fail before ready
    | { kind: "late-end"; ms: number }      // an asked end is observed ms later
    | { kind: "breach" };                   // the next call's executor sends a message the protocol forbids
  export type MakeFaulty = (fault: ContractFault) => ContractDriver | Promise<ContractDriver>;
  export const faultChecks: readonly ContractCheck[]; // each names its promise and rule, as the suite's checks do
  export function runFaultChecks(make: MakeFaulty, opts?: { concurrency?: number }): Promise<ContractReport>;
  ```

  Checks: `f3-exit-in-import` (promise 3: settles `host-error` once, the late reply dropped, no import dispatched after); `f4-exit-in-run` (promise 4: a second call in flight on another executor completes ok); `f5-late-end` (promise 5: at `concurrency: 1` with `late-end` 1,500 ms, the next call's first import is not dispatched before the first call's end was observed, by the test import's clock, with 50 ms of slack); `f1-fail-starts` (promise 1 on a failed start: `unavailable` with `retryAfterMs` above 0 and nothing ran, then a call after the backoff runs); `f3-breach` (settles `host-error` once, no import after). A driver whose `MakeFaulty` throws `not-applicable` for a fault gets that check's `not-applicable` status.

Attacker gains: none; the hook is test code a driver author implements, and no entry exports it until slice 9.

- [ ] Step 1 (test-engineer): Write the failing tests: `7i.01` `runFaultChecks` against `createPool`'s `MakeFaulty` (built in the test from the seams) is `ok` with five passes; `7i.02` against a fake driver that dispatches an import after settling, `f3-exit-in-import` fails and its message names promise 3 and the observed import; `7i.03` a fake that frees its slot before the end is observed fails `f5-late-end`; `7i.04` a fake that answers a failed start with `host-error` fails `f1-fail-starts`; `7i.05` `src/contract/index.ts`'s closure does not reach `faults.ts`, and the `./contract` entry exports neither `runFaultChecks` nor `faultChecks`.
- [ ] Step 2 (test-engineer): Run red (worker threads only). Expected: fail on the missing module.
- [ ] Step 3 (ts-engineer): Implement the checks and, only where needed, a seam per fault.
- [ ] Step 4 (ts-engineer): Run the file, `test/contract-suite.test.ts`, `test/pool*.test.ts`, the root tiers. Expected: green.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/contract/faults.ts packages/runner/test/contract-faults.test.ts` (and `src/node/pool.ts` if a seam was added). Subject: `feat(runner): the contract suite's fault hook, internal (ADR 0024 slice 7, task 9)`.
- [ ] Step 6 (code-reviewer): Review: each check names its promise and rule; no seam can loosen a limit; nothing exported.

---

### Task 10: the suite on the process pool (7j)

ADR 0024 Slices item 7 ("the suite") and Test matrix; ADR 0023 Test matrix (the Process column). After Tasks 8 and 9.

Files:

- Create: `packages/runner/test/process-contract.test.ts`, `packages/runner/test/process-contract-uid.test.ts`.
- Modify: `.github/workflows/ci.yml` (one step in the `uid` job's root leg).

Interfaces:

- Consumes: `runContract` and `makeGated`'s shape; Task 9's `runFaultChecks`; Task 8's `startPool` with a canned proof (B2) and `createProcessPool` (B3, K). For `makeGated`, a `deps` wrapper whose executors' `ready` waits on the gate: on this pool the cold stage is a child that has not said hello.

- [ ] Step 1 (test-engineer): Write the tests.
  - `7j.01` (B2): `runContract(() => startPool({ uncontained: true, memoryLimitBytes: 939524096, size: 2, maxProcesses: 4 }, { extraReachTargets: [] }, cannedDeps("none"), "plain"), { makeGated })` is `ok`; every check's status equals the status `test/contract-suite.test.ts` expects on `createPool` (pass, or the same `not-applicable`).
  - `7j.02` (B2): `runFaultChecks` with a `MakeFaulty` that wraps the real factory with the fault (exit by group `SIGKILL` mid-run or mid-import, starts that fail, an end observed late, a breach frame): `ok`.
  - `7j.03` the driver's reads: `preempts` true, `asyncImports` true, `memoryLimitBytes` 939524096.
  - `7j.L01` (B3 and `RESTACT_BWRAP=1`, orchestrator and CI): `runContract(() => createProcessPool({ memoryLimitBytes: 939524096, size: 2, maxProcesses: 4 }), { makeGated })`, where `makeGated` calls `startPool` with the real dependencies and the gated factory, is `ok`; the test prints its total milliseconds.
  - `7j.K01` (container and CI `uid` job): the same under `launcher: "uid"`.
- [ ] Step 2 (test-engineer): Run 7j.01 to 7j.03 red under the scope line. The orchestrator runs 7j.L01 and 7j.K01 by their lines.
- [ ] Step 3 (ts-engineer): Make them pass: any failure is a bug in Tasks 2 to 8, fixed there with a test of its own; the suite is not changed to fit the pool. Add the `uid` job step "Run the uid contract suite as root" after "Run the uid proof's live tests as root", copying that step's `cd`, `N` and `sudo env` line (which sets `RESTACT_PROOF_LIVE=1`) with `-p RuntimeMaxSec=960`, `timeout -k 10 900` and `--test --test-concurrency=1 test/process-contract-uid.test.ts`, and `timeout-minutes: 18`.
- [ ] Step 4 (ts-engineer): Run the package under the scope line (`timeout 900`). Expected: green, and record `pnpm test:coverage`'s duration locally; the orchestrator records 7j.L01's milliseconds. If 7j.L01 adds more than 300 s to the `ci` job, it moves to `slow.yml` for this slice and slice 8 takes it into its gating set; the PR says which.
- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/test/process-contract.test.ts packages/runner/test/process-contract-uid.test.ts .github/workflows/ci.yml`. Subject: `test(runner): the contract suite on the process pool (ADR 0024 slice 7, task 10)`.
- [ ] Step 6 (code-reviewer): Review: the suite unchanged; the B2 run uses the real factory and real children; the CI step's bounds.

---

### Task 11: measurements of one child (7m1)

ADR 0024 section 5 ("The 128 MiB share ... slice 7 measures it"), Slices item 7 (a 2 MiB compile; time to ready and CPU per kind, the `gen/` hash check included; spares per kind against lazy compiles), Consequences (frames a second per core). After Task 4. A measurement: no production code and no tests first. ts-engineer writes the probe, code-reviewer reviews it, the orchestrator runs it, docs-keeper records it (Task 13).

Files:

- Create: `packages/runner/test/bench/process-measure.test.ts` (a `node --test` file outside `test/`'s top level, so `pnpm test` never runs it; one `test()` per measurement so the container line can select one by name), `packages/runner/test/bench/big-component.ts` (writes the 2 MiB component into the run's scratch directory with the installed jco, as `test/fixtures/wasm/build.ts` does). The probe reads its leg from `RESTACT_MEASURE_PRESET` (`none`, `bubblewrap` or `uid`; `none` when unset).

Interfaces:

- Consumes: `spawnChild` with the launcher none, bubblewrap or uid; the host channel; Task 4's job mode and `precompile`.
- Produces: one JSON line per measurement through `t.diagnostic`, `{ id, node, arch, preset, observed: {...} }`, which the orchestrator saves in the session's scratch directory.

The measurements, each its own test, one child at a time unless named, every child group-killed in `finally`:

- `M1` time to ready, per `precompile` (`none`, `js`, `wasm-run`, `compile`), 20 children each: milliseconds from spawn to hello; the child's CPU milliseconds at the hello (`utime + stime` of `/proc/<pid>/stat`, ticks read once from `getconf CLK_TCK`); `VmData` and `VmRSS` at the hello. Median, p95, maximum.
- `M2` one job, lazy against precompiled for its kind, 20 each: a JS run (the echo verb, 3 bytes), a wasm run (`identity.wasm`'s artifact), a compile (`identity.wasm`): milliseconds from the job frame to `done`; the child's CPU for its whole life, start to exit. Frames a second a core for each kind and mode, 1,000 over the median whole-life CPU milliseconds.
- `M3` the share: the smallest data limit, in 16 MiB steps, at which 5 runs of 5 pass, for (a) a wasm run of `probe.wasm`'s grow function to M at `memoryBytes` M with a 12 MiB input, M = 64, 96 and 128 MiB, each search starting 128 MiB below `640 MiB + 4M`; (b) a JS run whose verb fills its 24 MiB heap; (c) a compile of the 2 MiB component. The share is that limit less the code range (512 MiB on x64, 256 MiB on arm64; the record names the arch) less 4M. A second reading samples `VmData` every 10 ms at a 2688 MiB limit and records the peak. Each limit tried is at most 1,280 MiB.
- `M4` the 2 MiB compile: 20 compiles at 896 MiB and 20 at 1024 MiB: passes, each failure's outcome, the peak `VmData`. The component is code-heavy (many functions of one fixed body) and between 2,000,000 and 2,097,152 bytes; the record gives its size and SHA-256.
- `M5` hand-off: whether `v8.serialize` of a compiled `WebAssembly.Module` throws on this Node (one call in the test process, no child).
- `M6` Node 24: M1 and M2 again with Node 24 if `mise` has it (`mise exec node@24 -- node -v`); else recorded as not run.

Legs: `none` and `bubblewrap` on the host by the orchestrator; `uid` in the container line only.

- [ ] Step 1 (ts-engineer): Write the probe and the generator. Every limit, count and timeout is a constant at the top of the file with a comment; nothing is written outside a `mkdtemp` directory removed in `finally`.
- [ ] Step 2 (ts-engineer): Run M5 and one `M1` child at `precompile: "none"` under the scope line to show the probe works (B2). Everything else is the orchestrator's.
- [ ] Step 3 (code-reviewer): Review the probe for the safety block: one child at a time, every limit at most 1,280 MiB, every child killed in `finally`, scratch only, no fork, no `/tmp`.
- [ ] Step 4 (orchestrator): Run, once Question 4's lines are approved, each measurement by its own line, for example `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300 pnpm exec node --test --test-name-pattern '^M3 ' test/bench/process-measure.test.ts` (with `RESTACT_BWRAP=1 RESTACT_MEASURE_PRESET=bubblewrap` for that leg), and the uid leg as `k-gen.sh <worktree> '^M[1-4] ' test/bench/process-measure.test.ts 300 280 270 4g`.
- [ ] Step 5 (orchestrator): Put the numbers and the spares choice to Nathan (Question 5), then hand them to Task 13.
- [ ] Step 6: Commit (ts-engineer, after Step 3). Paths: `packages/runner/test/bench/process-measure.test.ts packages/runner/test/bench/big-component.ts`. Subject: `test(runner): the process child's measurements (ADR 0024 slice 7, task 11)`.

---

### Task 12: measurements of the pool (7m2)

ADR 0024 Consequences (starts per tree, the depth-8 estimate of 1.2 s), Slices item 9's note on `OPT/COMP-05`. After Task 8. Same roles as Task 11.

Files:

- Create: `packages/runner/test/bench/process-pool-measure.test.ts`.

The measurements:

- `P1` start: 5 `createProcessPool` starts each under `none` and `bubblewrap` (host) and `uid` (container) at 896 MiB, `size: 2`, `maxProcesses: 3`: milliseconds to resolve; the scope's `memory.peak`.
- `P2` frames: 50 JS invokes of the echo verb in a row on a started pool, spares warm: p50 and p95 wall.
- `P3` ends: per preset, milliseconds from `done` to `ended`, 20 each (through `startPool` with real dependencies and a factory wrapper that stamps `ended`).
- `P4` a depth-8 tree at `size: 8, maxProcesses: 9` (the composition verbs the pool's depth tests use): the tree's wall, 5 runs.
- `P5` the identity read and `afterHello` per start: milliseconds, 20 starts.

- [ ] Steps 1 to 6 as Task 11's, with the pool's own lines; Step 5 hands the numbers to Task 13 and to slice 9's sizing note.

---

### Task 13: docs close (7z)

restact-js-dev:docs-keeper, after every task and Nathan's answers. Records only; no ADR's ruled text changes without its ruling.

Files: `docs/decisions/0024-process-executor.md`, `0023-executor-family.md`, `0036-admission.md`, `0042-external-executor.md`, `0002-runner-provenance.md`, `0009-invocation.md`, `0015-wasm-verbs.md`.

- [ ] Step 1: ADR 0024, an amendment dated the day it is written: Evidence with Task 11's and 12's lines (date, machine, Node versions, preset, the numbers); section 5's share as measured, and, if it moves the clamp, the new constant as a proposal waiting for Nathan; the Consequences' first bullet with frames a second a core per kind and the start's CPU; the last Consequences bullet per ADR 0023's amendment list ("with admission off the share still keeps one key's plain calls from holding the process pool, and only a composing tree's executors remain"); section 8's run-time helper per Question 2's answer; the slice 5 wire layout and version policy (https://github.com/restact/restact-js/issues/406); Proposals rows for `end-rerun`, `helper-died`, `helper-restarted`, `reach-failed`, `pid`, `precompile` and `NOT_CONTAINED`; an "As built, slice 7" paragraph under Slices.
- [ ] Step 2: ADR 0023: the four event kinds and `pid` in Proposals; the Test matrix's Process cells built in slice 7 named; a line that a process executor's loss follows ADR 0024 section 8 (ADR conflict 2, as ruled).
- [ ] Step 3: ADR 0036's Consequences bullet at lines 633 to 634 says the process executor takes `tree` and `maxRunningPerKey` (current state, no history).
- [ ] Step 4: ADR 0002 (the child's own hash check), ADR 0009 (section 4's memory and output rows and section 5's `memory-limit` and `unavailable` rows for the process pool), ADR 0015 (section 5's clamp on the process pool, H14's message there), each the slice 7 part of ADR 0023's Amendments list.
- [ ] Step 5: ADR 0042: R9's state (slice 7 built; X4b and X5 can start) and the answers to ADR conflicts 1, 4 and 7 where ruled.
- [ ] Step 6: Close or comment: #406 when Step 1 lands; a status comment on https://github.com/restact/restact-js/issues/247 listing the slice 7 PRs; the follow-up issues of "Not settled" below; then code-reviewer reviews the docs diff.

---

## Questions for Nathan

1. The ranges of `size`, `maxProcesses` and `maxQueue`. ADR 0024 section 1 makes an out-of-range number a `RangeError` but names no range for these three (`createPool` clamps them).
   - (a) `size` 1 to `maxProcesses`; `maxProcesses` 1 to 1,024 for every preset, one constant with the uid range's slot bound (#555); `maxQueue` 0 to 4,096, the executor server's `maxConnections` ceiling. Recommended: every bound is a number the code already has a reason for.
   - (b) Clamp as `createPool` does. Against section 1's words.
   - (c) As (a) with `maxQueue` up to `Number.MAX_SAFE_INTEGER`, as `maxQueuedBytes`, which bounds the bytes anyway.
2. The uid preset's run-time helper. Section 8 has one helper a pool, "started before any canary ... and kept until every end is known", and the ruling of 2026-12-15 (#674) has the proof close its helper and judge that close. Both cannot hold for one process.
   - (a) The proof closes its helper as ruled; the pool starts a second helper after the proof, with its own spare-uid scan, and closes it at `close()`. Costs one more Node start (about 50 MiB, a few hundred milliseconds) at startup. Recommended: the proof keeps its close check, and the run-time helper is tested by Task 7.
   - (b) The proof hands its helper to the pool and skips its close step; the close is first judged at the pool's `close()`. Saves the start; loses the startup proof of a close within its bound.
3. `PARENT_ENDED` in forwarding mode. A frame composed after its parent ended is refused `unavailable` (ruling 36), and ADR 0042's `refused` reasons (section 2's table) have none for it.
   - (a) Add `parent-ended` to the wire's reasons, answered as `closed` is (503, nothing ran, `Retry-After: 1`). Recommended: the front's text stays true, and the wire change is one enum case before X4b ships it.
   - (b) Map it to `closed`. No wire change; the front's text says the server closed.
   - (c) Leave it untagged; X4b answers `host-error` for an untagged `unavailable`. Loses "nothing ran".
4. Command lines for slice 7's live runs. Every real `createProcessPool` runs the growing proof (B3), and the probes grow children. Recommended: approve these for the orchestrator, each under `systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 -p RuntimeMaxSec=330 timeout -k 10 300`: `RESTACT_PROOF_LIVE=1 node --test --test-name-pattern '^7e\.L03 ' test/process-executor.test.ts`; `RESTACT_PROOF_LIVE=1 [RESTACT_BWRAP=1] node --test --test-name-pattern '^7h\.L0[12] ' test/process-pool.test.ts`; `RESTACT_PROOF_LIVE=1 RESTACT_BWRAP=1 node --test --test-name-pattern '^7j\.L01 ' test/process-contract.test.ts`; `[RESTACT_BWRAP=1] node --test --test-name-pattern '^M[1-6] ' test/bench/process-measure.test.ts` and `'^P[1-5] ' test/bench/process-pool-measure.test.ts`; and the K patterns of Tasks 7, 8 and 10 by `k-gen.sh` and `k-nr.sh`. Otherwise they run only in CI.
5. Spares (asked with Task 11's numbers). (A) lazy compiles; (B) spares per kind, a scheduler change for both pools; (C) spares precompile the JS runner, wasm kinds lazy. Recommended rule: (C) when precompiling saves at least 20 ms of a JS frame's wall at the median and costs an idle spare at most 16 MiB of `VmData`; (A) otherwise; (B) only if a wasm kind's lazy compile is above 100 ms of wall and that kind is a large share of the traffic the docs expect.

## ADR conflicts

1. `docs/decisions/0042-external-executor.md:158` and `:604-610` list the `refused` reasons with none for a nested frame refused after its parent ended, which `docs/decisions/0023-executor-family.md:182` and `:1369` (ruling 36) and `scheduler.ts`'s `PARENT_ENDED` refusal produce. Question 3.
2. `docs/decisions/0023-executor-family.md:452` ("lost after 1 s without one") and `:714` (`END_MS`, 1 s) against `docs/decisions/0024-process-executor.md:502-505` (a preset's `end` alone first, the group `SIGKILL` after 1 s) and `:577-579` (lost 1 s after the group `SIGKILL`, after a poll turn). Under a preset a slot is lost 2 s after the end was asked, not 1 s. The plan follows ADR 0024 for the process executor (Task 3's `Executor.lost`) and leaves the thread pool's timing; Task 13 adds the line to ADR 0023 once Nathan agrees.
3. `docs/decisions/0024-process-executor.md:524-526` (one helper a pool, started before any canary, kept until every end is known) against `:552-561` (the proof's close of its helper, ruling of 2026-12-15, #674). Question 2.
4. `docs/decisions/0042-external-executor.md:605` (a job's `correlationId` printable ASCII of at most 256 bytes) against `packages/runner/src/node/pool.ts:116` and `:119-122` (1 to 128 printable ASCII, else `host-error`), which Task 8's pool shares. A job with a 129 to 256 byte id passes the server's check and is `host-error` at the pool. Recommended: ADR 0042's bound becomes 128, checked by X4b; the core's ids are 36-character UUIDs (`packages/core/src/executors.ts:31`), so nothing in the repository sends a longer one.
5. `docs/decisions/0024-process-executor.md:55-56` ("a wrong type ... is a TypeError ... as for maxTicks") against `packages/runner/src/call.ts:316-318`, where `maxTicks` of a wrong type is a `RangeError` on `createPool`. Task 1 follows section 1 for `createProcessPool` and leaves `createPool` alone.
6. `docs/decisions/0042-external-executor.md:1010-1018` has X4b test "the real pool under the bubblewrap preset", and `:1019-1023` puts X5 (the socket directory as a reach target) after slice 7. With Task 8 refusing a non-empty `extraReachTargets` until X5, X4b's real-pool tests need X5 first. Recommended: X5 before X4b's real-pool tests; X4b's unit tests against the fake pool can go first.
7. Not a conflict until Task 8 lands: `docs/decisions/0036-admission.md:633-634` says the process executor does not take `tree` or `maxRunningPerKey` until slice 7. Task 13 rewrites it.

## Not settled by this plan

- The compile out-of-memory text on the process pool (Task 3) is this plan's wording for the H14 amendment ADR 0023's Amendments list gives slice 7; it names `memoryLimitBytes` where the thread pool's names `RESTACT_COMPILE_MAX_MEMORY_MB = 1024`.
- The four event kind names, `pid`, `precompile` and the `NOT_CONTAINED` lines are proposals (Task 13 lists them).
- X1's `ForwardedCall` has no `log` flag, so the forwarding pool always sends `log: true` and a child formats lines the front may drop. A follow-up issue (Task 13, Step 6) asks whether the front should send its flag.
- Whether 7j.L01 fits the `ci` job's 30 minutes (Task 10, Step 4).
- The cost of the identity read at every start (Task 12, P5); if it is large, a follow-up issue weighs it against ADR 0024 section 10's identity row.

## Later

- Slice 8: each preset's own tests on `ubuntu-24.04` and `ubuntu-26.04`, `docs/process-executor.md`, the gating set with the contract suite, the destructive set.
- Slice 9: the `./process` export, the fault hook in `./contract` with its CHANGELOG line, core error text, Hono and Express black-box runs, the conformance leg, the tarball smoke.
- Slice 6d: an operator's launcher and `end`; Task 8 rejects it until then.
- ADR 0042 X4b (the server's connections on `startForwardingPool`) and X5 (the reach targets), each its own plan.
