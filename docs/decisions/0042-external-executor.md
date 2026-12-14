# 0042. External executor

Status: Proposed 2026-12-13 for [#319](https://github.com/restact/restact-js/issues/319), under [ADR
0023](0023-executor-family.md) (executor family), building on [ADR 0024](0024-process-executor.md) (process executor)
and [ADR 0026](0026-dynamic-workers-executor.md) (Dynamic Workers executor). Written against main 769f74c. Nathan Byrd
ruled on #319, 2026-12-13: before release the executor runs on the same machine as `workerd` and is reached over a Unix
socket, with loopback TCP only where a socket cannot be used; a remote executor is investigated after release in
[#607](https://github.com/restact/restact-js/issues/607); and the design follows approach A (Approaches). Nathan Byrd
ruled on this record, 2026-12-14 (R1 to R6, under Rulings); it stays Proposed until the expert board has reviewed it
(R4). "Ruling N" alone is one in ADR 0023's list; R1 to R6 are this record's. Proposals are gathered under Proposals.

## Context

Self-hosted `workerd` and `wrangler dev` enforce no `cpuMs`, and their clocks advance during synchronous code, so a loop
holds the process and nothing in it ends the loop (#16). The Dynamic Workers driver therefore reports `preempts: false`
there and `createCore` refuses untrusted verbs (ruling 28, ADR 0026 section 11). Ruling 29 leaves self-hosted workerd
with no untrusted path and names this design a release item. Untrusted is the default (ruling 6), so a runtime without
an untrusted path is a release gap.

ADR 0024's process executor ends a child at its limit by a clock that keeps time, bounds its memory, and contains an
engine escape in a tested preset. It runs on Node on Linux. This record runs it beside workerd as a separate Node
process, the executor server, and gives workerd a driver, the external front, that reaches the server through a service
binding. No verb runs in workerd's process.

Covered: self-hosted `workerd` on Linux, with the executor server on the same machine under any preset ADR 0024 starts;
development under miniflare's API with the same binding, and under `wrangler dev` through a loopback URL once slice XW
has measured it (section 11, R2). Not covered: hosted Cloudflare, which keeps ADR 0026 (a hosted Worker cannot reach a
local socket); a binding in wrangler's config, which has none for an external address (section 11; an upstream request
is [#612](https://github.com/restact/restact-js/issues/612)); a server on macOS or Windows, which `createProcessPool`
refuses (ruling 4); a remote executor (#607). Node, Deno and Bun hosts keep the pool and the process executor.

The server wraps `createProcessPool`, which ADR 0024 slice 7 builds. At 769f74c it is not built: `src/process/` and
`src/node/process/` hold the codec, the limit shell, the presets and the proof (slices 5 and 6). Slices X1 to X3 below
may be built before slice 7 lands, against the pool interface section 10 defines (orchestrator's call, 2026-12-13); X1
also waits for the expert board (R4), and X4 onward wait for slice 7.

Evidence labels follow ADR 0026. Measured is the probe of 2026-12-13 listed under Evidence. By reading is source or
documentation. Unmeasured is neither.

## Decision

### 1. Shape

| Part                                                              | What runs there                                                                                                                                                | Holds                                                                                                            | Never holds                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Front: `createExternalDriver`, in the host's Worker               | The core; the driver's front half: one socket per call, the deadline timer, import service through ADR 0023 section 3's dispatch module, outcome re-derivation | Stores, secrets, the principal provider, the app's bindings; `EXECUTOR`, a service binding to an external server | Verb code                                         |
| Server: `startExecutorServer`, a Node process on the same machine | A `createProcessPool` pool, the socket listener, one connection per call                                                                                       | The pool and its children                                                                                        | Stores, secrets, bindings, any caller's authority |
| Child                                                             | One job (ADR 0024 section 2)                                                                                                                                   | Its call's input                                                                                                 | Everything else                                   |

The front holds the caller's authority, as in ADR 0026. An import the verb calls travels from the child to the server to
the front, and the front serves it with the closure the core built for that frame. The server holds nothing to serve it
with.

A working example, illustrative throughout. The workerd config binds the front to the server's socket:

```capnp
# config.capnp, illustrative
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "app", worker = (
      compatibilityDate = "2026-10-01",
      modules = [(name = "worker.js", esModule = embed "dist/worker.js")],
      bindings = [
        (name = "EXECUTOR", service = "restact-executor"),
        # the app's stores and secrets, as it needs them
      ],
    )),
    (name = "restact-executor", external = (address = "unix:/run/restact/executor.sock", http = ())),
  ],
  sockets = [(name = "http", address = "*:8080", http = (), service = "app")],
);
```

The server runs as a user of its own with an empty environment:

```ts
// executor.ts, illustrative
import { startExecutorServer } from "@restact/runner/process/server";

const server = await startExecutorServer({
  // Its directory: owned by the server's user, group of workerd's user, mode 2750 (section 7).
  socketPath: "/run/restact/executor.sock",
  pool: { memoryLimitBytes: 1024 * 1024 * 1024 }, // createProcessPool's options; the bubblewrap preset by default
});
console.log(server.containment); // printed at boot (ruling 20)
```

The front builds its driver inside a handler, because the handshake is I/O and workerd refuses I/O at global scope:

```ts
// worker.ts, illustrative
import { createExternalDriver } from "@restact/runner/workerd/external";
import { makeApp } from "./app.ts"; // createCore and the Hono adapter, as in packages/hono/README.md

let app;
export default {
  async fetch(req, env, ctx) {
    app ??= createExternalDriver({ binding: env.EXECUTOR })
      .then((runner) => makeApp(runner, env))
      .catch((e) => {
        app = undefined; // the next request tries again
        throw e;
      });
    return (await app).fetch(req, env, ctx);
  },
};
```

The host sets no `trustedVerbs`: the driver reports `preempts: true` (section 6). The core and the Hono and Express
adapters do not change; the driver is a runner like the others.

### 2. The wire

The two halves exchange a byte stream of frames in ADR 0024 section 3's layout: a u32 length, a u8 type, a u32 id, then
typed fields, decoded only from the frame's row and the WIT type table, UTF-8 decoded fatally, records with a null
prototype, no JSON and no V8 deserializer. The same frame reader (`process/reader.ts`) and field codec
(`process/wire.ts`) serve it. Each half reads the other as hostile: the server reads a client it knows only by the
socket's permissions, and the front reads a server that an escaped verb may control (Threat model).

The carrier is one WebSocket per driver call, opened through the binding, or in the URL form through the global `fetch`
(section 10), with `GET /v1/call` and `Upgrade: websocket` (approach A, ruled). The server's WebSocket is `ws` 8 (R1).
Each WebSocket message is binary and carries the next bytes of the stream. Message boundaries mean nothing: a frame may
span messages and a message may hold several frames. A sender cuts its messages at 1 MiB; a receiver ends the connection
on a text message or a message over 1 MiB. The front sets `binaryType = "arraybuffer"`, because at compatibility date
2026-10-01 workerd otherwise delivers binary messages as `Blob` (measured). workerd refuses an incoming message over 32
MiB with close code 1009 (measured), so without the cut a 64 MiB outcome could not reach the front.

| Direction       | Tag  | Frame   | Fields                                                                                                   | Cap         |
| --------------- | ---- | ------- | -------------------------------------------------------------------------------------------------------- | ----------- |
| server to front | 0x41 | hello   | the hello record, below                                                                                  | 32 KiB      |
| front to server | 0x83 | job     | the job record, below                                                                                    | 64 MiB      |
| server to front | 0x03 | call    | ADR 0024's import request: interface, function, WIT-typed arguments                                      | 64 MiB      |
| front to server | 0x82 | result  | ADR 0024's reply: `ok` with a WIT-typed value, `refuse` with a code and a message, `unsupported`, `host` | 64 MiB      |
| server to front | 0x04 | log     | ADR 0024's log line: stream, level, the raw line cut just past 4 KiB                                     | as ADR 0024 |
| server to front | 0x05 | done    | ADR 0024's outcome, read with the `expect` of the job's operation                                        | 64 MiB      |
| server to front | 0x42 | refused | one reason: `closed`, `queue-full`, `backoff`, `start-failed`, `bad-job`                                 | 64 bytes    |

Tags 0x03, 0x04, 0x05 and 0x82 are ADR 0024's, decoded by the same functions. The job takes a tag of its own, 0x83,
because its record differs from the child's job (0x81), so a child never parses one and the server never mistakes one
for the other. The hello and refused frames take a new range, 0x40 to 0x4f, that every other decoder refuses.

The hello record: `wire` (u32, 1); `auth` (an enum whose only case is `none`, the seam #607 fills); `transport` (`unix`
or `loopback`); `pin` and `integrityDigest` (strings: the `pin` export of `gen/integrity.js`, which `front.ts` reports
as `wasmVerbs.pin` and the core records wasm artifacts under, and a digest over that file's exports, which covers every
runner and compiler hash; the process child's hello, which ADR 0024 section 2 gives a `gen/integrity.js` digest, carries
the same value); `memoryLimitBytes` (safe integer); `maxMemoryBytes`, `maxComponentBytes` and `maxOutputBytes` (u32);
and `containment`, the pool's report (ADR 0024 section 1) in a fixed shape: `preset` (`bubblewrap`, `uid`, `operator` or
`none`), `presetVersion` (at most 64 bytes), `reach` (`test`, `floor` or `skip`, as `process/options.ts` names them),
`uncontained` (bool) and `notContained` (at most 32 strings of at most 256 bytes).

The job record: `op` (`invoke`, `validate`, `compile` or `wasm-invoke`, one per driver call); `source` (invoke,
validate); `input` (invoke, wasm-invoke); `component` and `recompile` (compile); `artifact`, `expectedSha256`, `fuel`
and `memoryBytes` (wasm-invoke); `http`; `heapBytes` (optional u32); `log` (whether the core gave a sink); `ms` (f64,
the time left on the front's clock when the job is sent; invoke and wasm-invoke only); `tree` (optional record of
`token`, `tenant` and `nested`, read by `parseTree` on both sides); `correlationId` (optional, at most 256 bytes). A
field that does not belong to the job's `op` is `bad-job`.

The stream rides any ordered, reliable byte transport. The WebSocket over a Unix socket is the release carrier; over
loopback TCP it serves development only (R3). #607 adds TLS and authentication at the carrier: the upgrade request's
headers, which workerd's `injectRequestHeaders` can set from the config without the Worker seeing them (by reading
`workerd.capnp`), and the hello's `auth` field. No frame changes. At this record the server reads no header but the
upgrade's, and `auth` is always `none`.

### 3. One call

1. The core calls
   `driver.invoke(source, input, { deadlineMs, signal, imports, onLog, heapBytes, tree, correlationId, http })`.
2. The front fixes `deadlineAt = performance.now() + deadlineMs`, arms a timer at `deadlineAt`, listens to `signal`, and
   makes the call's state: a dispatch (`createDispatch`, ADR 0023 section 3), a frame reader, and a settled flag. While
   the front backs off after a failed connect (section 8), the call is `unavailable` with `retryAfterMs` and nothing is
   sent.
3. It calls `binding.fetch("http://restact-executor/v1/call", { headers: { Upgrade: "websocket" } })`, or in the URL
   form the global `fetch` of `<url>/v1/call` with the same header and `redirect: "manual"`. A rejection, a status other
   than 101, or a response without `webSocket` is a failed connect: `unavailable`, nothing ran. A missing socket file
   makes `fetch` reject (measured).
4. It accepts the socket, sets `binaryType`, and reads the hello under the call's own deadline. The hello's pinned facts
   must equal those the front pinned at construction (section 6); if they differ the call is `unavailable` with the
   operator's text and no `Retry-After`, and no job is sent.
5. It sends the job, with `ms = deadlineAt - performance.now()` for an invoke; with no time left it settles `timeout`
   and sends nothing. Once sent, the job counts as handed over.
6. The server decodes and checks the job (section 10) and calls the pool in forwarding mode (section 10):
   `pool.invoke(source, input, { deadlineMs: ms, signal, heapBytes, tree, correlationId, http })` with `signal` aborted
   when the connection closes, one forwarder that answers every checked import request, and the log lines handed raw.
   `validate`, `compile` and `wasm-invoke` map to the pool's calls of the same name.
7. Each import the verb calls passes the pool's own checks in the server (ADR 0023 section 3) and reaches the forwarder,
   which sends a call frame and waits for the result frame. The pool hands the reply to the child unchanged and records
   its pair as handed. In forwarding mode the pool appends no `remainingMs` to `compose`.
8. The front passes each frame from the server through its own dispatch: ids, one request at a time, WIT names and
   argument types, 64 log lines, and `escapeAndCut` once on each raw line. It serves a call with the frame's own
   closure, appending `remainingMs` from its own clock to `compose`, answers `unsupported` for a function the frame's
   imports do not hold as an own property, and replies with a result frame. A reply that does not fit 64 MiB ends the
   call `host-error`.
9. The server sends `done` with the pool's outcome and closes the socket with code 1000, or sends `refused` if the pool
   refused before a child got the job.
10. The front re-derives `minted` (section 8) and settles. If its timer or the signal fires first, it settles `timeout`
    and closes the socket; the server aborts the pool call, and the pool kills the child at once.

After the front settles it reads nothing more from that socket: no import is served, no log line reaches the sink, and a
late frame is dropped (promise 3).

The socket is the call's identity. The server routes a child's frames only to the connection that brought its job, and
ending one call closes one socket (promise 4). One socket per call also keeps each I/O object inside the request that
made it, which workerd requires (by reading Cloudflare's documentation; not run here).

Measured on the hop between front and server: 4.6 to 6.3 ms to open a socket, make one round trip and close it, and 0.17
to 0.55 ms a round trip on an open socket. So N imports add about N times 0.5 ms to the process executor's own costs:
the pipe between server and child, which ADR 0024 slice 7 measures, and a start of about 200 ms of CPU per child.

### 4. A composed tree

A parent's `compose` import travels to the front, where the core's compose closure calls `driver.invoke` for the child
with the same `tree`. The front opens a second socket and the server's pool runs the child frame in a new child process.
The parent's child process stays blocked in its import read, so the pool counts it against `maxProcesses` and not
against `size` (ADR 0023 section 3). Rule 3's one call at a time holds at both dispatch modules: the pool's refuses a
second request from the blocked parent, and so does the front's.

The tree's token and tenant ride the job, so the pool applies ruling 33's per-key share across every connection and
every front that reaches the server. A depth-8 tree holds 8 children and 8 sockets, and ADR 0024's sizing,
`maxProcesses` about 8 per concurrent tree, applies unchanged.

A tree's sockets all belong to the incoming request that started it, and self-hosted workerd opens every one without
waiting. Measured with workerd 1.20261029.1 and under miniflare 4.20260730.0: one request opened 32 WebSockets through
the binding, one at a time and all together, held them open and made a round trip on each; no open waited, and 300 more
opened and closed in turn while 8 stayed open (Evidence). `workerd.capnp` has no setting that limits a request's
connections or subrequests. Through the URL form's global `fetch` under `wrangler dev` it is unmeasured; slice XW
measures it. Rule 3 allows one outstanding import per frame, so a tree holds at most one socket per level, and a depth-8
tree's eighth socket opens while its seven ancestors hold theirs. Hosted Workers queue a request's connections past six
(Cloudflare's published limit; not run here). A hosted front is outside this record (Context); one would need a tree's
frames multiplexed over one socket.

Each frame's deadline is at most the tree's (ADR 0022). At the tree deadline every frame of the tree settles `timeout`
on the front's clock and closes its socket, and the server's pool kills each child.

### 5. Where the deadline lives

- The front's clock decides the outcome. Self-hosted workerd's clock advances during synchronous work (ADR 0026 section
  11), and the front runs no guest code, so no verb holds up its timers. The front mints every `timeout`, as every
  driver does (`timeout` is not in `RUNNER_CODES`): at `deadlineAt` or an abort of `signal` for an invoke, and at the
  driver's 10 s (`VALIDATE_MS`) for `validate` and `compile`.
- The server's clock ends the guest. The pool arms the limit at `ms` from the job's arrival, on Node's monotonic clock,
  and kills the child when it passes (ADR 0024 section 8). The front's close at its own limit reaches the server first,
  because the server's limit starts later by the job's transit; either ends the child. The child's `RLIMIT_CPU` of 300 s
  (ADR 0024 section 2) is the last stop if the server stalls.
- `remainingMs` comes from the front's clock (section 3, step 8), and the core computes a composed child's `deadlineMs`
  from the request deadline on that clock.
- No deadline lives in the child.

ADR 0026's guards and this driver:

- Ruling 26 (isolates reused only within a tenant's slots) has no counterpart. One job per child (ruling 1) reuses
  nothing.
- Ruling 27 (slots named per root principal and held by Durable Objects) has no counterpart. The machine-wide bounds are
  the pool's: `size`, `maxProcesses`, `maxQueue`, `maxQueuedBytes`, and ruling 33's share by the tree's tenant, which
  holds across all front isolates and workerd processes that reach one server. The core's admission (ADR 0036) counts
  per front isolate, as ADR 0023 section 8 says for workerd.
- Ruling 28's frozen-clock probe is replaced for this driver by section 6's handshake. The probe asks whether the
  platform ends a loop. Here the server ends it, so the question is whether a server that proved its limits answers on
  this binding.
- The kill-rate backoff (ADR 0026 section 10, W7a) and the budget ledger (W7b, W7c) have no counterpart. They guard a
  bill per child second and the platform's abuse thresholds; a self-hosted child costs CPU on the operator's machine,
  bounded by the pool's ceilings and its failed-start backoff. The driver takes no `budget` option.
- `cpuMs` has no counterpart: the pool ends a child by a clock that keeps time.

### 6. When the driver reports `preempts`

`createExternalDriver` returns a promise. It resolves only after a handshake: one socket, the server's hello read within
5 s, and these checks. Each failure rejects with a stable `code`, the values read and the fix, and the socket is closed:

1. The binding, or the URL, answers the upgrade with 101 and a `webSocket` (`external-unreachable` for a rejection,
   `external-upgrade` for another status, the status named).
2. The first frame is a hello that decodes within its cap (`external-hello`).
3. `wire` is 1 and `auth` is `none` (`external-wire`; fix: run the server and the front from one `@restact/runner`
   version).
4. `pin` and `integrityDigest` equal the front's own, imported from `gen/integrity.js` as `front.ts` imports `pin` today
   (`external-pin`). The core records artifacts under a pin, and must never record one compiler's hash under another's
   (ADR 0015 section 6).
5. `transport` is `unix`, or the front sets `localUsersTrusted: true` (`external-loopback`).
6. `containment.uncontained` is false, or the front sets `uncontained: true` (`external-uncontained`, R5; fix: start the
   server under a preset, or state `uncontained: true` on the front too). A front whose operator has not said so never
   runs verbs on an uncontained server.
7. `memoryLimitBytes` is within ADR 0024's range, `maxOutputBytes` is 67,108,850, and the other caps are within the
   process executor's (`external-hello`).
8. The call is made inside a request (`external-global-scope`, which names the fix: build the driver in a handler).

On success the driver reports `preempts: true`, `asyncImports: true`, `heapCap: true` and `httpFrames: true`;
`memoryLimitBytes`, `maxOutputBytes` and `wasmVerbs`' `pin`, `maxComponentBytes` and `maxMemoryBytes` from the hello;
and a frozen `containment` copied from it, never put in discovery, `/openapi.json` or a response. It reports no
`fuelClamp`, as the process executor reports none. A pool exists only once its proof passed (ADR 0024 section 6), and
the server listens only after its pool has started, so a hello is the server's statement that its limits were proven.
The front cannot check that beyond the facts the hello carries.

The driver pins every hello field except `presetVersion` and `notContained`, which change with a bubblewrap upgrade and
stay informational. Every call reads a hello first (section 3, step 4). A call whose hello differs in a pinned field
ends `unavailable` before the job is sent, with the operator's text, "the executor server changed since this front
started: restart the front, or start the server with its former options", no `Retry-After`, and a `start-failed` event
classified `server-changed`. A server restarted with the same options and package answers the same facts, and calls go
on.

So the driver fails closed on every error: a missing socket file, nothing listening, a refused upgrade, a late or
malformed hello, a version, pin or digest that differs, a loopback server without the statement, an uncontained server
without the front's statement, a call at global scope. Before construction each one rejects the promise, and no driver
exists to report `preempts`. After construction each one ends a call `unavailable` with no job sent.

### 7. Trust

The socket is the boundary between the front, which holds every caller's authority, and the server, which holds none.

Whoever can connect can submit jobs that skip the core's policy, admission and tenant limits: they run arbitrary code
under the pool's limits and can hold the pool's places. They gain no caller's authority, because the server holds no
store, secret or binding, and a job's imports reach only the connection that submitted it. So the socket is for the
front alone, and the server enforces that through the file system before it listens:

- `socketPath` is absolute, at most 107 bytes, and never abstract. A `unix-abstract:` name has no permissions, and the
  server never listens on one.
- Its directory exists, is a directory and not a symbolic link, is owned by the server's user, is not writable by group
  or others, and is not searchable by others. Every ancestor is owned by root or the server's user and is not writable
  by group or others unless it carries the sticky bit.
- After `listen` the server sets the socket's mode to 0660. The directory's group names who may connect: workerd's user
  and no other. The docs' recipe is `install -d -m 2750 -o restact-executor -g restact-front /run/restact`, or one user
  for both halves and mode 0700, at the cost the Threat model states.
- A path that exists as a socket owned by the server's user, with nothing answering a connect, is removed and replaced;
  Node's `listen` otherwise fails on it with `EADDRINUSE` (measured). A path that answers refuses the start
  (`socket-in-use`). Any other kind of file refuses it (`socket-path`) and is never removed.
- The path lies outside every directory a preset binds into its children: the package root and the `/usr` paths of
  `bwrapArgv` (`socket-in-sandbox`). The reach test gains the socket as a target: a canary must find the path absent or
  not writable and its directory not searchable (`reach-socket`, an amendment to ADR 0024 section 4). Under bubblewrap
  the path is outside the child's mount namespace; under the uid preset a slot's uid is "others" to the directory. Under
  `uncontained` the child runs as the server's user and can connect, and the reach test is skipped, as ADR 0024 has it.

The server runs as a user of its own, never root (the pool refuses a root host, ADR 0024 section 7). One user for both
halves works, at a cost: under `uncontained` an escape owns the server's user, and with one user it would own workerd's
process, config and secrets too, so the docs run two users. The server runs with an empty environment and takes no
option that names a store, a secret or a binding.

The server's frames are hostile to the front even under a preset: an escaped verb there controls only its own child's
stdout, which the server decodes as hostile, but an escape that owns the server forges frames on every open socket
(Threat model).

The front connects to whatever listens at its configured address and cannot inspect the path, so whoever can write the
socket's directory, or with loopback bind the port first, can stand in for the server (Threat model). The directory
checks keep the first to the server's user and root; loopback needs a named statement on both halves and serves
development only (R3), and the URL form takes only a literal loopback address and follows no redirect (section 10).

### 8. Loss and codes

| Event                                                                                                                                                              | Code                                                                                                                                                                          | Core's answer                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A failed connect: no socket file, nothing listening, an upgrade refused or answered 503 (the server's `maxConnections`)                                            | `unavailable`                                                                                                                                                                 | 503, nothing ran. The front starts nothing for 1 s, doubling to 30 s and reset by a good hello, and refuses calls meanwhile with `retryAfterMs` set to the time left |
| A hello that is late, malformed, or off the pinned facts                                                                                                           | `unavailable`                                                                                                                                                                 | 503, nothing ran; for facts that differ, the operator's text and no `Retry-After`                                                                                    |
| `refused`, before any call or log frame                                                                                                                            | `unavailable`, with the front's own text for the reason                                                                                                                       | 503, nothing ran, `Retry-After: 1`                                                                                                                                   |
| `refused` after a call or log frame                                                                                                                                | `host-error`                                                                                                                                                                  | 500; `protocol-breach`, `security: true`                                                                                                                             |
| The socket closes or fails after the job was sent and before `done`: a server restart, a killed server                                                             | `host-error`                                                                                                                                                                  | 500, may have written; an `executor-lost` event                                                                                                                      |
| A frame that breaks the protocol: undecodable, over its cap, a wrong id, a request while one is outstanding, a 65th log line, a text message, a message over 1 MiB | `host-error`                                                                                                                                                                  | 500; `protocol-breach`, `security: true`                                                                                                                             |
| `done` with `unavailable`                                                                                                                                          | `host-error` (ruling 30)                                                                                                                                                      | 500                                                                                                                                                                  |
| `done` with `timeout`, the front's clock at or past the limit                                                                                                      | the front's own `timeout`                                                                                                                                                     | 504                                                                                                                                                                  |
| `done` with `timeout` before the limit                                                                                                                             | the claim, with `minted: false`                                                                                                                                               | as ADR 0023 section 3 for a claimed code                                                                                                                             |
| `done` with any other code                                                                                                                                         | `minted` re-derived: a pair the front handed in this call, the `unsupported-feature` pair among them, or `trap`, `memory-limit`, `host-error`, `RUNNER_CODES` or `WASM_CODES` | as ADR 0023 section 3                                                                                                                                                |
| The front's timer or the signal                                                                                                                                    | `timeout`                                                                                                                                                                     | 504; the socket closes and the pool kills the child                                                                                                                  |
| `close()`                                                                                                                                                          | calls not yet sent `unavailable`; calls in flight run to their own deadline, as the pool's `close` does                                                                       | 503 for the first                                                                                                                                                    |

Nothing ran when the job frame was not sent, or when the server refused it before a child got it. Once the job is sent
the front cannot see whether a child started, so every later loss is a lost executor (ADR 0023 section 5). The front
knows one thing more: every write a verb makes goes through an import that the front serves, so a call that served no
import wrote nothing, whatever the server claims. This record does not use that to call more losses "nothing ran"; ADR
0023 section 5's split stays as it is for every driver.

A server restart ends the calls in flight `host-error`, and their children end with the server: bubblewrap's
`--die-with-parent` ends them under that preset; under the uid preset the helper ends every slot at end of file (ADR
0024 section 8); otherwise a waiting child reads end of file and exits, and `RLIMIT_CPU` ends a looping one. New calls
are `unavailable` while nothing listens, and go on once the restarted server's hello matches.

`Retry-After`: the front's connect backoff is its own failed start, so ruling 31 lets it set `retryAfterMs`. A `refused`
frame is a claim from a hostile channel, so the front sets no `retryAfterMs` for it, the core sends `Retry-After: 1`,
and the front's text names the reason, never the server's text, as the Dynamic Workers front does (ADR 0026 section 9).
Nothing is retried (ADR 0023 section 5).

### 9. Caps and backpressure

- Frames: section 2's table. A job, a call, a result and a done are capped at 64 MiB each (ruling 3). `maxOutputBytes`
  is 67,108,850, the process executor's, so discovery advertises the same component `maxOutputBytes` on both (ADR 0024
  section 3). A `compose` input over 12 MiB is cut by the child (ADR 0024 section 3) and answered `413` by the core.
- Messages: 1 MiB each, both ways, so workerd's 32 MiB message limit is never reached.
- Lockstep: per call the front sends one job, then one result for each call frame; the server sends one hello, at most
  one call frame at a time, at most 64 log lines, and one done or refused. Bytes in flight on a socket are therefore
  bounded by the caps, at most one 64 MiB frame and 64 log lines each way, and the protocol needs no flow control of its
  own.
- Server: `maxConnections` (128 by default: the pool's default `maxProcesses` of 9 and `maxQueue` of 64, with room for
  handshakes and refusals) is enforced at the upgrade with HTTP 503. `maxBufferedBytes` (268,435,456 by default, the
  pool's `maxQueuedBytes` default) bounds bytes received in frames not yet handed to the pool, summed over connections
  and counted as they arrive; a declared length reserves nothing (ADR 0024 section 3). A frame that would pass it is
  answered `refused queue-full` and its connection closed. A connection that sends no job within 5 s of its hello is
  closed. The pool's `maxQueue`, `maxQueuedBytes`, `size`, `maxProcesses` and ruling 33's share apply after.
- Front: no ceiling of its own. The core's admission and the request deadline bound its calls, and each socket's buffers
  are bounded as above.
- Worst-case server memory, for verbs that stay in the engine: the process executor's (ADR 0024 Threat model, 9.6 GiB by
  default plus `maxQueuedBytes`), plus `maxBufferedBytes` inbound, plus one outcome per running call in the WebSocket's
  send buffer, at most `maxProcesses` times 64 MiB.

### 10. Configuration

The server is `startExecutorServer(options)` from `@restact/runner/process/server` (proposed names). It runs on Node on
Linux and returns a promise.

| Option              | Default          | Rule                                                                                                                                                                                         |
| ------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `socketPath`        | none             | exactly one of `socketPath` and `loopback`; absolute, at most 107 bytes                                                                                                                      |
| `loopback`          | none             | `{ host, port }`, `host` `"127.0.0.1"` or `"::1"` and nothing else (remote is #607), `port` 0 to 65,535 (0 picks one, for tests); only with `localUsersTrusted: true`; development only (R3) |
| `localUsersTrusted` | `false`          | the statement that every local user is trusted with the executor; `true` without `loopback` is a `TypeError`                                                                                 |
| `pool`              | `{}`             | `createProcessPool`'s options, checked by it; `onLog` here is a `TypeError`, since lines go to the front                                                                                     |
| `maxConnections`    | 128              | integer, 1 to 4,096                                                                                                                                                                          |
| `maxBufferedBytes`  | 268,435,456      | integer, 16,777,216 to `Number.MAX_SAFE_INTEGER`                                                                                                                                             |
| `onEvent`           | the default sink | as `createProcessPool`'s; it gets the pool's events and the server's own                                                                                                                     |

Options are read as `process/options.ts` reads them: own data properties only, each once. A wrong type is a `TypeError`
and a number out of range a `RangeError`; one error names every bad option, and any type error makes the whole a
`TypeError`. The started server has a read-only `address`, `containment` (the pool's report) and `connections` (open and
refused counts), and `close()`: it stops listening, answers jobs not yet handed to the pool with `refused closed`, lets
calls in flight run to their deadline as the pool's `close` does, then closes the pool and every socket.

After the options pass, the start refusals reject the promise. The server imports `ws` when it starts: `ws` is an
optional peer dependency of `./process/server`, range `^8.23.0` (R1), and without it the start refuses with
`ws-missing`, which names the install command. Each has a stable `code`, the values read, the fix and a docs anchor, in
ADR 0024 section 4's catalogue form: `socket-dir`, `socket-ancestor`, `socket-path`, `socket-in-use`,
`socket-in-sandbox` and `reach-socket`, then the pool's own refusals unchanged. The pool starts first, and the server
listens only once it has.

The server checks each job before it calls the pool: the fields its `op` needs and no others, `ms` finite, above 0 and
at most 2,147,483,647 (the timer ceiling `front.ts` uses), `tree` through `parseTree`, `correlationId` at most 256
bytes. A job that fails is answered `refused bad-job`, and a client that sends anything else out of place gets a
`protocol-breach` event (`security: true`) and its connection closed. No other connection is affected.

The pool's forwarding mode is internal and not exported: a job carries one function that answers each checked import
request with a `Reply` (`dispatch.ts`'s type), which the pool hands to the child unchanged and records with `replied`;
`compose` gets no `remainingMs` appended; and log lines are handed raw, cut just past 4 KiB, after the pool's count and
its stream and level checks. Raw lines matter because `escapeAndCut` quotes and escapes, so a second pass at the front
would change the text; ADR 0023 section 3 has the host escape once, and the front is the last host before the sink. ADR
0024 slice 7 builds this mode as part of the slice, not X4 (R6).

The pool interface is what the server calls: `invoke`, `validate`, `wasmVerbs.compile` and `wasmVerbs.invoke` with
section 3's step 6 options, each in forwarding mode with its forwarder and its raw-line sink, each resolving an ADR 0023
outcome; `containment`, the report the hello carries; and `close`. X1 to X3 may be built against it before slice 7 lands
(orchestrator's call, 2026-12-13): their scripted servers answer in its types, and X4's unit tests run against a fake of
it.

The front is `createExternalDriver(options)` from `@restact/runner/workerd/external` (proposed names), with no `node:`
or `cloudflare:` import.

| Option              | Default          | Rule                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binding`           | none             | exactly one of `binding` and `url`; an object whose `fetch` is a function, called with the URL of section 3 and no other header                                                                                                                                                                                                    |
| `url`               | none             | `http://127.0.0.1:<port>` or `http://[::1]:<port>`, port 1 to 65,535, no path but `/`, no query, fragment or user info; only with `localUsersTrusted: true`; development only, for `wrangler dev` (R2, R3). The front calls the global `fetch` with `<url>/v1/call`, the upgrade header and `redirect: "manual"`                   |
| `localUsersTrusted` | `false`          | accept a server whose hello reports `transport: "loopback"`; required with `url`                                                                                                                                                                                                                                                   |
| `uncontained`       | `false`          | accept a server whose hello reports `uncontained: true` (R5); a boolean, any other value a `TypeError`, as ADR 0019 has it                                                                                                                                                                                                         |
| `onEvent`           | the default sink | `start-failed` (classified `unreachable`, `upgrade`, `hello`, `wire`, `pin`, `loopback`, `uncontained` or `server-changed`), `backoff-entered`, `backoff-left`, `executor-lost`, `protocol-breach` (`security: true`), each with the call's correlation id; the default prints through `console.warn` as ADR 0023 section 5 has it |

The front takes no `maxTicks`, `wasmMaxMemoryBytes`, `externallyContained`, `budget`, `tenantKey` or `slots`. The guest
caps are the server pool's and reach the front in the hello, containment is proven at the server, the front states only
whether it accepts an uncontained one, and nothing is billed per child second. Each of these names is a `TypeError`
whose text says where it belongs: the server's `pool` options, or the Dynamic Workers driver.

### 11. `wrangler dev` and miniflare

By reading, wrangler 4.173.1's `config-schema.json` (2026-12-14): wrangler's config has no binding to an external
address. `services` binds one Worker to another and nothing else. `unsafe.bindings` entries go into the Worker's upload
metadata unchanged, and `unsafe.capnp` carries capnp schemas for upload. One field of an `unsafe.bindings` entry is read
in local development: `dev.plugin` names a package whose `plugins` export wrangler loads into Miniflare. Whether such a
plugin can declare an external service was not read (open question 1). wrangler 4.173.1 runs miniflare 5.20261208.1 and
workerd 1.20261208.1, not the versions in this repository's lockfile.

`wrangler dev` reaches the server through the URL form (R2). The server listens on loopback with
`localUsersTrusted: true`; the front, built with `{ url: "http://127.0.0.1:<port>", localUsersTrusted: true }`, opens
each call's socket with the global `fetch` and the WebSocket upgrade. It serves development only (R3). By reading,
miniflare 4.20260730.0's `internet` service allows `public`, `private` and `240.0.0.0/4`, and `private` includes
loopback, so its global `fetch` may reach 127.0.0.1; workerd's own default allows `public` only, so a `workerd serve`
config uses the binding form. Nothing of the URL form is measured under `wrangler dev`: slice XW measures it before
anything is built on it.

The second development path is a miniflare launcher (R2): a script that runs the front under miniflare's API with
`EXECUTOR` bound to the Unix socket. By reading miniflare 4.20260730.0, the version in the lockfile with its patch:
`serviceBindings` accepts `{ external: ExternalServer }` (`dist/src/index.d.ts`, the `ExternalServer` type: an optional
`address` and one of `http`, `https` or `tcp`), and `getCustomServiceDesignator` and `maybeGetCustomServiceService`
(`dist/src/index.js`) pass the object into workerd's config, unchanged, as a service of that shape. So the launcher
binds `EXECUTOR` to `{ external: { address: "unix:/run/restact/executor.sock", http: {} } }`. Measured too: under
miniflare 4.20260730.0 a Worker bound this way opened WebSockets to a Node server over the socket (Evidence). Slice X6
runs it.

Verified by reading, `workerd.capnp` at 1.20261029.1: `ExternalServer.address` takes `unix:/path` and
`unix-abstract:name`, every `fetch` on a binding to it goes to that server whatever the URL's host, and
`HttpOptions.injectRequestHeaders` adds configured headers to every request.

Measured with the pinned workerd binary and no wrangler: the upgrade through a Unix-socket external service, binary
messages both ways, messages of 8 and 31 MiB intact, the refusal over 32 MiB, and a rejected `fetch` when the socket
file is missing (Evidence).

Where the front cannot reach a socket the server listens on, for example a server in a Linux virtual machine and a front
on its macOS host, the URL form over a forwarded loopback port is the development path. A binding to an external service
in wrangler's config is an upstream request to Cloudflare, after release:
[#612](https://github.com/restact/restact-js/issues/612). Production runs `workerd serve` with a config like section
1's.

### 12. Contract mapping

| Promise or MUST                                                                           | What this design delivers                                                                                                                                                                                                                           | Evidence                                   |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| P1: settles once, never rejects, within 1 s of the limit, queueing and the start included | The front's timer settles at the limit or at an abort of `signal`, whatever the server does; every socket and `fetch` error is caught and mapped                                                                                                    | By design; X2's tests                      |
| P2: the guest stops within 1 s of the limit                                               | The strict form. The front closes the socket at its limit and the server aborts the pool call, which kills the child; the pool's own limit, `ms` after the job's arrival, is the second stop; `RLIMIT_CPU` is the last if the server stalls         | The kill: ADR 0024 slice 7. End to end: X6 |
| P3: after settle nothing dispatched, no log line, a late reply dropped                    | The front's settled flag; the socket is closed at settle                                                                                                                                                                                            | By design                                  |
| P4: ending one call ends no other                                                         | One socket and one child per call                                                                                                                                                                                                                   | By design; X6                              |
| P5: a slot is free once its end is observed                                               | The pool frees a slot at its child's observed end; the front holds no slot                                                                                                                                                                          | ADR 0024                                   |
| §limits: wall-clock and memory limits per invocation, termination                         | `504` at the limit and the child killed; the child's memory limit, reported as `memoryLimitBytes`                                                                                                                                                   | As P2                                      |
| §composition rule 3                                                                       | One deadline (the core's); one call at a time (both dispatch modules); termination at the tree deadline (each frame's socket closes and its child is killed). No dependence on S2 (restact/restact#221), because promise 2 holds in its strict form | By design; X6 at depth 8                   |
| §security: per-invocation limits, SHOULD process or VM isolation                          | Limits as above; process isolation where the bubblewrap or uid preset runs                                                                                                                                                                          | ADR 0024                                   |
| §errors: codes only the server attests                                                    | The front re-derives `minted`; a `timeout` claimed before the limit is unattested                                                                                                                                                                   | By design (ADR 0023 section 3)             |

## Approaches

| Point                                             | Chosen, and its cost                                                                                                                                                                                                                                                                                                                                           | Lost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path (ruled: A)                                   | A Node server wrapping `createProcessPool`, and a workerd driver that opens one socket per call and serves each import with the frame's closures. A second process, a user and a socket directory to deploy; about 5 ms a call and 0.5 ms an import on the hop                                                                                                 | B, an HTTP callback to a route on the front for each import: both directions need authentication, a callback is matched to its call by a token the server holds, which an escaped server can replay against other calls, and each import costs a request. C, workerd as a thin proxy to a Hono or Express host that runs `createProcessPool`: no new code, but the verbs' stores and imports live in the Node host, so the Worker's own bindings (D1, KV, Durable Objects) are out of reach; the docs name it as another deployment |
| Carrier (ruled: WebSocket)                        | A WebSocket through an `http` external service: path versioning, an HTTP status for refusals at the upgrade, and the `injectRequestHeaders` seam for #607. Node has no WebSocket server built in                                                                                                                                                               | A raw stream through a `tcp` external service and `connect()`: measured to work, 2.8 to 3.4 ms a call, and needs no WebSocket server; R1 kept the WebSocket                                                                                                                                                                                                                                                                                                                                                                         |
| WebSocket server (ruled: `ws`, R1)                | `ws` 8 as an optional peer dependency of `./process/server` only: about 196 KB on disk, MIT, no dependencies of its own, two optional native peers, Node only; the workspace already overrides miniflare's exact `ws` pin to 8.23.0 for its advisories (`pnpm-workspace.yaml`), and the peer range starts there; workerd, Deno and Bun bundles never import it | Our own RFC 6455 subset: a new parser of the front's bytes, and a 25-line handshake written for the probe was answered 502 by workerd for a cause not found, where `ws`'s was accepted. A hard dependency of `@restact/runner`, which has none today                                                                                                                                                                                                                                                                                |
| Framing                                           | ADR 0024's codec as one byte stream; message boundaries mean nothing; one reader per socket                                                                                                                                                                                                                                                                    | One frame per message: a 64 MiB outcome passes workerd's 32 MiB message cap (measured). A continuation frame: new codec surface for what the stream reader already does                                                                                                                                                                                                                                                                                                                                                             |
| Construction                                      | An async factory that handshakes, then a hello on every call                                                                                                                                                                                                                                                                                                   | A synchronous driver that reports `preempts: true` and handshakes on its first call: the core reads `memoryLimitBytes` and the caps at construction, before they are known, and `preempts` would stand before any server proved anything. A handshake at construction only: a server restarted with other options would serve calls under the old facts                                                                                                                                                                             |
| Pinned facts                                      | Every hello field but `presetVersion` and `notContained`                                                                                                                                                                                                                                                                                                       | Byte equality of the whole hello: a bubblewrap upgrade on the server would refuse every call until the front restarts. Nothing pinned: a server restarted `uncontained` would serve a front that started against a contained one                                                                                                                                                                                                                                                                                                    |
| Containment at the front (ruled: a statement, R5) | `uncontained: true` on the front before it accepts a server whose hello reports `uncontained`, else `external-uncontained`: a second statement of a fact the server already states and the front cannot check, so that the front's operator, and not only the server's, chooses to run verbs without containment                                               | No statement, the front taking the server's proven report: an operator of the server alone could drop containment beneath every front that reaches it                                                                                                                                                                                                                                                                                                                                                                               |
| Log lines                                         | Raw through the server, escaped once at the front, by an internal pool option                                                                                                                                                                                                                                                                                  | The pool's escaped line forwarded and its form checked at the front: a new parser of hostile text                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Socket access                                     | File-system permissions, which the server checks before it listens                                                                                                                                                                                                                                                                                             | `SO_PEERCRED`: Node exposes it only through a native addon, a dependency with native code. A shared key on the same machine: #607's seam; loopback stays without one, for development only (R3)                                                                                                                                                                                                                                                                                                                                     |
| `wrangler dev` (ruled: the URL form, R2)          | A URL form over loopback through the global `fetch`, beside the binding, behind `localUsersTrusted: true` on both halves and for development only: any local user can connect to the server or stand in for it; unmeasured until XW                                                                                                                            | A binding in wrangler's config: wrangler 4.173.1 has none for an external address (by reading), so it is an upstream request after release (#612). The miniflare launcher alone: `wrangler dev` users would leave wrangler to develop; it is the second path (R2)                                                                                                                                                                                                                                                                   |
| Loss after the job is sent                        | `host-error`, as every driver                                                                                                                                                                                                                                                                                                                                  | "Nothing ran" when the front served no import: true of writes, but it would make this driver's "nothing ran" differ from the family's (ADR 0023 section 5)                                                                                                                                                                                                                                                                                                                                                                          |
| `Retry-After` on a server refusal                 | 1 s, the front's text                                                                                                                                                                                                                                                                                                                                          | The server's `retryAfterMs` relayed: a delay a forged frame picks, where ruling 31 excludes a claimed code                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Threat model

- A verb in its sandbox gets what it gets on the process executor: CPU and wall time to its limit, memory to its caps,
  64 log lines, and its frame's imports, which the front serves with the closures the core built for that frame, the
  caller's authority attenuated by the verb's grants. It gains cost and its own call's availability, never authority
  beyond its frame.
- A verb that escapes the engine owns its child process, and reaches what ADR 0024's Threat model gives the preset in
  force. Under the bubblewrap and uid presets it can write any bytes on its stdout, which the server decodes as hostile
  and the front checks again, and it can answer its own call with a code an executor may mint (ADR 0023 section 3). It
  cannot reach the socket (section 7's reach target), the server, or another call's frames.
- An escape that owns the server, under `uncontained`, an operator's argv that leaves a path open, or a kernel bug past
  a preset, reaches every open socket. It can call those calls' imports as their callers, within each frame's grants,
  read their inputs and sources, and answer them with any value and the codes an executor may mint. That exceeds the
  caller's authority, as an escape does on the thread pool and the uncontained process executor. It reaches the front's
  stores, secrets and bindings only through those open frames, and no call whose socket has closed. With one user for
  both halves it also owns workerd's process, config and secrets, so the docs run them as two users. The front accepts
  an uncontained server only with its own `uncontained: true` (R5), so running callers' verbs without containment takes
  a statement from the front's operator as well as the server's. The hello is the server's statement, and a server an
  escape already owns can lie in it, so the check guards a configuration, not an escape.
- An object value reaches the child as capped bytes, through the job or a result frame.
- A caller chooses the root and its input, and spends the pool's places within ruling 33's share and the core's
  admission.
- A local process that can connect to the socket, as the server's user, a member of the directory's group, or with
  loopback any local user, can submit jobs that skip the core's policy and admission. It gains the pool's CPU and can
  hold its places, which is availability. It gains no caller's authority: imports reach only its own connection.
- A process that can stand in for the server, one that can write the socket's directory or, with loopback, any local
  user who binds the port first, receives callers' inputs and verb sources and can call their imports as those callers.
  The directory checks keep the first to the server's user and root, and loopback needs `localUsersTrusted: true` on
  both halves, a statement that every local user is trusted. The URL form takes only a literal loopback address and
  follows no redirect, so neither a wrong URL nor a redirect takes the front's connection off the machine; a stand-in on
  the port still receives the job, as above.
- Whatever the server sends is treated as hostile and re-checked in the front.

## Evidence

Measured on 2026-12-13 on one Linux x64 machine with workerd 1.20261029.1 (the runner's pinned devDependency), Node
22.23.4, `ws` 8.23.0 as the Node server and compatibility date 2026-10-01. Each run was bounded by a systemd user scope
(TasksMax 512, MemoryMax 8G, no swap) and `timeout`. A Worker held a service binding to
`external = (address = "unix:...", http = ())`:

- The upgrade reached the Node server with `Upgrade`, `Sec-WebSocket-Key`, version 13, and the path and host as sent.
  `ws`'s 101 was accepted. A 25-line hand-written 101 was answered 502 to the Worker; its cause was not found.
- Binary messages arrived as `Blob` until `binaryType = "arraybuffer"` was set, which worked.
- 500 sequential round trips of 3 bytes: 0.17 to 0.55 ms each, over four runs.
- Messages of 8 and 31 MiB came back intact (123 to 701 ms). A 33 MiB message from the server was refused by workerd:
  close code 1009, "Message is too large: 34603008 > 33554432".
- A socket opened, one round trip and closed: 4.6 to 6.3 ms a call, 200 calls a run, three runs.
- The same through `external = (..., tcp = ())` and `connect()`: 0.20 to 0.67 ms a round trip over four runs, 2.8 to 3.4
  ms a call over two.
- A binding whose socket file was missing: `fetch` rejected with workerd's "internal error", and the rejection was
  caught. A stale socket file with nothing listening made the Worker's uncaught `fetch` end the request. A leftover
  socket file made Node's `listen` fail with `EADDRINUSE`.
- Open sockets per request: one request opened N WebSockets through the binding to a `ws` server that held each one, for
  N of 1 to 12 and 32, first one at a time and then all at once, with a 3 s bound on each open. No open waited: each
  took 0 to 14 ms, and every socket made a round trip while all N were open; the server counted 32 open at once. With 8
  held, the same request opened and closed 300 more, 3.8 ms each. Under miniflare 4.20260730.0, which runs workerd
  1.20260730.1, at compatibility date 2026-07-01, the same runs took 1 to 32 ms an open with no wait, and 3.7 ms each
  for the 300. `workerd.capnp` at both versions has one `limits` field, the memory cache's, and neither binary holds a
  "too many subrequests" or "too many connections" text.
- Under miniflare, the probe's first run gave `scriptPath` an absolute path outside the working directory, and workerd
  failed to start with "can't use '..' to break out of starting directory". Passing the script as `script` text, run
  from the probe's directory, started.

Not measured: anything with a real pool (slice 7 is not built), a 12 MiB job's transit, miniflare beyond the open-socket
runs, wrangler and the URL form (XW), arm64 and other kernels.

## Slices

Each slice starts with test-engineer's failing tests, then ts-engineer, code-reviewer and docs-keeper, and carries a
safety block: no unbounded fork, memory, descriptor or disk probe; every live test under
`systemd-run --user --scope -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`; a looping verb only with a
deadline of at most 2 s, or `maxTicks` of at most 10,000 where no pool kills it; sockets only in a fresh `mkdtemp`
directory of mode 0700, removed after; no containment probe outside ADR 0024 slice 8's approved set and its throwaway
VM; no `node:` import outside `src/node/`; no dependency beyond `ws` as R1 sets it. Nothing is exported before X6
passes; X3 and X4 build their entries unexported. Tracked under #319.

- X0 (docs-keeper): this record and its README row; the amendments below once it is accepted.
- Gate before X1 (R4): the expert board reviews this record, convened from a restactd checkout, since this repository
  has no board seats. X1 freezes the wire (the tags, the hello and job records, `/v1/call`), so it starts only once the
  board's report is in and the changes it carries are folded into this record. X0 and XW may run before the board meets,
  and XW's results go to it.
- XW, the URL form measured under `wrangler dev` (R2), before X3 builds the URL form. It is a measurement, with no
  production code and no tests first. A probe Worker in a fresh scratch directory outside the repository, run with
  `pnpm dlx wrangler@4.173.1 dev` under the safety block, against a Node `ws` server on 127.0.0.1 and on ::1, measures:
  whether the global `fetch`'s upgrade to `http://127.0.0.1:<port>/v1/call` returns 101 and a `webSocket`; binary
  messages both ways with `binaryType`; messages of 31 and 33 MiB; a 302 left unfollowed under `redirect: "manual"`; 32
  sockets open at once from one request and 300 more in turn; the error when nothing listens; and the same through the
  miniflare launcher's global `fetch`. The results go to Evidence. wrangler does not become a devDependency: the probe
  pins its version in the `dlx` call and runs again for each wrangler version the docs name, and X6 keeps the URL form
  under test under miniflare. The cost is that a wrangler release that changes its outbound rules shows up at the next
  XW run, not in CI. As a devDependency wrangler would bring about 9 MB of its own, 14 direct dependencies, miniflare 5
  and esbuild, and a second workerd binary (1.20261208.1; the pinned one is 142 MB). If the upgrade does not reach the
  server, the URL form is not built, R2 (a) goes back to Nathan, and the miniflare launcher stands.
- X1, the wire, pure (`src/external/wire.ts`): the hello, job and refused records with their encoders and decoders on
  `process/wire.ts`; the 1 MiB cutter; a stream reader over `process/reader.ts` that takes messages of any size up to 1
  MiB; the pinned-facts comparison; `integrityDigest` written into `gen/integrity.js` by the generator. Tests first: the
  matrix's wire rows; golden bytes for each frame; a fuzz corpus for both directions as `process-fuzz.test.ts` has for
  the child's; every frame sequence cut at every byte offset decodes the same; a 0x81 job on this wire and a 0x83 job on
  the child's channel, each refused; each pinned field changed alone fails the comparison, and `presetVersion` or
  `notContained` changed alone passes.
- X2, the front's call machine, pure, with the transport and the clock injected (`src/external/call.ts`): section 3's
  steps 2 to 10 over `createDispatch`, section 8's table, promise 3. Tests first, against a scripted server that answers
  in the pool interface's types (section 10) and a fake clock: each row of section 8 and the matrix's call and loss
  rows; `compose`'s `remainingMs` from the front's clock; `tree` and `correlationId` in the job; `unsupported` for a
  function the frame's imports do not hold as an own property, its pair counted as handed; nothing served, logged or
  read after settle.
- X3, the front (`src/workerd/external.ts`, entry `./workerd/external`): the options, the handshake and its refusals,
  `uncontained` and `external-uncontained`, the URL form once XW has passed (its rules and `redirect: "manual"`), pinned
  facts, the connect backoff with `retryAfterMs`, events, `close()`, the refusal at global scope. Tests first: the
  matrix's handshake and option rows, each refusal's code, values and fix; backoff timing on a fake clock; the URL
  form's rows once XW has passed. A test helper gives `fetch` workerd's upgrade shape (status 101, a `webSocket` with
  `accept`, `binaryType` and events) over a scripted server.
- X4, the server (`src/node/external/server.ts`, entry `./process/server`), after ADR 0024 slice 7, which builds the
  forwarding mode (R6): the options, the `ws` import and `ws-missing`, loopback with `localUsersTrusted`, the socket
  checks and refusals, stale and answering sockets, mode 0660, the hello from the pool, the job checks, the pool calls
  in forwarding mode, abort on close, `done` and `refused`, `maxConnections` at the upgrade, `maxBufferedBytes`, the 5 s
  wait for a job, `close()`. Tests first, against a fake of section 10's pool interface for unit tests and the real pool
  under the bubblewrap preset on slice 8's CI images: the matrix's trust and caps rows, each socket refusal built in a
  temporary directory with `chmod` and no root; a client that sends garbage gets a breach event and its connection
  closed while another connection's call completes.
- X5, the reach target (amendment to ADR 0024 section 4): the limit shell takes the socket path and refuses
  `reach-socket` when the canary finds it writable or its directory searchable; `socket-in-sandbox` from `bwrapArgv`'s
  binds. Tests in slice 6's style, with recorded attempts and built launchers, under the bubblewrap and uid presets.
- X6, end to end in workerd: a test on `test/smoke/workerd-serve.ts`, whose `services` option takes capnp text, so an
  `external` service needs no change to the harness. The contract suite (`@restact/runner/contract`, which imports
  nothing from `node:`) runs inside the Worker against the external driver. Hono black-box runs: a JS loop answers `504`
  within 1 s of its limit and its child is gone; a wasm loop; a hung import; composition at depth 8 with `size` 8, its 8
  sockets open at once from one request; a second tenant; the server killed mid-call gives `500` and leaves no child; a
  restarted server serves the next call; a server restarted `uncontained` under a front that started against a contained
  one gives `503` with the operator's text; a front without `uncontained: true` refuses an uncontained server with
  `external-uncontained`. A miniflare leg binds the same socket through `serviceBindings` and runs the depth-8 tree, and
  runs the URL form against a loopback server once XW has passed; the runner gains `miniflare` 4.20260730.0 as a
  devDependency, already in the lockfile with its patch. Gating on slice 8's images where bubblewrap starts; an
  `uncontained` leg for development machines, with `uncontained: true` on both halves.
- X7 (docs-keeper): `docs/external-executor.md` (the users and the directory recipe, a pair of systemd units, the
  workerd config, the miniflare launcher as the second development path and the `wrangler dev` path with the URL form
  once XW has passed (R2), wrangler's missing binding and #612, loopback's cost, approach C as another deployment); the
  runner README's Runtime matrix row and option tables; the core's refusal text naming each preempting driver with its
  import path (ADR 0023 section 2) gains `@restact/runner/workerd/external` for workerd; ADR 0023's Runtimes table row;
  `SECURITY.md`; CHANGELOG; the tarball smoke imports `./workerd/external` with no `node:` import, and
  `./process/server` on Node with `ws` installed, and without it refuses `ws-missing`.

## Test matrix

Beyond ADR 0023's and ADR 0024's:

- Wire: every frame at its cap and one byte over; a hello over 32 KiB; `notContained` with 33 items or a 257-byte item;
  a job with a field its `op` does not take; `ms` of 0, negative, `NaN`, `Infinity` and 2,147,483,648; a `tree` that
  `parseTree` refuses; a `correlationId` of 257 bytes; ill-formed UTF-8 in every string field; list items past 65,536.
- Handshake: no socket file; a stale file; a server that accepts and never sends; a 404 for another path; a 503; a hello
  of another `wire`, `pin` or `integrityDigest`; `transport: "loopback"` with and without `localUsersTrusted`; a call at
  global scope; the same server restarted, which passes, and restarted with another preset or `uncontained`, which ends
  calls with the operator's text. A hello with `uncontained: true` against a front with and without `uncontained: true`;
  a contained server under a front with `uncontained: true`, which passes. In the URL form, a 302 to another host, which
  is not followed and refuses `external-upgrade`.
- Calls: a frame split across messages, and several frames in one message; a call frame while a result is pending; a log
  line while a call is outstanding; a 65th line; a `done` while a call is outstanding; `refused` after a call frame;
  `done` with `unavailable`, with a forged `trap` text past 4 KiB, with a pair the front never handed; an import result
  over 64 MiB; an outcome of exactly 67,108,850 bytes and one byte more.
- Loss: the socket closed before the hello, after the hello, after the job, during an import the front is serving, after
  `done`; the server process killed during a compose at depth 3; the server's `close()` with calls queued and in flight.
- Trust: each directory and ancestor permission case; a socket path under the package root and under a bubblewrap `/usr`
  path; a canary that finds the socket writable; a second client on the socket cannot reach another connection's calls
  or frames; an abstract name refused; a symbolic link at the socket path, never removed.
- Caps: `maxConnections` plus one; `maxBufferedBytes` crossed by one frame while another connection's call runs; a
  client that opens and idles; 64 MiB outcomes to as many fronts as `maxProcesses`. A depth-8 tree's 8 sockets open at
  once from one incoming request, in workerd and under miniflare (X6), so a workerd version that caps a request's
  connections fails there.
- Options: every row of section 10's two tables, each wrong type and each out-of-range value, and the names the front
  refuses with the place they belong. `binding` and `url` together, and neither; `url` with `localhost`, a non-loopback
  address, `https:`, a path, a query, user info or port 0; `url` without `localUsersTrusted`; `uncontained` that is not
  a boolean. The server started without `ws`, which refuses `ws-missing`.

## Amendments

Each takes effect with the slice named, once this record is accepted.

- ADR 0023 (X7): the Runtimes table gains a row, "External executor, self-hosted workerd": runtimes workerd with the
  server on Node on Linux; stops runaway code yes, the server's pool kills the child; limits process memory yes, each
  process; contains an engine escape as the server's preset does (ADR 0024's rows), and an escape that owns the server
  reaches the calls whose sockets are open (ADR 0042 Threat model). The row "Dynamic Workers, self-hosted or
  `wrangler dev`" points to it. Ruling 29's line notes that this record answers it.
- ADR 0024, accepted by R6 and in effect once this record is accepted: section 4's reach test gains the socket target
  (X5); slice 7 builds the internal forwarding mode as part of the slice; `gen/integrity.js` gains `integrityDigest`,
  which the child's hello carries too (X1).
- ADR 0026 (X7): section 11's "Self-hosted" paragraph and the Consequences line on #319 point here.
- ADR 0019 (X7): its Consequences say that on self-hosted workerd the external driver preempts.
- ADR 0002 (X1): the new export of `gen/integrity.js`.

## Consequences

- Self-hosted workerd on Linux gets an untrusted-verb path once X6 is green, with the process executor's containment and
  promise 2 in its strict form. Until then it needs `trustedVerbs: true`.
- An operator deploys and supervises a second process, a user and a socket directory; the docs carry a pair of units.
  One server serves one deployment: a server shared by two mixes their tenant keys in ruling 33's share, and an escape
  that owns it reaches both deployments' open calls.
- Each call pays a socket open, about 5 ms measured, and each import a round trip, about 0.5 ms, on top of the process
  executor's start of about 200 ms of CPU per frame. A depth-8 tree's start cost is the process executor's.
- A tree's sockets rely on self-hosted workerd opening every connection a request asks for. Two versions do (measured);
  nothing in `workerd.capnp` promises it. X6's depth-8 leg runs against the pinned workerd, so a bump to a version that
  queues connections fails there before it ships.
- Verb authors see the process executor's behaviour: the 64 MiB caps, the wasm memory clamp to `wasmMaxMemoryBytes`, and
  `memoryLimitBytes`.
- `@restact/runner` gains `ws` 8 as an optional peer dependency, needed only by `./process/server` (R1). A host that
  starts the server installs it; the front, Deno and Bun bundles never import it. Its supply chain is one package with
  no dependencies of its own.
- Loopback TCP, and with it the URL form under `wrangler dev`, serves development only: there any local user can use the
  server or stand in for it (R3). Authentication waits for #607.
- A development setup with an uncontained server sets `uncontained: true` on both halves (R5).
- `wrangler dev` users depend on the URL form, which XW has yet to measure, or on the miniflare launcher. A binding in
  wrangler's config waits on Cloudflare (#612).
- The front's carrier is the only workerd-specific part of the front. A Deno or Bun front over the same wire would give
  those runtimes a contained path on Linux; it is not designed here.
- The release of this path depends on ADR 0024 slices 7 to 9.

## Rulings

Nathan Byrd's rulings on this record, numbered as the text cites them. R1, R3, R5 and R6 answer the four open questions
of the record as proposed on 2026-12-13, cited here as Q1 to Q4. Each line is a summary.

- R1, the carrier: `ws` 8 as an optional peer dependency of `./process/server` (Q1, option a) (2026-12-14).
- R2, `wrangler dev`: wrangler's config has no binding to an external address, verified by reading wrangler 4.173.1's
  `config-schema.json`, where `services` binds Worker to Worker only and `unsafe.bindings` is upload metadata (see open
  question 1). (a) At release the front under `wrangler dev` reaches the server over loopback through the plain global
  `fetch` to `http://127.0.0.1:<port>` with the WebSocket upgrade, for development only, behind
  `localUsersTrusted: true` on both halves; the driver gains a URL form beside the binding form, and a slice (XW)
  measures it under `wrangler dev` before anything is built on it. (b) The miniflare launcher that binds the Unix socket
  is documented as the second development path. (c) An upstream request to Cloudflare for external-service bindings in
  wrangler's config is post-release, [#612](https://github.com/restact/restact-js/issues/612) (2026-12-14).
- R3, loopback: loopback TCP is for development only, behind `localUsersTrusted: true` on both halves; authentication
  stays in #607 (Q2) (2026-12-14).
- R4, review: the expert board, convened from a restactd checkout, reviews this record before X1 freezes the wire, and
  the record stays Proposed until then (2026-12-14).
- R5, containment at the front: the front requires its own `uncontained: true` before it accepts a server whose hello
  says `uncontained`, and otherwise refuses at the handshake with `external-uncontained`, failing closed (Q3)
  (2026-12-14).
- R6, ADR 0024: its three amendments are accepted, the socket as a reach target, the pool's forwarding mode built in
  slice 7, and `integrityDigest` in `gen/integrity.js`; they take effect when this record is accepted (Q4) (2026-12-14).

## Open questions

1. A Miniflare plugin under `wrangler dev`. In wrangler 4.173.1 an `unsafe.bindings` entry may carry `dev.plugin`, a
   package whose `plugins` export wrangler loads into Miniflare in local development (section 11), so that field is not
   upload metadata alone. If such a plugin can declare an external service, `wrangler dev` could bind the Unix socket as
   `workerd serve` does, with no loopback and no `localUsersTrusted`. Recommended: XW also reads miniflare 5's plugin
   interface and, if it allows one, measures a plugin that declares the external service beside the URL form. R2 (a)
   stands either way; a working plugin would be a third development path, at the cost of building on an interface
   wrangler calls unsafe, which may change without notice. The alternative leaves it to #612.

No change to the draft spec, a registry, restactd's `wit/` or ADR 0023's contract is needed. The wire is private to this
package, the driver keeps promises 1 to 5 as written, and the draft's MUSTs are discharged as on the process executor
(section 12).

## Proposals

Proposed in this record and not ruled.

| Proposal                                                                                                 | Where             |
| -------------------------------------------------------------------------------------------------------- | ----------------- |
| `createExternalDriver`, `./workerd/external`, `startExecutorServer`, `./process/server`: names           | sections 1, 10    |
| `localUsersTrusted`: the name (both halves ruled, R3)                                                    | sections 7, 10    |
| the front's `url` option, its rules and `redirect: "manual"`                                             | sections 3, 10    |
| the front's `uncontained`: the name (the statement ruled, R5)                                            | sections 6, 10    |
| the `ws` peer range `^8.23.0`                                                                            | section 10        |
| `maxConnections` (128, 1 to 4,096), `maxBufferedBytes` (256 MiB, floor 16 MiB)                           | sections 9, 10    |
| tags 0x41, 0x42, 0x83 and the range 0x40 to 0x4f; `/v1/call`; the hello and job records                  | section 2         |
| 1 MiB messages; the 5 s handshake and the 5 s wait for a job                                             | sections 2, 6, 9  |
| the pinned fields                                                                                        | section 6         |
| refusal codes: `external-*`, `external-uncontained` among them, `socket-*`, `reach-socket`, `ws-missing` | sections 6, 7, 10 |
| event classifications                                                                                    | section 10        |
| the pool interface                                                                                       | section 10        |
| `correlationId` at most 256 bytes                                                                        | section 2         |
| XW's probe list, and wrangler kept out of the devDependencies                                            | Slices            |
