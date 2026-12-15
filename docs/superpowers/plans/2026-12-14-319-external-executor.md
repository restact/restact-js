# External executor for self-hosted workerd, slices XW to X4a: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build every part of ADR 0042's external executor that does not wait for ADR 0024 slice 7, unexported: the measured URL form (XW), the wire (X1), the front's call machine (X2), the workerd front (X3) and the server's start checks (X4a).

**Architecture:** A workerd front, `createExternalDriver`, opens one WebSocket per driver call to a Node executor server, which runs the job on ADR 0024's process pool. The halves speak ADR 0024's frame layout with three new tags, cut into binary messages of at most 1 MiB. This plan builds the wire codecs, the front end to end against a scripted server that implements the committed pool interface type, and the server's option, `ws` and socket checks against a fake pool.

**Tech Stack:** TypeScript on Node 22.23.4 with type stripping and `node --test`; `crypto.subtle`; the process executor's `process/reader.ts`, `process/wire.ts`, `process/frames.ts` and `dispatch.ts`; the pinned workerd 1.20261029.1 for the live front test; `pnpm dlx wrangler@4.173.1` in XW only. No new dependency.

**Spec:** `docs/decisions/0042-external-executor.md`, accepted 2026-12-14 with rulings R1 to R14. Read beside it: ADR 0023 section 3 (the dispatch module), ADR 0024 sections 2 to 4 (frames, the refusal catalogue's form), ADR 0026 (the Dynamic Workers front that Task 5 extracts from).

## Global constraints

- Base: the ADR's three commits on `worktree-319-workerd-executor` (`e71e9bfa`, `5ad77df2`, `fab54d19`) land on `main` first as X0's PR. Every branch below starts from `origin/main` after that. Main moved 140 commits past this branch's base, so line numbers the ADR cites are anchors at its base; this plan names code by content.
- Node: `pnpm exec node -v` prints `v22.23.4` before a local run counts (a Claude shell may put Node 26 first on PATH).
- No `node:` import outside `packages/runner/src/node/`. The modules the front reaches (`src/external/`, `src/frameHost.ts`, `src/catalogue.ts`, `src/workerd/external.ts`) import nothing from `node:` or `cloudflare:`.
- No new dependency. `ws` arrives in X4b. Task 12 tests `ws-missing` and `ws-version` against fixture packages it writes. wrangler never enters a `package.json`; Task 1 calls `pnpm dlx wrangler@4.173.1`.
- Nothing is exported before X6 passes: `packages/runner/package.json` `exports` gains no entry, and tests import `src/workerd/external.ts` and `src/node/external/server.ts` by relative path. Task 9 pins this.
- Safety block (ADR 0042 Slices), copied into every dispatch brief: no unbounded fork, memory, descriptor or disk probe; every live test runs under `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`; a looping verb only with a deadline of at most 2 s, or `maxTicks` of at most 10,000 where no pool kills it; a socket only in a fresh `mkdtemp` directory of mode 0700 under `$XDG_RUNTIME_DIR`, removed after, never under `/tmp`, and a test that needs one skips with that reason when `$XDG_RUNTIME_DIR` is unset; no containment probe outside ADR 0024 slice 8's approved set.
- Values the spec pins (sections 2, 3, 6, 8 and 9): tags hello 0x41, refused 0x42, job 0xc1; ranges 0x40 to 0x4f server to front and 0xc0 to 0xcf front to server; reused tags call 0x03, log 0x04, done 0x05, result 0x82; whole-frame caps hello 32,768, refused 64, log 4,116, job, call, result and done 67,108,864; messages of at most 1,048,576 bytes; path `/restact-executor`; the upgrade and the hello each within 5,000 ms or the time left, whichever is less; a job's `ms` above 0 and at most 2,147,483,647; `maxOutputBytes` 67,108,850; a job's `correlationId` at most 256 bytes; the connect backoff 1,000 ms doubling to 5,000 ms (R11); the construction wrapper's backoff 1,000 ms doubling to 30,000 ms.
- Copy rules for every error text, event fix and doc line: plain declarative sentences; no seamless, robust, leverage, powerful, unlock, delve, "simply", "not just X, but Y", rhythmic triads, emoji, bold on every bullet label, em-dash chains or Title Case headings.
- Commands run from `packages/runner` of the executing worktree unless marked root:
  - one file: `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/<file>.test.ts`, with `--test-name-pattern '<regex>'` to narrow;
  - the package: `pnpm test`;
  - root: `pnpm -r typecheck` and `pnpm lint`;
  - live: the one-file command with `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300` before `pnpm exec node --test`.
- Test names start with the task's slice id (`X1a.01`, `X2c.17`), so `--test-name-pattern '^X2c'` selects a task.
- Dispatch order per task: each step names its role. restact-js-dev:test-engineer writes the failing tests and runs them red (Steps 1 and 2); restact-js-dev:ts-engineer makes them pass without weakening them, runs the tiers, files any issue the task names and commits; restact-js-dev:docs-keeper takes the steps marked for it before the commit; restact-js-dev:code-reviewer reviews the commit (the last step), and a finding is fixed in a new commit and reviewed again. Each dispatch is sized for about 150 turns.
- Commits stage explicit paths, never `git add -A`:

  ```bash
  git add <new files of the task>
  git commit -F - -- <every path of the task> <<'EOF'
  <type>(runner): <subject> (ADR 0042 <slice>)

  Part of #319.

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  EOF
  ```

  No Signed-off-by line.
- Context hygiene in every brief: read a log with `grep -niE 'fail|error|mismatch|EXIT=' LOG | tail -50` and widen with `-B5 -A20`; search with `rg -n -M 200`; read the ADR by heading.
- An issue or PR named in a comment, a PR body or a report carries its full URL (https://github.com/restact/restact-js/issues/319). Every issue body, PR body and comment ends with "Posted by Claude (AI assistant) on behalf of Nathan Byrd".

## Review focus

1. A `deadlineMs` above 2,147,483,647 (a long request deadline): the job's `ms` is clamped to 2,147,483,647, so the server never answers `bad-job` for it. Test: Task 7, `X2c.30`.
2. A terminal frame (`done` or `refused`) whose close follows in the same turn: the outcome comes from the frame, never from `executor-lost`. Test: Task 7, `X2c.31`.
3. A binding whose `fetch` throws synchronously, resolves a non-object, resolves a response whose getters throw, or whose `webSocket.accept()` throws: a failed connect, never a rejected promise. Test: Task 6, `X2b.12`.
4. Message data that is a `Blob`, a typed array, a `DataView` or a revoked `Proxy`: a breach classified `not-binary`, and the classifier never throws. Test: Task 3, `X1b.04`.
5. A `socketPath` directly under `$XDG_RUNTIME_DIR`, which the `socket-ancestor` Fix itself advises: every pre-listen check passes. Test: Task 13, `X4a2.20`.

---

## File map

| File                                                                                             | Task       | Responsibility                                                                                                                                |
| ------------------------------------------------------------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/xw/` (probe.ts, worker.ts, server.ts, wrangler.toml.template, probe-package.json, plugin/) | 1          | XW's probe; never run by `pnpm test`                                                                                                          |
| `.github/workflows/slow.yml`                                                                     | 1          | job `wrangler-xw`, non-gating                                                                                                                 |
| `src/external/wire.ts`                                                                           | 2          | tags, caps, the hello, job and refused records, encoders, decoders, per-half selection, job checks, pinned-facts comparison, `printableAscii` |
| `src/external/pool.ts`                                                                           | 2          | the pool interface type (section 10) slice 7 is checked against                                                                               |
| `src/process/reader.ts`                                                                          | 3          | `capOf(type)` checked at the 9-byte header                                                                                                    |
| `src/external/stream.ts`                                                                         | 3          | message classification, the 1 MiB cutter, the phased stream reader                                                                            |
| `src/workerd/digest.ts`                                                                          | 4          | `integrityText` and `integrityDigestOf`                                                                                                       |
| `scripts/child-bundle.ts`, `scripts/transpile.ts`                                                | 4          | write `integrityDigest` and `gen/version.js`                                                                                                  |
| `src/node/process/child.ts`, `src/node/process/host.ts`                                          | 4          | recompute at load, carry `integrityDigest`                                                                                                    |
| `src/frameHost.ts`                                                                               | 5          | the transport-neutral frame host extracted from `bridge.ts`                                                                                   |
| `src/workerd/bridge.ts`                                                                          | 5          | the Dynamic Workers wrapper over `createFrameHost`                                                                                            |
| `src/external/carrier.ts`                                                                        | 6          | the upgrade with its bound, the socket's wiring                                                                                               |
| `src/external/texts.ts`, `src/external/call.ts`                                                  | 7          | the front's texts; one call, section 3 steps 2 to 10 and section 8                                                                            |
| `src/workerd/slots.ts`                                                                           | 8          | `checkTenantKey` names its owner                                                                                                              |
| `src/catalogue.ts`, `src/process/cost.ts`                                                        | 8          | the catalogue form shared by the front's and the server's refusals; `COST_BASE`                                                               |
| `src/external/options.ts`, `src/external/refusals.ts`                                            | 8          | the front's options; `ExternalExecutorRefusedError`                                                                                           |
| `src/events.ts`                                                                                  | 9          | an emitter with no timer                                                                                                                      |
| `src/external/backoff.ts`, `src/external/driver.ts`                                              | 9          | the connect backoff; `createDriverWith` (injected clock, request probe and own facts) and `createExternalDriver` over it                      |
| `src/workerd/external.ts`                                                                        | 9, 10      | the entry's re-exports, unexported from the package                                                                                           |
| `src/external/handler.ts`                                                                        | 10         | the construction wrapper                                                                                                                      |
| `src/process/options.ts`                                                                         | 12         | `POOL_DEFAULTS`                                                                                                                               |
| `src/node/external/options.ts`, `refusals.ts`, `ws.ts`                                           | 12         | the server's options, its catalogue, the `ws` load                                                                                            |
| `src/node/external/socket-path.ts`, `server.ts`                                                  | 13         | the socket walk and its pure check; the start sequence                                                                                        |
| `docs/external-executor.md` (root)                                                               | 10, 11, 13 | the anchors every refusal text names                                                                                                          |

## Order and PR shape

- PR A, XW: Task 1. Branch `feat/319-xw-wrangler-probe`. Independent of the rest.
- PR B, X1: Tasks 2, 3, 4. Branch `feat/319-x1-wire`.
- PR C, X2: Tasks 5, 6, 7, after PR B merges. Branch `feat/319-x2-call`.
- PR D, X3: Tasks 8, 9, 10, after PR C merges. Branch `feat/319-x3-front`.
- PR E, X4a: Tasks 12, 13, after PR D merges (Task 12 uses `src/catalogue.ts` from Task 8). Branch `feat/319-x4a-server-checks`.
- PR F, X3d: Task 11, after PR A records a passing URL form and PR D merges. Branch `feat/319-x3d-url`.

Each PR opens with `gh pr create --draft`, its body says "Part of https://github.com/restact/restact-js/issues/319" and ends with the signature line, and it goes ready (`gh pr ready`) once the local tiers are green.

---

### Task 1: XW, the URL form measured under wrangler dev

A measurement (ADR 0042 Slices, XW): no production code and no tests first. ts-engineer writes the probe and the job, code-reviewer reviews them, docs-keeper records the results. Start from research A8's working shape: `.claude/board/0042-external-executor/research-memo.md`, section "A8", and `research-probes/wext.mjs` in this worktree (gitignored, local only).

Files:

- Create: `packages/runner/test/xw/probe.ts` (the driver of the run), `test/xw/worker.ts` (the probe Worker), `test/xw/server.ts` (a Node `ws` server), `test/xw/wrangler.toml.template`, `test/xw/probe-package.json` (the scratch install's manifest), `test/xw/plugin/package.json`, `test/xw/plugin/index.mjs`.
- Modify: `.github/workflows/slow.yml` (job `wrangler-xw`); `docs/decisions/0042-external-executor.md` (Evidence; section 11 and open question 1 per the result).

Interfaces:

- Consumes: nothing from `src/`.
- Produces: `results.json`, one object per measurement `{ id: "M1".."M9", ok: boolean, observed: {...} }`, printed to stdout and uploaded as the job's artifact. Task 11 runs only when M1, M2, M3, M5 and M6 are ok.

- [ ] Step 1 (ts-engineer): Write the probe.
  `probe.ts` refuses to run when `$XDG_RUNTIME_DIR` is unset, makes a `mkdtemp` directory of mode 0700 under it, copies the probe files there, writes `package.json` from `probe-package.json` (`ws` 8.23.2 and the plugin as a `file:` dependency) and `wrangler.toml` from the template, and runs `pnpm install --ignore-workspace` there with no `NODE_PATH`. It starts `server.ts` on 127.0.0.1 and ::1 (port 0 each) and on a Unix socket in the scratch directory, then `pnpm dlx wrangler@4.173.1 dev --local --port <free port> --inspector-port <free port>`, waits at most 60 s for the port, drives the Worker's routes with `fetch`, writes `results.json`, and in `finally` sends SIGTERM to every child, SIGKILL after 5 s, and removes the scratch directory. The template's `[[unsafe.bindings]]` entry has `type = "restact-ext"`, `name = "EXT"` and `[unsafe.bindings.dev.plugin] package = "restact-ext-plugin"`, `name = "restact-ext"`; the plugin's `plugins` export returns `{ name: "EXT", service: { name: "restact-ext-EXT" } }` from `getBindings` and `{ name: "restact-ext-EXT", external: { address: "unix:<socket>", http: {} } }` from `getServices`, as A8 measured.
  The measurements, one Worker route each:
  - M1, M2: the global `fetch` of `http://127.0.0.1:<port>/restact-executor` and of `http://[::1]:<port>/restact-executor` with `{ headers: { Upgrade: "websocket" }, redirect: "manual", signal }`: the status, whether `webSocket` is set, and the response's `Sec-WebSocket-Extensions` and `Sec-WebSocket-Protocol`.
  - M3: the request headers `server.ts` recorded for M1 and M2, `Host`, `CF-Worker`, `Origin`, every `Sec-Fetch-*` and `Sec-WebSocket-Extensions` among them.
  - M4: with `binaryType = "arraybuffer"`, three binary messages each way: the data's type and `byteLength` on each side.
  - M5: the server sends 31 MiB then 33 MiB, and the Worker sends the same: the sizes delivered or the close code.
  - M6: the server answers `/redirect` with 302 and `Location: /restact-executor`: the status the Worker sees, and the server's request count for the path, which stays 1.
  - M7: 32 sockets opened at once from one request, held open with one round trip each, then 300 more opened and closed in turn while 8 stay open: counts and elapsed milliseconds.
  - M8: the global `fetch` to a port nothing listens on: the rejection's message.
  - M9: M1, M3, M6 and M8 through the miniflare launcher: miniflare 4.20260730.0 resolved from `packages/store-sql` (its devDependency, with the workspace's patch), the same Worker, its global `fetch`.
  - The plugin binding (A8): `env.EXT.fetch("http://restact-executor/restact-executor", { headers: { Upgrade: "websocket" }, redirect: "manual" })` resolves 101 with a `webSocket`, one round trip, the `Host` the server saw, and wrangler's startup line about "unsafe" fields, recorded as M10.

- [ ] Step 2 (ts-engineer): Run it locally under the safety block.
  Run (root): `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300 pnpm exec node packages/runner/test/xw/probe.ts`
  Expected: exit 0 and `results.json` on stdout with ten entries. A measurement that fails is recorded with `ok: false` and its observation; the probe exits 1 only when it could not run (no `$XDG_RUNTIME_DIR`, wrangler did not start).

- [ ] Step 3 (ts-engineer): Add job `wrangler-xw` to `slow.yml`: `runs-on: ubuntu-26.04`, `continue-on-error: true`, `timeout-minutes: 15`, the same checkout, pnpm and setup-node steps as job `interrupt`, then the Step 2 command, then upload `results.json` with the pinned `actions/upload-artifact` used elsewhere in `.github/workflows/` (find it with `rg -n 'upload-artifact' .github/workflows`). Add `packages/runner/test/xw/**` to the workflow's `paths`.

- [ ] Step 4 (code-reviewer): Review the probe and the job: the safety block (bounded sizes and counts, every child killed in `finally`, the scratch directory under `$XDG_RUNTIME_DIR` and removed), no file outside the scratch directory written, wrangler and `ws` absent from every committed `package.json`, no `NODE_PATH`.

- [ ] Step 5 (docs-keeper): Record the run in ADR 0042's Evidence with the date, wrangler 4.173.1, miniflare 5.20261208.1 and the measured values M1 to M10. Then, by result:
  - M10 ok: section 11 and open question 1 state the plugin binding as the third development path, which leads the `wrangler dev` docs while job `wrangler-xw` passes at the pinned wrangler version, with the URL form right after it (R13).
  - M1, M2, M3, M5 and M6 ok: section 11 says the URL form is measured; Task 11 may start.
  - M1 or M2 not 101: stop. The URL form is not built; R2 (a) goes back to Nathan Byrd with `results.json`, and the miniflare launcher stands as the development path. Task 11 is not dispatched.

- [ ] Step 6: Commit.
  Paths: `packages/runner/test/xw .github/workflows/slow.yml docs/decisions/0042-external-executor.md`. Subject: `test(runner): XW probe of the URL form under wrangler dev (ADR 0042 XW)`.

---

### Task 2: X1a, the wire records and their codecs

Files:

- Create: `packages/runner/src/external/wire.ts`, `packages/runner/src/external/pool.ts`
- Test: `packages/runner/test/external-wire.test.ts`

Interfaces:

- Consumes: `process/wire.ts` (`FieldType`, `cursor`, `readField`, `fieldSize`, `writer`, `writeField`, `utf8Length`, `WireFault`, `CodecBreach`); `process/frames.ts` (`FROM_CHILD`, `FROM_HOST`, `HEADER_BYTES`, `MAX_FRAME_BYTES`, `MAX_LIST_ITEMS`, `Encoded`, `ChildMessage`, `LogLine`, `decodeFromChild`, `decodeFromHost`); `process/reader.ts` (`RawFrame`); `dispatch.ts` (`Reply`, `Expect`); `workerd/slots.ts` (`parseTree`, `Tree`); `process/options.ts` (`Reach`); `runner.ts` (`Outcome`, `RunnerError`); `wasm.ts` (the compile `Envelope` type).
- Produces, in `src/external/wire.ts` (later tasks use these names):

  ```ts
  export const WIRE = 1;
  export const TAGS = { hello: 0x41, refused: 0x42, job: 0xc1 } as const;
  export const REUSED = { call: 0x03, log: 0x04, done: 0x05, result: 0x82 } as const;
  export const CAP = { hello: 32_768, refused: 64, log: 4_116, job: 67_108_864, call: 67_108_864, result: 67_108_864, done: 67_108_864 } as const;
  export const MAX_JOB_MS = 2_147_483_647;
  export const MAX_CORRELATION_BYTES = 256;
  export const REFUSED_REASONS = ["closed", "queue-full", "backoff", "child-start-failed", "operator", "bad-job"] as const;
  export type RefusedReason = (typeof REFUSED_REASONS)[number];
  export type Preset = "bubblewrap" | "uid" | "operator" | "none";
  export type Containment = Readonly<{ preset: Preset; presetVersion: string; reach: Reach; uncontained: boolean; notContained: readonly string[] }>;
  export type ExecutorHello = Readonly<{ wire: number; runnerVersion: string; auth: "none"; transport: "unix" | "loopback"; pin: string; integrityDigest: string; memoryLimitBytes: number; maxMemoryBytes: number; maxComponentBytes: number; maxOutputBytes: number; containment: Containment }>;
  export type PinnedFacts = Readonly<Omit<ExecutorHello, "containment"> & { containment: Readonly<{ preset: Preset; reach: Reach; uncontained: boolean }> }>;
  export type JobOp =
    | { k: "invoke"; source: string; input: Uint8Array; ms: number }
    | { k: "validate"; source: string }
    | { k: "compile"; component: Uint8Array; recompile: boolean }
    | { k: "wasm-invoke"; artifact: Uint8Array; expectedSha256: string; fuel: number; memoryBytes: number; input: Uint8Array; ms: number };
  export type ExternalJob = { http: boolean; heapBytes?: number; log: boolean; tree?: Tree; correlationId?: string; op: JobOp };
  export function encodeServerHello(h: ExecutorHello): Encoded;
  export function encodeExternalJob(j: ExternalJob): Encoded;
  export function encodeRefused(reason: RefusedReason): Uint8Array;
  export type FromServer =
    | { k: "hello"; hello: ExecutorHello }
    | { k: "wire"; wire: number }
    | { k: "refused"; reason: RefusedReason }
    | { k: "message"; m: ChildMessage }
    | { k: "breach"; why: CodecBreach | "over-cap" };
  export function selectFromServer(f: RawFrame): FromServer;
  export type FromFront = { k: "job"; job: ExternalJob } | { k: "bad-job" } | { k: "result"; reply: Reply } | { k: "breach"; why: CodecBreach | "over-cap" };
  export function selectFromFront(f: RawFrame, expect: { k: "job" } | { k: "result"; id: number; iface: string; fn: string }): FromFront;
  export function checkJob(j: ExternalJob): boolean;
  export function pinnedOf(h: ExecutorHello): PinnedFacts;
  export function differingFields(pinned: PinnedFacts, h: ExecutorHello): readonly string[];
  export function printableAscii(s: string): string;
  export const WIRE_SHAPE: Readonly<Record<string, unknown>>; // wire, TAGS, REUSED, CAP, and the hello, job and refused FieldTypes
  ```

  In `src/external/pool.ts`, types only, the interface section 10 names:

  ```ts
  export type Forwarder = (iface: string, fn: string, args: readonly unknown[]) => Promise<Reply>;
  export type Forwarding = { forward: Forwarder; rawLog: (line: LogLine) => void };
  export type UnavailableReason = Exclude<RefusedReason, "bad-job">;
  export type PoolOutcome<T> = { ok: true; value: T } | { ok: false; error: RunnerError & { reason?: UnavailableReason } };
  export type ForwardedCall = { signal: AbortSignal; heapBytes?: number; tree?: Tree; correlationId?: string; http?: boolean; forwarding: Forwarding };
  export type ForwardingPool = {
    readonly containment: Containment;
    readonly memoryLimitBytes: number;
    readonly maxOutputBytes: number;
    invoke(source: string, input: Uint8Array, o: ForwardedCall & { deadlineMs: number }): Promise<PoolOutcome<Uint8Array>>;
    validate(source: string, o: ForwardedCall): Promise<PoolOutcome<void>>;
    readonly wasmVerbs: {
      readonly maxComponentBytes: number;
      readonly maxMemoryBytes: number;
      compile(component: Uint8Array, o: ForwardedCall & { recompile: boolean }): Promise<PoolOutcome<Envelope>>;
      invoke(artifact: Uint8Array, input: Uint8Array, o: ForwardedCall & { deadlineMs: number; expectedSha256: string; fuel: number; memoryBytes: number }): Promise<PoolOutcome<Uint8Array>>;
    };
    close(): Promise<void>;
  };
  export type StartForwardingPool = (options: unknown, internal: { extraReachTargets: readonly string[] }) => Promise<ForwardingPool>;
  ```

- [ ] Step 1 (test-engineer): Write the failing tests in `test/external-wire.test.ts`. The file defines `okBytes(e: Encoded)`, which asserts `e.ok` and returns `e.bytes`. Build golden hex with `test/process-helpers.ts` (`u32h`, `u64h`, `f64h`, `strh`, `bytesh`, `listh`, `opth`, `frameBytes`, `raw`, `norm`). Encodings follow `process/wire.ts`: an enum, a bool and a variant index are one byte; an option or an optional record field is 00 or 01 before its value; `safe` is 8 bytes; a string or bytes is a u32 length before its bytes. Field order: hello `wire` (u32), `runnerVersion`, `auth` (enum none), `transport` (enum unix, loopback), `pin`, `integrityDigest`, `memoryLimitBytes` (safe), `maxMemoryBytes`, `maxComponentBytes`, `maxOutputBytes` (u32 each), `containment` (record: `preset` enum bubblewrap, uid, operator, none; `presetVersion`; `reach` enum test, floor, skip; `uncontained` bool; `notContained` list of strings). Job: `http` bool, `heapBytes` optional u32, `log` bool, `tree` optional record (`token`, optional `tenant`, optional `nested` bool), `correlationId` optional string, `op` variant (0 invoke `source`, `input` bytes, `ms` f64; 1 validate `source`; 2 compile `component` bytes, `recompile` bool; 3 wasm-invoke `artifact` bytes, `expectedSha256`, `fuel` safe, `memoryBytes` u32, `input` bytes, `ms` f64). Refused: one enum byte in `REFUSED_REASONS` order. Every frame of this wire has id 0, except a call (1, 2, 3 per connection) and its result.

  ```ts
  const HELLO: ExecutorHello = { wire: 1, runnerVersion: "0.0.0", auth: "none", transport: "unix", pin: "p".repeat(64),
    integrityDigest: "d".repeat(64), memoryLimitBytes: 1_073_741_824, maxMemoryBytes: 536_870_912,
    maxComponentBytes: 2_097_152, maxOutputBytes: 67_108_850,
    containment: { preset: "bubblewrap", presetVersion: "0.11.0", reach: "test", uncontained: false, notContained: [] } };

  test("X1a.01 tags, ranges and caps are the spec's", () => {
    assert.deepEqual(TAGS, { hello: 0x41, refused: 0x42, job: 0xc1 });
    assert.deepEqual(REUSED, { call: FROM_CHILD.call, log: FROM_CHILD.log, done: FROM_CHILD.done, result: FROM_HOST.result });
    assert.deepEqual(CAP, { hello: 32_768, refused: 64, log: 4_116, job: 67_108_864, call: 67_108_864, result: 67_108_864, done: 67_108_864 });
    for (const t of [...Object.values(FROM_CHILD), ...Object.values(FROM_HOST)]) assert.ok(t < 0x40 || (t > 0x4f && t < 0xc0) || t > 0xcf);
  });
  test("X1a.02 the log cap is cutRaw's longest line plus the fixed fields", () => {
    const e = encodeLog({ stream: "stderr", level: "error", line: cutRaw("a".repeat(4096) + "\u{1F600}").line });
    assert.ok(e.ok); assert.equal(e.bytes.length, CAP.log);
  });
  test("X1a.03 golden bytes: hello, refused, each job case", () => {
    const body = u32h(1) + strh("0.0.0") + "00" + "00" + strh("p".repeat(64)) + strh("d".repeat(64)) + u64h(1_073_741_824)
      + u32h(536_870_912) + u32h(2_097_152) + u32h(67_108_850) + "00" + strh("0.11.0") + "00" + "00" + listh([]);
    assert.equal(toHex(okBytes(encodeServerHello(HELLO))), toHex(frameBytes(0x41, 0, body)));
    assert.equal(toHex(encodeRefused("closed")), norm("06000000 42 00000000 00"));
    assert.equal(toHex(encodeRefused("bad-job")), norm("06000000 42 00000000 05"));
    // and one golden row per op case, with and without heapBytes, tree (tenant and nested set and unset) and correlationId
  });
  ```

  Further tests, each its own `test`:
  - `X1a.04` round trip: for each op case, `selectFromFront(unframe(okBytes(encodeExternalJob(j))), { k: "job" })` deep-equals `{ k: "job", job: j }` through `plain`; `selectFromServer` of the encoded `HELLO` deep-equals `{ k: "hello", hello: HELLO }`; each reason of `encodeRefused` selects back as `{ k: "refused", reason }`.
  - `X1a.05` the hello's `wire` is read alone first: a 0x41 frame whose body is `u32h(2)` followed by bytes no layout decodes gives `{ k: "wire", wire: 2 }`.
  - `X1a.06` hello limits, each `{ k: "breach", why: "malformed" }` when decoded and `{ ok: false, why: "type" }` when encoded: `runnerVersion` or `presetVersion` of 65 bytes, `notContained` of 33 items, an item of 257 bytes. At the limits (64 bytes, 64 bytes, 32 items, 256 bytes) both pass.
  - `X1a.07` ill-formed UTF-8 in every string field of the hello and the job (`runnerVersion`, `pin`, `integrityDigest`, `presetVersion`, an item of `notContained`, `source`, `tree.token`, `tree.tenant`, `correlationId`, `expectedSha256`): `{ k: "breach", why: "bad-utf8" }`.
  - `X1a.08` a job's op index out of range (4 and 255): `selectFromFront` gives `{ k: "bad-job" }`, never a breach. Bytes left after a decoded job or hello: `{ k: "breach", why: "bad-frame" }`.
  - `X1a.09` `checkJob` refuses, and `selectFromFront` answers `bad-job` for: an invoke `ms` of 0, -1, `NaN`, `Infinity` and 2,147,483,648 (2,147,483,647 and 0.5 pass); a `tree` that `parseTree` refuses (token "", tenant "ABC"); a `correlationId` of 257 bytes, of "", with a space, with 0x7f, with "é" (a job's id is 1 to 256 characters of 0x21 to 0x7e); the same `ms` rule on wasm-invoke.
  - `X1a.10` per-half selection: `selectFromServer` gives `{ k: "breach", why: "bad-frame-type" }` for tags 0x01, 0x02, 0x81, 0x82, 0xc1, 0x20, 0xa0 and 0x43; `selectFromFront` gives it for 0x81, 0xa0, 0xa1, 0xa2, 0xa3, 0x03 and 0x41 under both expects, and for 0x82 under `{ k: "job" }`; a 0xc1 job on the child's channel, `decodeFromHost(f, { k: "first" })`, is a breach.
  - `X1a.11` a result frame of 65,537 list items under `{ k: "result", … }` is a breach, and 65,536 items decode.
  - `X1a.12` pinned facts: each pinned field changed alone (`wire`, `runnerVersion`, `transport`, `pin`, `integrityDigest`, `memoryLimitBytes`, `maxMemoryBytes`, `maxComponentBytes`, `maxOutputBytes`, `containment.preset`, `containment.reach`, `containment.uncontained`) gives `differingFields(pinnedOf(HELLO), changed)` equal to `[name]`; `presetVersion` or `notContained` changed alone gives `[]`; two changed give both names in the order above.
  - `X1a.13` `printableAscii("a\u{0}b\u{1F600}c ~")` is `"a?b?c ~"`: one `?` per code point outside 0x20 to 0x7e.
  - `X1a.14` the golden digest: `sha256Hex(canonicalJson([WIRE_SHAPE, WIT_ARG_TYPES, WIT_RESULT_TYPES, WIT_TYPES]))` equals `GOLDEN[WIRE]`. The test defines `canonicalJson` (object keys sorted at every level, arrays kept in order) and `const GOLDEN: Record<number, string> = { 1: "" }`; the empty string makes it fail first, and Step 3 pins the value.
  - `X1a.15` a fake pool object typed `ForwardingPool` type-checks (the test body asserts its `containment.preset`).

- [ ] Step 2 (test-engineer): Run `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/external-wire.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/external/wire.ts`.

- [ ] Step 3 (ts-engineer): Implement `src/external/wire.ts` and `src/external/pool.ts` to the Interfaces above. Each encoder sums the field sizes and checks the frame's `CAP` before it allocates, as `frames.ts`'s `build` does. `selectFromServer` passes only 0x03, 0x04 and 0x05 to `decodeFromChild` (its `over-cap` becomes `{ k: "breach", why: "over-cap" }`) and only 0x41 and 0x42 to its own decoders. `selectFromFront` passes only 0xc1 to the job decoder and only 0x82 to `decodeFromHost` with `{ maxItems: MAX_LIST_ITEMS }`. The job decoder reads the shared fields, then the op's index byte itself, so an index of 4 or more is `bad-job`. Records come out with a null prototype, as `frames.ts` builds them. Run X1a.14 once, paste the printed digest into `GOLDEN[1]`, and say so in the commit body.

- [ ] Step 4 (ts-engineer): Run the file. Expected: PASS, 15 tests. Then root `pnpm -r typecheck` and `pnpm lint`. Expected: exit 0.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/external/wire.ts packages/runner/src/external/pool.ts packages/runner/test/external-wire.test.ts`. Subject: `feat(runner): the external wire's records and codecs (ADR 0042 X1a)`.

- [ ] Step 6 (code-reviewer): Review against ADR 0042 section 2 and the Test matrix's Wire rows. Re-run the X1a.14 expression and check that its input is the reviewed shape, that no decoder throws on any input, and that `pool.ts` holds types only.

---

### Task 3: X1b, the reader's per-tag cap and the message stream

Files:

- Modify: `packages/runner/src/process/reader.ts` (the `createFrameReader` options, the header check in `feed`, `ReadResult`)
- Create: `packages/runner/src/external/stream.ts`
- Test: `packages/runner/test/process-reader.test.ts` (new cases at the end), `packages/runner/test/external-stream.test.ts`, `packages/runner/test/external-fuzz.test.ts`

Interfaces:

- Consumes: Task 2's `TAGS`, `REUSED`, `CAP`, `selectFromServer`, `selectFromFront` and encoders; `test/process-helpers.ts` (`prng`, `splitRandom`, `genValue`, `genBytes`, `genString`, `cat`).
- Produces:

  ```ts
  // src/process/reader.ts
  export type ReadResult = { k: "frame"; frame: RawFrame } | { k: "more" } | { k: "over-cap"; declared: number; type?: number } | { k: "breach"; why: "bad-frame" };
  export function createFrameReader(l?: { maxFrameBytes?: number; capOf?: (type: number) => number }): FrameReader;
  // src/external/stream.ts
  export const MAX_MESSAGE_BYTES = 1_048_576;
  export type MessageBreach = "text-message" | "message-too-large" | "not-binary";
  export function messageBytes(data: unknown): { k: "bytes"; bytes: Uint8Array } | { k: "breach"; why: MessageBreach };
  export function cutMessages(bytes: Uint8Array): Uint8Array[];
  export type Phase = "front-hello" | "front-call" | "server-job" | "server-result";
  export function capFor(phase: Phase): (type: number) => number;
  export type StreamRead = { k: "frame"; frame: RawFrame } | { k: "more" } | { k: "breach"; why: "over-cap" | "bad-frame-type" | "bad-frame"; type?: number };
  export type StreamReader = { push(bytes: Uint8Array): void; next(): StreamRead; end(): StreamRead; setPhase(p: Phase): void; close(): void; readonly allocated: number };
  export function createStreamReader(phase: Phase): StreamReader;
  ```

  Phase caps (whole frame, bytes; every other tag 0): front-hello 0x41 32,768 and 0x42 64; front-call 0x03 67,108,864, 0x04 4,116, 0x05 67,108,864, 0x42 64; server-job 0xc1 67,108,864; server-result 0x82 67,108,864.

- [ ] Step 1 (test-engineer): Write the failing tests.
  In `process-reader.test.ts`:
  - `X1b.01 capOf is checked at the header, before any body byte`: with `capOf: (t) => (t === 0x41 ? 32_768 : 0)`, a 0x41 frame of exactly 32,768 bytes is `{ k: "frame" }`; one declaring 32,769 returns `{ k: "over-cap", declared: 32_765, type: 0x41 }` from `next()` right after its 9 header bytes are pushed; a header declaring 67,108,864 bytes with type 0x41 does the same after 9 bytes; a frame of any tag `capOf` gives 0 is `over-cap` with its type, an empty body included.
  - `X1b.02` `capOf` is called once per frame with the frame's type byte; without `capOf` every existing case passes unchanged.
    In `external-stream.test.ts`:
  - `X1b.03 messageBytes`: an `ArrayBuffer` of 0, 1 and 1,048,576 bytes gives `bytes` equal to its content; 1,048,577 bytes gives `message-too-large`; `"x"` gives `text-message`.
  - `X1b.04` (Review focus 4) `messageBytes` of a `Blob`, a `Uint8Array`, a `DataView`, `null`, `undefined`, `42`, a plain object, a `Proxy` whose every trap throws and a revoked `Proxy` each give `{ k: "breach", why: "not-binary" }` and never throw.
  - `X1b.05 cutMessages`: 2,621,440 bytes give three views of 1,048,576, 1,048,576 and 524,288 bytes whose concatenation equals the input; 1,048,576 bytes give one; 0 bytes give `[]`.
  - `X1b.06` phases: in `front-hello` a 0x03 frame is `{ k: "breach", why: "bad-frame-type", type: 3 }` and a refused of 65 bytes is `over-cap`; in `front-call` tags 0x01, 0x02, 0x41 (a second hello), 0x81, 0x82, 0xc1, 0x20 and 0xa0 are `bad-frame-type` and a log frame of 4,117 bytes is `over-cap`; in `server-job` only 0xc1 passes; in `server-result` only 0x82 passes, and 0x81, 0xa0, 0xa1, 0xa2 and 0xa3 are `bad-frame-type`.
  - `X1b.07` every frame at its cap passes and one byte over is `over-cap`, for each phase and tag in the table (the 64 MiB frames are built once and reused; the body is filler, since the reader does not decode).
  - `X1b.08` the hello that declares 64 MiB: in `front-hello`, one pushed message of 1,048,576 bytes whose first 9 bytes are that header gives `over-cap` from `next()`, and `allocated` is then 0.
  - `X1b.09` every byte offset: the sequence hello, log, call, done (from Task 2's encoders) cut at every offset from 1 to its length minus 1, pushed in two parts, with `setPhase("front-call")` called when the hello comes out, gives the same four frames; the same holds for job then two results on the server phases; several frames in one push come out one per `next()`.
    In `external-fuzz.test.ts`, modelled on `process-fuzz.test.ts`, seeds 1 to 8, 500 cases a seed a direction, inputs at most 64 KiB, test timeout 60 s:
  - `X1b.10` server to front: random valid frames of 0x41, 0x42, 0x03, 0x04 and 0x05 built from Task 2's field types with `genValue`, each mutated (a flipped byte, a cut, an appended byte) or left whole, joined, split with `splitRandom` into messages, pushed through `createStreamReader("front-hello")` and `selectFromServer`: nothing throws, every result's `k` is one the types name, and every unmutated frame decodes to the value it was built from.
  - `X1b.11` front to server, the same with 0xc1 and 0x82 through `server-job`, `server-result` and `selectFromFront`.

- [ ] Step 2 (test-engineer): Run the three files. Expected: FAIL; `process-reader.test.ts` fails X1b.01 (no `type` on `over-cap`), the others with `ERR_MODULE_NOT_FOUND` for `src/external/stream.ts`.

- [ ] Step 3 (ts-engineer): In `reader.ts`, when the ninth header byte is in and `capOf` is set, compare `length + 4` with `capOf(type)` and stop with `{ k: "over-cap", declared: length, type }` before any body buffer is made; the length-only check at the fourth byte stays. Write `stream.ts`: `messageBytes` wraps every read in `try`, takes an `ArrayBuffer` only (`data instanceof ArrayBuffer`) and copies it; `createStreamReader` holds the phase in a variable its `capOf` reads, and maps `over-cap` to `bad-frame-type` when the phase's cap for that tag is 0, else to `over-cap`.

- [ ] Step 4 (ts-engineer): Run the three files (expected: PASS), `pnpm exec node --test test/process-channel.test.ts test/process-fuzz.test.ts` (expected: PASS unchanged), then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/process/reader.ts packages/runner/src/external/stream.ts packages/runner/test/process-reader.test.ts packages/runner/test/external-stream.test.ts packages/runner/test/external-fuzz.test.ts`. Subject: `feat(runner): per-tag frame caps and the external message stream (ADR 0042 X1b)`.

- [ ] Step 6 (code-reviewer): Review: the cap check reads no body byte; the process channel passes no `capOf` and its behaviour is unchanged; the fuzz is seeded and bounded.

---

### Task 4: X1c, `integrityDigest` and `runnerVersion`

Files:

- Modify: `packages/runner/src/workerd/digest.ts` (add the integrity serializer), `packages/runner/scripts/child-bundle.ts` (`withChildFields`, `LINES`, `writeChildren`, `childrenCurrent`), `packages/runner/scripts/transpile.ts` (the `integrity.d.ts` text), `packages/runner/src/node/process/child.ts` (the hello in `main`), `packages/runner/src/node/process/host.ts` (`readHostFacts`'s `integrity`)
- Modify tests: `test/process-start.test.ts` (6a.C16's list), `test/process-spawn.test.ts` (6a.C17's `integrity`), `test/ensure-gen.test.ts` and every fixture that copies `scripts/` to run the generator (find them with `rg -l 'join\(PKG, "scripts"\)' test`; each gains a copy of `package.json`)
- Create: `packages/runner/test/external-integrity.test.ts`
- Docs (docs-keeper): `docs/decisions/0002-*.md`, `docs/decisions/0024-process-executor.md`

Interfaces:

- Consumes: `sha256Hex` in `src/workerd/digest.ts`; `encodeStartError`, `encodeHello` and `decodeFromChild` in `process/frames.ts`.
- Produces:

  ```ts
  // src/workerd/digest.ts
  export const INTEGRITY_EXPORTS: readonly string[]; // the 18 names below, in this order
  export function integrityText(ns: Readonly<Record<string, unknown>>): string;
  export const integrityDigestOf: (ns: Readonly<Record<string, unknown>>) => Promise<string>; // sha256Hex(integrityText(ns))
  // gen/integrity.js gains:  export const integrityDigest = "<64 hex>";   (and the .d.ts:  export const integrityDigest: string;)
  // gen/version.js:          export const runnerVersion = "<package.json version>";   (and gen/version.d.ts)
  ```

  `INTEGRITY_EXPORTS` is `component, glue, jco, default, wasmCompiler, wasmRunner, wasmCompilerGlue, wasmRunnerGlue, jspiRunner, jspiRunnerGlue, wasmRunnerJspi, wasmRunnerJspiGlue, pin, generator, jsChild, wrChild, ccChild, childBuild`. `integrityText` is `JSON.stringify(["restact-js/integrity-digest/v1", ...INTEGRITY_EXPORTS.map((n) => [n, enc(ns[n])])])`, where a string is `["s", v]` and a map of strings is `["m", entries sorted by key]`. It throws a `TypeError` naming the export when the namespace, `integrityDigest` left aside, holds a name outside the list, lacks one, or holds a value of another shape. The tags and JSON's string encoding make it injective (R10).

- [ ] Step 1 (test-engineer): Write the failing tests in `test/external-integrity.test.ts`, with `import * as gen from "../gen/integrity.js"` and `import { runnerVersion } from "../gen/version.js"`:
  - `X1c.01` `gen.integrityDigest === await integrityDigestOf(gen)`, and it matches `/^[0-9a-f]{64}$/`.
  - `X1c.02` injective: with `base` a plain copy of `gen`, `{ ...base, glue: "ab", jco: "c" }` and `{ ...base, glue: "a", jco: "bc" }` give different texts and digests; so do `default: { a: "bc" }` and `default: { ab: "c" }`, and `glue: "x"` against `glue: { x: "" }` (any export may be a string or a map; the tag tells them apart).
  - `X1c.03` a map's key order does not change the text.
  - `X1c.04` `integrityText({ ...base, integrityDigest: "z" }) === integrityText(base)`.
  - `X1c.05` an extra export `x`, a missing `pin`, and `jco: 1` each throw a `TypeError` whose message names the export.
  - `X1c.06` `INTEGRITY_EXPORTS` deep-equals the 18 names above, and `Object.keys(gen).filter((k) => k !== "integrityDigest").sort()` equals them sorted.
  - `X1c.07` `integrityText(base).startsWith('["restact-js/integrity-digest/v1",')`.
  - `X1c.08` the child refuses a stale digest: copy 6a.C16's closure files and `gen/integrity.js` into a `mkdtemp` tree, change `component`'s value in the copy, spawn `process.execPath` on the copy's `src/node/process/child.ts` with `--restact-id=` and 32 hex digits and `--restact-fds=`, stdio piped, killed in `t.after` and after 10 s; the first frame on stdout decodes to `{ k: "start-error", reason: "integrity" }` (bytes `06000000 02 00000000 00`).
  - `X1c.09` the unchanged copy's first frame is a hello whose `integrity` equals `gen.integrityDigest`.
  - `X1c.10` `runnerVersion` equals `package.json`'s `version` (`"0.0.0"` in a checkout).
    In `test/ensure-gen.test.ts` (its `fixture` copies `package.json` now):
  - `X1c.11` a `gen/version.js` holding `"9.9.9"` is rewritten to the fixture's version, and `sentinel.txt` stays (no jco rebuild).
  - `X1c.12` an `integrity.js` whose `integrityDigest` line was changed is rewritten to the recomputed value, and `sentinel.txt` stays.
  - `X1c.13` a fixture `package.json` with `"version": "1.2.3"` gives `runnerVersion` `"1.2.3"`; one with a 65-byte version makes ensure-gen exit non-zero with a message naming `package.json`'s `version`.
    Update `6a.C16`'s expected list to add `src/workerd/digest.ts` after `src/wit.ts`, and `6a.C17` to assert `f.integrity === gen.integrityDigest`.

- [ ] Step 2 (test-engineer): Run `pnpm exec node scripts/ensure-gen.ts && pnpm exec node --test test/external-integrity.test.ts test/ensure-gen.test.ts test/process-start.test.ts`. Expected: FAIL; `integrityDigestOf` is not exported, `gen/version.js` is missing, 6a.C16 lacks the new file.

- [ ] Step 3 (ts-engineer): Implement.
  - `digest.ts`: the three exports above.
  - `child-bundle.ts`: `LINES` also strips `integrityDigest`; `withChildFields` appends the child fields, imports the resulting text through a `data:` URL as `readIntegrity` does, and appends `export const integrityDigest = "<integrityDigestOf of it>";` last. `writeChildren` also writes `gen/version.js` and `gen/version.d.ts` from `join(pkg, "package.json")`'s `version`, refused unless it is 1 to 64 bytes of 0x21 to 0x7e; `childrenCurrent` also compares both files, so ensure-gen's existing `--child` path rewrites them.
  - `transpile.ts`: the `integrity.d.ts` text gains `export const integrityDigest: string;`.
  - `child.ts`: `import * as gen from "../../../gen/integrity.js"` and `integrityDigestOf`; in `main`, after the descriptors close, when `await integrityDigestOf(gen)` differs from `gen.integrityDigest` it writes `encodeStartError("integrity")` and exits as the existing start-error path does; else its hello carries `integrity: gen.integrityDigest`.
  - `host.ts`: `integrity` is `gen.integrityDigest` (the host's own recomputation is the server's `gen-hash`, Task 13).

- [ ] Step 4 (ts-engineer): Run the Step 2 files (expected: PASS), then `pnpm test` (expected: exit 0; the full run catches a generator fixture that lacks `package.json`), then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (docs-keeper): ADR 0002 gains a dated line (2026-12-14) that `gen/integrity.js` exports `integrityDigest`, written by the generator and recomputed at load (ADR 0042 R10), and that `gen/version.js` carries `runnerVersion`. ADR 0024 carries R6's amendment on `integrityDigest` in the child's hello, and its note of the child's import closure lists `src/workerd/digest.ts`; add either if X0 did not.

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/workerd/digest.ts packages/runner/scripts/child-bundle.ts packages/runner/scripts/transpile.ts packages/runner/src/node/process/child.ts packages/runner/src/node/process/host.ts` plus each changed file that `git status --short packages/runner/test docs/decisions` lists, named one by one. Subject: `feat(runner): integrityDigest and runnerVersion from the generator (ADR 0042 X1c)`.

- [ ] Step 7 (code-reviewer): Review against R10: the serialization is injective, the child refuses before its hello, no `node:` import reaches `digest.ts`, and `runnerVersion` lives outside `integrity.js` so `pin` and `integrityDigest` stay equal across releases with identical runner bytes.

---

### Task 5: X2a, the frame host extracted from the Dynamic Workers bridge

Files:

- Create: `packages/runner/src/frameHost.ts`
- Modify: `packages/runner/src/workerd/bridge.ts` (`createFrameBridge` becomes a wrapper; its exported types and signatures stay)
- Test: `packages/runner/test/frame-host.test.ts`; `test/workerd-bridge.test.ts` and every `test/workerd-*.test.ts` stay byte-for-byte unchanged

Interfaces:

- Consumes: `dispatch.ts` (`createDispatch`, `Breach`, `Reply`, `Expect`, `WORKER_FAILED`); `call.ts` (`aborted`, `failed`, `isRefusal`, `isU8`); `wasmFrame.ts` (`decodeEnvelope`); `workerd/digest.ts` (`sha256Hex`); `stubs.ts` (`LogEntry`); `runner.ts` (`Outcome`).
- Produces, in `src/frameHost.ts`:

  ```ts
  export type FrameKind = "js" | "wr" | "cc";
  export type HostBreachEvent = { kind: "protocol-breach"; slot: null; correlationId: string | null; classification: string; security: true };
  export type FrameHostOptions = {
    kind: FrameKind;
    validate?: boolean;            // a js validate frame: succeeds with no value
    expect: Expect;                // "bytes" for the Dynamic Workers bridge; the op's expect for the external front
    imports?: Record<string, Record<string, unknown> | undefined>;
    onLog?: (e: LogEntry) => unknown;
    deadlineAt: number;
    now: () => number;
    emit: (e: HostBreachEvent) => void;
    correlationId?: string;
    onSettle?: () => void;         // runs once, on settle by any route
  };
  export type FrameHost = {
    readonly outcome: Promise<Outcome<unknown>>;
    readonly settled: boolean;
    readonly ran: boolean;         // a call, a log line or a poll was accepted
    readonly served: boolean;      // an import closure was invoked
    readonly pending: boolean;     // an import is outstanding
    allowed(op: "call" | "log" | "poll"): boolean;
    call(id: number, iface: unknown, fn: unknown, args: unknown): Promise<Reply>;
    log(line: unknown): void;
    markRan(): void;
    breach(why: string): void;     // emits once and settles host-error
    settle(out: Outcome<unknown>): void;
    expire(): void;                // settle(aborted())
    deriveDone(claim: unknown): Promise<Outcome<unknown> | Breach>;
    finishWith(r: Outcome<unknown> | Breach): void; // dropped when settled; a Breach becomes breach(r)
  };
  export function createFrameHost(o: FrameHostOptions): FrameHost;
  ```

  `bridge.ts` keeps `BridgeOptions`, `FrameBridge` and `createFrameBridge` as they are on `main` (`refuse(message, retryAfterMs?)` included), re-exports `FrameKind`, and keeps `BridgeEvent` as an alias of `HostBreachEvent`. It keeps only what is RPC-specific: its own `nextId`, `poll` (with `pollK`, `lastPoll`, `sentAt`), `sealed`, the `FrameTarget` class, `markSent`, `refuse`, and the RunResult reading (`kind: "error"` mapped as now; `kind: "result"` handed to `host.deriveDone(value)`).

- [ ] Step 1 (test-engineer): Write the failing tests in `test/frame-host.test.ts`, with `FakeClock` from `test/scheduler-helpers.ts` and a recorded `emit`:
  - `X2a.01` ids come from the caller: `call(1, "object", "get", [...])` then `call(3, ...)` breaches with classification `wrong-id` and settles `host-error` with message `WORKER_FAILED`.
  - `X2a.02` own properties only: an `imports.object` whose `get` is inherited from its prototype answers `{ k: "unsupported" }`, `served` stays false, and a later `deriveDone` of the `unsupported-feature` error the dispatch module hands for that pair keeps `minted: true`.
  - `X2a.03` `compose.invoke` receives `{ remainingMs: deadlineAt - now() }` as its third argument, from the injected clock.
  - `X2a.04` `expect: "envelope"`: a claim `{ ok: true, value: { artifactSha256, imports, functions, artifact } }` whose hash is `sha256Hex(artifact)` derives that value with a fresh `artifact` copy; a wrong hash derives `"bad-outcome"`. `expect: "bytes"` with `kind: "cc"` decodes the envelope bytes and checks the same hash.
  - `X2a.05` `served` turns true only once a closure runs; `ran` turns true on an accepted call or log; `pending` is true between a call and its reply.
  - `X2a.06` after `settle`, `call` answers `{ k: "host" }` without running a closure, `log` reaches no `onLog`, `finishWith` changes nothing, and `onSettle` ran once.
  - `X2a.07` an `onLog` that throws: the next `deriveDone` of an ok claim is `host-error` with message `"onLog failed in the host"`.
  - `X2a.08` `allowed`: js takes call, log and poll; wr call and log; cc none.

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/frame-host.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/frameHost.ts`.

- [ ] Step 3 (ts-engineer): Move the transport-neutral body of `createFrameBridge` into `createFrameHost` without changing its behaviour: settle once (a pending import answered `host` at once), the breach emit, `allowed`, the own-property `serve` with `remainingMs` for `compose`, `call` over `d.accept({ t: "bridge", id, iface, fn, args }, true)` and `d.replied`, `log` with the `logFailed` fail-closed rule, and `derive`'s done path (`d.accept({ t: "done", outcome, stray: false }, true)`, the `logFailed` check, the js validate value, the cc hash for both envelope forms). `createDispatch().begin(o.expect)`. Rewrite `createFrameBridge` over it.

- [ ] Step 4 (ts-engineer): Run `test/frame-host.test.ts` and every Dynamic Workers file: `pnpm exec node --test test/frame-host.test.ts test/workerd-*.test.ts`. Expected: PASS. Then `git diff --stat origin/main -- packages/runner/test/workerd-*.test.ts packages/runner/test/workerd-*-helpers.ts`. Expected: empty. Then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): File the follow-up issue X2 names, after checking none exists (`gh issue list -R restact/restact-js --search "own property import lookup scheduler" --state open`):

  ```bash
  gh issue create -R restact/restact-js --title "runner: the scheduler's import lookup reads inherited functions; take the own-property rule" --body-file - <<'EOF'
  The thread pool's bridge in packages/runner/src/scheduler.ts looks an import up with job.imports?.[m.iface] and then target?.[m.fn], so a function an imports object inherits from its prototype is served to the child. The workerd fronts (src/frameHost.ts, ADR 0042 X2a) take the stricter rule: an own data property only, else the reply is unsupported and its pair counts as handed. This asks the scheduler to take the same rule, with a test that an inherited function answers unsupported.

  Found while planning ADR 0042 X2. Refs https://github.com/restact/restact-js/issues/319

  Posted by Claude (AI assistant) on behalf of Nathan Byrd
  EOF
  ```

  Link it from https://github.com/restact/restact-js/issues/1 with a comment naming its URL.

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/frameHost.ts packages/runner/src/workerd/bridge.ts packages/runner/test/frame-host.test.ts`. Subject: `refactor(runner): extract the frame host from the Dynamic Workers bridge (ADR 0042 X2a)`; the body names the follow-up issue's URL.

- [ ] Step 7 (code-reviewer): Review: a pure move with no behaviour change for the Dynamic Workers front (the unchanged tests prove it); no `node:` or `cloudflare:` import in `frameHost.ts`; the issue is filed and linked.

---

### Task 6: X2b, the carrier

Files:

- Create: `packages/runner/src/external/carrier.ts`, `packages/runner/test/external-helpers.ts` (the fake socket and the fake binding; Task 7 adds the scripted server)
- Test: `packages/runner/test/external-carrier.test.ts`

Interfaces:

- Consumes: Task 3's `messageBytes`, `cutMessages`, `MessageBreach`.
- Produces, in `src/external/carrier.ts`:

  ```ts
  export const UPGRADE_URL = "http://restact-executor/restact-executor";
  export const BOUND_MS = 5_000;
  export type CallClock = { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void };
  export type UpgradeInit = { headers: { Upgrade: "websocket" }; redirect: "manual"; signal: AbortSignal };
  export type Upgrade = (init: UpgradeInit) => unknown; // may throw, may return anything
  export function bindingUpgrade(binding: { fetch: (url: string, init: UpgradeInit) => unknown }): Upgrade;
  export type SocketLike = { accept(): void; binaryType: string; send(data: Uint8Array): void; close(code?: number, reason?: string): void; addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void };
  export type UpgradeResult =
    | { k: "socket"; socket: SocketLike }       // accepted, binaryType "arraybuffer"
    | { k: "server-full" }                        // 503
    | { k: "failed"; why: "rejected" | "bound" | "status" | "no-socket" | "extension"; status?: number; message?: string; reference?: string }
    | { k: "deadline" };                          // the call's own deadline came before an answer
  export function upgrade(open: Upgrade, o: { deadlineAt: number; signal?: AbortSignal; clock: CallClock }): Promise<UpgradeResult>; // never rejects
  export type CarrierEvent = { k: "bytes"; bytes: Uint8Array } | { k: "breach"; why: MessageBreach } | { k: "end" };
  export type Carrier = { send(bytes: Uint8Array): boolean; close(): void; readonly closed: boolean };
  export function wireSocket(socket: SocketLike, on: (e: CarrierEvent) => void): Carrier;
  ```

  Rules: the bound is `min(BOUND_MS, deadlineAt - now)` through one `AbortController` whose signal goes to `open` and which the call's `signal` aborts too; success is `status === 101` with a `webSocket` and empty `Sec-WebSocket-Extensions` and `Sec-WebSocket-Protocol` response headers, never a matched text; the reference id is `/reference = ([0-9A-Za-z]{1,64})/` on the rejection's message, for diagnostics only; `message` is cut to 256 bytes; a socket that arrives after `upgrade` has returned is accepted and closed with code 1000. `wireSocket` sends each message cut by `cutMessages`, returns false when `send` throws, closes once with code 1000, and after `close()` or after its `end` delivers nothing more.

- [ ] Step 1 (test-engineer): Write `test/external-helpers.ts` (`FakeSocket`: `accept`, `binaryType`, `send` recorded, `close` recorded with its code, message and close events delivered on later turns as workerd does, `send` after close throws; `fakeBinding(answer)` recording every `fetch(url, init)`) and the failing tests in `test/external-carrier.test.ts`, with `FakeClock`:
  - `X2b.01` the binding is called once with `UPGRADE_URL` and an init whose own keys are exactly `headers`, `redirect` and `signal`, with `headers` deep-equal to `{ Upgrade: "websocket" }`, `redirect: "manual"` and an `AbortSignal`.
  - `X2b.02` 101 with a `webSocket` gives `{ k: "socket" }`, `accept` called once and `binaryType === "arraybuffer"`.
  - `X2b.03` 101 without `webSocket` is `failed` `no-socket`; 101 with `Sec-WebSocket-Extensions: permessage-deflate` or `Sec-WebSocket-Protocol: x` is `failed` `extension`.
  - `X2b.04` 302, 301 and 404 are `failed` `status` with that status, and the binding was called once (no redirect followed); 503 is `{ k: "server-full" }`.
  - `X2b.05` a rejection with `new Error("Network connection lost.")` is `failed` `rejected` with that message; one whose message ends `"; reference = 0123abcd"` carries `reference: "0123abcd"`; a 600-byte message is cut to 256 bytes.
  - `X2b.06` an upgrade that never answers, deadline 60 s away: after `clock.advance(5000)` the result is `failed` `bound` and the signal given to the binding is aborted.
  - `X2b.07` deadline 2 s away: after `advance(2000)` the result is `{ k: "deadline" }`; the call's own `signal` aborted at 100 ms gives `deadline` then too.
  - `X2b.08` a 101 that arrives after X2b.06's result: its socket is accepted and closed with code 1000.
  - `X2b.09` `wireSocket`: three messages arrive as three `bytes` events in order; a text message gives `breach` `text-message`; a close gives one `end`; nothing after `close()`.
  - `X2b.10` `send` of 2,621,440 bytes makes three socket sends of 1,048,576, 1,048,576 and 524,288 bytes; `send` on a socket whose `send` throws returns false.
  - `X2b.11` `close()` twice closes the socket once, with code 1000.
  - `X2b.12` (Review focus 3) each of these resolves `failed` and never rejects: a binding whose `fetch` throws synchronously; one resolving `42`, `null`, `{}`; one resolving an object whose `status` getter throws; a 101 whose `webSocket.accept()` throws; a 101 whose `binaryType` setter throws.

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/external-carrier.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/external/carrier.ts`.

- [ ] Step 3 (ts-engineer): Implement `carrier.ts` to the Interfaces. Every read of the response (`status`, `webSocket`, `headers.get`) and every socket call sits in `try`; a throw there is `failed`.

- [ ] Step 4 (ts-engineer): Run the file (expected: PASS, 12 tests), root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/external/carrier.ts packages/runner/test/external-helpers.ts packages/runner/test/external-carrier.test.ts`. Subject: `feat(runner): the external front's WebSocket carrier (ADR 0042 X2b)`.

- [ ] Step 6 (code-reviewer): Review against section 3 step 3, section 6 check 1 and section 2's message rules: no header beyond `Upgrade`, no redirect followed, no promise that rejects, every socket closed on every path.

---

### Task 7: X2c, one call over the external wire

Files:

- Create: `packages/runner/src/external/texts.ts`, `packages/runner/src/external/call.ts`
- Modify: `packages/runner/test/external-helpers.ts` (the scripted server)
- Test: `packages/runner/test/external-call.test.ts`

Interfaces:

- Consumes: Task 2 (`ExecutorHello`, `PinnedFacts`, `ExternalJob`, `JobOp`, `RefusedReason`, `FromServer`, `selectFromServer`, `encodeExternalJob`, `differingFields`, `printableAscii`, `MAX_JOB_MS`), Task 3 (`createStreamReader`), Task 5 (`createFrameHost`), Task 6 (`upgrade`, `wireSocket`, `Upgrade`, `CallClock`); `events.ts` (`PendingEvent`); `process/frames.ts` (`encodeResult`); `call.ts` (`aborted`, `failed`); `dispatch.ts` (`WORKER_FAILED`); `stubs.ts` (`escapeAndCut`).
- Produces, in `src/external/texts.ts` (exact copy; the operator and bad-job fixes are the ADR's words, section 8):

  ```ts
  export const CONNECT_FAILED = "the executor server did not answer the connection, and nothing ran";
  export const SERVER_FULL = "the executor server is at its maxConnections, and nothing ran";
  export const BAD_HELLO = "the executor server sent a malformed hello, and nothing ran";
  export const BACKING_OFF = "the executor server could not be reached; the front waits before it connects again, and nothing ran";
  export const CLOSED = "the external executor driver is closed, and nothing ran";
  export const SERVER_CHANGED = "operator: the executor server's pinned facts changed since this front started, and nothing ran";
  export const SERVER_CHANGED_FIX = "restart the front, start the server with its former options, or rebuild the Worker bundle";
  export const OPERATOR_FIX = "the executor server's pool needs its operator (every slot lost, or a helper that cannot start): read the server's log, then restart the executor server";
  export const BAD_JOB_FIX = "the server rejected the job this front built: check that both halves run one @restact/runner version, then report it";
  export const REFUSED_TEXT: Readonly<Record<RefusedReason, string>> = {
    closed: "the executor server is closing, and nothing ran",
    "queue-full": "the executor server's pool queue is full, and nothing ran",
    backoff: "the executor server's pool is backing off after failed starts, and nothing ran",
    "child-start-failed": "the executor server's pool could not start a child, and nothing ran",
    operator: "operator: " + OPERATOR_FIX,
    "bad-job": "operator: the executor server rejected the job this front built, and nothing ran",
  };
  ```

  In `src/external/call.ts`:

  ```ts
  export const TIMEOUT_GRACE_MS = 1;
  export type ConnectBackoff = {
    admit(): { k: "blocked"; retryAfterMs: number } | { k: "go"; token: number };
    failed(token: number): number;   // the retryAfterMs the failed call reports
    connected(token: number): void;
  };
  export type ConnEvent = { k: "frame"; frame: FromServer } | { k: "breach"; why: string } | { k: "end" };
  export type Connection = { next(): Promise<ConnEvent>; send(bytes: Uint8Array): boolean; close(): void };
  export type HelloRead =
    | { k: "hello"; hello: ExecutorHello; conn: Connection }
    | { k: "wire"; wire: number }
    | { k: "server-full" }
    | { k: "connect-failed"; classification: "unreachable" | "upgrade" | "hello"; why?: "rejected" | "bound" | "status" | "no-socket" | "extension"; status?: number; message?: string; reference?: string }
    | { k: "bad-hello"; why: "malformed" | "over its cap" | "another frame first" }
    | { k: "refused"; reason: RefusedReason }
    | { k: "deadline" };
  export function openAndReadHello(open: Upgrade, o: { deadlineAt: number; signal?: AbortSignal; clock: CallClock }): Promise<HelloRead>;
  export type CallOp =
    | { k: "invoke"; source: string; input: Uint8Array }
    | { k: "validate"; source: string }
    | { k: "compile"; component: Uint8Array; recompile: boolean }
    | { k: "wasm-invoke"; artifact: Uint8Array; expectedSha256: string; fuel: number; memoryBytes: number; input: Uint8Array };
  export type CallSpec = {
    op: CallOp; limitMs: number; http: boolean; heapBytes?: number; tree?: Tree; correlationId?: string;
    imports?: Record<string, Record<string, unknown> | undefined>; onLog?: (e: LogEntry) => unknown; signal?: AbortSignal;
  };
  export type CallContext = { open: Upgrade; clock: CallClock; pinned: PinnedFacts; emit: (e: PendingEvent) => void; backoff: ConnectBackoff };
  export function runCall(spec: CallSpec, ctx: CallContext): Promise<Outcome<unknown>>; // never rejects
  ```

  `openAndReadHello` is Task 9's handshake too. A carrier `failed` of `rejected` or `bound` is `connect-failed` `unreachable`; `status`, `no-socket` and `extension` are `connect-failed` `upgrade` (the carrier's `why`, `status`, `message` and `reference` ride along); no hello within the bound, or a close before it, is `connect-failed` `hello`; a reader `over-cap` is `bad-hello` `over its cap`, a `bad-frame-type` (a log, call or done frame first) `another frame first`, and a decode breach `malformed`. It closes its socket on every result but `hello`, reads the hello within `min(5000, deadlineAt - now)` after the upgrade, and switches its reader to `front-call` once the hello is out. Op to frame: invoke is kind `js` with expect `bytes`; validate `js` with `validate: true` and expect `none`; compile `cc` with `envelope`; wasm-invoke `wr` with `bytes`. The job's `log` is `onLog !== undefined`.

- [ ] Step 1 (test-engineer): Add `scriptedServer(script)` to `test/external-helpers.ts`. It implements `Upgrade` over `FakeSocket`s; per connection it answers the upgrade as scripted (101, 503, 404, 302, never, reject), sends the hello (by default `HELLO` with the front's pinned values; or none, or given bytes), decodes the front's frames with `createStreamReader` and `selectFromFront`, records each job in `jobs`, and answers a job in the pool interface's types: it calls the script's `ForwardingPool` method for the op with a `forwarding` whose `forward` sends a call frame (ids 1, 2, 3) and awaits its result frame and whose `rawLog` sends a log frame, then sends `done` (an `unavailable` outcome with a `reason` becomes that `refused`) and closes with code 1000. A script may also send raw bytes, a text message, a `Blob`, or close at any point. It counts `openCount` and has `settled()`, which resolves once every close event it is owed has run. Then write the failing tests in `test/external-call.test.ts` with `FakeClock`, a recorded `emit`, a recording fake `ConnectBackoff` (`admit` returns `go` unless told to block, `failed` returns 1000), and an `afterEach` that awaits `server.settled()` and asserts `openCount === 0` (`X2c.46` for every test). Each row names the script, the outcome, the event, and the backoff calls:
  | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Server does                                                                             | Outcome                                                                             | Event                                                                                                                                                       | Backoff              |
  | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
  | `X2c.01`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | (backoff blocks with 700)                                                               | `unavailable` `BACKING_OFF`, `retryAfterMs: 700`, no upgrade made                   | none                                                                                                                                                        | admit only           |
  | `X2c.02`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | upgrade rejects                                                                         | `unavailable` `CONNECT_FAILED`, `retryAfterMs: 1000`                                | `start-failed` `unreachable`                                                                                                                                | `failed(token)` once |
  | `X2c.03`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 404; 302; 101 without `webSocket`; 101 naming an extension                              | as X2c.02                                                                           | `start-failed` `upgrade`                                                                                                                                    | `failed`             |
  | `X2c.04`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 503                                                                                     | `unavailable` `SERVER_FULL`, no `retryAfterMs`                                      | `start-failed` `server-full`                                                                                                                                | no `failed`          |
  | `X2c.05`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | never answers the upgrade; `advance(5000)`                                              | as X2c.02, settled by 5,000 ms                                                      | `start-failed` `unreachable`                                                                                                                                | `failed`             |
  | `X2c.06`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 101, no hello; `advance(5000)`                                                          | as X2c.02                                                                           | `start-failed` `hello`                                                                                                                                      | `failed`             |
  | `X2c.07`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 101, then closes before the hello                                                       | as X2c.02                                                                           | `start-failed` `hello`                                                                                                                                      | `failed`             |
  | `X2c.08`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | a hello cut short                                                                       | `unavailable` `BAD_HELLO`, no `retryAfterMs`, no job                                | `start-failed` `hello`                                                                                                                                      | none                 |
  | `X2c.09`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | a hello with `containment.preset: "uid"`                                                | `unavailable` `SERVER_CHANGED`, no `retryAfterMs`, no job                           | `start-failed` `server-changed`, `fix` `"differing fields: containment.preset; " + SERVER_CHANGED_FIX`, `untrustedHead` containing `containment.preset=uid` | `connected`          |
  | `X2c.10`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | a hello of `wire` 2                                                                     | as X2c.09, the fix naming `wire`                                                    | as X2c.09                                                                                                                                                   | `connected`          |
  | `X2c.11`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `refused closed` before the hello                                                       | `unavailable` `REFUSED_TEXT.closed`                                                 | `start-failed` `refused-closed`                                                                                                                             | none                 |
  | `X2c.12`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `refused` of each reason after the job, before any call or log                          | `unavailable` `REFUSED_TEXT[reason]`, never a `retryAfterMs`                        | `start-failed` `refused-<reason>`, `fix` `OPERATOR_FIX` or `BAD_JOB_FIX` for those two                                                                      | `connected`          |
  | `X2c.13`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `refused` after a call frame                                                            | `host-error` `WORKER_FAILED`                                                        | `protocol-breach` `refused-late`, `security: true`                                                                                                          |                      |
  | `X2c.14`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `refused` after a log frame                                                             | as X2c.13                                                                           | as X2c.13                                                                                                                                                   |                      |
  | `X2c.15`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | closes after the job                                                                    | `host-error` `WORKER_FAILED`                                                        | `executor-lost` `no-import-served`, `security: false`                                                                                                       |                      |
  | `X2c.16`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | closes while the front serves an import                                                 | as X2c.15; the closure's late result sends no frame                                 | `executor-lost` `import-served`                                                                                                                             |                      |
  | `X2c.17`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | closes right after the hello                                                            | as X2c.15, with `jobs.length === 1` (the job leaves in the hello's turn)            | `executor-lost` `no-import-served`                                                                                                                          |                      |
  | `X2c.18`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` ok with bytes                                                                    | ok, the bytes                                                                       | none                                                                                                                                                        |                      |
  | `X2c.19`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` `unavailable`, minted or not                                                     | `host-error` `WORKER_FAILED`                                                        | none                                                                                                                                                        |                      |
  | `X2c.20`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` `timeout` with the clock at `deadlineAt`                                         | `timeout` `"deadline exceeded"`, `minted: true`                                     |                                                                                                                                                             |                      |
  | `X2c.21`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the same, clock 1 ms short                                                              | the front's own `timeout`, `minted: true` (gives 504, never 422)                    |                                                                                                                                                             |                      |
  | `X2c.22`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the same, clock 2 ms short                                                              | the claim, `minted: false`                                                          |                                                                                                                                                             |                      |
  | `X2c.23`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` `trap` with a forged 5,000-byte message                                          | `trap`, `minted: true`, message at most 4,096 bytes                                 |                                                                                                                                                             |                      |
  | `X2c.24`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` with a code and message the front never handed, `minted: true`                   | the claim with `minted: false`                                                      |                                                                                                                                                             |                      |
  | `X2c.25`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | silent after the job; `advance(limitMs)`                                                | `timeout`, `minted: true`; the server sees its close; a later frame changes nothing | none                                                                                                                                                        |                      |
  | `X2c.26`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | silent; the call's `signal` aborts                                                      | `timeout`; closed                                                                   |                                                                                                                                                             |                      |
  | `X2c.27`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | hello arrives at `deadlineAt`                                                           | `timeout`; `jobs.length === 0`                                                      |                                                                                                                                                             |                      |
  | `X2c.28`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | asks an import whose value encodes over 64 MiB                                          | `host-error`; no result frame sent                                                  |                                                                                                                                                             |                      |
  | `X2c.29`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `done` of 67,108,850 bytes; of 67,108,851 bytes                                         | ok; `host-error`                                                                    | none; `protocol-breach` `over-cap`                                                                                                                          |                      |
  | `X2c.30`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | (Review focus 1) `limitMs: 3_000_000_000`, then ok                                      | ok; `jobs[0].op.ms === 2_147_483_647`                                               |                                                                                                                                                             |                      |
  | `X2c.31`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | (Review focus 2) `done` then close in one turn; `refused closed` then close in one turn | ok; `REFUSED_TEXT.closed`                                                           | no `executor-lost`                                                                                                                                          |                      |
  | Further rows, each its own test: `X2c.32` a frame after `done` is dropped with no event; `X2c.33` a frame split across three messages, and log, log, done in one message, give the same outcome and the lines in order; `X2c.34` a call frame while a result is pending is a breach `message-while-outstanding`; `X2c.35` a log frame while a call is outstanding is a breach; `X2c.36` a 65th log line is a breach `log-flood`; `X2c.37` a `done` while a call is outstanding is a breach; `X2c.38` a text message, a 1,048,577-byte message and a `Blob` give breaches `text-message`, `message-too-large` and `not-binary`; `X2c.39` frames tagged 0x01, 0x02, 0x81, 0x82 and 0xc1, a second hello and a `refused` whose reason byte is 6 are each a breach (`security: true`, `host-error`); `X2c.40` `imports.compose.invoke` receives `{ remainingMs: deadlineAt - clock.now() }` at serve time; `X2c.41` an inherited import function is answered `unsupported`, and a later `done` with the dispatch module's `unsupported-feature` pair stays `minted: true`; `X2c.42` `http`, `heapBytes`, `tree`, `correlationId` and `log` ride `jobs[0]` as given; `X2c.43` after a timeout, a late call frame runs no closure and a late log line reaches no `onLog`; `X2c.44` validate and compile time out at 10,000 ms, and a compile `done` whose envelope hash is wrong is a breach `bad-outcome` while a right one returns the record; `X2c.45` an `onLog` that throws makes a later ok `done` `host-error` `"onLog failed in the host"`; `X2c.47` `openAndReadHello` leaves `openCount` at 0 for every result but `hello`. |

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/external-call.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/external/call.ts`.

- [ ] Step 3 (ts-engineer): Implement `texts.ts` and `call.ts`. `runCall`, in order: `admit`; fix `deadlineAt = now + limitMs` and arm the timer at `min(limitMs, 2_147_483_647)` with the signal's listener; `openAndReadHello` and map its result by the table; `connected(token)` on a `hello` or a `wire`; compare with `differingFields`; with no time left settle `timeout` and send nothing; build the frame host (its `onSettle` clears the timer, drops the listener and closes the connection) and send the job in the same turn, `ms = min(deadlineAt - now, MAX_JOB_MS)` for invoke and wasm-invoke; then pull `conn.next()` until settled, serving call frames without awaiting them (a reply that `encodeResult` cannot fit ends the call `host-error`), passing log frames to the host, settling on `done` through `deriveDone` with this front's two rules (any `unavailable` is `host-error` `WORKER_FAILED`; a `timeout` claim with `now >= deadlineAt - TIMEOUT_GRACE_MS` is `aborted()`), on `refused` (`host.ran` makes it the breach `refused-late`), and on `end` (`executor-lost` classified by `host.served`). Events carry `slot: null`, the call's `correlationId` or `null`, and the server's values only in `untrustedHead`, as `escapeAndCut(printableAscii(...)).line`.

- [ ] Step 4 (ts-engineer): Run `test/external-call.test.ts` (expected: PASS, every `X2c` test) and `test/frame-host.test.ts test/external-carrier.test.ts` (expected: PASS); root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/external/texts.ts packages/runner/src/external/call.ts packages/runner/test/external-helpers.ts packages/runner/test/external-call.test.ts`. Subject: `feat(runner): the external front's call machine (ADR 0042 X2c)`.

- [ ] Step 6 (code-reviewer): Review each row against section 8's table and section 3's steps 2 to 10; promise 3 (nothing served, logged or read after settle); every path closes its socket; no server text outside `untrustedHead`; the 1 ms grace is the only departure from "at or past the limit", and it is the matrix's row.

---

### Task 8: X3a, the front's options and refusal catalogue

Files:

- Create: `packages/runner/src/catalogue.ts`, `packages/runner/src/process/cost.ts`, `packages/runner/src/external/options.ts`, `packages/runner/src/external/refusals.ts`
- Modify: `packages/runner/src/process/refusals.ts` (imports `COST_BASE` from `cost.ts`; nothing else changes), `packages/runner/src/workerd/slots.ts` (`checkTenantKey` gains an `owner` parameter)
- Test: `packages/runner/test/catalogue.test.ts`, `packages/runner/test/external-options.test.ts`, `packages/runner/test/external-refusals.test.ts`

Interfaces:

- Consumes: Task 6 (`Upgrade`, `UpgradeInit`, `bindingUpgrade`), Task 2 (`printableAscii`); `stubs.ts` (`escapeAndCut`); `events.ts` (`ExecutorEvent`).
- Produces:

  ```ts
  // src/process/cost.ts (moved verbatim from process/refusals.ts)
  export const COST_BASE: string;
  // src/workerd/slots.ts
  export function checkTenantKey(v: unknown, owner?: string): Uint8Array<ArrayBuffer>; // owner defaults to "createWorkerdDriver"
  // src/catalogue.ts: ADR 0024 section 4's block form, shared by the front's and the server's catalogues
  export type OptOut = "none" | { option: string; cost: string };
  export type CatalogueBlock = { code: string; cause: string; fix: string; optOut: OptOut; raw?: string };
  export function catalogueBlock(b: CatalogueBlock, docsPage: string): string;
  export function catalogueMessage(subject: string, blocks: readonly CatalogueBlock[], docsPage: string): string;
  // src/external/options.ts
  export type ExternalDriverOptions = {
    binding?: { fetch: (url: string, init: UpgradeInit) => unknown };
    url?: string;
    trustedLocalUsers?: boolean;
    uncontained?: boolean;
    tenantKey: string | Uint8Array;
    onEvent?: (e: ExecutorEvent) => unknown;
  };
  export type CheckedExternalOptions = Readonly<{ open: Upgrade; form: "binding" | "url"; where: string; trustedLocalUsers: boolean; uncontained: boolean; tenantKey: Uint8Array<ArrayBuffer>; onEvent?: (e: ExecutorEvent) => unknown }>;
  export function checkExternalOptions(o: unknown): CheckedExternalOptions;
  // src/external/refusals.ts
  export const EXTERNAL_DOCS_PAGE = "docs/external-executor.md";
  export const EXTERNAL_CODES = ["external-unreachable", "external-upgrade", "external-hello", "external-wire", "external-pin", "external-loopback", "external-uncontained", "external-global-scope"] as const;
  export type ExternalCode = (typeof EXTERNAL_CODES)[number];
  export type ExternalRefusal = { code: ExternalCode; values: Readonly<Record<string, string | number | boolean>>; raw?: string };
  export function externalRefusalText(r: ExternalRefusal): string;
  export class ExternalExecutorRefusedError extends Error { readonly code: ExternalCode; readonly refusal: ExternalRefusal } // name "ExternalExecutorRefusedError"; refusal frozen
  export function refuseExternal(r: ExternalRefusal): ExternalExecutorRefusedError;
  ```

  `catalogueBlock` gives `"Cause: <cause>.\nFix: <fix>.\n<opt-out line>\nDocs: <page>#<code>"`, then `"\nRaw: " + escapeAndCut(raw).line` when `raw` is set. The opt-out line is `"Opt-out: none clears this."` or `"Opt-out: <option>. Its cost: <cost>"`, the process catalogue's form. `catalogueMessage` with one block is `"restact: <subject> did not start (<code>).\n" + block`; with several it is `"restact: <subject> did not start: <n> preconditions failed.\n"`, at most 16 blocks joined by a blank line, then `"\n\nand <k> more refusal(s) of the same start."` as `process/refusals.ts`'s `refuse` writes it. The front's subject is `"the external executor driver"`.

  The front's catalogue (exact copy; `<x>` is a value, a server string passed through `printableAscii` and `escapeAndCut`):
  | Code                    | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Fix                                                                                                                                                      | Opt-out                                                                                                                                              |
  | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `external-unreachable`  | `the executor server did not answer the upgrade at <where> (<message>; reference <reference>). workerd does not tell these apart: no server at the path; a socketPath that differs from the config's unix: address; the front's user outside the socket directory's group, a missing setgid bit, or a default ACL on the directory; a stale socket with nothing listening. workerd's log line whose wdErrId equals the reference names the OS error` (the reference clause reads `no reference` when there is none) | `start the executor server, then check that its socketPath equals the config's unix: address and that workerd's user is in the socket directory's group` | none                                                                                                                                                 |
  | `external-upgrade`      | `<where> answered the upgrade with status <status><detail>`, where `detail` is `"; it answers HTTP but is not an executor server"` for 404, `"; the executor server is at its maxConnections"` for 503, `"; the redirect was not followed"` for 300 to 399, `" without a webSocket"` or `" naming an extension or a subprotocol"` for 101, else `""`                                                                                                                                                                | `point the binding at the executor server's socket`; for 503 `retry once the server's calls drain, or raise its maxConnections`                          | none                                                                                                                                                 |
  | `external-hello`        | `the executor server's first frame was not a valid hello within 5 s (<why>)`, `why` one of `no frame`, `malformed`, `over its cap`, `another frame first`, `the server refused: <reason>`, `containment is incoherent: preset <preset>, reach <reach>, uncontained <uncontained>`, `<field> <value> is outside <min> to <max>`, `maxOutputBytes <value> is not 67108850`                                                                                                                                            | `start the executor server and this front from one @restact/runner version; if they match, report it`                                                    | none                                                                                                                                                 |
  | `external-wire`         | `the executor server speaks wire <serverWire> at @restact/runner <serverVersion>; this front speaks wire 1 at <frontVersion>`                                                                                                                                                                                                                                                                                                                                                                                       | `build the Worker bundle and start the server from one @restact/runner version, then restart both`                                                       | none                                                                                                                                                 |
  | `external-pin`          | `the executor server's <field> differs from this front's, so the two run different runner bytes` (`field` is `pin` or `integrityDigest`; for `this front's own integrityDigest, recomputed at construction` the cause is exactly `this front's own integrityDigest, recomputed at construction, differs from the one its build wrote, so this front's runner files changed after the build` and the Fix `Rebuild the front from one restact-js release and deploy it again`)                                                                                                                                                                                                                                                                                                           | `build the Worker bundle and start the server from one @restact/runner install, then restart both`                                                       | none                                                                                                                                                 |
  | `external-loopback`     | `the executor server listens on loopback, where any local user can submit jobs or stand in for the server`                                                                                                                                                                                                                                                                                                                                                                                                          | `bind the front to the server over a Unix socket (docs/external-executor.md#wrangler-dev covers wrangler dev)`                                           | option `trustedLocalUsers: true on both halves, development only`, cost `any local user can submit jobs or stand in for the server`                  |
  | `external-uncontained`  | `the executor server reports uncontained: true (preset <preset>, reach <reach>)`                                                                                                                                                                                                                                                                                                                                                                                                                                    | `start the executor server under a preset: bubblewrap or uid`                                                                                            | option `uncontained: true on the front`, cost `COST_BASE + " An escape that owns the server reaches every open call's imports, inputs and answers."` |
  | `external-global-scope` | `the driver was built outside a request, and workerd refuses I/O at global scope (<message>)`                                                                                                                                                                                                                                                                                                                                                                                                                       | `build the driver inside a handler: use createExternalHandler, or call createExternalDriver from fetch`                                                  | none                                                                                                                                                 |

  Options are read as `process/options.ts` reads them: own data properties only, each once, a throwing getter is `"reading it threw"`, one error names every bad option in the order `binding, url, trustedLocalUsers, uncontained, tenantKey, onEvent` and then the refused names, any type problem makes the whole a `TypeError`. The text is `"restact: invalid external executor options: " + problems.map(p => p.option + ": " + p.message).join("; ") + "."`. Messages:
  - `binding` and `url` both or neither: `"set exactly one of binding and url"` (under `binding`); `binding` not an object with a `fetch` function: `"must be a service binding: an object whose fetch is a function"`.
  - `url`, any value: `"the URL form is not available; use binding"` (Task 11 replaces this rule).
  - `trustedLocalUsers`, `uncontained` not a boolean: `"must be a boolean"`.
  - `tenantKey` absent: `"required. It is a secret of at least 32 bytes, a string or Uint8Array, that keys the tenant name the executor server sees. Make one from 32 random bytes (openssl rand -hex 32), pass it to the Worker as a secret binding, and give every front that reaches one executor server the same key"`. Present and refused by `checkTenantKey(v, "createExternalDriver")`: that error's message.
  - `onEvent` not a function: `"must be a function"`.
  - `maxTicks`, `wasmMaxMemoryBytes`, `externallyContained`: `"belongs in the executor server's pool options; this front takes it from the server's hello"` (for `externallyContained`: `"has no meaning here: containment is proven at the executor server"`). `budget`, `slots`: `"belongs to the Dynamic Workers driver, createWorkerdDriver"`.
    `where` is `"the binding"` for the binding form.

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `test/catalogue.test.ts`: `X3a.01` `catalogueBlock({ code: "c", cause: "x", fix: "y", optOut: "none" }, "p")` is `"Cause: x.\nFix: y.\nOpt-out: none clears this.\nDocs: p#c"`; with `optOut: { option: "o", cost: "k" }` the third line is `"Opt-out: o. Its cost: k"`; `raw: "a\nb"` adds a fifth line equal to `"Raw: " + escapeAndCut("a\nb").line`. `X3a.02` one block: the message starts `"restact: s did not start (c).\nCause: "`; 17 blocks: the first line is `"restact: s did not start: 17 preconditions failed."`, 16 blocks are shown and the last line is `"and 1 more refusal of the same start."`; 18 blocks end `"and 2 more refusals of the same start."`. `X3a.03` `COST_BASE` from `src/process/cost.ts` appears in `refusalText` of a code whose opt-out has a cost, and `git diff --stat origin/main -- packages/runner/test/process-refusals*.test.ts` stays empty (checked in Step 4).
  - `test/external-refusals.test.ts`: `X3a.04` one golden test per code: `refuseExternal(r).message` deep-equals the full text for fixed values (for `external-unreachable`: `where: "the binding"`, `message: "Network connection lost."`, `reference: "0123abcd"`, and once with no reference); its `code` is the code, its `name` is `"ExternalExecutorRefusedError"`, it is an `instanceof Error`, and its `refusal` is frozen. `X3a.05` each text's `Fix:` line comes before its `Opt-out:` line. `X3a.06` `external-upgrade` for 404, 503, 302 and 101 without a socket carries the detail of the table. `X3a.07` a server string `"0.0.0\u{1b}[31m"` as `serverVersion` prints `"0.0.0?[31m"`. `X3a.08` `refuseExternal({ code: "toString", values: {} })` and an unknown code throw `TypeError("restact: not a refusal code")`. `X3a.09` the `external-uncontained` opt-out line contains `COST_BASE` and ends `"An escape that owns the server reaches every open call's imports, inputs and answers."`
  - `test/external-options.test.ts`: `X3a.10` a valid `{ binding, tenantKey: "k".repeat(32) }` gives `form: "binding"`, both statements false, a `tenantKey` of 32 bytes; a `Uint8Array(32)` key is copied (a later write to the caller's array changes nothing). `X3a.11` each row: neither or both of `binding` and `url`; `binding: {}`, `binding: { fetch: 1 }`, `binding: null`; `url: "http://127.0.0.1:8787"`; `trustedLocalUsers: "yes"`; `uncontained: 1`; `tenantKey` absent (the full text above); `tenantKey: "k".repeat(31)` (message `"createExternalDriver: tenantKey must be a string or Uint8Array of at least 32 bytes"`); `onEvent: "x"`; each refused name with its text. Each is a `TypeError` whose message is the exact text. `X3a.12` an options object with three problems names all three in the fixed order in one error. `X3a.13` `Object.create({ uncontained: true, binding })` with an own `tenantKey` reads neither inherited option (an error for `binding` missing; `uncontained` false when `binding` is own). `X3a.14` a getter on `uncontained` that throws gives `"uncontained: reading it threw"`; a revoked `Proxy` as the options is a `TypeError`, never an uncaught throw of another kind. `X3a.15` `checkTenantKey("short")` still throws `"createWorkerdDriver: tenantKey must be …"` (the default owner).

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/catalogue.test.ts test/external-options.test.ts test/external-refusals.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] Step 3 (ts-engineer): Implement the four files and the two edits to the Interfaces. `COST_BASE` moves byte for byte. `checkExternalOptions` builds `open` with `bindingUpgrade(binding)`.

- [ ] Step 4 (ts-engineer): Run the three files (expected: PASS) and `pnpm exec node --test test/process-refusals.test.ts test/workerd-front.test.ts` (expected: PASS unchanged; use the files `rg -l "refusalText|checkTenantKey" test` lists). Then `git diff --stat origin/main -- packages/runner/test/process-*.test.ts packages/runner/test/workerd-*.test.ts` (expected: empty), root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/catalogue.ts packages/runner/src/process/cost.ts packages/runner/src/process/refusals.ts packages/runner/src/workerd/slots.ts packages/runner/src/external/options.ts packages/runner/src/external/refusals.ts packages/runner/test/catalogue.test.ts packages/runner/test/external-options.test.ts packages/runner/test/external-refusals.test.ts`. Subject: `feat(runner): the external front's options and refusal catalogue (ADR 0042 X3a)`.

- [ ] Step 6 (code-reviewer): Review against section 6's checks and section 10's front table: every option row, every refused name with its place, the texts copied as the table has them, Fix before Opt-out, no server string printed unescaped.

---

### Task 9: X3b, `createExternalDriver`

Files:

- Modify: `packages/runner/src/events.ts` (`EmitterOptions.setTimeout` and `clearTimeout` become optional)
- Create: `packages/runner/src/external/backoff.ts`, `packages/runner/src/external/driver.ts`, `packages/runner/src/workerd/external.ts` (the entry's module; no `package.json` export yet)
- Modify: `packages/runner/test/helpers.ts` (gains `importClosure(file)`, moved from `test/process-start.test.ts`, which then imports it)
- Test: `packages/runner/test/events.test.ts` (new cases), `packages/runner/test/external-backoff.test.ts`, `packages/runner/test/external-driver.test.ts`

Interfaces:

- Consumes: Tasks 2 to 8: `openAndReadHello`, `runCall`, `CallSpec`, `ConnectBackoff`, `CallClock`, `pinnedOf`, `printableAscii`, `checkExternalOptions`, `refuseExternal`, `integrityDigestOf`, `runnerVersion` (`gen/version.js`); `gen/integrity.js` (`pin`, `integrityDigest`); `call.ts` (`checkCallOptions`, `failed`, `aborted`); `frame.ts` (`heapCapToSend`); `workerd/slots.ts` (`parseTree`, `isId`, `tenantNamer`); `process/options.ts` (`MEMORY_LIMIT`); `events.ts` (`createEmitter`).
- Produces:

  ```ts
  // src/external/backoff.ts
  export const CONNECT_STEPS_MS = [1_000, 2_000, 4_000, 5_000] as const; // the last repeats
  export function createConnectBackoff(o: { now: () => number; emit: (e: PendingEvent) => void }): ConnectBackoff;
  // src/external/driver.ts
  export type ExternalDriver = {
    readonly asyncImports: true; readonly httpFrames: true; readonly heapCap: true;
    readonly preempts: true; readonly preemptsReason: undefined;
    readonly memoryLimitBytes: number; readonly maxOutputBytes: number;
    readonly containment: Containment;            // frozen, strings through printableAscii
    validate(source: string, opts?: { signal?: AbortSignal; correlationId?: string; tree?: unknown }): Promise<Outcome<void>>;
    invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome<Uint8Array>>; // CallOpts as front.ts's
    readonly wasmVerbs: { readonly pin: string; readonly maxComponentBytes: number; readonly maxMemoryBytes: number;
      compile(component: Uint8Array, opts: { recompile: boolean; signal?: AbortSignal; correlationId?: string; tree?: unknown }): Promise<Outcome<Compiled>>;
      invoke(artifact: Uint8Array, input: Uint8Array, opts: WasmCallOpts): Promise<Outcome<Uint8Array>> };
    close(): Promise<void>;
  };
  export type FrontDeps = {
    clock: CallClock;
    inRequest(): { ok: true } | { ok: false; message: string };   // default: crypto.getRandomValues(new Uint8Array(1)) in try
    own: { pin: string; integrityDigest: string; runnerVersion: string; recomputed(): Promise<string> }; // default: gen and integrityDigestOf(gen)
  };
  export function createDriverWith(options: unknown, deps: FrontDeps): Promise<ExternalDriver>;
  export function createExternalDriver(options: ExternalDriverOptions): Promise<ExternalDriver>; // createDriverWith(options, the defaults)
  // src/workerd/external.ts
  export { createExternalDriver, type ExternalDriver } from "../external/driver.ts";
  export { ExternalExecutorRefusedError } from "../external/refusals.ts";
  export type { ExternalDriverOptions } from "../external/options.ts";
  ```

  The default clock is `performance.now` with the global `setTimeout` and `clearTimeout`. The emitter is built with `now` only, so it arms no timer.
  Construction, in order, each failure a rejection: the options (their `TypeError` or `RangeError` unchanged); `inRequest()` (`external-global-scope`, before any I/O); `await own.recomputed()` equal to `own.integrityDigest` (`external-pin`, field `this front's own integrityDigest, recomputed at construction`); `openAndReadHello(open, { deadlineAt: now + 10_000, clock })`, whose upgrade and hello each get 5 s; then section 6's checks 3 to 7 in order; then the hello's connection is closed and the driver resolves. Result to code: `connect-failed unreachable` is `external-unreachable`; `connect-failed upgrade` and `server-full` are `external-upgrade`; `connect-failed hello`, `bad-hello`, `refused` and `deadline` are `external-hello`; `wire` and a `runnerVersion` other than `own.runnerVersion` are `external-wire`. Check 7's ranges: `memoryLimitBytes` 939,524,096 to 2,818,572,288 (`MEMORY_LIMIT`), `maxOutputBytes` exactly 67,108,850, `maxComponentBytes` 1 to 2,097,152, `maxMemoryBytes` 65,536 to 536,870,912, and `uncontained === !(reach === "test" && preset !== "none")`.
  Calls: a closed driver answers `unavailable` `CLOSED` and opens nothing. Arguments are checked as `front.ts` checks them (`checkCallOptions`, `isId` for `correlationId`, `heapCapToSend`, `parseTree` with a malformed tree `host-error` `"tree must be { token, tenant?, nested? }"`; a tree is optional). A tree's `tenant` other than `"anon"` is replaced by `await tenantNamer(key)(tenant)`. Limits: invoke and wasm-invoke `opts.deadlineMs`; validate and compile 10,000. `close()` marks the driver closed and calls the emitter's `close()`; calls in flight settle by their own path.
  Backoff: `admit()` is `blocked` with `retryAfterMs = until - now` while `now < until`, else `go` with the current epoch as its token. `failed(token)` with the current epoch moves one step (1,000, 2,000, 4,000, 5,000, then 5,000), sets `until`, starts a new epoch, emits `backoff-entered` (classification `connect`) on leaving step 0, and returns the step; with an older token it changes nothing and returns `until - now` when positive, else 1,000. `connected(token)` with the current epoch returns to step 0 and, if it was backing off, emits `backoff-left` (classification `connect`) in that call; with an older token it does nothing.

- [ ] Step 1 (test-engineer): Write the failing tests. Every driver test uses `createDriverWith`, Task 7's `scriptedServer` through a `fakeBinding`, `FakeClock`, and `own` set from `gen`; every test ends with `openCount === 0` after `server.settled()`.
  - `events.test.ts` `X3b.01`: an emitter built with `{ onEvent, now }` only delivers the first `protocol-breach`, holds a second at +500 ms, delivers nothing at +1,400 ms, delivers a third at +1,500 ms with `dropped: 1`, and its `close()` delivers a held one; `FakeClock`'s pending timer count stays 0. The existing cases with timers pass unchanged.
  - `external-backoff.test.ts`: `X3b.02` five probes that each fail return 1,000, 2,000, 4,000, 5,000 and 5,000, each admitted only once `until` passes, with `admit()` between them `blocked` with the exact remaining ms. `X3b.03` a call admitted before a failure, whose own failure comes after it, leaves the step alone (the next probe's failure returns 2,000); a `connected` with that older token leaves the backoff in force; `connected` with the current token resets, and the next failure returns 1,000. `X3b.04` `backoff-entered` once on leaving step 0, `backoff-left` once on reset, both `slot: null`, `security: false`; no timer armed.
  - `external-driver.test.ts`: `X3b.05` success: the driver reports `preempts: true`, `asyncImports`, `heapCap`, `httpFrames`, `preemptsReason: undefined`, has no `fuelClamp` property, takes `memoryLimitBytes`, `maxOutputBytes` and the three `wasmVerbs` facts from the hello, and `Object.isFrozen(containment)` with `presetVersion: "0.11\u{7f}"` reported as `"0.11?"`. `X3b.06` one test per row, each rejecting with `ExternalExecutorRefusedError` of that `code` and the values shown: upgrade rejects (`external-unreachable`, `message`); upgrade never answers, `advance(5000)` (`external-unreachable`); 404, 503, 302, 101 without a socket, 101 with an extension (`external-upgrade`, `status`); no hello, `advance(5000)` (`external-hello`, `why: "no frame"`); a hello cut short (`malformed`); a 32,769-byte hello (`over its cap`); a log frame first (`another frame first`); `refused closed` first (`the server refused: closed`); `wire: 2` (`external-wire`); `runnerVersion: "9.9.9"` (`external-wire`); `pin` and `integrityDigest` each changed (`external-pin`); `own.recomputed` resolving another digest (`external-pin`, no upgrade made); loopback without `trustedLocalUsers` (`external-loopback`); `uncontained: true` with preset `none` and reach `skip` without the front's `uncontained` (`external-uncontained`); `uncontained: false` with `reach: "skip"`, and with `preset: "none"` (`external-hello`); `memoryLimitBytes` 939,524,095, `maxOutputBytes` 67,108,849, `maxComponentBytes` 2,097,153, `maxMemoryBytes` 65,535 and 536,870,913 (`external-hello`); `inRequest` refusing (`external-global-scope`, no upgrade made). `X3b.07` loopback with `trustedLocalUsers: true`, an uncontained server with `uncontained: true`, and a contained server with `uncontained: true` each resolve. `X3b.08` options with no `tenantKey` reject with Task 8's `TypeError` and make no upgrade.
  - `X3b.09` keyed tenant: a call with `tree: { token: "t", tenant: "0123456789abcdef" }` sends `jobs[0].tree.tenant === await tenantNamer(key)("0123456789abcdef")`, which differs from the core's tenant; a second driver with the same key sends the same value; `"anon"` and an absent tenant pass unchanged.
  - `X3b.10` calls through the driver: `invoke` sends `op.ms === deadlineMs` and `http`, `heapBytes` and `correlationId` as given; `validate` and `compile` run under 10,000 ms; `wasmVerbs.invoke` sends `expectedSha256`, `fuel` and `memoryBytes`; a bad `signal`, a `correlationId` of 129 characters and a malformed tree answer `host-error` with `front.ts`'s messages and open nothing; an aborted signal answers `aborted()` and opens nothing.
  - `X3b.11` through the driver, the server restarted with preset `uid` answers the next call `unavailable` `SERVER_CHANGED` with no `retryAfterMs`; restarted with the same facts, the next call is ok.
  - `X3b.12` connect backoff through the driver: the upgrade rejects, the call answers `retryAfterMs: 1000`; a call at +10 ms answers `BACKING_OFF` with `retryAfterMs: 990` and no upgrade; at +1,000 ms the server answers and the call is ok, with one `backoff-left` event emitted inside that call; a 503 starts no backoff and the next call upgrades.
  - `X3b.13` `close()`: a later call answers `unavailable` `CLOSED` and opens nothing; a call in flight at close completes ok.
  - `X3b.14` nothing is exported yet: `package.json`'s `exports` has no `./workerd/external` and no `./process/server` key, and `src/index.ts`, `src/workerd/index.ts` and `src/node/index.ts` import nothing under `src/external/` or `src/node/external/`.
  - `X3b.15` `importClosure("src/workerd/external.ts")` holds no specifier starting `node:` or `cloudflare:`.

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/events.test.ts test/external-backoff.test.ts test/external-driver.test.ts`. Expected: FAIL; X3b.01 fails (the emitter calls a missing `setTimeout`), the other files with `ERR_MODULE_NOT_FOUND`.

- [ ] Step 3 (ts-engineer): Implement the events change (a held event without timers waits for the next event of its kind or `close()`), `backoff.ts`, `driver.ts` and `workerd/external.ts` to the Interfaces.

- [ ] Step 4 (ts-engineer): Run the Step 2 files and `test/process-start.test.ts` (expected: PASS), then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): File the follow-up section 3 names, after `gh issue list -R restact/restact-js --search "shared build leader request Dynamic Workers" --state open` shows none:

  ```bash
  gh issue create -R restact/restact-js --title "runner: check a shared build's outcome reaches waiters after its leader's request ends, on the Dynamic Workers front" --body-file - <<'EOF'
  A shared compile runs under the driver's 10 s, not its leader's deadline, so a waiter can outlive the request that started it. ADR 0042 section 3 relies on workerd keeping an accepted WebSocket's request alive for the external front (measured, research A1). This asks for the same check on the Dynamic Workers front's RPC path: a live test in which the leader's request ends before the build settles and a waiter still receives the build's outcome.

  Refs https://github.com/restact/restact-js/issues/319

  Posted by Claude (AI assistant) on behalf of Nathan Byrd
  EOF
  ```

  Link it from https://github.com/restact/restact-js/issues/1.

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/events.ts packages/runner/src/external/backoff.ts packages/runner/src/external/driver.ts packages/runner/src/workerd/external.ts packages/runner/test/helpers.ts packages/runner/test/process-start.test.ts packages/runner/test/events.test.ts packages/runner/test/external-backoff.test.ts packages/runner/test/external-driver.test.ts`. Subject: `feat(runner): createExternalDriver, its handshake, backoff and keyed tenant (ADR 0042 X3b)`.

- [ ] Step 7 (code-reviewer): Review against section 6 (each check, its order, its code), section 10's front rows, R11's timing, and the threat model: a server that lies in its hello gains nothing a contained pool would not give it, since every pinned fact is compared per call and no server string is printed raw.

---

### Task 10: X3c, the construction wrapper and the live workerd checks

Files:

- Create: `packages/runner/src/external/handler.ts`
- Modify: `packages/runner/src/workerd/external.ts` (re-exports `createExternalHandler` and its types)
- Test: `packages/runner/test/external-handler.test.ts`, `packages/runner/test/external-workerd.test.ts` (live, pinned `workerd` 1.20261029.1)
- Docs (docs-keeper): `docs/external-executor.md`

Interfaces:

- Consumes: Task 9 (`createExternalDriver`, `ExternalDriver`), Task 8 (`ExternalExecutorRefusedError`, `ExternalDriverOptions`), `events.ts` (`createEmitter`), `stubs.ts` (`escapeAndCut`); `test/smoke/workerd-serve.ts` (`withWorkerd(root, modules, use, { bindings, services, files, timeoutMs })`).
- Produces, in `src/external/handler.ts`:

  ```ts
  export const HANDLER_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const; // the last repeats
  export const UNAVAILABLE_BODY = '{"type":"about:blank","title":"Service unavailable","status":503,"restact_code":"unavailable","detail":"the verb runner is unavailable; nothing ran, so the request can be retried"}';
  export type HandlerContext = { waitUntil(p: Promise<unknown>): void };
  export type AppHandler<Env> = { fetch(request: Request, env: Env, ctx: HandlerContext): Response | Promise<Response> };
  export type ExternalHandlerSpec<Env> = (env: Env) => { driver: ExternalDriverOptions; app: (runner: ExternalDriver) => AppHandler<Env> };
  export type ExternalHandler<Env> = { fetch(request: Request, env: Env, ctx: HandlerContext): Promise<Response> };
  export type HandlerDeps = { create(options: unknown): Promise<ExternalDriver>; now(): number; print(line: string): void };
  export function handlerWith<Env>(spec: ExternalHandlerSpec<Env>, deps: HandlerDeps): ExternalHandler<Env>;
  export function createExternalHandler<Env>(spec: ExternalHandlerSpec<Env>): ExternalHandler<Env>; // deps: createExternalDriver, performance.now, console.log
  ```

  Behaviour: once built, every request goes to the app's `fetch`. While `now < failUntil` a request gets the 503 at once and no handshake starts. Otherwise the request takes the cached construction promise, or starts one with `create(spec(env).driver)`, caches it and passes it to `ctx.waitUntil`, then awaits it. On resolve, the app is built once from that attempt's `spec(env).app(driver)`, and `print("restact: external executor containment: " + JSON.stringify(driver.containment))` runs once per handler. On reject, the request that sees the cache still holding that promise drops it, moves the backoff one step (`failUntil = now + step`) and emits one `start-failed` event (`slot: null`, `correlationId: null`, `security: false`, classification the refusal's `code`, `"options"` for a `TypeError` or `RangeError`, else `"host"`; `fix` the error's message through `escapeAndCut`). The event goes to `spec(env).driver.onEvent` through an emitter built with `now` only. Every request whose await rejects answers the 503. The 503 is `UNAVAILABLE_BODY` with `Content-Type: application/problem+json` and `Retry-After` equal to `Math.max(1, Math.ceil((failUntil - now) / 1000))`. A first success resets the backoff.

- [ ] Step 1 (test-engineer): Write the failing tests.
  `test/external-handler.test.ts`, with `handlerWith`, a fake `create` that returns promises the test settles, a fake clock, a recording `print` and `waitUntil`:
  - `X3c.01` the first request calls `create` once with the spec's `driver` object and passes the same promise to `waitUntil`; a second request before it settles calls `create` no more; both get the app's response once it resolves; `print` ran once with the containment line; a third request goes to the app with no `create`.
  - `X3c.02` a rejection with `ExternalExecutorRefusedError` (`external-unreachable`): both waiting requests get status 503, body `UNAVAILABLE_BODY` byte for byte, `Content-Type: application/problem+json`, `Retry-After: 1`; one `start-failed` event with classification `external-unreachable` whose `fix` contains the refusal's message; the response bodies never contain the message.
  - `X3c.03` the backoff: requests at +500 ms get 503 with `Retry-After: 1` and call no `create`; at +1,000 ms `create` runs again; failing each time, the steps are 1, 2, 4, 8, 16, 30 and 30 s (the `Retry-After` of a request right after each failure); one `start-failed` per step.
  - `X3c.04` a success after failures resets: a later failure starts at 1 s.
  - `X3c.05` a request that sees the cache holding a newer promise does not drop it: request A's await of promise 1 rejects after promise 2 was cached (the test caches it by moving the clock past `failUntil` and sending request B), and promise 2 stays cached.
  - `X3c.06` a `TypeError` from `create` (bad options) is classified `options`; a thrown string is `host`.
  - `X3c.07` a first request whose own continuation never runs (the test never awaits its response and drops it) leaves a second request awaiting the same promise, which settles when the promise does, within the 5 s the fake `create` takes.
    `test/external-workerd.test.ts` (live; `test.skip` with a message when `process.platform !== "linux"` or `XDG_RUNTIME_DIR` is unset; each socket in a fresh `mkdtempSync(join(process.env.XDG_RUNTIME_DIR, "restact-x3-"))` chmodded 0700 and removed in `t.after`; every test bound by `withWorkerd`'s `timeoutMs: 60_000`). The front module embeds `src/workerd/external.ts`'s closure (copied with `files`, as `workerd-e2e.test.ts` does) and answers JSON:
  - `X3c.08` global scope: a front that calls `createExternalDriver` at module top level and reports the rejection in its first request gets `code: "external-global-scope"`, and the message's cause quotes workerd's text; the test pins that text for workerd 1.20261029.1 (it starts `"Disallowed operation called within global scope"`).
  - `X3c.09` a missing socket file: `EXECUTOR` bound to `(name = "restact-executor", external = (address = "unix:<dir>/none.sock", http = ()))` rejects `external-unreachable` and the 503 wrapper answers 503 with `Retry-After: 1`; a stale socket file at that address, left by a child listener sent SIGKILL (bounded by `t.after` and 10 s), gives the same, and the rejection's message is workerd's (`"Network connection lost."` on 1.20261029.1, pinned here).
  - `X3c.10` a Node `http.createServer` on `<dir>/x.sock` answering 404 to every request: `external-upgrade` with `status: 404` and the text `"it answers HTTP but is not an executor server"`.
  - `X3c.11` a scripted Worker server: a second service in the same workerd whose `fetch` answers the upgrade with a `WebSocketPair`, sends a hello built by `encodeServerHello` with this front's pinned values, answers one invoke job with `done` ok of the input bytes and closes. Bound as a service binding, construction resolves and an `invoke` returns the input; with the hello delayed 2 s, a first request that the test aborts at 200 ms and a second sent at 300 ms both await one construction, and the second settles within 5 s.

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/external-handler.test.ts` (expected: FAIL, `ERR_MODULE_NOT_FOUND`), then the live file under the safety block: `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300 pnpm exec node --test test/external-workerd.test.ts` (expected: FAIL, the same).

- [ ] Step 3 (ts-engineer): Implement `handler.ts` to the Interfaces and add its exports to `workerd/external.ts`.

- [ ] Step 4 (ts-engineer): Run both files as in Step 2 (expected: PASS), then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (docs-keeper): Write `docs/external-executor.md`: one paragraph on the front and the server (the entries ship once the end-to-end test of https://github.com/restact/restact-js/issues/319 passes), the workerd config of section 1, then one heading per front code whose anchor equals the code (`#external-unreachable` and the other seven), each with its cause, the fix and the opt-out with its cost, as Task 8's table has them, and a `#wrangler-dev` heading with Task 1's recorded result. Mark the config illustrative.

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/external/handler.ts packages/runner/src/workerd/external.ts packages/runner/test/external-handler.test.ts packages/runner/test/external-workerd.test.ts docs/external-executor.md`. Subject: `feat(runner): the external front's construction wrapper (ADR 0042 X3c)`.

- [ ] Step 7 (code-reviewer): Review against section 1's wrapper paragraph and the matrix's construction rows: no timer anywhere in the wrapper, the 503 body is the core's (compare with `packages/core/README.md`'s 503 example), the refusal text reaches only `onEvent`, and the live test's sockets are under `$XDG_RUNTIME_DIR`.

---

### Task 11: X3d, the URL form (after Task 1 records a passing form)

Precondition: Task 1's Evidence row records `status 101` for M1 and M2 through the URL form under `wrangler dev`. If it does not, this task is not dispatched, and section 11's fallback stands.

Files:

- Modify: `packages/runner/src/external/options.ts` (the `url` rule), `packages/runner/src/external/carrier.ts` (`urlUpgrade`)
- Test: `packages/runner/test/external-options.test.ts`, `packages/runner/test/external-carrier.test.ts` (new cases), `packages/runner/test/external-workerd.test.ts` (one live case)
- Docs (docs-keeper): `docs/external-executor.md` (`#wrangler-dev`)

Interfaces:

- Produces: `export function urlUpgrade(url: string, fetchFn: typeof fetch): Upgrade` in `carrier.ts`, which calls `fetchFn(base + "/restact-executor", init)` with `base` the url without its trailing `/`. `checkExternalOptions` accepts `url` matching `/^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/` with port at most 65,535, only with `trustedLocalUsers: true`, and gives `form: "url"`, `where: "the URL <url>"` and `open: urlUpgrade(url, globalThis.fetch)` (read at construction).
  Texts: a `url` that does not match: `"must be http://127.0.0.1:<port> or http://[::1]:<port>, port 1 to 65535, with no path, query, fragment or user info"`; a `url` without `trustedLocalUsers: true`: `"needs trustedLocalUsers: true; the URL form is for development only"`.

- [ ] Step 1 (test-engineer): Replace X3a.11's `url` row and add: `X3d.01` `"http://127.0.0.1:8787"`, `"http://127.0.0.1:8787/"`, `"http://[::1]:1"` and port 65,535 pass with `trustedLocalUsers: true`; `X3d.02` `"http://localhost:8787"`, `"http://10.0.0.1:8787"`, `"https://127.0.0.1:8787"`, `"http://127.0.0.1:8787/x"`, `"http://127.0.0.1:8787?a"`, `"http://127.0.0.1:8787#a"`, `"http://u@127.0.0.1:8787"`, port 0, port 65,536, `"http://127.0.0.1:08787"` and `"http://127.0.0.1"` are each the `TypeError` with the first text; a valid url without `trustedLocalUsers` gives the second; `X3d.03` `urlUpgrade("http://127.0.0.1:8787/", f)` calls `f` once with `"http://127.0.0.1:8787/restact-executor"` and X2b.01's init; a 302 gives `failed` `status` 302 and `f` is called once. Live `X3d.04`: a front with `url` pointing at a Node `http` server on `127.0.0.1:0` that answers 302 to `/restact-executor` rejects `external-upgrade` with `status: 302`, and the server saw one request.

- [ ] Step 2 (test-engineer): Run the three files as Task 10's Step 2 runs them. Expected: FAIL on the new cases only.

- [ ] Step 3 (ts-engineer): Implement the rule and `urlUpgrade`.

- [ ] Step 4 (ts-engineer): Run the three files (expected: PASS), root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (docs-keeper): `#wrangler-dev` gives the URL form with `trustedLocalUsers: true` on both halves and its cost, from Task 1's result.

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/external/options.ts packages/runner/src/external/carrier.ts packages/runner/test/external-options.test.ts packages/runner/test/external-carrier.test.ts packages/runner/test/external-workerd.test.ts docs/external-executor.md`. Subject: `feat(runner): the external front's URL form for wrangler dev (ADR 0042 X3d)`.

- [ ] Step 7 (code-reviewer): Review against section 10's `url` row, R2 and R3: no host but the two literals, no redirect followed, the statement required.

---

### Task 12: X4a-1, the server's options, catalogue and `ws` check

Files:

- Create: `packages/runner/src/node/external/options.ts`, `packages/runner/src/node/external/refusals.ts`, `packages/runner/src/node/external/ws.ts`
- Modify: `packages/runner/src/process/options.ts` (adds `POOL_DEFAULTS`)
- Test: `packages/runner/test/server-options.test.ts`, `packages/runner/test/server-refusals.test.ts`, `packages/runner/test/server-ws.test.ts`

Interfaces:

- Consumes: Task 8 (`catalogueMessage`, `CatalogueBlock`, `EXTERNAL_DOCS_PAGE`), `events.ts` (`ExecutorEvent`).
- Produces:

  ```ts
  // src/process/options.ts
  export const POOL_DEFAULTS = { maxProcesses: 9, maxQueue: 64 } as const; // ADR 0024's defaults, read here and by slice 7
  // src/node/external/options.ts
  export const SERVER_LIMITS = { slack: 64, maxConnections: 4_096, defaultBufferedBytes: 268_435_456, minBufferedBytes: 16_777_216 } as const;
  export type ServerOptions = { socketPath?: string; loopback?: { host: "127.0.0.1" | "::1"; port: number }; trustedLocalUsers?: boolean; pool?: object; maxConnections?: number; maxBufferedBytes?: number; onEvent?: (e: ExecutorEvent) => unknown };
  export type Listen = { k: "unix"; path: string } | { k: "loopback"; host: "127.0.0.1" | "::1"; port: number };
  export type CheckedServerOptions = Readonly<{ listen: Listen; trustedLocalUsers: boolean; pool: object; maxConnections: number; acceptCap: number; maxBufferedBytes: number; onEvent?: (e: ExecutorEvent) => unknown }>;
  export function checkServerOptions(o: unknown): CheckedServerOptions;
  // src/node/external/refusals.ts
  export const SERVER_CODES = ["gen-hash", "socket-dir", "socket-ancestor", "socket-path", "socket-in-use", "socket-group", "ws-missing", "ws-version"] as const;
  export type ServerCode = (typeof SERVER_CODES)[number];
  export type ServerRefusal = { code: ServerCode; values: Readonly<Record<string, string | number>>; raw?: string };
  export function serverRefusalText(r: ServerRefusal): string;
  export class ExecutorServerRefusedError extends Error { readonly code: ServerCode; readonly refusals: readonly ServerRefusal[] } // name "ExecutorServerRefusedError"
  export function refuseServer(rs: readonly ServerRefusal[]): ExecutorServerRefusedError; // sorted by SERVER_CODES order, catalogueMessage with subject "the executor server"
  // src/node/external/ws.ts
  export const WS_RANGE = "^8.23.2";
  export function wsVersionOk(v: string): boolean; // /^8\.(\d+)\.(\d+)$/ with minor > 23, or minor 23 and patch >= 2
  export type WsLoad = { ok: true; ws: { WebSocketServer: unknown }; version: string } | { ok: false; refusal: ServerRefusal };
  export function loadWs(base: string | URL): Promise<WsLoad>; // createRequire(base).resolve("ws/package.json"), read, check, then import ws
  ```

  X5 inserts `socket-in-sandbox` and `reach-socket` between `socket-group` and `ws-missing`; X4b appends the open-file code.

  Options are read as `process/options.ts` reads them (own data properties, each once, one error naming every problem, a type problem makes it a `TypeError`), with the text `"restact: invalid executor server options: …."` and the order `socketPath, loopback, trustedLocalUsers, pool, maxConnections, maxBufferedBytes, onEvent`. Rules: exactly one of `socketPath` and `loopback` (`"set exactly one of socketPath and loopback"`); `socketPath` a string (type), starting with `/` (`"must be an absolute path; an abstract name has no permissions"`, type), at most 107 UTF-8 bytes (`"must be at most 107 bytes (it is <n>)"`, range); `loopback` an object with own `host` `"127.0.0.1"` or `"::1"` (type) and `port` an integer 0 to 65,535 (range); `loopback` without `trustedLocalUsers: true` (`"needs trustedLocalUsers: true; loopback is for development only"`, type) and `trustedLocalUsers: true` without `loopback` (`"trustedLocalUsers: true is for loopback only"`, type); `pool` an object, its own `onLog` a type problem `"pool.onLog: log lines go to the front, so the server takes none"` and its own `onEvent` `"pool.onEvent: set the server's onEvent, which receives the pool's events"`; `maxConnections` an integer (R8) with `floor = maxProcesses + maxQueue` read from `pool`'s own values when they are positive safe integers, else `POOL_DEFAULTS`: below `floor` `"must be at least maxProcesses + maxQueue (<p> + <q> = <floor>)"`, above 4,096 `"must be at most 4096"`, unset with `floor + 64 > 4096` `"its default maxProcesses + maxQueue + 64 (<d>) passes 4096: set maxConnections, maxProcesses or maxQueue"`, `floor > 4096` `"maxProcesses + maxQueue (<floor>) passes 4096"`, all range; default `floor + 64` (137); `acceptCap = 2 * maxConnections`; `maxBufferedBytes` an integer 16,777,216 to `Number.MAX_SAFE_INTEGER`, default 268,435,456; `onEvent` a function.

  The server's catalogue (exact copy; Opt-out is `none` for every code):
  | Code                                       | Cause                                                                                                                                                                                                                                                                                                 | Fix                                                                                                                                                                        |
  | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `gen-hash`                                 | `gen/integrity.js records integrityDigest <recorded>, but its exports hash to <computed>, so the generated files changed after the generator wrote them`                                                                                                                                              | `reinstall @restact/runner, or in a checkout run node scripts/ensure-gen.ts`                                                                                               |
  | `socket-dir`                               | `the socket's directory <dir> <why>`, `why` one of `does not exist`, `is not a directory`, `is a symbolic link`, `is owned by uid <owner>, not the server's uid <uid>`, `is writable by its group or others (mode <mode>)`, `is searchable by others (mode <mode>)`                                   | `make the directory owned by the server's user, group workerd's user's group, mode 2750, as the tmpfiles.d line d /run/restact 2750 restact-executor restact-front - does` |
  | `socket-ancestor`                          | `<path>, on the way to the socket, <why>`, `why` one of `is owned by uid <owner>, neither root nor the server's uid <uid>`, `is writable by its group or others (mode <mode>)`, `is a symbolic link owned by uid <owner>`, `takes more than 40 symbolic links to resolve`, `cannot be read (<errno>)` | `put the socket under $XDG_RUNTIME_DIR for one-user development, or in a tmpfiles.d directory under /run for production`                                                   |
  | `socket-path`                              | `<path> is a socket owned by uid <owner>, not the server's uid <uid>; it was neither connected to nor removed`, or `<path> is a <kind>, not a socket; it was not removed`                                                                                                                             | `remove it, or choose another socketPath`                                                                                                                                  |
  | `socket-in-use`                            | `a server answers at <path>`, or `after listen, <path> is not this server's socket of mode 0660 (<what>)`                                                                                                                                                                                             | `stop the other executor server, or give this one another socketPath`                                                                                                      |
  | `socket-group`                             | `the socket's group <gid> is not its directory's group <dirGid>`                                                                                                                                                                                                                                      | `set the directory's setgid bit, as mode 2750 does`                                                                                                                        |
  | `ws-missing`                               | `the ws package cannot be imported from <base>`                                                                                                                                                                                                                                                       | `install it beside @restact/runner: pnpm add ws@^8.23.2 (npm install ws@^8.23.2)`                                                                                          |
  | `ws-version`                               | `ws <found> is outside ^8.23.2; 8.23.2 fixes GHSA-w7p6-25gg-jppr and GHSA-rx28-c24h-x234` (`found` is `unreadable` when its package.json cannot be read)                                                                                                                                              | `install it beside @restact/runner: pnpm add ws@^8.23.2 (npm install ws@^8.23.2)`                                                                                          |
  | Modes print as four octal digits (`1777`). |

- [ ] Step 1 (test-engineer): Write the failing tests.
  - `server-options.test.ts`: `X4a1.01` `{ socketPath: "/run/restact/executor.sock" }` gives `listen: { k: "unix", path }`, `maxConnections: 137`, `acceptCap: 274`, `maxBufferedBytes: 268_435_456`; `{ loopback: { host: "::1", port: 0 }, trustedLocalUsers: true }` passes. `X4a1.02` every rule above with its exact text and error class: neither and both of the two; `socketPath` `1`, `"rel/x.sock"`, `"\u{0}abstract"`, a 108-byte path (and 107 passes); `loopback` host `"0.0.0.0"`, `"localhost"`, port `-1`, `65_536`, `1.5`; loopback without the statement; the statement without loopback; `pool: 1`; `pool.onLog` and `pool.onEvent`; `maxConnections` 72 (floor 73), 4,097, `"1"`; `pool: { maxProcesses: 4_000, maxQueue: 64 }` with `maxConnections` unset (default 4,128 passes 4,096) and with `maxConnections: 4_096` (passes, floor 4,064); `pool: { maxProcesses: 4_000, maxQueue: 97 }` (floor 4,097); `maxBufferedBytes` 16,777,215 and `2 ** 53`; `onEvent: 1`. `X4a1.03` three problems in one error, in the fixed order. `X4a1.04` inherited options and a throwing getter, as X3a.13 and X3a.14.
  - `server-refusals.test.ts`: `X4a1.05` one golden text per code with fixed values (header `"restact: the executor server did not start (<code>)."`, Cause, Fix, `"Opt-out: none clears this."`, `"Docs: docs/external-executor.md#<code>"`). `X4a1.06` `refuseServer([ws-missing, socket-dir, gen-hash])` lists them as `gen-hash`, `socket-dir`, `ws-missing` under `"restact: the executor server did not start: 3 preconditions failed."`, and its `code` is `gen-hash`. `X4a1.07` a value holding a newline and `"Fix:"` prints escaped on one line. `X4a1.08` an unknown code throws `TypeError("restact: not a refusal code")`.
  - `server-ws.test.ts`: fixtures in a `mkdtempSync(join(tmpdir(), "restact-ws-"))` tree, removed in `t.after`, each a `node_modules/ws` with a `package.json` (`name: "ws"`, the version, `exports: { ".": "./index.js", "./package.json": "./package.json" }`) and an `index.js` exporting `WebSocketServer`. `X4a1.09` `wsVersionOk` is true for `8.23.2`, `8.23.10`, `8.24.0`, `8.100.0`, false for `8.22.0`, `8.23.1`, `9.0.0`, `7.5.10`, `8.24.0-rc.1`, `""`. `X4a1.10` `loadWs(pathToFileURL(join(root, "x.js")))`: 8.23.2 and 8.24.0 give `ok` with `version`; 8.22.0, 8.23.1 and 9.0.0 give `ws-version` with `found` the version; a `package.json` that is not JSON, and one without `version`, give `ws-version` with `found: "unreadable"`; no `node_modules/ws` gives `ws-missing` naming the base. No fixture's `index.js` is imported when the version is refused (it would throw if it were).

- [ ] Step 2 (test-engineer): Run the three files. Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] Step 3 (ts-engineer): Implement the three files and `POOL_DEFAULTS` to the Interfaces. `loadWs` imports `ws` only after its version passes.

- [ ] Step 4 (ts-engineer): Run the three files (expected: PASS) and `test/process-options.test.ts` (expected: PASS unchanged); root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (ts-engineer): Commit. Paths: `packages/runner/src/process/options.ts packages/runner/src/node/external/options.ts packages/runner/src/node/external/refusals.ts packages/runner/src/node/external/ws.ts packages/runner/test/server-options.test.ts packages/runner/test/server-refusals.test.ts packages/runner/test/server-ws.test.ts`. Subject: `feat(runner): the executor server's options, refusals and ws check (ADR 0042 X4a)`.

- [ ] Step 6 (code-reviewer): Review against section 10's server table, R1 and R8: every row and text, the floor arithmetic, `ws` never imported below 8.23.2, nothing added to `package.json`.

---

### Task 13: X4a-2, the socket checks and the server's start

Files:

- Create: `packages/runner/src/node/external/socket-path.ts`, `packages/runner/src/node/external/server.ts`
- Test: `packages/runner/test/server-socket-walk.test.ts` (pure), `packages/runner/test/server-start.test.ts` (live, Linux)
- Docs (docs-keeper): `docs/external-executor.md` (the server's codes)

Interfaces:

- Consumes: Task 12 (`checkServerOptions`, `Listen`, `refuseServer`, `ServerRefusal`, `loadWs`, `WsLoad`), Task 2 (`StartForwardingPool`, `ForwardingPool`, `Containment`), Task 4 (`integrityDigestOf`).
- Produces:

  ```ts
  // src/node/external/socket-path.ts
  export const MAX_LINKS = 40;
  export type LstatRecord = { path: string; kind: "dir" | "link" | "socket" | "file" | "other" | "missing" | "error"; uid: number; gid: number; mode: number; errno?: string };
  export type SocketWalk = {
    socketPath: string;
    dir: LstatRecord;                      // the configured directory, dirname(socketPath), read with lstat
    real: string;                          // that directory resolved
    passed: readonly LstatRecord[];        // every directory and link met while resolving, in order, link targets included
    tooManyLinks: boolean;
    at: LstatRecord;                       // join(real, basename(socketPath)), read with lstat
  };
  export type WalkFs = { lstat(p: string): Promise<LstatRecord>; readlink(p: string): Promise<string> };
  export function gatherSocketWalk(socketPath: string, fs: WalkFs): Promise<SocketWalk>;
  export type WalkVerdict = { refusals: readonly ServerRefusal[]; existing: "none" | "own-socket" };
  export function checkSocketWalk(walk: SocketWalk, uid: number): WalkVerdict;
  // src/node/external/server.ts
  export type ExecutorServer = { readonly address: string | Readonly<{ host: string; port: number }>; readonly containment: Containment; readonly connections: Readonly<{ open: number; refused: number }>; close(): Promise<void> };
  export type Listener = { address(): string | { host: string; port: number }; close(): Promise<void> };
  export type ServerDeps = {
    uid(): number;
    fs: WalkFs & { unlink(p: string): Promise<void>; chmod(p: string, mode: number): Promise<void> };
    probe(path: string, timeoutMs: number): Promise<"answers" | "silent">; // a connect, bounded by timeoutMs
    loadWs(): Promise<WsLoad>;
    ownDigest(): Promise<{ recorded: string; computed: string }>;
    startPool: StartForwardingPool;
    listen(at: Listen, acceptCap: number): Promise<Listener>;
  };
  export const PROBE_MS = 1_000;
  export function startServerWith(options: unknown, deps: ServerDeps): Promise<ExecutorServer>;
  export const defaultServerDeps: ServerDeps;
  ```

  `gatherSocketWalk` resolves `dirname(socketPath)` one component at a time from `/`, reading each with `lstat` and pushing it to `passed`. A link is pushed, read with `readlink`, and its target (relative to the directory that holds it) is resolved the same way, with the components still to go appended. After 40 links it stops with `tooManyLinks`. A component that is missing or unreadable is pushed with kind `missing` or `error` and ends the walk. It writes nothing and connects to nothing.
  `checkSocketWalk` is pure. A directory in `passed` other than the resolved socket directory refuses `socket-ancestor` unless its owner is 0 or `uid` and `mode & 0o022` is 0 (the sticky bit does not help). A link refuses `socket-ancestor` unless its owner is 0 or `uid`; its mode is ignored. `error` and `tooManyLinks` refuse `socket-ancestor`. `dir` of kind `link` refuses `socket-dir` (`is a symbolic link`). The resolved directory refuses `socket-dir` when missing, not a directory, owned by another uid, `mode & 0o022`, or `mode & 0o001`. `at`: missing gives `existing: "none"`; a socket of `uid` gives `"own-socket"`; a socket of another uid, or any other kind, refuses `socket-path`.
  `startServerWith`, in order: `checkServerOptions` (its error unchanged); `loadWs`, `ownDigest` (unequal is `gen-hash` with both values) and, for a Unix path, `gatherSocketWalk` and `checkSocketWalk`, collected into one `refuseServer` rejection; for `own-socket`, `probe(path, PROBE_MS)`: `answers` refuses `socket-in-use`, `silent` unlinks the file; `startPool(options.pool, { extraReachTargets: [real] })` (`[]` for loopback), whose rejection passes unchanged; `listen(listen, acceptCap)`; for a Unix path `chmod(path, 0o660)` then one `lstat`: not a socket of `uid` with mode 0660 refuses `socket-in-use`, a `gid` other than the directory's refuses `socket-group`, and either closes the listener and the pool before rejecting. Until X4b the listener answers every request 404. `close()` closes the listener, then the pool. `defaultServerDeps` uses `node:fs/promises`, `node:net` and `node:http`, `loadWs(import.meta.url)`, `integrityDigestOf(gen)`, and a `startPool` that rejects with `Error("restact: the executor server needs ADR 0024 slice 7's forwarding pool")` until X4b replaces it.

- [ ] Step 1 (test-engineer): Write the failing tests.
  `server-socket-walk.test.ts`, over built records (uid 1000, root 0; `d(path, uid, mode)`, `l(path, uid)` helpers in the file):
  - `X4a2.01` `/run` 0755 root, `/run/restact` 2750 owned by 1000, socket missing: no refusal, `existing: "none"`.
  - `X4a2.02` an ancestor 1777 root (as `/tmp`), 1770 root, 0775 root, 0755 owned by 1001: each `socket-ancestor` naming that path and its `why`.
  - `X4a2.03` a link ancestor owned by 1001: `socket-ancestor` `is a symbolic link owned by uid 1001`; the same link owned by 0 with mode 0777 passes.
  - `X4a2.04` a link whose target passes through a second link held in a directory of mode 0777: `socket-ancestor` for that directory; `/var/run -> /run` with every record root 0755 passes.
  - `X4a2.05` the resolved directory missing, a file, owned by 1001, 0770, 0751: `socket-dir` with the five `why` texts; `dir` a link: `socket-dir` `is a symbolic link`.
  - `X4a2.06` `at` a socket of 1001: `socket-path` naming owner 1001; a file, a directory and a link: `socket-path` naming the kind; a socket of 1000: `existing: "own-socket"`.
  - `X4a2.07` `tooManyLinks` and an `error` record (`EACCES`): `socket-ancestor`.
  - `X4a2.08` two failures at once (an ancestor and the directory) give both refusals.
  - `X4a2.09` `gatherSocketWalk` over a fake `WalkFs`: `/a/l/x.sock` with `/a/l -> ../b/c` records `/`, `/a`, `/a/l`, `/b`, `/b/c` in that order, with `real: "/b/c"`; a cycle of two links stops after 40 with `tooManyLinks: true`; the fake records no write and no connect.
    `server-start.test.ts` (live; skipped with a message off Linux or without `XDG_RUNTIME_DIR`; each test makes `base = mkdtempSync(join(process.env.XDG_RUNTIME_DIR, "restact-x4-"))`, chmods it 0700 and removes it in `t.after`; `defaultServerDeps` with `loadWs` replaced by an ok fake and `startPool` by a fake `ForwardingPool` that records `close` and its `extraReachTargets`):
  - `X4a2.10` `socketPath: join(base, "x.sock")` starts; the socket exists, owned by the process uid, mode 0660, group the directory's; `address` is the path; `extraReachTargets` is `[base]`; a request answers 404; `close()` closes the listener, then the pool.
  - `X4a2.11` chmod-built directories: `base/a` 0775 holding `b` 0700 holding the socket refuses `socket-ancestor`; `base/a` 1777 the same; `base/s` 0750 passes; `base/s` 0751 refuses `socket-dir`. Nothing listens after a refusal (the socket path is absent).
  - `X4a2.12` a stale socket: a child `process.execPath -e` that listens on the path and is sent SIGKILL (bounded by `t.after` and 10 s) leaves the file; the start removes it and listens.
  - `X4a2.13` an answering socket (a `net.createServer` of the test on the path) refuses `socket-in-use` and the file and the test's server stay.
  - `X4a2.14` a regular file and a symbolic link at the path refuse `socket-path` and stay.
  - `X4a2.15` `socket-group`: when `process.getgroups()` has a second group, `base/s` chgrp'd to it with mode 0750 and no setgid refuses `socket-group` after listen, closes the listener and calls the pool's `close`; with fewer than two groups the test skips with that reason. With mode 2750 it passes.
  - `X4a2.16` one rejection for several problems: `ownDigest` unequal, `loadWs` `ws-missing` and a 0751 directory give `gen-hash`, `socket-dir` and `ws-missing` in that order, and `startPool` was not called.
  - `X4a2.17` a `startPool` that rejects: the same error object rejects the start, and nothing listens.
  - `X4a2.18` `loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true` starts with `address.port > 0` and walks no path.
  - `X4a2.19` options errors reject before `loadWs` runs.
  - `X4a2.20` (Review focus 5) a read-only walk of `join(process.env.XDG_RUNTIME_DIR, "restact-x4-probe.sock")` with the real `lstat` and `readlink` gives no refusal and `existing: "none"` (skipped with that reason if the probe name exists). It creates nothing.

- [ ] Step 2 (test-engineer): Run `pnpm exec node --test test/server-socket-walk.test.ts` and `systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300 pnpm exec node --test test/server-start.test.ts`. Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] Step 3 (ts-engineer): Implement both files to the Interfaces.

- [ ] Step 4 (ts-engineer): Run both as in Step 2 (expected: PASS), then root `pnpm -r typecheck` and `pnpm lint`.

- [ ] Step 5 (docs-keeper): `docs/external-executor.md` gains one heading per server code with its anchor, cause and fix from Task 12's table, and the directory recipe of section 7 (the `tmpfiles.d` line, `setfacl -b -k /run/restact`, two users).

- [ ] Step 6 (ts-engineer): Commit. Paths: `packages/runner/src/node/external/socket-path.ts packages/runner/src/node/external/server.ts packages/runner/test/server-socket-walk.test.ts packages/runner/test/server-start.test.ts docs/external-executor.md`. Subject: `feat(runner): the executor server's socket checks and start order (ADR 0042 X4a)`.

- [ ] Step 7 (code-reviewer): Review against section 7's bullets and the matrix's Trust rows that X4a owns: a socket of another user is never connected to or removed, nothing under `/tmp` is used, every probe is bounded, and the start order is options, checks, pool, listen, mode.

---

## Later, blocked on ADR 0024 slices 6c/7/8

- X4b, the server's connections and the `./process/server` entry's internals: waits for slice 7, which builds `createProcessPool` and its forwarding mode; it adds `ws` 8.23.2 as an optional peer and a devDependency (the workspace override is already 8.23.2, https://github.com/restact/restact-js/pull/620), replaces `defaultServerDeps.startPool`, and appends the open-file code.
- X5, the reach target (`extraReachTargets`, `socket-in-sandbox`, `reach-socket`): waits for slices 6a to 6c and 7.
- X6, end to end in workerd and under miniflare, then the two `package.json` exports: waits for slice 8's images, X4b and X5.
- X6b, the external leg of the contract job: waits for X6 and slice 9's process-pool leg.
- X7, the docs close (README rows, `docs/external-executor.md` complete, the tracker at https://github.com/restact/restact-js/issues/1): waits for X6.
