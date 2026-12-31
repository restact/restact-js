# 0015. Wasm verbs

[Decision records](README.md) · [WebAssembly components](../../packages/core/README.md#webassembly-components)

Status: Accepted, 2026-11-19, for #27. Amended 2026-11-20 (Nathan), for #190: the pair from restactd
`nightly-20261120` and its host contract at `3d3c8bea5`. Amended 2026-11-20 (Nathan), for #174 (ruling M): a
component can be an HTTP verb and runs in mode `0x03`. Amended 2026-11-23 (Nathan), for #239: untrusted wasm verbs
belong on the pool only (see "Amendment, 2026-11-23"). Rulings A to F (Nathan, 2026-11-15) and G to L (Nathan,
2026-11-19 and 2026-11-20) are under "Rulings"; the 2026-11-16 ruling on `maxComputeUnits` is in section 5.
Amended 2026-11-24 (Nathan), for #242 (ruling N): a record holds one trusted hash per runner pin. Amended
2026-11-24 (Nathan), for #255: `compile` takes `{ recompile }` only. The pair is that of
restactd `v0.1.0-rc.4` (see "Amendment, 2026-12-26 (#261)"). Amended 2026-12-26, for #689: section 3 step 4.3 and the
list of refused functions (see "Amendment, 2026-12-26 (#689)").

Amended 2026-12-26, for #703: section 3 step 4.3 implements `delete` and `delete-at` (see "Amendment, 2026-12-26 (#703)").

Amended 2026-12-31, for #1112: the pin also records the asset's licence texts (section 1).

Amended by ADR 0025 (2026-11-25): section 3 steps 4.1 and 4.3 refuse at upload an import the host does not grant, and a function outside the read tier; section 4 step 6 builds the bindings from `effectiveGrants`; section 7: a component's `interfaces` are its imports less the kinds not granted or withheld.

Amended by ADR 0022 (2026-11-25): a root's build wait is bounded by the request deadline (section 6).

Amended 2026-12-22, for #783: section 3 steps 4.2 and 5. On a host with `webhooks`, a `POST /act/modules` that sends
neither `http` nor `verify` may keep a stored `http` declaration (ADR 0032 section 4), so its `400` for a `request` or
`response` import is decided as a `PUT …:verb/code`'s is: against the record, after the authority decision. Every other
`POST` is still refused before the store read.

Amended 2026-11-30 by ADR 0028: section 3 steps 4.1 and 4.3, ruling I and the Alternatives treat `identity` and
`set-subject` as implemented while the `identity` option is configured.

## Context

The draft requires a server to produce and execute the WebAssembly representation of a verb (§languages), and
`restact-conformance --profile core` deploys `demo.wasm`, `word_count.wasm` and `netizen.wasm` (ADR 0008). The core
answers every `application/wasm` upload `501` today, which kept 15 checks on the expected-red list.

jco runs a component on the host's own engine, with no fuel and no memory cap, and workerd cannot compile wasm from
bytes at run time. restactd therefore ships a trusted pair for hosts like this one (restactd#1262, its ADR-0162,
accepted 2026-11-11 and amended 2026-11-13; the host contract is restactd `docs/reference/wasm-runner.md` at
`3d3c8bea5`, rules H1 to H19):

- `wasm_compiler.wasm`: Wasmtime with Cranelift and Pulley. Frame mode `0x02` (VALIDATE) takes a component, checks
  its size, its compiled-unit count and its imports against restactd's allowlist before compiling, compiles it, links
  it against the verb world the runtime build serves, and returns an envelope: a version byte (2), the artifact's
  sha256, the component's import names as declared, one `<import name>#<function>` entry for each function an
  imported instance declares, and the artifact. VALIDATE accepts an import of `rest-act:plugin/request` or
  `rest-act:plugin/response` and leaves the `http` declaration to the host (H16).
- `wasm_runner.wasm`: Wasmtime's runtime and Pulley, no Cranelift. Frame mode `0x01` (RUN) takes a 52-byte header
  (version, expected sha256, fuel, memory bytes) and the artifact. It hashes its own copy of the artifact,
  deserializes it only when the hash equals the header's, refuses an artifact that imports `request` or `response`
  (those run only in mode `0x03`, RUN HTTP), and runs `invoke` under the header's fuel and memory cap. Mode `0x03`
  takes the same header and artifact and links `rest-act:plugin/request` and `rest-act:plugin/response` into the verb;
  the runner forwards each of their calls to the host's import of the same name, and the verb's payload is the
  response body. Its world, `restactd:wasm-runner/runner`, imports `host`, `object`, `event`, `llm`, `identity`,
  `request` and `response`, and in place of `compose` its own `restactd:wasm-runner/fuel@0.1.0`. A verb's `compose.invoke` reaches the host as
  `fuel.compose(verb, input, lent)`, which answers the reply and the fuel the frame resumes with, and its
  `compose.invoke-limited` as `fuel.compose-limited(verb, input, limits, lent)`, with the same answer. A RUN that built
  its store ends with `fuel.settle(left)`. A host binds every one of these imports to instantiate the build.
- `wasm-runner.json` (Wasmtime 52.0.1, the engine config, frame versions, the worlds, limits, the VALIDATE trap
  mapping) and `SHA256SUMS`, which lists the other three files by bare name in C byte order.

Pulley is a Wasmtime Tier 2 feature, which gets no security advisories. ADR-0162 accepts it on the condition that the
host bounds the outer component (H4 to H6): the security boundary is the runner instance, not the inner sandbox.

The 2026-11-11 comment on #27 settled the memory default and ceilings, the component size caps, where VALIDATE runs,
that grants come from the envelope's import list, the vendor layout and the edits to ADR 0005. The three things it
waited on from restactd have landed: `SHA256SUMS` lists bare names and covers `wasm-runner.json`, H6 now names the
builds' declared maximums (1024 MiB for the compiler, 2112 MiB for the runner) as the memory bound a JavaScript host
can rely on, and the calibration is published.

The pinned build is restactd release `v0.1.0-rc.4`, commit `a05aa521ba71d8e00f79fd38694896edbdbb0ea6`, release run
52812646947, asset `restactd-runners-v0.1.0-rc.4.tar.gz` (sha256 `c10a3c94…ff6045` in the release's `checksums.txt`).
Its `SHA256SUMS` has sha256 `3641d94415016ae6baea1e0d75738e2fced968379993f7471c7b2a7f853db577` and lists compiler
`c52746bc…adc942` and runner `04954ddc…99a1f`. The contract at that commit names these two sha256s as the pair its
calibration measured, on Wasmtime 52.0.1. The figures in the sections below are from the calibration at `3d3c8bea5`,
which measured the pair of `nightly-20261120` on another machine; the amendment of 2026-12-26 has the new ones.

Section references are to `draft-byrd-restact-protocol-00.md` at restact/restact `ea711356`; `H§` is
`draft-byrd-restact-http-verbs-00.md` at the same commit. At `7459e88` H§http-guest also states the `400` for a code
replacement that would leave such a component under a record without the `http` declaration, which at `ea711356`
follows from H§http-deploy. A verb, an object value and a request are untrusted. Host code and the stores are
trusted, except that whoever writes the ArtifactStore is never trusted to choose bytes that run (ADR 0005).

## Decision

### 1. The pinned pair

- `packages/runner/vendor/wasm-runner/` holds restactd's `share/restactd/runners/wasm-runner/` directory unchanged:
  `SHA256SUMS`, `wasm-runner.json`, `wasm_compiler.wasm`, `wasm_runner.wasm`. `vendor/wasm-runner.pin.json`, beside
  it, records the repository, full commit, run URL, release, asset, the asset's sha256, the file and
  hashes of the asset's licence texts, the sha256 of `SHA256SUMS`, the retrieval date and an evidence link, as
  `js_runner.json` does (ADR 0002).
- The pin is the sha256 of `SHA256SUMS` (H2, H9). It fixes the compiler build, the runner build and
  `wasm-runner.json` at once, so a change to any of them is a re-pin. An `artifactHashes` entry names it as its `pin`.
- ADR 0002's rules apply to the pair as they do to `js_runner.wasm`. `scripts/transpile.ts` refuses to run jco
  unless `SHA256SUMS` hashes to the pin and every file it lists hashes to its line. It transpiles both components
  into `gen/` and writes each core module's sha256 and the pin into `gen/integrity.js`. Load checks the core modules
  as ADR 0002 says: by hash with `{bytes}`, by name with `{modules}`. restact-js never rebuilds or patches the pair.
- The constants the code takes from `wasm-runner.json` (frame and envelope versions, the frame modes `mode_run`,
  `mode_validate` and `mode_http`, the 52-byte header, the fuel and memory ranges, the `validate_trap` markers and
  texts, the runtime build's world and WIT package) are written in the source, and a test compares them with the
  vendored file, so a re-pin that changes one fails until the code follows.
- The tarball ships `gen/` and the pin file, not the vendored wasm, as for `js_runner.wasm`.

### 2. The driver seam

Both drivers gain one optional member. A sketch, illustrative and not the implementation:

```ts
type WasmVerbs = {
  readonly pin: string; // sha256 of the pair's SHA256SUMS
  readonly maxComponentBytes: number; // refused before VALIDATE
  readonly maxMemoryBytes: number; // the ceiling a verb's memory is clamped to
  compile(component: Uint8Array, opts: { recompile: boolean }): Promise<Outcome<Envelope>>;
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: CallOptions & { expectedSha256: string; fuel: bigint; memoryBytes: number },
  ): Promise<Outcome<Uint8Array>>;
};
type Envelope = {
  artifactSha256: string;
  imports: string[]; // as declared, in order
  functions: string[]; // "<import name>#<function>", as declared, in order
  artifact: Uint8Array;
};
```

- The core's structural `VerbRunner` type gains `wasmVerbs?`. A runner without it keeps `application/wasm` at `501`.
- In process (`createRunner`): `maxComponentBytes` 1 MiB, `maxMemoryBytes` 16 MiB (section 5). On the pool
  (`createPool`): 2 MiB and 512 MiB (ruling D).
- Every VALIDATE gets a fresh compiler instance and every RUN a fresh runner instance (H4). There is no spare
  instance and no `invokeSync` for wasm: in-process composition is not advertised (ADR 0007, ADR 0010), so no
  synchronous child can reach a wasm verb.
- The compiler build is compiled and instantiated only on the first `compile`, so a host that never deploys a
  component never loads its 6.2 MiB. On the pool the main thread compiles each build's core modules once and posts
  them to the worker with the job.
- The WASI stubs add `wasi:random/random` and `wasi:random/insecure`, which only the runner build imports. Each call
  over 64 KiB traps: the runner caps the verb's own calls there, so a larger call comes from an escaped verb.
- `compile` captures the compiler instance's `wasi:cli/stderr`, the first 4 KiB, and never fails a write (H14).
- `compile` takes no deadline (section 6). The pool ends a compile at its validate limit; the in-process driver cannot
  interrupt one, and the compile holds the thread until it ends. On the pool a caller may stop waiting on its own
  timer, and the abandoned compile holds its worker until it finishes or reaches the limit.
- Every RUN binds all of the runtime build's imports, whatever the verb imports (H5). `host.log` is the stubs' own.
  `object`, `event`, `llm`, `identity`, `request` and `response` go through the per-call import wiring scripts use,
  so a function the core does not supply is refused `unsupported-feature`. The wiring covers every function the
  runtime build's typings declare, `object.setSubject`, `object.setSubjectAt` and `identity.subjectKind` among them,
  and a test compares the two lists. The core supplies `request` and `response` only to the RUN of an HTTP verb
  whose record imports them, built from that frame's own state (section 4). Mode `0x01` never links them into the
  verb, so in any other RUN nothing reaches the stand-ins.
- `restactd:wasm-runner/fuel` is the driver's own, in restactd's per-frame mode (section 5). `fuel.compose(verb,
  input, lent)` sends the verb's `compose.invoke` through the same wiring, with the tree's remaining time, as a
  script's compose goes, and returns `{ reply, back: lent }`. `reply` takes jco's form of a `result` inside a record,
  `{ tag: "ok", val }` or `{ tag: "err", val }`. A refusal is returned there and recorded as handed, as a thrown
  refusal is for a script. It is never thrown, since a throw from a function with no result type aborts the RUN; a
  recorded host failure or the deadline still aborts it, as for any import. `lent` and `back` are u64, so bigints.
  `fuel.compose-limited(verb, input, limits, lent)` sends the verb's `compose.invoke-limited` through the same wiring,
  to the embedder's optional `compose.invokeLimited`, with `limits` before the time left. The core supplies none,
  because it keeps no compute budget for a whole tree and does not advertise `composition-limits`: `reply` is then the
  refusal `unsupported-feature`, `back` equals `lent`, and no verb runs.
  `fuel.settle(left)` does nothing and is always bound. The binding is typed against jco's typings for the runtime
  build, so a re-pin that changes those imports fails the typecheck until the binding follows (restactd "Version
  policy").
- The frame encoders are the wasm ones: a VALIDATE frame carries the component and no input; a RUN frame carries the
  header, the artifact and the input, in mode `0x03` when the call's `http` is `true` and in mode `0x01` otherwise,
  as a script's frame is chosen (ADR 0011 section 1). The pool posts `http` to its worker with the job. The driver
  refuses a header value outside `wasm-runner.json`'s ranges, or an expected hash that is not 64 lowercase hex
  digits, as `host-error` before it builds a frame. The envelope decoder is strict: a version other than 2, a count, a name or an entry that runs past
  the buffer, a name or an entry that is not UTF-8, an entry with no `#`, or an empty artifact is `internal`. It keeps
  names and entries byte for byte, in order and with duplicates, and `compile` returns a copy of the artifact.

### 3. Deploy

`POST /act/modules` and `PUT …:verb/code` with `Content-Type: application/wasm`, on a core whose runner has
`wasmVerbs` and that has an ArtifactStore. Without either, the answer stays `501` (`unsupported-feature`). In order:

1. Every refusal the core makes today before reading the body (ADR 0005 step 1, ADR 0009), and the anonymous
   caller's `401`. `http`, `request_headers`, `http_produces` and `redirects` follow ADR 0011 section 3 for a
   component as for a script. `fuel` and `mem_mb` follow section 5.
2. The body, read up to the smaller of `maxObjectBytes` and the driver's `maxComponentBytes`; over it is `413`
   (`payload-too-large`) and nothing is compiled (H12). The UTF-8 check is for scripts only.
3. VALIDATE, on a pool worker under the pool's 10 s validate limit on Node, in the request's isolate on workerd.
   - An envelope continues, including one that lists `request` or `response`. `disallowed-import` is `403`,
     `invalid-component` is `400`, with the runner's message as the detail. Any other code is `500` (`internal`).
   - A trap is classified by H14 from the captured stderr: a marker gives `400` (`invalid-component`) with
     restactd's memory text, anything else `500` (`internal`) with "the host could not compile the component".
   - The pool's deadline gives `503` (`unavailable`), as restactd answers a source check that hits its window. A
     platform kill on workerd is the platform's own answer.
4. The core's own checks on the envelope's two lists (§capabilities, H8), in this order. Each names the first entry
   it refuses, as declared, and matches an interface as `<namespace>:<package>/<interface>` with its `@version`
   stripped, so `@0.1.1` and `@0.1.0+x` match as `@0.1.0` does.
   1. An import whose namespace is neither `rest-act:plugin/` nor `wasi:` is `403` (`disallowed-import`); the runner
      has refused it already, so this is a second check, not the first. A `rest-act:plugin/` interface outside
      `types`, `host`, `compose`, `object`, `request`, `response` and, while the `identity` option is configured,
      `identity` is `403` naming it: restact-js does not implement `event`, `llm` or `webhook`
      (ADR 0028 section 7). This check stands where H16 puts the `llm` connector check.
   2. H16 and H§http-guest. An import of `rest-act:plugin/request` or `rest-act:plugin/response` is `403`
      (`disallowed-import`), "module imports forbidden interface '<name>'", on a core that does not advertise
      `verb-http-handler`. On a core that does, it is `400` (`invalid-input`) naming `http`, "the component imports
      <name> but is deployed without the http parameter (http=true)", when the write would leave the component under
      a record without the `http` declaration. A `POST /act/modules` declares it with `http=true`, so a deploy without
      it is refused here. A `PUT …:verb/code` carries no `http` parameter and keeps the stored declaration
      (H§http-deploy), so its `400` is decided against the record it would replace, after the store read and the
      authority decision of step 5: over an HTTP verb the component is accepted, and over any other verb, or at a
      route with no verb, it is refused and nothing is written. On that write step 4.3 runs first, so H15 can
      refuse before this check. The `403` needs no record and stays here on both writes.
   3. H15. Each function entry is split at its last `#`. Entries on `wasi:` interfaces are not checked. Any other
      entry whose function restact-js does not implement is `403` (`disallowed-import`), "module imports forbidden
      method '<entry>'". The implemented functions are `log` and `api-root` on `host`, `invoke` on `compose`, and `path`, `get`,
      `get-at`, `set`, `set-at`, `set-at-if`, `remove`, `remove-at`, `delete`, `delete-at`, `shape` and `shape-at` on `object`,
      `method`, `header`, `query` and `query-all` (see "Amendment, 2026-12-26 (#689)") on
      `request`, `subject`, `subject-kind`, `is-anonymous`, `roles`, `scopes`, `groups` and `claim` on `identity` while
      the `identity` option is configured, and `set-status`, `set-header` and `set-content-type` on `response`; every other
      interface, `types` included, has none. A `request` or `response` method entry counts only when the component
      also imports that interface: H16 judges the import list, and VALIDATE never produces an envelope in which the
      two disagree. At this pin the verb world's `object` also declares `get-bytes`,
      `get-bytes-at` (`object-binary`), `set-bytes`, `set-bytes-at` (`object-binary-write`), `query`
      (`verb-object-query`), and each is refused, as are `invoker` and `actor` on `identity`. `set-subject` and
      `set-subject-at` (`object-set-subject`) are implemented while that token is advertised, which needs the `identity`
      option and the `full` object tier.
      A method a later pair adds is refused until restact-js implements it, since the draft gives every added method
      its own token (§wit-contract). Every entry is checked, so a component that imports the interface twice, under
      two names, is refused for a method either name declares.
      `path`, `set-at-if`, `remove`, `remove-at`, `delete`, `delete-at`, `shape` and `shape-at` are accepted whether or not this core
      advertises their tokens, as `compose` and `object` are, which §capabilities lets a server do.
   4. The grants: the record's `declarations.imports`, as step 5 says.

   A driver answer with no function list, or no artifact hash, is `500` (`internal`), so H15 fails closed.
5. The registration, as ADR 0005 orders it: one read, the authority decision, the write tied to its version. The
   record holds the component as `code`, `lang: "application/wasm"`, `artifactHashes` with one entry (the driver's
   `pin` and the envelope's hash), and `declarations.imports`: the component's `rest-act:plugin/` interfaces without
   their versions, sorted and each once. VALIDATE and step 4 run before the store read, as restactd validates before
   its authority decision, so a refused component touches no store. The one exception is the `400` of step 4.2 on a
   `PUT …:verb/code`, which reads the record the write would replace.
6. After a successful write, the artifact is put in the ArtifactStore under its key (section 4). A failed put does
   not fail the deploy; the first invocation recompiles.

A code replacement replaces `imports` and `artifactHashes` with the code, and a replacement by a script drops both.
A policy write keeps them (ADR 0005's `replaced`). A component that replaces a script drops the
script's `maxMemoryBytes`, which the script's heap capped, so it gets the 32 MiB default. A component that replaces an
HTTP verb's code keeps the verb an HTTP verb, whether or not it imports `request` or `response`. `GET …:verb/code`
serves the component. These two writes are the only ones that set a verb's code or its `http` declaration, so step 4
runs on every one H16 names.

### 4. Invoke

Resolution, authority, `requires`, the tree's admission, the input cap and the deadline run as for a script
(ADR 0009, ADR 0010). A record that is `application/wasm` then:

1. Is `501` (`unsupported-feature`) on a core whose runner has no `wasmVerbs` or no ArtifactStore. A stored HTTP verb on a core that
   does not advertise `verb-http-handler` has already been refused `501` naming the token, before it runs, on every
   entry (ADR 0011 section 9, H17). A script cannot replace a component whose record carries fuel, or a memory limit
   below what its runner can hold (1 MiB on a runner with `heapCap`, else the 24 MiB heap): that `PUT` is `501` naming
   `fuel` or `mem_mb`, as a fresh script deploy refuses both. A memory limit it keeps is clamped to the heap.
2. Takes the hash its own pin's compiler produced for the record: the `artifactHashes` entry whose `pin` is the
   driver's (section 6). No entry is "unlisted". A malformed list is `500` (`internal`) and nothing is compiled,
   fetched or run.
3. For a listed pin, reads the ArtifactStore under the key `<component sha256>-<pin>`, the component hashed with
   WebCrypto on each invocation (H2). A store failure is `503` (`unavailable`). A hit runs with the listed hash. An
   unlisted pin never reads the ArtifactStore, and on a read-only VerbStore it is `500` (`internal`), with nothing
   compiled.
4. On a miss, or for an unlisted pin, builds the artifact in the core's flight for the key with `recompile: true` (H14:
   every refusal and every trap is `500`; a timeout or an unavailable driver is `503`; section 6). For a listed pin, a
   build whose hash differs from the listed one is `500` (`internal`) and runs nothing: determinism is broken (ADR
   0005), and the artifact is not put. Otherwise the artifact is put back, a failed put ignored, and for an unlisted pin
   the record gains its entry. The run uses the artifact; an unlisted pin runs with the envelope's hash.
5. Builds the header from the record and the driver alone (H11): the trusted hash of step 2 or 4 as the expected hash
   (H3), the fuel and the memory of section 5.
   Nothing from the request or the artifact reaches the header. The mode comes from
   the record alone (H17): `0x03` for an HTTP verb (a record with `httpVerb`, ADR 0011 section 3) and `0x01` for
   any other, on every entry that runs it: a route, a composed call, `core.invoke` and the MCP facet's
   `invoke_verb`, which all run through one invoke path. Lifecycle hooks, subscriptions, schedules and accessor
   dispatch are not served (ADR 0011 section 9).
6. Supplies the imports through the builders scripts use, each only when the record's `imports` lists its interface:
   `composeImport`, `objectImport`, and for an HTTP verb the frame's `request` and `response` of ADR 0011 section 4.
   Those two are built for this frame and no other: the root of a route entry reads the request's method and
   declared fields, and every other frame, a composed child, `core.invoke` and the MCP facet included, reads the
   synthetic view. The verb's compose reaches `composeImport` through the driver's `fuel.compose` (section 2). A
   withheld grant refuses as it does for a script. Every other interface gets the driver's stand-in, which refuses
   every call (H5).
7. Settles the outcome as today. The driver marks `cpu-budget`, `memory-limit`, `trap` and `internal` from the runner
   minted (H7). That list is the runner's four codes, not the script runners' list, which holds
   `invalid-verb-response` (H17). The runner turns a verb's forged code into `invalid-input`, which settles as a
   verb's own `422`. An artifact that fails the runner's hash check is `internal`, so `500`, and so is a mode `0x01`
   RUN of an artifact that imports `request` or `response`, which only a record written out of band can hold. For an
   HTTP verb the outcome rules of ADR 0011 section 4 apply through the code a script's frame uses: a failed object
   read first, then a trap, limit or runner failure over a refused setter, then the first refused setter, which is
   sticky, then the assembled checks on success; a status of `400` or more commits none of the frame's held writes
   (H§http-commit). The runner never mints `invalid-verb-response`, so a verb that returns it without a refused
   setter is `422` `invalid-input` (H7, H17).

### 5. Limits

- Memory (§limits, H13). A verb that requests none gets 32 MiB. `mem_mb` is accepted for a component as any
  positive integer and stored in `capabilities.maxMemoryBytes`, clamped to the header's 512 MiB. The run and
  discovery use the smaller of that and the driver's `maxMemoryBytes`, raised to at least 64 KiB and floored to an
  integer, so one record means the same on a pool core and an in-process core that share a store.
- The in-process ceiling is 16 MiB on every runtime by default (`wasmMaxMemoryBytes`, #193) (#44), because the driver
  cannot tell workerd from Deno, Bun or Node, and a workerd isolate holds 128 MB. While a verb grows, the runner
  instance holds just under four times the inner cap, and growth by `memory.size + 1` is the worst case (restactd
  "Memory"). At 16 MiB that is about 64 MiB of inner memory. At the worst corner (a 12 MiB input and a 12 MiB echo after
  growth to the ceiling, in one call) the total is 90.2 MiB, under the isolate's 122.1 MiB: the 13 MiB host baseline,
  the artifact store's 1.3 MiB copy, one 13.3 MiB frame holding the artifact and the input, 50.6 MiB of runner linear
  memory and the 12 MiB output. The baseline and the artifact are constants and the rest is measured. With restactd's
  77.5 MiB of linear memory in place of the measured 50.6 the total is 117.1 MiB, still under. The frame is built in one
  buffer and neither the core nor the driver holds another copy of the input while the run is on (#195;
  `packages/runner/test/wasm-peak.test.ts` fails above 122.1 MiB). At 32 MiB the inner memory alone passes 127 MiB. A
  verb that asks for more, the 32 MiB default included, runs at 16 MiB in process.
- Fuel (§limits, §deployment). `fuel` is accepted for a component as any positive integer, clamped to
  100,000,000,000 (restactd's `RESTACT_MAX_VERB_FUEL`, the header's maximum), and stored as
  `capabilities.maxComputeUnits`. For a script it stays `501` naming `fuel`, since nothing counts a script's compute
  here (see ruling F). The fuel a frame gets:
  - on a driver that preempts (the pool): the stored value, or 100,000,000,000. The deadline ends a long run with
    `504`, as on restactd, whose default is the same ceiling.
  - on one that does not (in process, workerd): the smaller of that and 100,000,000 per second of the verb's own
    wall limit (200,000,000 at the default 2 s). That is 0.53 of the lowest rate restactd measured on the pinned
    pair, 1.89e8 per second on workerd for a verb that branches to itself, so fuel runs out before the wall limit and
    a loop ends `429` (`cpu-budget`) where the deadline cannot fire. The verb's own limit, not the tree's remaining
    time, keeps the count the same on every run (§limits).
- Composition uses restactd's per-frame mode (H18, "Per-frame mode"; ruling H). `fuel.compose` gives the parent back
  the fuel it lent, a composed child's frame gets the fuel its own record sets, as a root's does, and `settle` is not
  counted. Composition rule 3's per-invocation exception asks that frames run one at a time and that a running frame
  stop at the tree's deadline. The pool, the only driver that composes, meets both: a parent's worker waits while its
  child runs, and `terminate()` ends a frame at the deadline (ADR 0010). The tree's deadline bounds the tree's
  compute; fuel only ends a frame sooner.
- Discovery shows `maxMemoryBytes` for a wasm verb as the frame gets it on this core. It shows `maxComputeUnits`, as
  the frame gets it, only on a core that does not compose (in process). There the compose import refuses every call,
  so a tree is one frame, per-frame mode and H18's ledger give that frame the same grant, and H19's condition holds.
  A core that composes (the Node pool) omits it (Nathan, 2026-11-16): in per-frame mode a tree can spend more than
  its root's fuel, and H19 forbids `maxComputeUnits` there. The stored value still sets the frame's fuel.
- Size. The component cap comes before VALIDATE (section 3); the input cap is the 12 MiB scripts have.

### 6. Runner pins

The pin changes with every new `@restact/runner` that carries a new pair. A record holds the trusted hash of each pin
that has built it, so replicas on different pins can share the stores (ruling N). An unlisted pin recompiles from the
component (H10).

- `VerbRecord.artifactHashes` is a list of `{ pin, sha256 }`, oldest first, for `application/wasm` only. The core writes
  at most one entry per pin and at most four entries. Each hash came from that pin's own compiler (H2, H3). A value
  that is not a list, or a list with an entry whose `pin` or `sha256` is not a string, is `500` (`internal`) for every
  pin. Two entries for one pin are `500` for that pin. A record without the list lists no pin.
- A listed pin runs from the artifact under its key, or from a build that must reproduce the listed hash (section 4).
  The record is not written.
- An unlisted pin builds, puts the artifact, and writes one entry through `put`, conditional on the version the call
  resolved, with `replaced`, so owner, policy, code and declarations stay as they were. The list is the old list with
  this pin appended, the last four kept. A lost race or any other failed write is ignored and not retried: the run
  uses the envelope's hash, the pin stays unlisted, and its next call builds and writes again.
- A build runs as one flight per `<component sha256>-<pin>` in a core, held in a map created with the core. The first
  caller starts the compile. After its own hash check it puts the artifact and, if its record does not list the pin,
  writes its entry. Every other caller waits for the compile alone, checks the outcome against its own record (a listed
  hash it does not match is `500`) and, if its record does not list the pin, writes its own entry. These writes
  continue after their caller stops waiting. The flight leaves the map when the first caller's writes end, whatever
  the outcome, so a failed build is never cached. A deploy's own compile is not part of a flight.
- The compile takes no deadline; it runs under the driver's validate limit (10 s on the pool, none in process). A
  root has no `until` and waits up to 30 s (`MAX_WALL_MS`) whatever its wall limit, then runs under its full wall
  limit. A composed child waits until its tree's deadline. A caller's own artifact put and record write count against
  its wait, and the time left is measured again after the artifact read. A caller that stops waiting answers `503`
  (`unavailable`). One that waited 30 s also removes the flight from the map if it is still the one it waited on, and
  no caller joins a flight 30 s old or older. A composed child whose tree deadline has passed before the artifact
  step, or after the build, answers `504` (`timeout`).
  Amended by ADR 0022 (2026-11-25): a root's `until` is the request deadline, so its build wait is the smaller of 30 s
  and the time the request has left, and it runs under the smaller of its wall limit and what is left after the
  build. A wait the request deadline ended answers `504`; one the 30 s bound ended with time left stays `503`. A
  flight belongs to no request: the compile and the flight's bookkeeping writes get no signal, so the request that
  started a build cannot cut them off.
  Amended 2026-12-30, for #707: For each shared build, the core calls the optional `WasmVerbDriver.hold` once with a
  promise that settles when compilation and the leader's artifact and record writes finish or 30 seconds after
  compilation starts, whichever comes first.
- On a read-only VerbStore an unlisted pin answers `500` (`internal`), with a detail that the verb was compiled for
  another runner, and nothing is compiled. A listed pin runs and, on a miss, builds with no record write.
- A recompile that the pin's compiler refuses is `500` (`internal`) on every call from that pin until the verb is
  redeployed. The recompile does not repeat section 3's step 4: the record's `imports` keep deciding what the verb is
  given.

### 7. Discovery

- `capabilities.interfaces` for a wasm verb is `declarations.imports`, the imported capability interface ids
  (§discovery). For a script it stays the computed grant (ADR 0010). `entryOf` drops the stored `imports` member
  from the declarations it passes through, as it drops `grants`.
- An HTTP component's descriptor and `meta` carry `httpVerb` as a script's do (ADR 0011 section 10). Its
  `interfaces`, being its imports, list each of `request` and `response` that it imports and no other
  (H§http-guest); a source-only HTTP verb lists both. While `verb-http-handler` is not advertised the verb is left
  out of discovery, whatever its language (H§http-features).
- `service.acceptedSourceLanguages` lists `application/wasm` first while the VerbStore is writable and wasm is
  enabled, as restactd does.

### 8. Cloudflare Workers

Wasm verbs on Workers need the paid plan. These figures are Cloudflare's published limits and the calibration's
workerd column; nothing here was measured on Cloudflare's platform:

- CPU. The free plan allows 10 ms of CPU per request. VALIDATE of a 64 KiB component took 161 ms on workerd, and
  1 MiB 2.20 s; a RUN hashes the artifact at about 3.5 ms per MiB before the verb starts. The paid plan's default,
  30 s, holds both.
- Size. The free plan's limit is 3 MB compressed, the paid plan's 10 MB. The three builds compress with gzip to
  about 1.6 MiB (compiler), 0.33 MiB (runner) and 0.36 MiB (`js_runner.wasm`), before the generated glue and the
  embedder's code. A Worker that leaves out the compiler's modules answers every wasm deploy `503`.
- Memory. The isolate has 128 MB. The settled 1 MiB cap keeps ordinary components small (20.2 MiB peak at 1 MiB),
  but no size cap bounds a compile: nested `br_table`s reach 148.1 MiB at 25 KiB. Such a deploy kills the isolate,
  and the requests in flight on it fail with it. A verb's growth stays inside the isolate by estimate at the 16 MiB
  ceiling (section 5). #44's test runs both growth patterns to the ceiling on workerd; local workerd applies no
  isolate limit, so the limit itself can only be shown on Cloudflare's platform.
- Store. Durable Object or D1 storage for the VerbStore (ADR 0005). The ArtifactStore may be KV: a stale or missing
  entry costs a recompile, and a planted one never runs. A KV value holds 25 MiB, above any artifact a 1 MiB
  component produces (about 1.7 times its size at the calibration's 10 MiB point).

### 9. Where the changes land

- `@restact/runner`: the vendored pair and its pin, the transpile and load checks, the wasm frames (modes `0x01`,
  `0x02` and `0x03`) and envelope decoder, `wasmVerbs` on both drivers with the `http` call option, the runtime
  build's import bindings (`fuel` among them), the random stubs and the stderr capture.
- `@restact/core`: the structural `wasmVerbs`, deploy and `PUT …:verb/code` for components with the import, H16 and
  H15 checks, the run path with the HTTP frame's imports and mode, the cache, the per-pin hashes and the build flight,
  the limits, discovery.
- `@restact/hono`: the conformance harness's fixtures (ruling C) and the expected-red list.
- `@restact/express`: nothing; the adapters stay thin.

## Threat model

- A verb's component. VALIDATE never runs it: it is data to the compiler. A hostile shape can spend the compiler's
  time (the pool's 10 s deadline, the platform's CPU limit on workerd) and its memory (the compiler's declared
  1024 MiB maximum, and on workerd the isolate's 128 MB first, which takes the isolate's other requests with it).
  A RUN executes it under fuel and the header's memory cap in a fresh runner instance, so nothing outlives the
  frame. A verb cannot import `restactd:wasm-runner/fuel`: the runner's allowlist refuses it at VALIDATE and on every
  RUN. A verb that escapes Pulley controls that one instance: it can call the outer imports the core supplied for
  this frame, which are only the interfaces its record imports and does not withhold, each run as the caller with the
  core's checks, its compose through `fuel.compose` among them; a `lent` or `left` of its choosing changes nothing,
  since `back` is the `lent` it sent and `settle` is ignored; it can forge a runner code, which costs that call its
  correct answer and nothing else; it can use CPU until the pool's deadline or the platform's limit, and memory up to
  the runner's declared 2112 MiB maximum or the isolate's limit. In process on Node, Deno or Bun nothing ends an
  escaped verb's loop, which is why untrusted wasm verbs belong on the pool or on workerd, as ADR 0003 says for
  scripts.
- An HTTP component. Its RUN is mode `0x03` only when its record carries `http`, so a request cannot choose the
  mode. Its `request` and `response` imports are the frame's own closures, the ones a script HTTP verb gets, so it
  gains what ADR 0011's threat model gives a verb's code: a status in its kind's baseline, four response fields
  under fixed rules, a declared content type, its body, and the declared request fields at the root of a route
  entry only. A verb that escapes Pulley calls the same closures and meets the same checks; the assembled checks
  run in the core after it returns. It cannot claim a server refusal: the runner never mints
  `invalid-verb-response`, so without a refused setter that code is the verb's own and `422`. A record whose
  `imports` omit an interface its artifact imports, which only an out-of-band write produces, gets the driver's
  stand-in, which refuses.
- A deployer. Only an authenticated caller reaches VALIDATE, and the component cap comes first. A deployer cannot
  supply an artifact: both deploy interfaces take a component, and the artifact comes only from the paired compiler
  (H1). The core refuses every interface and every separately tokened method it does not implement, so a component's
  manifest never claims an authority the server does not mediate. A component that subverts the compiler could
  return lists that hide an import or a method. It gains nothing: the core supplies only what the record's `imports`
  name, an unimplemented method answers `unsupported-feature`, and mode `0x01` refuses an artifact that imports
  `request` or `response`. A `PUT …:verb/code` cannot turn a verb into an HTTP verb, since the declaration comes
  only from a `POST` with `http=true`. Its H16 check reads the record after the authority decision, so a caller who
  may not write the verb gets `403` and learns nothing of whether it is an HTTP verb.
- A caller. The input reaches the verb unchanged. The header comes from the record and the driver only, so a request
  cannot choose the fuel, the memory or the expected hash (H11). A caller cannot choose the pin, which is the driver's,
  or grow a record's list past four, and it drops an entry only by calling on a fifth pin the operator runs. A caller
  who may execute a verb can hold one build at a time per component and pin in each core. The compile has no tree
  deadline, so each component that does not compile under a new pin can hold one pool worker per core for the 10 s
  validate limit, again on each later call. Each call that finds the pin unlisted tries one conditional write of the
  whole record, component included; one lands per version and the others fail their version check. The write adds the
  pin's hash and keeps every other field.
- An object value reaches a wasm verb only through the object imports of ADR 0013, unchanged, and never reaches the
  compiler or the header.
- Whoever writes the ArtifactStore. The runner hashes its own copy of the bytes against the hash the VerbStore holds,
  so a planted artifact never deserializes. A pin the record does not list never reads the ArtifactStore. A planted
  entry costs `500`s on that verb and a large one costs a frame's memory and the runner's hash time. The trust sits in
  the VerbStore, which holds every verb's code and policy.

None of these gives a verb, a value, a deployer or a caller authority beyond the caller's.

## Runtimes

| Runtime         | Driver     | VALIDATE              | RUN bound                            | Component cap | Memory ceiling |
| --------------- | ---------- | --------------------- | ------------------------------------ | ------------- | -------------- |
| Node            | pool       | a worker, 10 s        | the deadline, by `terminate()`; fuel | 2 MiB         | 512 MiB        |
| workerd         | in process | the request's isolate | fuel; the platform's CPU limit       | 1 MiB         | 16 MiB         |
| Node, Deno, Bun | in process | the calling thread    | fuel only; trusted verbs only        | 1 MiB         | 16 MiB         |

Mode `0x03` adds no import that waits: `request` and `response` are synchronous and read no store, so an HTTP
component runs on every driver in the table, in process on workerd, Deno and Bun without `worker_threads`, and on
the pool, which posts the mode to its worker and bridges the two interfaces as it does the others.

Browsers would work as in process; nothing tests them. A Dynamic Workers driver would give workerd a fresh isolate
per frame, so a hostile compile would kill only its own; it would carry the mode and the two interfaces as the pool
does. It is not part of this record.

## Alternatives considered

- Wait for a tagged restactd release: no date (restactd#485), and the 15 wasm checks stay red. See rulings A and G.
- Keep the `nightly-20261115` pair: its envelope has no function list, so H15 would need a component parser in the
  core, and the calibration does not cover its compiler.
- Hash the artifact in the core before each run frame (ADR 0005 as first written): the runner already hashes its
  own copy on every RUN and is the only check that sits next to the deserialize, and WebCrypto cannot be awaited in
  a synchronous child.
- Compute `artifactSha256` in the core from the artifact bytes: H2 requires the value from the paired compiler's
  VALIDATE, and a host hash adds nothing the envelope does not give.
- Key the cache on `artifactSha256` alone: it saves hashing the component on each invocation, but H2 requires the
  component's hash and the pin in the key, and the 2026-11-11 commitments keep the key's shape.
- A migration at re-pin instead of a build on each pin's first call. See rulings B and N.
- A keyed HMAC of the artifact beside it in the ArtifactStore, so that no record write is needed: the trust would move
  to a key every replica shares, and H2 has the host record the artifact's hash with the verb.
- Same-pin deployments only, stated as a constraint: a rolling upgrade would need every replica stopped at once.
- Treat an ArtifactStore entry that fails the runner's check as a miss and recompile: a planted entry would put the
  compiler on the invocation path at the planter's choosing. The call fails closed instead.
- Grant from discovery's `interfaces` rule for scripts: a component's imports are its manifest (§capabilities), and
  a server that granted less than it imports would only fail at the call.
- Accept `event` or `llm` imports, or `identity` on a core without the `identity` option, and refuse each call:
  §capabilities requires `403` at upload for an interface the server does not implement, and a deployer learns it then
  rather than at run time.
- Parse the component in the core for H15: decided against on 2026-11-11, and the envelope carries the function list.
- H15 as a list of the refused methods in place of the implemented ones: a method a later pair adds would deploy
  and fail at the call, which §capabilities forbids.
- H15 against the advertised tokens in place of the implemented methods: a core on a read-only ObjectStore
  advertises none of `object-self-path`, `object-cas` or `object-remove`, and would refuse components whose methods
  it implements and §capabilities lets it accept.
- H16's `400` for a `PUT …:verb/code` decided before the store read, as for a `POST`, which keeps H16 ahead of H15
  on every write: the `PUT` carries no `http` parameter and keeps the stored declaration (H§http-deploy), so before
  the read the core cannot tell a code replacement under an HTTP verb, which H§http-guest accepts, from any other,
  which it refuses. The draft orders neither refusal against the other.
- Read the record before VALIDATE so that H16 keeps its place on a `PUT`: a second read that the write is not tied
  to, and a caller without write authority would learn from `400` against `403` whether the verb is an HTTP verb.
- Refuse a component as the code of an HTTP verb: H§http-deploy keeps the `http` declaration across a code
  replacement, which makes the replacement a deployment with the declaration, and H§http-guest refuses only one
  without it.
- An `httpFrames` flag on `wasmVerbs`, as a script runner has: every pair from this pin on knows mode `0x03`, and a
  driver that ignores `http` fails closed, since mode `0x01` refuses an artifact that imports `request` or
  `response` (`500`) and runs any other artifact as mode `0x03` would.
- Supply `request` and `response` to every RUN whatever the record imports: H5 binds the runner's imports by the
  recorded grants, and a record that omits an interface its artifact imports should fail closed.
- Test HTTP components against restactd's `http_probe.wasm`: the core refuses it at deploy, since it imports `event`
  and `object.set-bytes-at`, and it would bring a restactd build into the test fixtures. The test component is WAT,
  as the others are.
- H18's fuel ledger in place of per-frame mode: a restact-js tree can hold script frames, metered in js_runner's
  interrupt ticks, which report no use, so a ledger would bound only the wasm frames and H19 would still forbid
  `maxComputeUnits` on the pool. It would add per-tree bookkeeping to a composition that knows nothing of fuel, and
  the pool's tree deadline already bounds the tree.
- A fuel cap from the tree's remaining time: the same verb on the same input would get a different limit on each run.
- One fuel rule on every driver, from the wall limit: on the pool a fast verb would end `429` at a third of the time
  restactd gives it, though the pool's deadline already bounds it.
- No fuel cap in process: a loop in a wasm verb on workerd would run until the platform kills the request, with no
  answer.
- A 32 MiB in-process ceiling, matching restactd's default: the worst growth needs more than the isolate holds (#44).
- Compile on every invocation, with no cache: about 1.5 ms per KB of Cranelift work per call (ADR-0162), and the
  compiler's 6.2 MiB on every isolate.
- A spare runner instance, as scripts have (ADR 0003): not needed until a bench shows instantiation above ADR 0003's
  pass mark.
- Build the test components with `cargo-component`: a second toolchain. They are WAT, built with jco's own
  `parse`, `embed` and `new`, so no dependency is added.

## Consequences

- The 15 wasm entries left the expected-red list (ADR 0008). Eight checks pass. Seven moved to other causes, and the
  `nightly-20261121` pin (restact/restact-js#181) cleared them: four through restact/restactd#1446, CORE/RES-05 and
  OPT/REQUIRES-01 through #1745, and OPT/LIM-03 through #1746.
- The repository carries 7.9 MB more binary in history per re-pin of the pair.
- A wasm deploy costs a compile: 0.18 s at 64 KiB to 4.68 s at the 2 MiB cap on Node, 0.16 s to 2.2 s at 1 MiB on
  workerd. A first invocation after a cache miss or a re-pin costs the same.
- Every RUN hashes the artifact, about 3 to 5 ms per MiB, outside the verb's fuel; the deadline covers it.
- `maxObjectBytes` (default 1 MiB) caps a component as it caps a script, so the pool's 2 MiB cap applies only to a
  core configured with a larger `maxObjectBytes`.
- On the pool a verb's memory ceiling is 512 MiB by default (`wasmMaxMemoryBytes`), and the runner instance can reach
  under 4 times that, 2112 MiB with its own, while it grows. One worker per deepest tree level is blocked at a time (ADR
  0003), so a tree of 9 wasm frames, or 9 concurrent invocations, can hold about 18.6 GiB at worst, where scripts held
  24 MiB of heap each. Any deployer can write such a verb. The runner README states it and how `maxWorkers` bounds it
  (see ruling D).
- In process a verb's memory is at most 16 MiB, so a verb that fits restactd's 32 MiB default can answer
  `memory-limit` in process where it runs on restactd and on the pool. Discovery shows the 16 MiB.
- A component deployed with `http=true` is an HTTP verb and runs in mode `0x03` on every entry. A component that
  imports `request` or `response` without the declaration is refused (`403` on a core without `verb-http-handler`,
  else `400` naming `http`, H16), at a `POST` and at a `PUT …:verb/code` over a verb without the declaration.
- A mode `0x03` RUN costs a mode `0x01` RUN plus two linked interfaces and a host crossing per call of them
  (restactd "Calibration"). Nothing here was measured for it.
- restactd's conformance fixture `http_probe.wasm` deploys on this core at `nightly-20261122` (restact/restactd#1759),
  so the `OPT/HTTPV-*` checks run against it, and all of them pass except OPT/HTTPV-ABSENT, which skips.
- A component that declares a method restact-js does not implement (an object byte method, `query`, `set-subject`)
  is refused `403` at deploy (H15), including one built by hand that declares a method it never calls.
- In a composed tree each wasm frame runs on its own record's fuel, so a tree can spend more than its root's fuel;
  the tree's deadline is the bound.
- The ArtifactStore interface has no delete, so entries for an old pin stay until the store drops them. `memoryStore`
  bounds its cache by total bytes (`maxArtifactBytes`, default 64 MiB): the least recently used entries go first, and
  an artifact over the cap is not cached. A miss costs a recompile. The SQL store's sweep is #173.
- A verb builds on the first call of each pin and writes one record entry for it. Later calls on that pin, in any
  process, run the stored artifact and do not write the record; a lost artifact costs a rebuild and no record write.
  First calls that overlap in different processes each build. Replicas on up to four pins share a store; five live
  pins keep rebuilding, since the cap drops the oldest entry by its place in the list, not by use.
- A read-only VerbStore cannot list a pin. A read-only core on an unlisted pin answers `500` until a writable core of
  its pin runs the verb, or the verb is deployed from one, which drops every other pin from the list.
- Every replica sharing a store must run a core that reads and writes `artifactHashes`. A VerbStore that drops the
  field makes every call compile and write.
- A build runs once per key at a time in one core. Cores created per request share no build.
- The runner README and SECURITY.md state that the inner engine is Pulley, a Wasmtime Tier 2 feature, that the
  boundary is the outer component, and that untrusted wasm verbs belong on the pool or on workerd.

## Rulings

All six as proposed (Nathan, 2026-11-15).

- **A. Pin the nightly or wait for a release.** Ruled: pin `nightly-20261115` now, as ADR 0002 pinned the js
  runner, and ask restactd on #1262 which compiler the published calibration covers, since the shipped one is
  `a5d0a175…` and the reference names `4a08d35c…`. Re-pin at restactd#485. Asked on
  restactd#1262.
- **B. Re-pin.** Ruled: rewrite on the next invocation (section 6). Superseded by ruling N.
- **C. Local conformance fixtures.** Ruled: `RESTACTD_DIR` mode also takes `RESTACT_CONFORMANCE_FIXTURES`,
  pointed at the fixtures of the conformance asset CI pins, and `writePlaceholders` goes.
- **D. The Node numbers against the calibration.** The 4 MiB cap compiles in 9.42 s on Node, against the pool's
  10 s validate limit, and the 512 MiB ceiling sets the worst case above. Ruled: a 2 MiB cap on the pool
  (4.68 s), and the 512 MiB ceiling kept with its worst case documented.
- **E. Components that import `request` or `response`.** H§http-guest requires `400` naming `http` for such a
  component deployed without the `http` declaration; the runner refused it `403` first. Ruled: answer `403`,
  draft a clarification for restact/restact that the `400` applies where a server accepts those interfaces in a
  component, and ask restactd for a runner build that serves the HTTP frame. Filed as
  restact/restact#153 and restact/restactd#1498. Superseded by ruling J.
- **F. `fuel` for a script.** §deployment requires `501` from a server that enforces no compute limit it can set per
  verb. Ruled: accept `fuel` for components and keep `501` for scripts, which keeps the rule's purpose (no
  deployer believes a limit applies that does not), and draft a one-line clarification that the rule applies per
  language. Filed as restact/restact#154.

For #190 (Nathan, 2026-11-19 and 2026-11-20):

- **G. The pin.** Re-pin to `nightly-20261120`, the first build of the pair that restactd's calibration measured,
  without waiting for restactd#485. This answers ruling A's question.
- **H. Fuel.** restactd's per-frame mode: `fuel.compose` and `fuel.compose-limited` return `back` equal to `lent`, and `settle` does nothing.
  `maxComputeUnits` stays off a core that composes (section 5).
- **I. H15.** The core refuses at deploy the methods it does not implement (section 3 step 4.3): `get-bytes`,
  `get-bytes-at`, `set-bytes`, `set-bytes-at` and `query`, and `path`, `set-at-if`, `remove` and `remove-at` are
  accepted. `set-subject` and `set-subject-at`, which the pinned verb world also declares, fall under the same rule while
  `object-set-subject` is not advertised.
  This closes #154.
- **J. H16.** `request` and `response` imports are refused at deploy (section 3 step 4.2), the runtime build's
  `request` and `response` imports are bound to stand-ins that refuse, and mode `0x03` stays out of this record
  (#174). Superseded in part by ruling M.
- **K. Memory.** The in-process ceiling is 16 MiB, the pool's stays 512 MiB, and the 32 MiB default clamps to the
  ceiling (section 5). The ceiling is the `wasmMaxMemoryBytes` option of `createRunner` and `createPool`, 64 KiB to 512
  MiB, with these defaults (#193). This closes #44: workerd, Deno and Bun run #44's growth tests at 16 MiB, and on Node
  the runner's linear memory peaks at or under 84 MiB. With a 12 MiB input and a 12 MiB echo after that growth the
  in-process total at the default ceiling is 117.1 MiB by restactd's accounting (90.2 MiB measured here), under the
  isolate's 122.1 MiB (section 5).
- **L. The fuel rate.** In process, 100,000,000 per second of the verb's wall limit, against the lowest rate at
  `3d3c8bea5`, 1.89e8 per second (section 5).

The artifact cache of #182 is not part of this amendment.

For #174 (Nathan, 2026-11-20):

- M. HTTP components. A component deployed with `http=true` is an HTTP verb. It runs in mode `0x03` with `request`
  and `response` bound to its own frame, and its outcome follows ADR 0011 section 4 (section 4). Both `501`s for an
  HTTP component go. A `PUT …:verb/code` decides H16's `400` against the record it would replace, after the
  authority decision, so on that write H15 can refuse first (section 3 step 4.2). This replaces ruling J's stand-ins
  for an HTTP verb's RUN and its exclusion of mode `0x03`; J's deploy refusals stand.

For #242 (Nathan, 2026-11-24):

- **N. Mixed runner pins.** Replicas on different runner pins can share one VerbStore and one ArtifactStore. A record
  keeps one trusted hash per pin in `artifactHashes`, at most four, the oldest dropped first (section 6). An
  invocation on a pin the record does not list builds from the component, checks nothing against another pin's hash,
  and adds its own entry with one conditional write. An invocation on a listed pin does not write the record. A build
  that several callers of one core need runs once. This supersedes ruling B: no invocation moves a record from one pin
  to another.

## Amendment, 2026-11-23

For #239 (approved by Nathan, 2026-11-23; see [ADR 0019](0019-trusted-verbs.md)):

- Untrusted wasm verbs belong on the pool only. The threat model's "on the pool or on workerd" (the escaped-verb
  bullet) and the Consequences line that says the same narrow to the pool. Fuel bounds a wasm RUN, but the core's
  deadline ends neither an in-process compile nor an escaped verb, and on workerd only the platform's CPU limit does,
  with no `504`.
- In the Runtimes table the workerd row serves trusted verbs only, as the Node, Deno and Bun in-process row does.
- `createCore` enforces this for any runner that does not preempt: it throws unless the host sets
  `trustedVerbs: true`.

## Amendment, 2026-11-29

For #16 (ruled by Nathan Byrd, 2026-11-29; see [ADR 0023](0023-executor-family.md) rulings 25 to 29 and
[ADR 0026](0026-dynamic-workers-executor.md)):

- Section 5, the fuel bullet: the clamp applies "on one that does not preempt (in process), or one that reports
  `fuelClamp: true` (the Dynamic Workers driver, whose wasm runs read no clock): the smaller of that and 100,000,000 per
  second of the verb's own wall limit". The rate is measured on local workerd; on hosted Cloudflare it is unmeasured
  (M22d). `fuelClamp` is a proposed name for a read-only driver flag. The core's check changed in W6b
  of ADR 0026 (#314, 2026-12-13): it clamps when `preempts !== true` or `fuelClamp === true`, read once at
  construction, and a present non-boolean `fuelClamp` is a `TypeError`.
- Section 8 and the Runtimes table: the workerd row serves trusted verbs only until the Dynamic Workers driver ships.
  Then hosted Cloudflare serves untrusted wasm verbs under the two-part promise 2 of ADR 0023, a wasm run being ended by
  the fuel clamp and a wasm compile by `cpuMs` and the platform's overrun, which has landed 2.1 to 2.3 s after the limit
  on a fresh isolate (ADR 0026).

## Amendment, 2026-12-22: the process pool

For ADR 0024 slice 7 ([#247](https://github.com/restact/restact-js/issues/247)). The process pool is built and not
exported.

- Section 5: a verb's memory there is at most `wasmVerbs.maxMemoryBytes`, which is (`memoryLimitBytes` − 768 MiB) / 4 in
  whole wasm pages: 64 MiB at the default 1024 MiB and 480 MiB at the largest limit (the base was raised 2026-12-29,
  [ADR 0024](0024-process-executor.md) section 5). `wasmMaxMemoryBytes` lowers it.
- H14's message: a first compile that runs out of the child's memory is `invalid-component`, "compiling the component
  needs more memory than this host allows (memoryLimitBytes = 1024 MiB)", with the pool's own limit. The thread pool's
  text, which names `RESTACT_COMPILE_MAX_MEMORY_MB`, is unchanged. A recompile that does so is `internal`.

Amended 2026-12-30 (slice 9, [#247](https://github.com/restact/restact-js/issues/247)): the pool is exported from
`@restact/runner/process`. Untrusted wasm verbs may run on it, on Node on Linux, as section 5 and the Runtimes table
allow for the pool. It refuses Deno and Bun.

## Amendment, 2026-12-24: hosted Cloudflare

For [#843](https://github.com/restact/restact-js/issues/843). The Dynamic Workers driver's gate is open, so hosted Cloudflare serves untrusted wasm
verbs as the 2026-11-29 amendment describes. The fuel clamp is unchanged. The hosted fuel rate has since been measured;
the figures are in [ADR 0026](0026-dynamic-workers-executor.md) (amendment 2026-12-24).

## Amendment, 2026-12-26 (#261)

The pair is that of restactd `v0.1.0-rc.4`, on Wasmtime 52.0.1. Its `wasm-runner.json` turns `wasm_component_model_map` off, and
no constant in the source depends on that. An artifact compiled by another pair is recompiled on its first call (section 6).

restactd measured this pair on an AMD Ryzen 7 5800X:

- Compile on Node: 185 ms at 64 KiB, 2.48 s at 1 MiB and 4.97 s at the pool's 2 MiB cap, under its 10 s validate limit. On
  workerd: 171 ms at 64 KiB and 2.38 s at 1 MiB.
- Fuel: the lowest rate is 1.90e8 per second, on workerd, for a verb that branches to itself. The in-process rate of
  100,000,000 per second (ruling L) is 0.53 of that. On a machine about half as fast such a loop can pass its wall limit
  before its fuel ends.
- Hashing an artifact: 3.4 to 4.5 ms per MiB on Node and workerd.
- Memory: a code-heavy component peaks at 20.6 MiB at 1 MiB and at 39.4 MiB at 2 MiB.

The pair's verb world declares `delete`, `delete-at`, `remove-bytes`, `remove-bytes-at`, `update-at`, `update-at-if` and
`query-select` on `object`, `query` and `query-all` on `request`, `invoke-limited` on `compose` and `api-root` on `host`. A
component that imports one the core does not implement is refused `disallowed-import` at deploy, as section 3 step 4.3 says.

Of these the core implements `api-root` ([ADR 0011](0011-http-verbs.md)), `query`, `query-all`, `delete` and `delete-at`. It
refuses the others.

## Amendment, 2026-12-26 (#689)

The core implements `query` and `query-all` on `request` for declared query parameters
([ADR 0011](0011-http-verbs.md), amendment of that date). A component's import of them is accepted or refused where
its import of `method` and `header` is. Of the seven functions above, `remove-bytes` and `remove-bytes-at` stay
refused.

## Amendment, 2026-12-26 (#703)

Section 3 step 4.3 lists `delete` and `delete-at` among the functions of `object` the core implements, so a component that
imports them deploys. On a read-tier host they are outside the tier and are refused as ADR 0025 section 6 has it. Ruling
I records the methods as they were ruled.

## Revisit when

- restactd publishes a calibration for a later pair: re-read the fuel rate, the compile times and the memory figures.
- In-process composition is advertised (ADR 0007): a synchronous child would need a `sync` ArtifactStore and an
  `invokeSync` for wasm.
- A Dynamic Workers driver exists: VALIDATE and RUN move out of the request's isolate.
- restact-js meters script frames in a unit it can charge to one fuel pool: H18's ledger would then let the pool
  advertise `maxComputeUnits` (H19).
