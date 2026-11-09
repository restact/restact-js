# @restact/runner

Hosts restactd's `js_runner.wasm` (QuickJS) through jco and runs REST:ACT verbs in it. Private and pre-release; it
is not on npm. Design records: [ADR 0002](../../docs/decisions/0002-runner-provenance.md) (provenance and
integrity) and [ADR 0003](../../docs/decisions/0003-drivers-and-bounds.md) (drivers and bounds).

## Node, in process

On Node import from `@restact/runner/node`. Its `createRunner` reads the runner files from `gen/` over fs.

```ts
import { createRunner } from "@restact/runner/node";

const runner = createRunner();
const verb = `function invoke(input) { return input.toUpperCase(); }`;

console.log(await runner.validate(verb)); // { ok: true, value: undefined }
const out = await runner.invoke(verb, new TextEncoder().encode("hi"), { deadlineMs: 2000 });
if (out.ok)
  console.log(new TextDecoder().decode(out.value)); // HI
else console.log(out.error); // { code, message, minted }
await runner.close();
```

## Node, worker pool

```ts
import { createPool } from "@restact/runner/node";

const pool = createPool({ size: 2 });
const out = await pool.invoke(
  `function invoke(input) { return caller.subject(); }`,
  new Uint8Array(),
  { deadlineMs: 2000, imports: { identity: { subject: async () => "alice" } } },
);
await pool.close();
```

Same `{validate, invoke, close}` and the same outcomes. Imports may be async because they run on the main thread.

## Any runtime

`@restact/runner` has no `node:` imports. Its default source fetches the files in `gen/` next to the module. Pass
bytes or precompiled modules to choose how they load:

```ts
import { createRunner } from "@restact/runner";

// Bytes: each core module is hashed against gen/integrity.js before it is compiled.
const a = createRunner({
  wasm: {
    bytes: async (name) =>
      new Uint8Array(await (await fetch(`https://example.test/gen/${name}`)).arrayBuffer()),
  },
});

// Modules: for workerd, which does not compile wasm from bytes. Keys must be the shipped core module names.
const b = createRunner({ wasm: { modules } }); // Record<string, WebAssembly.Module>
```

Node's `fetch` cannot read `file:` URLs, so the default source fails there; use `@restact/runner/node`.

## API

- `validate(source)`: `Promise<Outcome<void>>`. A syntax error is `syntax-error` with a line and column.
- `invoke(source, input, { deadlineMs, imports? })`: `Promise<Outcome<Uint8Array>>`. `input` must be a
  `Uint8Array`; `deadlineMs` must be a finite number of at least 0. A missing or malformed argument resolves
  `host-error` before the verb runs.
- `close()`: refuses later calls with `unavailable`. On the pool it also lets in-flight calls finish or reach
  their own deadlines, so a long deadline delays shutdown, then terminates the workers.

None of them rejects for a verb's, caller's or import's failure. An `Outcome<T>` is
`{ ok: true, value: T } | { ok: false, error: { code: string, message: string, minted: boolean } }`.

`minted` is `true` when this package or the runner raised the code, or when the verb returned a code and message
that one of your imports handed it during this invocation. It is `false` when the verb made the code up, so a
verb that returns `forbidden` or `quota-exceeded` of its own accord is distinguishable from an import refusal. The
runner turns a verb's forged reserved code (`cpu-budget`, `memory-limit`, `script-runtime`, `script-frame`) into
`invalid-input`. A core that wants to trust a code should act on it only when `minted` is `true`.

`imports` is keyed by WIT interface: `compose`, `event`, `llm`, `identity`, `object`. Each maps the interface's
function names (`identity.subject`, `object.get`, `event.publish`) to your functions. To refuse, throw a plain
`{ code, message }` object; any other throw is `host-error`. Functions you do not supply are refused with
`unsupported-feature`. In process the functions must be synchronous; one that returns a promise gives `host-error`.
`compose.invoke(verb, input, { remainingMs })` also receives the time left on the tree's deadline, and the child
should run under the smaller of its own limit and `remainingMs`.

`createPool` options: `size` (warm workers, default 2; workers blocked in a nested call do not count), `maxWorkers`
(default 9, never below `size`), `maxQueue` (default 64), `onLog`, `wasm`. Workers start on the first call. A call
that finds no free worker queues, and with `maxQueue` already waiting it resolves `unavailable`. `validate` on the
pool is limited to 10 s. `createRunner` takes `wasm` and `onLog`. Each `onLog` entry is
`{ stream: "log" | "stderr", level?, line, truncated }`, capped at 64 lines of 4096 bytes per call; an `onLog`
that throws ends the call `host-error`.

## Error codes

| Code                             | When                                                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`                        | The deadline passed. Pool: the worker was terminated. In process: noticed at an import, a clock read, a log write or on return.         |
| `trap`                           | The wasm instance trapped.                                                                                                              |
| `memory-limit`                   | A stack overflow in the verb or in a callback it recursed into.                                                                         |
| `cpu-budget`                     | The runner's tick cap ran out.                                                                                                          |
| `script-error`, `syntax-error`   | The verb threw or failed to parse. Heap exhaustion is `script-error`.                                                                   |
| `script-runtime`, `script-frame` | The runner's own faults.                                                                                                                |
| `invalid-input`                  | The verb returned a forged reserved code.                                                                                               |
| `unsupported-feature`            | The verb called an import you did not supply.                                                                                           |
| `unavailable`                    | The runner or pool is closed, the pool is at capacity, or the runner could not be built.                                                |
| `host-error`                     | An import or `onLog` failed, a promise came back in process, a worker crashed, bad arguments, or the runner failed its integrity check. |
| `payload-too-large`              | Source over 256 KiB or input over 12 MiB, refused before anything runs.                                                                 |
| any other                        | The verb's own, or one of your imports' refusals; check `minted`.                                                                       |

