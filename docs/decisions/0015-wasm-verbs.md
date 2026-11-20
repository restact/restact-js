# 0015. Wasm verbs

Status: Accepted, 2026-11-19, for #27. Rulings A to F (Nathan, 2026-11-15) are under "Rulings"; the 2026-11-16 rulings
(the byte-method gap in section 3, `maxComputeUnits` in section 5) are in the sections they changed.

## Context

The draft requires a server to produce and execute the WebAssembly representation of a verb (§languages), and
`restact-conformance --profile core` deploys `demo.wasm`, `word_count.wasm` and `netizen.wasm` (ADR 0008). The core
answers every `application/wasm` upload `501` today, which kept 15 checks on the expected-red list.

jco runs a component on the host's own engine, with no fuel and no memory cap, and workerd cannot compile wasm from
bytes at run time. restactd therefore ships a trusted pair for hosts like this one (restactd#1262, its ADR-0162,
accepted 2026-11-11 and amended 2026-11-13; the host contract is restactd `docs/reference/wasm-runner.md`, rules H1
to H14):

- `wasm_compiler.wasm`: Wasmtime with Cranelift and Pulley. Frame mode `0x02` (VALIDATE) takes a component, checks
  its size, its compiled-unit count and its imports against restactd's allowlist before compiling, compiles it, and
  returns an envelope: a version byte, the artifact's sha256, the component's import names as declared, the artifact.
- `wasm_runner.wasm`: Wasmtime's runtime and Pulley, no Cranelift. Frame mode `0x01` (RUN) takes a 52-byte header
  (version, expected sha256, fuel, memory bytes) and the artifact. It hashes its own copy of the artifact,
  deserializes it only when the hash equals the header's, and runs `invoke` under the header's fuel and memory cap.
- `wasm-runner.json` (Wasmtime 50.0.1, the engine config, frame versions, limits, the VALIDATE trap mapping) and
  `SHA256SUMS`, which lists the other three files by bare name in C byte order.

Pulley is a Wasmtime Tier 2 feature, which gets no security advisories. ADR-0162 accepts it on the condition that the
host bounds the outer component (H4 to H6): the security boundary is the runner instance, not the inner sandbox.

The 2026-11-11 comment on #27 settled the memory default and ceilings, the component size caps, where VALIDATE runs,
that grants come from the envelope's import list, the vendor layout and the edits to ADR 0005. The three things it
waited on from restactd have landed: `SHA256SUMS` lists bare names and covers `wasm-runner.json`, H6 now names the
builds' declared maximums (1024 MiB for the compiler, 2112 MiB for the runner) as the memory bound a JavaScript host
can rely on, and the calibration is published.

