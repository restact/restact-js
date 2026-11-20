# 0015. Uploaded WebAssembly verbs

Status: Accepted, 2026-11-15, for #27, approved by Nathan. Amended 2026-11-17 and 2026-11-19, approved by Nathan
2026-11-19: follows the wasm-runner contract at restactd `3d3c8bea5`, with a 16 MiB in-process memory ceiling (#44), an
artifact cache in front of the ArtifactStore and D1's row bound on a component. Open points are under "Open
questions".

## Context

A server MUST be able to produce and execute the WebAssembly representation of a verb (§languages, l.1029-1030).
restact-js runs JavaScript verbs only, and answers every `application/wasm` upload `501`. `restact-conformance --profile
core` uploads `demo.wasm`, `word_count.wasm` and `netizen.wasm`, so fifteen of its checks are on the expected-red list
until this lands (ADR 0008).

restactd ships a pair of trusted components for a host with no native Wasmtime (restactd ADR-0162, accepted 2026-11-11,
amended through 2026-11-17): `wasm_compiler.wasm` answers frame mode `0x02` (VALIDATE) and turns a component into a
Pulley artifact; `wasm_runner.wasm` answers modes `0x01` (RUN) and `0x03` (RUN HTTP) and runs that artifact under fuel
and a memory cap, after it checks the artifact's sha256 against the run header. The contract a host works against is
`docs/reference/wasm-runner.md` at restactd `3d3c8bea53b2a7d2b98766c140d4f2f53c89fa16`: the frame layouts, "The
runtime build's imports", "VALIDATE in order", "RUN in order", "Errors", "VALIDATE that traps", "Sharing fuel across a
composition tree", "Memory", "Calibration", "Determinism" and the host contract H1 to H19. This record cites those as
restactd's H-numbers and sections. Its calibration was measured on Wasmtime 50.0.2 and jco 1.41.0, on the pair a host
pins: compiler `373196c8a0f5bae230ed51ea947dc78321bf43b2004104066681fd7cb02f8419`, runner
`b18f26bbebb5a0cb82ba202068fb03efdd64409613ca73bfe549822f2ba8b730` ("What was measured"). No restactd release carries
that contract or that pair yet: `nightly-20261116`, the latest, predates the envelope's function list (restactd#1551),
mode `0x03` (restactd#1561) and the `fuel` import (restactd#1562).

Line numbers are to `draft-byrd-restact-protocol-00.md` at stackumi/restact `ea71135`, written `l.`, and to
`draft-byrd-restact-http-verbs-00.md` at the same commit, written `H l.`. A verb, an uploaded component, an object value
and a request are untrusted. Host code, the stores and the vendored pair among it, is trusted.

Already decided, and cited here as given:

- Re-pin (Nathan, 2026-11-15): an invocation whose record's `runnerPin` differs from the current pin, or whose artifact
  is missing from the ArtifactStore, recompiles from the stored component, stores the artifact and rewrites
  `artifactSha256` and `runnerPin` with a conditional write keyed on the component being unchanged (H10). There is no
  migration step.
- The commitments of the 2026-11-11 comment on #27: the run header carries the recorded `artifactSha256` and never a
  hash the core computed (H3); the hash comes from the VALIDATE envelope; `runnerPin` is the sha256 of the release's
  `SHA256SUMS`; grants come from the envelope's import list and restact-js parses no component; memory defaults to
  32 MiB, with a ceiling of 512 MiB on Node and a lower one in process (section 9); VALIDATE runs on a pool worker on
  Node under the pool's validate limit and in the request isolate on workerd; `vendor/wasm-runner/` holds restactd's
  directory unchanged; the docs name Pulley as Wasmtime Tier 2 and the outer component as the boundary.
- The pin comes from a restactd release whose `restactd-runners` tarball carries
  `share/restactd/runners/wasm-runner/{wasm_compiler.wasm,wasm_runner.wasm,wasm-runner.json,SHA256SUMS}` (section 1).
- Answers of Nathan, 2026-11-15, on this record's first draft:
  - The component size cap is configurable, with a lower default, and so is the pool's validate limit (section 9).
  - The fuel cap's figures are checked (section 8).
  - The memory ceiling is 512 MiB on the pool, configurable (section 9).
- Ruling of Nathan, 2026-11-15, on #44: the in-process memory ceiling defaults to 16 MiB, configurable up to 512 MiB
  (section 9).
- Answers of Nathan, 2026-11-17:
  - This record follows restactd main before a release carries the contract. W1 vendors only a release that carries
    it and whose calibration was measured on that release's pair (section 1).
  - HTTP verbs as components, frame mode `0x03`, stay out of #27 and are tracked by #174 (section 10).
- Answers of Nathan, 2026-11-19:
  - The 2026-11-17 amendment is approved as written: per-frame fuel (section 8), H15 checked against the implemented
    methods and H16 inside #27 (section 5), the two `501`s for a wasm HTTP verb (sections 5 and 6) and the release
    checks (section 1).
  - The core keeps a bounded artifact cache in front of the ArtifactStore (section 6), because a SQL store (ADR 0016)
    moves the whole artifact over its connection on every read.
  - A D1 row bounds a component, and the size options must not promise more there (section 9).
  - The contract pin moves to restactd `3d3c8bea5`, which recalibrates the pair on Wasmtime 50.0.2.
- Four points are the coordinator's calls on review, each marked where it applies: the deploy order (section 5), the
  restated contract (section 3), the recompile's answers and queue (section 6) and the open questions list.

## Decision

### 1. Vendoring and the package build

- `packages/runner/vendor/wasm-runner/` holds the four files of the tarball's `wasm-runner/` directory, byte for byte.
  Nothing is added inside it.
- `packages/runner/vendor/wasm-runner.pin.json`, beside the directory, records the provenance as `js_runner.json` does
  (ADR 0002): `repo`, `commit`, `workflowRun`, `release`, `asset`, `assetSha256` (from the release's `checksums.txt`),
  `dir` (`share/restactd/runners/wasm-runner`), `pin`, `files` (the three sha256s of `SHA256SUMS`), `retrieved` and
  `evidence` (a provenance comment on #27).
- W1 vendors the newest restactd release that meets all of these, each checked on the downloaded asset or at the
  release's commit:
  - Its `wasm-runner.json` records envelope version 2 and `frame.mode_http` (restactd "VALIDATE", "RUN HTTP").
  - jco's typings for its runtime build import `restactd:wasm-runner/fuel@0.1.0` and not `rest-act:plugin/compose`
    (restactd "The runtime build's imports").
  - Its `SHA256SUMS` lists the pair `3d3c8bea5` calibrated, `wasm_compiler.wasm` `373196c8…8419` and
    `wasm_runner.wasm` `b18f26bb…b730` (Context), and the calibration at the release's commit names those two as
    `pair_sha256` (restactd "What was measured"). restactd's release check refuses a tagged release whose pair differs
    from the calibration but only warns on a nightly, so W1 checks a nightly itself.
  - Its `docs/reference/wasm-runner.md` differs from `3d3c8bea5` in no section this record cites. A difference there
    stops W1 until this record is amended.

  W1 records the release, the asset and the four sha256s in `wasm-runner.pin.json` and in a table in this section, in
  its own PR.
- `pin` is the sha256 of `SHA256SUMS` (restactd "Pinning"). `SHA256SUMS` must be exactly three lines of
  `<64 lowercase hex>  <name>` with the bare names `wasm-runner.json`, `wasm_compiler.wasm`, `wasm_runner.wasm` in that
  order (restactd "SHA256SUMS").
- `scripts/transpile.ts` checks, before it writes anything: the js_runner pin as today; the sha256 of `SHA256SUMS`
  against `pin`; the file's shape; each listed file's sha256 against its line; and no other file in the directory. Any
  mismatch exits 1 and leaves `gen/` alone. It then runs jco on each wasm file with the flags it uses for js_runner
  (`--instantiation async --no-nodejs-compat`) and `--name wasm_compiler` or `--name wasm_runner`, into
  `gen/wasm-runner/`. A subdirectory keeps jco's `interfaces/` typings for the pair apart from js_runner's, whose WASI
  version can differ. js_runner's files stay at the root of `gen/`.
- `gen/integrity.js` keeps its present exports for js_runner and gains `wasmPin` and two maps, `wasmCompiler` and
  `wasmRunner`, each `{ component, glue, modules }` with `modules` keyed by the path under `gen/`
  (`wasm-runner/wasm_compiler.core.wasm` and so on). The keys come from jco's output, never from the byte source.
- `scripts/ensure-gen.ts` refuses vendored bytes that fail their pins, then rebuilds `gen/` when any recorded hash of
  either the js_runner or the pair (component, glue, core module, `wasmPin`) or the jco version differs, or a listed file
  is missing.
- The package's `files` gain `vendor/wasm-runner.pin.json`. The vendored wasm stays build input only, as for js_runner.
- The facts the drivers use from `wasm-runner.json` (frame magic and versions, `header_len` 52, the fuel and memory
  ranges, `max_component_bytes`, `runner_codes` and the whole `validate_trap` object) are constants in
  `src/wasm.ts`. A unit test reads `vendor/wasm-runner/wasm-runner.json` and fails when any differs, so a re-pin that
  changes one shows it in review. Generating them into `gen/` lost (Alternatives).
- No jco flag rewrites the pair and nothing patches it (ADR 0002, H9). The calibration at `3d3c8bea5` ran on jco
  1.41.0; the package pins 1.40.0. W0 moves the package to 1.41.0 in its own PR before W1 (ADR 0002 "jco bumps"), so
  the pair is transpiled by the jco its Node and workerd figures were measured through. If that bump changes a core
  module hash in `gen/integrity.js` or fails a test, the package stays on 1.40.0, and W1 stops if 1.40.0 cannot
  transpile the pair.

### 2. Loading

- One `RunnerSource` serves all three components. `{bytes(name)}` is asked for each core module by its key, so the
  default `fetch` next to the package and `nodeSource` need no change. `{modules}` (workerd) carries the pair's modules
  under the same keys.
- Each component loads on first need and never earlier: js_runner on the first JavaScript call, `wasm_runner` on the
  first wasm RUN, `wasm_compiler` on the first VALIDATE or recompile. The 5.2 MB compiler is never compiled by a process
  that only invokes.
- `compileModules` takes the integrity map of the component it loads. With `{bytes}` it hashes each module as today.
  With `{modules}` it checks that the component's own names are all present, and that the record holds no name outside
  the union of the three maps.
- A `{modules}` record that holds none of the pair's names gives a runner with no `wasm` member, so the core keeps
  answering `501` (section 4). One that holds some but not all of them throws `RunnerIntegrityError` from `createRunner`
  or `createPool`: a bundle with the runner build and no compiler needs a compile step outside the host, which #27
  leaves out.

### 3. The frame

The pair's contract, restated from `docs/reference/wasm-runner.md` at restactd
`3d3c8bea53b2a7d2b98766c140d4f2f53c89fa16` so the implementer can code against it without that repository (the
coordinator's call). Where this restatement and the pinned reference differ, the reference wins and this record is
corrected.

Both builds take the script runners' outer frame ("The frame"):

```text
0x52 0x41 | mode u8 | script length u32 LE | script | input
```

VALIDATE is mode `0x02`, to the compiler build. The script is the component and the input is empty. The answer is
one buffer, the envelope ("VALIDATE"):

```text
0x02                    envelope version
32 bytes                sha256 of the artifact
u32 LE                  import count
per import              u16 LE length, then that many bytes of UTF-8: the full name as declared,
                        version included (wasi:random/random@0.2.12), in declaration order, not de-duplicated
u32 LE                  function count
per function            u16 LE length, then that many bytes of UTF-8: <import name>#<function>
the rest                the artifact
```

The function list has one entry for each function an imported instance's type declares, in import order and then
declaration order, with the import name as the import list spells it. A bare type import carries no function and has
no entry. A component can declare a function it never calls, and it is listed all the same.

RUN is mode `0x01`, to the runtime build. The script is a 52-byte header and then the artifact; the input is the
verb's input ("RUN"):

```text
0x01                    header version
3 bytes                 reserved, all zero
32 bytes                expected sha256 of the artifact
u64 LE                  fuel, in [1, 100,000,000,000]
u64 LE                  memory in bytes, in [65,536, 536,870,912]
the rest                the artifact
```

Mode `0x03` (RUN HTTP) takes the same header and also links the verb to `request` and `response`. restact-js never
sends it (section 10), and never sets the JavaScript runner's option bit `0x80` on a wasm frame. In mode `0x01` the
runner answers `internal` to an artifact that imports `request` or `response`, before it builds a store. Once the store
exists, the runner lends the frame's fuel through `fuel.compose` at each compose and reports what is left through
`fuel.settle`, once, on every path ("RUN in order"; section 8).

VALIDATE links the component against the verb world the runtime build serves,
`plugin-object-compose-event-llm-http-handler`, so it accepts an import of `request` or `response` and leaves the
`http` declaration to the host (H16, section 5).

The codes a frame answers ("Errors"):

| Code                | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `internal`          | a malformed frame or header, the other build's mode or an unknown one, VALIDATE with input, a `0x01` RUN of an artifact that imports `request` or `response`, an artifact hash mismatch ("artifact integrity check failed"), an incompatible artifact ("artifact incompatible with this runner"), an artifact that cannot be loaded, an engine that cannot be set up; in VALIDATE, an import name or function entry over 65,535 bytes, or an import list that disagrees with the component's type |
| `invalid-component` | over 10 MiB; over 50,000 compiled units or 2048 instances; not a valid component; over restactd's pool limits; not the verb world; or over the compiler's 1024 MiB to compile, with the memory text below                                                                                                                                                                                                                                                                                         |
| `disallowed-import` | an import restactd refuses, or one the verb world lacks: "module imports forbidden interface '<name>'"                                                                                                                                                                                                                                                                                                                                                                                            |
| `cpu-budget`        | the inner verb ran out of fuel                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `memory-limit`      | the inner verb's memory or table growth was refused, or its wasm stack overflowed; outranks fuel                                                                                                                                                                                                                                                                                                                                                                                                  |
| `trap`              | any other trap of the inner verb                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `invalid-input`     | the inner verb returned `cpu-budget`, `memory-limit`, `trap` or `internal` that no forwarded import handed it in this frame: "the verb raised '<code>', a code only the host may raise: <message>"                                                                                                                                                                                                                                                                                                |

The runner mints `cpu-budget`, `memory-limit`, `trap` and `internal`; any other code a verb returns passes through
unchanged.

A VALIDATE that traps ("VALIDATE that traps", H14): the host captures the compiler's `wasi:cli/stderr`, at least the
first 4096 bytes, and never fails a write. The markers are `memory allocation of `, `out of memory` and
`capacity overflow`. The memory text is "compiling the component needs more memory than this host allows
(RESTACT_COMPILE_MAX_MEMORY_MB = 1024)" and the crash text is "the host could not compile the component".

| Outcome                                    | At deploy                                  | At a recompile of a stored component |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------ |
| a frame (envelope or refusal)              | as returned                                | as returned                          |
| a trap, and the capture holds a marker     | `400` `invalid-component`, the memory text | `500` `internal`, the crash text     |
| a trap with no marker, or nothing captured | `500` `internal`, the crash text           | `500` `internal`, the crash text     |
| the host's deadline or a platform kill     | the host's own answer                      | the host's own answer                |

`src/frame.ts` and a new `src/wasm.ts` implement it as pure functions:

- `encodeFrame(mode, script, input, maxScript = MAX_SOURCE_BYTES)`. js_runner calls are unchanged. The wasm drivers pass
  `MAX_COMPONENT_BYTES` (10 MiB, the pair's `max_component_bytes`) for VALIDATE and `52 + MAX_ARTIFACT_BYTES` for RUN.
  `MAX_ARTIFACT_BYTES` is 32 MiB: the calibration's largest artifact is 17.2 MB, for a component at the pair's own
  10 MiB limit, which is also the highest cap `wasmVerbs` admits (section 4). VALIDATE's input is always empty.
- `encodeRunHeader({ sha256, fuel, memory })` returns the 52-byte header above. It throws `TypeError` unless `sha256` is 64 lowercase hex
  digits, `fuel` is an integer in [1, 100,000,000,000] and `memory` an integer in [65,536, 536,870,912], so the driver
  never sends a header the runner would answer `internal`.
- `decodeEnvelope(buf)` returns `{ sha256, imports, functions, artifact }` or throws `TypeError`, decoding names and
  entries with `fatal: true`. It refuses a version other than 2, a short buffer, a count the remaining bytes cannot
  hold, a name or entry past the end, an entry with no `#`, and an empty artifact. The artifact is a copy, not a view
  of the frame result.
- `validateTrapAnswer(captured: Uint8Array)` maps a trapped VALIDATE to its deploy answer, the middle column above.

### 4. Package and core surfaces

Both package drivers gain a `wasm` member. Illustrative, not the implementation:

```ts
type WasmFailure = { code: string; message: string; minted: boolean };
type WasmDriver = {
  readonly pin: string; // sha256 of SHA256SUMS, from gen/integrity.js
  readonly maxComponentBytes: number; // the option below, or its default (section 9)
  readonly maxMemoryBytes: number; // the RUN header's ceiling, the option below or its default (section 9)
  validate(component: Uint8Array): Promise<
    | {
        ok: true;
        value: { sha256: string; imports: string[]; functions: string[]; artifact: Uint8Array };
      }
    | { ok: false; error: WasmFailure }
  >;
  invoke(
    run: { artifact: Uint8Array; sha256: string; memoryBytes: number },
    input: Uint8Array,
    opts: { deadlineMs: number; imports?: Imports; onLog?: (e: LogEntry) => void },
  ): Promise<{ ok: true; value: Uint8Array } | { ok: false; error: WasmFailure }>;
};
```

- Both drivers take a `wasmVerbs` option (Nathan, 2026-11-15), named so because `wasm` already names the byte source of
  `createRunner` and `createPool`:
  - `maxComponentBytes`: default 1 MiB in process, 2 MiB on the pool; an integer in [1, 10,485,760], the runner's own
    refusal above 10 MiB.
  - `maxMemoryBytes`: default 16 MiB in process (#44), 512 MiB on the pool; an integer in [65,536, 536,870,912], the
    RUN header's range.
  - `validateMs`, on the pool only: default 10,000; an integer in [1, 2,147,483,647], the timer's clamp. It bounds wasm
    VALIDATE and recompiles. The JavaScript `validate` keeps ADR 0003's fixed 10 s.

  A value outside its range or not an integer throws `TypeError` from `createRunner` or `createPool`, as `createCore`
  does for `basePath`. The options live on the driver alone and reach the core through `runner.wasm`, so the core and
  the runner never disagree about a cap.
- The core's structural `Runner` in `packages/core/src/types.ts` gains `readonly wasm?: { …the same shape… }`, typed
  structurally as the rest of it is, so the core still imports nothing from the runner. A runner without `wasm`, every
  test fake among them, keeps today's behaviour: `application/wasm` is `501`.
- `CoreOptions.artifacts` stays optional. The core accepts `application/wasm` only when `runner.wasm` and `artifacts`
  are both present and the VerbStore is writable; then `service.acceptedSourceLanguages` is
  `["application/wasm", "text/javascript"]` (ADR 0009 section 6; restactd's schema lists `application/wasm` first).
- The driver builds the header. `fuel` is the driver's constant (section 8), `sha256` and `memoryBytes` come from the
  core, which takes them from the verb record and its configuration only (H11).
- `invoke` never writes `run.artifact` and never transfers its buffer: the bytes can be the core's cached copy
  (section 6). In process the frame is a new buffer, and the pool posts the job as a structured clone.
- `VerbRecord` gains `componentSha256?: string` beside `artifactSha256` and `runnerPin` (ADR 0005, amended in the same
  change). The cache key needs the component's hash on every invocation; the core computes it once, at deploy, with
  WebCrypto, and stores it.
- No `invokeSync` or synchronous `validate` is added to `wasm`: nothing composes in process (ADR 0007, ADR 0010
  section 7). Section 7 records what in-process composition into a wasm verb will need.

### 5. Deploy

`POST /v1/modules` and `PUT …:verb/code` with `Content-Type: application/wasm`, in `verbs.ts`. The answers come in
the order a JavaScript deploy gives them, and VALIDATE runs only for a caller who may write the route (the
coordinator's call):

1. Every refusal of today that depends on the request alone, in today's order (ADR 0009, ADR 0010, ADR 0011). For a
   wasm upload two refusals join the `501`s: `http=true` is `501` (`unsupported-feature`) naming `http` (section 10),
   and `mem_mb` is never `501`: any positive integer is accepted and clamped to `runner.wasm.maxMemoryBytes`, stored as
   `capabilities.maxMemoryBytes`, since the RUN header enforces any value from 64 KiB up. `fuel` stays `501` naming it
   (section 8). The body is read with the cap `min(maxObjectBytes, runner.wasm.maxComponentBytes)`; nothing is decided
   on it yet.
2. One `get` of the definition at the route, and the authority decision against it, as `register` makes it today
   (ADR 0005 steps 2 and 3): `403` for a caller the existing verb's policy refuses, `404` where a property write finds
   nothing. A refused caller's request never reaches VALIDATE. A `PUT …:verb/code` that the decision admits, on a
   record whose declarations hold `httpVerb`, is then `501` (`unsupported-feature`) naming `http` (section 10).
3. A body over the cap is `413`, as an oversized JavaScript source is (ADR 0009 section 4). It is not validated.
4. VALIDATE, at most once per request: the first attempt that passes 2 and 3 runs it, and a later attempt reuses its
   outcome. The outcomes:

   | VALIDATE outcome                                            | Deploy answer                                                                   |
   | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
   | an envelope                                                 | continue at 5                                                                   |
   | `disallowed-import`                                         | `403` `disallowed-import`, the runner's detail (§capabilities, l.1202-1206)     |
   | `invalid-component`                                         | `400` `invalid-component`, the runner's detail (l.1805)                         |
   | `internal`, or any other code                               | `500` `internal`, fixed detail                                                  |
   | a trap whose stderr capture holds a marker                  | `400` `invalid-component`, restactd's memory text (H14)                         |
   | a trap with no marker, or nothing captured                  | `500` `internal`, "the host could not compile the component" (H14)              |
   | the pool's `validateMs`                                     | `504` `timeout`: the server's own deadline for the request passed (l.1272-1273) |
   | the VALIDATE queue full, the pool closed, or a load failure | `503` `unavailable`, or `500` for an integrity failure (`loadFailure`)          |
   | workerd's platform limit                                    | the platform's answer; nothing reaches the core                                 |

   The runner's detail is kept to 1024 characters: it can quote an import name from the component.
5. The host's own checks on the import and function lists (H8), in this order. Each names the first entry it refuses,
   as the component declares it. An interface is matched as `<namespace>:<package>/<interface>` with the `@version`
   stripped, across every entry, so `@0.1.1`, `@0.1.0+x` and a second import of one interface are all caught.
   1. The core implements `host`, `compose`, `object` and `types` of `rest-act:plugin@0.1.0`, and `request` and
      `response` for JavaScript verbs only. It does not implement `identity` (no `caller-identity`), `event`, or `llm`
      (no connector). An import of any of those three is `403` `disallowed-import` with the runner's wording, "module
      imports forbidden interface '<name>'" (l.1202-1206). These come first, where H16 puts the `llm` connector
      check.
   2. An import of `request` or `response` (H16). Where `verb-http-handler` is not advertised it is `403`
      `disallowed-import` with the same wording (H l.224-226). Where it is advertised it is `400` `invalid-input`
      naming `http`, "the component imports <name> but is deployed without the http parameter (http=true)"
      (H l.299-301): a wasm deploy that reaches this step never declares `http` (step 1, section 10).
   3. A function entry for a separately tokened method the core does not implement (H15, l.1202-1206). On
      `rest-act:plugin/object` those are `get-bytes` and `get-bytes-at` (`object-binary`), `set-bytes` and
      `set-bytes-at` (`object-binary-write`) and `query` (`verb-object-query`). The answer is `403`
      `disallowed-import`, "module imports forbidden method '<entry>'". `path`, `set-at-if`, `remove` and `remove-at`
      are implemented (ADR 0013 section 1) though their tokens are not yet advertised, which l.1204-1206 allows, so a
      component that declares them is accepted, as a JavaScript verb may call them.

   A detail that quotes a name or an entry from the component is kept to 1024 characters. `wasi:` imports are the
   compiler's to judge. A `compose` import on a core that does not advertise `composition` is accepted, as
   l.1204-1206 allows, and its calls answer as ADR 0010 section 6 says.
6. The component's sha256, computed by the core with WebCrypto on its own copy of the bytes.
7. `artifacts.put("<componentSha256>:<pin>", artifact)`, once per request. A failure is `503` and deploys nothing: a
   verb whose artifact never reached the store would compile on its first invocation, which on workerd is the cost
   section 7 avoids at deploy. After the put succeeds, the core's artifact cache keeps the artifact under the same key
   (section 6).
8. The conditional write at the version step 2 read (ADR 0005 steps 4 and 5). `false` means the definition moved: the
   core reads it again and decides authority again from step 2, without validating or putting again, and after three
   attempts answers `409`. The record holds `lang: "application/wasm"`, `code` (the component), `componentSha256`,
   `artifactSha256` from the envelope, `runnerPin` from `runner.wasm.pin`, and in its declarations
   `imports`: the sorted, unversioned `rest-act:plugin/<name>` ids the component imports, `types` excluded. The other
   declarations are those of a JavaScript deploy.

Replacement:

- `PUT …:verb/code` writes `code`, `lang`, the three hashes and `imports` together, and keeps the other declarations
  (§deployment, l.1100-1101). `imports` belongs to the code, as the hashes do: `replaced()` drops all four when the new
  code is JavaScript, and a stored `capabilities.maxMemoryBytes` stays as declared.
- `POST /v1/modules` over an existing route re-declares everything, as today.
- These two are the only writes that set a verb's code or its `http` declaration, so step 5's H16 check runs on every
  such write of a component.
- `GET …:verb/code` serves the stored component, `Content-Type: application/wasm`, through `outputHeaders` as today.
- `DELETE …:verb/code` deletes the record. The artifact stays in the ArtifactStore; eviction is the store's.

Discovery and `meta` for a verb whose declarations hold `imports`:

- `capabilities.interfaces` is the list ADR 0010 section 7 computes for a JavaScript verb, filtered to the ids in
  `imports`. `object` stays unlisted for both languages until ADR 0013's Q1. `imports` itself is never shown, as
  `grants` is not.
- `capabilities.maxMemoryBytes` is always shown: the stored value, or 32 MiB when none is stored, clamped to
  `runner.wasm.maxMemoryBytes`. It is what the header carries, so a record written on the pool and served in process
  shows what that process enforces.
- No `world` and no `maxComputeUnits` (section 8).

### 6. Invoke

In `runVerb`, after authority, `requires`, the tree admission and the input read, for a record whose `lang` is
`application/wasm`:

- A core without `runner.wasm` or `artifacts`, such as one sharing a store with a Node core, answers `501`
  (`unsupported-feature`) with the detail "the verb needs application/wasm, which this server does not run".
- A record whose declarations hold `httpVerb` answers `501` (`unsupported-feature`) with the detail "the verb is an
  application/wasm HTTP verb, which this server does not run", on every entry, before its artifact is read or compiled.
  restact-js never writes such a record (section 5); it comes from a store shared with another host, and H17 would run
  it in mode `0x03` (section 10). Where `verb-http-handler` is not advertised, today's `501` naming that token answers
  first (ADR 0011).
- The key is `<componentSha256>:<runner.wasm.pin>`. When the record's `runnerPin` equals the pin and it holds
  `artifactSha256` and `componentSha256`, the artifact comes from the artifact cache below, or on a miss from the
  ArtifactStore, and the cache then keeps it. A store failure is `503`.
- Recompile, when the pin differs, a hash is missing or the read misses:
  - One VALIDATE per key per process at a time: concurrent invocations of the same key await one promise.
  - On the pool a recompile waits in the deploy VALIDATE queue, with the same bound: one running, eight waiting (the
    coordinator's call). A flood of deploys can therefore make an invocation that needs a recompile answer `503`, and a
    flood of recompiles can do the same to deploys; neither touches invocations whose artifact is cached.
  - The answers. A refusal (`disallowed-import`, `invalid-component`) is `500` `verb-unlinkable`: the stored verb no
    longer links against this host and nothing ran (l.1806). A trap, either kind, is `500` `internal` (the recompile
    column of section 3). The queue full, the pool closed, or a load failure that may pass is `503` `unavailable`, as at
    deploy; an integrity failure of the pair is `500`. `validateMs` is `504`. Any other failure is `500` `internal`.
  - The artifact is put under the key, and the cache keeps it whether or not the put succeeds, since the paired
    compiler produced it in this invocation. A put failure is ignored: the run uses the fresh artifact, and the next
    invocation in another process or isolate recompiles.
  - On a writable VerbStore the core writes the record back with `put(rec', rec.version)`, where `rec'` is the record
    with `artifactSha256` from the envelope, `runnerPin` set to the pin and `componentSha256` filled in. `false` means
    the record moved: the core reads it once more, and writes again at the new version only when the stored
    `componentSha256` is still the one it compiled and its pin is still not current. It never writes a third time and
    never touches `code`, `owner`, `policy` or other declarations. A write failure is ignored, as a put failure is.
  - On a VerbStore without conditional writes (`atomicConditional` false, or no `put`) nothing is written. Every
    invocation of that verb recompiles until the out-of-band tooling that writes the store records the new pin. The core
    README states the cost, and `createCore` already warns about such a store.
  - The run after a recompile uses the envelope's `sha256` as the expected hash. It came from the paired compiler's
    VALIDATE of this component in this invocation, which H2 and H3 allow.
- The memory is the stored `capabilities.maxMemoryBytes` when it is a positive safe integer, otherwise 32 MiB (H13),
  then clamped to [64 KiB, `runner.wasm.maxMemoryBytes`], which is 16 MiB in process by default (section 9).
- The imports are `runVerb`'s, restricted to the interfaces in the record's `imports`: a component cannot call an
  interface it did not import, and the core supplies none it did not grant (H5). Withholding by `compose=deny` and
  `object=deny` is unchanged. The verb's compose reaches the core's compose import through the runner build's
  `fuel.compose` (section 11), so it is decided for the caller as a JavaScript parent's is.
- The deadline is today's: the verb's wall limit, or what is left of the tree's. A recompile is host work before the
  runner call and does not count against it, as store reads do not (ADR 0009 section 4); the deadline is measured
  after it, so a recompile that outlasts a child's share of the tree answers `504` unrun.
- The outcome goes through today's code: `settle` at the root, the frame's refusal record in a composed child, `HARD`
  for HTTP frames. The wasm driver's minted set is the runner's `runner_codes`: `cpu-budget` (429), `memory-limit`
  (507), `trap` (500) and `internal` (500), each attested by the runner (H7). `invalid-input` for a forged code is
  minted false and settles `422`. Any other code is the verb's and passes `settle`'s reserved-code gate. A trap of the
  outer runner instance is `trap`, a stack overflow `memory-limit`, as for js_runner (ADR 0003). An integrity mismatch
  is the runner's `internal`, `500` (ADR 0005 as amended).

The artifact cache (Nathan, 2026-11-19). A SQL store moves the whole artifact over its connection on every read, one
query per MiB on D1 (ADR 0016 section 6), so the core keeps the artifacts it used last in memory, in front of the
ArtifactStore:

- There is one cache per `createCore` call. That is one per isolate on workerd for a core created at module scope, and
  one per process on Node, Deno and Bun. On the pool it sits on the main thread with the core, which reads the
  artifact and hands it to `wasm.invoke`; the job carries a copy to the worker, and no worker keeps an artifact
  (section 7).
- `CoreOptions.artifactCacheBytes` bounds it by the bytes of the artifacts it holds: default 8 MiB, any non-negative
  safe integer, `0` for no cache, otherwise `TypeError` from `createCore`. It is a core option because the cache fronts
  the core's store. The core cannot tell which runtime it runs on (#44), so the default has to fit beside the runner in
  a workerd isolate (section 9).
- The key is the store's key, `<componentSha256>:<pin>`, as H2 requires of a cache. Eviction is least recently used,
  by bytes: a hit makes its entry the most recent, and an insert evicts the least recent entries until the new one
  fits. An artifact larger than the bound is never kept.
- The cache takes an artifact after a deploy's put succeeds (section 5 step 7), after a store read, and after a
  recompile. It holds bytes only, never a pending read, so concurrent misses each read the store, and on workerd no
  request waits on another request's I/O.
- A RUN whose outcome is the runner's minted `internal` drops its key. A planted or damaged store entry that a read
  brought into the cache costs the one RUN whose hash check refuses it (H3), as it would with no cache, and the next
  invocation reads the store again.
- A re-pin changes the pin in every key, so the old entries are never hit again and age out. Compiles are deterministic
  (restactd "Determinism"), so every record of one component at one pin names the same artifact and no entry disagrees
  with a current record. A record whose pin is stale never reads the cache; it recompiles as above.
- The cache never stands in for the ArtifactStore: a core without one still answers `501` to a wasm upload (section 4,
  ADR 0005).

### 7. Drivers and composition

| Runtime                          | Driver     | VALIDATE runs                        | RUN runs                            | What preempts (H6)                                     |
| -------------------------------- | ---------- | ------------------------------------ | ----------------------------------- | ------------------------------------------------------ |
| Node 22 and 24                   | pool       | a dedicated worker, terminated after | a pool worker, as a JavaScript verb | `validateMs`; the verb deadline by `terminate()`; fuel |
| workerd                          | in process | the request isolate                  | the request isolate                 | the platform CPU limit; fuel                           |
| Node without the pool, Deno, Bun | in process | the calling thread                   | the calling thread                  | fuel only; nothing preempts the compile                |

Browsers load the in-process driver too and are untested. No Dynamic Workers driver exists.

The pool:

- `wasm.validate` spawns a worker for the one call and terminates it when the call settles, so a compile that reached
  the compiler's 1024 MiB maximum returns its memory and the compiler never shares a thread with a verb. At most one
  wasm VALIDATE, deploy or recompile, runs per pool under `validateMs`, with up to eight waiting in their own queue; a
  ninth is `unavailable`. That worker is the
  one above `maxWorkers`, so a deepest tree still fits (ADR 0003).
- `wasm.invoke` is a job like a JavaScript call, on any worker. The main thread compiles each component's modules once
  and posts them with the first job that needs them; a worker keeps them. The job carries the verb's artifact as a
  copy, which the worker drops when the job settles; the core's artifact cache stays on the main thread (section 6).
- Each RUN instantiates a fresh runner instance and each VALIDATE a fresh compiler instance (H4). No spare is kept
  unless the instantiate bench of ADR 0003 misses its pass mark (median 5 ms, p99 20 ms) for the runner build.

In process, `wasm.validate` instantiates the compiler synchronously from the compiled modules and blocks the thread
for the compile; `wasm.invoke` does the same for the runner build. The deadline is checked at every forwarded import,
in the clock stubs and after return, as for a JavaScript verb, and a late result becomes `timeout` (ADR 0003). A loop
that calls nothing ends at the fuel cap.

The `createCore` warning for a writable VerbStore and a runner that does not preempt stays as it is. Its advice, the
pool for untrusted verbs, is restactd's for wasm verbs too: an escaped verb on a driver that cannot preempt runs until
something outside the process stops it ("What Tier 2 means").

Composition, the pool only (ADR 0010):

- Into a wasm verb: the compose import runs on the main thread, `runVerb` resolves a wasm child, reads its artifact
  from any ArtifactStore, may recompile, and posts the RUN to another worker.
- Out of a wasm verb: the runner build answers the verb's `compose.invoke` through its own
  `restactd:wasm-runner/fuel@0.1.0` import. The driver's `fuel.compose` is `Call.dispatch` of `compose.invoke` with the
  tree's `remainingMs`, then the bridge, as for a JavaScript parent, and it gives the parent back the fuel it lent
  (section 8).
- In process nothing composes. When ADR 0007's condition is met, a child into a wasm verb will also need a `sync`
  ArtifactStore and a synchronous `wasm` entry; the hash needs nothing, since the runner checks it.

### 8. Fuel

restact-js enforces a compute limit only as composition rule 3 allows a sequential server (l.1310-1323): a fixed cap
inside the runner for each invocation, no `maxComputeUnits` anywhere (l.1946-1951), and `fuel` refused `501` at deploy
(l.1085-1089), since the cap is not one a deployer sets. Against the pair that is restactd's per-frame mode ("Per-frame
mode", H18), not the ledger of "Sharing fuel across a composition tree":

- `fuel.compose(verb, input, lent)` answers with the compose reply and `back` equal to `lent`, and `fuel.settle`
  does nothing. A composed wasm child runs on its own `WASM_FUEL`, and its parent resumes with the fuel it held when it
  composed.
- Rule 3's conditions for that hold where restact-js composes, on the pool only (section 7): a parent's worker waits
  while its child runs, so frames run one at a time, and `terminate()` ends a running frame when the tree's deadline
  passes (H6). The tree's deadline bounds the tree's compute; fuel only ends a frame sooner.
- H19 allows `maxComputeUnits` only with the ledger, and only when every frame of a tree draws on its one pool in one
  unit. A restact-js tree can hold JavaScript frames, metered in js_runner's interrupt ticks, which report no use, so
  a ledger would bound the wasm frames alone and still advertise nothing.
- The header's fuel comes from the driver's configuration alone (H11).
- `WASM_FUEL = 2,835,000,000`, a constant of `src/wasm.ts` that every wasm RUN carries (the rule checked, Nathan,
  2026-11-15). It is the lowest published fuel rate, 1.89e8 per second (workerd, a verb that branches to itself;
  restactd "The cost of a RUN", `published.fuel_per_second`), times 30 s, times one half. 30 s is the core's
  wall-limit ceiling and Workers' default CPU limit on a paid plan, 30,000 ms, configurable up to 300,000 through
  `limits.cpu_ms`, with 10 ms on the free plan (<https://developers.cloudflare.com/workers/platform/limits/>). On
  workerd a loop that calls nothing therefore ends `cpu-budget` after at most 15 s of measured-rate CPU, before the
  platform's kill (H6).
- The rates at `3d3c8bea5` were measured on the pair section 1 requires, on Wasmtime 50.0.2 (restactd "What was
  measured"). W1 recomputes the figure from the vendored release's `published.fuel_per_second` before it vendors, and a
  lower rate lowers the constant.
- On the pool the verb deadline fires first for any wall limit up to about 12.7 s at Node's slowest measured rate,
  2.22e8 per second, so a loop under the 2 s default ends `504`, as today. `CORE/LIM-02` stays a WARN, and
  `CORE/LIM-04` keeps its `504`.
- A re-pin re-reads the calibration (restactd D13). A host-import-heavy loop burns less fuel per second than was
  measured and can still meet workerd's platform limit (Consequences).
- Tests set a smaller fuel through an internal, untyped `__wasmFuel` driver option, as `__crashFirstWorker` is
  internal to `createPool`.

### 9. Size and memory

The component size cap is configurable, with a lower default (Nathan, 2026-11-15), through `wasmVerbs` (section 4).
The defaults, against the calibration at `3d3c8bea5` (restactd "Compiling ordinary code", "Size caps and function
caps"), which W1 reads again from the release it vendors:

- In process, workerd included: 1 MiB. An ordinary 1 MiB component peaks at 20.2 MiB and the 1.01 MB js_runner at
  36.1 MiB, in 2.20 s and 3.05 s on workerd: inside a 128 MB isolate with the 13 MiB baseline, and inside a 30 s CPU
  limit. The 16 KiB budget pair for adversarial shapes is not adopted: over every count-accepted shape "no size cap
  fits" any budget below 2 GiB, so a cap cannot buy that bound (H12).
- The Node pool: 2 MiB, in place of the 4 MiB of 2026-11-11. An ordinary 2 MiB component compiles in 4.68 s on Node
  on the calibration's machine, half the 10 s `validateMs` default. A 4 MiB one takes 9.42 s, at the limit.
- A raised cap needs a raised `validateMs`, sized from the published compile times: the fitted line is 1.7 ms plus
  0.0023 ms per byte, native; Node took 1.25 to 1.50 times the native time on the code-heavy points. Twice the Node
  time at the cap is a fair limit, so 4 MiB wants about 20,000 ms and the runner's own 10 MiB about 50,000 ms. The
  runner README carries the table. The option cannot go above 10 MiB, where VALIDATE refuses the component anyway.
- `maxObjectBytes` still caps the body, so with its 1 MiB default both caps are 1 MiB until an operator raises it
  (section 5).
- A D1 VerbStore bounds the component (Nathan, 2026-11-19). The component is the verb record's `code`, one row, and a
  D1 row holds at most 2,000,000 bytes together with the record's keys, declarations, policy and `extra` (ADR 0016
  sections 3 and 7). The size options promise no more than that on Workers: the body cap is the smaller of
  `maxObjectBytes` and `maxComponentBytes` (section 5), and `maxObjectBytes`, whose 1 MiB default fits the row, is the
  bound ADR 0016 already gives a D1 host for objects and JavaScript code. The runner and core READMEs say that on D1
  `maxObjectBytes` stays at or under its default. A component the row cannot hold answers `503` after its VALIDATE and
  its artifact put, and that artifact stays in the store as an orphan. At the default that takes a verb whose policy,
  which `maxObjectBytes` also caps, is near 1 MiB as well; a host that raises `maxObjectBytes` toward 2 MB meets it
  with the component alone. No store interface declares a row limit, and this record adds none (Alternatives).

Memory (Nathan, 2026-11-15; the in-process figure is his ruling on #44): the header carries 32 MiB unless the verb
declared another `mem_mb` (H13), clamped to the driver's ceiling. The ceiling is 512 MiB on the pool and 16 MiB in
process, on workerd, Deno, Bun and Node without the pool alike, configurable through `wasmVerbs.maxMemoryBytes` from
64 KiB up to the header's 512 MiB. The "512 MiB on Node" of the 2026-11-11 comment and restactd#1262 sat next to
"restact-js can meet H6 only on the Node pool", so it means the pool.

- One default serves every in-process runtime, because the runner cannot reliably tell that it is on workerd.
- The in-process ceiling is low because the outer runner instance can need about four times the cap plus three copies
  of the artifact (restactd "Memory"), on the thread that serves every other request, with nothing to preempt it. At
  16 MiB the worst growth pattern, a page at a time from 127 or 255 pages, peaks at about 59 MiB of inner memory. With
  the runner's own use, three copies of the artifact and a 12 MiB input held twice, that is about 105 MiB, under
  workerd's 128 MB isolate limit, and about 113 MiB with the default artifact cache (section 6). At 32 MiB it is about
  165 MiB. These are estimates from restactd's figures, not measurements.
- A verb is clamped, not refused. One that declares a larger `mem_mb`, or none and so 32 MiB, runs at the ceiling, and
  discovery shows the clamped `capabilities.maxMemoryBytes` (section 5). Conformance runs on the pool and is unaffected.
- The runner README says that a ceiling above 16 MiB on workerd can have the isolate killed under the worst growth
  pattern, and gives the factor of four. #44's test grows a verb a page at a time to the ceiling and runs it to
  completion on workerd (Tests).

### 10. HTTP verbs

HTTP verbs uploaded as components, which run in frame mode `0x03` (H17), are not part of #27 and are tracked by #174
(Nathan, 2026-11-17). Until #174 lands:

- `http=true` with `application/wasm` is `501` naming `http` (section 5 step 1), and so is a `PUT …:verb/code` of a
  component over a record that holds `httpVerb` (section 5 step 2).
- VALIDATE accepts a component that imports `request` or `response`, and the core applies H16 to it (section 5
  step 5): `403` `disallowed-import` where `verb-http-handler` is not advertised, as H l.224-226 requires, and `400`
  `invalid-input` naming `http` where it is, as H l.299-301 requires. Both are deploy-side checks on the import list
  and belong to #27: without them such a component would deploy, and every invocation of it would answer `500` from
  the runner's mode `0x01` refusal.
- A stored wasm record that holds `httpVerb` answers `501` before it runs (section 6), so restact-js never runs an
  HTTP verb in mode `0x01`.
- Every RUN is mode `0x01`. The runner build's `request` and `response` imports are bound to stand-ins that refuse
  every call (section 11), which the contract allows a host that runs no HTTP verbs on the pair ("The runtime build's
  imports"). Mode `0x01` never links them into a verb.

The gap that remains is on a core configured with `httpVerbs`: the HTTP Verbs draft expects a server that advertises
`verb-http-handler` to deploy and run a component HTTP verb, and restact-js answers `501` naming `http`. #174 closes
it with mode `0x03`, `request` and `response` bound to each RUN's own frame state, and the HTTP frame outcome rules
(H17).

### 11. WASI and plugin imports

`createWasiStubs` serves the runtime build and the compiler as it serves js_runner, with these additions:

- `wasi:random/random` (`getRandomBytes`, `getRandomU64`) and `wasi:random/insecure` (`getInsecureRandomBytes`,
  `getInsecureRandomU64`), from `crypto.getRandomValues`. A request above 65,536 bytes throws, which traps the
  instance: the runner caps every forwarded call at 64 KiB, so a larger one is not the pinned runner.
- A `capture` mode for VALIDATE: stderr bytes go to a buffer of the first 4096 bytes (`stderr_capture_bytes`) and never
  to `onLog`; a write never fails for its size, past 4096 bytes the rest is dropped, and it throws once the deadline
  is spent. `validateTrapAnswer` looks for the three markers in it.
- These stubs check the deadline first and throw once it is spent: stdout and stderr writes, `host.log`, the clocks,
  `subscribeDuration` and the four random functions.
- Everything else is reused: the empty environment, no preopens, stdin at end, stdout dropped, `exit` throwing, clocks
  through `tick()`, and `poll` and `subscribeDuration` always ready, so a verb's clock wait returns at once as a
  JavaScript verb's does.
- jco reads the import object's keys without their `@version` suffix (`load.ts`), so the same object serves WASI
  0.2.12.
- The runtime build imports seven `rest-act:plugin` interfaces, `host`, `object`, `event`, `llm`, `identity`,
  `request` and `response`, besides `types`, which has no functions, and `restactd:wasm-runner/fuel@0.1.0` in place of
  `compose`. A host must provide every one of them to instantiate the runtime build ("The runtime build's imports"),
  so every one is bound on every RUN, whatever the verb imports.
- `host.log` is the stubs' own. The other six are wired by today's `wire()`, which sends each call to
  `Call.dispatch`, with a function list of the runtime build's own, typed against its jco typings: its `object` also
  declares `setBytes` and `setBytesAt`, which js_runner's pinned WIT and `pluginFunctions` lack. The core never
  supplies `setBytes`, `setBytesAt`, `request`, `response`, `event`, `llm` or `identity` to a wasm verb, so a call
  meets `Call.dispatch`'s `unsupported-feature` refusal. A deployed verb cannot make one: section 5 refuses the import
  or the method, and mode `0x01` never links `request` and `response`. A re-pin that changes the runtime build's
  imports changes the typings, so the binding follows it before the pin lands (restactd "Version policy").
- `fuel` is the driver's own. `compose(verb, input, lent)` sends `compose.invoke` through `Call.dispatch`, as a
  JavaScript verb's compose goes, and returns `{ reply, back: lent }`. `reply` takes jco's form of a `result` inside a
  record, `{ tag: "ok", val }` or `{ tag: "err", val }`. A refusal is returned there and recorded as handed, as a
  thrown refusal is today. It is never thrown, since a throw from a function with no result type aborts the RUN
  (`load.ts`). A recorded host failure or the deadline still aborts it, as for any import. `lent` and `back` are u64,
  so bigints. `settle(left)` does nothing (section 8) and is always bound (H5).

## Threat model

| Attacker controls                                   | Gains                                                                                                                                                                  | Why it stays within the caller's authority                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| an uploaded component, as an authenticated deployer | seconds of compile CPU and up to 1024 MiB in one compiler instance; on workerd, an isolate killed by its memory limit                                                  | VALIDATE runs only after the write decision admits the caller at that route, as for a JavaScript deploy, so a caller refused at an existing verb compiles nothing there; an empty route admits any authenticated caller, as it does today; the compiler instance is fresh (H4), has inert WASI and no plugin imports, and on the pool runs in a worker terminated after the call, one at a time                                                                                                                                                                             |
| the same component, if it subverts the compiler     | an envelope of its choice, so its artifact is deserialized                                                                                                             | the import and function lists can only name what a deployer could import; the core refuses `identity`, `event`, `llm`, `request`, `response` and the tokened methods it does not implement, and supplies only `host`, `compose` and `object`, each decided for the caller; a list that hides an import or a method gains nothing, since the core supplies only what the record's `imports` names, an unimplemented method answers `unsupported-feature`, and mode `0x01` refuses an artifact that imports `request` or `response`; the result is the escaped-verb row below |
| a verb at run time                                  | `WASM_FUEL` in each frame it runs or composes, its memory up to the header's cap, forged codes                                                                         | imports are forwarded as the caller with the recorded grants, its compose through `fuel.compose` among them (H5); a composed tree's compute is bounded by the tree's deadline, which ends a running frame on the pool (rule 3); the verb cannot import `restactd:wasm-runner/fuel`, which the runner's allowlist refuses at VALIDATE and on every RUN; a forged runner code becomes `invalid-input` in the runner; nothing survives the instance                                                                                                                            |
| a verb that escapes Pulley (Tier 2)                 | one runner instance: CPU to the deadline on the pool, to the platform limit on workerd, unbounded in process; up to the runner's 2112 MiB maximum; forged runner codes | it still reaches the host only through the forwarded imports, decided for the caller; a forged `cpu-budget` or `internal` changes only its own answer; a forged `lent` or `settle` changes nothing, since `back` is the `lent` it sent and `settle` is ignored                                                                                                                                                                                                                                                                                                              |
| a request                                           | the input, which verb runs, and so which artifacts the core's cache holds                                                                                              | the input is capped at 12 MiB; a recompile happens only after the execute decision, once per key per process at a time, in the bounded VALIDATE queue; the cache is bounded by `artifactCacheBytes`, and evicting an entry costs a store read, never a wrong artifact, since a cached artifact runs only under the hash the invoking record holds (H3)                                                                                                                                                                                                                      |
| whoever can write the ArtifactStore                 | misses, and `500` until a redeploy rewrites the entry                                                                                                                  | the runner hashes its own copy of the bytes before it deserializes them, against the hash the VerbStore records; an entry the runner refuses leaves the core's cache after that RUN, so the cache never holds a planted artifact longer than the store does                                                                                                                                                                                                                                                                                                                 |
| whoever can write the VerbStore                     | everything, as today                                                                                                                                                   | it already holds every verb's code, owner and policy (ADR 0005)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

None of these gives a component, a verb, a value or a caller authority beyond the caller's. Most of what is left is
availability, which the embedder's quotas govern (§security).

## Runtimes

Node 22 and 24 run the full suite on the pool and in process. Deno, Bun and workerd run the smoke tests with one deploy
and one invocation of a small fixture; workerd loads the pair as `{modules}`, and its bundle carries the pair's
modules. Browsers are untested. The workerd bundle grows by about 6 MB of modules, inside the paid plan's size limit.

## Alternatives considered

- A migration step at re-pin: decided against on 2026-11-15 (Nathan). It needs store access at release time, and the
  invoke-time rewrite is idempotent (H10).
- Accepting `fuel` per verb: a declared `fuel` must be reflected in discovery (l.1039-1041) as `maxComputeUnits`, which
  H19 allows only with H18's ledger and every frame of a tree in its one pool, and JavaScript frames report no use.
  Under a per-invocation cap with no `maxComputeUnits` a declared `fuel` has no member to be reflected in. The
  conformance setup's `conf:slow&fuel=` is the cost: the harness keeps deploying the fixtures itself.
- H18's ledger in place of per-frame mode: it would bound a tree's wasm frames and nothing else, since JavaScript
  frames report no use, so it advertises nothing (H19) and accepts no `fuel`, and it adds per-tree fuel bookkeeping to
  a composition that knows nothing of fuel. The tree's deadline already bounds the tree on the pool.
- H15 against the advertised tokens in place of the implemented methods: `path`, `set-at-if`, `remove` and
  `remove-at` would be refused for a wasm verb while a JavaScript verb calls them, and l.1204-1206 lets a server accept
  a method it implements and does not advertise.
- H16 in #174 with mode `0x03`: VALIDATE no longer refuses `request` and `response`, so until #174 lands a component
  that imports them would deploy on a core without `httpVerbs`, against H l.224-226, and answer `500` on every
  invocation.
- Keeping the `nightly-20261115` pair: its envelope has no function list, so H15 would need a component parser in the
  core, which the 2026-11-11 decision rules out, and its runtime build imports `compose` with no fuel, which the next
  re-pin changes under the drivers (Nathan, 2026-11-17).
- Fuel proportional to the verb's wall limit: `conf:slow`, 300 ms, would end `429` and `CORE/LIM-04` would fail; the cap
  would also become one a deployer sets through `wall_ms`, which l.1085-1089 makes a `fuel` question.
- The pair's maximum fuel, 1e11: a loop on workerd would end in a platform kill, not `cpu-budget`.
- The core hashing the artifact before the frame: decided against on 2026-11-11. WebCrypto cannot run in a synchronous
  child, and the runner hashes the copy it deserializes.
- Self-healing on an integrity failure: it means matching the runner's message text, and a redeploy heals the entry.
- Parsing components in the core: decided against on 2026-11-11; the envelope carries the import and function lists.
- Committing restactd's conformance fixtures as test fixtures: they are build outputs of a private repository and
  would become public with this one. Fixtures built from WAT here are reviewable source and can be hostile.
- Building the fixtures with `cargo-component` in a restactd checkout for local conformance: a second toolchain, when
  the nightly tarball already carries them.
- The JavaScript ports as a second conformance run: two expected lists, and ports drift from their fixtures (ADR 0008).
- The pair's files at the root of `gen/`: jco's typings for the pair would overwrite js_runner's.
- Generating the `wasm-runner.json` facts into `gen/`: a changed marker or limit would reach the deploy mapping without
  review.
- VALIDATE on any pool worker: a 1 GiB compile peak stays in a worker that later runs verbs.
- VALIDATE before the store read, as a refusal that depends on the bytes alone: any
  authenticated caller could make the server compile at a route it may not write, and its answers would come in
  another order than a JavaScript deploy's.
- Fixed caps, 4 MiB on Node under a 10 s validate limit (the 2026-11-11 plan): the calibration puts an ordinary 4 MiB
  compile at the limit. Configurable caps with lower defaults replaced it (Nathan, 2026-11-15).
- A separate queue for recompiles: a flood of deploys could not delay a recompile, but two compiles could then run at
  once and the pool's compile memory would double.
- A per-isolate artifact cache when no ArtifactStore is given: ADR 0005 rejected it; such a core refuses wasm instead.
- No cache in front of the ArtifactStore: every invocation of a wasm verb on a SQL store would move its whole artifact
  over the connection, on D1 one query per MiB at about 0.3 s per MiB through miniflare, against the free plan's 50
  queries per invocation (ADR 0016 section 6).
- A cache bounded by its number of entries: artifacts range from kilobytes to 17.2 MB, so a count bounds nothing a
  workerd isolate can rely on.
- A fixed cache bound with no option: a figure that fits beside the runner in a workerd isolate is small for a Node
  host, and the core cannot tell which runtime it runs on.
- A cache in each pool worker, posted once as the runner's modules are: every worker would keep its own copies, which
  multiplies the memory by `maxWorkers` to save a copy the job makes anyway.
- One store read per key at a time, as for VALIDATE: on workerd a request would wait on another request's I/O.
- Serving a stale record on a read-only store from the cache: the run header would carry a hash that no record holds,
  from an earlier invocation's VALIDATE, where section 6 lets only the invocation that compiled use the envelope's hash.
  Such a store keeps recompiling on every call.
- A row limit declared by the store, such as an optional `VerbStore.maxCodeBytes` folded into the body cap, so that a
  D1 deploy over the row answers `413` before its VALIDATE: it adds a member to ADR 0005's seam that every store
  implements, and the figure would still be approximate, since the row also holds the declarations and the policy.
  ADR 0016 bounds objects, JavaScript code and key lengths on D1 through the core's own options and its README, and
  `maxObjectBytes` already caps every component. What the choice costs is a misconfigured D1 host's `503` after a
  compile, with an orphaned artifact.
- Refusing to run a verb whose pin is stale on a read-only VerbStore: every verb would answer `500` at each re-pin until
  the tooling caught up.

## Consequences

- restact-js meets §languages on the pool and in process wherever a runner has `wasm` and the core has an
  ArtifactStore.
- `gen/` grows by the pair's core modules and glue, about 6 MB, and so do the npm package and a workerd bundle.
- A deploy compiles at about 1.7 to 3.3 ms per KB of ordinary component, native, on Node or on workerd (restactd
  "Compiling ordinary code"). Every RUN hashes the artifact outside fuel, 3 to 5 ms per MiB, and holds it three times
  and the input twice in the runner's memory (restactd "The cost of a RUN", "Memory").
- The core holds up to `artifactCacheBytes` of artifacts, 8 MiB by default: in a workerd isolate beside the runner, and
  on the pool's main thread on Node (section 6). A hit reads nothing from the store; a miss on D1 costs the head and
  one query per MiB (ADR 0016).
- Pool memory: up to `maxWorkers` times (four times the largest memory cap in use, plus 64 MiB), plus one VALIDATE of up
  to 1024 MiB. At the 512 MiB ceiling that is about 2112 MiB a worker. The runner README gives the sizing.
- workerd: at the 16 MiB default a verb that grows memory in the worst pattern needs about 105 MiB of the isolate by
  estimate (section 9). A ceiling raised above 16 MiB can need more than the 128 MB isolate holds, and an adversarial
  component can need more than the isolate has to compile. Either ends the isolate and the requests sharing it.
  Deploys need a paid plan's CPU.
- On D1 a component the row cannot hold answers `503` after its compile. At the 1 MiB `maxObjectBytes` default that
  needs a verb whose policy is also near 1 MiB (section 9).
- In process a wasm loop holds the thread until the fuel cap, up to about 15 s at the measured rates, and a compile up
  to about 13 s.
- After a re-pin, each verb's first invocation compiles in the request; on a read-only VerbStore every invocation does
  until its records are rewritten.
- `fuel` stays `501`, no `maxComputeUnits` is advertised, and a deployer cannot change a wasm verb's compute cap. A
  composed tree of wasm verbs can burn `WASM_FUEL` in each frame, up to the tree's deadline.
- Wasm verbs are not HTTP verbs until #174 lands. On a core configured with `httpVerbs` a component HTTP verb cannot be
  deployed or run, which the HTTP Verbs draft expects: a known gap, tracked by #174 (section 10). A component that
  imports `request` or `response` without `http` gets the `400` naming `http` that H l.299-301 asks for.
- A component that declares `get-bytes`, `get-bytes-at`, `set-bytes`, `set-bytes-at` or `query` is refused at deploy,
  while a JavaScript verb that calls one gets `501` at run time (ADR 0013): a JavaScript verb has no import list to
  check.
- No pair can be vendored until a restactd release carries this contract and the pair `3d3c8bea5` calibrated
  (section 1).
- The caps and the memory ceiling are the operator's to raise through `wasmVerbs`, and a raised component cap needs a
  raised `validateMs` (section 9).
- The ArtifactStore keeps orphaned artifacts after a delete or a redeploy; eviction is the store's.
- `VerbRecord.componentSha256` is new, so the store of #6 persists it. The SQL store keeps it in its `extra` JSON
  column with no schema change (ADR 0016 section 3).
- Conformance: the fifteen `#27` entries and `CORE/LIM-01` leave the expected-red list, `OPT/COND-02` and
  `OPT/HOOKNAME-01` stay under stackumi/restactd#1446 alone, and `CORE/LIM-02` stays a WARN. The run tests memory on
  `demo.wasm`, so js_runner's heap gap (#17) no longer shows there; #17 still tracks it.

Revisit when:

- #174 lands: component HTTP verbs, and the gap closes.
- W1 vendors a release, and whenever a re-pin brings a new calibration: section 8's fuel and section 9's defaults.
- The core supplies `getBytes`, `setBytes` or `query` (ADR 0013): H15's list in section 5.
- The core wants `maxComputeUnits`: H18's ledger, with JavaScript frames charged at a fixed rate (H19).
- In-process composition is advertised (ADR 0007, #15): a `sync` ArtifactStore and a synchronous `wasm` entry.
- An operator runs workerd with a CPU limit under 30 s: the fuel cap then needs an option.
- A host needs a component above about 1.9 MB on D1: a row limit declared by the store, or the component stored in
  chunks as the artifact is (section 9).
- workerd's isolate memory is measured on Cloudflare's platform: the 16 MiB ceiling and the 8 MiB cache default rest on
  restactd's estimate (section 9).

## Conformance

- The harness keeps `RESTACT_CONFORMANCE_NO_SETUP=1`, because the binary's own setup deploys `conf:slow` with `fuel`,
  which the core refuses `501`, and the setup exits 2 on any answer but `201`. `deployPorts` deploys the real fixtures,
  `demo.wasm` and `word_count.wasm`, as `application/wasm` at the routes and with the declarations of `PORTS`, which
  stay a copy of the binary's `setup()`. The JavaScript ports `DEMO` and `WORD_COUNT` are deleted.
- `writePlaceholders` is deleted. Both modes need `RESTACT_CONFORMANCE_FIXTURES`, the extracted
  `share/restact-conformance/fixtures/` of the pinned nightly asset (CI already sets it). `RESTACTD_DIR` stays the local
  mode for the binary (Nathan, 2026-11-12) and no longer supplies `counter.js`. A developer takes the fixtures from the
  same asset CI pins, with `gh release download`, `sha256sum -c` against the workflow's `RESTACT_CONFORMANCE_SHA256` and
  `tar`; the wasm files run on any platform even though the binary in that asset is Linux-only. `packages/hono/README.md`
  gives the commands.
- `expected.ts` changes in the PR that turns the checks green, with `EXPECTED_PASSES` and `EXPECTED_SKIPS` from that
  run (ADR 0008). That PR adds an amendment line to ADR 0008 for the setup, the ports and the fixtures.

## Tests

Fixtures for the unit, runner and core tests are components built at test time from WAT in
`packages/runner/test/fixtures/wasm/`, with jco's `parse`, `componentEmbed` and `componentNew` (jco is already a
devDependency) and a minimal WIT for the `rest-act:plugin@0.1.0` interfaces they use, copied from the draft's appendix.
A shared helper in `packages/runner/test/` builds and caches them for the core tests. The set: `echo`, `loop`, `grow`,
`grow-pages` (it starts at 127 pages and grows one page at a time to the page count its input names, #44), a `compose`
caller, a verb returning a forged `cpu-budget`, a stateful verb (a global counter), imports of
`wasi:sockets`, of `rest-act:plugin/request`, `identity`, `event` and `llm`, a verb that declares `object.get-bytes`,
and garbage bytes. The conformance run alone uses the nightly's fixtures.

Unit, no pair:

- `encodeRunHeader`: exact bytes for a known input; refusal of each bound (fuel 0 and 1e11 + 1, memory 65,535 and
  512 MiB + 1, uppercase or short hex).
- `decodeEnvelope`: a hand-built version 2 envelope round-trips with its imports and functions; refusal of version 1
  and any other, short buffers at every field, either count larger than the bytes, a name or entry past the end, bad
  UTF-8 in either list, an entry with no `#`, and an empty artifact; the artifact is a copy.
- `encodeFrame`'s per-call cap; a VALIDATE frame with input refused.
- `validateTrapAnswer`: each marker; a marker past the 4096th byte; a marker split across two writes; an empty capture.
- The stderr capture never throws and stops at 4096 bytes; random stubs refuse 65,537 bytes.
- The `src/wasm.ts` constants against `vendor/wasm-runner/wasm-runner.json`; `SHA256SUMS` shape and pin.

Build: `transpile.test.ts`, `ensure-gen.test.ts`, `pin.test.ts` and `pack.test.ts` cover a tampered `SHA256SUMS`, a
tampered listed file, an extra file, a stale pair glue or core module, and a pack that holds `gen/wasm-runner/` and
`vendor/wasm-runner.pin.json` but no vendored wasm.

Runner, on the real pair, in process and on the pool:

- VALIDATE of `echo` gives an envelope whose imports and functions are the WAT's, in order, and whose `sha256` is the
  artifact's; the `get-bytes` verb's functions hold `rest-act:plugin/object@0.1.0#get-bytes`; `request` gives an
  envelope that lists it, and a RUN of its artifact gives `internal`; `wasi:sockets` gives `disallowed-import`; garbage
  gives `invalid-component`.
- RUN of `echo`; a wrong expected hash gives `internal`; `loop` with a small `__wasmFuel` gives `cpu-budget` and with
  the default ends at the pool deadline as `timeout`; `grow` past a 1 MiB header gives `memory-limit`; the forged code
  gives `invalid-input`, minted false; the stateful verb returns 1 on every call (H4); the `compose` caller reaches
  `imports.compose.invoke` through `fuel.compose` with `remainingMs` and returns the spy's bytes, so it resumed with
  fuel; a spy that refuses gives the verb an error it returns, minted; inner `host.log` reaches `onLog`.
- Lazy loading: a source spy shows RUN alone never asks for the compiler's modules. A `{modules}` record with part of
  the pair throws `RunnerIntegrityError`; a corrupted pair module gives `host-error`.
- Pool: one VALIDATE at a time, the ninth waiting one `unavailable`, its worker terminated after; `validateMs` gives
  `timeout`; a recompile waits in the same queue.
- `wasmVerbs`: each default per driver, `maxMemoryBytes` 16 MiB in process; `TypeError` at construction for a
  non-integer, 0, 10 MiB + 1 bytes, memory outside [65,536, 536,870,912] and `validateMs` outside its range; a set cap
  reaches `runner.wasm`.
- #44: `grow-pages` grown to the 16 MiB default ceiling, 256 pages, answers `ok` in process on Node and on workerd, and
  257 pages gives `memory-limit`. On Node the runner build's linear memory after that RUN, which never shrinks and so
  is its peak, plus the frame, the 8 MiB cache default and restactd's 13 MiB baseline, stays under the 128 MB isolate
  (122.1 MiB). Local workerd applies no isolate limit, so this measure stands in for it; restactd measured the RUN's
  linear-memory peak equal on Node and workerd ("The cost of a RUN").
- One slow test, run with the others, compiles a generated nested-`br_table` component past 1024 MiB and expects the
  memory text: H14 on the real pair.

Core, black-box through `@restact/hono`, with a fake `wasm` that records calls and with the real pool:

- Deploy order: a caller the existing verb's policy refuses gets `403` and the fake records no VALIDATE call, whatever
  the bytes; an oversized body from a refused caller is `403`, from an admitted one `413` with no VALIDATE call; a
  write that loses its race re-decides authority and writes, or refuses, with one VALIDATE call and one put in all.
- Deploy: `201` with `interfaces` and `maxMemoryBytes` in `meta`; `403`, `400`, `500`, `503` and `504` per section 5;
  `identity`, `event` and `llm` imports `403`; a `request` or `response` import `403` without `httpVerbs` and `400`
  naming `http` with it; each of the five unimplemented object methods `403`, under `@0.1.0`, `@0.1.1`, `@0.1.0+x`
  and a second import of `object`, and `path`, `set-at-if`, `remove` and `remove-at` accepted; the first refused entry
  named, cut to 1024 characters; `http=true` `501`; `PUT …:verb/code` of a component over an HTTP verb `501`; `fuel`
  `501`; `mem_mb` clamped; no ArtifactStore or no `wasm` gives `501`; an artifact put failure is `503` and stores nothing;
  `PUT …:verb/code` from JavaScript to wasm and back keeps declarations and drops `imports`; `GET …:verb/code` returns
  the bytes as `application/wasm`; `acceptedSourceLanguages`.
- Invoke: `echo`; each runner code's status; a pin change recompiles once for ten concurrent calls and writes the record
  once at its version; a miss recompiles; a lost write to a redeploy writes nothing; a read-only VerbStore recompiles
  each call and writes nothing; a recompile refusal is `500` `verb-unlinkable`, a trap `500` `internal`, a full queue
  or a closed pool `503`; the header's memory is clamped; only the imported interfaces are supplied; a stored wasm
  record holding `httpVerb` is `501` with no artifact read and no VALIDATE; in process on the real driver a verb
  deployed with no `mem_mb` shows `capabilities.maxMemoryBytes` 16 MiB.
- Artifact cache: a deploy and then two invocations read the ArtifactStore no times, and with `artifactCacheBytes: 0`
  once each; after one store read the next invocation reads nothing; the least recently used entry goes first, by
  bytes; an artifact larger than the bound is never kept; a RUN that ends minted `internal` drops its key and the next
  invocation reads the store; a pin change misses the old entry; the cached bytes are unchanged after a RUN in process
  and on the pool; `createCore` throws `TypeError` for `-1`, `1.5` and `"8"`.
- Composition on the pool: a JavaScript parent into a wasm child, a wasm parent into a JavaScript child, a wasm `loop`
  child ending the tree `504`.
- Conformance harness tests in `conformance.test.ts`: `resolveInputs` needs `RESTACT_CONFORMANCE_FIXTURES` in both
  modes; `deployPorts` posts `application/wasm` bodies; no placeholder code remains.

## Dispatch

Each step is test-engineer's failing tests, then ts-engineer, then code-reviewer, and lands green before the next. Each
is sized for one specialist run of about 150 turns.

- W0, jco 1.41.0 (`@restact/runner`), in its own PR with the `gen/` diff (section 1, ADR 0002 "jco bumps"). Stop and
  report if a core module hash in `gen/integrity.js` changes or a test fails; the package then stays on 1.40.0.
- W1, vendoring and build (`@restact/runner`): starts only once a restactd release meets section 1. Download and
  check its asset, vendor the directory and `wasm-runner.pin.json`, fill section 1's table, extend `transpile.ts`,
  `ensure-gen.ts`, `gen/integrity.js` and `files`. Stop and report if the release fails a condition of section 1, if
  its calibration changes section 8's or section 9's figures, or if the package's jco cannot transpile the pair.
- W2, codecs: `src/wasm.ts` and the `encodeFrame` cap, `validateTrapAnswer`, the stub additions, the constants test.
  Pure functions, no driver. Done with envelope version 1.
- W2b, envelope version 2: `decodeEnvelope` and its tests (section 3), `DEFAULT_MEMORY_BYTES`, the in-process
  ceiling's default, to 16 MiB (section 9), and `WASM_FUEL` to 2,835,000,000 (section 8). Pure functions, no driver.
- W3, the in-process driver: per-component loading, `createRunner`'s `wasm` and `wasmVerbs`, the minted set, the
  runtime build's imports with `fuel` and the stand-ins (section 11), the WAT fixture builder, the runner tests in
  process, the Deno, Bun and workerd smoke, and #44's test (section 9).
- W4, the pool: job kinds, module posting, the dedicated VALIDATE worker and its queue, `createPool`'s `wasmVerbs`
  with `validateMs`, the pool runner tests.
- W5, core deploy: `types.ts`, `verbs.ts` (sections 5 and 9), the import and function checks, discovery,
  `acceptedSourceLanguages`, the black-box deploy tests on a fake and on the pool.
- W6, core invoke: `invoke.ts` (section 6), the recompile and its write, the artifact cache and
  `artifactCacheBytes`, the HTTP record's `501`, the composition tests.
- W7, conformance: the harness, `main.ts`, `expected.ts`, the hono README's local mode, the ADR 0008 amendment line.
- W8, docs-keeper: the runner README (the pair, Pulley as Wasmtime Tier 2, the outer component as the boundary,
  untrusted wasm verbs on the pool or workerd, bundling the pair on workerd, sizes, the memory sizing with #44's
  in-process table, the D1 row bound), SECURITY.md, the core README (wasm verbs, the ArtifactStore and its cache,
  `artifactCacheBytes`, the D1 row bound, recompile costs, read-only stores), this record's status.

W0 and W2b can run now. W1 needs W0; W3 needs W1 and W2b; W5 needs W3; W6 needs W5; W7 needs W4 and W6. The PR that
lands #27 also closes #44.

## Open questions

Pending restactd:

1. A release that carries this contract and whose `SHA256SUMS` lists the pair `3d3c8bea5` calibrated (section 1).
   The calibration is on restactd main; no release carries the pair yet, and `nightly-20261116` is the latest. W1
   waits on it.

Builder settles:

2. The pin hashes: W1 fills section 1's table and `wasm-runner.pin.json`'s `assetSha256`, `commit`, `workflowRun`
   and `evidence` from the release.
3. jco 1.41.0, the version the calibration used: W0 shows whether the bump leaves js_runner's core module hashes
   alone. If it does not, the package stays on 1.40.0 and W1 stops if 1.40.0 cannot transpile the pair (section 1).
4. jco's WAT API: whether the package's jco exports `parse`, `componentEmbed` and `componentNew` as the Tests section
   assumes, and in what form. W3 settles it; if they are missing, the fixture builder uses jco's CLI, still with no new
   dependency.
5. `EXPECTED_PASSES` and `EXPECTED_SKIPS`: taken from the run that turns the wasm checks green, in W7.
6. A spare runner-build instance: kept only if the instantiate bench of ADR 0003 misses its pass mark, in W3 or W4.
