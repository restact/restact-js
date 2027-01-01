# @restact/runner

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

The runner takes a program, input bytes and a deadline. It returns either output bytes
or an error you can inspect. JavaScript runs in QuickJS compiled to WebAssembly.
The runner can also [compile and run WebAssembly components](#wasm-verbs).

If you’re building a server, pass a pool to [`createCore`](../core/README.md#creating-a-core).
The core handles HTTP, permissions and storage. If you’re writing the code that runs
inside the sandbox, start with [Authoring JavaScript verbs](../../docs/authoring-verbs.md).

## Choose a runner

| Who supplies the code?                                  | Use                                                                                                               |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Users or their agents                                   | [Node worker pool](#node-worker-pool) or [Deno and Bun process pool](#the-pool-on-deno-and-bun)                   |
| Tenants who do not trust each other, on Linux with Node | [Node process pool](#node-on-linux-process-pool)                                                                  |
| Only your own team                                      | A pool, or [in-process execution](#node-in-process) if an overrun can’t harm other requests                       |
| Your team on Cloudflare Workers                         | [Precompiled modules](#any-runtime) or [Dynamic Workers](#hosted-cloudflare)                                      |
| Users on hosted Cloudflare                              | [Dynamic Workers](#hosted-cloudflare). The [bound on hostile code](#hosted-cloudflare) is weaker than the pool's. |
| Users on self-hosted workerd                            | The [external executor](../../docs/external-executor.md), on Linux                                                |

The [runtime matrix](#runtime-matrix) gives the limits and test coverage. For the embedding
API, see [options and methods](#api), [errors](#error-codes) and [memory limits](#limits-and-memory).

### Which driver does what

A verb "escapes the engine" when it runs code in the process around the runner's WebAssembly instance, through a bug in
the engine that runs that instance (V8 on Node) or in the runner's host code. The last column says what still holds it
then.

| Driver                                                   | Runtimes                                  | Stops runaway code                                                                                         | Limits process memory                                         | Contains an engine escape                                                                                                                               |
| -------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In process                                               | all                                       | no                                                                                                         | no                                                            | no; trusted verbs only                                                                                                                                  |
| Pool                                                     | Node, Deno, Bun                           | yes: a thread on Node, a killed child process on Deno and Bun (Deno needs `--allow-run=<the Deno binary>`) | no                                                            | no                                                                                                                                                      |
| Process executor, bubblewrap preset                      | Node on Linux                             | yes                                                                                                        | yes, each process                                             | yes, within [what the preset leaves open](../../docs/process-executor.md#what-an-escape-keeps-under-bubblewrap)                                         |
| Process executor, uid preset                             | Node on Linux                             | yes                                                                                                        | yes, each process                                             | partly: not the network, IPC, the disk, `/tmp`, `/dev/shm`, or files and sockets open to others                                                         |
| Process executor, an operator's argv (`trustedLauncher`) | Node on Linux                             | yes                                                                                                        | yes, each process                                             | as far as the startup test of what a child can reach shows                                                                                              |
| Process executor, `uncontained`                          | Node on Linux                             | yes                                                                                                        | yes, each process                                             | no                                                                                                                                                      |
| Dynamic Workers, hosted Cloudflare                       | workerd, Workers Paid                     | yes: code the runner polls at its next poll, other code at the CPU limit plus the platform's overrun       | the runner's own caps; the platform states no per-child limit | the machine and other customers, by the platform's claim; not other callers' frames in the executor. Starts with `externallyContained` or `uncontained` |
| Dynamic Workers, self-hosted or `wrangler dev`           | workerd                                   | no: nothing ends a loop, so untrusted verbs go to the external executor                                    | no                                                            | no, nor in an operator's sandbox. Starts with `externallyContained` or `uncontained`                                                                    |
| External executor, self-hosted workerd (ADR 0042)        | workerd, with the server on Node on Linux | yes: the server's pool kills the child                                                                     | yes, each process                                             | as the server's preset does, in the rows above; an escape that owns the server reaches the calls whose sockets are open                                 |

The design is [ADR 0023](../../docs/decisions/0023-executor-family.md#runtimes). The core advertises composition only
for a runner that preempts and takes asynchronous imports, so not in process or on self-hosted Dynamic Workers.

## Isolation for shared hosts

A pool can stop a verb that runs past its deadline. If several customers share your
server, you also need to know what happens to the others when one customer uploads
a program that takes a lot of memory to compile.

The Node worker pool runs workers in the app's process. Deno and Bun use child processes, with no sandbox around them.
For sites that host tenants who do not trust each other, use the [process pool](#node-on-linux-process-pool) on Linux.
It runs each job in a child process inside a sandbox, with operating system limits during JavaScript validation,
WebAssembly compilation and execution. CI tests over HTTP, on Hono and Express, that a second caller is still served
while another caller's verb misbehaves. The project has not had an independent security audit.

To see how the core keeps each caller's private data separate, run the
[two-caller example](../../examples/two-principal-node/README.md).

### Untrusted verbs on workerd

Which runner takes uploaded code depends on where workerd runs.

- **Hosted Cloudflare Workers.** The [Dynamic Workers driver](#hosted-cloudflare) takes untrusted verbs.
- **Self-hosted workerd and `wrangler dev`.** The Dynamic Workers driver refuses untrusted verbs there, because
  nothing ends a loop. The [external executor](../../docs/external-executor.md) sends untrusted verbs to a process
  pool on the same machine: `@restact/runner/workerd/external` in the Worker and
  `@restact/runner/process/server` in Node on Linux. An executor on [another machine](https://github.com/restact/restact-js/issues/607) is a question for after the first release.

The in-process runner takes trusted verbs only, on hosted Cloudflare too. Changing `trustedVerbs` can’t add
isolation or make a runner interruptible.

## Node, worker pool

Start here for a site where people upload verbs. The pool can stop a busy worker at its
deadline. This example supplies one host function, so the script can ask who’s calling.

```ts
import { createPool } from "@restact/runner/node";

const pool = createPool();
try {
  const result = await pool.invoke(
    "function invoke() { return caller.subject(); }",
    new Uint8Array(),
    { deadlineMs: 2000, imports: { identity: { subject: async () => "alice" } } },
  );
  if (result.ok)
    console.log(new TextDecoder().decode(result.value)); // alice
  else console.error(result.error);
} finally {
  await pool.close();
}
```

In a server, share the pool across requests and close it at shutdown. Imports run on the
main thread and may be asynchronous. The [core](../core/README.md#caller-identity)
can supply the caller’s identity from your app’s authentication provider.

If you bundle your server, keep `@restact/runner` external. The pool reads its worker
entry and `gen/*.wasm` beside its own module, and `createPool` throws an error naming the
missing path when a bundler has inlined the package. [Bundle the server](../../docs/mounting.md#bundle-the-server)
has the setting for esbuild, tsup, Vite and Next.js.

## Node on Linux, process pool

Use this pool when the people who upload verbs do not trust each other. It runs each job in a child process of its own,
inside a sandbox, with limits that the operating system enforces. It runs on Node on Linux only. For everything else,
[`createPool`](#node-worker-pool) stays the default.

This starts the pool with no option. It needs bubblewrap (`sudo apt install bubblewrap` on Ubuntu), a normal user and
not root, about 2.5 GiB of available memory, and the rest of
[bubblewrap's requirements](../../docs/process-executor.md#bubblewrap):

```ts
import { createProcessPool } from "@restact/runner/process";

const runner = await createProcessPool();
console.log(runner.containment);
try {
  const result = await runner.invoke(
    "function invoke(input) { return input.toUpperCase(); }",
    new TextEncoder().encode("hi"),
    { deadlineMs: 2000 },
  );
  if (result.ok)
    console.log(new TextDecoder().decode(result.value)); // HI
  else console.error(result.error.code);
} finally {
  await runner.close();
}
```

The call tests the host before it resolves. Pass `runner` to [`createCore`](../core/README.md#creating-a-core), or run
the [example server](../../examples/process-pool-node/README.md). The
[process executor guide](../../docs/process-executor.md) says [which preset fits which host](../../docs/process-executor.md#choose-by-host),
how to set it up and what each [refusal](../../docs/process-executor.md#refusals) means.

To [check the host before deployment](../../docs/process-executor.md#testing-your-setup), import
`preflightProcessPool` from `@restact/runner/process`. It takes the same options and runs the same startup proof,
including its child processes and memory growth. It returns a `Promise<ContainmentReport>` and opens no pool.
On refusal, its `ProcessPoolRefusedError` message includes every fix. Starting the pool repeats the proof.

**A refusal ends the process.** When the host cannot contain verbs, `createProcessPool` rejects with
`ProcessPoolRefusedError`. Print it and exit. Do not catch it to start `createPool` instead: the server would look
healthy and contain nothing.

**Keep the report on the server.** Print `runner.containment` at boot, so that an operator can read what the pool
established. Never send it, or a refusal's text, to a client: both describe your host.

The package refuses to run on Bun or Deno (`not-node`) and from a bundle, so
[keep `@restact/runner` external](../../docs/mounting.md#bundle-the-server).

### Options

Every option is optional. A value outside its range is a `TypeError` or a `RangeError` that names the option. Byte
options take a number of bytes; the table shows MiB.

| Option               | Default                                  | Range                                                                                                       | What it does                                                                                                                                                                                                                                                         |
| -------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launcher`           | `"bubblewrap"`                           | `"bubblewrap"`, `"uid"` or an object with `argv`                                                            | The sandbox each child starts in. See [uid](../../docs/process-executor.md#the-uid-preset) and [your own launcher](../../docs/process-executor.md#your-own-launcher).                                                                                                |
| `trustedLauncher`    | `false`                                  | boolean                                                                                                     | Required, `true`, for a launcher of your own, which you then answer for.                                                                                                                                                                                             |
| `uncontained`        | `false`                                  | boolean                                                                                                     | With no `launcher`, starts children with no sandbox and no task limit. With one, skips the test of what a child can reach. For trusted code, internal systems and development only; never set it just to clear a refusal on a host that takes code you do not trust. |
| `taskLimit`          | 32                                       | 16 to 1024                                                                                                  | Processes and threads of one child, under `bubblewrap` or `uid`.                                                                                                                                                                                                     |
| `uidBase`            | none                                     | a whole number from 1                                                                                       | The first uid of the range. Required with `"uid"`, refused otherwise.                                                                                                                                                                                                |
| `memoryLimitBytes`   | 1024 MiB                                 | 896 to 2688 MiB                                                                                             | The data limit of one child.                                                                                                                                                                                                                                         |
| `size`               | 2 (or `maxProcesses`, if lower)          | 1 to `maxProcesses`                                                                                         | Children kept started, and calls with a tenant that run at once.                                                                                                                                                                                                     |
| `maxProcesses`       | 9                                        | 1 to 1024; at least 2 with `"uid"`                                                                          | Most children at once. A composed call holds one for each level.                                                                                                                                                                                                     |
| `maxQueue`           | 64                                       | 0 to 4096                                                                                                   | Calls that may wait for a child.                                                                                                                                                                                                                                     |
| `maxQueuedBytes`     | 256 MiB                                  | 16 MiB or more                                                                                              | Input, source and component bytes that waiting calls may hold.                                                                                                                                                                                                       |
| `maxRunningPerKey`   | `size` less 1, at least 1                | 1 to `size`                                                                                                 | Trees one caller may run at once.                                                                                                                                                                                                                                    |
| `maxTicks`           | none                                     | a whole number from 1                                                                                       | Lowers the runner's cap on interrupt ticks.                                                                                                                                                                                                                          |
| `wasmMaxMemoryBytes` | 64 MiB at the default `memoryLimitBytes` | 64 KiB up to a quarter of what `memoryLimitBytes` has above 768 MiB: 32 MiB at 896 MiB, 480 MiB at 2688 MiB | The most memory a wasm verb gets.                                                                                                                                                                                                                                    |
| `precompile`         | `"js"`                                   | `"none"`, `"js"`, `"wasm-run"` or `"compile"`                                                               | What a waiting child has compiled before its first job.                                                                                                                                                                                                              |
| `onLog`              | none                                     | function                                                                                                    | Receives verbs' log lines.                                                                                                                                                                                                                                           |
| `onEvent`            | none                                     | function                                                                                                    | Receives the [pool's events](../../docs/process-executor.md#events). With none, each is printed.                                                                                                                                                                     |

An event's `untrustedHead` is text that a tenant's verb can choose. Do not show it to another tenant or act on it.

### What a verb gets less of than on `createPool`

- Wasm memory: 64 MiB at the default limit and 32 MiB at 896 MiB, where `createPool` gives 512 MiB. Raise
  `memoryLimitBytes` for more.
- A component's output and the arguments of its imports are capped at 64 MiB.
- A component whose compile needs more than the memory limit is refused.
- A compile is ended after 10 s, as on `createPool`. On a busy host a component near the 2 MiB cap can pass that limit
  ([#868](https://github.com/restact/restact-js/issues/868)).

### Sizing the pool

`size` is the number of child starts already paid for, and the number of calls with a tenant that run at once. At the
default, `size` 2, one caller runs one call at a time, and all anonymous callers together count as one.

A composed call holds one child for each level, so one tree of depth 8 takes 8 of the 9 places. Set `maxProcesses` to 8
for each caller that may run at once, plus 1. This relies on the core's default [admission](../core/README.md#admission)
limit of 8 calls for each caller. With `admission: false`, or with no principal provider, count 8 for each tree that may
run at once. [The guide](../../docs/process-executor.md#sizing) has the memory and task
limits that go with it.

The times below come from single test runs. They are examples, not promises. All are on x64 machines.

| Machine and Node                          | Pool                                | How it was called     | Result                                                                                                                                                            |
| ----------------------------------------- | ----------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Development machine, 8 CPUs, Node 22.23.4 | `size` 2, 896 MiB                   | the pool directly     | start 1.95 to 2.12 s; a small call on a waiting child 21 ms median, 28 ms at the 95th percentile                                                                  |
| Development machine, 8 CPUs, Node 22.23.4 | `size` 8, `maxProcesses` 9, 896 MiB | the pool directly     | nine verbs, one inside the other, in 299 to 341 ms                                                                                                                |
| GitHub-hosted, Node 22.23.4               | `size` 2, 896 MiB                   | over HTTP, two runs   | a tree of depth 8 in 1,377 to 1,867 ms                                                                                                                            |
| GitHub-hosted, Node 24.22.2               | `size` 2, 896 MiB                   | over HTTP, two runs   | a tree of depth 8 in 1,739 to 1,803 ms; first call 34 to 410 ms                                                                                                   |
| GitHub-hosted, Node 22.23.4               | `size` 8, 1024 MiB                  | over HTTP, three runs | with all spares ready, a call and the start of its replacement child 185 to 328 ms; a chain of depth 8 437 to 830 ms; 17 composed calls in turn 2,191 to 3,767 ms |

The two machines' trees are not comparable one to one. The development machine's tree is nine verbs, one inside the
other, one more than the core allows; the hosted trees have eight. The development machine's figure also has eight
children already started and calls the pool with no HTTP server. The `size` 2 figures start most of the tree's children during the call.

A verb's `wall_ms` is 2,000 by default. At the default `size`, a tree of depth 8 took 1.4 to 1.9 s on hosted machines,
and 17 composed calls in turn took longer than the default even at `size` 8. Give a deep tree, or a verb that composes
many others in turn, a `wall_ms` of its own well above what you measure. At `size` 8 one caller runs 7 calls at once;
the [conformance suite](../hono/README.md#conformance-run) runs the pool at that size.

### What stays the same between releases

The names that `@restact/runner/process` exports are final. Options, members, event kinds and refusal codes keep their
meaning. A release may add refusal codes and event kinds, so treat a code you do not know as a refusal. The text of a
refusal, its `values`, the classification words and the `notContained` lines of the containment report may change in
any release, so do not match on them.

## Node, in process

For your own scripts, `createRunner` runs on the calling thread. A long native operation
can hold that thread past its deadline. The core requires [`trustedVerbs: true`](../core/README.md#trusted-verbs)
for this runner. The Node entry point loads files from `gen/` using the filesystem, so `createRunner` also refuses a bundled copy of
the package, as [the pool does](../../docs/mounting.md#bundle-the-server).

```ts
import { createRunner } from "@restact/runner/node";

const runner = createRunner();
const verb = "function invoke(input) { return input.toUpperCase(); }";
console.log(await runner.validate(verb)); // { ok: true, value: undefined }
const out = await runner.invoke(verb, new TextEncoder().encode("hi"), { deadlineMs: 2000 });
if (out.ok)
  console.log(new TextDecoder().decode(out.value)); // HI
else console.error(out.error);
await runner.close();
```

## Any runtime

`@restact/runner` has no `node:` imports. Its default source fetches the files in `gen/` next to the module. Pass
bytes or precompiled modules to control how they load. In these examples, supply your own
URL or module map.

```ts
import { createRunner } from "@restact/runner";

// Bytes: each core module is hashed against gen/integrity.js before it is compiled.
const fromBytes = createRunner({
  wasm: {
    bytes: async (name) =>
      new Uint8Array(await (await fetch(`https://your.host/gen/${name}`)).arrayBuffer()),
  },
});

// Modules, for workerd, which does not compile wasm from bytes. `modules` maps each shipped core
// module name to a WebAssembly.Module your bundler imported.
declare const modules: Record<string, WebAssembly.Module>;
const fromModules = createRunner({ wasm: { modules } });
```

Node's `fetch` cannot read `file:` URLs, so the default source fails there; use `@restact/runner/node`.

The runner loads only the build it uses, and asks `bytes` for that build's names. A `modules` map must hold all of them,
keyed by their path under `gen/`. The two builds of a runner share its core modules, which `gen/` holds once:

| Runs       | Synchronous build                    | JSPI build                                    |
| ---------- | ------------------------------------ | --------------------------------------------- |
| scripts    | `js_runner.core*.wasm`               | the same, and every `js_runner_jspi/*.wasm`   |
| wasm verbs | `wasm_runner/wasm_runner.core*.wasm` | the same, and every `wasm_runner_jspi/*.wasm` |

Compiling a wasm verb also needs `wasm_compiler/*.wasm`, on either build. Where the engine has JSPI the runner uses the JSPI
build. A map that holds only the synchronous build's modules there fails every script call with `host-error`
(a component call is `unavailable`); build the runner with `asyncImports: false` to use it. A map may hold several builds,
with one entry for a shared file. A name that is in no build is refused.

## Wasm verbs

Both drivers carry an optional `wasmVerbs` member that compiles a component and runs it. A core with an
`ArtifactStore` uses it to accept `application/wasm` (see [WebAssembly components](../core/README.md#webassembly-components)).
For small working examples, see the [Wasm test components](test/fixtures/wasm/README.md).

Both calls, as a sketch (`component` and `input` are `Uint8Array`s you supply):

```ts
const runner = createRunner();
const out = await runner.wasmVerbs.compile(component, { recompile: false }); // { recompile, signal? }
// The pool ends a compile that runs for 10 s; the in-process driver cannot interrupt one, and the compile
// holds the thread until it ends. On the pool a caller may stop waiting on its own timer, and the abandoned compile
// holds its worker until it finishes or reaches the limit.
if (out.ok) {
  const { artifactSha256, imports, functions, artifact } = out.value;
  const run = await runner.wasmVerbs.invoke(artifact, input, {
    deadlineMs: 2000,
    expectedSha256: artifactSha256,
    fuel: 200_000_000,
    memoryBytes: runner.wasmVerbs.maxMemoryBytes,
    // http: true runs an HTTP verb in mode 0x03; any other value runs mode 0x01.
    // signal: an AbortSignal that ends the call with `timeout`, as on `invoke`.
  });
}
```

`vendor/wasm-runner/` holds restactd's pair unchanged: `wasm_compiler.wasm` (Wasmtime with Cranelift and Pulley),
`wasm_runner.wasm` (Wasmtime's runtime and Pulley, no Cranelift), `wasm-runner.json` and `SHA256SUMS`. They come from
restactd commit `a05aa521ba71d8e00f79fd38694896edbdbb0ea6`, the
[`v0.1.0-rc.4` release](https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4), asset
`restactd-runners-v0.1.0-rc.4.tar.gz`. `vendor/wasm-runner.pin.json` records the commit, run, asset hash and
evidence. The pin is the sha256 of `SHA256SUMS`, `3641d94415016ae6baea1e0d75738e2fced968379993f7471c7b2a7f853db577`,
which fixes both builds and the config at once; the build refuses to transpile files that do not match it, and a
verb record's `artifactHashes` entry for this runner names it. See [ADR 0015](../../docs/decisions/0015-wasm-verbs.md).

A composed wasm verb runs on the fuel its own record sets (restactd's per-frame mode); the tree's deadline bounds the
whole tree's compute, and fuel only ends a frame sooner.

Pulley is a Wasmtime Tier 2 feature and gets no security advisories. The security boundary is the outer component, the
runner instance, which the host bounds by size, fuel, memory and the deadline. Run untrusted wasm verbs on the pool
only: in process, on Node, Deno, Bun or workerd, nothing the core controls ends an escaped verb's loop. `createCore`
refuses an in-process runner unless the host sets `trustedVerbs: true`
([ADR 0019](../../docs/decisions/0019-trusted-verbs.md)).

| Driver     | Component cap | Memory ceiling | CPU bound                                             |
| ---------- | ------------- | -------------- | ----------------------------------------------------- |
| In process | 1 MiB         | 16 MiB         | fuel, 100,000,000 per second of the verb's wall limit |
| Pool       | 2 MiB         | 512 MiB        | fuel (1e11 at most) and `terminate()` at the deadline |

`maxMemoryBytes` is the ceiling, 16 MiB in process and 512 MiB on the pool unless the `wasmMaxMemoryBytes` option of
`createRunner` or `createPool` sets it (see below); the driver clamps a larger `memoryBytes`, up to the header's 512
MiB, to it; a value outside 64 KiB to 512 MiB, or not an integer, is `host-error`. `functions` lists each
`<import>#<function>` the component declares, which the core checks at deploy (restactd's rule H15, in its [wasm-runner
host
contract](https://github.com/restact/restactd/blob/a05aa521ba71d8e00f79fd38694896edbdbb0ea6/docs/reference/wasm-runner.md)).

A component is also capped by the core's `maxObjectBytes`, so the pool's 2 MiB applies only to a core configured above
the 1 MiB default. Every compile and every run gets a fresh instance, and there is no `invokeSync` for wasm.

Pool worst case: a runner instance can reach under 4 times the memory ceiling while a verb grows, 2112 MiB with its own,
and any deployer can write such a verb. One worker per deepest tree level is blocked at a time, so 9 concurrent runs
(the default `maxWorkers`) can hold about 18.6 GiB. Lower `maxWorkers` to bound it: the worst case is `maxWorkers` times
2112 MiB at the default 512 MiB ceiling (`maxWorkers` x (4 x ceiling + 64 MiB) in general), so 4 gives about 8.25 GiB,
at the price of queueing and `503`s under load. In process the ceiling is 16 MiB and the 32 MiB default clamps to it.
The worst growth measured at that ceiling, restactd's D12 pattern (`size+1` pages until refused, then one page), peaks
at 65.4 MiB of runner linear memory (`test/wasm-memory.test.ts`), inside the 84 MiB of a 128 MB isolate that
[ADR 0015](../../docs/decisions/0015-wasm-verbs.md) allows it.

### The memory ceiling option

`createRunner({ wasmMaxMemoryBytes })` and `createPool({ wasmMaxMemoryBytes })` set the ceiling a wasm verb's memory
clamps to: an integer from 65,536 (64 KiB) to 536,870,912 (512 MiB), kept as given. The default is 16,777,216 in process
and 536,870,912 on the pool. A value outside the range, or not an integer number, throws a `RangeError` at construction.
A deploy's `mem_mb` above the ceiling clamps to it, and a run that needs more than the ceiling allows answers
`memory-limit`. Discovery shows the verb's `maxMemoryBytes` clamped to the configured ceiling.

To size it, take the runner instance's peak as just under four times the ceiling while a verb grows (the backing buffer
doubles on the last grow, ADR 0015 section 5), plus the runner's own use, about 64 MiB, which is how the pool's 512 MiB
becomes 2112 MiB of runner linear memory (the worker's V8 heap and the frame buffers come on top). The worked example: a
ceiling of 64 MiB bounds an instance near 4 x 64 + 64 = 320 MiB of runner linear memory, so the 9 concurrent runs of the
default `maxWorkers` hold about 2.8 GiB of it at worst, against 18.6 GiB at 512 MiB.

In process the same arithmetic has
to fit the host's memory: at 16 MiB the worst growth measured peaks at 65.4 MiB of runner linear memory, and raising it
to 32 MiB passes 127 MiB of inner memory alone, which a 128 MB workerd isolate cannot hold. Raise the in-process ceiling
only on a host with that room, and lower the pool's to bound its worst case.

The worst in-process corner is a 12 MiB input, a 1 MiB component and a 12 MiB echo after D12 growth to the ceiling, in
one call (probe mode 11). It totals 90.2 MiB against the 122.1 MiB a 128 MB isolate leaves. The terms, measured unless
marked: 13 MiB host baseline (restactd's figure, a constant), 1.3 MiB for the artifact the store holds (a constant: the
probe's artifact is a few KiB), 13.3 MiB for the one frame a call holds (the artifact and the input in a single buffer,
counted live after a collection), 50.6 MiB of runner linear memory and 12 MiB of output. With the 77.5 MiB of linear
memory restactd measured at this corner in place of 50.6, the total is 117.1 MiB, still under.

`test/wasm-peak.test.ts`
counts the buffers and fails above 122.1 MiB. A call keeps one copy of the input: the core hands it over and the driver
drops it once the frame is built, so a caller that keeps its own reference to a 12 MiB input adds that copy.

## API

- `validate(source, { signal? }?)`: `Promise<Outcome<void>>`. A syntax error is `syntax-error` with a line and column.
- `invoke(source, input, { deadlineMs, imports?, onLog?, http?, heapBytes?, signal? })`: `Promise<Outcome<Uint8Array>>`.
  `input` must be a `Uint8Array`; `deadlineMs` must be a finite number of at least 0; `onLog`, if given, a function;
  `signal`, if given, an `AbortSignal`. A missing or malformed argument resolves `host-error` before the verb runs.
  `http: true` runs the verb in an HTTP frame (mode `0x03`); the pool carries the flag to its worker. The `request` and
  `response` functions can be called in any frame; what a frame's embedder does with them is its own. In mode `0x03`
  the runner calls the script's `handle(input)` when it defines one and applies the `{status, headers, body}` it
  returns through `setStatus`, `setHeader` and, for the content type, `setContentType`; with no `handle` it calls
  `invoke(input)`, as mode `0x01` does, also when the global `handle` is not a function. A verb that returns a forged `invalid-verb-response` is reported as
  `invalid-input`. `heapBytes` lowers this call's QuickJS heap below the 24 MiB default, through the frame's heap-cap
  flag (restactd ADR-0171); a verb that outgrows it gets `memory-limit`. It must be an integer of at least 1 MiB, else
  the call resolves `host-error`; omitted, or at or above 24 MiB, the call gets the 24 MiB heap. `invokeSync` and the
  pool's `invoke` take it too.
- `invokeSync(source, input, { deadlineMs, imports?, onLog?, http?, heapBytes?, signal? })`: `Outcome<Uint8Array>`, on
  the in-process runner only. It exists so a `compose.invoke` import, which must return bytes at once, can run a child
  on the same thread. Until the modules have loaded it starts the load and throws `RunnerNotReadyError` (exported from
  `@restact/runner`); retry once the load lands, or await an `invoke` or `validate`. If the load has failed
  permanently (tampered bytes) it
  returns the same `host-error` Outcome as `invoke`. Otherwise it returns an `Outcome` as `invoke` does, bad arguments
  and a closed runner included. Where `asyncImports` is `true` it answers `host-error` with a fixed message that names
  `asyncImports: false`, at once, without loading or instantiating anything: the runner has not compiled the synchronous
  modules. Construct the runner with `asyncImports: false` to use it; `@restact/core` never calls it. On the synchronous
  build it blocks the thread, cannot be preempted, and builds its instance from the compiled modules on each call. The deadline is checked at imports, in the WASI clock stubs, at stderr writes and after return,
  as in `invoke`. Each nested level keeps its own instance alive on the one thread, so a tree of depth d peaks at about
  (d + 1) times the 24 MiB heap plus the spare (measured: an 8-deep tree holding 18 MiB per level peaked 172 MiB above
  base RSS on Node 22). On workerd's 128 MB isolate a deep tree can exceed the limit and end every request on that
  isolate. Browsers may refuse a synchronous `new WebAssembly.Instance` of a large module on the main thread, which ends
  `unavailable`; run `invokeSync` there inside a Web Worker.
- `signal`: an `AbortSignal` that ends a call the way its deadline does, with `timeout`. It is for a caller that holds
  a deadline of its own, such as the request deadline of `@restact/core`; the core passes it on `invoke`, `validate`, a
  deploy's `wasmVerbs.compile` and `wasmVerbs.invoke` (a shared build's compile gets none). A call whose signal is
  already aborted resolves `timeout` before it does any work. On the pool an abort acts as the pool's own timer does: a
  queued call leaves the queue, a running call's worker is ended, and the call resolves `timeout`. On the synchronous
  build a run is synchronous and its imports return at once, so an abort from a timer cannot land while the verb runs.
  The signal is checked at entry and after each await before the run (the cold load), and `deadlineMs` is what ends a
  running call. The checks at imports, interrupt ticks and the WASI clock stubs catch only an abort raised during the
  run itself, by an import that calls `abort()`. With `asyncImports` true an abort also ends a call that is waiting
  for a place or suspended in an import, as `timeout`. A `signal` that is not an `AbortSignal` of the runner's own realm resolves
  `host-error` before anything runs, so a signal made in another realm (a `vm` context) is refused.
- `tree`: `{ token, tenant, nested? }`, the call's tree and the caller it is charged to, which `@restact/core` sets.
  `token` names the tree (1 to 128 printable ASCII characters), `tenant` its caller (`anon`, or 16 to 64 lowercase
  hex characters) and `nested: true` a frame that must not wait on its caller's share: a frame below the root, or a
  build its call leads. The pool counts it against the caller's share (see
  below), workerd fills a slot by it, and the in-process runner checks it and otherwise ignores it. A malformed one
  resolves `host-error` before anything runs. Its fields are read as own properties: an inherited `token` makes it
  malformed, and an inherited `tenant` or `nested` is ignored. The pool never sends it to a worker.
- `httpFrames`: `true` on both drivers: the runner accepts HTTP frames (the `http` option).
- `asyncImports`: `true` on the pool, and on the in-process runner where the engine has JSPI (imports may return
  promises); `false` on the in-process runner's synchronous build (imports must return synchronously). The pool has no
  `invokeSync`.
- `preempts`: `true` on the pool, which ends the call's worker thread at the deadline on Node and kills the call's child process on Deno and Bun; `true` on the [process pool](#node-on-linux-process-pool), which kills the call's child process; `true` on the [Dynamic Workers driver](#hosted-cloudflare) where the clock stands still, as on hosted Cloudflare; `true` on the [external executor](#self-hosted-workerd); and `false` in process, where a pure-JS
  loop is ended at the first interrupt tick after the deadline (not on workerd, whose clock is frozen during a run), and
  so is nearly every native builtin, since the runner's builtins poll the interrupt (restactd ADR-0182); the few it
  does not poll, such as a very long prototype chain, can run past it. `@restact/core` throws for a runner that does not report `true` unless its host sets
  `trustedVerbs: true`, and advertises composition only for a runner with both `asyncImports` and `preempts` true.
- `close()`: refuses later calls with `unavailable`. On the pool it also resolves queued calls and composed
  children with `unavailable`, lets in-flight calls finish or reach their own deadlines (so a long deadline delays
  shutdown), then terminates the workers. It waits for each job to end, not for a composed frame's outcome held
  while its compose import still runs; that outcome is delivered if the import returns.

An options object, of a call or of `createRunner`, `createPool` or `createWorkerdDriver`, may be a class instance and
may use getters. An option is looked up on the object and then on its class, never on `Object.prototype`, so an option
you leave out stays absent whatever else runs in the process. Each option is read once. `slots`, `budget` and the
`wasm` source are looked up the same way, the source's members again at each load and wasm call; `tree` above and
`imports` below have their own. A Proxy must report the options it supplies as properties: one with only a `get` trap
has none.

None of them rejects for a verb's, caller's or import's failure. An `Outcome<T>` is
`{ ok: true, value: T, computeUnits?: number } | { ok: false, error: { code: string, message: string, minted: boolean } }`.

`minted` is `true` when this package raised the code; when the runner returned `cpu-budget`, `memory-limit`,
`internal` or `invalid-verb-response`; or when the verb returned the exact code and message that one of your imports
handed it in this invocation. The runner's `syntax-error`, `script-error` and `invalid-input` are `minted: false`.
A verb that returns `forbidden` of its own accord is therefore distinguishable from an import refusal. The runner
turns a verb's forged reserved code into `invalid-input`. A core that wants to trust a code should act on it only
when `minted` is `true`.

`imports` is keyed by WIT interface: `compose`, `event`, `host`, `llm`, `identity`, `object`, `request`, `response`. Each maps
the interface's function names (`identity.subject`, `object.get`, `event.publish`) to your functions (`request`:
`method`, `header`, `query`, `queryAll`; `response`: `setStatus`, `setHeader`, `setContentType`). Of `host` you supply
`apiRoot`, the global `apiRoot()` of a script; `host.log` is the runner's own, and a `log` you supply is never called.

To refuse,
throw a plain `{ code, message }` object. Where the WIT function returns a result (`compose.invoke` and `invokeLimited`, `event.publish`,
`llm.complete`, every `object` write, `request.header`, `query` and `queryAll`, `response.set*`) the verb receives it
as an `err` it can catch; for the others (`request.method`, `host.apiRoot`, `identity.*`, `object.get` and the other
`object` reads) it ends the invocation. Any other throw is `host-error` and ends the invocation, as do a deadline and a stack overflow: the verb's
`catch` does not run. Functions you do not supply are refused with `unsupported-feature`, catchable on the same terms.

On every driver, each interface object and each of its functions must be own data properties: an inherited function (a
class's prototype method) or a getter is refused with `unsupported-feature`, like one you did not supply. Each
interface object must be an object that is not an array: a function, a class with static methods or an array is
refused. A Proxy must report each member as an own data property, so one that supplies functions only through a `get`
trap is refused. Where it does, the function its `get` trap returns is the one called. To pass a class instance, wrap
its methods in a plain object, such as `object: { get: (path) => store.get(path) }`.

On the synchronous build the functions must be synchronous, and one that returns a promise gives `host-error`; where `asyncImports` is `true` a function may return a promise. `compose.invoke(verb,
input, { remainingMs, signal })` also receives the time left on the tree's deadline, and the child should run under the
smaller of its own limit and `remainingMs`. `signal` is an `AbortSignal` that aborts if the composing frame ends while
the call is open. End the child then, and save none of its held writes. The in-process runner gives no `signal`.
`compose.invokeLimited(verb, input, { fuel?, wallMs? }, { remainingMs, signal })` is a script's `composeLimited`: a child
under limits for that one call. The runner passes on what the script wrote, so your function refuses limits that are both
absent, or a zero one, with `invalid-input` and runs nothing. Not supplied, the verb gets `unsupported-feature` and no
child runs.

### Script compute units

`createRunner` and `createPool` report `computeUnits: true` with the pinned script runner
loaded from verified bytes. A successful `invoke` or `invokeSync` then returns that script's
QuickJS interrupt count as `outcome.computeUnits`. The number comes from the same counter
that enforces `maxTicks`. A composed call has its own instance and counter. The
[core](../core/README.md#invocation-compute-units) adds the counts across the tree.

The count is for tuning. Time, Wasm fuel and billing use different measures. A caller-supplied
precompiled module map cannot be hash checked. The process pool, external executor and
Dynamic Workers driver do not carry this measurement. These configurations do not advertise
support. Wasm component calls, validation and failed calls return no count.

### The pool and its queue

```ts
import { createPool } from "@restact/runner/node";

// At most 8 calls waiting and 32 MiB of their data held; a ninth call, or one that would pass 32 MiB, is refused.
const pool = createPool({ maxQueue: 8, maxQueuedBytes: 32 * 1024 * 1024 });
const out = await pool.invoke(source, input, { deadlineMs: 5000 });
if (!out.ok && out.error.code === "unavailable") {
  // "the pool is at capacity": nothing ran, and there is no retryAfterMs
}
```

`createPool` options: `size` (default 4) caps how many workers run a verb at once. With `maxWorkers` set to 3 or
less and no `size`, the default is `maxWorkers`, and at least 2. For calls that carry a `tree`, as the core sends, the
default runs one caller, or all anonymous traffic together, up to three calls at once and keeps the fourth place for
another caller: `maxRunningPerKey` is `size` - 1. `size: 2` gives one call at a time. A busy public host raises `size`.
A bare pool whose calls carry no `tree` runs `size` at once.

A worker waiting on an import is not counted, so up to `maxWorkers` (default 9, never below `size`)
calls can be in flight. A call over that limit queues under its own deadline; executors are not a ceiling.

`maxQueue` (default 64) counts the calls queued
and the calls waiting on the pool's cold load, so `maxQueue: 0` on a pool that has not loaded refuses every call
until it has; a refused call still starts the load. A call the pool can see will wait, because its caller is
at its share or no executor is free or can be started, takes its place before its data is copied, calls sent in the
same turn included, and gives it back when it is handed to a worker; a call that finds a free executor on a loaded
pool never counts.

`maxQueuedBytes` (default 268,435,456, an integer from 16,777,216 to `Number.MAX_SAFE_INTEGER`)
counts the bytes those calls hold: the input's `byteLength`, the component's or artifact's `byteLength` and twice the source
length. The bytes are reserved before the pool copies anything. The queue is checked once more when the
call is submitted, so a call whose executor was taken between its reservation and its submit (a blocked parent's
import returned, or a call that waited on a cold load submitted first) waits in the queue, or, when the queue is full,
is refused "the pool is at capacity" after its copy, within `maxQueuedBytes`; one that meets a backoff begun in
between is refused for the backoff. On a loaded pool a call made while a backoff is in force and no worker is
idle is refused before the pool copies anything.

The bytes are released when the call is handed to a worker or ends
first, so at the default the queue and the cold load together hold at most 256 MiB of caller data. No call carries both
an input and a component: an `invoke` is at most 12 MiB of input plus twice its source length (at most 2 × 262,144
bytes), and a wasm verb call is its input plus its artifact.

The pool does not cap an artifact before it reserves
it, so a 12 MiB input with an artifact over 4 MiB is refused on an empty pool at the 16 MiB minimum, and no retry
succeeds. A host that serves large artifacts sets `maxQueuedBytes` to at least 12 MiB plus its largest artifact. A
call over either ceiling resolves `unavailable` with the message "the pool is at capacity" and no `retryAfterMs`, or with the operator's message once every slot is lost; a composed child over one is
`unavailable` and its parent keeps running.

`onLog` and `wasm` are the other options, with `onEvent` below and `keepV8Flags` under [Wasm code GC on Node](#wasm-code-gc-on-node). Workers
start on the first call.

A `validate` or a wasm `compile` may run
for 10 s, counted from the moment it is on a worker that is up, and the whole call, with the first load, the queue and
the worker's start, ends `timeout` 45 s after it was made. That equals the core's default `requestTimeoutMs`; a host that
raises `requestTimeoutMs` above 45 s still has these calls end at 45 s.

A composition tree can start workers above `size`; an idle
one is kept for 30 s, so the next deep tree finds it, and then ended.

Calls that carry a `tree` share those places by caller: at most `maxRunningPerKey` trees of one tenant run at once (default `size` - 1, an integer from 1 to `size`; a value that is not of type number is a `TypeError`, any other a `RangeError`). A call of a tenant at its share waits without holding up the calls behind it, and a free place goes to the tenant whose last call started longest ago, in order within a tenant.

When only one worker is free or can be started, it goes to a later frame of a tree that already runs before any other call, in the same order among such frames, so a freed worker serves a waiting composition before a new call can fill the pool again. A later frame of a tree that already runs, and a `nested` one, never wait on the share, so a composed child does not wait behind its own caller.

Calls with no `tree`, or a `tree` with no tenant, form one group with no share, so a pool that is never given one keeps first-in, first-out order. At `size` 1 no place can be kept free, but the order still holds.

A composed child is also refused when no worker can free. When every one of `maxWorkers` workers is held by a call
blocked in its `compose` import with a queued job of its tree, or by a lost slot, no queued call can start before a
deadline. The pool then refuses one queued child at once with `unavailable`, the message "the pool is at capacity:
every executor waits on a composed call" and no `retryAfterMs`, and emits `compose-stalled`. The child it refuses
belongs to the tenant whose calls hold the most workers, the keyless group counting as one tenant, and among equals to
the tree that took its first worker last. Its parent receives the refusal as from any composed call and may catch it. A
tree of more than `maxWorkers` frames meets the same refusal on its own ancestors. The pool tells a child from its
parent by the `tree` token, so calls that carry no `tree` are never refused this way and wait until their deadlines.

A composed child ends with the frame that composed it. When a frame settles by any route, each later frame of its
`tree` token on the pool ends before the frame's outcome is delivered: a running one is killed and ends `timeout`, and
a queued one ends `unavailable` with "the frame that composed this call has ended and nothing ran". A composed call made
after its composer's frame has ended, while that frame's compose import is still running, is refused the same way, and a
composed frame answers only once its own compose import has returned, so two frames of one tree never run at once
([ADR 0023](../../docs/decisions/0023-executor-family.md#amendment-2026-12-15)). The pool on Deno and Bun runs the same
scheduler. A child on another driver of the same tree is outside its reach, so the pool aborts the `signal` it gave to
that frame's compose import, before it holds or delivers the frame's outcome, and `@restact/core` ends the child then.
An embedder that supplies its own `compose` should do the same.

### Wasm code GC on Node

On Node with V8 13.6, which includes Node 24, V8 can end the host process while it frees wasm code
([nodejs/node#66366](https://github.com/nodejs/node/issues/66366)). On those versions `createPool` turns wasm code
garbage collection off with `--no-wasm-code-gc` before it starts its first worker. V8 flags apply to the whole
process: compiled code that V8 has replaced with a faster version stays in memory while its module is in use, for every
wasm module in your host. A module that nothing uses any more is still freed.
Other V8 versions, and the pool on Deno and Bun, are left alone. Removing this is tracked in
[#899](https://github.com/restact/restact-js/issues/899).

If your host manages V8 flags itself, pass `keepV8Flags: true` and `createPool` changes none. Such a host should still
turn the collection off before its first worker, with `v8.setFlagsFromString("--no-wasm-code-gc")` from `node:v8` or
with `node --no-wasm-code-gc`. `NODE_OPTIONS` refuses this flag.

### Pool events and counts

```ts
import { createPool } from "@restact/runner/node";

const pool = createPool({
  size: 2,
  onEvent: (e) => console.log(e.kind, e.slot, e.correlationId, e.classification),
});
await pool.invoke(source, input, { deadlineMs: 5000, correlationId: "req-7f3a" });
console.log(pool.executors); // { live: 1, spare: 1, lost: 0, backingOff: 0 }
```

`onEvent(e)` is called when a worker fails to start, is lost, or does not end after a kill, and when the pool refuses a
composed child because no worker can free. A throw or a rejection from it touches no call. It must be a function, else
`createPool` throws a `TypeError`.

An event is `{ kind, slot, correlationId, classification, security, dropped, fix?,
untrustedHead?, pid? }`: `slot` is the 0-based worker slot, or `null` for the whole pool; `correlationId` is the id of
the call it concerns, or `null`; `classification` is a fixed word and never a worker's own text; `security` is `true`
for a `protocol-breach` (and for the process executor's `host-setting`, below); `dropped` counts events of this kind held back (below). `pid` is set by the process executor
on `slot-lost` and `end-rerun` (an attempt to end a child did not count, and the executor tries
again).

The process executor's bubblewrap preset also emits `host-setting` (`security: true`, always printed) once when
the pool starts, where `kernel.yama.ptrace_scope` is not 1, 2 or 3: `classification` is `yama-scope-0`, `yama-absent`
(a kernel without Yama) or `yama-unreadable`, and `fix` says to set the scope to 1. The pool starts all the same, and its
containment report gains a line. At scope 0 an escaped verb can keep its sandbox's processes past the call
([#909](https://github.com/restact/restact-js/issues/909)); the guide says
[how to set the scope](../../docs/process-executor.md#set-yama-scope-1). `createPool` never emits `host-setting`.

`untrustedHead` is the escaped first 4 KiB of the message of a worker lost by `error`. It reaches `onEvent` only
and is never printed.

| `kind`            | `classification`                                                                                                                  | When                                                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start-failed`    | `constructor-threw`, `exited-before-ready`, `ready-timeout`, `protocol-breach`                                                    | A worker did not come up: `new Worker` threw, it exited first, it was not ready in 10 s, or it broke the protocol before it was ready.                                      |
| `backoff-entered` | `failed-start`                                                                                                                    | A failed start began a backoff.                                                                                                                                             |
| `backoff-left`    | `period-ended`                                                                                                                    | The backoff ended; nothing starts until a call needs a worker.                                                                                                              |
| `executor-lost`   | `exit`, `error`, `messageerror`                                                                                                   | A worker that was up ended without the pool asking.                                                                                                                         |
| `protocol-breach` | `wrong-id`, `message-while-outstanding`, `idle-message`, `unread-reply`, `malformed`, `log-flood`, `bad-log-field`, `bad-outcome` | A worker sent something the host does not accept (below). The pool ends it.                                                                                                 |
| `slot-lost`       | `end-not-observed`                                                                                                                | A worker the pool killed has not exited 1 s later.                                                                                                                          |
| `slot-recovered`  | `end-observed`                                                                                                                    | That worker exited after all.                                                                                                                                               |
| `all-slots-lost`  | `end-not-observed`                                                                                                                | Every one of `maxWorkers` (`maxProcesses`) slots is lost. `fix` says to restart the host process.                                                                           |
| `compose-stalled` | `every-slot-waiting`                                                                                                              | Every worker waits on a composed call queued behind it; the pool refused one queued child (above). `fix` says to raise `maxWorkers`, or `maxProcesses` on the process pool. |

A worker is hostile input: the pool re-checks every message it sends. A `protocol-breach` ends the worker, resolves a call
in progress `host-error` (`unavailable` before the worker has reported ready, see below), and leaves a call that had finished with its outcome (a reply left unread when a job ends is `unread-reply`; the process executor gives the same word, and `host-error`, to a child that sends again during a call without reading its reply). The breaches are a
request id that is not the next one, any message while an import request is outstanding or from an idle worker (a `ready` is accepted only as the
worker's first message), an import name outside the WIT or an argument of the wrong type or count, more than 64 log lines in a call, a log
`stream` or `level` outside the lists, and an outcome that is not the shape of one.

The worker's log lines arrive as
raw text and the pool escapes them.

A `minted` outcome holds only when the pool can derive it: a code the runner build
attests, or a code and message the pool handed to that call from an import. So a verb's own `timeout` is `minted: false`
(`422` through the core), and a worker's `minted` claim of `unavailable` is a `minted` `host-error` with a fixed message, since its call may have
written; an `unavailable` the verb wrote itself stays `minted: false`. Any other error message the pool did not hand to the call is cut to its first
4,096 UTF-8 bytes, on a character boundary and not escaped (a minted `trap` or `invalid-verb-response` detail is escaped and cut as
above); in process a verb's message is passed whole. A `protocol-breach` is always printed, with or without `onEvent`.

`start-failed`, `executor-lost`, `protocol-breach` and `compose-stalled` go out at most once a second per kind. The first goes at once;
later ones in the window are held, the newest replaces older ones, and it goes out when the window ends with `dropped`
set to the number held less one. Where a timer cannot fire (workerd, after the request that armed it ends), the next event
of the kind after the window goes out carrying the count of those held. The other kinds go out once per change.

With no `onEvent`, each event is one `console.warn` line, and a security event is printed even with one:

```
restact: executor-lost slot=3 correlation=0f8c2d6e-1c4b-4a8e-9d2f-6b3a7c1e5f90 classification=exit
```

A line has `slot=-` and `correlation=-` where the event has none, then ` dropped=<n>` when `n` is above 0, then `: <fix>`
for `all-slots-lost` and `compose-stalled`.

`correlationId` is a call option on `validate`, `invoke`, `wasmVerbs.compile` and `wasmVerbs.invoke`: 1 to 128
printable ASCII characters (`/^[\x21-\x7e]{1,128}$/`), else the call is `host-error` before a worker starts.

`pool.executors` is a fresh frozen `{ live, spare, lost, backingOff }`. `live` counts workers that are started and not
ended, `spare` those of them that are ready and have no call, `lost` the slots whose end was not observed 1 s after the
kill, and `backingOff` is `size` less `live` during a failed-start backoff and 0 otherwise. A worker in its first second
of ending is in none.

A worker is ready once its spare instance is built. A worker that cannot start answers `unavailable` and nothing ran, so the call can be retried. A worker that breaks the
protocol before it reports ready is a failed start too: the call answers `unavailable` with `error.retryAfterMs` unless the
worker made an import request for it first, which answers `host-error`, since the import may have written. The pool ends
that worker, starts no replacement at once, and begins the backoff.

The pool then starts no
worker for 1 s, and for 2, 4, 8, 16 and 30 s after each further failed start, and starts none while idle. A call that
needs a new worker during the backoff answers `unavailable` at once, with `error.retryAfterMs`, the time until the backoff
ends in milliseconds (the core turns it into a `Retry-After` header); a call that finds a spare worker, or waits behind
busy ones, is not affected. `retryAfterMs` is on a `minted` `unavailable` the pool itself produced for a backoff, and
never on the all-slots-lost case or on anything a worker claimed.

A worker that reports ready resets the period to 1 s. A slot is free again when its worker's exit is
observed: a killed worker counts toward `maxWorkers` until then, and with every slot lost calls answer
`unavailable` with `operator: every executor slot is lost; restart the host process`.

`createRunner` takes `wasm`, `onLog`, `maxTicks`, `wasmMaxMemoryBytes` ("The memory ceiling option" above),
`asyncImports`, `maxSuspended` and `maxQueue` ("Async imports in process" below).
`maxTicks` lowers the runner's per-call
tick cap, which defaults to 4,000,000 and which the runner never raises; a call that spends it ends `cpu-budget`. It
must be an integer of at least 1 or the constructor throws a `RangeError`; a value above 4,000,000 is accepted and
clamped by the runner. The package passes it through the runner's own WASI environment as the one variable
`RESTACT_JS_MAX_TICKS` (restactd#899) and never forwards `process.env`; unset, the environment stays empty.

`createPool`
takes `maxTicks` too and hands it to every worker. The default cap run on `while (true) {}` took 178 s of wall time on an AMD Ryzen 7 5800X
with Node 22.23.4, and earlier runners took up to 407.5 s on another x86-64 machine; a tick count bounds interrupt polls, not time. See ADR 0003. Wasm verbs get no environment.

A call's own
`onLog` replaces that one for the call; the runner's is the
fallback. On the pool the same holds for the pool's `onLog`, and entries are routed to the sink of the call that
logged them, so concurrent calls never see each other's lines.

Each `onLog` entry is
`{ stream: "log" | "stderr", level?, line, truncated }`, capped at 64 lines of 4096 bytes per call. `line` is a
JSON string literal, quotes and escapes included, so do not escape it again. The C0 and C1 controls, DEL,
U+2028/U+2029 and the Unicode format characters (category Cf, such as bidi overrides and zero-width characters,
pinned to Unicode 17.0) are escaped too, so a line carries no raw control or invisible formatting character. An
`onLog` that throws ends that call `host-error` and no other.

## Async imports in process

`createRunner` loads the JSPI build of the runner when `WebAssembly.Suspending` and `WebAssembly.promising` are both
functions at construction, and the synchronous build otherwise. The `asyncImports` option overrides the check:

| `asyncImports` | Result                                                             |
| -------------- | ------------------------------------------------------------------ |
| omitted        | the JSPI build where the engine has it, else the synchronous build |
| `false`        | the synchronous build; `invokeSync` works                          |
| `true`         | the JSPI build; the constructor throws where the engine lacks JSPI |
| anything else  | the constructor throws                                             |

The runner's `asyncImports` field reports the choice, and `preempts` stays `false` in both. Node 24 and later, Deno and
workerd have JSPI, and so does Bun 1.4; Node 22 does not, so there the runner is the synchronous build.

On the JSPI build an import may return a promise for what it would return, and the instance suspends at it while the
thread runs other work, other calls included. An import that returns a promise is awaited whichever store it came
from. A rejection with a plain `{ code, message }` is a refusal the verb can catch where the function has a result; any
other rejection is `host-error`, and its text never reaches the verb. Between imports a verb runs synchronously and is
not preempted.

An awaited import races the call's deadline and its signal. At either, the wait ends, the verb runs no more code, and the
call resolves `timeout`. The store's later result or rejection is dropped, and a store that never answers keeps neither
an instance nor a place past the deadline. The store's operation is not cancelled: a write it accepts after the timeout
lands. On workerd the clock is frozen while a verb runs synchronously and advances across an awaited call that does I/O.

At most `maxSuspended` calls hold an instance at once, wasm verbs and scripts together; the default is 8, and the value
must be an integer of at least 1. A call holds its place from instantiation until the verb has unwound. A call over the
cap waits in arrival order under its own deadline and signal, and one that reaches either while waiting resolves
`timeout` without starting. With `maxQueue` calls already waiting (default 64, an integer of at least 0; 0 means no
waiting room) a call resolves `unavailable` at once. A waiting call is framed when it takes its place, so the queue holds
no copy of its input. `validate` makes no import call, so it does not wait for a place. A bad `maxSuspended` or
`maxQueue` throws a `RangeError` at construction on either build; on the synchronous build, where calls cannot overlap,
a valid value is accepted and unused.

Memory peaks at about (`maxSuspended` + 1) instances, the spare being one more: each has a 24 MiB QuickJS heap plus the
memory outside it. `validate` takes a spare outside the cap, so each `validate` running beside a full set of calls adds one
more instance. At the default that is nine instances on one thread, over 200 MiB when every heap is full. On workerd's
128 MB isolate lower `maxSuspended`, or each call's `heapBytes`, to fit.

The spare is replaced when a call ends, not while it is suspended. A call that starts beside suspended calls can find no
spare, and then builds its own instance before its verb runs.

## Driver contract suite

To test the Cloudflare driver, follow the [hosted test kit](test/hosted/README.md).
For a local driver, start here.

`@restact/runner/contract` is the suite a driver with `preempts: true` must pass ([ADR 0023](../../docs/decisions/0023-executor-family.md)
sections 1 and 2). It imports nothing from `node:`, so it loads on Node, Deno, Bun and workerd, and it needs no test
framework.

```ts
import { readFile } from "node:fs/promises";
import { createPool } from "@restact/runner/node";
import { runContract } from "@restact/runner/contract";

const opts = { size: 2, maxWorkers: 4 };

// The runner's modules are in the package's gen/ directory, two levels above its node entry.
const gen = (name: string) =>
  new URL(`../../gen/${name}`, import.meta.resolve("@restact/runner/node"));

// A driver whose every load waits for `gate`; the four cold checks need it (see Signal checks).
const makeGated = (gate: Promise<void>) =>
  createPool({
    ...opts,
    wasm: {
      bytes: async (name: string) => {
        await gate;
        return new Uint8Array(await readFile(gen(name)));
      },
    },
  });

// createPool ends a validate or compile that waits for a worker at 45 s; the suite expects 10 s unless told.
const report = await runContract(() => createPool(opts), { makeGated, queuedLimitMs: 45_000 });
for (const line of report.lines) console.log(line);
if (!report.ok) throw new Error("the driver does not keep the promises");
```

The argument is a function that returns a fresh driver. Each check that runs calls it once and closes the driver
afterwards, so a check never sees another's state; a skipped check does not call it. A result of `make` that is not
an object with `invoke`, `validate` and `close` fails the check, and a driver that arrives after the 30 s wait is
closed. One check alone runs as
`contractChecks.find((c) => c.id === "p1-invoke-loop")?.run(make)`.

A check never rejects: a driver that throws, hangs
or rejects fails its check, with the call it was making and what came back. Every wait on the driver has a backstop.
A wait on a call gives up at its limit plus 1 s plus 5 s: 6.5 s for a call with the 500 ms limit, 11 s for the call of
the two silence checks (5 s limit), 11.5 s for a signal check's call (12.5 s in the `run` stage), 16 s for `validate`
and `compile` (`queuedLimitMs` plus 6 s in the two slow checks), and 36 s for a warm-up call. The wait for `make` is 30 s and for `close` 5 s.

The promises of a `preempts: true` driver, each shown through what the host can see:

1. A call settles once and never rejects, within 1 s of its limit: a minted `timeout` however the guest stalls (a loop, a
   native builtin, an import that never answers), `host-error` for a malformed call.
2. The guest stops within 1 s of the limit. The suite shows its host-visible consequence: promise 1's bound, then
   promise 3's silence.
3. Once settled, no import of that call is dispatched, no log line reaches a sink and a late reply is dropped.
4. Ending one call ends no other.
5. A slot is free once its executor's end is observed. `runContract` does not check this promise; one of the
   [fault checks](#fault-checks) does.

`validate` and a wasm `compile` that find a free executor settle within 10 s too. Two slow checks fill the executors with
busy loops and show that a queued `validate` or `compile` ends as a `timeout` at the driver's own limit.

`queuedLimitMs` (an integer from 5500 to 300000, default 10000) is that limit, and each check takes about that long.
Set it to 45000 for `createPool`, or `p1-validate-queued` and `p1-compile-queued` fail: its 10 s start once the call is
on a worker, and only the 45 s limit runs while it waits. `slow: false` skips both checks.

`concurrency` (an integer from 1 to 9, default 2) is how many calls the suite sends at once;
set it to the number of calls the driver runs at once, a pool's `size`. The four signal checks of the `queue` stage
depend on it the same way as the slow checks: they fill `concurrency` executors, so a lower value leaves a free one
and the call is not queued. The check for promise 3 sends one call per
executor after a timeout to see that none receives the late reply, so a lower value leaves some executors unchecked.
The two slow checks fill only `concurrency` executors, so with a lower value the queued call finds a free executor and
both fail on a correct driver. A value outside 1 to 9, or a `queuedLimitMs` outside its range, is a `RangeError` from
`runContract` and a `fail` result from one check's `run`.

The check for promise 4 ends one call while another runs. At
`concurrency: 1` the other call is queued behind it instead, and must still answer; the result's message says what was
seen.

Each result has a `status`:

| Status           | Meaning                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `pass`           | The promise held.                                                                                                    |
| `fail`           | It did not. The line reads `FAIL <id>: promise <n> (<rule>): <title>; observed <JSON> after <ms> ms`.                |
| `not-applicable` | The driver does not claim what the check needs: no `wasmVerbs`, `asyncImports` not `true`, or `preempts` not `true`. |
| `skipped`        | `slow: false` left the check out, or `makeGated` is not given for a cold check.                                      |

`report.ok` is true when no check failed or was skipped and at least one passed. A driver whose `preempts` is not
`true`, the in-process runner for one, gets every check `not-applicable` and `ok` false: nothing was shown, so it
cannot claim the suite. A driver without `wasmVerbs` gets its 12 wasm checks (seven of them signal checks) `not-applicable`, and `ok` is still
true if nothing else failed or was skipped. Without `makeGated` the suite is not ok.

### Signal checks

An abort ends a call as a minted `timeout` within 1 s of the abort, wherever the call is. Fourteen checks, with ids
`p1-signal-<call>-<stage>`, ask this of `invoke`, `validate`, `compile` and the wasm `invoke`:

| Stage   | What the check does                                                                                                                                 |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entry` | Passes an already-aborted signal. The call ends within 1 s of the call, and for the two invoking calls no `compose` import is reached.              |
| `queue` | Fills every executor with a busy loop, starts the call and aborts it 0.1 to 2.6 s later.                                                            |
| `cold`  | Starts the call on a driver whose loads are held shut (below) and aborts it 0.1 to 2.6 s later. Afterwards the gate opens and one call must answer. |
| `run`   | Parks the call in a `compose` import that never answers and aborts once the import is reached. `invoke` and the wasm `invoke` only.                 |

What an ignored abort looks like depends on the stage:

- `entry`: the call runs. It answers something other than a `timeout`, or the `compose` import is called, and the check
  fails.
- `queue`, `cold`: the subject's own deadline is 5.5 s, so `invoke` and the wasm `invoke` end after the 1 s window and
  the check fails. `validate` and `compile` take no deadline, so an ignored abort ends them when the driver's own limit
  does, or never, and the check fails at its 11.5 s backstop at the latest. An abort that a stalled host fires more
  than 4 s into the call fails the check, because the call's own deadline could then end it inside the window.
- `run`: the import must be reached within 5 s, which covers an executor's start. The subject's own deadline is 6.5 s,
  so an ignored abort outlasts the window. A call that reaches the import later fails, because its own deadline could
  end it inside the window and pass for an honoured abort.

The queue and cold checks draw the abort's time anew for each check, so a driver that ignores the abort and answers a
`timeout` on a fixed clock of its own rarely passes them all. They measure from the moment the abort fires, and fail a
call that settled before it. A fifteenth check, `p1-compile-never-rejects`, calls `wasmVerbs.compile` with no options
and with a detached component; each must resolve `host-error` within 1 s and not reject. One well-formed compile runs
first, so a cold toolchain is not charged to the two calls, which do no compile work.

A cold load is one the suite cannot hold open on a driver it did not build, so the four `cold` checks need
`makeGated`: a function that gets a `gate` promise and returns a driver whose every runner and build fetch awaits it.
For `createPool`, that is a `wasm.bytes` that awaits the gate (the default loader needs no option, so the lead example gives
one, reading the runner's modules from the package's `gen/` directory). Every load of the runner waits on the gate until
the suite opens it.

The suite opens the gate when a cold check ends, passed or failed, and closes the gated driver. A `makeGated` that
throws, rejects, returns something that is not a driver, or does not settle within 30 s fails the check. The wasm
`invoke` cold check takes its artifact from the driver `make` returns, because a compile on the gated driver would wait
on the gate. Without `makeGated` the four cold checks are `skipped`, and a skip is not ok: `report.ok` is false until
the option is given. A check that is both `skipped` and `not-applicable` is reported `skipped`.

Two cases have no black-box check in `runContract`. Promise 5 shows only when an executor's end is made to come late
(see [Fault checks](#fault-checks)), and an abort during the run of `validate` or `compile` cannot be placed from
outside, since neither takes an import to park in.

The suite is part of the public driver interface. A new check or a changed pass condition is a minor change named in
the changelog, because it can fail a custom driver that passed before. The core cannot check a custom driver's claim
that it keeps the promises (ADR 0023 section 2); the suite is how an author shows it, and the host that runs the driver
is the one that decides to trust it.

### Fault checks

Some promises can be tested only when the driver fails on purpose. `runFaultChecks(makeFaulty, { concurrency })` runs
five such checks. `runContract` does not run them. The author of a driver writes `makeFaulty`: it gets one fault and
returns a fresh driver in which that fault will happen. No pool of this package has a public option for a fault.

```ts
import {
  type ContractDriver,
  type MakeFaulty,
  notApplicable,
  runFaultChecks,
} from "@restact/runner/contract";

// Your driver's factory, with switches of your own that make it fail.
declare function createMyDriver(faults: {
  failStarts?: number;
  exitInImport?: boolean;
}): ContractDriver;

const makeFaulty: MakeFaulty = (fault) => {
  switch (fault.kind) {
    case "fail-starts":
      return createMyDriver({ failStarts: fault.count });
    case "exit-in-import":
      return createMyDriver({ exitInImport: true });
    default:
      throw notApplicable(`no switch for ${fault.kind}`);
  }
};

const report = await runFaultChecks(makeFaulty);
for (const line of report.lines) console.log(line);
if (!report.ok) throw new Error("the driver does not keep the promises");
```

| `fault.kind`     | The driver that `makeFaulty` returns                                                                                | Check               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `exit-in-import` | It has one executor slot and no spare. The first call's executor ends while its first import is outstanding.        | `f3-exit-in-import` |
| `exit-in-run`    | The second call's executor ends mid-run, while the first call waits in an import.                                   | `f4-exit-in-run`    |
| `late-end`       | It has exactly one executor slot and no spare, and it observes the end it asks for `fault.ms` milliseconds late.    | `f5-late-end`       |
| `fail-starts`    | It has one executor slot and no spare. The next `fault.count` executor starts fail before the executor is ready.    | `f1-fail-starts`    |
| `breach`         | It has one executor slot and no spare. The next call's executor sends a message that the driver's protocol forbids. | `f3-breach`         |

A second executor slot, or a spare, can serve the next call. A correct driver then fails `f1-fail-starts`, and a driver
that hands the next call a dead executor's stale reply can pass `f3-exit-in-import` and `f3-breach`.

The fault checks do not read `preempts` or `asyncImports`. They are written for a driver with both `true`, so the
author of a driver without them declines each fault: `makeFaulty` throws `notApplicable(reason)` and the check is
`not-applicable`. The same holds for any fault the driver cannot make. Any other throw fails the check.

Read the report as follows:

- A driver in which the fault never happens fails the check, and so does a `makeFaulty` that returns nothing.
- A hung driver fails the check and `run` does not reject. `makeFaulty` has 30 s, the calls of one check end within
  62 s and `close` has 5 s, so a check ends within 97 s.
- `report.ok` is true when every check that ran passed and at least one passed, so read the `not-applicable` lines
  too. A `makeFaulty` that declines all five faults gives `ok` false.

`concurrency` means what it means for `runContract`; at 1, `f4-exit-in-run` is `not-applicable`. `faultChecks` is the
list, and `faultChecks.find((c) => c.id === "f3-breach")?.run(makeFaulty)` runs one.

In the rule of a check, `§limits`, `§errors` and `§security` are sections of the
[REST:ACT protocol draft](https://github.com/restact/restact/blob/main/draft-byrd-restact-protocol-00.md) (Resource
Limits, Errors, Security Considerations), and `ADR 0023` is
[this decision record](https://github.com/restact/restact-js/blob/main/docs/decisions/0023-executor-family.md), with the
five promises in its section 1.

## Error codes

| Code                  | When                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`             | The deadline passed.                                                                                                             |
| `trap`                | The wasm instance trapped.                                                                                                       |
| `memory-limit`        | The heap refused an allocation, or a stack overflow in the verb or in a callback it recursed into. The verb cannot catch either. |
| `cpu-budget`          | The runner's tick cap ran out (see `maxTicks`).                                                                                  |
| `syntax-error`        | `validate` found a parse error. `invoke` reports unparseable source as `script-error`.                                           |
| `script-error`        | The verb threw or failed to parse.                                                                                               |
| `internal`            | The runner's own fault.                                                                                                          |
| `invalid-input`       | The verb returned a forged reserved code, or the script has no `invoke` function.                                                |
| `unsupported-feature` | The verb called an import you did not supply.                                                                                    |
| `unavailable`         | Closed, the pool is at capacity, a worker could not start, or the runner could not be built.                                     |
| `host-error`          | An import, `onLog` or a worker failed; bad arguments; a failed integrity check.                                                  |
| `payload-too-large`   | Source over 256 KiB or input over 12 MiB, refused before anything runs.                                                          |
| any other             | The verb's own, or an import's refusal; check `minted`.                                                                          |

`payload-too-large` is in the draft's error table (413, "the request content exceeds a server size cap").
Both drivers apply the runner's 256 KiB source cap and 12 MiB input cap.

## Runtime matrix

| Driver                     | CPU bound                              | Async imports           | Integrity at load                                  | Tested in CI                                                               |
| -------------------------- | -------------------------------------- | ----------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Node pool                  | `terminate()` at the deadline          | yes, through the bridge | yes                                                | Node 22 and 24                                                             |
| Node process pool (Linux)  | SIGKILL of the child process           | yes, through the bridge | yes                                                | Node 22 and 24 on Linux x64                                                |
| Node in process            | deadline at interrupt ticks            | Node 24 and later       | yes                                                | Node 22 and 24                                                             |
| Deno pool                  | SIGKILL of the slot's process          | yes, through the bridge | yes                                                | smoke                                                                      |
| Deno in process            | deadline at interrupt ticks            | yes                     | yes                                                | smoke                                                                      |
| Bun pool                   | SIGKILL of the slot's process          | yes, through the bridge | yes                                                | smoke                                                                      |
| Bun in process             | deadline at interrupt ticks            | yes                     | yes                                                | smoke                                                                      |
| workerd in process         | platform CPU limit                     | yes                     | module names only                                  | smoke                                                                      |
| workerd driver (hosted)    | deadline poll, then `cpuMs` (ADR 0026) | yes                     | bundle and cores hashed per kind, before first use | Node, local workerd; hosted: #318                                          |
| workerd, external executor | SIGKILL of the child process           | yes                     | digests of both halves compared at every hello     | workerd on Linux x64 under Node 22 and 24; arm64 weekly, without a sandbox |
| browser                    | deadline at interrupt ticks            | with JSPI               | yes                                                | no                                                                         |

The in-process runner uses the same clock stubs on Deno, Bun and browsers. A dedicated
[browser host with Web Workers](https://github.com/restact/restact-js/issues/155) is
under review for after the first release. A browser can already [call verbs over HTTP](../../docs/getting-started.md#put-the-filter-on-a-page).

Each instance has a 24 MiB QuickJS heap (workerd also has its isolate limit). The pool adds a worker per
nested level; the in-process runner keeps every level in one thread, so a nested tree multiplies the heap there
(see `invokeSync`).

Node runs the full suite. Deno, Bun and workerd each run a smoke (`pnpm smoke:deno`, `smoke:bun`,
`smoke:workerd` in this package): one `validate`, one `invoke` round trip and a stack-overflow verb that must come back
`memory-limit` with a working call after it. The Deno and Bun smokes then run the pool: its contract suite, the ways a
verb is ended at its limit (a loop, a memory bomb, a hung import, a wasm loop) with a check that the pool serves the
next call, and composition to depth 8, two calls in a row and a parent lost while its child runs. Each ended call is
checked by process: the slot's pid was seen running it and is gone, and nothing but its replacement is left. The smokes
also check the default `maxWorkers`, that `close()` and a killed host leave no process behind, and (Deno) that a host
without `--allow-run` is told so.

On Deno and Bun the pool's slots are child processes (see
[The pool on Deno and Bun](#the-pool-on-deno-and-bun)), so a wasm loop and a script that escapes the interrupt are
ended by the kill. A pool of threads would leave them running ([#487](https://github.com/restact/restact-js/issues/487)).
Every check passes on Deno, Bun and workerd: a guest stack overflow resolves
`memory-limit` on each engine ([#80](https://github.com/restact/restact-js/issues/80)), and the call after it works.
The browser row has no test.

In process, nothing preempts wasm, but the runner reads the clock on every interrupt tick (restactd#1308), so a
pure-JS loop ends `timeout` at the deadline: 301 to 304 ms for 300 ms, measured. The runner's native builtins poll the
interrupt too (restactd ADR-0182), so a looped sort, `JSON.parse`, `JSON.stringify` of many short values, `repeat`,
`replace`, a backtracking `RegExp` or a long concatenation ends at the deadline as well.

What the runner does not poll
still runs past it: restactd's `examples/js-runner/quickjs/POLL-INVENTORY.md` lists those,
a 100,000-deep prototype chain overran a 300 ms deadline by about 3 s on an AMD Ryzen 7 5800X, and by 12 to 13 s on another
x86-64 machine with an earlier runner, measured (restactd#1676), and a looped
`TypedArray.prototype.sort` is not charged by the tick cap (restactd#1675), so only the deadline ends it.
`JSON.stringify` of a long string is charged ticks (restactd#2042): a loop of it ends `cpu-budget` (0.75 s at a
`maxTicks` of 2000, measured). The pinned runner's poll inventory lists 27 builtin families,
`JSON.stringify` of a number or an object among them, that charge nothing per call. The worst gap between clock reads is
177.1M instructions (`func_ctor`), about 10 ms on Node, measured at `nightly-20261123`; restactd#2134 tracks one CPU
meter for them.

On workerd `performance.now()` and `Date.now()` are frozen during
synchronous code, so the in-process deadline does not fire at all, and the platform's CPU limit ends the request with
no `504`. `maxTicks` lowers the runner's tick cap (see below).

Untrusted verbs, wasm included, belong on a runner
that preempts: the pool, whose wall-clock deadline ends a native builtin call, a loop and a hung import alike, the
[Dynamic Workers driver](#hosted-cloudflare) on hosted Cloudflare, with its weaker bound, or the
[external executor](#self-hosted-workerd) on self-hosted workerd. `createCore` requires
`trustedVerbs: true` for an in-process runner. See [untrusted verbs on workerd](#untrusted-verbs-on-workerd). Across a
composition tree in process the overrun is a native builtin call per frame (ADR 0003).

Deno needs one permission, and none on the environment:

- `--allow-read` on `gen/`, with the default source, which fetches those files next to the module. Without it every
  call resolves `unavailable`. With a `bytes` or `modules` source the runner itself reads no files. The pool on Deno also reads the runner package's
  own directory (`src` or `dist`), so grant `--allow-read` there too.

The pool on Deno also needs `--allow-run=<the Deno binary>`, as [the next section](#the-pool-on-deno-and-bun) says.

## The pool on Deno and Bun

`createPool` is the same call on every runtime. On Node a slot is a worker thread. A thread cannot be ended reliably on
Deno and Bun: `terminate()` does not stop a looping wasm module or a script that escapes the interrupt, and a thread
blocked in an import can outlive it ([#487](https://github.com/restact/restact-js/issues/487)). There a slot is a child
process of the same runtime, started with `process.execPath`, and the deadline ends it with `SIGKILL`. The pool starts a
replacement, which serves the next call about 80 to 150 ms later. The pool reports `preempts: true`, so `createCore`
takes it without `trustedVerbs`, and the contract suite passes.

What differs from the thread pool:

- **`maxWorkers` defaults to 9**, as on Node. A slot is a whole process, about 54
  to 70 MB idle and 140 to 380 MB once it has served calls (measured on Deno 2.9 and Bun 1.4), and a process starts only
  for a call that needs one, or to refill the pool to `size` after one is ended, so that memory is paid under real concurrency. Up to
  `size` idle processes stay up: at the default 4, about 0.6 to 1.5 GB once they have served calls (4 x 140 to 380 MB).
  An idle process above `size` is ended after 30 s: at the defaults at most 5 are kept that long, about 0.7 to 1.9 GB
  (5 x 140 to 380 MB). A composition tree holds one slot for each
  frame that is running or waiting on a child, so the deepest tree the core allows, 8 frames, holds 8 slots: about 1.1 to
  3.0 GB once they have served calls (8 x 140 to 380 MB). Concurrent trees each hold their own. Lower `maxWorkers` on a
  small host, but a tree of more than `maxWorkers` frames is refused (see [The pool and its
  queue](#the-pool-and-its-queue)).
- **Composition is advertised.** `createPool` reports `composes: true` on every runtime, so `createCore` lists the
  `composition` token and a script's compose call runs a child. CI runs the conformance suite's composition cells against
  a Deno 2.9.7 host and a Bun 1.4.4 host (`pnpm conformance:deno`, `pnpm conformance:bun`; [ADR
  0008](../../docs/decisions/0008-conformance-ci.md)), and the contract suite's composition checks run in each smoke. The
  limits are the thread pool's: each frame holds its slot while its children run, a tree `n` frames deep holds `n` slots
  and one more while its next child waits for a slot, and when concurrent composing calls fill the pool with parents the
  pool refuses one queued child `unavailable` at once rather than let every call wait out its deadline ([The pool and its
  queue](#the-pool-and-its-queue)).
- **The first wasm call on a new slot costs 50 to 90 ms more**, since compiled modules cannot be shared between
  processes. A replacement after a kill pays it again, and so does each new slot a composition tree takes.
- **The child loads the runner from the package's `gen/` files.** A `wasm` option on the pool only decides when the host's
  own load of the modules finishes; it cannot reach the child.
- **The engine needs JSPI** (`WebAssembly.Suspending` and `WebAssembly.promising`): Bun 1.4 or later, or a Deno with JSPI
  on by default (Deno 2.9.7 has it). A slot awaits each host import over the bridge, so on an engine without JSPI
  `createPool` throws at construction: "createPool child slots need JSPI (WebAssembly.Suspending and WebAssembly.promising)
  and this engine lacks it". A V8 flag given to the host does not reach the slots, so a host that has JSPI only through a
  flag passes that check and its slots fail to start. The Node worker-thread pool does not need JSPI.
- **Deno needs `--allow-run=<the Deno binary>`** (`Deno.execPath()`), and `createPool` throws an error that names the
  flag when the permission is denied. Granting it lets any code in the host run `deno run -A`, which is Deno's own
  warning about `--allow-run`: the host's Deno sandbox no longer confines the host itself, so grant it only to a host
  whose own code you trust. The host also needs `--allow-read` on the runner package's directory (`src` or `dist`), where `createPool` looks for the
  child's entry and the child reads its files. The child is started with
  `--no-prompt`, `--no-config` (a `deno.json` above the package does not apply), `--no-lock`, `--no-remote`, read access to
  the package's own directory, no access to the environment and an empty one, so it has no network, write, run or ffi
  access and sees none of the host's variables. It does inherit the host's open file descriptors (Deno passes them on;
  Node and Bun close them), which is no more than the in-process runner has. Bun has no permission flags.
- **A compiled executable is not supported.** Under `deno compile` or `bun build --compile`, `process.execPath` is the
  application itself and the package's files are not on disk, so `createPool` throws an error that says so instead of
  starting a second copy of the host for every slot. It also throws when the executable's name is not `deno`, `bun` or
  `node`, which catches a compiled application that can still see the package's files. A bundled copy of the package
  gets the bundler error, which names the fix, not this one.
- **A host that dies leaves no child behind.** Each child runs a watchdog thread that polls its parent's pid every 100 ms
  and kills the whole process when the parent is gone, even while a verb spins the child's main thread. A child also exits
  when its pipe closes. On Linux the child could instead ask the kernel for a death signal, but that needs another binary
  (`setpriv`), which the least Deno permissions do not allow.
- **The wire is one JSON object per line** on the child's stdin and stdout, with bytes as base64. The host decodes and
  re-checks every message as it does for a thread, and a line that is not valid, or grows past 128 MiB, is a protocol
  breach that replaces the slot. The child writes nothing else to stdout. A binary frame would cut the cost of large
  inputs; none is used yet.
- **Memory is bounded by the runner's own caps and by the deadline, not by the pool.** A verb that allocates outside
  them runs until the deadline kills the process, and a process can reach several hundred MB in that time.

The smokes (`pnpm smoke:deno`, `pnpm smoke:bun`) run on Linux. A slot is the same process on macOS and Windows, but the
watchdog's parent check and the smoke's `ps` counts are untested there.

## Hosted Cloudflare

This driver takes untrusted verbs on hosted Cloudflare, with no `trustedVerbs`. The in-process Worker setup uses a
different runner and takes [trusted verbs](../core/README.md#trusted-verbs) only.

The bound on hostile code is weak. The front answers `timeout` at the limit, but code that reaches no deadline poll
keeps running until the platform ends it: up to about twice the limit plus 2.3 s
([ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md), section 14). Verbs are separated by V8 isolates, so
code that escapes its isolate can reach other callers' frames in the executor. If your tenants are mutually hostile, see
[isolation for shared hosts](#isolation-for-shared-hosts).

`@restact/runner/workerd` exports `createWorkerdDriver`, the front half of the Dynamic Workers driver
([ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md), tracked in
[#314](https://github.com/restact/restact-js/issues/314)). `@restact/runner/workerd/executor` exports
`defineExecutor`, the Durable Object class of the executor script, and
`@restact/runner/workerd/js-child`, `wr-child` and `cc-child` are the child bundles it loads. Two scripts deploy from
one installed version, the executor first, because the front's binding names its class. The examples below illustrate that deployment. The
[hosted contract job](https://github.com/restact/restact-js/issues/318) records what was run against it.

Executor script:

```jsonc
// wrangler.jsonc, illustrative
{
  "name": "restact-executor",
  "main": "src/executor.js",
  "compatibility_date": "2026-10-01",
  "workers_dev": false,
  "preview_urls": false,
  "worker_loaders": [{ "binding": "LOADER" }],
  // Older wrangler: "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Executor"] }].
  "exports": { "Executor": { "type": "durable-object", "storage": "sqlite" } }
}
```

```js
// src/executor.js, illustrative
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { defineExecutor } from "@restact/runner/workerd/executor";
import * as js from "@restact/runner/workerd/js-child";
import * as wr from "@restact/runner/workerd/wr-child"; // omit with cc to run JS verbs only
import * as cc from "@restact/runner/workerd/cc-child";

export const Executor = defineExecutor({ DurableObject, RpcTarget, bundles: { js, wr, cc } });
export default { fetch: () => new Response(null, { status: 404 }) };
```

The executor script holds the loader and nothing else: give it no route, no variable, no secret and no other binding.
Its Durable Objects are reachable only through the front's binding. The bundles reach it through the host's bundler,
which resolves the subpaths through the export map. Each Durable Object checks a kind's bundle against the package's
integrity map before that kind's first use, and keeps the verdict: the kind of the call that opens a tree at admit, and
any other kind before its first frame. A damaged bundle refuses only its own kind, so with a damaged compiler bundle
`js` calls still run and the first compile reports it.

Front Worker:

```jsonc
// wrangler.jsonc, illustrative
{
  "name": "restact-front",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-01",
  "durable_objects": {
    "bindings": [
      { "name": "EXECUTOR", "class_name": "Executor", "script_name": "restact-executor" },
      { "name": "BUDGET", "class_name": "Budget" }
    ]
  },
  // Older wrangler: "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Budget"] }].
  "exports": { "Budget": { "type": "durable-object", "storage": "sqlite" } },
  "d1_databases": [{ "binding": "DB", "database_name": "restact", "database_id": "..." }]
}
```

```ts
// src/worker.ts, illustrative: the Hono README's D1 example with the driver as its runner
import { DurableObject, RpcTarget, waitUntil } from "cloudflare:workers";
import { createWorkerdDriver, defineBudget } from "@restact/runner/workerd";
// ... Hono, createCore, restact, d1Store as in packages/hono/README.md

// The daily child-time counter; wrangler finds the class by this export.
export const Budget = defineBudget({ DurableObject });
app.all("/restact/*", (c) => {
  handler ??= restact(
    createCore({
      basePath: "/restact",
      // Built inside a handler: createWorkerdDriver throws at module scope, where the clock stands still.
      runner: createWorkerdDriver({
        executor: c.env.EXECUTOR,
        RpcTarget,
        waitUntil,
        externallyContained: true,
        tenantKey: c.env.RESTACT_TENANT_KEY, // a Workers secret of at least 32 bytes
        budget: { childSecondsPerDay: 86_400, namespace: c.env.BUDGET }, // see the sizing rule below
      }),
      // objects, verbs, artifacts, principal, etagKey as in the Hono README
    }),
  );
  return handler(c);
});
```

On hosted Cloudflare, where the clock stands still during synchronous work, the driver reports `preempts: true` with no
`preemptsReason`, provided you state containment (`externallyContained` or `uncontained`). `createCore` then takes
untrusted verbs and advertises composition. Where the clock advances (local workerd, `wrangler dev`, self-hosted
workerd) the driver reports `preempts: false` with the reason, and `createCore` refuses it unless
`trustedVerbs: true`, which asserts that every verb the store can return is your own. For untrusted verbs on
self-hosted workerd, use the [external executor](#self-hosted-workerd).

`tenantKey` is a string or `Uint8Array` of at least 32 bytes, required with `externallyContained: true` and optional
with `uncontained: true`. Keep it in a Workers secret, one key per deployment. The front names a tenant's slots by an
HMAC of the tenant under this key, so a slot's Durable Object name reveals nothing of the caller, and two deployments
with different keys never share a slot object. Changing the key moves every tenant to new objects: the old objects keep
nothing a new call reads, and the first calls after a rotation start cold. Without `tenantKey` (`uncontained` only)
slots are named `tenant:level:index`.

A call carries a tree, `{ token, tenant?, nested? }`, which names the call's root and the caller it runs as;
`@restact/core` passes one on every driver call. The front requires it on `invoke` and `wasmVerbs.invoke`, and answers
`host-error` with nothing admitted when it is missing. A tenant is
`anon` or 16 to 64 lowercase hex characters, and a call with no tenant runs in the anonymous bucket.

A composed call
carries its root's token with `nested: true` and runs on the root's session, and a nested call with a different tenant
is `host-error`. A nested call whose token names no live tree answers `unavailable` with nothing run, so a call that
outlives its root cannot start a new tree
([#420](https://github.com/restact/restact-js/issues/420)). A frame that settles ends every later unsettled frame of its
tree before its outcome is delivered (a sent one ends `timeout`, one not yet sent `unavailable` with nothing run), a nested
call is refused the same way while a settled frame's compose import still runs, and a nested frame answers only once its
own compose import has returned ([ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md), section 3). A root call whose token names a live tree is `host-error`.

`validate` and `wasmVerbs.compile` with an identified tree run in that tenant's own slots, so a busy deployer queues
only behind itself, and without one in the anonymous bucket. A deploy with a tree uses its own `d`-marked slots
(`tenant:level:dindex`), never the tenant's invoke slots; a deploy without a tree shares the anonymous invoke slots.

On hosted Cloudflare, where the clock is frozen, the anonymous bucket stays at the first isolate level. Where the clock
advances (local workerd, `wrangler dev`) every tenant runs at the second level, so a local process serves them; the driver
reports `preempts: false` there, so `createCore` needs `trustedVerbs: true`. On a frozen clock
`freshIsolatePerCall: true` also puts identified tenants at the first level, whose retire hook calls `abortIsolate`; on an
advancing clock the option leaves them at the second.

The front and the executor script deploy separately: upgrade and deploy both from one `@restact/runner` version.
Between the two deploys of an upgrade that changes the wire version, admits answer `unavailable` (503, nothing ran)
with a `start-failed` event classified `wire-mismatch`.

An executor slot whose children end by rejecting (a CPU end, a memory end or a child that threw) four times in 60 s
backs off for 1 s, then 2, 4, 8, 16 and 30 s on later trips; the ladder resets after a quiet minute. The slot refuses
new work `unavailable` (nothing ran) and the front tries the tenant's other slots, emitting a `start-failed` event
classified `kill-rate` for each slot it skips. When every slot is backing off, the call answers `unavailable` and no
call waits. The constants are fixed. One tenant's kills back off only that tenant's slots. See
[ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md).

Set `budget` to an object with `childSecondsPerDay` and `namespace`, or to `false` to run without any child-time
caps. The deployment figure covers all callers together. You can also set either or both of these limits inside
`budget`. Each omitted limit leaves those callers subject only to the deployment figure.

| Option                        | Who shares the daily allowance                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `childSecondsPerTenantPerDay` | Each identified tenant gets this much time, shared across that tenant's slots, invokes and deploys.     |
| `anonymousChildSecondsPerDay` | All anonymous callers together, including verified webhooks, `anon` and calls without a tenant or tree. |

For example, to allow 86,400 seconds in all, up to 3,600 for each identified tenant and 900 for anonymous traffic
in total, pass this example as `budget`. Choose the figures for your own deployment.

```ts
const budget = {
  namespace: c.env.BUDGET,
  childSecondsPerDay: 86_400,
  childSecondsPerTenantPerDay: 3_600,
  anonymousChildSecondsPerDay: 900,
};
```

All figures are positive whole seconds up to 2,147,483,647. Choose limits large enough to reserve a frame,
including the 13 seconds a deploy needs. A tenant cap reserves no share for other callers. Several tenants can
still exhaust the deployment figure.

Use the same settings and `Budget` namespace on all fronts. The namespace needs `idFromName` and `get`.
The driver contacts it on demand. The deployment counter stays at `restact-budget`. Each enabled quota uses
another object of the same class, one per identified tenant or one for the anonymous bucket. Rotating `tenantKey`
moves identified tenants to new quota counters. The shared anonymous and deployment counters stay in place.
All counters use milliseconds and roll at 00:00 UTC.

Before admission the front requests a reservation for the call's time limit plus 3 s, or 13 s for `validate` and
`compile`. At dispatch it reduces the reservation to the time left (`cpuMs`) plus 3 s.
When the front's isolate holds too little, it leases more from the `BUDGET` object
(one lease in flight, bounded at 5 s) and spends from that local balance; the object counts each grant before it
answers. A frame that was sent is charged its wall time from the send to the executor's answer, at most the reservation
and at least 1 ms. A frame that was sent and never answered, because its `run` rejected or the request ended first, is
charged the whole reservation. A frame never sent is charged nothing. Wall time includes queueing and cold loads after
the send and time suspended in imports. It excludes the wait for admission and a budget lease before the send.
A composed frame counts on top of its suspended ancestors. See [Estimating hosted costs](#estimating-hosted-costs).

The front checks a configured quota before reserving deployment time and charges both for the same frame.
When a tenant or anonymous allowance cannot cover a reservation, the core answers 429 `quota`. A spent deployment
budget or a failed check of either object gives 503 `unavailable`. A root invoke refused before dispatch carries
`Retry-After` between 1 and 30 s. Another isolate may return unused time, so for each counter the front remembers
the reported remainder for 60 s or until 00:00 UTC, whichever comes first. During that time
it refuses calls whose shortfall exceeds that remainder. Smaller shortfalls can still get a lease. Afterwards the
next call that needs a lease asks again. An unreachable object has a separate backoff of 1 s doubling to 30 s.

The front fails closed. Frames its balance covers still run, the rest are refused, and no trusted or untrusted
call is exempt. `budget: false` is the named opt-out. Operators see `start-failed` events classified
`quota-spent`, `budget-spent`, `budget-unreachable` or `budget-wire-mismatch`, and `backoff-entered` and `backoff-left`
events for the deployment classified `budget-spent`, `budget-unreachable`, `day-rolled` or `period-ended`. Deploy the front script whole,
from one `@restact/runner` version.

Sizing. Apply this rule to each enabled cap. Each isolate the platform evicts strands its last balance, about one
call's limit plus 3 s plus one lease unit
(a thousandth of the figure, held between 10 s and 300 s). Count the evictions in a day and add
`evictions x (longest call limit + 3 s + unit)` to the expected spend. Add the slots too: a tenant that keeps its
slots computing all day spends one day per slot, 2 x 86,400 child-seconds for an identified tenant and 4 x 86,400 for
the anonymous bucket by default. Without a separate cap, a figure below that lets one tenant or the anonymous bucket trip the
breaker for every tenant until 00:00 UTC. The example figure of 86,400 s is one child-second per second for a day, which a busy deployment can exceed. See [ADR 0026](../../docs/decisions/0026-dynamic-workers-executor.md).

`waitUntil` is required: pass the function that `cloudflare:workers` exports, not a method of one request's context. Several
requests for a verb with no stored artifact share one compile, and workerd drops the work of a request that has ended. The
driver keeps the request that started the compile alive with `waitUntil` until the compile and the writes that store its
artifact have settled, for at most 30 s from the start of the compile, so the other requests get their answer when the
first one times out. The driver also holds each budget lease and refund for up to 5 seconds so that other requests
can use the result after the first request ends. The driver never passes a verb call to `waitUntil`.

A deploy smoke that admits once against the bound executor, and
`driver.verify()`, are planned ([#449](https://github.com/restact/restact-js/issues/449)). One admit checks one kind's
bundle.

What refuses a wrong setup:

| Mistake                                                                                                          | What happens                                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `defineExecutor` without the bases, or a bad `bundles` map                                                       | `TypeError` at the executor's module scope; the deploy fails to start                    |
| A variable, secret or other binding on the executor                                                              | the constructor throws; the front answers `unavailable` with a `start-failed` event      |
| A bundle that is not this version's                                                                              | calls that need that kind answer `unavailable`; a `start-failed` event                   |
| Front and executor from different wire versions                                                                  | `unavailable` with `wire-mismatch` and the fix text                                      |
| Neither or both containment statements, or no `budget`                                                           | `TypeError` from `createWorkerdDriver`                                                   |
| No `waitUntil`, one that is not a function, or one that throws, as an unbound `ctx.waitUntil` does               | `TypeError` from `createWorkerdDriver` naming `waitUntil`                                |
| `budget` without `namespace`, or a figure that is not a positive integer                                         | `TypeError` from `createWorkerdDriver` naming `budget.namespace` or the invalid cap name |
| The `BUDGET` object unreachable or out of version                                                                | `unavailable` (503, nothing ran) with `Retry-After`; a `start-failed` event              |
| `externallyContained` without a `tenantKey` of 32 bytes                                                          | `TypeError` from `createWorkerdDriver` naming `tenantKey`                                |
| `createWorkerdDriver` as an isolate's first build at module scope, a lazily imported module's top level included | `TypeError` from `createWorkerdDriver`                                                   |
| `createCore` without `trustedVerbs: true` where the clock advances                                               | `TypeError` from `createCore` ([ADR 0019](../../docs/decisions/0019-trusted-verbs.md))   |

### Estimating hosted costs

`childSecondsPerDay` limits the child time the front counts per UTC day. It cannot cap your Cloudflare bill.
A child can run beyond its reservation without adding to the count. The executor's calls to retire an isolate and
check that it ended have no separate reservation. Even a refusal before dispatch can involve the front Worker
and Durable Objects. Waiting for I/O after dispatch uses child time without using child CPU.

Suppose you serve 10,000 requests a day. Each root frame takes 80 ms from send to answer, including a nested call
whose own frame takes 20 ms. If both answer within their reservations, allow
`10,000 × (80 + 20) / 1,000 = 1,000` child-seconds a day for those frames. Add deploys, unanswered runs and the
balances lost to eviction as described above. Leave room for simultaneous reservations. Even a fast call with a
2 s limit needs 5 s available up front.

Estimate the bill separately. Sample a representative day, including cold starts, timeouts and busy periods.
Check these figures in your account and project each over the billing period.

- For [Workers](https://developers.cloudflare.com/workers/platform/pricing/), count requests and CPU milliseconds
  for the front and the children together. Each RPC on a Dynamic Worker stub adds a request. Count `retire` and
  any probes as well as `run` for all deploys (`validate` and `compile`), all anonymous invocations and invocations
  by identified tenants with `freshIsolatePerCall: true`. Child CPU includes startup and execution. Use measured
  CPU, since a child can keep running after the front answers `timeout`
  ([hosted measurements](../../docs/decisions/0026-dynamic-workers-executor.md#cost)). If the front and children
  together average 12 ms of CPU per request to the front, the example uses `10,000 × 12 × 30 = 3,600,000` CPU ms
  over 30 days.
- For [Dynamic Worker creations](https://developers.cloudflare.com/dynamic-workers/pricing/), count each distinct
  Worker ID and code pair once per day. The executor reuses IDs by child kind, build, tenant slot and index.
  More active tenants, overlapping frames or a new build can increase the count. At 40 distinct pairs each day,
  allow `40 × 30 = 1,200` creations over those same 30 days. Check the total in Workers & Pages → Overview.
- For [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), count requests and
  duration in GB-seconds for the executor slots and every budget object your configuration uses. Concurrent
  requests on one object share duration. Include SQLite rows read and written and stored data for each ledger.
- Add [D1](https://developers.cloudflare.com/d1/platform/pricing/) usage if you use the example store, and
  [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#pricing) ingestion
  and storage if enabled.

Apply your plan's rates and rounding to usage above the allowances left after other applications, then add the
subscription fee. The [Workers spending limit](https://developers.cloudflare.com/workers/platform/spend-management/)
covers requests and CPU. The separate
[Durable Objects limit](https://developers.cloudflare.com/durable-objects/platform/spend-management/) covers
requests, duration and storage operations but excludes stored data. Neither page lists Dynamic Worker creations,
D1 or logs among the charges covered. Both limits can interrupt other applications on the account, and neither
guarantees a maximum bill.

## Self-hosted workerd

The [external executor](../../docs/external-executor.md) runs a Worker's verbs in a process pool on the same Linux
machine. Its guide has a whole app, the host setup and what each refusal means
([ADR 0042](../../docs/decisions/0042-external-executor.md)).

The server is `startExecutorServer(options)` from `@restact/runner/process/server`. It runs on Node on Linux only:
on Bun or Deno it rejects with `ProcessPoolRefusedError`, code `not-node`, which no option clears. It needs
`ws` `^8.23.4`, an optional peer dependency, and returns a promise.

| Option              | Default                          | Rule                                                                                                                                                                                   |
| ------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `socketPath`        | none                             | Set exactly one of `socketPath` and `loopback`. An absolute path of at most 107 bytes. An abstract name is refused.                                                                    |
| `loopback`          | none                             | `{ host, port }`: `host` is `"127.0.0.1"` or `"::1"`, `port` an integer from 0 to 65,535. Needs `trustedLocalUsers: true`. For development only.                                       |
| `trustedLocalUsers` | `false`                          | A boolean. States that every local user is trusted with the executor. `true` without `loopback` is refused.                                                                            |
| `pool`              | `{}`                             | The [options of `createProcessPool`](../../docs/process-executor.md), without `onLog` and `onEvent`: log lines go to the front, and the server’s `onEvent` receives the pool’s events. |
| `maxConnections`    | `maxProcesses` + `maxQueue` + 64 | An integer, at most 4,096 and at least `maxProcesses` + `maxQueue`. Set it when the default would pass 4,096.                                                                          |
| `maxBufferedBytes`  | 268,435,456                      | An integer from 16,777,216 to `Number.MAX_SAFE_INTEGER`.                                                                                                                               |
| `onEvent`           | prints with `console.warn`       | A function. Receives the pool’s events and the server’s own.                                                                                                                           |

The front is `createExternalDriver(options)` from `@restact/runner/workerd/external`, the driver that runs in the
Worker.

| Option              | Default                    | Rule                                                                                                                                                                                    |
| ------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binding`           | none                       | Set exactly one of `binding` and `url`. A service binding: an object whose `fetch` is a function.                                                                                       |
| `url`               | none                       | `http://127.0.0.1:<port>` or `http://[::1]:<port>`, port 1 to 65,535, with no path but `/`, and no query, fragment or user info. Needs `trustedLocalUsers: true`. For development only. |
| `trustedLocalUsers` | `false`                    | A boolean. Accepts a server that listens on loopback. Required with `url`.                                                                                                              |
| `uncontained`       | `false`                    | A boolean. Accepts a server that reports it runs uncontained. Leave it `false` for code you do not trust.                                                                               |
| `tenantKey`         | none                       | Required. A string or `Uint8Array` of at least 32 bytes, kept in a secret binding. Every front that reaches one server has the same one.                                                |
| `waitUntil`         | none                       | Required. Pass `waitUntil` from `cloudflare:workers` to hold a shared compile and its writes for up to 30 seconds from compile start.                                                   |
| `onEvent`           | prints with `console.warn` | A function. Receives the front’s events. `answer-too-large` says that an import’s answer was over a [limit](../../docs/external-executor.md#limits).                                    |

The guest limits are the server's `pool` options. The front refuses `maxTicks`, `wasmMaxMemoryBytes`,
`externallyContained`, `budget` and `slots`.

## Limits and memory

- Source 256 KiB, input 12 MiB, both checked before framing.
- The QuickJS heap is capped at 24 MiB, typed-array data included, and a call can lower it with `heapBytes`.
  A refused allocation ends the call as `memory-limit` ("script heap limit exceeded"), minted
  ([restact/restactd#1239](https://github.com/restact/restactd/issues/1239)). A stack overflow ends it as `memory-limit`
  too, and the message names the stack that tripped: "script stack limit exceeded" for the runner's own limit, which
  guest recursion reaches on every driver (restactd#1812), and "call stack exhausted" when the host engine's stack
  trips first, as it does in process for a source nested past the parser's stack. Neither is a catchable exception: a
  verb's `try`/`catch` does not run. The runner's linear memory declares a 160 MiB maximum, 2560 pages
  ([#1238](https://github.com/restact/restactd/issues/1238)).
- Queued promise jobs run inside the call, under the same tick cap and deadline: an async `invoke` or `handle` answers
  its resolved value, and a rejection ends the call as the same throw would, by the errors table (an ordinary `Error` is `script-error`). See [authoring verbs](../../docs/authoring-verbs.md#the-entry-point).
- Every call gets a fresh instance; nothing carries over between calls.
- Pool memory: one added worker (instance plus spare) costs about 12 to 14 MiB of RSS, measured once by hand on
  Node 22, arm64 macOS. Peak is `maxWorkers` times the 24 MiB heap plus that overhead.
  Up to `size` idle workers stay up, about 48 to 56 MiB at the default 4. Workers above `size` that a deep tree started
  stay up for 30 s of idleness: at most 5 at the defaults, about 60 to 70 MiB. A composition tree holds at
  most 8 frames, so 8 workers (7 blocked, 1 running); `maxWorkers` defaults to 9, which is one deepest tree plus one
  spare. Size it at about 8 per concurrent tree, or trees starve one another into `504` and `503`.
- Under steady load a worker also holds garbage that V8 has not collected yet. On Node, with more than 1 GiB of memory, the
  pool caps each worker's young generation (`maxYoungGenerationSizeMb: 16`); at 1 GiB or less V8's own default stays, which
  can be lower. With the cap, 8 workers held about 600 to 760 MB in total after 10,000 small calls on Node 22
  and 24, measured on one x86-64 Linux machine ([ADR 0003](../../docs/decisions/0003-drivers-and-bounds.md)).
- On the pool, a `deadlineMs` over about 24.8 days ends at the timer clamp.

## Provenance

The package ships restactd's `js_runner.wasm` from restactd commit `a05aa521ba71d8e00f79fd38694896edbdbb0ea6`
([release run 52812646947](https://github.com/restact/restactd/actions/runs/52812646947)), sha256
`f9825fc335db96870286eb54ff9433d80ef55c925cb9998dbd245405ddf0d6b0`. The bytes came from the
[`v0.1.0-rc.4` release](https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4), asset
`restactd-runners-v0.1.0-rc.4.tar.gz`.
`vendor/js_runner.json` records the pin. The build refuses to transpile bytes that do not match it, and the loader
checks each core module's hash before compiling. The licence texts of the third-party code compiled into the runners are
in `vendor/THIRD-PARTY-LICENSES.txt`, from the same archive. See [ADR 0002](../../docs/decisions/0002-runner-provenance.md).

When changing the JS pin, check the counter layout in the generated `js_runner.core.wasm`
before updating `METERED_HASH` in [the loader](src/load.ts). Follow the interrupt handler
`poll_tick` from its monotonic clock call to its saturating increment and comparison with the
cap. Check the address, field order and widths of `PollState` and run
[`computeUnits.test.ts`](test/computeUnits.test.ts) against the new build. An unknown hash
disables the measurement. Counting clock calls would include guest calls to `performance.now()`.

## Status

Install with `npm install @restact/runner`. During `0.x`, a minor release can change the API
([version rule](../../CONTRIBUTING.md#version-rule)). For the design, see [runner provenance](../../docs/decisions/0002-runner-provenance.md)
and [drivers and bounds](../../docs/decisions/0003-drivers-and-bounds.md).