The newest build is restactd prerelease `nightly-20261115`, main at `70d8a5c2100b5f32687f5411a6fa26db15d1aa50`,
release run 43741551545, asset `restactd-runners-v0.0.0-nightly.20261115.tar.gz` (sha256 `bb087391…cbf4e8` in the
release's `checksums.txt`). Its `SHA256SUMS` has sha256
`d66f46a2dbf3a7ee6d902e7e1973022502f6bb8500fef598e3b4ccd4d9546c2c`. Its runner, `0d783b62…2d39a`, is the calibrated
one. Its compiler, `a5d0a175…404333`, is not: the reference at the same commit names `4a08d35c…e42b51` as the
release compiler it measured, and does not say which source that was built from.

Section references are to `draft-byrd-restact-protocol-00.md` at stackumi/restact `ea711356`; `H§` is
`draft-byrd-restact-http-verbs-00.md` at the same commit. A verb, an object value and a request are untrusted. Host
code and the stores are trusted, except that whoever writes the ArtifactStore is never trusted to choose bytes that
run (ADR 0005).

## Decision

### 1. The pinned pair

- `packages/runner/vendor/wasm-runner/` holds restactd's `share/restactd/runners/wasm-runner/` directory unchanged:
  `SHA256SUMS`, `wasm-runner.json`, `wasm_compiler.wasm`, `wasm_runner.wasm`. `vendor/wasm-runner.pin.json`, beside
  it, records the repository, full commit, run URL, release, asset, the asset's sha256, the sha256 of `SHA256SUMS`,
  the retrieval date and an evidence link, as `js_runner.json` does (ADR 0002).
- The pin is the sha256 of `SHA256SUMS` (H2, H9). It fixes the compiler build, the runner build and
  `wasm-runner.json` at once, so a change to any of them is a re-pin. The VerbRecord's `runnerPin` holds this value.
- ADR 0002's rules apply to the pair as they do to `js_runner.wasm`. `scripts/transpile.ts` refuses to run jco
  unless `SHA256SUMS` hashes to the pin and every file it lists hashes to its line. It transpiles both components
  into `gen/` and writes each core module's sha256 and the pin into `gen/integrity.js`. Load checks the core modules
  as ADR 0002 says: by hash with `{bytes}`, by name with `{modules}`. restact-js never rebuilds or patches the pair.
- The constants the code takes from `wasm-runner.json` (frame and envelope versions, the 52-byte header, the fuel
  and memory ranges, the `validate_trap` markers and texts) are written in the source, and a test compares them with
  the vendored file, so a re-pin that changes one fails until the code follows.
- The tarball ships `gen/` and the pin file, not the vendored wasm, as for `js_runner.wasm`.

### 2. The driver seam

Both drivers gain one optional member. A sketch, illustrative and not the implementation:

```ts
type WasmVerbs = {
  readonly pin: string; // sha256 of the pair's SHA256SUMS
  readonly maxComponentBytes: number; // refused before VALIDATE
  readonly maxMemoryBytes: number; // the ceiling a verb's memory is clamped to
  compile(
    component: Uint8Array,
    opts: { recompile: boolean; deadlineMs?: number },
  ): Promise<Outcome<Envelope>>;
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: CallOptions & { expectedSha256: string; fuel: bigint; memoryBytes: number },
  ): Promise<Outcome<Uint8Array>>;
};
type Envelope = { artifactSha256: string; imports: string[]; artifact: Uint8Array };
```

- The core's structural `Runner` type gains `wasmVerbs?`. A runner without it keeps `application/wasm` at `501`.
- In process (`createRunner`): `maxComponentBytes` 1 MiB, `maxMemoryBytes` 32 MiB. On the pool (`createPool`):
  2 MiB and 512 MiB (ruling D).
- Every VALIDATE gets a fresh compiler instance and every RUN a fresh runner instance (H4). There is no spare
  instance and no `invokeSync` for wasm: in-process composition is not advertised (ADR 0007, ADR 0010), so no
  synchronous child can reach a wasm verb.
- The compiler build is compiled and instantiated only on the first `compile`, so a host that never deploys a
  component never loads its 6.2 MiB. On the pool the main thread compiles each build's core modules once and posts
  them to the worker with the job.
- The WASI stubs add `wasi:random/random` and `wasi:random/insecure`, which only the runner build imports. Each call
  over 64 KiB traps: the runner caps the verb's own calls there, so a larger call comes from an escaped verb.
- `compile` captures the compiler instance's `wasi:cli/stderr`, the first 4 KiB, and never fails a write (H14).
- The frame encoders are the wasm ones: a VALIDATE frame carries the component and no input; a RUN frame carries the
  header, the artifact and the input. The driver refuses a header value outside `wasm-runner.json`'s ranges, or an
  expected hash that is not 64 lowercase hex digits, as `host-error` before it builds a frame. The envelope decoder
  is strict: a wrong version, a count or a name that runs past the buffer, a name that is not UTF-8, or an empty
  artifact is `internal`.

### 3. Deploy

`POST /v1/modules` and `PUT …:verb/code` with `Content-Type: application/wasm`, on a core whose runner has
`wasmVerbs` and that has an ArtifactStore. Without either, the answer stays `501` (`unsupported-feature`). In order:

1. Every refusal the core makes today before reading the body (ADR 0005 step 1, ADR 0009), and the anonymous
   caller's `401`. `http=true` with a component is `501` (`unsupported-feature`) naming `http`: the runner build
   serves no HTTP frame (see ruling E). `fuel` and `mem_mb` follow section 5.
2. The body, read up to the smaller of `maxObjectBytes` and the driver's `maxComponentBytes`; over it is `413`
   (`payload-too-large`) and nothing is compiled (H12). The UTF-8 check is for scripts only.
3. VALIDATE, on a pool worker under the pool's 10 s validate limit on Node, in the request's isolate on workerd.
   - An envelope continues. `disallowed-import` is `403`, `invalid-component` is `400`, with the runner's message as
     the detail. Any other code is `500` (`internal`).
   - A trap is classified by H14 from the captured stderr: a marker gives `400` (`invalid-component`) with
     restactd's memory text, anything else `500` (`internal`) with "the host could not compile the component".
   - The pool's deadline gives `503` (`unavailable`), as restactd answers a source check that hits its window. A
     platform kill on workerd is the platform's own answer.
4. The core's own import check (§capabilities, H8). An import whose namespace is neither `rest-act:plugin/` nor
   `wasi:` is `403`; the runner has refused it already, so this is a second check, not the first. A
   `rest-act:plugin/` interface outside `types`, `host`, `compose` and `object` is `403` (`disallowed-import`)
   naming it: restact-js does not implement `identity`, `event`, `llm` or `webhook`. `compose` and `object` are
   implemented whether or not their tokens are advertised, which §capabilities lets a server accept.
   Known gap: the envelope lists interfaces, not functions, so the core cannot refuse a component that imports the
   separately tokened object byte methods (`object-binary`, `object-binary-write`). Such a component deploys, and a
   call to one of those methods fails with `unsupported-feature` (Nathan, 2026-11-16). The refusal moves to upload
   once restactd lists imported functions (stackumi/restactd#1502, stackumi/restact-js#154).
5. The registration, as ADR 0005 orders it: one read, the authority decision, the write tied to its version. The
   record holds the component as `code`, `lang: "application/wasm"`, the envelope's hash as `artifactSha256`, the
   driver's `pin` as `runnerPin`, and `declarations.imports`: the component's `rest-act:plugin/` interfaces without
   their versions, sorted and each once. VALIDATE runs before the store read, as restactd validates before its
   authority decision, so a refused component touches no store.
6. After a successful write, the artifact is put in the ArtifactStore under its key (section 4). A failed put does
   not fail the deploy; the first invocation recompiles.

A code replacement replaces `imports`, `artifactSha256` and `runnerPin` with the code, and a replacement by a script
drops all three. A policy write keeps them (ADR 0005's `replaced`). A component that replaces a script drops the
script's `maxMemoryBytes`, which the script's heap capped, so it gets the 32 MiB default. `GET …:verb/code` serves the
component.

### 4. Invoke

Resolution, authority, `requires`, the tree's admission, the input cap and the deadline run as for a script
(ADR 0009, ADR 0010). A record that is `application/wasm` then:

1. Is `501` (`unsupported-feature`) on a core whose runner has no `wasmVerbs`, and `501` when it is an HTTP verb.
   A deploy refuses the same case: a component deployed with `http=true`, or
   by `PUT …:verb/code` over an HTTP verb, is `501` naming `http`, so the core never writes such a record. A store
   written out of band can still hold one, which is why invoke refuses it. A script cannot replace a component whose
   record carries fuel or a memory limit below the heap: that `PUT` is `501` naming `fuel` or `mem_mb`, as a fresh
   script deploy refuses both.
2. Moves to the current pin when `runnerPin` differs from the driver's (section 6).
3. Reads the ArtifactStore under the key `<component sha256>-<runnerPin>`, the component hashed with WebCrypto on
   each invocation (H2). A store failure is `503` (`unavailable`).
4. On a miss, compiles the component with `recompile: true` (H14: every refusal and every trap is `500`). An envelope
   whose hash differs from `artifactSha256` is `500` (`internal`) and runs nothing: determinism is broken
   (ADR 0005). Otherwise the artifact is put back, a failed put ignored, and the run uses it.
5. Builds the header from the record and the driver alone (H11): `artifactSha256` as the expected hash (H3), the
   fuel and the memory of section 5. Nothing from the request or the artifact reaches the header.
6. Supplies the imports through the builders scripts use (`composeImport`, `objectImport`), each only when the
   record's `imports` lists its interface. A withheld grant refuses as it does for a script. Every other interface
   gets the driver's stand-in, which refuses every call (H5).
7. Settles the outcome as today. The driver marks `cpu-budget`, `memory-limit`, `trap` and `internal` from the runner
   minted (H7); the runner turns a verb's forged one into `invalid-input`, which settles as a verb's own `422`. An
   artifact that fails the runner's hash check is `internal`, so `500`.

### 5. Limits

- Memory (§limits, H13). A verb that requests none gets 32 MiB. `mem_mb` is accepted for a component as any
  positive integer and stored in `capabilities.maxMemoryBytes`, clamped to the header's 512 MiB. The run and
  discovery use the smaller of that and the driver's `maxMemoryBytes`, raised to at least 64 KiB and floored to an
  integer, so one record means the same on a pool core and an in-process core that share a store.
- Fuel (§limits, §deployment). `fuel` is accepted for a component as any positive integer, clamped to
  100,000,000,000 (restactd's `RESTACT_MAX_VERB_FUEL`, the header's maximum), and stored as
  `capabilities.maxComputeUnits`. For a script it stays `501` naming `fuel`, since nothing counts a script's compute
  here (see ruling F). The fuel a frame gets:
  - on a driver that preempts (the pool): the stored value, or 100,000,000,000. The deadline ends a long run with
    `504`, as on restactd, whose default is the same ceiling.
  - on one that does not (in process, workerd): the smaller of that and 100,000,000 per second of the verb's own
    wall limit (200,000,000 at the default 2 s). That is about half the lowest rate measured, 1.92e8 per second on
    workerd, so fuel runs out before the wall limit and a loop ends `429` (`cpu-budget`) where the deadline cannot
    fire. The verb's own limit, not the tree's remaining time, keeps the count the same on every run (§limits).
- Discovery shows `maxMemoryBytes` for a wasm verb as the frame gets it on this core. It shows `maxComputeUnits`, as
  the frame gets it, only on a core that does not compose (in process). A core that composes (the Node pool) omits
  it (Nathan, 2026-11-16): composition rule 3 forbids a fresh compute budget per sub-invocation unless the server
  advertises no `maxComputeUnits`, and the runner gives each RUN frame its own fuel. Shared fuel across a tree is
  asked for in [stackumi/restactd#1503](https://github.com/stackumi/restactd/issues/1503). The stored value still
  sets the frame's fuel.
- Size. The component cap comes before VALIDATE (section 3); the input cap is the 12 MiB scripts have.

### 6. Re-pin

A new `@restact/runner` with a new pair changes the pin. Every record keeps its old `runnerPin`, and every key
misses. The record moves on its next invocation (H10; see ruling B):

- The core compiles the stored component with `recompile: true`, under the validate limit for a root and under the
  smaller of that and the tree's remaining time for a composed child. The core passes the remaining time as
  `deadlineMs`; the pool ends the compile at the smaller bound. In process a compile cannot be preempted, so
  `deadlineMs` only refuses a compile that has no time left (`timeout`), and one that starts runs to its end.
- It writes `artifactSha256` and `runnerPin` from the envelope through `put`, conditional on the version it resolved,
  with `replaced`, so owner, policy, code and declarations stay as they were. A lost race is not retried: compiles
  are deterministic, so the winner wrote the same values. Any other failed write is ignored the same way: the run
  uses the envelope's hash and the record re-pins on the next call.
- It puts the artifact and runs with the envelope's hash, which came from the paired compiler (H2, H3).
- On a read-only VerbStore nothing can be written, and the verb answers `500` (`internal`) with a detail that it was
  compiled for another runner, until whoever deploys out of band redeploys it.
- A recompile that the new compiler refuses is `500` (`internal`) on every call, until the verb is redeployed.

### 7. Discovery

- `capabilities.interfaces` for a wasm verb is `declarations.imports`, the imported capability interface ids
  (§discovery). For a script it stays the computed grant (ADR 0010). `entryOf` drops the stored `imports` member
  from the declarations it passes through, as it drops `grants`.
- `service.acceptedSourceLanguages` lists `application/wasm` first while the VerbStore is writable and wasm is
  enabled, as restactd does.

### 8. Cloudflare Workers

Wasm verbs on Workers need the paid plan. These figures are Cloudflare's published limits and the calibration's
workerd column; nothing here was measured on Cloudflare's platform:

- CPU. The free plan allows 10 ms of CPU per request. VALIDATE of a 64 KiB component took 167 ms on workerd, and
  1 MiB 2.26 s; a RUN hashes the artifact at about 7 ms per MiB before the verb starts. The paid plan's default,
  30 s, holds both.
- Size. The free plan's limit is 3 MB compressed, the paid plan's 10 MB. The three builds compress with gzip to
  about 1.6 MiB (compiler), 0.33 MiB (runner) and 0.36 MiB (`js_runner.wasm`), before the generated glue and the
  embedder's code. A Worker that leaves out the compiler's modules answers every wasm deploy `503`.
- Memory. The isolate has 128 MB. The settled 1 MiB cap keeps ordinary components small (20.2 MiB peak at 1 MiB),
  but no size cap bounds a compile: nested `br_table`s reach 148.1 MiB at 25 KiB. Such a deploy kills the isolate,
  and the requests in flight on it fail with it. A verb that grows its memory a page at a time to the 32 MiB default
  peaks near 4 times that inside the runner, over the isolate's limit (#44).
- Store. Durable Object or D1 storage for the VerbStore (ADR 0005). The ArtifactStore may be KV: a stale or missing
  entry costs a recompile, and a planted one never runs. A KV value holds 25 MiB, above any artifact a 1 MiB
  component produces (about 1.7 times its size at the calibration's 10 MiB point).

### 9. Where the changes land

- `@restact/runner`: the vendored pair and its pin, the transpile and load checks, the wasm frames and envelope
  decoder, `wasmVerbs` on both drivers, the random stubs and the stderr capture.
- `@restact/core`: the structural `wasmVerbs`, deploy and `PUT …:verb/code` for components, the run path, the cache,
  the re-pin rewrite, the limits, discovery.
- `@restact/hono`: the conformance harness's fixtures (ruling C) and the expected-red list.
- `@restact/express`: nothing; the adapters stay thin.

## Threat model

- A verb's component. VALIDATE never runs it: it is data to the compiler. A hostile shape can spend the compiler's
  time (the pool's 10 s deadline, the platform's CPU limit on workerd) and its memory (the compiler's declared
  1024 MiB maximum, and on workerd the isolate's 128 MB first, which takes the isolate's other requests with it).
  A RUN executes it under fuel and the header's memory cap in a fresh runner instance, so nothing outlives the
  frame. A verb that escapes Pulley controls that one instance: it can call the outer imports the core supplied for
  this frame, which are only the interfaces its record imports and does not withhold, each run as the caller with the
  core's checks; it can forge a runner code, which costs that call its correct answer and nothing else; it can use
  CPU until the pool's deadline or the platform's limit, and memory up to the runner's declared 2112 MiB maximum or
  the isolate's limit. In process on Node, Deno or Bun nothing ends an escaped verb's loop, which is why untrusted
  wasm verbs belong on the pool or on workerd, as ADR 0003 says for scripts.
- A deployer. Only an authenticated caller reaches VALIDATE, and the component cap comes first. A deployer cannot
  supply an artifact: both deploy interfaces take a component, and the artifact comes only from the paired compiler
  (H1). The core refuses every interface it does not implement, so a component's manifest never claims an authority
  the server does not mediate.
- A caller. The input reaches the verb unchanged. The header comes from the record and the driver only, so a request
  cannot choose the fuel, the memory or the expected hash (H11). A caller who may execute a verb can cause one
  recompile and one record rewrite per verb per re-pin, and the rewrite writes only the hash and the pin.
- An object value reaches a wasm verb only through the object imports of ADR 0013, unchanged, and never reaches the
  compiler or the header.
- Whoever writes the ArtifactStore. The runner hashes its own copy of the bytes against the hash the VerbStore holds,
  so a planted artifact never deserializes. A planted entry costs `500`s on that verb and a large one costs a frame's
  memory and the runner's hash time. The trust sits in the VerbStore, which holds every verb's code and policy.

None of these gives a verb, a value, a deployer or a caller authority beyond the caller's.

## Runtimes

| Runtime         | Driver     | VALIDATE              | RUN bound                            | Component cap | Memory ceiling |
| --------------- | ---------- | --------------------- | ------------------------------------ | ------------- | -------------- |
| Node            | pool       | a worker, 10 s        | the deadline, by `terminate()`; fuel | 2 MiB         | 512 MiB        |
| workerd         | in process | the request's isolate | fuel; the platform's CPU limit       | 1 MiB         | 32 MiB         |
| Node, Deno, Bun | in process | the calling thread    | fuel only; trusted verbs only        | 1 MiB         | 32 MiB         |

Browsers would work as in process; nothing tests them. A Dynamic Workers driver would give workerd a fresh isolate
per frame, so a hostile compile would kill only its own; it is not part of this record.

## Alternatives considered

- Wait for a tagged restactd release: no date (restactd#485), and the 15 wasm checks stay red. See ruling A.
- Hash the artifact in the core before each run frame (ADR 0005 as first written): the runner already hashes its
  own copy on every RUN and is the only check that sits next to the deserialize, and WebCrypto cannot be awaited in
  a synchronous child.
- Compute `artifactSha256` in the core from the artifact bytes: H2 requires the value from the paired compiler's
  VALIDATE, and a host hash adds nothing the envelope does not give.
- Key the cache on `artifactSha256` alone: it saves hashing the component on each invocation, but H2 requires the
  component's hash and the pin in the key, and the 2026-11-11 commitments keep the key's shape.
- A migration at re-pin instead of a rewrite on invoke. See ruling B.
- Treat an ArtifactStore entry that fails the runner's check as a miss and recompile: a planted entry would put the
  compiler on the invocation path at the planter's choosing. The call fails closed instead.
- Grant from discovery's `interfaces` rule for scripts: a component's imports are its manifest (§capabilities), and
  a server that granted less than it imports would only fail at the call.
- Accept `identity`, `event` or `llm` imports and refuse each call: §capabilities requires `403` at upload for an
  interface the server does not implement, and a deployer learns it then rather than at run time.
- A fuel cap from the tree's remaining time: the same verb on the same input would get a different limit on each run.
- One fuel rule on every driver, from the wall limit: on the pool a fast verb would end `429` at a third of the time
  restactd gives it, though the pool's deadline already bounds it.
- No fuel cap in process: a loop in a wasm verb on workerd would run until the platform kills the request, with no
  answer.
- Compile on every invocation, with no cache: about 1.5 ms per KB of Cranelift work per call (ADR-0162), and the
  compiler's 6.2 MiB on every isolate.
- A spare runner instance, as scripts have (ADR 0003): not needed until a bench shows instantiation above ADR 0003's
  pass mark.
- Build the test components with `cargo-component`: a second toolchain. They are WAT, built with jco's own
  `parse`, `embed` and `new`, so no dependency is added.

## Consequences

- The 15 wasm entries left the expected-red list (ADR 0008). Eight checks pass. Seven moved to other causes: four to
  stackumi/restact-js#181 (the pin bump past stackumi/restactd#1446), CORE/RES-05 and OPT/REQUIRES-01 to
  stackumi/restactd#1745, and OPT/LIM-03 to stackumi/restactd#1746.
- The repository carries 7.8 MB more binary in history per re-pin of the pair.
- A wasm deploy costs a compile: 0.18 s at 64 KiB to 4.75 s at the 2 MiB cap on Node, 0.17 s to 2.3 s at 1 MiB on
  workerd. A first invocation after a cache miss or a re-pin costs the same.
- Every RUN hashes the artifact, about 6 to 7 ms per MiB, outside the verb's fuel; the deadline covers it.
- `maxObjectBytes` (default 1 MiB) caps a component as it caps a script, so the pool's 2 MiB cap applies only to a
  core configured with a larger `maxObjectBytes`.
- On the pool a verb's memory ceiling is 512 MiB, and the runner instance can reach under 4 times that, 2112 MiB with
  its own, while it grows. One worker per deepest tree level is blocked at a time (ADR 0003), so a tree of 9 wasm
  frames, or 9 concurrent invocations, can hold about 18.6 GiB at worst, where scripts held 24 MiB of heap each. Any
  deployer can write such a verb. The runner README states it and how `maxWorkers` bounds it (see ruling D).
- On workerd a verb at the 32 MiB default can exceed the isolate while it grows (#44, which sizes the workerd ceiling
  and keeps its own test).
- A component that imports `request` or `response` is refused `403`, so restact-js has no wasm HTTP verbs. A script
  can still be one (ADR 0011).
- ArtifactStore entries for an old pin stay until the host expires them; the interface has no delete.
- The runner README and SECURITY.md state that the inner engine is Pulley, a Wasmtime Tier 2 feature, that the
  boundary is the outer component, and that untrusted wasm verbs belong on the pool or on workerd.

## Rulings

All six as proposed (Nathan, 2026-11-15).

- **A. Pin the nightly or wait for a release.** Ruled: pin `nightly-20261115` now, as ADR 0002 pinned the js
  runner, and ask restactd on #1262 which compiler the published calibration covers, since the shipped one is
  `a5d0a175…` and the reference names `4a08d35c…`. Re-pin at restactd#485. Asked on
  restactd#1262.
- **B. Re-pin.** Ruled: rewrite on the next invocation (section 6).
- **C. Local conformance fixtures.** Ruled: `RESTACTD_DIR` mode also takes `RESTACT_CONFORMANCE_FIXTURES`,
  pointed at the fixtures of the conformance asset CI pins, and `writePlaceholders` goes.
- **D. The Node numbers against the calibration.** The 4 MiB cap compiles in 9.57 s on Node, against the pool's
  10 s validate limit, and the 512 MiB ceiling sets the worst case above. Ruled: a 2 MiB cap on the pool
  (4.75 s), and the 512 MiB ceiling kept with its worst case documented.
- **E. Components that import `request` or `response`.** H§http-guest requires `400` naming `http` for such a
  component deployed without the `http` declaration; the runner refuses it `403` first. Ruled: answer `403`,
  draft a clarification for stackumi/restact that the `400` applies where a server accepts those interfaces in a
  component, and ask restactd for a runner build that serves the HTTP frame. Filed as
  stackumi/restact#153 and stackumi/restactd#1498.
- **F. `fuel` for a script.** §deployment requires `501` from a server that enforces no compute limit it can set per
  verb. Ruled: accept `fuel` for components and keep `501` for scripts, which keeps the rule's purpose (no
  deployer believes a limit applies that does not), and draft a one-line clarification that the rule applies per
  language. Filed as stackumi/restact#154.

## Revisit when

- restactd#485 ships a release: re-pin to it and point the evidence at it.
- restactd re-measures the calibration for the pinned pair, or #44 sizes the workerd ceiling.
- In-process composition is advertised (ADR 0007): a synchronous child would need a `sync` ArtifactStore and an
  `invokeSync` for wasm.
- A Dynamic Workers driver exists: VALIDATE and RUN move out of the request's isolate.
- restactd ships a runner build that serves the HTTP frame.
