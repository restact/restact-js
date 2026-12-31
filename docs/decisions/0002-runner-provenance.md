# 0002. Runner provenance and integrity

[Decision records](README.md) · [Runner provenance](../../packages/runner/README.md#provenance)

Status: Accepted, 2026-11-08, approved by Chris.

## Context

restact-js does not build the JavaScript runner. It hosts restactd's `js_runner.wasm`, a component holding QuickJS
and restactd's runner glue, and that component is the sandbox every untrusted verb runs in (§languages,
§security). Which bytes run decides what a verb can do: restactd's forged-code gate (its ADR-0147) and its opcode
interrupt (restactd#818) live inside them. restactd had no release or tag when this package started; its first
release is restactd#485. The `runners` artifact from its `release.yml` is kept for one day in a private repository.

jco (ADR 0001) transpiles the component into core modules and JavaScript glue in `packages/runner/gen/`, which is
gitignored and ships in the package. The tarball holds `dist`, `gen` and `vendor/js_runner.json`, not the vendored
wasm, which is build input only. That glue binds the runner's imports to the host, so it sits on the same
boundary as the runner bytes.

## Decision

The pin floor is restactd `cbc0b19` (2026-11-05), where the forged-code gate landed (`MINTED` and `RUNNER_CODES` in
`examples/js-runner/src/lib.rs`). Earlier commits, `cd9fd17` where #818 merged among them, let a verb return a
runner-reserved code such as `cpu-budget` that this package would report as the runner's own. Every vendored runner
descends from `cbc0b19`. If a pinned runner fails the heap guard test (ADR 0003), the floor moves to the restactd
commit that fixes it.

The current pin is the js runner of restactd release `v0.1.0-rc.2`, built from commit
`9060bd7904ddda0e6a4ae8ef7e69197a5e731b60` by release run 51872113225
(<https://github.com/restact/restactd/actions/runs/51872113225>), asset `restactd-runners-v0.1.0-rc.2.tar.gz` (sha256
`2ad2f8c43825df678075c513515df4b5c98f595290e3ad9d9a5a44418b81b8dc`, from the release's `checksums.txt`).
`packages/runner/vendor/js_runner.wasm` has sha256 `06e834111bd53e00b858bef51b92386cbdf18a05129bf09ac6cd10ee82b1ed73`.
`vendor/js_runner.json` records the repository, full commit, run URL, release, asset, file, sha256, retrieval date
(2026-12-26) and the release page as evidence (<https://github.com/restact/restactd/releases/tag/v0.1.0-rc.2>). The
committed bytes are the pin; a version release does not expire, so its page is the lasting record. The wasm-runner pair
comes from the same asset and keeps its own pin file ([ADR 0015](0015-wasm-verbs.md)).

The bytes are checked twice:

- At transpile. `scripts/transpile.ts` (run by `build`; `prepack` runs `ensure-gen`, which transpiles only when `gen/`
  is stale) hashes `vendor/js_runner.wasm` and refuses to run jco when the hash differs from `js_runner.json`. It then
  clears `gen/` and writes each core module's sha256, the component's, the glue's (`gen/js_runner.js`) and the jco
  version's, to `gen/integrity.js`, a module the loader imports. `scripts/ensure-gen.ts`, which runs before typecheck,
  test and pack, first refuses a vendored wasm that fails its pin, then rebuilds `gen/` when the component hash, the
  glue hash, a core module's hash or the jco version differs (a hand-edited glue among them) or a listed file is
  missing, or when the `generator` digest (SHA-256 of `scripts/transpile.ts` and `scripts/pair.ts`, where the jco flags
  live, since 2026-12-24 of `src/coreNames.ts`, which names the shared core modules, and since 2026-12-30 of `scripts/glue.ts`) differs. The Dynamic Workers child bundle (`gen/workerd/js-child.js`, [ADR
  0026](0026-dynamic-workers-executor.md)) has its own entries, `jsChild` and `childBuild`, and so do the wr and cc
  bundles (`wrChild`, `ccChild`; `childBuild` is taken over every digest present). The wr kind runs a second JSPI build
  of the pinned `wasm_runner`, `gen/wasm_runner_jspi/`, made by `transpile.ts` from the same pinned bytes, with entries
  `wasmRunnerJspi` and `wasmRunnerJspiGlue`; the cc kind reuses the sync compiler glue (`wasmCompiler`,
  `wasmCompilerGlue`). `ensure-gen` regenerates the three child bundles on their own with `transpile.ts --child`, which
  leaves the jco part of `gen/` as it is and refuses to run if that part is missing or stale. A JSPI build has no core
  modules of its own in `gen/`: `transpile.ts` checks that jco's copies equal the synchronous build's and drops them, and a
  `gen/` that still has one is stale ([ADR 0003](0003-drivers-and-bounds.md), Amendment, 2026-12-24). The expected hashes
  therefore ship with the glue and never come through the byte source; `bytes(name)` serves `.wasm` files only.
- At load, in one of two forms. With bytes (`{bytes(name)}`, by default fetched next to the module through
  `import.meta.url`), each core module is hashed with `crypto.subtle` and compared with `gen/integrity.js`
  before it is compiled, on a fresh copy of the bytes; a mismatch throws `RunnerIntegrityError` and nothing is
  instantiated. This form works on
  Node, Deno, Bun and browsers. With precompiled modules (`{modules}`), which workerd needs because it does not
  compile wasm from bytes at run time, a `WebAssembly.Module` exposes no bytes to hash. Load checks that the
  module names are exactly those in `gen/integrity.js` and throws `RunnerIntegrityError` otherwise, and the byte
  check is the one transpile ran on the files the deployer bundled from `gen/`.

`gen/integrity.js` also exports `integrityDigest` (added 2026-12-14, [ADR 0042](0042-external-executor.md) R10): the
SHA-256 over an injective, tagged serialization of the file's other exports (`integrityText` in
`src/workerd/digest.ts`, no `node:` import). `scripts/transpile.ts` and the child bundle step write it last, after the
child entries; the process executor's child recomputes it at start and refuses with the `integrity` start error on a
difference, and the external server recomputes it as `gen-hash` (ADR 0042). `gen/version.js` carries `runnerVersion`,
the package's `version` (1 to 64 bytes of printable ASCII), which `ensure-gen` rewrites from `package.json` without a
jco rebuild. It is a separate file so `pin` and `integrityDigest` stay equal across releases with identical runner
bytes.

The load check catches bytes that came from somewhere other than this package: a bundler or CDN serving a stale or
different file, or an embedder's `bytes()` returning the wrong module. It does not protect an installed package
from someone who can rewrite it, since they can rewrite `gen/integrity.js` too.

restact-js never rebuilds the runner from source and never patches its bytes: no wasm-opt, no `jco --optimize`, no
rewritten memory maximum. A runner fix goes to restactd and arrives here as a re-pin. Patched bytes are bytes
restactd never built or tested, and the pin would no longer say where they came from. That is why the missing
linear-memory maximum is restactd#1238 and not a transpile step here.

A re-pin is one PR that replaces both vendor files, names a commit at or after the floor, and records new evidence;
the full test suite, the heap guard included, runs on the new bytes. The next is planned at restactd's `v0.1.0`.

## jco bumps

A jco bump changes the generated glue that ships, even though the runner bytes stay the same. Because `gen/` is
gitignored, the PR diff shows only `package.json` and the lockfile. Inside the `weekly-tooling` group (ADR 0001) it
would arrive in one PR with unrelated bumps and nobody would see that shipped code changed.

Dependabot ignores `@bytecodealliance/jco`, and jco is bumped by hand in its own PR. restactd gives its runner
dependencies separate Dependabot entries by directory, but the npm workspace here has one directory, and
`exclude-patterns` on a multi-ecosystem group member is undocumented; a key the parser rejects stops every
ecosystem. The jco PR's author runs the transpile on the base and on the head and puts the `gen/` diff in the PR.
The core module hashes in `gen/integrity.js` should not change, because jco takes those modules from the pinned
component; if one does, jco now alters the runner's bytes and the PR stops until we know why. jco releases are
watched by hand; Dependabot gives no notice of them.

Amended 2026-12-30 ([#1093](https://github.com/restact/restact-js/issues/1093)): `scripts/glue.ts` rewrites jco's glue for the
js runner and the wasm runner, both builds of each, before `transpile.ts` hashes it ([ADR 0003](0003-drivers-and-bounds.md),
Amendment, 2026-12-30 (#1093)). The core modules keep their bytes and hashes. Each edit names the text it expects and how often, and the
build stops when that text is not there. The edits also rest on what jco's helpers do, which matching text cannot show, so
`glue.ts` names the one jco version it was written for and the build refuses any other. A jco bump therefore always changes
`glue.ts`: read the new glue against the edits, then update the version. A pull request that changes `glue.ts` puts the `gen/`
diff in its description, as a jco bump does.

## Alternatives considered

- Wait for restactd#485: blocks #2 on a release that has no date.
- Build the runner from restactd source in CI: needs restactd's Rust toolchain and access to a private repository,
  and produces bytes nobody else tested.
- Fetch the artifact at install or build: it expires after a day and sits in a private repository.
- Check only at transpile: misses a substituted or stale module at load.
- Patch the memory maximum into the core module at transpile: runs bytes restactd never built.
- Commit `gen/`: every jco PR would show the generated diff to everyone, which is stronger review than a local
  diff. It lost because each bump adds about 1 MB of generated output to history and CI would need a check that
  the committed `gen/` matches a fresh transpile. A separate PR with a reviewer-run diff gets most of the benefit.
- Keep jco in `weekly-tooling`: a change to shipped code hidden among tooling bumps.

## Consequences

- Anyone can hash the committed runner against the asset of the release the `evidence` link names.
- A runner bug cannot be hotfixed here. It waits on restactd and a re-pin.
- On workerd the load check is by name only, and the deployer's bundle is trusted as the rest of their code is.
- Every jco bump costs its own PR and a manual `gen/` diff.

Revisit when:

- restactd#899 lands: re-pin, and ADR 0003's CPU bound changes.
- The first package is published: npm provenance joins this chain in the release record ADR 0001 names.

## JCO_DEBUG

The glue of jco 1.41.0, the version before 1.44.0 here, read `globalThis?.process?.env?.JCO_DEBUG` on every call and,
when it was set, logged through `console.debug`, past the caps `onLog` applies to line length and count. Deno embedders
needed `--allow-env=JCO_DEBUG`.

Amended 2026-12-23 ([#799](https://github.com/restact/restact-js/issues/799)): the glue jco 1.44.0 generates has neither
the read nor the logging, so the variable does nothing and Deno needs no access to the environment. The glue's one read
of a Node global is `globalThis.process?.versions?.node`, behind the `nodejsCompat` flag that `--no-nodejs-compat`
turns off. The entry test allows that read and fails on any other.
