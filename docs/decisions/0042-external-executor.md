# 0042. External executor

Status: Accepted by Nathan Byrd, 2026-12-14, for [#319](https://github.com/restact/restact-js/issues/319), under [ADR
0023](0023-executor-family.md) (executor family), building on [ADR 0024](0024-process-executor.md) (process executor)
and [ADR 0026](0026-dynamic-workers-executor.md) (Dynamic Workers executor). Proposed 2026-12-13 against main 769f74c. Nathan Byrd
ruled on #319, 2026-12-13: before release the executor runs on the same machine as `workerd` and is reached over a Unix
socket, with loopback TCP only where a socket cannot be used; a remote executor is investigated after release in
[#607](https://github.com/restact/restact-js/issues/607); and the design follows approach A (Approaches). Nathan Byrd
ruled on this record, 2026-12-14 (R1 to R14, under Rulings). The expert board reviewed this record on 2026-12-14 (R4),
and the amendments it adopted are folded in, except its ancestor rule for the socket's directory, which R7 replaces with
the stricter rule; its report is `.claude/board/0042-external-executor/board-report.md` (local, untracked). R14
accepts the record with the names, constants, codes and details listed under Proposals. "Ruling N" alone is one in ADR
0023's list; R1 to R14 are this record's.

## Context

Self-hosted `workerd` and `wrangler dev` enforce no `cpuMs`, and their clocks advance during synchronous code, so a loop
holds the process and nothing in it ends the loop (#16). The Dynamic Workers driver therefore reports `preempts: false`
there and `createCore` refuses untrusted verbs (ruling 28, ADR 0026 section 11). Ruling 29 leaves self-hosted workerd
with no untrusted path and names this design a release item. Untrusted is the default (ruling 6), so a runtime without
an untrusted path is a release gap. Under ruling 21, a verb that an agent able to read untrusted content deployed
without a person's review is untrusted code, so a self-hosted workerd host that accepts agent-deployed verbs has no
correct configuration until this path exists.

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
`src/node/process/` hold the codec, the limit shell, the bubblewrap preset and the proof (slices 5, 6a and 6b). The uid
preset (slice 6c) and an operator's launcher (slice 6d) are not built either; `launchers.ts` refuses both
(`launchers.ts:31-34`). The release of this path depends on ADR 0024 slices 6c, 6d, 7, 8 and 9, and #247 is held at 6c.
X1 to X3 and X4a are built before slice 7, against the pool interface section 10 defines, which X1 commits as a
TypeScript type that slice 7's pool is type-checked against; X4b and every slice after it wait for slice 7, X5 also for
ADR 0024 slices 6a to 6c, and X6 also for slice 8's images (R9).

Amended 2026-12-26 ([#247](https://github.com/restact/restact-js/issues/247)): the sentence above on the uid preset and an operator's launcher describes 769f74c. Both are
built, in ADR 0024 slices 6c and 6d, and `launchers.ts` refuses neither. `createProcessPool` is still not exported.

Amended 2026-12-28 ([#247](https://github.com/restact/restact-js/issues/247)): the pool is exported from `@restact/runner/process`.

Amended 2026-12-28, X6 ([issue #319](https://github.com/restact/restact-js/issues/319)): both entries of this record are
exported ([Amendments](#amendments)).

Evidence labels follow ADR 0026. Measured is a probe listed under Evidence: this record's of 2026-12-13, or the expert
board's research of 2026-12-14. By reading is source or documentation. Unmeasured is neither.

## Decision

### 1. Shape

| Part                                                              | What runs there                                                                                                                                                | Holds                                                                                                                                         | Never holds                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Front: `createExternalDriver`, in the host's Worker               | The core; the driver's front half: one socket per call, the deadline timer, import service through ADR 0023 section 3's dispatch module, outcome re-derivation | Stores, secrets (the `tenantKey` among them), the principal provider, the app's bindings; `EXECUTOR`, a service binding to an external server | Verb code                                         |
| Server: `startExecutorServer`, a Node process on the same machine | A `createProcessPool` pool, the socket listener, one connection per call                                                                                       | The pool and its children                                                                                                                     | Stores, secrets, bindings, any caller's authority |
| Child                                                             | One job (ADR 0024 section 2)                                                                                                                                   | Its call's input                                                                                                                              | Everything else                                   |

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
        (name = "TENANT_KEY", fromEnvironment = "RESTACT_TENANT_KEY"), # a secret: 32 random bytes, one per deployment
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
console.log(server.address, server.containment); // printed at boot (ruling 20)
process.once("SIGTERM", () => void server.close());
```

The front builds its driver inside a handler, because the handshake is I/O and workerd refuses I/O at global scope. The
entry exports the construction path as a wrapper:

```ts
// worker.ts, illustrative
import { waitUntil } from "cloudflare:workers";
import { createExternalHandler } from "@restact/runner/workerd/external";
import { makeApp } from "./app.ts"; // createCore and the Hono adapter, as in packages/hono/README.md

export default createExternalHandler((env) => ({
  driver: { binding: env.EXECUTOR, waitUntil, tenantKey: env.TENANT_KEY },
  app: (runner) => makeApp(runner, env),
}));
```

Before the handshake the driver calls `waitUntil` with a resolved promise. A throw, as with an unbound
`ctx.waitUntil`, refuses construction. If the hook throws on a later build, the core warns and continues the build.
Its writes may then stop when the request ends.

The wrapper holds one cached construction promise and passes it to `ctx.waitUntil`, so the request that starts it stays
alive until it settles. Every request that awaits the promise drops it from the cache itself when its await rejects and
the cache still holds it, because workerd cancels the continuations of an ended request (research A1); the next request
starts a new handshake. While construction fails, the wrapper keeps a backoff of 1 s doubling to 30 s as a stored time
compared on each request, never a timer, and tries no handshake inside it. Meanwhile it answers each request 503 with
the core's Problem Details body, `restact_code` `unavailable`, the fixed detail that nothing ran, and a `Retry-After`.
The refusal's message, with its socket path, workerd's reference id and the server's strings, goes only to `onEvent`,
once per backoff step, never to a client. Once construction resolves, the wrapper keeps the driver and prints its frozen
`containment` once per isolate.

The host sets no `trustedVerbs`: the driver reports `preempts: true` (section 6). The core and the Hono and Express
adapters do not change; the driver is a runner like the others.

### 2. The wire

The two halves exchange a byte stream of frames in ADR 0024 section 3's layout: a u32 length, a u8 type, a u32 id, then
typed fields, decoded only from the frame's row and the WIT type table, UTF-8 decoded fatally, records with a null
prototype, no JSON and no V8 deserializer. The same frame reader (`process/reader.ts`) and field codec
(`process/wire.ts`) serve it. Each half reads the other as hostile: the server reads a client it knows only by the
socket's permissions, and the front reads a server that an escaped verb may control (Threat model).

The carrier is one WebSocket per driver call, opened through the binding, or in the URL form through the global `fetch`
(section 10), with `GET /restact-executor` and `Upgrade: websocket` (approach A, ruled). The path names the endpoint and
never changes with `wire`; the hello's `wire` is the only version. The server answers any other method or path, and a
request without `Upgrade: websocket`, with 404 and no body. The front opens the carrier with `fetch` and
`Upgrade: websocket` on both forms, never with the `WebSocket` constructor, which offers `permessage-deflate` under
miniflare (measured, research A5). It builds the upgrade request from fixed headers and the fixed URL and never forwards
an incoming request, whose `Origin`, `Sec-Fetch-*` and extension offer would pass through (measured, A5). The server's
WebSocket is `ws` 8 (R1), from 8.23.2 (section 10), with `noServer: true`, `perMessageDeflate: false` and `maxPayload`
1,048,576. The carrier negotiates no extension: the front refuses a 101 that names an extension or a subprotocol. Each
WebSocket message is binary and carries the next bytes of the stream. Message boundaries mean nothing: a frame may span
messages and a message may hold several frames. A sender cuts its messages at 1 MiB; a receiver ends the connection on a
text message or a message over 1 MiB. The front sets `binaryType = "arraybuffer"`, because at compatibility date
2026-10-01 workerd otherwise delivers binary messages as `Blob` (measured). Through the binding on workerd 1.20261029.1, workerd refuses an
incoming message over 32 MiB with close code 1009 (measured); under wrangler 4.173.1's global `fetch` such a message is
not delivered at all (Evidence). Without the cut a 64 MiB outcome could not reach the front.

| Direction       | Tag  | Frame   | Fields                                                                                                                                                          | Cap                                                                    |
| --------------- | ---- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| server to front | 0x41 | hello   | the hello record, below                                                                                                                                         | 32 KiB                                                                 |
| front to server | 0xc1 | job     | the job record, below                                                                                                                                           | 64 MiB                                                                 |
| server to front | 0x03 | call    | ADR 0024's import request: interface, function, WIT-typed arguments                                                                                             | 64 MiB                                                                 |
| front to server | 0x82 | result  | ADR 0024's reply: `ok` with a WIT-typed value, `refuse` with a code and a message, `unsupported`, `host`                                                        | 64 MiB                                                                 |
| server to front | 0x04 | log     | ADR 0024's log line: stream, level, the raw line cut just past 4 KiB                                                                                            | about 4.1 KiB: `cutRaw`'s bound plus the fixed fields (X1 computes it) |
| server to front | 0x05 | done    | ADR 0024's outcome, read with the `expect` of the job's operation                                                                                               | 64 MiB                                                                 |
| server to front | 0x42 | refused | one reason: `closed`, `queue-full`, `backoff`, `child-start-failed`, `operator`, `bad-job`, `parent-ended`; sent only in answer to a job, before a child has it | 64 bytes                                                               |

Tags 0x03, 0x04, 0x05 and 0x82 are ADR 0024's, decoded by the same functions. The external wire takes two new ranges
that every other decoder refuses, mirrored by direction as the proof's are: 0x40 to 0x4f from server to front (hello
0x41, refused 0x42) and 0xc0 to 0xcf from front to server (job 0xc1). The job's record differs from the child's job
(0x81), so a child never parses one and the server never mistakes one for the other. Each half selects by tag first. The
front passes only 0x03, 0x04 and 0x05 to the child decoder, and 0x41 and 0x42 to its own, and treats any other tag,
0x01, 0x02 and the proof ranges among them, as a breach. The server passes only 0x82 to the host decoder, with
`MAX_LIST_ITEMS` as its item cap, because the front is hostile to it.

Each frame's cap is checked on its declared length as soon as the 9-byte header is in, before any body byte is buffered
or allocated. `createFrameReader` takes an optional `capOf(type)`, which gives each tag's cap and the cap 0 for a tag
the current phase does not allow; the process channel's callers pass none. Until the hello is in, the front's reader
takes no frame but a hello or a refused; until the job is in, the server's reader takes no frame but a job.

The hello record: `wire` (u32, 1), its first field, which the front decodes alone: a value other than 1 is
`external-wire` without reading further, as the child's hello is read (`process/frames.ts:565-566`); `runnerVersion`
(string, at most 64 bytes: the `@restact/runner` version the half was built from, a constant generated from the version
being packed by the generator that writes `gen/integrity.js` and checked by `ensure-gen`, so a checkout reports 0.0.0);
`auth` (an enum whose only case is `none`, the seam #607 fills); `transport` (`unix` or `loopback`); `pin` and
`integrityDigest` (strings: the `pin` export of `gen/integrity.js`, which `front.ts` reports as `wasmVerbs.pin` and the
core records wasm artifacts under, and a digest over that file's other exports, which covers every runner and compiler
hash; the process child's hello, which ADR 0024 section 2 gives a `gen/integrity.js` digest, carries the same value);
`memoryLimitBytes` (safe integer); `maxMemoryBytes`, `maxComponentBytes` and `maxOutputBytes` (u32); and `containment`,
the pool's report (ADR 0024 section 1) in a fixed shape: `preset` (`bubblewrap`, `uid`, `operator` or `none`),
`presetVersion` (at most 64 bytes), `reach` (`test`, `floor` or `skip`, as `process/options.ts` names them),
`uncontained` (bool) and `notContained` (at most 32 strings of at most 256 bytes).

The generator writes `integrityDigest` (R6, R10). The child, the server and the front each recompute it at load and
refuse on a difference: `gen-hash` in the child and the server, `external-pin` at the front. The recomputation runs over
a canonical serialization of every other export of `gen/integrity.js` that is injective, the exports in a fixed order
and each value encoded unambiguously, so that two different tables never share a digest. One shared function on
`crypto.subtle` computes it, beside `workerd/digest.ts`, the existing canonical serializer, with no `node:` import. The
front recomputes it at construction, inside a request, never at global scope, where workerd refuses asynchronous I/O and
random values (measured, research A6).

Any change to a frame's bytes, a record, an enum's cases, a reason, a tag, a check, their meaning, or the WIT tables
bumps `wire`; an additive change to `rest-act:plugin@0.1.0` changes the WIT tables and bumps it too. X1's golden digest
of the WIT tables, the tag map, the records, the caps and check limits, and the layouts of the reused `call`, `log`,
`done` and `result` frames fails on a change made without a bump. `pin` and `integrityDigest` do not change with
the TypeScript of either half, and `runnerVersion` catches the semantic drift between two releases whose `gen/` is
identical.

Amended 2026-12-18 (ruling by Nathan): until a release ships the external executor, the wire changes in place at version 1 and `wire` is not bumped, since no deployed front or server speaks it. The first release that ships the server starts the bump rule above.

The job record: the shared fields and `op`, a variant whose case holds that operation's fields, one driver call per job.
The shared fields: `http`; `heapBytes` (optional u32); `log` (whether the core gave a sink); `tree` (optional record of
`token`, `tenant` and `nested`, read by `parseTree` on both sides, with `tenant` keyed by the front's `tenantKey`, never
the core's unkeyed tenant; section 10); `correlationId` (optional, 1 to 128 printable ASCII characters). The cases:
`invoke` (`source`, `input`, `ms`), `validate` (`source`), `compile` (`component`, `recompile`), `wasm-invoke`
(`artifact`, `expectedSha256`, `fuel`, `memoryBytes`, `input`, `ms`). `ms` (f64) is the time left on the front's clock
when the job is sent. A case out of range is `bad-job`.

The stream rides any ordered, reliable byte transport. The WebSocket over a Unix socket is the release carrier; over
loopback TCP it serves development only (R3). #607 adds TLS and authentication at the carrier: the upgrade request's
headers, which workerd's `injectRequestHeaders` can set from the config without the Worker seeing them (by reading
`workerd.capnp`), and the hello's `auth` field. No frame changes. At this record the server reads the upgrade's own
fields, and `Origin`, `Sec-Fetch-*` and `Host` only to refuse (section 7); `auth` is always `none`.

### 3. One call

1. The core calls
   `driver.invoke(source, input, { deadlineMs, signal, imports, onLog, heapBytes, tree, correlationId, http })`.
2. The front fixes `deadlineAt = performance.now() + deadlineMs`, arms a timer at `deadlineAt`, listens to `signal`, and
   makes the call's state: a dispatch (`createDispatch`, ADR 0023 section 3), a frame reader, and a settled flag. While
   the front backs off after a failed connect (section 8), the call is `unavailable` with `retryAfterMs` and nothing is
   sent.
3. It calls
   `binding.fetch("http://restact-executor/restact-executor", { headers: { Upgrade: "websocket" }, redirect: "manual", signal })`,
   or in the URL form the global `fetch` of `<url>/restact-executor` with the same header, `redirect: "manual"` and a
   signal. The signal aborts at 5 s or the time left, whichever is less, because a stopped server holds `fetch` open for
   over 200 s (measured, research A3). A rejection, the 5 s bound passing while time is left, a status other than 101 (a
   3xx included, never followed), a response without `webSocket`, or a 101 that names an extension or a subprotocol is a
   failed connect: `unavailable`, nothing ran. A 503 is the server's load, not a failed connect (section 8). When the
   call's own deadline comes first, the call settles `timeout`. Success is `status === 101` with a `webSocket`, never a
   matched error text, since the texts differ between workerd versions (measured, A2). A missing socket file makes
   `fetch` reject (measured).
4. It accepts the socket, sets `binaryType`, and reads the hello within 5 s or the time left, whichever is less. The
   hello's pinned facts must equal those the front pinned at construction (section 6); if they differ the call is
   `unavailable` under the core's `operator: ` prefix, with no `Retry-After`, and no job is sent.
5. It sends the job, with `ms = deadlineAt - performance.now()` for an invoke; with no time left it settles `timeout`
   and sends nothing. Once sent, the job counts as handed over.
6. The server decodes and checks the job (section 10) and calls the pool in forwarding mode (section 10):
   `pool.invoke(source, input, { deadlineMs: ms + 250, signal, heapBytes, tree, correlationId, http })` with `signal`
   aborted when the connection closes, one forwarder that answers every checked import request, and the log lines handed
   raw. `validate`, `compile` and `wasm-invoke` map to the pool's calls of the same name.
7. Each import the verb calls passes the pool's own checks in the server (ADR 0023 section 3) and reaches the forwarder,
   which sends a call frame and waits for the result frame. The pool hands the reply to the child unchanged and records
   its pair as handed. In forwarding mode the pool appends no `remainingMs` to `compose`.
8. The front passes each frame from the server through its own dispatch: ids, one request at a time, WIT names and
   argument types, 64 log lines, and `escapeAndCut` once on each raw line. It serves a call with the frame's own
   closure, appending `remainingMs` from its own clock and the frame's `signal` to `compose`, answers `unsupported` for
   a function the frame's imports do not hold as an own property, and replies with a result frame. A reply that does not
   fit 64 MiB, or holds more than 65,536 list items, ends the call `host-error` with an `answer-too-large` event.
9. The server sends `done` with the pool's outcome and closes the socket with code 1000, or sends `refused` if the pool
   refused the job before a child got it.
10. The front re-derives `minted` (section 8) and settles. If its timer or the signal fires first, it settles `timeout`
    and closes the socket; the server aborts the pool call, and the pool kills the child at once.

After the front settles it reads nothing more from that socket: no import is served, no log line reaches the sink, and a
late frame is dropped (promise 3). Every path that settles a call or ends a construction closes its WebSocket, because
an accepted WebSocket that nobody closes keeps its request's context and the server's connection alive across later
requests (measured, research A1).

The socket is the call's identity. The server routes a child's frames only to the connection that brought its job, and
ending one call closes one socket (promise 4). One socket per call also keeps each I/O object inside the request that
made it, which workerd requires (by reading Cloudflare's documentation; not run here).

A shared build's socket belongs to its leader's request. The build runs under the driver's 10 s limit. An accepted
WebSocket with a listener keeps the context alive after the response (research A1), but only until the socket closes.
In the live workerd test for #1020 the waiter received the artifact, yet a delayed store write started and never
finished. The core calls the driver's `hold` once per shared build with a promise covering compilation, the artifact
write and any record update. The front passes it to `waitUntil`. The promise settles when the writes finish or 30 s
from compile start, whichever comes first. A waiter still needs only the compile and its own record update.

Measured on the hop between front and server: 4.6 to 6.3 ms to open a socket, make one round trip and close it, and 0.17
to 0.55 ms a round trip on an open socket. So N imports add about N times 0.5 ms to the process executor's own costs:
the pipe between server and child, which ADR 0024 slice 7 measures, and a start of about 200 ms of CPU per child.

### 4. A composed tree

A parent's `compose` import travels to the front, where the core's compose closure calls `driver.invoke` for the child
with the same `tree`. The front opens a second socket and the server's pool runs the child frame in a new child process.
The parent's child process stays blocked in its import read, so the pool counts it against `maxProcesses` and not
against `size` (ADR 0023 section 3). Rule 3's one call at a time holds at both dispatch modules: the pool's refuses a
second request from the blocked parent, and so does the front's.

When a nested frame's call ends on the server while its `compose` runs, the server closes the frame's socket at once, as
it does for the frame that opens a tree. The front settles the frame, aborts the `signal` it gave to `compose`, and
delivers the outcome to the core only once that `compose` has returned (ADR 0023 rule H). It holds the outcome in the
same way when it ends the frame itself. For a closed socket the outcome is the front's own `host-error`, whatever ended
the call on the server.

The tree's token and keyed tenant ride the job, so the pool applies ruling 33's per-key share across every connection
and every front that reaches the server. Fronts with different keys split that share per front, silently, so every front
that reaches one server takes the same key. A depth-8 tree holds 8 children and 8 sockets, and ADR 0024's sizing,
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
- The server's clock ends the guest. The pool arms the limit at `ms` plus 250 ms from the job's arrival, on Node's
  monotonic clock, and kills the child when it passes (ADR 0024 section 8). Node's timers can fire up to about 1 ms
  early (measured, research B3), workerd's `performance.now()` steps in whole milliseconds (measured, A7), and transit
  is 0.17 to 0.55 ms, so without a margin a truthful server's `timeout` could reach the front before the front's limit.
  The margin acts only when the front's close does not arrive, and stays within promise 2's 1 s. The front's close at
  its own limit reaches the server first, because the server's limit starts later by the job's transit and the margin;
  either ends the child. The child's `RLIMIT_CPU` of 300 s (ADR 0024 section 2) is the last stop if the server stalls.
- `remainingMs` comes from the front's clock (section 3, step 8), and the core computes a composed child's `deadlineMs`
  from the request deadline on that clock.
- No deadline lives in the child.

ADR 0026's guards and this driver:

- Ruling 26 (isolates reused only within a tenant's slots) has no counterpart. One job per child (ruling 1) reuses
  nothing.
- Ruling 27 (slots named per root principal and held by Durable Objects) has no counterpart. The machine-wide bounds are
  the pool's: `size`, `maxProcesses`, `maxQueue`, `maxQueuedBytes`, and ruling 33's share by the tree's keyed tenant,
  which holds across all front isolates and workerd processes that reach one server. The core's admission (ADR 0036)
  counts per front isolate, as ADR 0023 section 8 says for workerd.
- Ruling 28's frozen-clock probe is replaced for this driver by section 6's handshake. The probe asks whether the
  platform ends a loop. Here the server ends it, so the question is whether a server that proved its limits answers on
  this binding.
- The kill-rate backoff (ADR 0026 section 10, W7a) and the budget ledger (W7b, W7c) have no counterpart. They guard a
  bill per child second and the platform's abuse thresholds; a self-hosted child costs CPU on the operator's machine,
  bounded by the pool's ceilings and its failed-start backoff. The driver takes no `budget` option.
- `cpuMs` has no counterpart: the pool ends a child by a clock that keeps time.

### 6. When the driver reports `preempts`

`createExternalDriver` returns a promise. It resolves only after a handshake: one socket, the upgrade answered and the
server's hello read, each within 5 s (the upgrade through an `AbortSignal`, research A3), and these checks. Each failure
rejects with an `ExternalExecutorRefusedError` whose `code` is stable and whose message has ADR 0024 section 4's
catalogue form: the cause with the values read (a string from the hello escaped and cut by `escapeAndCut`), the Fix,
then each Opt-out with its cost, and an anchor in `docs/external-executor.md`. Golden tests pin each text, and each Fix
line comes before its Opt-out line. The socket is closed:

1. The binding, or the URL, answers the upgrade with 101 and a `webSocket` whose 101 names no extension or subprotocol.
   A rejection, the abort at the 5 s bound among them, is `external-unreachable`. It lists the causes workerd does not
   tell apart: no server at the path; a `socketPath` that differs from the config's `unix:` address; the front's user
   outside the directory's group, a missing setgid bit, or a default ACL on the directory; a stale socket with nothing
   listening. It quotes the rejection's message escaped and cut to 256 bytes, carries workerd's reference id when the
   rejection has one, and says that workerd's log line whose `wdErrId` equals that id names the OS error (measured,
   research A3). It does not branch on the message, which varies by workerd version (A2). Another status, a 3xx
   included, never followed, a 101 without a `webSocket`, or a 101 that names an extension or a subprotocol, is
   `external-upgrade`, naming the status: for a 404, the address answers HTTP but is not an executor server; for a 503,
   the server is at its `maxConnections`.
2. The first frame is a hello that decodes within its cap, within 5 s (`external-hello`).
3. `wire`, decoded alone first, is 1, `auth` is `none`, and `runnerVersion` equals the front's own (`external-wire`,
   naming the front's version and the server's; fix: build the Worker bundle and start the server from one
   `@restact/runner` version, then restart both).
4. `pin` and `integrityDigest` equal the front's own, imported from `gen/integrity.js` as `front.ts` imports `pin`, with
   the digest recomputed at construction (section 2) (`external-pin`). The core records artifacts under a pin, and must
   never record one compiler's hash under another's (ADR 0015 section 6).
5. `transport` is `unix`, or the front sets `trustedLocalUsers: true` (`external-loopback`; Fix: the binding over a Unix
   socket, or under `wrangler dev` the plugin binding if XW reproduces it (section 11); Opt-out:
   `trustedLocalUsers: true` on both halves, development only, at the cost that any local user can submit jobs or stand
   in for the server).
6. `containment.uncontained` is false, or the front sets `uncontained: true` (`external-uncontained`, R5; Fix: start the
   server under a preset; Opt-out: `uncontained: true` on the front, with ADR 0024's cost text, `COST_BASE`, and "an
   escape that owns the server reaches every open call's imports, inputs and answers"). A front whose operator has not
   said so never runs verbs on an uncontained server.
7. `memoryLimitBytes` is within ADR 0024's range, `maxOutputBytes` is 67,108,850, the other caps are within the process
   executor's, and `containment` is coherent: `uncontained` is false exactly when `reach` is `test` and `preset` is not
   `none` (`external-hello` otherwise).
8. The call is made inside a request (`external-global-scope`, which names the fix: build the driver in a handler).

On success the driver reports `preempts: true`, `asyncImports: true`, `heapCap: true` and `httpFrames: true`;
`memoryLimitBytes`, `maxOutputBytes` and `wasmVerbs`' `pin`, `maxComponentBytes` and `maxMemoryBytes` from the hello;
and a frozen `containment` copied from it, never put in discovery, `/openapi.json` or a response. Every string a server
sends that the front may print, `runnerVersion`, `presetVersion` and each `notContained` item, is kept with each
character outside printable ASCII replaced by `?`, as ADR 0019 does for `preemptsReason`, since hosts print the report
(ruling 20) and the text comes from a hostile channel. It reports no `fuelClamp`, as the process executor reports none.
A pool exists only once its proof passed (ADR 0024 section 6), and the server listens only after its pool has started,
so a hello is the server's statement that its limits were proven. The front cannot check that beyond the facts the hello
carries.

The front's Worker runs at a compatibility date on or after 2025-01-01, on which a pending promise from an ended request
rejects rather than hangs (measured, research A1); the docs name that floor, and their config sets a later date. Every
request that awaits the construction promise gets its outcome while the request that started it awaits it too, and the
wrapper's `ctx.waitUntil` keeps that request alive until construction settles (section 1).

The driver pins every hello field except `presetVersion` and `notContained`, which change with a bubblewrap upgrade and
stay informational. Every call reads a hello first (section 3, step 4). A call whose hello differs in a pinned field
ends `unavailable` before the job is sent, with a message under the core's `operator: ` prefix, so the client reads "the
verb runner needs its operator; nothing ran" with no `Retry-After` (ADR 0023 section 5). A `start-failed` event
classified `server-changed` carries the fix: the names of the pinned fields that differ, then "restart the front, start
the server with its former options, or rebuild the Worker bundle". The server's values go only in `untrustedHead`. A
server restarted with the same options and package answers the same facts, and calls go on.

So the driver fails closed on every error: a missing socket file, nothing listening, a refused or redirected upgrade, an
upgrade or hello not answered within 5 s, a malformed hello, a version, pin or digest that differs, an incoherent
containment report, a loopback server without the statement, an uncontained server without the front's statement, a call
at global scope. Before construction each one rejects the promise, and no driver exists to report `preempts`. After
construction each one ends a call `unavailable` with no job sent.

### 7. Trust

The socket is the boundary between the front, which holds every caller's authority, and the server, which holds none.

Whoever can connect can submit jobs that skip the core's policy, admission and tenant limits: they run arbitrary code
under the pool's limits and can hold the pool's places. They gain no caller's authority, because the server holds no
store, secret or binding, and a job's imports reach only the connection that submitted it. So the socket is for the
front alone, and the server enforces that through the file system before it listens:

- `socketPath` is absolute, at most 107 bytes, and never abstract. A `unix-abstract:` name has no permissions, and the
  server never listens on one.
- Its directory exists, is a directory and not a symbolic link, is owned by the server's user, is not writable by group
  or others, and is not searchable by others (`socket-dir`). The server resolves the path with `realpath`. Every
  directory on the configured path, every directory on the target path of any symbolic link met while resolving it, a
  link inside another link's target included, and every directory that holds such a link is owned by root or the
  server's user and is not writable by group or others, the sticky bit included (`socket-ancestor`; fix:
  `$XDG_RUNTIME_DIR` for one-user development, a `tmpfiles.d` directory under `/run` for production), as ADR 0024 has it
  under ruling 18 (R7). A directory that holds a link is on that list because whoever can write it can repoint the link.
  A symbolic-link component passes only when root or the server's user owns it; its mode is ignored. The checks are one
  pure function over `lstat` records. `/tmp`, `/var/tmp` and `/dev/shm`, which any local user can write, are refused,
  and so is any ancestor its group can write, since the checks cannot tell who is in that group. `/var/run` linking to
  `/run` passes, because `/var` and `/run` are both root-owned and not writable by group or others.
- The checks read mode bits only: access and default ACLs, and the membership of the directory's group, are not checked
  (Threat model).
- The server reads the path with `lstat` before any connect. A socket owned by any other user refuses the start
  (`socket-path`, naming its owner) and is neither connected to nor removed. A socket of the server's user that answers
  a connect refuses the start (`socket-in-use`); one that does not is removed and replaced, since Node's `listen`
  otherwise fails on it with `EADDRINUSE` (measured). Any other kind of file refuses it (`socket-path`) and is never
  removed.
- After `listen` the server sets the socket's mode to 0660 and reads the path once with `lstat`. It must be a socket
  owned by the server's user, of mode 0660 (`socket-in-use` otherwise: one server listens on a path), whose group is the
  directory's (`socket-group`; fix: set the directory's setgid bit, as mode 2750 does). The directory's group names who
  may connect: workerd's user and no other. The docs' recipe is the `tmpfiles.d` line
  `d /run/restact 2750 restact-executor restact-front -`, which recreates the directory at every boot, then
  `setfacl -b -k /run/restact`, with a group whose only member is workerd's user and a workerd config that names a
  `unix:` address, never `unix-abstract:`. The alternative is one user for both halves and mode 0700, at the cost the
  Threat model states.
- Before `ws` takes the upgrade, the server answers 403 to a request that carries `Origin` or any `Sec-Fetch-` header,
  or whose `Host` is not byte-equal to its expected value: `restact-executor` on the Unix socket, and with `loopback`
  the literal address and port it listens on (`127.0.0.1:<port>` or `[::1]:<port>`). Each refusal emits a coalesced
  `protocol-breach` event (`security: true`) classified `origin` or `host`. A browser sends `Origin` on every WebSocket
  handshake and a DNS-rebound page sends its own name as `Host`, so no web page reaches the server; `trustedLocalUsers`
  states trust in local users, not in web pages. workerd's upgrade carries none of the refused headers, and its `Host`
  is the binding URL's host or, in the URL form, the literal address and port, so the check refuses no front (measured
  for 127.0.0.1, research A5; XW records it for ::1).
- The path lies outside every directory a preset binds into its children: `socket-in-sandbox` compares it with the
  package root and every bind source of `bwrapArgv`, read-only ones included. At proof time the socket does not exist
  yet, so the reach target is its directory: `createProcessPool` takes an internal, unexported list of extra reach
  targets, each a directory that a canary must find absent or not searchable; the server passes its socket's directory,
  and the limit shell names no socket (`reach-socket`, an amendment to ADR 0024 section 4). A read-only mount is never a
  barrier for a socket path: `connect` succeeds through one and `faccessat` reports the socket writable (measured,
  research B4.1). Under bubblewrap the path is outside the child's mount namespace; under the uid preset a slot's uid is
  "others" to the directory. Under `uncontained` the child runs as the server's user and can connect, and the reach test
  is skipped, as ADR 0024 has it.

The server runs as a user of its own, never root. The bubblewrap preset refuses a root host and the uid preset allows
one (ADR 0024 section 7), so the operator keeps this rule. One user for both halves works, at a cost: under `uncontained` an escape owns the server's user, and with one user it would own workerd's
process, config and secrets too, so the docs run two users. The server neither reads nor checks its environment. The
docs' unit gives it an empty one, and it takes no option that names a store, a secret or a binding.

The server's frames are hostile to the front even under a preset: an escaped verb there controls only its own child's
stdout, which the server decodes as hostile, but an escape that owns the server forges frames on every open socket
(Threat model).

The front connects to whatever listens at its configured address and cannot inspect the path, so whoever can write the
socket's directory or create its name while it is absent, or with loopback bind the port first, can stand in for the
server (Threat model). The directory checks keep the first to the server's user and root; loopback needs a named
statement on both halves and serves development only (R3); and both forms follow no redirect, while the URL form takes
only a literal loopback address (section 10).

### 8. Loss and codes

| Event                                                                                                                                                                                                                                                                                                  | Code                                                                                                                                                                          | Core's answer                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A failed connect: no socket file, nothing listening, a rejected `fetch`, an upgrade or a hello not answered within 5 s while time is left, an upgrade answered with a status other than 101 or 503 (a 3xx included, never followed), a 101 without `webSocket` or naming an extension or a subprotocol | `unavailable`                                                                                                                                                                 | 503, nothing ran. The front starts nothing for 1 s, doubling to 5 s (R11), and refuses calls meanwhile with `retryAfterMs` set to the time left; only the hello of a connection opened after the backoff began resets it |
| An upgrade answered 503 (the server's `maxConnections`)                                                                                                                                                                                                                                                | `unavailable`, with the front's own text                                                                                                                                      | 503, nothing ran, `Retry-After: 1` from the core; no connect backoff; a `start-failed` event classified `server-full`                                                                                                    |
| A hello that is malformed or off the pinned facts                                                                                                                                                                                                                                                      | `unavailable`                                                                                                                                                                 | 503, nothing ran; for facts that differ, the core's operator text and no `Retry-After`                                                                                                                                   |
| `refused` `closed`, `parent-ended`, `queue-full`, `backoff` or `child-start-failed`, before any call or log frame                                                                                                                                                                                      | `unavailable`, with the front's own text for the reason                                                                                                                       | 503, nothing ran, `Retry-After: 1`                                                                                                                                                                                       |
| `refused` `operator` or `bad-job`, before any call or log frame                                                                                                                                                                                                                                        | `unavailable` under the core's `operator: ` prefix, with the front's own text                                                                                                 | 503, nothing ran, no `Retry-After` (ADR 0023 section 5)                                                                                                                                                                  |
| `refused` after a call or log frame                                                                                                                                                                                                                                                                    | `host-error`                                                                                                                                                                  | 500; `protocol-breach`, `security: true`                                                                                                                                                                                 |
| The socket closes or fails after the job was sent and before `done`, whatever its close code: a server restart, a killed server, a frame over the server's `maxBufferedBytes`, a call that ended on the server while an import ran                                                                     | `host-error`                                                                                                                                                                  | 500, may have written; an `executor-lost` event classified `no-import-served` or `import-served`                                                                                                                         |
| A frame that breaks the protocol: undecodable, over its cap by its declared length, a tag the phase does not allow, a wrong id, a request while one is outstanding, a 65th log line, a text message, a message over 1 MiB                                                                              | `host-error`                                                                                                                                                                  | 500; `protocol-breach`, `security: true`                                                                                                                                                                                 |
| An import's answer of more than 65,536 list items or 64 MiB                                                                                                                                                                                                                                            | `host-error`                                                                                                                                                                  | 500; an `answer-too-large` event classified by the import, such as `object.query`, `security: false`                                                                                                                     |
| `done` with `unavailable`                                                                                                                                                                                                                                                                              | `host-error` (ruling 30)                                                                                                                                                      | 500                                                                                                                                                                                                                      |
| `done` with `timeout`, the front's clock within 1 ms of the limit or past it, or its own deadline timer fired                                                                                                                                                                                          | the front's own `timeout`                                                                                                                                                     | 504                                                                                                                                                                                                                      |
| `done` with `timeout` more than 1 ms before the limit                                                                                                                                                                                                                                                  | the claim, with `minted: false`                                                                                                                                               | as ADR 0023 section 3 for a claimed code                                                                                                                                                                                 |
| `done` with any other code                                                                                                                                                                                                                                                                             | `minted` re-derived: a pair the front handed in this call, the `unsupported-feature` pair among them, or `trap`, `memory-limit`, `host-error`, `RUNNER_CODES` or `WASM_CODES` | as ADR 0023 section 3                                                                                                                                                                                                    |
| The front's timer or the signal                                                                                                                                                                                                                                                                        | `timeout`                                                                                                                                                                     | 504; the socket closes and the pool kills the child                                                                                                                                                                      |
| `close()`                                                                                                                                                                                                                                                                                              | calls not yet sent `unavailable`; calls in flight run to their own deadline, as the pool's `close` does                                                                       | 503 for the first                                                                                                                                                                                                        |

A message over 32 MiB from the server never reaches the front under `wrangler dev`'s global `fetch` (Evidence), and the
front sees no close or error for it. Section 9's 1 MiB cap keeps a conforming server from sending one, so this is a
server that breaks it. The call ends at its deadline as the front's own `timeout`, the row for the front's timer, not as
a lost executor.

Nothing ran when the job frame was not sent. A `refused` frame that comes before any call or log frame gets the same
answer on the front's own observation, not on the server's word: the front served no import for that call, so no store
write and no other effect that passes through an import landed. An effect outside the front's view needs an escape,
which the Threat model already grants any answer. Once the job is sent the front cannot see whether a child started, so
every later loss is a lost executor (ADR 0023 section 5). The front knows one thing more: every write a verb makes goes
through an import that the front serves, so a call that served no import wrote nothing, whatever the server claims. This
record does not use that observation to call any other loss "nothing ran"; ADR 0023 section 5's split stays as it is for
every driver. `executor-lost`'s classification records it: `no-import-served` when the front served no import for the
call, else `import-served`. Both stay `host-error`, may have written, and the docs say that the first bounds only writes
made through the front, not a network write by an escaped child under the uid preset, which keeps the network (ADR
0024).

A server restart ends the calls in flight `host-error`, and their children end with the server: bubblewrap's
`--die-with-parent` ends them under that preset; under the uid preset the helper ends every slot at end of file (ADR
0024 section 8); otherwise a waiting child reads end of file and exits, and `RLIMIT_CPU` ends a looping one. New calls
are `unavailable` while nothing listens, and go on once the restarted server's hello matches.

The connect backoff stops at 5 s, where ADR 0023 section 5's stops at 30 s (R11): a failed connect on a Unix socket
costs one local system call, and a 30 s step could keep calls refused for up to 30 s after the restarted server is
ready.

`Retry-After`: the front's connect backoff is its own failed start, so ruling 31 lets it set `retryAfterMs`. A 503 at
the upgrade and a `refused` frame are claims from a hostile channel, so the front sets no `retryAfterMs` for them, the
core sends `Retry-After: 1`, and the front's text names the reason, never the server's text, as the Dynamic Workers
front does (ADR 0026 section 9). `refused operator` and `refused bad-job` are ADR 0023 section 5's operator case: the
core's operator text, no `retryAfterMs` and no `Retry-After`. The front's text and event fix for `refused operator` say
"the executor server's pool needs its operator (every slot lost, or a helper that cannot start): read the server's log,
then restart the executor server". The event for `refused bad-job` says "the server rejected the job this front built:
check that both halves run one `@restact/runner` version, then report it". Each reason emits a coalesced `start-failed`
event classified `refused-<reason>`, a fixed word that never carries the server's text. An escaped server that claims
`operator` gains nothing it lacks by refusing. Nothing is retried (ADR 0023 section 5).

### 9. Caps and backpressure

- Frames: section 2's table, each cap checked on the declared length at the frame's header. A job, a call, a result and
  a done are capped at 64 MiB each (ruling 3), a log frame at about 4.1 KiB. `maxOutputBytes` is 67,108,850, the process
  executor's, so discovery advertises the same component `maxOutputBytes` on both (ADR 0024 section 3). A `compose`
  input over 12 MiB is cut by the child (ADR 0024 section 3) and answered `413` by the core.
- Messages: 1 MiB each, both ways. This cap alone keeps a message below workerd's 32 MiB limit; section 9 relies on no
  refusal from workerd. A message over 32 MiB from the server is not delivered under wrangler's global `fetch` (Evidence),
  and section 8 gives the call's outcome. `ws`'s `maxPayload` bounds a
  message's reassembled size at the frame header (by reading `ws` 8.23.0's source, with a probe, research B1.3).
- Lockstep: per call the front sends one job, then one result for each call frame; the server sends one hello, at most
  one call frame at a time, at most 64 log lines, and one done or refused. Bytes in flight on a socket are therefore
  bounded by the caps, at most one 64 MiB frame and 64 log frames of about 4 KiB each way, and the protocol needs no
  flow control of its own.
- Server: `maxConnections` (by default the pool's checked `maxProcesses` plus `maxQueue` plus 64, 137 at the pool's
  defaults; below `maxProcesses` plus `maxQueue` a `RangeError`; at most 4,096, with section 10's rule when the default
  would pass it) is enforced at the upgrade with HTTP 503. Node's `server.maxConnections`, the accept cap, is twice
  `maxConnections`. Node closes a connection past it at accept with no bytes (measured, research B2.2), which the front
  reads as a lost connection and backs off, so only a flood past twice `maxConnections` reaches the front's backoff, and
  a connector that can hold that many connections can cause it. At start the server reads its soft open-file limit from
  `/proc/self/limits` and refuses to start with `open-files` when the limit cannot be read or is below the accept cap
  plus 4 times `maxProcesses` plus 64.
- The server's HTTP listener: the `upgrade` handler writes its own 404, 403 and 503 as a complete response with
  `socket.end` before `handleUpgrade`, never through `verifyClient`, which `ws` discourages (by reading, research B1.4);
  a `request` handler answers every request without the upgrade with 404 at once, since with no such handler Node never
  answers it (measured, B1.5). `headersTimeout` and `requestTimeout` are 5 s, `connectionsCheckingInterval` is 1 s,
  because the 30 s default would let a 5 s deadline run to 35 s (measured, B2.1), and `maxHeaderSize` is 16 KiB. A
  connection that never upgrades holds a descriptor and at most 16 KiB of head until the next sweep after its 5 s.
- Buffers: `maxBufferedBytes` (268,435,456 by default, the pool's `maxQueuedBytes` default) bounds bytes received in
  frames not yet handed to the pool, summed over connections and counted by the readers' `allocated` bytes as they
  arrive; a declared length reserves nothing (ADR 0024 section 3). A job frame that would pass it is answered
  `refused queue-full` and its connection closed. A later frame that would pass it ends the call: the server aborts the
  pool call, closes the connection with code 1013 and no `refused` frame, and emits an `executor-lost` event classified
  `buffer-full`. The front never reads the close code to classify: it reads any close after the job and before `done` as
  a lost executor (section 8), never as a breach. The server sends `refused` only in answer to a job, before a child has
  it. A connection whose whole job frame has not arrived 5 s after its hello is closed, with a `start-failed` event
  classified `job-wait`. The pool's `maxQueue`, `maxQueuedBytes`, `size`, `maxProcesses` and ruling 33's share apply
  after.
- Front: no ceiling of its own. The core's admission and the request deadline bound its calls, and each socket's buffers
  are bounded as above. Per call the front holds at most one job, one outcome and the reader's copy, each at most 64
  MiB.
- Worst-case server memory, for verbs that stay in the engine: the process executor's (ADR 0024 Threat model, 9.6 GiB by
  default plus `maxQueuedBytes`), plus `maxBufferedBytes` inbound, plus, outside both of the server's ledgers,
  `maxConnections` times 1 MiB of `ws` reassembly and 8 unsent pongs of at most 64 KiB each, plus at most 4 MiB of
  recorded refusal pairs for each of `maxProcesses` jobs, plus at most `maxProcesses` times 67,372,288 bytes of unsent
  frames. That last term is one 64 MiB frame and 64 log frames for each connection and `maxProcesses` such amounts
  over all of them. A frame that does not fit the total first ends finished connections that have not read their
  outcome, oldest first, and is refused if it still does not fit. A connection also holds at most 256 unsent
  messages. At the defaults (`maxProcesses` 9, `maxConnections` 137) the terms are 9.6 GiB, and then in bytes
  268,435,456 (`maxQueuedBytes`), 268,435,456 (`maxBufferedBytes`), 215,482,368 (reassembly and pongs), 37,748,736
  (refusal pairs) and 606,350,592 (unsent frames), about 10.9 GiB in all. Each connection also holds `ws`'s records of
  up to 4,096 held reads and 1,024 fragments, and each unsent message has its own overhead; these are bounded by count
  and are not in the sum. The figure
  holds for `ws` 8.23.2 or later: before it, the retained backing buffers of a fragmented message escape `maxPayload`
  (GHSA-rx28-c24h-x234, research B1.6).
- Towards a child, the process executor holds at most one unread reply, of at most 64 MiB (ADR 0024 section 3,
  2026-12-27). It is outside the sum above, which is for verbs that stay in the engine.

### 10. Configuration

The server is `startExecutorServer(options)` from `@restact/runner/process/server`. It runs on Node on
Linux and returns a promise.

| Option              | Default                          | Rule                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `socketPath`        | none                             | exactly one of `socketPath` and `loopback`; absolute, at most 107 bytes                                                                                                                                                                                                                                                                                                                                   |
| `loopback`          | none                             | `{ host, port }`, `host` `"127.0.0.1"` or `"::1"` and nothing else (remote is #607), `port` 0 to 65,535 (0 picks one, for tests); only with `trustedLocalUsers: true`; development only (R3)                                                                                                                                                                                                              |
| `trustedLocalUsers` | `false`                          | the statement that every local user is trusted with the executor; `true` without `loopback` is a `TypeError`                                                                                                                                                                                                                                                                                              |
| `pool`              | `{}`                             | `createProcessPool`'s options, checked by it; `onLog` here is a `TypeError`, since lines go to the front, and `onEvent` here is a `TypeError` that names the server's `onEvent`, which receives the pool's events                                                                                                                                                                                         |
| `maxConnections`    | `maxProcesses` + `maxQueue` + 64 | integer, at most 4,096; a `RangeError` naming the three when it is below the pool's `maxProcesses` + `maxQueue`, when it is left unset and its default would pass 4,096, or when that floor itself passes 4,096. Node's accept cap is twice it (section 9)                                                                                                                                                |
| `maxBufferedBytes`  | 268,435,456                      | integer, 16,777,216 to `Number.MAX_SAFE_INTEGER`                                                                                                                                                                                                                                                                                                                                                          |
| `onEvent`           | the default sink                 | as `createProcessPool`'s; it gets the pool's events and the server's own: `protocol-breach` from a client (`security: true`), classified `origin` or `host` for section 7's refusals; `start-failed` classified `server-full` (an upgrade refused at `maxConnections`) or `job-wait` (no whole job within 5 s); and `executor-lost` classified `buffer-full`; each coalesced as ADR 0023 section 5 has it |

Options are read as `process/options.ts` reads them: own data properties only, each once. A wrong type is a `TypeError`
and a number out of range a `RangeError`; one error names every bad option, and any type error makes the whole a
`TypeError`. The started server has a read-only `address`, `containment` (the pool's report) and `connections` (`open`,
the WebSockets from the 101 to the socket's close, which `maxConnections` is compared with; `refused`, the upgrades
answered 403 or 503 since the start), and `close()`: it stops listening, answers jobs not yet handed to the pool with `refused closed`, lets
calls in flight run to their deadline as the pool's `close` does, then closes the pool and every socket. A client sets its
job's `ms`, so `close()` can wait for as long as that, about 24.9 days at most; the service manager's stop timeout ends
such a server.

Amended 2026-12-23 (issue #711): the floor of `maxConnections` and its default come from the started pool's own
`maxProcesses` and `maxQueue`, never from a second read of the `pool` option. The type of `maxConnections`, the integer
rule and the 4,096 cap are checked with the other options, before the pool starts. The `RangeError`s that need the
floor (a value below it, a default past 4,096, a floor past 4,096) reject after the pool has started and before the
server listens. Each stands alone in its error, and the server closes the pool first. The open-file check of section 9
needs the accept cap, so it runs at the same point under the same rule: its refusal is the only one in its rejection,
and the pool closes first.

After the options pass, the start refusals reject the promise. The server imports `ws` when it starts: `ws` is an
optional peer dependency of `./process/server`, range `^8.23.2` (R1), and without it the start refuses with
`ws-missing`, which names the install command. 8.23.2 fixes two High advisories that 8.23.0 carries, GHSA-w7p6-25gg-jppr
and GHSA-rx28-c24h-x234 (by reading, research B1.6). A peer range binds no install, so the server reads
`ws/package.json`, which the package's `exports` map allows (measured, B1.7), and refuses a version below 8.23.2, or one
it cannot read, with `ws-version`, naming the version found, the range and the install command. The server's refusals
are one catalogue in ADR 0024 section 4's form, each with a stable `code`, the values read, the fix and a docs anchor:
`socket-dir`, `socket-ancestor`, `socket-path`, `socket-in-use`, `socket-group`, `socket-in-sandbox`, `reach-socket`,
`ws-missing`, `ws-version` and `open-files` (section 9), then the pool's own refusals
unchanged. One rejection lists every refusal in catalogue order. The pool starts first, and the server listens only once
it has.

The server checks each job before it calls the pool: the case its `op` names, `ms` finite, above 0 and at most
2,147,483,647 (the timer ceiling `front.ts` uses), `tree` through `parseTree`, `correlationId` 1 to 128 printable ASCII
characters. A job that fails is answered `refused bad-job`, and a client that sends anything else out of place, or a frame that does not decode, gets
a `protocol-breach` event (`security: true`) and its connection closed. No other connection is affected. Each pool
outcome of code `unavailable` carries an internal reason beside `retryAfterMs`, which the server maps to a `refused`
reason: `operator` for the pool's operator case (the scheduler's every-slot-lost refusal, a helper that cannot start).
The server never reads a message's text.

None of these codes, and no event classification, is a `restact_code` or reaches a response; a call's answer carries
only the codes section 8 names.

The pool's forwarding mode is internal and not exported. It is one branch at the import lookup in `scheduler.ts`'s
bridge: when a job carries a forwarder, the pool calls it in place of the lookup, appends no `remainingMs` to `compose`,
and hands its `Reply` (`dispatch.ts`'s type) to the child and to `replied` unchanged. The mode also has a
raw-line log sink, a log flag and an event sink. Log lines are handed raw, cut just past 4 KiB, after the pool's count
and its stream and level checks. The log flag says whether the call has a sink, and the child is told it. The
forwarder, the raw-line sink and the flag are reached through an internal, unexported job field; the event sink, which
receives the pool's events for the server's `onEvent`, is in the pool's internal argument. A test pins that no
`createPool` or `createProcessPool` option reaches the forwarding mode. Raw lines matter because `escapeAndCut` quotes and escapes, so a second pass
at the front would change the text; ADR 0023 section 3 has the host escape once, and the front is the last host before
the sink. ADR 0024 slice 7 builds this mode as part of the slice, not X4 (R6).

The pool interface is what the server calls: `invoke`, `validate`, `wasmVerbs.compile` and `wasmVerbs.invoke` with
section 3's step 6 options, each in forwarding mode with its forwarder and its raw-line sink, each resolving an ADR 0023
outcome whose `unavailable` carries the internal reason; `containment`, the report the hello carries; `maxProcesses`
and `maxQueue`, the pool's checked values; the internal list of extra reach targets (section 7); and `close`. X1 commits
it as a TypeScript type that slice 7's pool is type-checked against, and the scripted servers of X2 and X3 and X4's
fakes implement the same type. X1 to X3 and X4a are built against it before slice 7 lands, and X4b onward waits for
slice 7 (R9).

The front is `createExternalDriver(options)` from `@restact/runner/workerd/external`, with no `node:`
or `cloudflare:` import. The entry also exports the construction wrapper of section 1.

| Option              | Default          | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binding`           | none             | exactly one of `binding` and `url`; an object whose `fetch` is a function, called with the URL of section 3, the upgrade header, `redirect: "manual"` and an abort signal, and no other header                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `url`               | none             | `http://127.0.0.1:<port>` or `http://[::1]:<port>`, port 1 to 65,535, no path but `/`, no query, fragment or user info; only with `trustedLocalUsers: true`; development only, for `wrangler dev` (R2, R3). The front calls the global `fetch` with `<url>/restact-executor`, the upgrade header, `redirect: "manual"` and an abort signal. A refused `url` names the literal loopback form to use                                                                                                                                                                                                                                                                          |
| `trustedLocalUsers` | `false`          | accept a server whose hello reports `transport: "loopback"`; required with `url`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `uncontained`       | `false`          | accept a server whose hello reports `uncontained: true` (R5); a boolean, any other value a `TypeError`, as ADR 0019 has it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tenantKey`         | none             | required: a string or `Uint8Array` of at least 32 bytes, one per deployment and the same in every front that reaches one server. The front sends in the job's `tree.tenant` the first 32 lowercase hex characters (128 bits) of HMAC-SHA-256 under this key over the core's tenant, reusing `checkTenantKey` and the HMAC of `tenantNamer` (`workerd/slots.ts`), as the Dynamic Workers driver's `tenantKey` (ADR 0026); `anon` and an absent tenant pass unchanged. Its absence is a `TypeError` whose text says what the key is, how to make one (32 random bytes), that it is passed as a secret binding, and that every front that reaches one server uses the same key |
| `waitUntil`         | none             | Required. Pass `waitUntil` from `cloudflare:workers` to hold a shared compile and its writes for up to 30 seconds from compile start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `onEvent`           | the default sink | `start-failed` (classified `unreachable`, `upgrade`, `server-full`, `hello`, `wire-mismatch`, `pin-mismatch`, `loopback`, `uncontained`, `server-changed` or `refused-<reason>`), `backoff-entered`, `backoff-left`, `executor-lost` (classified `no-import-served` or `import-served`), `answer-too-large` (classified by the import), `protocol-breach` (`security: true`), each with the call's correlation id; the default prints through `console.warn` as ADR 0023 section 5 has it                                                                                                                                                                                   |

The front's event coalescing never depends on a timer armed in a request that may end: a timer armed in a request that
ends with no live socket never fires (measured, research A1). A held event is released by the next event of its kind
once the window has passed, through a time comparison, and `backoff-left` is emitted by the first call after the
backoff. The Dynamic Workers front's coalescer (`front.ts:302-306`, `events.ts:99,106`) arms such a timer; a follow-up
issue covers it.

The front takes no `maxTicks`, `wasmMaxMemoryBytes`, `externallyContained`, `budget` or `slots`. The guest caps are the
server pool's and reach the front in the hello, containment is proven at the server, the front states only whether it
accepts an uncontained one, and nothing is billed per child second. Each of these names is a `TypeError` whose text says
where it belongs: the server's `pool` options, or the Dynamic Workers driver.

### 11. `wrangler dev` and miniflare

By reading, wrangler 4.173.1's `config-schema.json` (2026-12-14): wrangler's config has no binding to an external
address. `services` binds one Worker to another and nothing else. `unsafe.bindings` entries go into the Worker's upload
metadata unchanged, and `unsafe.capnp` carries capnp schemas for upload. One field of an `unsafe.bindings` entry is read
in local development: `dev.plugin` names a package whose `plugins` export wrangler loads into Miniflare. Measured with
wrangler 4.173.1, such a plugin can declare an external service: a plugin whose `getServices` returned
`{ external: { address: "unix:<path>", http: {} } }` gave the Worker a binding whose `fetch` upgraded to 101 over the
Unix socket, with `Host` the binding URL's host, as under `workerd serve` (research A8). Wrangler prints that "unsafe"
fields "are experimental and may change or break at any time", and the plugin interface takes Miniflare's internal
option types, so a plugin is tied to that major version (by reading, A8). Slice XW reproduces it (open question 1).
wrangler 4.173.1 runs miniflare 5.20261208.1 and workerd 1.20261208.1, not the versions in this repository's lockfile.

`wrangler dev` reaches the server through the URL form (R2). The server listens on loopback with
`trustedLocalUsers: true`; the front, built with `{ url: "http://127.0.0.1:<port>", trustedLocalUsers: true }`, opens
each call's socket with the global `fetch` and the WebSocket upgrade. It serves development only (R3). By reading,
miniflare 4.20260730.0's `internet` service allows `public`, `private` and `240.0.0.0/4`, and `private` includes
loopback, so its global `fetch` may reach 127.0.0.1; workerd's own default allows `public` only, so a `workerd serve`
config uses the binding form. Measured under `wrangler dev --local` 4.173.1 and under miniflare 4.20260730.0: the global
`fetch` upgrade to a Node `ws` server on 127.0.0.1 resolved 101, with `Host` the literal address and port and a
`CF-Worker` header added (research A5, A8). Slice XW measured the rest of the URL form under `wrangler dev` 4.173.1 (Evidence, 2026-12-15): the upgrade, the
headers, binary messages, 31 MiB messages, an unfollowed 302, 32 sockets at once and 300 in turn, and the error when
nothing listens. The URL form is measured, so Task 11 may start.

XW reproduced the plugin binding (Evidence, M10), so it is the third development path, and it leads the `wrangler dev`
docs while job `wrangler-xw` passes at the wrangler version the docs pin, 4.173.1; the URL form is documented right after it as the fallback, and while the
job is red the docs put the URL form first (R13). The plugin binding needs no loopback and no `trustedLocalUsers`, at
the cost of an interface wrangler labels unsafe, which may change without notice (open question 1). R2 (a) stands either
way: the URL form is built and documented.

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
messages both ways, messages of 8 and 31 MiB intact, the refusal over 32 MiB (close 1009, on that binary only), and a rejected `fetch` when the socket
file is missing (Evidence).

Where the front cannot reach a socket the server listens on, for example a server in a Linux virtual machine and a front
on its macOS host, the URL form over a forwarded loopback port is the development path. The forward's host side binds
127.0.0.1 only. By reading, Lima's default forwards a guest 127.0.0.1 listener to the host's 127.0.0.1, while Colima and
OrbStack can expose 0.0.0.0 or the LAN (research C2); a LAN-reachable forward hands the server to every LAN host, which
neither `trustedLocalUsers` nor section 7's header checks stop. The path is unmeasured. A binding to an external service
in wrangler's config is an upstream request to Cloudflare, after release:
[#612](https://github.com/restact/restact-js/issues/612). Production runs `workerd serve` with a config like section
1's.

### 12. Contract mapping

In this table "server" is the draft's REST:ACT server, here the front with its core; the executor server is part of that
server's runtime, inside its trusted computing base (§security), and the front re-checks it as defense in depth.

| Promise or MUST                                                                           | What this design delivers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Evidence                                   |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| P1: settles once, never rejects, within 1 s of the limit, queueing and the start included | The front's timer settles at the limit or at an abort of `signal`, whatever the server does; every socket and `fetch` error is caught and mapped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | By design; X2's tests                      |
| P2: the guest stops within 1 s of the limit                                               | The strict form, while the server's event loop runs. The front closes the socket at its limit and the server aborts the pool call, which kills the child; the pool's own limit, `ms` plus 250 ms after the job's arrival, is the second stop; `RLIMIT_CPU` is the last if the server stalls                                                                                                                                                                                                                                                                                                                                                                                                                                | The kill: ADR 0024 slice 7. End to end: X6 |
| P3: after settle nothing dispatched, no log line, a late reply dropped                    | The front's settled flag; the socket is closed at settle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | By design                                  |
| P4: ending one call ends no other                                                         | One socket and one child per call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | By design; X6                              |
| P5: a slot is free once its end is observed                                               | The pool frees a slot at its child's observed end; the front holds no slot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | ADR 0024                                   |
| §limits: wall-clock and memory limits per invocation, termination                         | `504` at the limit and the child killed; the child's memory limit, reported as `memoryLimitBytes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | As P2                                      |
| §composition rule 3                                                                       | One deadline (the core's); one call at a time (both dispatch modules); termination at the tree deadline (each frame's socket closes and its child is killed). Promise 2 holds in its strict form while the server's event loop runs. If the server stalls, the front still answers 504 at the limit and serves no later import (P1, P3); the child runs until the server resumes or dies (section 8) or its `RLIMIT_CPU` of 300 s of CPU ends it, a limit armed before it started, and the docs state that bound, as §limits and rule 3 ask (the text that closed restact/restact#221 on 2026-12-03). A stopped server sends the front no close within 45 s (measured, research A4), so the front cannot shorten the bound | By design; X6 at depth 8                   |
| §security: per-invocation limits, SHOULD process or VM isolation                          | Limits as above; process isolation where the bubblewrap or uid preset runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | ADR 0024                                   |
| §security: per-tenant quotas, breakers and spending caps                                  | Ruling 33's share by the keyed tenant across fronts, and the core's admission per front isolate; no metered back end, so no spend breaker (section 5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | ADR 0023, ADR 0036                         |
| §security: reduce timer precision                                                         | As the process executor; unchanged here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | ADR 0024                                   |
| §errors: codes only the server attests                                                    | The front re-derives `minted`; a `timeout` claimed before the limit is unattested                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | By design (ADR 0023 section 3)             |

## Approaches

| Point                                                              | Chosen, and its cost                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Lost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path (ruled: A)                                                    | A Node server wrapping `createProcessPool`, and a workerd driver that opens one socket per call and serves each import with the frame's closures. A second process, a user and a socket directory to deploy; about 5 ms a call and 0.5 ms an import on the hop                                                                                                                                                                                                                              | B, an HTTP callback to a route on the front for each import: both directions need authentication, a callback is matched to its call by a token the server holds, which an escaped server can replay against other calls, and each import costs a request. C, workerd as a thin proxy to a Hono or Express host that runs `createProcessPool`: no new code, but the verbs' stores and imports live in the Node host, so the Worker's own bindings (D1, KV, Durable Objects) are out of reach; the docs name it as another deployment |
| Carrier (ruled: WebSocket)                                         | A WebSocket through an `http` external service: an HTTP status for refusals at the upgrade, and the `injectRequestHeaders` seam for #607. Node has no WebSocket server built in                                                                                                                                                                                                                                                                                                             | A raw stream through a `tcp` external service and `connect()`: measured to work, 2.8 to 3.4 ms a call, and needs no WebSocket server; R1 kept the WebSocket                                                                                                                                                                                                                                                                                                                                                                         |
| WebSocket server (ruled: `ws`, R1)                                 | `ws` 8 from 8.23.2 as an optional peer dependency of `./process/server` only: about 196 KB on disk, MIT, no dependencies of its own, two optional native peers, Node only. 8.23.2 fixes two High advisories that 8.23.0 carries (research B1.6), so the peer range starts there and the server checks the installed version; the workspace overrides miniflare's exact `ws` pin (`pnpm-workspace.yaml`) at 8.23.0, which X4b moves to 8.23.2. workerd, Deno and Bun bundles never import it | Our own RFC 6455 subset: a new parser of the front's bytes, and a 25-line handshake written for the probe was answered 502 by workerd for a cause not found, where `ws`'s was accepted. A hard dependency of `@restact/runner`, which has none                                                                                                                                                                                                                                                                                      |
| Framing                                                            | ADR 0024's codec as one byte stream; message boundaries mean nothing; one reader per socket                                                                                                                                                                                                                                                                                                                                                                                                 | One frame per message: a 64 MiB outcome passes workerd's 32 MiB message cap (measured). A continuation frame: new codec surface for what the stream reader already does                                                                                                                                                                                                                                                                                                                                                             |
| Construction                                                       | An async factory that handshakes, then a hello on every call                                                                                                                                                                                                                                                                                                                                                                                                                                | A synchronous driver that reports `preempts: true` and handshakes on its first call: the core reads `memoryLimitBytes` and the caps at construction, before they are known, and `preempts` would stand before any server proved anything. A handshake at construction only: a server restarted with other options would serve calls under the old facts                                                                                                                                                                             |
| Pinned facts                                                       | Every hello field but `presetVersion` and `notContained`                                                                                                                                                                                                                                                                                                                                                                                                                                    | Byte equality of the whole hello: a bubblewrap upgrade on the server would refuse every call until the front restarts. Nothing pinned: a server restarted `uncontained` would serve a front that started against a contained one                                                                                                                                                                                                                                                                                                    |
| Containment at the front (ruled: a statement, R5)                  | `uncontained: true` on the front before it accepts a server whose hello reports `uncontained`, else `external-uncontained`: a second statement of a fact the server already states and the front cannot check, so that the front's operator, and not only the server's, chooses to run verbs without containment                                                                                                                                                                            | No statement, the front taking the server's proven report: an operator of the server alone could drop containment beneath every front that reaches it                                                                                                                                                                                                                                                                                                                                                                               |
| Log lines                                                          | Raw through the server, escaped once at the front, by an internal job field                                                                                                                                                                                                                                                                                                                                                                                                                 | The pool's escaped line forwarded and its form checked at the front: a new parser of hostile text                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Socket access                                                      | File-system permissions, which the server checks before it listens                                                                                                                                                                                                                                                                                                                                                                                                                          | `SO_PEERCRED`: Node exposes it only through a native addon, a dependency with native code. A shared key on the same machine: #607's seam; loopback stays without one, for development only (R3)                                                                                                                                                                                                                                                                                                                                     |
| `wrangler dev` (ruled: the URL form, R2)                           | A URL form over loopback through the global `fetch`, beside the binding, behind `trustedLocalUsers: true` on both halves and for development only: any local user can connect to the server or stand in for it; its upgrade measured under `wrangler dev` (research A8), the rest unmeasured until XW                                                                                                                                                                                       | A binding in wrangler's config: wrangler 4.173.1 has none for an external address (by reading), so it is an upstream request after release (#612). The miniflare launcher alone: `wrangler dev` users would leave wrangler to develop; it is the second path (R2)                                                                                                                                                                                                                                                                   |
| Loss after the job is sent                                         | `host-error`, as every driver                                                                                                                                                                                                                                                                                                                                                                                                                                                               | "Nothing ran" when the front served no import: true of writes, but it would make this driver's "nothing ran" differ from the family's (ADR 0023 section 5)                                                                                                                                                                                                                                                                                                                                                                          |
| `Retry-After` on a server refusal or a 503 at the upgrade          | 1 s from the core and the front's text; none for `refused operator` and `refused bad-job`, the operator case                                                                                                                                                                                                                                                                                                                                                                                | The server's `retryAfterMs` relayed: a delay a forged frame picks, where ruling 31 excludes a claimed code. A `retryAfterMs` of 1 s set by the front for a 503 at the upgrade: the 503 is a claim from the same channel as `refused`                                                                                                                                                                                                                                                                                                |
| Version signal                                                     | `wire`, decoded alone, as the only version, a fixed path, and a pinned `runnerVersion`: a front and a server from two releases refuse each other, so an upgrade moves both halves together (X7's runbook)                                                                                                                                                                                                                                                                                   | The path's `/vN` bumped with `wire`: two signals that must move together. An informational version: it names the skew in a refusal but guards nothing, and `wire` and the digests do not change between two releases whose `gen/` is identical                                                                                                                                                                                                                                                                                      |
| The tenant the server sees                                         | The core's tenant keyed under a required `tenantKey`, as the Dynamic Workers driver's: one more secret in every deployment, shared by every front of a server                                                                                                                                                                                                                                                                                                                               | The core's unkeyed tenant: it undoes ADR 0023's "No executor receives it". An optional key: a front deployed without one sends no tenant, and the pool's per-key share is silently off                                                                                                                                                                                                                                                                                                                                              |
| Node's accept cap                                                  | Twice `maxConnections`: a descriptor and at most 16 KiB of head per extra connection, for at most one sweep past 5 s                                                                                                                                                                                                                                                                                                                                                                        | `maxConnections` plus 16: a burst past it is reset at accept, and the front reads the reset as a lost server and backs off, so load reads as an outage                                                                                                                                                                                                                                                                                                                                                                              |
| Ancestor rule for the socket's directory (ruled: as ruling 18, R7) | Every directory on the configured path or on a link's target path, and every directory that holds a link, owned by root or the server's user and not writable by group or others, the sticky bit included, as ADR 0024 has it; a link owned by root or the server's user. A Kubernetes pod needs an init container running as root, or containers are not covered at release (X7)                                                                                                           | A sticky exception for an ancestor its group can write, which kept an `emptyDir` with mode 01770 and `fsGroup` usable without root. The checks cannot see the group's members, so a member, such as a pod's sidecar under `fsGroup`, could create the directory's name first and receive the front's jobs and imports                                                                                                                                                                                                               |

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
  a preset, reaches every open socket. It can call those calls' imports as each frame's principal, the caller or, for a
  runs-as-owner frame or an owner accessor, the verb's owner (ADR 0038), within each frame's grants, and through a
  frame's `compose` reach every verb that principal may compose, whose sockets open to the same server; read their
  inputs and sources; and answer them with any value and the codes an executor may mint. That exceeds the caller's
  authority, as an escape does on the thread pool and the uncontained process executor. It reaches the front's stores,
  secrets and bindings only through those open frames, and no call whose socket has closed, with one exception: it
  answers every `compile` it receives, and the core records each answer's hash for the pin and stores the artifact (ADR
  0015 sections 3, 4 and 6), so a planted artifact runs in later calls of that verb after the escape is gone. To
  recover, the operator deletes the ArtifactStore entries under the pin; ADR 0015 section 4's rebuild then refuses (500)
  every listed hash a clean compiler does not reproduce, and those components are redeployed. With one user for both
  halves it also owns workerd's process, config and secrets, so the docs run them as two users. The front accepts an
  uncontained server only with its own `uncontained: true` (R5), so running callers' verbs without containment takes a
  statement from the front's operator as well as the server's. The hello is the server's statement, and a server an
  escape already owns can lie in it, so the check guards a configuration, not an escape.
- An object value reaches the child as capped bytes, through the job or a result frame.
- A caller chooses the root and its input, and spends the pool's places within ruling 33's share and the core's
  admission.
- The server sees each call's token, keyed tenant and correlation id; none names a subject or lets the server confirm a
  guessed one.
- A local process that can connect to the socket, as the server's user, a member of the directory's group, or with
  loopback any local user, can submit jobs that skip the core's policy and admission. It gains the pool's CPU and can
  hold its places, which is availability. It gains no caller's authority: imports reach only its own connection. The
  checks read mode bits only: access and default ACLs, and the membership of the directory's group, are not checked. A
  default ACL both admits named users and shuts out a front admitted by group (measured, research B4.2), so the recipe
  clears ACLs.
- A process that can stand in for the server, one that can write the socket's directory or create its name while it is
  absent, or, with loopback, any local user who binds the port first, receives callers' inputs and verb sources and can
  call their imports as those callers. The directory checks keep the first to the server's user and root (R7). An
  ancestor its group can write is refused, sticky or not, because the checks do not see the group's membership: with
  `fsGroup`, every container in a Kubernetes pod is in the group, and a member that created the directory's name while
  it was absent would have the front dial its socket and send it the front's jobs and imports. `/tmp`, `/var/tmp` and
  `/dev/shm` are refused, since any local user can write them. Loopback needs `trustedLocalUsers: true` on both halves,
  a statement that every local user is trusted. Both forms follow no redirect and the URL form takes only a literal
  loopback address, so neither a wrong URL nor a redirect takes the front's connection off the machine; a stand-in on
  the port still receives the job, as above.
- A web page reaches neither carrier: the server refuses an upgrade that carries `Origin` or `Sec-Fetch-*`, or a `Host`
  other than its own (section 7).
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

Measured on 2026-12-14 by the expert board's research on one Linux x64 machine, each run bounded the same way, with
workerd 1.20261208.1, 1.20261029.1 and 1.20260730.1 (the last at compatibility date 2026-07-01, the others at 2026-10-01
unless stated), miniflare 4.20260730.0 from npm, not this repository's patched build, wrangler 4.173.1 with miniflare
5.20261208.1, and `ws` 8.23.0 as the Node server:

- A1, a promise across requests (workerd 1.20261208.1). An accepted WebSocket with a message listener kept its request's
  context alive after the response, and a second request awaiting a promise that socket settled got the value. A request
  that ended with no live socket left its timer unfired, and a second request awaiting its promise was rejected at
  2026-10-01 ("This promise was created by a request that has since ended, so it can never settle"); at 2024-10-01 and
  earlier dates it hung; from 2025-01-01 it was rejected. `ctx.waitUntil` in the first request carried the promise to
  the second. An accepted WebSocket that nobody closed kept the context and the server's connection alive across later
  requests.
- A2, non-101 answers to the upgrade through the binding, on all three workerd versions. 503, 404, 401, 500 and 200
  resolve unchanged (200 with `webSocket` null), and a server's 502 passes through. A 301 is followed by default and
  resolved 101 from the redirected path; with `redirect: "manual"` it resolves 301. A 101 without `Sec-WebSocket-Accept`
  gives a workerd 502 on 1.20261029.1 and 1.20261208.1 and a rejection on 1.20260730.1, and garbage bytes reject with
  texts that differ by version.
- A3, connect failures (1.20261208.1). No socket file and a socket without the write bit reject with "internal error;
  reference = <id>", and workerd's log line with the same `wdErrId` names the OS error; a stale socket and a regular
  file reject with "Network connection lost."; the socket path appears in neither. A stopped (SIGSTOP) server holds
  `fetch` with no answer for at least 200 s; `AbortSignal.timeout(2000)` ends it at 2,002 ms.
- A4, an open WebSocket whose server is killed gets close code 1006 about 125 ms later; one whose server is stopped gets
  no close or error within 45 s, and workerd sends no keepalive.
- A5, the upgrade's headers. Through the binding: `Connection`, `Upgrade`, `Sec-WebSocket-Key`,
  `Sec-WebSocket-Version: 13` and `Host` the URL's host, with no `Origin`, `Sec-Fetch-*` or extension offer. A Worker
  that forwards the incoming request passes its `Origin`, `Sec-Fetch-*`, extension offer and `Host` through. Through the
  global `fetch` under miniflare 4.20260730.0 and `wrangler dev --local` 4.173.1: `Host` the literal address and port, a
  `Host` set by the Worker ignored, and a `CF-Worker` header; the `WebSocket` constructor offers `permessage-deflate`,
  the `fetch` upgrade does not.
- A6, at global scope `new WebSocket` throws, and `fetch` and `setTimeout` fail, with one text, identical byte for byte
  on the three workerd versions.
- A7, `performance.now()` at 2026-10-01 returns whole epoch milliseconds equal to `Date.now()` and steps by 1 ms.
- A8, `wrangler dev --local` 4.173.1. A Miniflare plugin loaded through `unsafe.bindings`' `dev.plugin` declared the
  external service, and the Worker's binding upgraded to 101 over the Unix socket with `Host` the URL's host. The plugin
  package was resolvable from miniflare's module location, with `NODE_PATH` also set. The global `fetch` upgrade to
  127.0.0.1 resolved 101. By reading, the plugin interface carries no stability tag and takes Miniflare's internal
  option types, and wrangler prints that "unsafe" fields are experimental.

Measured on 2026-12-15 by `packages/runner/test/xw/probe.ts` at commit 41c99de2, slice XW, on one Linux x64 machine, with
wrangler 4.173.1 through `pnpm dlx --package wrangler@4.173.1 --package file:<scratch>/plugin wrangler dev` (the plugin
is a second `--package`, so miniflare resolves it from the dlx install, with no `NODE_PATH`) against a Node `ws` server,
and with the miniflare launcher at compatibility date 2026-07-01 on miniflare 4.20260730.0. The results file does not
record the miniflare or workerd version wrangler ran, so none is stated here:

- M1, M2: the global `fetch` upgrade to `http://127.0.0.1:<port>/restact-executor` and to `http://[::1]:<port>/...`
  resolved 101 with a `webSocket`.
- M3: the server saw `Host` exactly `127.0.0.1:<port>` and `[::1]:<port>`, a `cf-worker` header, and no `Origin`,
  `Sec-Fetch-*` or `Sec-WebSocket-Extensions`.
- M4: binary messages of 1, 1000 and 65,536 bytes arrived as `ArrayBuffer` both ways.
- M5a: a 31 MiB message was delivered both ways. M5b: a 33 MiB message from the server was never delivered to the Worker
  and was not refused, and the server saw close 1006; a 33 MiB message from the Worker reached the server and was acked.
  The close 1009 above holds for the binding on workerd 1.20261029.1 only.
- M6: a 302 with `Location: /restact-executor` resolved as the 302 under `redirect: "manual"`, with 1 request to
  `/redirect` and 0 follow-ups.
- M7: 32 sockets opened at once from one request, none failed (44 ms); then 8 kept and 300 opened in turn, about 7 s, no
  failure.
- M8: with nothing listening, `fetch` threw "Network connection lost."
- M9: the miniflare launcher's global `fetch` gave the same 101 on both addresses, the same headers, the same 302 counts
  and the same "Network connection lost.".
- M10: the plugin binding gave 101 and a reply "hello"; the server saw `Host: restact-executor`; wrangler printed its
  line that "unsafe" fields are experimental and may change or break at any time.

Measured by the research of 2026-12-14 on Node 22.23.4 and 24.22.3 and Linux 7.2.15, from `ws` 8.23.0 and 8.23.2 tarballs:

- B1, `ws` 8.23.0. The server's `perMessageDeflate` is off by default; `maxPayload` (100 MiB by default) bounds a
  fragmented message's reassembled size and its inflated size at the frame header (B1.3). A 503 written with
  `socket.end` in the `upgrade` handler before `handleUpgrade` reaches the client whole (B1.4); with no `request` handler a plain request is left unanswered (B1.5).
  `ws/package.json` is importable under the package's `exports` map (B1.7).
- B2, `http.Server` defaults: `headersTimeout` 60 s, `requestTimeout` 300 s, `connectionsCheckingInterval` 30 s,
  `maxHeaderSize` 16 KiB, `maxConnections` unlimited; the timeouts are enforced by a sweep every
  `connectionsCheckingInterval`, so one can run up to that interval past its value (B2.1). On a Unix-socket listener the
  timeouts answer 408 before an upgrade, and a connection past `maxConnections` is closed at accept with no bytes
  (B2.2); an upgraded socket outlives both timeouts (B2.3).
- B3, a Node `setTimeout` of 1 to 7 ms fired before its delay by `performance.now()` in 746 of 4,000 timers on Node 22
  and 554 on Node 24, by at most 0.978 ms.
- B4, in a user namespace on tmpfs. `connect` to a socket through a read-only bind succeeds, and `faccessat(W_OK)`
  reports the socket writable while it reports the directory `EROFS` (B4.1). With a default ACL on the directory, a
  named user's entry is effective after `chmod 0660`, and a client that matches only the owning group is refused
  `EACCES`, where without the ACL it connects (B4.2).

By reading, from the same research:

- B1.4, `ws` 8.23.0's documentation discourages `verifyClient` and says to handle a client's authentication in the HTTP
  server's `upgrade` event instead; with its `path` option set, `handleUpgrade` answers a wrong path with a bare 400.
- B1.6, two High advisories against `ws` 8, GHSA-w7p6-25gg-jppr and GHSA-rx28-c24h-x234, published 2026-12-09 and fixed
  in 8.23.2; the second retains backing buffers that `maxPayload` does not count.
- B5, a Kubernetes `emptyDir`'s root is 0777, root-owned, not sticky; with `fsGroup` the kubelet gives the root that
  group and ORs in 0660 and setgid, and every container in the pod holds `fsGroup` as a supplemental group.
  `emptyDir.mode` is behind `EmptyDirVolumeMode`, alpha and off in 1.37, beta and on in 1.38. With any of these modes,
  the server's user cannot make a directory that passes section 7's checks without an init step running as root (X7). A
  Docker named volume's root is 0755 and the daemon's root's, and takes the image directory's mode and owner only when
  the volume is new and empty.
- C2, Lima forwards a guest 127.0.0.1 listener to the host's 127.0.0.1 by default; Colima and OrbStack can expose a
  forward on 0.0.0.0 or the LAN; Docker Desktop does not forward a container's own loopback listener. By third-party
  reports, Ubuntu 24.04 restricts unprivileged user namespaces by default, so bubblewrap there needs an AppArmor
  profile.
- C3, `ubuntu-24.04-arm` runners are free for public repositories, and `@cloudflare/workerd-linux-arm64` exists at
  1.20261029.1; the runner image's AppArmor setting was not measured.
- C5, `restact-conformance` is a black-box HTTP client configured by environment, with fixtures read on the machine that
  runs it, no check that restarts the host and no verdict that depends on timing; the Node coupling is the harness's
  `startServer`.

Not measured: anything with a real pool (slice 7 is not built); a 12 MiB job's transit; a tree's concurrent sockets and
the URL form's behaviour under any wrangler other than 4.173.1; workerd's connection behaviour across version bumps, which X6's rows
guard; arm64, until the `ubuntu-24.04-arm` leg is green; the macOS virtual machine path; and the container layouts,
which were read, not run.

## Slices

Each slice starts with test-engineer's failing tests, then ts-engineer, code-reviewer and docs-keeper, and carries a
safety block: no unbounded fork, memory, descriptor or disk probe; every live test under
`systemd-run --user --scope -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300`; a looping verb only with a
deadline of at most 2 s, or `maxTicks` of at most 10,000 where no pool kills it; sockets only in a fresh `mkdtemp`
directory of mode 0700, removed after, under `$XDG_RUNTIME_DIR` or another chain that passes section 7's ancestor rule,
never under `/tmp`; no containment probe outside ADR 0024 slice 8's approved set and its throwaway VM; no `node:` import
outside `src/node/`; no dependency beyond `ws` as R1 sets it, with `ws` and `@types/ws` as devDependencies (X4b).
Nothing is exported before X6 passes; X3 and X4 build their entries unexported. Tracked under issue #319.

- X0 (docs-keeper): this record and its README row; the amendments below once it is accepted.
- Gate before X1 (R4): met (header), and R7 settles the ancestor rule. X1 freezes the wire (the tags, the hello and job
  records, `/restact-executor`).
- XW, the URL form measured under `wrangler dev` (R2), before X3 builds the URL form, and the plugin binding reproduced.
  It is a measurement, with no production code and no tests first, and it builds nothing. A probe Worker in a fresh
  scratch directory outside the repository, run with `pnpm dlx wrangler@4.173.1 dev` under the safety block, against a
  Node `ws` server on 127.0.0.1 and on ::1, measures: whether the global `fetch`'s upgrade to
  `http://127.0.0.1:<port>/restact-executor` returns 101 and a `webSocket`; the upgrade's headers for each server,
  `Host` included; binary messages both ways with `binaryType`; messages of 31 and 33 MiB; a 302 left unfollowed under
  `redirect: "manual"`; 32 sockets open at once from one request and 300 more in turn; the error when nothing listens;
  and the same through the miniflare launcher's global `fetch`. It also reproduces research A8's plugin binding, with
  the plugin package installed by pnpm as a dependency of the probe and no `NODE_PATH`, and records wrangler's `unsafe`
  warning. If the plugin binding reproduces, this record states it as a third development path, which leads the
  `wrangler dev` docs while this job passes, with the URL form right after it as the fallback; while the job is red the
  docs put the URL form first (R13). XW runs as a non-gating `slow.yml` job at the wrangler version the docs pin. The
  results go to Evidence. wrangler does not become a devDependency: the probe pins its version in the `dlx` call and
  runs again for each wrangler version the docs name, and X6 keeps the URL form under test under miniflare. The cost is
  that a wrangler release that changes its outbound rules or its plugin interface shows up at the next XW run, not in a
  gating job. As a devDependency wrangler would bring about 9 MB of its own, 14 direct dependencies, miniflare 5 and
  esbuild, and a second workerd binary (1.20261208.1; the pinned one is 142 MB). If the upgrade does not reach the
  server, the URL form is not built, R2 (a) goes back to Nathan, and the miniflare launcher stands.
- X1, the wire, pure (`src/external/wire.ts`): the hello, job and refused records with their encoders and decoders on
  `process/wire.ts`, the job a variant keyed on `op` and `wire` decoded alone first; the 1 MiB cutter; a stream reader
  over `process/reader.ts` that takes messages of any size up to 1 MiB, with `createFrameReader`'s `capOf(type)` for
  each tag's and each phase's cap; the per-half tag selection; the pinned-facts comparison; `runnerVersion` and
  `integrityDigest` written by the generator, and the shared function on `crypto.subtle`, beside `workerd/digest.ts`,
  that recomputes the digest over section 2's injective serialization (R10); the pool interface committed as a
  TypeScript type (section 10). Tests first: the matrix's wire rows; golden bytes for each frame; a golden digest of the
  WIT tables and the tag map beside `wire: 1`; two different export tables whose values concatenate to the same bytes
  give different digests; a fuzz corpus for both directions as `process-fuzz.test.ts` has for the child's; every frame
  sequence cut at every byte offset decodes the same; a 0x81 job on this wire and a 0xc1 job on the child's channel,
  each refused by its decoder; each pinned field changed alone fails the comparison, and `presetVersion` or
  `notContained` changed alone passes; a hello that declares 64 MiB ends the socket with no more than its header read.
- X2, the front's call machine, pure, with the transport and the clock injected (`src/external/call.ts`): section 3's
  steps 2 to 10 over `createDispatch`, section 8's table, promise 3. X2 extracts the transport-neutral part of
  `workerd/bridge.ts`'s `createFrameBridge` (settle once, own-property serve with `remainingMs`, the call and log
  wrappers over the dispatch module with `logFailed`, and outcome re-derivation including the compile envelope's hash)
  into one module outside `src/node/` and `src/workerd/` with no `node:` or `cloudflare:` import, used by both workerd
  fronts; the external call machine adds the socket carrier, the hello comparison, the job send and `refused`. A
  follow-up issue asks `scheduler.ts:648-651` to take the same own-property rule. Tests first, against a scripted server
  that answers in the pool interface's types (section 10) and a fake clock, the 5 s bounds through a test-only clock
  seam: the Dynamic Workers bridge tests pass unchanged on the extracted module; each row of section 8 with its
  classification, and the matrix's call and loss rows; `compose`'s `remainingMs` from the front's clock; `tree` and
  `correlationId` in the job; `unsupported` for a function the frame's imports do not hold as an own property, its pair
  counted as handed; nothing served, logged or read after settle; after each row, the scripted server's count of open
  connections, read after awaiting its `close` events, back to its earlier value.
- X3, the front (`src/workerd/external.ts`, entry `./workerd/external`): the options, `tenantKey` and the keyed tenant,
  the handshake and its refusals in catalogue form with `ExternalExecutorRefusedError`, `uncontained` and
  `external-uncontained`, the URL form once XW has passed (its rules and `redirect: "manual"`, which the binding form
  passes too), pinned facts, the connect backoff with `retryAfterMs`, events and their timer-free coalescing, `close()`,
  the refusal at global scope, and the construction wrapper of section 1. Tests first: the matrix's handshake and option
  rows, each refusal's code, values, Fix and Opt-out; the connect backoff's timing on a fake clock, 1 s doubling to 5 s
  (R11); the wrapper on a fake clock, its 503 answer and its stored-time backoff; a first request that ends before the
  hello, after which a second request awaiting the same construction settles within 5 s; the URL form's rows once XW has
  passed. A test helper gives `fetch` workerd's upgrade shape (status 101, a `webSocket` with `accept`, `binaryType` and
  events) over a scripted server.
- X4a, the server's checks (`src/node/external/server.ts`), before ADR 0024 slice 7: the options, the `ws` import with
  `ws-missing` and `ws-version`, loopback with `trustedLocalUsers`, the socket path and directory checks as one pure
  function over `lstat` records, link components, the directories on each link's target path and those that hold a link
  included (section 7), with live tests for the cases `chmod` builds and no root; stale, answering and foreign sockets;
  mode 0660 and `socket-group`; the one refusal catalogue. Its live directory tests use a chain that passes section 7's
  ancestor rule, never `/tmp`.
- X4b, the server's connections (entry `./process/server`), after ADR 0024 slice 7, which builds the forwarding mode
  (R6): the `ws` connection lifecycle and the HTTP listener's settings (section 9), the 404, 403 and 503 answers before
  `handleUpgrade`, the hello from the pool, the job checks, the pool calls in forwarding mode with the 250 ms margin,
  abort on close, `done` and `refused`, `maxConnections` and the accept cap, the open-file check and the code of its
  refusal, `maxBufferedBytes` and close code 1013, the 5 s wait for a job, the server's events, `close()`. It adds `ws`
  8.23.2 as a devDependency and declares the `ws` APIs used locally; the workspace override is already 8.23.2. Tests
  first, against a fake of section 10's pool interface for unit tests and the real pool under
  the bubblewrap preset on slice 8's CI images: the matrix's trust and caps rows; a client that sends garbage gets a
  breach event and its connection closed while another connection's call completes.
- X5, the reach target (amendment to ADR 0024 section 4), after ADR 0024 slices 6a to 6c and slice 7 (R9):
  `createProcessPool`'s internal list of extra reach targets, the server's socket directory found absent or not
  searchable by a canary, never by a write-access test; `socket-in-sandbox` from every bind source of `bwrapArgv`,
  read-only ones included. Tests in slice 6's style, with recorded attempts and built launchers, under the bubblewrap
  and uid presets.
- X6, end to end in workerd, after slice 8's images: a test on `test/smoke/workerd-serve.ts`, whose `services` option
  takes capnp text, so an `external` service needs no change to the harness. It runs as its own CI step with its own
  timeout and records its duration. The contract suite (`@restact/runner/contract`, which imports nothing from `node:`)
  runs inside the Worker against the external driver. Hono black-box runs: a JS loop answers `504` within 1 s of its
  limit and its child is gone; a wasm loop; a hung import; composition at depth 8 with `size` 8, its 8 sockets open at
  once from one request; a second tenant; the server killed mid-call gives `500` and leaves no child; the server killed
  with its socket file left, after which the next call answers 503 within 1 s and the request completes; a restarted
  server serves the next call; a server restarted `uncontained` under a front that started against a contained one gives
  `503` whose `detail` is the core's operator text and no `Retry-After`, over HTTP and `/mcp`, and a `start-failed`
  event whose `fix` carries the record's text; a front without `uncontained: true` refuses an uncontained server with
  `external-uncontained`; a cold compile joined by a second request whose leader returns first, the waiter answered with
  the build's outcome; two `protocol-breach` events within 1 s in a request that then ends, and a third more than 1 s
  later in a new request, after which the third and a count of the dropped ones are delivered. A miniflare leg binds the
  same socket through `serviceBindings` and runs the depth-8 tree, and runs the URL form against a loopback server once
  XW has passed; the runner gains `miniflare` 4.20260730.0 as a devDependency, already in the lockfile with its patch.
  Gating on slice 8's images where bubblewrap starts; an `uncontained` leg for development machines, with
  `uncontained: true` on both halves. An `ubuntu-24.04-arm` leg in `slow.yml`, non-gating at first, runs the server and
  the front with the workerd smoke and contract suites, prints the AppArmor setting for unprivileged user namespaces as
  `ci.yml:161` does, and records whether bubblewrap starts.
  Amended 2026-12-28: what was built is under [Amendments](#amendments).
- X6b (or a leg of X6), conformance, before release: a `restact-conformance` leg against a workerd front with the
  external driver and a server under the bubblewrap preset. The binary is a black-box client configured by environment
  (research C5); the slice adds a second `startServer` to the harness (`packages/hono/test/conformance/harness.ts`) that
  starts the executor server and workerd with the front, deploys the same ports through `/act/modules`, and keeps
  `REQUIRED_FEATURES` and the expected lists. An outcome that differs from ADR 0024 slice 9's process-pool leg fails the
  job, and `/.well-known/restact` from the two legs is compared, differing only in the base URL.
- X7 (docs-keeper): the runner README's Runtime matrix row and option tables; the core's refusal text naming each
  preempting driver with its import path (ADR 0023 section 2), which gains `@restact/runner/workerd/external` for
  workerd; the texts at `front.ts:134` and `:138`, `packages/runner/README.md:777-778` and
  `packages/hono/README.md:36-40`, which point to `@restact/runner/workerd/external` for self-hosted workerd once X6
  passes; ADR 0023's Runtimes table row and section 5's note on this driver's 5 s connect backoff (R11); `SECURITY.md`;
  CHANGELOG; the tarball smoke, which imports `./workerd/external` with no `node:` import, and `./process/server` on
  Node, which starts with `ws` 8.23.2 installed and refuses `ws-missing` without it and `ws-version` below it; and
  `docs/external-executor.md` with:
  - the users and the directory recipe (section 7's `tmpfiles.d` line and `setfacl -b -k`, a `unix:` address, never
    `unix-abstract:`), and the install command naming `ws@^8.23.2`;
  - a pair of systemd units and a template unit, `restact-executor@.service`, for one server per deployment: the
    server's script calls `close()` on `SIGTERM`, its unit sets `TimeoutStopSec=` above the host's longest request
    deadline and a memory ceiling sized from section 9, gives the server an empty environment, and the workerd unit sets
    `After=` and `Requires=` on the server's;
  - the workerd config, with `tenantKey` as a secret binding, the statement that fronts with different keys split ruling
    33's share per front, silently, and a compatibility date on or after the 2025-01-01 floor;
  - a table from a developer's machine to a path: Linux with `workerd serve`, the binding over the Unix socket; Linux
    with `wrangler dev`, the plugin binding if XW reproduces it, first while XW's job passes at the wrangler version the
    docs pin, then the URL form as its fallback, the two swapped while the job is red (R13), and the miniflare launcher;
    macOS, a server in a Lima virtual machine whose default forwards a guest 127.0.0.1 listener to the host's 127.0.0.1,
    marked unmeasured (research C2), with the note that Ubuntu 24.04 guests need an AppArmor profile for unprivileged
    bubblewrap or run `uncontained` at its cost; Docker Desktop is not a path, since it does not forward a container's
    loopback listener; or `trustedVerbs: true` for the developer's own code (ADR 0019);
  - for the virtual machine path, that the forward's host side binds 127.0.0.1 only, each tool's default as research C2
    found it (Lima to 127.0.0.1; Colima and OrbStack able to expose 0.0.0.0 or the LAN), and the warning that a
    LAN-reachable forward hands the server to every LAN host, which no header check stops;
  - arm64 listed as unmeasured until the `ubuntu-24.04-arm` leg is green;
  - a "What refuses a wrong setup" table in the runner README's pattern, one row for each `external-*` and `socket-*`
    code;
  - an upgrade procedure: both halves run one `@restact/runner` version, so a second server starts on a second socket
    path, the front is switched to it, and the old server is stopped; and a short probe that reads and prints a server's
    hello, to diagnose a `server-changed` refusal;
  - joining logs: the server's events carry the core's correlation id, the front's `onEvent` maps it with
    `Core.executorContext` while the id is held (256 settled calls), and the operator joins the server's log by that id;
  - the container stance (R7): a Kubernetes pod uses an `emptyDir` without `fsGroup` and runs an init container as root
    that sets its mount root to 0755 and creates the socket's directory owned by the server's user, mode 2750, with the
    front's group, which the front joins through `supplementalGroups`. That field is set for the whole pod, so every
    container in it can connect to the socket, which the Threat model counts as availability, not authority; only root
    and the server's user can create or replace the directory's name. Compose uses an image that pre-creates the
    directory, since a named volume copies the image directory's mode and owner only when the volume is new and empty
    (research B5). X7 measures both layouts, or the docs state that containers are not covered at release, and X7 files
    a follow-up issue for a Kubernetes layout that needs no root;
  - that `executor-lost`'s `no-import-served` bounds only writes made through the front; the stall bound of section 12;
    and the recovery steps after an escape that owns the server (Threat model);
  - the `wrangler dev` paths in R13's order: the plugin binding when XW reproduces it, with wrangler's `unsafe` warning
    and the wrangler version XW's job pins, and the URL form once XW has passed (R2); the miniflare launcher as the
    second development path; wrangler's missing binding and #612, loopback's cost, and approach C as another deployment.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): of what X7 takes from slice 9,
the core's refusal names `@restact/runner/workerd/external`. `./process/server` makes the package check of `./process`
and not its runtime check (`not-node`), which [#1029](https://github.com/restact/restact-js/issues/1029) tracks.

Amended 2026-12-30 ([#1029](https://github.com/restact/restact-js/issues/1029)): `./process/server` makes the runtime
check of `./process` before its package check, so `startExecutorServer` rejects on Bun and Deno with `not-node`, which
no option clears. The refusals of the front and the server link the guide by its full GitHub URL.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): what slice 9 built that X6b
takes: `startServer`'s `makeRunner`, and `sameCells`, which compares a leg with the pinned table by id ([ADR
0008](0008-conformance-ci.md)). Slice 9's comparison of two discovery documents covered features and interfaces only.

Amended 2026-12-30 (slice X6b, [#319](https://github.com/restact/restact-js/issues/319)): the harness compares two whole
`/.well-known/restact` documents, for every contained leg. The document holds no base URL, so the rule is no difference
at all; the walls that a leg measures are given to the server it is compared with.

Amended 2026-12-31 ([#1067](https://github.com/restact/restact-js/pull/1067)): `startExternalServer` starts a new
executor server and workerd for each pass. The Worker and the Node harness use the same `conformanceApp`. The front
connects over a Unix socket. Both the front and the server must report bubblewrap, reach `test` and
`uncontained: false` before the binary runs.

- Each contained run compares its whole discovery document with a thread pool server's before and after deployment.
  The reference gets the same verbs in the same order and with the same time limits. A separate test (X6b.06)
  deploys a WebAssembly component and compares the front and the Node process pool directly using test executors.
- Correction to C5 under Evidence. The results of OPT/COMP-05 and OPT/COMP-06 depend on the time available to
  start children. Each run times a second call through its own front, including the wait for all spare children to
  return. The chain gets 2,000 ms plus nine times that measurement and the fan gets 2,000 ms plus eighteen times
  the measurement. Both limits are capped at 30,000 ms. [ADR 0008](0008-conformance-ci.md) describes the pinned results.

## Test matrix

Beyond ADR 0023's and ADR 0024's:

- Wire: every frame at its cap and one byte over, each refused on its declared length with no more than its header read;
  a hello over 32 KiB; a log frame over its cap; a tag the phase does not allow; `notContained` with 33 items or a
  257-byte item; a job variant case out of range; `ms` of 0, negative, `NaN`, `Infinity` and 2,147,483,648; a `tree`
  that `parseTree` refuses; a `correlationId` of 129 characters or outside printable ASCII; ill-formed UTF-8 in every
  string field; list items past 65,536. From the server, a frame tagged 0x01, 0x02, 0x81, 0x82 or 0xc1, a second hello, and a
  `refused` with an unknown reason, each `protocol-breach`; at the server, 0xa0 to 0xa3 and 0x81 from a connector, and a
  result frame of 65,537 list items, each a `protocol-breach` that closes the connection. A hello of `wire` 2 with a
  different layout gives `external-wire` without reading further; a WIT table or the tag map changed without a `wire`
  bump fails the golden digest; a stale `integrityDigest` refuses `gen-hash`; server strings with characters outside
  printable ASCII print them as `?`.
- Handshake: no socket file; a stale file, which rejects with "Network connection lost.", caught, then 503 with nothing
  ran; a server that accepts and never answers the upgrade, and one that answers 101 and sends no hello, each refused
  within 5 s; a stopped (SIGSTOP) server, which ends the call within 5 s; a 404 for another path, `external-upgrade`
  saying the address is not an executor server; a 503, `external-upgrade` naming `maxConnections`; a 301 through the
  binding and a 302 in the URL form, each not followed, `external-upgrade` at construction and a failed connect per
  call; a 101 that names an extension or a subprotocol; success read as `status === 101` with a `webSocket`, never a
  matched error text; a hello of another `wire`, `runnerVersion`, `pin` or `integrityDigest`; `transport: "loopback"`
  with and without `trustedLocalUsers`; `containment` with `uncontained: false` and `reach: skip`, and with
  `uncontained: false` and `preset: none`, each `external-hello`; a call at global scope, with check 8's text pinned
  against the pinned workerd; the same server restarted, which passes, and restarted with another preset or
  `uncontained`, which ends calls under the core's `operator: ` prefix with no `retryAfterMs` and an event naming the
  fields that differ. A hello with `uncontained: true` against a front with and without `uncontained: true`; a contained
  server under a front with `uncontained: true`, which passes. Each refusal's text has its Fix line before its Opt-out
  line. The construction wrapper: a first request that ends before the hello, after which a second request awaiting the
  same construction settles within 5 s; while construction fails, 503 Problem Details with `restact_code` `unavailable`,
  the fixed detail and a `Retry-After`, the refusal's message only in `onEvent`; the backoff of 1 s to 30 s on a fake
  clock, with no handshake inside it.
- Calls: a frame split across messages, and several frames in one message; a call frame while a result is pending; a log
  line while a call is outstanding; a 65th line; a `done` while a call is outstanding; `refused` after a call frame;
  `done` with `unavailable`, with a forged `trap` text past 4 KiB, with a pair the front never handed; an import result
  over 64 MiB; an outcome of exactly 67,108,850 bytes and one byte more; a frame after `done`, dropped. A server whose
  limit fires at `ms` exactly, against a front clock 1 ms short of its limit, gives 504, never 422. A job's tenant
  differs from the core's tenant for the same caller, and two fronts with one key send the same value. The forwarding
  mode's raw-line sink is reached by no public option.
- Loss: the socket closed before the hello, after the hello, after the job, during an import the front is serving, after
  `done`; the server process killed during a compose at depth 3; the server's `close()` with calls queued and in flight;
  after construction, a server that accepts and never answers the upgrade, and one that answers 101 and sends no hello,
  each ending the call `unavailable` within 5 s and starting the backoff; a 503 at the upgrade, which starts no backoff
  and leaves the next call unrefused; a backoff that only the hello of a connection opened after it began resets; the
  connect backoff of 1 s doubling to 5 s and never longer, on a fake clock (R11); `executor-lost` classified
  `no-import-served` and `import-served`; a pool whose every slot is lost, and a `refused bad-job`, each 503 with the
  operator text and no `Retry-After` through the front. After every kind of settle (`done`, `refused`, the front's
  timeout, a breach), and after construction's hello socket, the server's `connections.open` returns to its earlier
  value.
- Trust: each directory and ancestor permission case: a sticky ancestor writable by others (as `/tmp`), refused; a
  sticky ancestor writable only by its group, refused `socket-ancestor`; a group-writable ancestor without the sticky
  bit, refused; a symbolic-link ancestor owned by another user, a `realpath` whose ancestors fail, and a link whose
  target path passes through a second link held in a directory others can write, each refused; a directory of mode 0750
  without setgid, whose socket's group differs, refused `socket-group`; a socket owned by another user at the path,
  refused `socket-path` and never connected to; a socket path under the package root and under a bubblewrap `/usr` path;
  a canary that finds the socket's directory searchable, and a socket reached through a read-only bind, each a reach; a
  second client on the socket cannot reach another connection's calls or frames; a second job on one connection, a
  breach and that connection closed while another connection's call completes; an abstract name refused; a symbolic link
  at the socket path, never removed. An upgrade with `Origin: https://example.com`, with `Origin: null`, with
  `Sec-Fetch-Mode: websocket`, and with `Host: attacker.example:<port>`, each refused 403 with no hello sent and a
  `protocol-breach` event, on the Unix socket and on loopback; a front that forwards a browser's request, refused 403.
- Caps: `maxConnections` plus one, which is 503 with `Retry-After: 1` and no `backoff-entered` event, and the next call
  is served once a connection frees; a burst of twice `maxConnections` concurrent upgrades, which yields 503s and no
  `backoff-entered` event; `maxBufferedBytes` crossed by a job frame (`refused queue-full`) and by a later frame while
  another connection's call runs, which ends that call `host-error` with close code 1013, an `executor-lost` event
  classified `buffer-full` at the server and no security event; a client that opens and idles; a client that sends half
  an HTTP head; a job sent one byte a second; an upgrade that offers `permessage-deflate`, answered without it; 64 MiB
  outcomes to as many fronts as `maxProcesses`, with promise 2 held for a looping verb meanwhile; a soft open-file limit
  below the accept cap plus the pool's descriptors, which refuses the start. A depth-8 tree's 8 sockets open at once
  from one incoming request, in workerd and under miniflare (X6), so a workerd version that caps a request's connections
  fails there.
- Events: two `protocol-breach` events within 1 s in a request that then ends, and a third more than 1 s later in a new
  request: the third, a security event after a stranded window, and a count of the dropped ones are delivered (X6);
  `backoff-left` emitted by the first call after the backoff.
- Options: every row of section 10's two tables, each wrong type and each out-of-range value, and the names the front
  refuses with the place they belong. `binding` and `url` together, and neither; `url` with `localhost`, a non-loopback
  address, `https:`, a path, a query, user info or port 0; `url` without `trustedLocalUsers`; `uncontained` that is not
  a boolean; `tenantKey` absent or under 32 bytes, a `TypeError`; `pool.onEvent`, a `TypeError` naming the server's
  `onEvent`; `maxConnections` below `maxProcesses` plus `maxQueue`, left unset where its default would pass 4,096, or
  with a floor above 4,096, each a `RangeError`. The server started without `ws`, which refuses `ws-missing`, and with
  `ws` 8.22.0, which refuses `ws-version`.

## Amendments

Each takes effect with the slice named, once this record is accepted. The ADR 0024 `integrityDigest` amendment and the
ADR 0002 entry took effect with X1c on 2026-12-15.

- ADR 0023 (X7): the Runtimes table gains a row, "External executor, self-hosted workerd": runtimes workerd with the
  server on Node on Linux; stops runaway code yes, the server's pool kills the child; limits process memory yes, each
  process; contains an engine escape as the server's preset does (ADR 0024's rows), and an escape that owns the server
  reaches the calls whose sockets are open (ADR 0042 Threat model). The row "Dynamic Workers, self-hosted or
  `wrangler dev`" points to it. Ruling 29's line notes that this record answers it.
- ADR 0023 (X7): Amendment 2026-12-04's "No executor receives it" gains "the external server receives the tenant keyed
  under the front's `tenantKey` (ADR 0042)".
- ADR 0023 (X7): section 5 notes that the external driver's connect backoff stops at 5 s, not 30 s (ADR 0042 section 8,
  R11).
- ADR 0024, accepted by R6 and in effect once this record is accepted: section 4's reach test gains the socket's
  directory as a target, through an internal list of extra reach targets (X5); slice 7 builds the internal forwarding
  mode as part of the slice; `gen/integrity.js` gains `integrityDigest`, which the generator writes, the child's hello
  carries too, and the child recomputes at load over an injective canonical serialization of the file's other exports,
  refusing `gen-hash` on a difference (R10, X1).
- ADR 0026 (X7): section 11's "Self-hosted" paragraph and the Consequences line on #319 point here.
- ADR 0019 (X7): its Consequences say that on self-hosted workerd the external driver preempts.
- ADR 0002 (X1): the new export of `gen/integrity.js`.

Amended 2026-12-22 (issue #247; rulings by Nathan of
[2026-12-17](https://github.com/restact/restact-js/issues/247#issuecomment-7816222482) and
[2026-12-18](https://github.com/restact/restact-js/issues/247#issuecomment-7849821152)):

- R9: ADR 0024 slice 7 is built, with the pool's forwarding mode, so X4b and X5 can start. The pool refuses a non-empty
  list of extra reach targets until X5 is built, so a test of the server on a real pool that passes one needs X5.
- A job's `correlationId` is 1 to 128 printable ASCII characters, matching the pool. `src/external/wire.ts` holds the
  same limit.
- A frame composed after its parent ended is refused `parent-ended`, answered as `closed` is: nothing ran, retry after
  1 s.
- The wire stays at version 1 and changes in place until a release ships it.

Amended 2026-12-26, X4b ([issue #319](https://github.com/restact/restact-js/issues/319)):

- The server declares the `ws` APIs it uses in `src/node/external/ws.ts` and takes no `@types/ws`.
- Beside section 2's three options the server builds `ws` with `handleProtocols` returning false, `clientTracking: false`,
  `closeTimeout` 5,000 ms, `maxBufferedChunks` 4,096, `maxFragments` 1,024 and `maxPendingAutoPongs` 8.
- An upgrade is judged 404, then 403, then 503. Before the server has started, every upgrade that is not a 404 is a 503
  with no event; once it closes, every upgrade that passes the 404 and 403 checks is a 503. An upgrade on a connection
  with unsent bytes is closed with no answer. A plain request with an `Expect` field is a 404 like any other.
- A front reaches a loopback server with `url` only. The binding form sends `restact-executor` as its `Host`, which a
  loopback server answers 403.
- Bytes sent with the upgrade request are read as frames after the hello is sent.
- While a job runs and no call is outstanding, the server accepts no tag.
- The pool call's `deadlineMs` is the smaller of `ms + 250` and 2,147,483,647.
- `refused` answers an `unavailable` outcome that carries the pool's `reason` when no call or log frame has been sent.
  Any other outcome, a verb's own `unavailable` among them, is a `done`.
- A breach, a late job and a passed job limit end the socket with `terminate()`. `done` and `refused` are followed by
  `close(1000)`, and the server ends a socket still open 5,000 ms later. An outcome that a client has not read by then
  is lost: the front reports `host-error` with `executor-lost`, although the verb has finished.
- A connection holds at most 67,372,288 bytes and 256 messages unsent, and all connections `maxProcesses` times that
  many bytes. A connection ended for unsent frames emits `executor-lost` classified `buffer-full`.
- An `invoke` or `wasm-invoke` connection ends 5,000 ms after the pool call's `deadlineMs` if the pool has not settled.
  `validate` and `compile` have no such timer.
- `connections.open` counts WebSockets from the 101 to the socket's close, and `maxConnections` is compared with it.
  `connections.refused` counts upgrades answered 403 or 503 since the start.
- The open-file refusal is `open-files`, last in the server's catalogue. The need is the accept cap, plus 4 for each of
  `maxProcesses` children, plus 64 for the server's own process. A limit that cannot be read refuses.
- A forwarded call carries a log flag, which the child is told. The pool's events reach the server's `onEvent` through
  the pool's internal argument, and the server's own events have their own emitter.
- For a forwarded job the pool records at most 4 MiB of distinct refusal pairs (`MAX_HANDED_BYTES`), each counted as
  320 bytes plus two bytes a character. A claim of a pair past it is treated as one the job was never handed.
- A hello that cannot be encoded rejects the start before the server listens.

Amended 2026-12-27, X5 ([issue #319](https://github.com/restact/restact-js/issues/319)):

- The pool takes a list of at most 8 extra reach targets. Each is a string of well-formed Unicode of at most 1,024 bytes,
  an absolute path other than `/`, with no character below the space, no DEL, no empty, `.` or `..` component and so no
  trailing slash. Anything else rejects the start with a `TypeError` that shows a string escaped on one line. White space,
  quotes, `$` and `*` are allowed. An operator whose directory's resolved path breaks a rule has to choose another.
- The host passes the targets to the limit shell after the last package file, as the word `targets`, the directories and
  then `--`. With no target the argument list is the one without this slice. The shell's contract number stays 1, since
  the host sends the shell's text with every start. The attempt's id is `socket` and its code `reach-socket`.
- The shell asks two questions of each directory, `[ -x <dir> ]` and `[ -e <dir>/. ]`, and either one succeeding
  refuses: the first can be answered from mode bits, and the lookup is the kernel's own answer. If both fail for the
  directory, the shell asks both of `/`, and a failure there refuses with `found=unanswered`. It is never a write-access
  test.
- Every child makes the attempt, the last of the reach test, so a directory that appears or opens after the start is
  refused at the next child's start. A running child is not asked again.
- `reach-socket` stands in the pool's refusal catalogue, not in the server's: section 10's list names it among the
  server's codes, and it reaches the server's caller as one of the pool's own refusals, unchanged (ruled by Nathan Byrd,
  2026-12-27).
- The server passes the pool its socket directory's resolved path. A loopback server passes none.
- `socket-in-sandbox` is judged for every launcher, since the server does not learn which one the pool will use. A uid
  server is refused a socket directory in `/usr/lib` or in the package although no sandbox binds it.
- The bind sources are read from `bwrapArgv`'s own output, option by option, and an option with no known operand count
  throws, so a bind added later cannot be read past. The package root is added by name as well. A source that cannot be
  resolved refuses with `socket-in-sandbox` and its errno.
- An operator's launcher with the reach test is tested as a preset is, against the names the child sees. The pool adds
  nothing to its argv.
- Under `uncontained: true` no child looks at the directory:

  | Launcher                       | `uncontained` | The child tests the directory            | The server's own checks | The report                                                       |
  | ------------------------------ | ------------- | ---------------------------------------- | ----------------------- | ---------------------------------------------------------------- |
  | bubblewrap, uid, an operator's | `false`       | yes, every child                         | all                     | no extra line                                                    |
  | none, bubblewrap, uid          | `true`        | no: the reach test is skipped            | all                     | the socket line; with a preset also "The reach test did not run" |
  | an operator's                  | `true`        | no: the privilege floor looks at no path | all                     | the socket line and "The reach test did not run"                 |

  The server's own checks are `socket-dir`, `socket-ancestor`, `socket-path`, `socket-in-use`, `socket-group` and
  `socket-in-sandbox`. The socket line is "The executor server's socket directory was not tested: an escaped verb may
  connect to the server and submit jobs as a client." It is one more string in `notContained`, so the front receives it in
  the hello with no change of shape.
- A child that finds the directory searchable after the start is a failed start, as after any reach refusal: a
  `reach-failed` event with `security: true`, classified `reach-socket`, and the scheduler's backoff.
- A parent of a bind source is not refused by `socket-in-sandbox`. Where the sandbox has a directory of the same name,
  such as `/usr`, `/opt` or `/opt/restact`, the child can search it and the pool refuses with `reach-socket`, although
  the child does not see the host's directory. The refusal is false and on the safe side.
- What the attempt does not show. It asks about search and not about ownership, which matters only for an operator's
  launcher that keeps the server's uid. The proof's canaries use the lowest free slots, so a directory open to a higher
  slot's group is found at that slot's first start. An access control list is judged by the lookup, and no test sets one. Podman and systemd as an operator's launcher are not run with a target. The server
  does not check the directory again between its checks and its listen. The next child finds one that it can search. A
  looser mode that no child can use goes unseen, and only root or the server's user can set one.

X5 is built, so the pool takes a non-empty list and R9's sentence of 2026-12-22 no longer holds.

Amended 2026-12-28, X6 ([issue #319](https://github.com/restact/restact-js/issues/319)):

- The minimum of `ws` is 8.23.4
  ([GHSA-25qv-j4h4-x525](https://github.com/websockets/ws/security/advisories/GHSA-25qv-j4h4-x525)), ruled by
  Nathan Byrd on 2026-12-28. Where this record gives 8.23.2 or `^8.23.2` as the minimum, read 8.23.4 or `^8.23.4`.
- arm64 was run once, on 2026-12-28, by the job `external-arm64` of `slow.yml`
  ([run](https://github.com/restact/restact-js/actions/runs/52410424478), commit `2842ddde`, image `ubuntu-24.04-arm`,
  Node 22.23.4). Without a sandbox, the workerd smoke and the three test files pass: 21 pass, 0 fail, and 2 are skipped
  because they need a sandbox. Among them are the contract suite's 29 checks inside workerd (65 s) and the server over a
  Unix socket. bubblewrap 0.9.0 from Ubuntu's archive does not start on that image, where AppArmor's limit on
  unprivileged user namespaces is on. Nothing is measured on arm64 with the bubblewrap preset.
- The server refuses to run with a real or an effective uid of 0 unless the pool's `launcher` is `"uid"` (`server-uid`,
  no opt-out), ruled by Nathan Byrd on 2026-12-28. The uid preset needs a root host, or a host of another user with the
  capabilities that [its guide](../process-executor.md#the-two-ways-to-start-the-host) names, and there a user of its own
  is no boundary against code that runs in the server. Read section 7's "never root" so.
- `startExecutorServer` first runs the check of the package's own files and name that `createProcessPool` of
  `@restact/runner/process` runs ([#991](https://github.com/restact/restact-js/issues/991)).
- The server's entry is `@restact/runner/process/server`. It exports `startExecutorServer`,
  `ExecutorServerRefusedError` and `ProcessPoolRefusedError`, and the types `Containment`, `ExecutorEvent`,
  `ExecutorServer`, `ServerCode`, `ServerOptions` and `ServerRefusal`. `ServerOptions.pool` is `ProcessPoolOptions`
  without `onLog` and `onEvent`.
- The front's entry is `@restact/runner/workerd/external`. It exports `createExternalDriver`, `createExternalHandler`
  and `ExternalExecutorRefusedError`, and the types `AppHandler`, `ExternalDriver`, `ExternalDriverOptions`,
  `ExternalHandler`, `ExternalHandlerSpec` and `HandlerContext`.
- The front's encoder counts the list items of an import's answer as it writes them, the nested lists included. The
  front gives the encoder the limit the server reads with, 65,536
  ([#985](https://github.com/restact/restact-js/pull/985)). The process pool without the front gives none
  ([Limits](../external-executor.md#limits)).
- The end-to-end tests are of four kinds: the contract suite and the driver's rows inside workerd (X6e), a Hono app in
  workerd (X6f and X6g), miniflare (X6h), and a sandboxed server (X4b6.L01 to L03, the last also named X6i.01, and X6i.02
  to X6i.04). Where a row of X6e to X6h starts an executor server, its containment proof is canned and its children have
  no sandbox. X4b6.L01 to L03 and X6i.02 to X6i.04 run the real proof under the bubblewrap preset. The uid preset has no
  end-to-end row.
- X6e.04 holds three outcomes of 60 MiB at a pool of 3 processes and the default memory limit. The smallest limit is too
  tight for such an answer on Node 24 ([#994](https://github.com/restact/restact-js/issues/994)). The matrix's row on
  caps asks for 64 MiB; read 60 MiB there.
- X6f.07's leader is a parent that composes, since a root's wait for a build is bounded by the request deadline and not
  by `wall_ms`.
- `miniflare` 4.20260730.0 is a devDependency of the runner.
- The end-to-end tests stay in the CI jobs `ci` and `test-node24`, ruled by Nathan Byrd on 2026-12-28, and may be split
  out later. Read the X6 entry's "its own CI step" so. In
  [this run](https://github.com/restact/restact-js/actions/runs/52428960016) of commit `72ab328c`, `ci` took 25.4
  minutes and `test-node24` 21.1 with them. X6e.01's 29 checks took 77 s in `ci` and 80 s in `test-node24`.
- Not measured: arm64 with a sandbox, the uid preset behind the external front, and a remote server
  ([#607](https://github.com/restact/restact-js/issues/607)).

X6 is built, so both entries are exported.

Amended 2026-12-28, X7 ([issue #319](https://github.com/restact/restact-js/issues/319)):

- Containers are not covered at release ([#1009](https://github.com/restact/restact-js/issues/1009)).
- The systemd units are checked by `systemd-analyze verify` and have not been run as services
  ([#1010](https://github.com/restact/restact-js/issues/1010)).
- The server's unit sets `KillMode=mixed`, so that a stop signals the server alone and open calls can finish.
- It sets `OOMPolicy=continue` beside `MemoryMax=`, so that a child the kernel kills for memory does not stop the server.
- It starts the server through `env -i`, since systemd always sets some variables and the server's environment is to be
  empty.
- It clears the socket directory's ACLs as root at each start: the directory is made again at each boot, and an owner
  outside the directory's group who sets an ACL loses the setgid bit, which the server then refuses.
- The template unit gives each instance users of its own, since two servers of one user can reach each other's sockets.
- The end-to-end rows X7d use a canned containment proof, except X7d.08, which runs the real one.
- The upgrade installs into a second tree beside the running one.
- The recovery needs the request log of the proxy that ends TLS, since the front logs events and not calls. That log
  names no caller, so the guide asks the app to log the subject of each authenticated request.
- The recovery always installs the host again. That is more than the Threat model asks, which is to delete the
  artifacts under the pin: an escape that owns the server can have gone through the kernel, so the guide keeps nothing
  of the old host's programs, units or trees. It therefore covers every deployment on that host.
- It deletes every artifact of the namespace, whatever its pin. The artifacts live in the database and the store is a
  cache, which the core fills again. The pin of the release that ran need not be listed, and an earlier release of the
  period has another one.
- The period that it reviews runs from the earliest time the escape can have happened until the artifacts are deleted,
  for every front that uses the same artifact store. A planted artifact runs in later calls after the escape is gone.
- The review covers the callers, the owners of the verbs they called and the owners of every verb that those callers or
  owners may compose, repeated until the list stops growing. A frame that runs as its owner composes with the owner's
  rights.
- The front unit keeps `Requires=`, so by reading a restart of the server restarts workerd too
  ([#1010](https://github.com/restact/restact-js/issues/1010)).
- An instance's upgrade uses a plain unit `restact-executor-<name>-next.service`. No instance is named `next` or ends in
  `-next`.
- The example front listens on 127.0.0.1, behind a proxy that ends TLS.

Amended 2026-12-29 ([#987](https://github.com/restact/restact-js/issues/987), ruled by Nathan Byrd):

- An import's answer over either limit emits `answer-too-large` at the front, at most one a second (sections 3, 8 and 10).
  It names the import, both limits and the advice to ask for less at once, and holds nothing from the answer. It is no
  security event: a large but honest query can cause it.
- The front's encoder stops at the first list item past the limit, before it allocates the frame.

## Consequences

- Self-hosted workerd on Linux gets an untrusted-verb path once X6 is green, with the process executor's containment and
  promise 2 in its strict form. Until then it needs `trustedVerbs: true`.
- An operator deploys and supervises a second process, a user and a socket directory; the docs carry a pair of units.
  One server serves one deployment: a server shared by two mixes their tenant keys in ruling 33's share, and an escape
  that owns it reaches both deployments' open calls. Every front needs a `tenantKey`, one more secret, the same in every
  front of one server; fronts with different keys split ruling 33's share per front, silently.
- The socket's directory meets ADR 0024's ancestor rule under ruling 18 (R7): `/tmp`, `/var/tmp`, `/dev/shm` and any
  ancestor its group can write, sticky or not, are refused. A Kubernetes pod needs an init container running as root to
  prepare the directory, or containers are not covered at release; a follow-up issue covers a layout that needs no root
  (X7).
- Each call pays a socket open, about 5 ms measured, and each import a round trip, about 0.5 ms, on top of the process
  executor's start of about 200 ms of CPU per frame. A depth-8 tree's start cost is the process executor's.
- This driver's connect backoff stops at 5 s, not ADR 0023 section 5's 30 s (R11): calls resume at most 5 s after a
  restarted server is ready, and a server that stays down costs the front one local connect every 5 s at most.
- A tree's sockets rely on self-hosted workerd opening every connection a request asks for. Two versions do (measured);
  nothing in `workerd.capnp` promises it. X6's depth-8 leg runs against the pinned workerd, so a bump to a version that
  queues connections fails there before it ships.
- Verb authors see the process executor's behaviour: the 64 MiB caps, the wasm memory clamp to `wasmMaxMemoryBytes`, and
  `memoryLimitBytes`.
- `@restact/runner` gains `ws` as an optional peer dependency, range `^8.23.2`, needed only by `./process/server` (R1).
  A host that starts the server installs it, and the server refuses an installed version below 8.23.2; the front, Deno
  and Bun bundles never import it. Its supply chain is one package with no dependencies of its own; 8.23.0 carries two
  High advisories that 8.23.2 fixes (research B1.6).
- A front and a server from two `@restact/runner` releases refuse each other (`runnerVersion`), so an upgrade moves both
  halves together, through a second server on a second socket path (X7).
- Loopback TCP, and with it the URL form under `wrangler dev`, serves development only: there any local user can use the
  server or stand in for it (R3). Authentication waits for #607.
- A development setup with an uncontained server sets `uncontained: true` on both halves (R5).
- `wrangler dev` users depend on the URL form, whose upgrade reached the server in research and which XW measures in
  full, on the miniflare launcher, or, if XW reproduces it, on the plugin binding, an interface wrangler labels unsafe.
  While XW's job passes, the docs lead with that plugin binding (R13), so a wrangler release that breaks it reaches
  developers until the next XW run turns the job red and the docs put the URL form first. A binding in wrangler's config
  waits on Cloudflare (#612).
- The front's carrier is the only workerd-specific part of the front. A Deno or Bun front over the same wire would give
  those runtimes a contained path on Linux; it is not designed here.
- The release of this path depends on ADR 0024 slices 6c, 6d, 7, 8 and 9, and on the conformance leg against the
  external driver (X6b). Amended 2026-12-31. The external run is now part of the required
  [conformance job](0008-conformance-ci.md).
- If this record is withdrawn, the pool's internal forwarding mode, its list of extra reach targets, the pool interface
  type that slice 7 is type-checked against (R9), the unexported modules of X1 to X3 and X4a, and `integrityDigest` in
  `gen/integrity.js` remain; none is exported, and each can be removed with no public change.

## Rulings

Nathan Byrd's rulings on this record, numbered as the text cites them. R1, R3, R5 and R6 answer the four open questions
of the record as proposed on 2026-12-13, cited here as Q1 to Q4. Each line is a summary.

- R1, the carrier: `ws` 8 as an optional peer dependency of `./process/server` (Q1, option a) (2026-12-14).
- R2, `wrangler dev`: wrangler's config has no binding to an external address, verified by reading wrangler 4.173.1's
  `config-schema.json`, where `services` binds Worker to Worker only and `unsafe.bindings` is upload metadata (see open
  question 1). (a) At release the front under `wrangler dev` reaches the server over loopback through the plain global
  `fetch` to `http://127.0.0.1:<port>` with the WebSocket upgrade, for development only, behind
  `trustedLocalUsers: true` on both halves; the driver gains a URL form beside the binding form, and a slice (XW)
  measures it under `wrangler dev` before anything is built on it. (b) The miniflare launcher that binds the Unix socket
  is documented as the second development path. (c) An upstream request to Cloudflare for external-service bindings in
  wrangler's config is post-release, [#612](https://github.com/restact/restact-js/issues/612) (2026-12-14).
- R3, loopback: loopback TCP is for development only, behind `trustedLocalUsers: true` on both halves; authentication
  stays in #607 (Q2) (2026-12-14).
- R4, review: the expert board, convened from a restactd checkout, reviews this record before X1 freezes the wire, and
  the record stays Proposed until then (2026-12-14).
- R5, containment at the front: the front requires its own `uncontained: true` before it accepts a server whose hello
  says `uncontained`, and otherwise refuses at the handshake with `external-uncontained`, failing closed (Q3)
  (2026-12-14).
- R6, ADR 0024: its three amendments are accepted, the socket as a reach target, the pool's forwarding mode built in
  slice 7, and `integrityDigest` in `gen/integrity.js`; they take effect when this record is accepted (Q4) (2026-12-14).
- R7, the socket directory's ancestor rule (board item B1): the stricter rule, as ADR 0024 has it under ruling 18, with
  the link-owner clause; Kubernetes needs a root init step or is not covered at release (2026-12-14).
- R8, `maxConnections` past 4,096: when the default (`maxProcesses` + `maxQueue` + 64) would pass 4,096, the server
  refuses to start with a `RangeError` unless `maxConnections` is set by hand; the default is never clamped (2026-12-14).
- R9, sequencing: X1 to X3 and X4a are built before ADR 0024 slice 7, against the pool interface committed as a
  TypeScript type that slice 7 is type-checked against; X4b onward waits for slice 7 (2026-12-14).
- R10, `integrityDigest` (board item B11, A-architect-8 as revised): the generator writes the constant, within R6; the
  child, the server and the front recompute it at load, the front at construction and never at global scope, over an
  injective canonical serialization of the other exports of `gen/integrity.js` (a fixed export order, an unambiguous
  encoding), with one shared function on `crypto.subtle` beside `workerd/digest.ts`; a difference refuses `gen-hash` in
  the child and the server and `external-pin` at the front (2026-12-14). Amended by Nathan Byrd, 2026-12-15: the Node
  child hashes the same serialization with synchronous `node:crypto` (`integrityDigestSync` in
  `src/node/process/integrity.ts`), because `crypto.subtle.digest` starts libuv's thread pool (7 to 11 threads,
  measured) and under the uid preset `RLIMIT_NPROC` counts threads; the front keeps `crypto.subtle`.
- R11, the connect backoff: this driver's backoff after a failed connect is 1 s doubling to 5 s, not 30 s, reset as
  section 8 has it; a departure from ADR 0023 section 5 for this driver, because a failed connect on a Unix socket costs
  one local system call and the 30 s step added up to 30 s of outage after a restart (2026-12-14).
- R12, the loopback statement's name: `trustedLocalUsers` on both halves, as `trustedVerbs` and `trustedLauncher` are
  named. It renames the option that R2 and R3 name, formerly `localUsersTrusted`; their substance stands (2026-12-14).
- R13, the `wrangler dev` docs: if XW reproduces the plugin binding, the plugin path leads the `wrangler dev` docs while
  XW's job passes at the wrangler version the docs pin, and the URL form is documented right after it as the fallback;
  while the job is red the docs swap the order (2026-12-14).
- R14, acceptance: the record is accepted as written, with every item under Proposals as proposed (2026-12-14).

## Open questions

1. A Miniflare plugin under `wrangler dev`. In wrangler 4.173.1 an `unsafe.bindings` entry may carry `dev.plugin`, a
   package whose `plugins` export wrangler loads into Miniflare in local development (section 11), so that field is not
   upload metadata alone. Research A8 measured such a plugin declaring the external service: `wrangler dev` bound the
   Unix socket as `workerd serve` does, with no loopback and no `trustedLocalUsers`. XW reproduced it (Evidence, M10) with the plugin
   as a second `--package` of the `pnpm dlx` call and runs it as the non-gating `slow.yml` job `wrangler-xw` (Slices). R2 (a) stands either way; a working plugin is
   a third development path, at the cost of building on an interface wrangler calls unsafe, which may change without
   notice and takes Miniflare's internal types. It reproduced, so it leads the `wrangler dev` docs while job `wrangler-xw` passes
   at the wrangler version the docs pin, with the URL form right after it as the fallback, and the docs swap the order
   while the job is red (R13). The alternative leaves the binding to #612.

No change to the draft spec, a registry, restactd's `wit/` or ADR 0023's contract is needed. The wire is private to this
package, the driver keeps promises 1 to 5 as written, and the draft's MUSTs are discharged as on the process executor
(section 12).

## Proposals

Proposed in this record and accepted with it (R14).

| Proposal                                                                                                                                                                                                                                                                                                   | Where                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `createExternalDriver`, `./workerd/external`, `startExecutorServer`, `./process/server`, `ExternalExecutorRefusedError`, and the construction wrapper's name (`createExternalHandler` is illustrative): names                                                                                              | sections 1, 6, 10       |
| the front's `url` option and its rules; `redirect: "manual"` on both forms                                                                                                                                                                                                                                 | sections 3, 10          |
| the front's `uncontained`: the name (the statement ruled, R5)                                                                                                                                                                                                                                              | sections 6, 10          |
| the front's `tenantKey`, required, and the keyed tenant                                                                                                                                                                                                                                                    | sections 2, 4, 10       |
| the `ws` peer range `^8.23.2` and the server's version check                                                                                                                                                                                                                                               | section 10              |
| `maxConnections` (`maxProcesses` + `maxQueue` + 64, floor `maxProcesses` + `maxQueue`, at most 4,096; set by hand when that default would pass 4,096 is ruled, R8), Node's accept cap at twice it, `maxBufferedBytes` (256 MiB, floor 16 MiB), the HTTP listener's 5 s timeouts, 1 s sweep and 16 KiB head | sections 9, 10          |
| tags 0x41, 0x42 and 0xc1 and the ranges 0x40 to 0x4f and 0xc0 to 0xcf; the path `/restact-executor`; the hello and job records, `runnerVersion` pinned and the job a variant keyed on `op`; the log frame's cap of about 4.1 KiB                                                                           | section 2               |
| 1 MiB messages; the 5 s bounds on the upgrade, the hello and the wait for a job; the server's 250 ms margin on its limit                                                                                                                                                                                   | sections 2, 3, 5, 6, 9  |
| the pinned fields                                                                                                                                                                                                                                                                                          | section 6               |
| refusal codes: `external-*`, `external-uncontained` among them, `socket-*`, `socket-group` among them, `reach-socket`, `ws-missing`, `ws-version`, and `open-files` (section 9); the `refused` reasons, `operator` and `child-start-failed` among them; close code 1013                                    | sections 2, 6, 7, 9, 10 |
| event classifications: the front's (`wire-mismatch`, `pin-mismatch`, `server-full`, `refused-<reason>`, `no-import-served`, `import-served` among them) and the server's (`origin`, `host`, `server-full`, `job-wait`, `buffer-full`)                                                                      | sections 8, 9, 10       |
| the pool interface's members (its form, a committed TypeScript type, is ruled, R9)                                                                                                                                                                                                                         | section 10              |
| `correlationId` 1 to 128 printable ASCII characters                                                                                                                                                                                                                                                        | sections 2, 10          |
| XW's probe list and its plugin reproduction as a non-gating `slow.yml` job, and wrangler kept out of the devDependencies                                                                                                                                                                                   | Slices                  |
