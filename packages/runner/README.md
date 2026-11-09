# @restact/runner

Runs REST:ACT verbs in the pinned `js_runner.wasm`. See `docs/decisions/0003-drivers-and-bounds.md`.

- `@restact/runner`: `createRunner` (in process, runtime-neutral). Its default source fetches `gen/`, which
  Node's `fetch` cannot do for `file:` URLs; on Node import from `@restact/runner/node` instead.
- `@restact/runner/node`:
  - `createRunner(opts?)`: the same, with an fs-backed default source.
  - `createPool(opts?)`: a worker-thread pool with the same `{validate, invoke, close}` outcomes. Options:
    `size` (warm workers, default 2; workers blocked in a nested call do not count), `maxWorkers` (default 9,
    never below `size`), `maxQueue` (default 64), `onLog`, `wasm`. Imports may be async and run on the main
    thread. The deadline is wall-clock: the worker is terminated and replaced, outcome `timeout`. Workers
    start on the first call, not at `createPool`. A call that finds no free worker queues; with `maxQueue` already
    waiting it resolves `unavailable`.
    `validate` on the pool is limited to 10 s. `close()` refuses later calls, lets in-flight
    calls finish or hit their own deadlines (a long deadline delays shutdown), then terminates the workers. Each added worker costs about 12-14 MiB RSS.