`payload-too-large` is restactd's code and is not in the draft's error table. Map it or register it before it goes
on the wire.

## Runtime matrix

| Driver          | CPU bound                                                | Memory bound                          | Async imports           | Integrity at load   | Tested in CI   |
| --------------- | -------------------------------------------------------- | ------------------------------------- | ----------------------- | ------------------- | -------------- |
| Node pool       | `terminate()` at the deadline                            | 24 MiB QuickJS heap                   | yes, through the bridge | yes                 | Node 22 and 24 |
| Node in process | tick cap; deadline checked at imports, clocks and return | 24 MiB QuickJS heap                   | no                      | yes                 | Node 22 and 24 |
| Deno            | tick cap                                                 | 24 MiB QuickJS heap                   | no                      | yes                 | no             |
| Bun             | tick cap                                                 | 24 MiB QuickJS heap                   | no                      | yes                 | no             |
| workerd         | tick cap; platform CPU limit ends the request            | 24 MiB heap, inside the isolate limit | no                      | by module name only | no             |
| browser         | tick cap                                                 | 24 MiB QuickJS heap                   | no                      | yes                 | no             |

Only Node is tested; the other rows are what the code is written for ([#11](https://github.com/stackumi/restact-js/issues/11)
tracks smoke tests).

In process, nothing preempts wasm. A verb that calls no import and no clock runs to the runner's tick cap, which
took about 210 s measured. On workerd `performance.now()` and `Date.now()` are frozen during synchronous code, so
the in-process deadline does not fire at all, and the platform's CPU limit ends the request with no `408`. Untrusted
verbs belong on the pool, whose wall-clock deadline preempts a loop and a hung import alike. Across a composition
tree in process the overrun is up to depth + 1 tick caps (ADR 0003).

Deno needs `--allow-env=JCO_DEBUG`: jco's glue reads that variable on every call, and without the permission
every call resolves `host-error`. Keep `JCO_DEBUG` unset in production, since it logs past the `onLog` caps.

## Limits and memory

- Source 256 KiB, input 12 MiB, both checked before framing.
- The QuickJS heap is capped at 24 MiB, typed-array data included. Heap exhaustion comes back as `script-error`,
  not `memory-limit` ([stackumi/restactd#1239](https://github.com/stackumi/restactd/issues/1239)). A stack
  overflow comes back as `memory-limit`. The runner declares no linear-memory maximum, so memory outside the heap
  is bounded only by the size caps ([#1238](https://github.com/stackumi/restactd/issues/1238)).
- Every call gets a fresh instance; nothing carries over between calls.
- Pool memory: one added worker (instance plus spare) costs about 12 to 14 MiB of RSS, measured once by hand on
  Node 22, arm64 macOS. Peak is `maxWorkers` times the 24 MiB heap plus that overhead. A composition tree holds at
  most depth + 1 workers, so `maxWorkers` defaults to 9.
- A `deadlineMs` over about 24.8 days ends at the timer clamp.

## Provenance

The package ships restactd's `js_runner.wasm` from `main` at `58c2d805bbeb16e470cacda174ca5a66a8857b4b` (release
workflow dry run 42523296530), sha256 `927b480d8707e1d98ddaee0be559323c93f1a2ce1fc3ce51e419a937930e7564`. The
evidence, the run's `SHA256SUMS`, is in an
[issue comment](https://github.com/stackumi/restact-js/issues/2#issuecomment-6727675717), since the run's artifact
expires. `vendor/js_runner.json` records the pin. The build refuses to transpile bytes that do not match it, and
the loader checks each core module's hash before compiling. See [ADR 0002](../../docs/decisions/0002-runner-provenance.md).

## Status

Private and pre-release. Not on npm, and the API may change.
