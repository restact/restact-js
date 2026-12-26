# Wasm test components

[Documentation](../../../../../docs/README.md) · [Wasm verbs](../../../README.md#wasm-verbs)

The runner tests use these small WebAssembly components. After [setting up the checkout](../../../../../CONTRIBUTING.md#set-up),
run `node build.ts` in this directory to rebuild them in place. The [build script](build.ts)
runs `jco parse`, `jco embed` and `jco new` on the sources in `src/`.
The [fixture test](../../wasm-fixtures.test.ts) compares each committed file with a fresh build.

`wit/rest-act.wit` holds the `rest-act:plugin@0.1.0` interfaces, copied from restactd's frozen `wit/`. Each
fixture's world is `src/<world>.wit`. `wit/deps/` holds `wasi:random@0.2.12` and a stand-in
`wasi:sockets/tcp@0.2.12` (one function, enough for the runner to see the import name).

The `wit/rest-act.wit` copy also carries `object.set-subject` and `object.set-subject-at` (the `subject-writer` fixture imports them) and `request.api-root` (the `api-root` fixture imports it); the other fixtures' bytes do not change with it.

Every component exports `invoke(payload) -> result<payload, invocation-error>` and imports `rest-act:plugin/types`.

## probe

Imports `host`, `compose` and `wasi:random/random`. The first input byte picks the behaviour, and an empty
input returns an empty payload.

| Byte | Behaviour                                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------- |
| 0    | Return the rest of the input. Any byte not listed here does the same.                                            |
| 1    | Loop forever.                                                                                                    |
| 2    | Grow memory one page at a time until the host refuses, then return an empty payload.                             |
| 3    | Trap with `unreachable`.                                                                                         |
| 4    | Return `err {code: "cpu-budget", message: "forged"}`, a code only the runner may mint.                           |
| 5    | Call `compose.invoke`. Byte 1 is the verb length, then the verb, then the input. Return its result or its error. |
| 6    | Call `host.log` at info with the rest of the input, return an empty payload.                                     |
| 7    | Return 16 bytes from `wasi:random/random`.                                                                       |
| 8    | Add one to a global counter and return it as four little-endian bytes. A fresh instance returns 1.               |
| 9    | restactd's D12 growth: to 7 pages, `memory.size + 1` until refused, then +1. Returns `memory.size` (u32 LE).     |
| 10   | #44's growth: to 127 pages, then a page at a time until refused. Return `memory.size` (u32 LE).                  |
| 11   | The growth of 9, then return the rest of the input.                                                              |

The probe's allocator traps with `unreachable` when a grow is refused, so a result larger than the memory cap allows is
`memory-limit`.

## objects

Imports `object`. Calls `get` with the whole input as the property name and returns the value's text, or an
empty payload when the property is absent.

## subject-writer

Imports `object` and calls `set-subject` or `set-subject-at`, the functions of the `object-set-subject` token. The first input byte picks the call and the rest is the name: byte 0 is `set-subject(name)`, byte 1 is `set-subject-at("/x/y", name)`. An `ok` returns `ok`; an `err` is returned as it came. The core refuses it at deploy unless `object-set-subject` is advertised.

## byte-writer

Imports `object` and calls `set-bytes` with N MiB of zeros, N the first input byte. An `ok` returns the input; an `err` is returned as it came.

## bytes

Like `objects`, and also imports `object.get-bytes`, a method restact-js does not implement. VALIDATE accepts it; the core refuses it at deploy (H15, `403`).

## identity

Imports `identity`, which the runner accepts and the core refuses. Calls `subject` and returns it, or an empty
payload for an anonymous caller. The world is `identity-reader` because `identity` is already an interface name.

## sockets

Imports `wasi:sockets/tcp`. The runner refuses it before compiling.

## http

Imports `request`. VALIDATE accepts it (the envelope lists `request#method`); the core refuses it at deploy unless the write declares `http` (H16), and a mode 0x01 RUN of it is `internal`. Calls `method` and returns it.

## api-root

Imports `request`. Calls `api-root` and returns it. It needs a mode 0x03 RUN.

## http-handler

Imports `request` and `response`. The first input byte picks the behaviour. It needs a mode 0x03 RUN.

| Byte | Behaviour                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------- |
| 0    | Return `request.method()`.                                                                                              |
| 1    | `response.set-status(s)`, `s` the u16 LE in bytes 1-2, the error ignored. Return bytes 3 on as the body.                |
| 2    | `response.set-content-type(t)`, `t` = bytes 1 on as UTF-8, the error ignored. Return an empty body.                     |
| 3    | `request.header(n)`, `n` = bytes 1 on. `ok(some v)` returns `v`, `ok(none)` an empty body, `err e` returns `e`.         |
| 4    | `response.set-status(s)` (bytes 1-2). Return `err e` on an error, else an empty body.                                   |
| 5    | `set-status(101)` (refused, ignored), then `set-status(200)`, then return `fine`.                                       |
| 6    | `set-status(101)` (refused, ignored), then trap with `unreachable`.                                                     |
| 7    | Return `err {code: "invalid-verb-response", message: "forged"}` without calling a setter. Any other byte does the same. |

## not-a-component

A core module, not a component. A compile of it is `invalid-component`.
