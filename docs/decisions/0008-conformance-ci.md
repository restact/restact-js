# 0008. Conformance in CI

[Decision records](README.md) · [Conformance tests](../../packages/hono/README.md#conformance-run)

Status: Accepted, 2026-11-10. Amended 2026-11-12 for the stopgap build and the harness (#33) and the pinned nightly
asset (#59), 2026-11-15 for the skip count (#99), 2026-11-19 for the real fixtures in local mode (#27), and
2026-11-20 for `put-null-removes` (#131): advertising it turns OPT/ETAG-POLICY-03 from SKIP to PASS, so the
pinned run has one more PASS and one fewer SKIP, and 2026-11-21 for the second pass over the HTTP Verbs and MCP checks
(#191), and 2026-11-22 for the nightly-20261122 pin (#231), and 2026-11-23 for the second pass's empty list (#225), and 2026-12-06 for the third pass over the accessor
checks (#532), and 2026-12-15 for the composition cells under Deno and Bun (#614).

Amended by ADR 0001 (2026-12-08), for #567: the branch rule requires `conformance` alone, which the
`!cancelled()` condition makes safe.

Amended by [ADR 0041](0041-verb-schemas.md) (2026-12-06), for #545: the required features gain `verb-schemas`, advertised
while the VerbStore is writable. `OPT/VERB-SCHEMAS-01` and `-02` turn from SKIP to PASS, so `EXPECTED_PASSES` is 128 and
`EXPECTED_SKIPS` is 70.

Amended by [ADR 0038](0038-runs-as-owner.md) (2026-12-13), for #503: the harness turns `runsAsOwner` on in every
pass and the required features gain `runs-as-owner`. Five core cells move from SKIP to PASS, and the accessors pass
also runs OPT/WSCOPE-PATCH and the three OPT/WSCOPE-RUNS-AS- cells.

Amended by ADR 0025 (2026-11-25): the required features gain `object-data-read`, which discovery advertises wherever a verb can read objects.

Amended by ADR 0031 (2026-11-29), for #132: the required features gain `verb-object-query`, advertised where the object store has `scan`.

## Context

`restact-conformance --profile core` runs the checks whose defining document is the core draft, and passing it
is what passing the core means (restactd `conformance/README.md`, "Profiles"). It is a Rust binary in
restactd, a private repository with no downloadable release yet (restactd#485). Its release layout puts the
fixtures beside the binary, in `share/restact-conformance/fixtures/`: `demo.wasm`, `word_count.wasm`,
`netizen.wasm` and `counter.js`.

Before its checks, the runner's setup deploys the `conf:*` verbs it tests against as `application/wasm`
through `POST /act/modules`, and exits 2 on any answer other than `201`. A server MUST be able to produce and
execute the WebAssembly representation (§languages), and restact-js runs uploaded components only once #27
lands. Until then the setup cannot deploy its fixtures here. `RESTACT_CONFORMANCE_NO_SETUP=1` skips the setup
for a server that has the `conf:*` verbs deployed already.

## Decision

The binary:

- CI downloads a pinned restactd release asset, the conformance binary with its fixtures, and checks it
  against a sha256 committed with the workflow before running it. A mismatch fails the job.
- The release asset is public, so the job downloads it with its own `github.token` (`contents: read`) and holds no
  secret.
- restactd is not built from source in CI. As Chris ruled, the one exception is #33 being otherwise ready
  before restactd#485 ships a release: a cargo build from a pinned commit then stands in until the release
  exists.

The harness:

- A test serves the core through `@restact/hono` on `@hono/node-server`, mounted at the base `/restact`, with
  the pool, `memoryStore()` and `bearer()` on an HS256 secret the test generates for the run, with a fixed
  issuer and audience and `HS256` as the only algorithm. The adapter's URL, `Host` and body handling (ADR
  0004) is then inside the gate, where a hand-written `node:http` conversion would leave it out.
- `@hono/node-server` is a devDependency of that test only, never of a published package: MIT, no
  dependencies of its own, about 140 KB unpacked at 2.1.6, with `hono` as its peer, which `@restact/hono`
  needs anyway. It runs only on Node, where the test runs.
- The test mints the tokens the runner reads, each with that issuer and audience: `RESTACT_CONFORMANCE_TOKEN`
  (subject `conformance`), the bearer of the runner's default client;
  `RESTACT_TOKEN_ALICE` and `RESTACT_TOKEN_BOB`; `RESTACT_TOKEN_GROUPS` (subject `gina`, `groups` containing
  `builders`); and `RESTACT_TOKEN_DELEGATED_AUD` (alice with `aud` holding the configured audience and
  `restact-delegated`, so the token fails on the reserved value alone and the check tests that rule rather
  than the audience check).
- It runs `--profile core` with `RESTACT_BASE_URL` set to `http://127.0.0.1:<port>/restact`, so the base path
  (ADR 0004) is under test on every run.

JavaScript ports of the fixtures:

- The behaviours of `demo.wasm` (`echo`, `call`, `loop`, `grow`, `fanout`) and `word_count.wasm` are ported to
  JavaScript as test fixtures in this repository.
- The harness deploys the ports through the core's own `POST /act/modules` under the `RESTACT_CONFORMANCE_TOKEN`
  subject, at the routes and with the declarations the runner's setup uses, then runs with
  `RESTACT_CONFORMANCE_NO_SETUP=1`. The ports are owned by the subject the runner calls them as, and an
  anonymous deploy would be refused `401` (ADR 0006).
- `conf:slow` is deployed without the setup's `fuel`. The core enforces no compute limit it can set per verb,
  so it refuses `fuel` with `501` (`unsupported-feature`, §deployment "Unrecognized parameters"), and the port
  keeps the setup's other parameters.
- The fixture variables stay set to the release's wasm files, so a check that uploads a wasm fixture itself
  fails on restact-js until #27 lands. It is listed as an expected red, not skipped.

Expected reds:

- The checks that upload a wasm fixture themselves, until #27.
- `CORE/LIM-01`, which wants `507` while the JavaScript runner reports heap exhaustion as `script-error`
  (restactd#1239). The runner pin (ADR 0002) answers `memory-limit`, and it passes.
- `CORE/LIM-04`, which wants `408` for a verb's timeout, and `OPT/COMP-04`, which wants `429` or `408`, while
  the draft (§limits) and restact-js answer `504`, until restactd#1149 is in the pinned release.

The job lists the expected reds by check id. A red not on the list fails the job, and so does a listed check
that passes, so the list shrinks as fixes land.

## Threat model

The binary comes from another repository's release, so the sha256 check runs before it executes. The job holds
no secret beyond its own `github.token`. The run talks to a server on `127.0.0.1` and holds no long-lived signing secret, since the HS256 secret lives for
one run. A port that drifted from its fixture could hide a failure. The wasm checks stay red rather than
skipped, and once #27 lands the runner's own fixtures run.

## Alternatives considered

- Building restactd with cargo in CI as the source of the binary: a Rust toolchain and private-repository
  access on every run, and bytes that are not the release restactd tested, the reason ADR 0002 gives for not
  building the runner.
- Committing the binary: a platform binary in git history on every re-pin.
- Asking restactd to ship JavaScript fixtures: restactd's suite would carry fixtures only restact-js uses, and
  restact-js must run uploaded components anyway (§languages).
- Leaving the wasm fixture variables unset, so the checks that need them skip: the run would read green while
  a MUST is unmet.
- Running conformance only by hand: nothing would stop a change that breaks the core profile.

## Consequences

- The job runs the pinned release asset; the core's own black-box tests are the other gate.
- The ports can drift from the fixtures they copy, so a check can pass on a port that would fail on the
  fixture.
- The expected-red list is part of the job and changes in the same PR as the fix that turns a check green.
- The Express adapter is not under the conformance run; its black-box tests are its gate.

Revisit when:

- #27 lands: the run uses the runner's own setup and the wasm fixtures, and whether the ports stay as a second
  run over the JavaScript runner is decided then.
- restactd#1239 is fixed and re-pinned (#17, done 2026-11-25): `CORE/LIM-01` left the list.

## Amendment, 2026-11-12: the stopgap build and the harness (#33)

Nathan ruled on 2026-11-12 that #33 goes ahead before restactd#485 ships a release. CI builds
`restact-conformance` with cargo from a pinned restactd commit, the exception the Decision above names, and
switches to the pinned release asset checked by sha256 once the release exists (#59). The harness serves the core
through `@restact/hono` (#57). This section decides the stopgap, the harness, the job and the expected reds.
Section references are to `draft-byrd-restact-protocol-00.md` at restact/restact 254f20b. Check ids and outcomes
are those of `restact-conformance --profile core` at restactd 3f510bd, from a run against the core on 2026-11-12.

Amendment line, 2026-11-12 (#59): the job runs the pinned nightly asset of restact/restactd#1445, release
`nightly-20261112`, checked by the sha256 in the workflow `env`. `restactd-asset` replaces `restactd-source`: it
runs `gh release download`, `sha256sum -c` and `tar`, then uploads the extracted directory.
`conformance` downloads it, restores the execute bit and runs `pnpm conformance` with `RESTACT_CONFORMANCE_BIN` and
`RESTACT_CONFORMANCE_FIXTURES`, the real wasm files and `counter.js` of the asset. `RESTACTD_DIR` stays for a
developer with a built checkout; the harness requires exactly one binary and exits 2 otherwise.
`RESTACTD_REF` is gone from the workflow. The sections "The CI job" and "Threat model" below are the record of the
retired cargo job, not of the local mode or the asset job; "The stopgap binary" describes the local mode.
The asset job's threat model: the job runs the runner image's `gh`, `sha256sum` and `tar`, then
`actions/upload-artifact`; the bytes are restactd's own build, pinned by sha256.

Amendment line, 2026-11-14 (#74, #70): the asset job pins release `nightly-20261114`, asset
`restact-conformance-v0.0.0-nightly.20261114-x86_64-unknown-linux-gnu.tar.gz`, sha256
`76914019f2aa65a4aab1abf843ff7fa853a6ae9de3f8e6f2868c614c43df2593`, in the workflow `env`.

Amendment line, 2026-11-15 (#99): the judge also fails a run whose SKIP count differs from `EXPECTED_SKIPS`
(`expected.ts`, 49 at the pin), beside the pass-count rule; a pin bump updates it with `EXPECTED_PASSES`. Test 18b
covers it.

Amendment line, 2026-11-19 (#27): the core deploys wasm, so the placeholders are gone (Nathan, ADR 0015).
`RESTACTD_DIR` takes the checkout's binary only, and `RESTACT_CONFORMANCE_FIXTURES` is required in both modes: all
four fixtures come from the asset's `share/restact-conformance/fixtures`, and a missing one stops the harness with
exit 2. The pinned run is 76 PASS, 17 FAIL, 2 WARN and 49 SKIP, 144 lines.

Amendment line, 2026-11-21 (#181): the asset job pins release `nightly-20261121` (built from
`b21caaefd0957730cec1018e0049b95a7c750e38`), asset
`restact-conformance-v0.0.0-nightly.20261121-x86_64-unknown-linux-gnu.tar.gz`, sha256
`8807a6be9c5324fbd5159f2c258086c9779b6920e17aae4edc0f33d16e541bf2`. The pinned run is 87 PASS, 4 FAIL, 2 WARN and
67 SKIP, 160 lines; `EXPECTED_PASSES` is 87 and `EXPECTED_SKIPS` is 67. The pin carries the fixes of
restact/restactd#1446: the checks of `verb-conditional-requests`, `readers-matchers` and `object-query` skip
because the core does not advertise those tokens, and the four policy re-saves accept `200`. The binary sends a
function's input as `?input=` (restactd#1429), so `CORE/METH-01`, `CORE/METH-03`, `CORE/METH-06`, `CORE/RES-02`,
`CORE/RES-04` and `OPT/PRODUCES-01` pass (ADR 0009, N2). Restactd#1745 and #1746 are in the pin, so `CORE/RES-05`,
`OPT/REQUIRES-01` and `OPT/LIM-03` pass. `REC/IDEM-01` is a SKIP, because the binary skips a server that does not
honour the key. `IDENT/*`, `COMPOSE/CALLS-COMMA` and `DISC/IDENTITY-CONSISTENCY` are checks that arrived with the
binary. The binary also takes `--format json`; the harness still parses the table. The `--profile core` run never
includes the `OPT/HTTPV-*` checks, which belong to the HTTP Verbs document, so enabling `httpVerbs` in the harness
does not change this run (#191).

Amendment line, 2026-11-21 (#191): `pnpm conformance` runs the binary twice, each against its own server. The first pass
is `--profile core`. The second runs the binary's default (full) profile with `RESTACT_CONFORMANCE_ONLY` set
to `OPT/HTTPV-`, which keeps the HTTP Verbs document's checks, the MCP facet's `OPT/HTTPV-MCP-RESPONSE` and
`OPT/HTTPV-MCP-BINARY` among them (the webhook checks, `OPT/WEBHOOK-`, join the selection in the amendment of 2026-12-05). The core for that pass is
created with `httpVerbs: {}`, so it advertises `verb-http-handler`, and the binary gets `RESTACT_FIX_HTTP`
(`http_probe.wasm` from the asset) and the first pass's required features plus `verb-http-handler`. The pass has its own
data in `expected.ts` (`HTTPV_EXPECTED`, `HTTPV_PASSES`, `HTTPV_SKIPS`) and its own pinned run,
`pinned-run-http-verbs.txt`, judged by the same rules. Both passes always run and the exit is the worse of the two. At
nightly-20261121 the second run is 1 PASS, 20 FAIL and 1 SKIP. Nineteen FAIL entries are the checks that deploy restactd's
probe, which imports `rest-act:plugin/event` and `object.set-bytes-at`, so the core refuses it `403`
`disallowed-import` (restact/restactd#1759); `OPT/HTTPV-SCRIPT-NO-HTTP-TRAPS` wants `201` for a replacing deploy
(restact/restactd#1772). The SKIP is `OPT/HTTPV-ABSENT`, which runs only against a server without the token. A pin bump
re-checks both lists. Tests: the second pass's judge, its environment and `main.ts`'s two runs.

Amendment line, 2026-11-22 (#231): the asset job pins release `nightly-20261122` (built from
`d273ef68094eee911cb803278d8bda4537af56eb`), asset
`restact-conformance-v0.0.0-nightly.20261122-x86_64-unknown-linux-gnu.tar.gz`, sha256
`6f16f8f9722dcbc2d2436104719e6976d6989d1a30ddebeaefb53f8045eb54bb`. The first pass is 89 PASS, 1 FAIL, 2 WARN and
68 SKIP, 160 lines; `EXPECTED_PASSES` is 89 and `EXPECTED_SKIPS` is 68. restact/restactd#1767 is in the pin:
`COMPOSE/EDGE-KIND` and `OPT/HOOKNAME-01` pass and `OPT/DATAPLANE-04` skips. The second pass is 20 PASS, 1 FAIL, 0 WARN
and 1 SKIP, 22 lines; `HTTPV_PASSES` is 20 and `HTTPV_SKIPS` is 1. Restactd#1759 is in the pin, so the probe deploys
and its checks run, `OPT/HTTPV-SCRIPT-NO-HTTP-TRAPS` passes through restactd#1772, and `OPT/HTTPV-REQUEST-ACCESS` passes
through restactd#1780. The one red of the second pass is `OPT/HTTPV-COMMIT`, listed against #225: an HTTP verb's frame
refuses a plain `set-at` or `remove-at` to another path, and the draft's commit predicate (a status below `400`) commits the frame's writes.

Amendment line, 2026-11-23 (#225): an HTTP verb's `set-at` and `remove-at` to another path are held and commit below
`400` (ADR 0013, amendment 2026-11-23), so `OPT/HTTPV-COMMIT` passes. The second pass is 21 PASS, 0 FAIL, 0 WARN and
1 SKIP, 22 lines; `HTTPV_EXPECTED` is empty and `HTTPV_PASSES` is 21. The first pass is unchanged.

Amended 2026-12-06, for #532: a third pass runs the full profile with `RESTACT_CONFORMANCE_ONLY` set to `OPT/ACCESSOR-`,
`OPT/QINPUT-ACCESSOR-01` and `OPT/FNCOND-ACCESSOR-01` (ADR 0039). Its core is created with
`accessors: { implicitBinding: "allow" }` (the `accessors` option of the pass in `main.ts`), since the harness runs
implicit binding, and the binary gets the first pass's required features plus the three the option adds. The pass has its
own data in `expected.ts` (`ACCESSOR_EXPECTED`, `ACCESSOR_PASSES`, `ACCESSOR_SKIPS`), judged by the same rules, and all
three passes always run. It is 6 PASS and 2 FAIL at nightly-20261125, 0 SKIP: `OPT/ACCESSOR-GET` and
`OPT/ACCESSOR-LIST` fail because the binary sends content on its `GET` (restact/restactd#1976), which ADR 0039
section 5 refuses. They go green when that issue is fixed and the pin is bumped; the counts move with the list in the
same PR. The first two passes are unchanged.

### The stopgap binary

- The local mode runs the debug binary of a restactd checkout at `dd53cff10a6598cfb7cadea8a0bd24b08f86bca5`, the
  commit the pinned nightly asset was built from. At that commit the binary sends a function's input in `?input=`,
  where older commits sent it as `GET` content, which the core refuses as §taxonomy allows, and it expects `504` for
  a verb's timeout (restactd#1149). The checkout's commit moves with the asset pin: a bump of
  `RESTACT_CONFORMANCE_TAG` in `ci.yml` changes it, and in the same PR the expected-red list, `EXPECTED_PASSES` and
  `EXPECTED_SKIPS` as the run reports them. It is bumped by hand when a restactd fix the list waits on lands;
  nothing bumps it automatically.
- The crate is `restact-conformance` (`conformance/`), which declares no features, built with
  `cargo build --locked -p restact-conformance` in the debug profile, as restactd's `scripts/conformance-test.sh`
  builds it. `--locked` holds every crate to restactd's `Cargo.lock` at the pin.
- The Rust toolchain is restactd's `rust-toolchain.toml` at the pin (1.99.1 today), so the commit pins it and
  nothing here repeats it. The job runs `rustup toolchain install --profile minimal --no-self-update` in the
  checkout, which with no toolchain named installs the one that file names, with the components and target it
  lists, and leaves the image's rustup as it is.
- The retired cargo job used a read-only token in the secret `RESTACTD_READ_TOKEN`. Any code that
  runs later in a job that referenced a secret can recover it from the runner's memory with sudo (GitHub,
  "compromised runners"), so the job that holds it runs nothing else (Nathan, 2026-11-12). `restactd-source` is
  `actions/checkout` of restactd at `RESTACTD_REF` with the token and `persist-credentials: false`, then
  `actions/upload-artifact` of the tree without `.git`, one day's retention. It has no `run:` step and installs
  nothing from npm or cargo. `conformance` needs it, never names the secret, and downloads the artifact into
  `restactd/` before the rustup install and the cargo build.
- The fixtures. A cargo checkout has no `share/restact-conformance/fixtures/`, and building the wasm fixtures needs
  `cargo-component` and three guest builds, so the local mode takes `demo.wasm`, `word_count.wasm`, `netizen.wasm` and
  `counter.js` from the pinned nightly asset (restact/restactd#1445) through `RESTACT_CONFORMANCE_FIXTURES`; the
  README gives the download, sha256 check and extraction. The harness writes no fixture of its own.
- Cold build, measured: 7.1 s wall and 14.1 s CPU for 46 crates, with an empty `CARGO_HOME` and target directory,
  on an Apple-silicon laptop. Estimated on the 2-vCPU `ubuntu-latest` runner a private repository gets: 30 to 60 s
  to compile, 20 to 40 s for `rustup toolchain install` and about 10 s for the shallow checkout, so 1 to 2 minutes.
  The conformance run took 5.1 s. The job fits a 10-minute timeout with room, with no cache of any kind.

### The harness

It runs on Node only: the Node pool is the one driver that advertises `composition` (ADR 0010), served by
`@hono/node-server`. Deno, Bun and workerd are not under the run.

Files, in `packages/hono/test/conformance/`, beside the #57 rig whose `listen()` it reuses:

- `expected.ts`: the expected-red list and the required features, data only.
- `harness.ts`: the server, the ports, token minting, the binary's environment, the output parser and the judge,
  each exported for the tests.
- `main.ts`: the entry `pnpm conformance` runs.
- `../conformance.test.ts`: the tests listed at the end, which run in `pnpm test` without the binary.

It adds no dependency. `hono` and `@hono/node-server` are already devDependencies of `@restact/hono`, the core and
the pool come from source as in the #57 rig, and tokens are signed with WebCrypto HMAC, so `jose` stays a
dependency of the core alone.

The run, in order:

1. Input: the binary, `RESTACTD_DIR` (the absolute path of a restactd checkout with the debug binary built) or
   `RESTACT_CONFORMANCE_BIN`, and `RESTACT_CONFORMANCE_FIXTURES`, the absolute path of the asset's fixtures directory.
   A relative path, a missing binary or a missing fixture stops the harness before the server starts.
2. The server: `createPool()` with its defaults (`maxWorkers` 9 holds one 8-deep tree), `memoryStore()`, and
   `bearerProvider` with a 32-byte secret from `crypto.getRandomValues`, issuer `restact-conformance`, audience
   `restact-js` and `algorithms: ["HS256"]`. `createCore` gets `basePath: "/restact"` and the default `hosts`, and
   is mounted with ``app.all(`/restact/*`, restact(core))`` on `127.0.0.1`, port 0.
3. Tokens, each with that issuer, signed HS256 and expiring in one hour: `RESTACT_CONFORMANCE_TOKEN` (sub
   `alice`, the deployer, scope `identity:disclose`), `RESTACT_TOKEN_ALICE` and `RESTACT_TOKEN_BOB` (both with that
   scope), `RESTACT_TOKEN_GROUPS` (sub `gina`, `groups: ["builders"]`), `RESTACT_TOKEN_OPERATOR` (sub
   `restact-operator`) and `RESTACT_TOKEN_DELEGATED_AUD` (sub `alice`, `aud: ["restact-js",
   "restact-delegated"]`). The others carry `aud: "restact-js"`.
4. Ports, both `function invoke(input)` sources: `demo` handles `echo`, `call`, `loop`, `grow` and `fanout`, the
   commands the core-profile checks send, and throws on any other; `word_count` returns the number of
   whitespace-separated words. They are deployed as `text/javascript` through `POST <base>/act/modules?verb=...`
   under the `conformance` token, at the 26 routes and with the declarations of restactd's `setup()` at the pin,
   in its order, `:rootping` included, and `conf:slow` as `wall_ms=300` without `fuel`. Any answer but `201`
   stops the harness. The list in `harness.ts` is a copy of `setup()` and moves with a bump.
5. The binary is spawned asynchronously, because the server shares the process and a synchronous spawn would
   starve it, as `restact-conformance --profile core`; it is killed after 5 minutes, so a hung check fails the run
   before the job's timeout. Its environment is built from scratch: `PATH`,
   `RESTACT_BASE_URL=http://127.0.0.1:<port>/restact`, `RESTACT_CONFORMANCE_NO_SETUP=1`,
   `RESTACT_CONFORMANCE_TIMING=1`, the six tokens, the six fixture variables (the second pass adds
   `RESTACT_FIX_HTTP`), and
   `RESTACT_CONFORMANCE_REQUIRE_FEATURES` set to the features the core advertises with the pool and a writable
   `memoryStore()`: thirty in all: `ancestor-creation-guard`, `atomic-conditional`, `caller-groups`,
   `caller-identity`, `code-management`, `composition`, `conditional-requests`, `data-plane`, `data-properties`,
   `idempotency-key`, `identity-subject-kind`, `invocation-write-scope`, `mcp-facet`, `object-binding`, `object-cas`,
   `object-data-access`, `object-data-read`, `object-policy`, `object-remove`, `object-self-path`, `object-set-subject`,
   `presentation-verbs`, `property-inheritance`, `put-null-removes`, `query-input`, `source-languages`, `typed-values`, `verb-object-query`,
   `verb-owned-by-caller` and `verb-reference-deployment` (`REQUIRED_FEATURES` in
   `packages/hono/test/conformance/expected.ts`; list updated 2026-11-29). A server
   that lost one of them then fails its checks instead of skipping them. Nothing else of the caller's environment
   reaches the binary, `RESTACT_CONFORMANCE_ONLY` and `RESTACT_CONFORMANCE_NORMALIZED_PATHS` in particular. Its
   stdout and stderr are printed as they come.
6. Results: the harness reads the binary's table, though the pinned binary also prints JSON with
   `--format json`. The parser reads stdout only (stderr is shown, not parsed), strips ANSI escapes, reads each
   line matching `^ +(PASS|FAIL|SKIP|WARN) (\S+) ` and the summary line
   `N passed, N failed, N warned, N skipped`.
7. The judge fails the run, naming every problem at once, when:
   - the binary exits other than 0 or 1, or on a signal;
   - the exit code disagrees with the lines: 1 with no FAIL, or 0 with one;
   - the summary is missing or its counts differ from the lines, or an id appears twice;
   - a FAIL or WARN is not on the list with that outcome;
   - a listed id comes out any other way or not at all, so the list shrinks as fixes land;
   - a listed FAIL or WARN that carries a `detail` comes out with a reason that does not contain it (amended
     2026-12-06, for #532);
   - the number of PASS lines differs from `EXPECTED_PASSES` in `expected.ts` (126 at the pin). Fewer means a passing
     check turned into a SKIP or vanished, which no FAIL would show; more means the list is stale. Both fail, so the
     count moves with the list in the same PR;
   - the number of SKIP lines differs from `EXPECTED_SKIPS` in `expected.ts` (72 at the pin). A check that starts or
     stops being skipped, such as a feature newly advertised or a fixture gone, moves the count, so it moves with the
     list in the same PR;
   - a SKIP's reason names a `RESTACT_FIX_` or `RESTACT_TOKEN_` variable, which means the harness is broken, not
     the server.

WARN entries sit on the list beside FAIL ones: a `SHOULD` the core stops meeting is a regression too.

### Expected reds as of 2026-11-25

The first pass's list is the reds of the run against nightly-20261122 with the asset's fixtures and the
nightly-20261123 runner pin: 1 entry, a WARN. The second pass's list is empty. The third pass's list (2026-12-06) has two entries, `OPT/ACCESSOR-GET` and `OPT/ACCESSOR-LIST`, against restact/restactd#1976. Each entry in `expected.ts` names the issue that clears it. Each
entry below is FAIL unless it says WARN.

- WARN, a `SHOULD`: `CORE/LIM-02` (restactd#899, closed 2026-11-12), since a runaway loop meets the 2 s deadline
  (`504`) long before the runner's tick cap (`429`). The pool's `maxTicks` (#17) could let `429` fire first; the
  conformance harness does not set it.
- Second pass: none.

The eight checks that waited on the wasm upload pass: `CORE/METH-05`, `OPT/CAP-01`, `OPT/VERB-DESCRIPTION`,
`AUTHZ/OWNER-01`, `AUTHZ/REDEPLOY-NONGRANTEE-403`, `AUTHZ/OWNER-CLIENT-SUBJECT`, `AUTHZ/ANON-401` and
`AUTHZ/OTHER-403`.

### Findings

Checks the core failed at the first pins that ADR 0008 did not list.

Checks that assert behaviour the core draft leaves optional, filed as restact/restactd#1446 with an item per
check (the first three items are fixed in the pin: their checks skip behind the tokens the core does not advertise, and
`OPT/POL-02` passes; `OPT/DATAPLANE-04` skips at the pin):

- `OPT/CODE-01`, `OPT/COND-01` and `OPT/COND-02` want an `ETag` on `GET :verb/code`, `304` for its
  `If-None-Match` and `412` for an `If-Match` on `PUT …/code`, gated on `code-management` and
  `conditional-requests`. §verb-properties ("Conditional management") lets a server that does not advertise
  `verb-conditional-requests` ignore preconditions there, and the registry scopes `conditional-requests` to the
  data plane. They belong behind `verb-conditional-requests`.
- `OPT/POL-02` and `AUTHZ/READERS-COMPOSE` want `204` for `PUT :verb/policy`. The draft names no status, and RFC
  9110 §9.3.4 allows the `200` with a body the core sends. `AUTHZ/READERS-COMPOSE` also writes a `readers:`
  matcher while gated on `source-languages` alone, and the core refuses it `400` as an unknown matcher; it belongs
  behind `readers-matchers`.
- `OPT/TYPED-03` reads `GET /act?prefix=…&filter=…`, the objects extension's collection listing, gated on
  `typed-values` alone; it belongs behind the listing token too.
- `OPT/DATAPLANE-04` declares a property through `:verb/props` (`data-properties`) while gated on `data-plane`.
  The draft leaves that route server-defined; the core takes declarations from its configuration.

A MUST the core misses, filed as #58:

- `AUTHZ/NONREADER-PRECONDITION`: a `PUT` that a caller who may write and may not read is authorized to make
  succeeds and carries the object's `ETag`. §non-reader: the server MUST NOT send that caller the object's `ETag`.
  Fixed by #58, which leaves the `ETag` off that answer.

A core bug, filed as #204: `DISCOVERY/VARY` failed because the discovery `401` carried no `Vary: Authorization`.
It was not suite strictness, and #209 fixed it; the check passes at the pin.

Where the draft is silent and restactd's check is stricter (`OPT/HOOKNAME-01`, `COMPOSE/EDGE-KIND` and
`OPT/DATAPLANE-04`), the core keeps its answer, and restactd#1767 relaxed the checks: the first two pass and `OPT/DATAPLANE-04` skips (Nathan,
2026-11-12).

### The CI job

- Separate jobs in `ci.yml`, running beside `ci`: `restactd-source`, which fetches the source with the token, and
  `conformance`, which builds and runs. A conformance red then does not hide the unit
  tests' results, and the stopgap's Rust build does not lengthen `ci`. It costs one or two billed minutes for the
  repeated checkout, Node setup and `pnpm install`.
- Triggers, concurrency, `permissions: contents: read` and `cache-mode: none` are the workflow's, unchanged.
- `runs-on: ubuntu-latest` for both; `timeout-minutes` 5 for `restactd-source` and 15 for `conformance`, so the
  harness's 5-minute limit on the binary ends a hung check first.
- Node from `mise.toml` only (22.23.4). The run checks protocol behaviour; the Node 22 and 24 split stays with
  the unit tests (ADR 0001).
- A fork PR has no secret, so `restactd-source` fails at its checkout and `conformance` is skipped. GitHub counts a
  skipped job as passing a required check, so a branch rule must require both jobs, never `conformance` alone.
- GitHub passes no Actions secret to a run Dependabot triggers, so the restactd checkout fails on Dependabot PRs
  unless the token is also stored as a Dependabot secret. It is stored as both (Nathan, 2026-11-12); it reaches
  only the `restactd-source` job.
- Locally, a developer builds the binary in a restactd checkout at `RESTACTD_REF` and runs
  `RESTACTD_DIR=/abs/path/to/restactd RESTACT_CONFORMANCE_FIXTURES=<asset fixtures dir> pnpm conformance`.

### Threat model

- Only the `restactd-source` job holds the read token, and it runs nothing but GitHub's checkout and upload actions.
  `pnpm install` lifecycle scripts, cargo build scripts, the harness and the binary run in `conformance`, a job on
  another runner that never references the secret, so they cannot recover it from memory. The token reads
  restactd and writes nowhere.
- `cargo build` runs the build scripts of the 46 crates restactd's lockfile pins, on an ephemeral runner with no
  secret in its environment. A malicious restactd commit reaches CI only through a reviewed bump of `RESTACTD_REF`.
  A commit id names the source as exactly as a sha256 names an asset, but the bytes are built here rather than
  the ones restactd tested, the cost the Decision above accepts until the release.
- A Dependabot bump of `actions/checkout` or `actions/upload-artifact` runs in `restactd-source` with the token
  before anyone reviews it, once the 3-day cooldown has passed. The token reads restactd and writes nowhere, so the
  exposure is read access to a private repository for a reviewed-later action version. The artifact holds restactd's
  source for one day and is readable by anyone who can read this repository's Actions runs, the same people who can
  read the logs.
- The binary deploys JavaScript verbs of its own through the core. They run on the pool with the authority of the
  token that called them and no environment, files or network (ADR 0001, ADR 0003), like any untrusted verb. Its
  requests and object values reach only the core, which treats them as any caller's, so a hostile check gains no
  more than its token's subject holds on a server that lives for one run.
- The server listens on `127.0.0.1` only. The HS256 secret lives in the harness process for one run, and the
  tokens expire in an hour and verify nowhere else.

### Alternatives considered

- Building the wasm fixtures with `cargo-component`: a second toolchain and three guest builds, minutes on a cold
  runner, for bytes the core refuses unread until #27.
- A step in `ci`: one billed job, but about two more minutes in series and one red for two different gates.
- A new workspace package for the harness: a manifest repeating devDependencies `@restact/hono` already has,
  whose tests already hold the #57 rig.
- Accepting the release layout now: unused until restactd#485, and the switch is one input.
- Computing `RESTACT_CONFORMANCE_REQUIRE_FEATURES` from the server's discovery: it would require whatever the
  server advertises, so a lost feature would skip, which is what the variable guards against.
- Answering `204` to `PUT :verb/policy` and leaving the anonymous discovery document cacheable: the draft requires
  neither, and the core follows the draft, not the reference host.
- Keeping the pin in a file the harness reads: one more workflow step to read it, for a value only the job uses.

### Consequences

- The job runs before restactd#485, at the price of a Rust toolchain and a private checkout on every run.
- Most of the list waits on restactd, not on this repository, and a bump of the nightly pin is how it shrinks.

Revisit when, besides the list above:

- The harness parses `--format json`, which the pinned binary prints, instead of the table.
- The harness sets a `maxTicks` (#17): `CORE/LIM-02` then leaves the WARN list.
- This repository becomes public while restactd is private: the `restact-conformance` artifact is restactd's private
  nightly binary and fixtures, readable for one day by anyone who can read this repository's Actions runs. #59 did not
  end that hand-off; it stops when this repository stays private or the asset is public.
- The jobs move to self-hosted runners: the isolation rests on each job having a runner
  of its own, so those runners must be ephemeral and take one job each.

### Tests for the harness

Written first by test-engineer in `packages/hono/test/conformance.test.ts`; none needs the binary.

Parsing and the judge:

1. A captured output of the pinned binary, ANSI escapes and ` [N ms]` suffixes included, parses to the right id
   and outcome for every result line, ids longer than 13 characters included. `target:`, `advertised features:`
   and the slowest-checks block are ignored.
2. A missing summary, a summary whose counts differ from the lines, and an id printed twice are each an error.
3. Exit 2, any code other than 0 or 1, and a signal are errors whatever the lines say; exit 1 with no FAIL and
   exit 0 with a FAIL are errors.
4. An unlisted FAIL and an unlisted WARN are errors naming the id.
5. A listed FAIL that comes out PASS, SKIP, WARN or absent is an error naming the id, and the same for a listed
   WARN.
6. A SKIP whose reason names `RESTACT_FIX_DEMO` or `RESTACT_TOKEN_ALICE` is an error; one naming an unadvertised
   feature is not.
7. Every problem in a run is reported together, not the first alone.
8. Every entry in `expected.ts` has the outcome FAIL or WARN and names an issue (`#n` or `owner/repo#n`).

Tokens and environment:

9. Each token verifies under the real `bearerProvider` with the run's secret, issuer and audience as the subject
   it names, and gina's principal has `builders` in its groups.
10. The core refuses `RESTACT_TOKEN_DELEGATED_AUD` with `401`, and accepts the same claims without
    `restact-delegated`, so the refusal comes from the reserved value alone.
11. A token signed with another run's secret is refused, two runs draw different secrets, and `exp` is at most an
    hour out.
12. The binary's environment holds exactly the variables of step 5, even when the parent's has
    `RESTACT_CONFORMANCE_ONLY`, `RESTACT_CONFORMANCE_NORMALIZED_PATHS` or another `RESTACT_` variable set.
13. A relative `RESTACTD_DIR`, or a checkout without the binary, stops the harness with a message before the server
    starts.

Server and ports, on the real pool:

15. `<base>/.well-known/restact` answers `200`, and its `features` equal the required list.
16. Every port route deploys `201` under the `conformance` token on a fresh core; no route carries `fuel`;
    `conf:slow` has `wall_ms=300` and `conf:run` `wall_ms=2000`.
17. Through the core: `conf:run` with `echo hi` answers `hi`; `call conf:other echo z` answers `via conf:other: z`;
    `conf:wc?input=alpha%20beta%20gamma` answers `3`; `conf:slow` with `loop` is `504` `timeout`; `conf:run` with
    `grow 100` is `507` `memory-limit`; `conf:fan` with
    `fanout conf:other 40` is `508`. These are the inputs the checks send.

Pass count and `main.ts`, run against a stand-in binary (a shell script at the path the harness expects):

18. The judge fails a run whose PASS count is below or above `EXPECTED_PASSES`, and a pinned run with one PASS turned
    into a SKIP.
    Test 18b does the same for a SKIP count below or above `EXPECTED_SKIPS`.
19. `main.ts` exits 0 on the pinned table and non-zero when the run has problems, the binary cannot be spawned or the
    table arrives on stderr; it passes the binary's stderr through, leaves its temporary directory empty, and exits 2
    with a message, no stack, for a `RESTACTD_DIR` without the binary. The eight spawned runs cost a process each;
    running them in-process is not worth the rework.

CI mode (the nightly asset, #59):

20. `RESTACT_CONFORMANCE_BIN` and `RESTACT_CONFORMANCE_FIXTURES` resolve to the binary and the seven real fixtures.
21. `RESTACTD_DIR` with `RESTACT_CONFORMANCE_FIXTURES` returns the checkout's binary and the seven real fixtures.
22. No mode, both binaries, a binary without `RESTACT_CONFORMANCE_FIXTURES` (a checkout alone included), and a relative
    or incomplete fixtures directory in local mode are each a configuration error.
23. CI mode rejects a relative path, a missing binary, and each of the seven fixtures missing in turn.
24. `main.ts` in CI mode gives the binary the real fixture paths.
25. `main.ts` with no mode exits 2 naming both modes.

### Command sequence

Scripts: the root `package.json` gets `"conformance": "pnpm --filter @restact/hono conformance"`, and
`packages/hono` gets `"conformance": "node ../runner/scripts/ensure-gen.ts && node test/conformance/main.ts"`.

`RESTACTD_REF` is in the workflow `env`. The `restactd-source` job (`permissions: contents: read`, 5 minutes) runs
`actions/checkout` with `repository: restact/restactd`, `ref: ${{ env.RESTACTD_REF }}`,
`token: ${{ secrets.RESTACTD_READ_TOKEN }}`, `path: restactd` and `persist-credentials: false`, then
`actions/upload-artifact` of `restactd` without `.git` (hidden files kept, `retention-days: 1`), both pinned by SHA,
and nothing else.

The `conformance` job, `needs: restactd-source`, runs (the step layout is illustrative; the commands are exact):

1. `actions/checkout` of this repository, pinned as in `ci`, with `persist-credentials: false`.
2. `actions/download-artifact` of `restactd-source` into `restactd`.
3. In `restactd`: `rustup toolchain install --profile minimal --no-self-update`, then
   `cargo build --locked -p restact-conformance`.
4. `pnpm/action-setup` and `actions/setup-node` with `node-version-file: mise.toml` and
   `package-manager-cache: false`, pinned as in `ci`.
5. `pnpm install --frozen-lockfile`.
6. `pnpm conformance` with `RESTACTD_DIR: ${{ github.workspace }}/restactd`.

Amendment line, 2026-11-25 (#17): the js runner moved to nightly-20261123 (ADR 0002); the conformance binary stays at
nightly-20261122. The first pass is 90 PASS, 0 FAIL, 2 WARN and 68 SKIP; `EXPECTED_PASSES` is 90 and `CORE/LIM-01`
left the list.

Amendment line, 2026-11-25 (#288): the core passes a script's `mem_mb` to the runner as its heap cap (ADR 0009 section
4), so `CORE/LIM-05` passes. The first pass is 91 PASS, 0 FAIL, 1 WARN and 68 SKIP; `EXPECTED_PASSES` is 91.

Amendment line, 2026-12-03 (#265): a core with `idempotency` honors `Idempotency-Key` (ADR 0029). `REC/IDEM-01` is gated on
the `idempotency-key` feature, which the core advertises since restact/restact-js#527, so it passes; `expected.ts` carries
the counts.

Amendment line, 2026-12-05 (#463, #312): the core runs `objectBinding: "strict"`, the default under authentication (ADR
0027). `deployPorts` creates the objects the ports hang from, as the deploying principal, and the deploying principal is
alice, as in restactd's own run; alice and bob carry `identity:disclose`, the consent `OPT/WSCOPE-SETSUBJECT` needs.
`REQUIRED_FEATURES` gains `object-binding` and `ancestor-creation-guard`. The binary also gets `RESTACT_FIX_OBJPROBE`,
the base-op write-scope probe (`obj_probe_wscope_sdk.wasm`, restactd#1953), and `RESTACT_FIX_BYTES`, so the
`OPT/WSCOPE-` checks run. The asset's `obj_probe_sdk.wasm` (`RESTACT_FIX_OBJPROBE_EVENT`) is for `OPT/WSCOPE-PUBLISH`,
which the core skips, so it is not passed. The second pass selects `OPT/WEBHOOK-` as well; its core has `webhooks` and a
`secrets` mount (`ws/{id}/secrets/{id}`), with the key path and its owner given to the binary, and it requires
`webhook-verification`. The five `OPT/WEBHOOK-` checks pass, so the second pass has no expected reds: 26 PASS and 2
SKIP, `HTTPV_PASSES` 26. The second pass also selects `OBJ/READ-TIER-GET`, so a change in its answer is judged; it skips
today, because the core serves no `/props` for a verb (restact-js#186, which tracks it). The core advertises
`idempotency-key` (#527), so `REC/IDEM-01` passes. The first pass is 126 PASS, 4 FAIL, 1 WARN and 68 SKIP;
`EXPECTED_PASSES` is 126 and `EXPECTED_SKIPS` is 68, 8 more than the 60 before this amendment: `AUTHZ/REDEPLOY-GRANTEE`,
`AUTHZ/REDEPLOY-MANAGE-403` and `OPT/VERB-OWNED-04`, which the runner runs only in implicit binding
(restact/restactd#1954); and `OPT/VERB-OWNED-03`, `OPT/WSCOPE-PUBLISH` and the three `OPT/WSCOPE-RUNS-AS-` checks,
whose features the core does not advertise.

Amendment line, 2026-12-05 (#463): the asset job pins release `nightly-20261205`, asset
`restact-conformance-v0.0.0-nightly.20261205-x86_64-unknown-linux-gnu.tar.gz`, sha256
`b1c28e37c8f4fac71ab42960ae7f2bfcfd10ab3eaccaddbd328d1216f3ee80be`. The first pass is 126 PASS, 0 FAIL, 1 WARN and 72
SKIP; `EXPECTED_SKIPS` is 72. The four expected reds of the write-scope checks (`OPT/WSCOPE-PATCH`, `-SETBYTES`,
`-SETBYTESAT` and `-SHARED`, restact/restactd#1936 and #1938) are gone from the list: the binary now skips them, for
`active-properties`, `object-binary-write` and the verb's `/props`, none of which the core advertises or serves. The
second pass is unchanged at 26 PASS, 0 FAIL and 2 SKIP.

Amendment line, 2026-12-08: restactd is public, so the `restactd-asset` job reads the release with the job's own
`github.token` (`contents: read`) and no secret; the job runs only `gh release download`, `sha256sum`, tar and the
upload action.

Amendment line, 2026-12-09 (#114): the read token and its threat model are retired. Neither the Actions nor the
Dependabot secret `RESTACTD_READ_TOKEN` exists, and no fine-grained token for it remains. The text above that names
the token describes the retired cargo job (`restactd-source`), not the asset job.

Amendment line, 2026-12-14 (#532): the asset job pins release `nightly-20261214`, asset
`restact-conformance-v0.0.0-nightly.20261214-x86_64-unknown-linux-gnu.tar.gz`, sha256
`7bcd7e562e276733010a6fd7dbe71104ffa1c1d1f4eb08cf426f2baa8e0793bf`. The first pass is 134 PASS, 0 FAIL, 1 WARN and 65
SKIP (`OPT/VERB-SCHEMAS-03` is new); the third is 12 PASS, 0 FAIL and 0 SKIP, since `OPT/ACCESSOR-GET` and
`OPT/ACCESSOR-LIST` pass; the second is unchanged at 26 PASS and 2 SKIP.

Amendment line, 2026-12-20 (#717): the asset job pins release `v0.1.0-rc.1` (restactd commit
`efeb6a871acc9c0c8c0b7218d3e29370553ae6bf`, the first binary that requests `/act`), asset
`restact-conformance-v0.1.0-rc.1-x86_64-unknown-linux-gnu.tar.gz`, sha256
`04aa30f3a2a6b0e650c7519b434d0440c3d92fad5daf850221f54d6bf16cc522`. The first pass is 135 PASS, 3 FAIL, 1 WARN and 74
SKIP; `EXPECTED_PASSES` is 135 and `EXPECTED_SKIPS` is 74. `CORE/VPROP-HEAD` and `OPT/GRANT-FLAGS` are new and pass; the
nine `OPT/OBJACCESS-` checks are new and skip, for `object-access-read`, which the core does not advertise. Three expected
reds join the list: `CORE/META-ENTRY`, since the meta body does not list the verb's grants (#699); `OPT/WSCOPE-ECHO`,
since a write-scope member with one leading `/` is refused instead of read without it (#731); and `OPT/LEADSLASH-VERB`,
whose check deploys with `event=allow`, which the core refuses `400` because it does not implement `event`, so the
leading-slash cell never runs (#731). The second pass is unchanged at 26 PASS and 2 SKIP, the third at 12 PASS and 0 SKIP.

Amendment line, 2026-12-21 (#731): the pin is unchanged at `v0.1.0-rc.1`. The core reads a write-scope member sent with
one leading `/` as the member without it, so `OPT/WSCOPE-ECHO` passes and is gone from the list. The first pass is 136
PASS, 2 FAIL, 1 WARN and 74 SKIP; `EXPECTED_PASSES` is 136 and `EXPECTED_SKIPS` stays 74. `OPT/LEADSLASH-VERB` stays
listed and names restact/restactd#2282, not #731: its deploy sends `event=allow` without a gate on the event capability,
the core answers `400`, and the leading-slash cell never runs. The second and third passes are unchanged.

Amendment line, 2026-12-22 (#699): the pin is unchanged at `v0.1.0-rc.1`, which carries `CORE/META-ENTRY` and
`CORE/VPROP-HEAD`. `meta` sends `grants`, so the legs of `CORE/META-ENTRY` on `route`, `verb`, `grants` and one body for
every reader pass. The check stays listed and names restact/restactd#2313, not #699: where discovery lists
`data-properties` it declares a property with a `PUT` of the verb's `/props` without asking whether the server exposes
it, and the core, which does not serve `/props` (#186), answers `404`, so the re-check of that verb and the
source-languages leg never run. Its line in `pinned-run.txt` is the one the CI
run of the change printed. The counts are unchanged: 136 PASS, 2 FAIL, 1 WARN and 74 SKIP. `CORE/VPROP-HEAD` passes.

Amendment line, 2026-12-22 (#701): the pin is unchanged at `v0.1.0-rc.1`. The second pass is 24 PASS, 2 FAIL and 2
SKIP; `HTTPV_PASSES` is 24 and `HTTPV_SKIPS` stays 2. `OPT/HTTPV-MCP-RESPONSE` and `OPT/HTTPV-MCP-BINARY` call the
MCP tool `invoke_verb`, which the facet no longer has ([ADR 0047](0047-mcp-six-tools.md)), so both are listed with the
cause `Unknown tool` against #761. Nathan Byrd ruled on 2026-12-22 that they are listed on the condition that a stale
pin cannot stay unseen. Two things carry it. The weekly job `conformance-pin` in `slow.yml` fails when restactd has a
version release, release candidates included, newer than the pinned one, or when the pinned release is gone. #261,
before the first npm publish, requires the pin to move. Drafts and nightlies do not count: restactd's release workflow
schedules nightlies weekly, and a job that is always red is not read. The pin is still bumped by hand and nothing bumps
it automatically; the job reports a stale one.

Amendment line, 2026-12-22 (#696): the pin is unchanged at `v0.1.0-rc.1`. That binary seeds its webhook key with a
`PUT` of `value`, which a secrets mount refuses in favour of `seal` ([ADR 0030](0030-secrets-mount.md)), so
`OPT/WEBHOOK-GITHUB`, `-STRIPE`, `-SLACK`, `-STANDARD` and `-METHOD` are skipped. Nathan Byrd ruled on 2026-12-22 that
they are expected skips, each with its exact cause, `the secrets mount refused the key (status 400)` and the refusal's
text, until [#761](https://github.com/restact/restact-js/issues/761) moves the pin. An expected entry may name `SKIP`;
another cause, a pass or a missing line fails the run. The second pass is 19 PASS, 2 FAIL (the two MCP checks above), 0
WARN and 7 SKIP; `HTTPV_PASSES` is 19 and `HTTPV_SKIPS` is 7. No black-box check of webhook deliveries runs until the pin
moves; the core's [delivery tests over HTTP](../../packages/core/test/webhookHttp.suite.ts) cover them.

Amendment line, 2026-12-23 (#706): the pin is unchanged at `v0.1.0-rc.1`. That binary's `OPT/HTTPV-LOCATION` wants a
relative `Location` refused with `500`, which holds only for a server that does not advertise
`verb-relative-location`; the core advertises it ([ADR 0011](0011-http-verbs.md)) and answers `303`. restactd's main
leaves that case out for a server with the token, and no release holds the change. Nathan Byrd ruled on 2026-12-23 that
the check is an expected FAIL with the cause `a relative reference: status 303 (wanted 500)`, until
[#761](https://github.com/restact/restact-js/issues/761) moves the pin. The check stops there, so its last two cases, an
absolute URL under `same-origin` and an empty value, do not run;
[`httpRules.test.ts`](../../packages/core/test/httpRules.test.ts) covers both. The second pass requires
`verb-relative-location` and is 18 PASS, 3 FAIL, 0 WARN and 7 SKIP; `HTTPV_PASSES` is 18.

Amendment line, 2026-12-24 (#896): the pin is unchanged at `v0.1.0-rc.1`. The core requires `kind` on an upload, and that
binary uploads without it, so nine checks of the first pass fail. `OPT/CAP-01`, `OPT/LIM-03`, `OPT/VERB-OWNED-02`,
`AUTHZ/OWNER-01`, `DISCOVERY/FILTERED`, `DISCOVERY/EXEC-ONLY` and `DISCOVERY/HIDDEN-INVOKE-403` get the `400` that names
`kind`. `AUTHZ/ANON-401` and `AUTHZ/OTHER-403` get `404` for the verb `AUTHZ/OWNER-01` could not deploy. Nathan Byrd ruled
on 2026-12-24 that the nine are expected FAILs, each with its exact cause, until
[#761](https://github.com/restact/restact-js/issues/761) moves the pin to a release with
[restact/restactd#2542](https://github.com/restact/restactd/pull/2542), which states the kind. The first pass is 127 PASS,
11 FAIL, 1 WARN and 74 SKIP; `EXPECTED_PASSES` is 127 and `EXPECTED_SKIPS` stays 74. The lines in `pinned-run.txt` are
the ones the CI run of the change printed. The second and third passes are unchanged. No entry under #761 may outlive the
pin or reach a release: `packages/hono/test/conformancePinGuard.test.ts`, which
`pnpm test` runs, fails while one is listed and `RESTACT_CONFORMANCE_TAG` is not `v0.1.0-rc.1`, the packages are not at
`0.0.0`, or one of them is not private.

Amendment line, 2026-12-24 (#897): the pin is unchanged at `v0.1.0-rc.1`. The core advertises `verb-private-default`, so
four checks of the first pass that were skipped now run. `AUTHZ/BORN-PRIVATE`, `AUTHZ/EXEC-PUBLIC` and
`AUTHZ/KEEP-ON-REPLACE` upload without `kind` and get the `400` that names it. Nathan Byrd ruled on 2026-12-24 that they
join the nine above as expected FAILs, each with its exact cause, until
[#761](https://github.com/restact/restact-js/issues/761) moves the pin. `AUTHZ/EXEC-STRICT` passes, but only because the
missing `kind` is also a `400`, so it does not test `exec` until then;
[`verbPrivateDefault.test.ts`](../../packages/core/test/verbPrivateDefault.test.ts) does. The first pass is 128 PASS, 14
FAIL, 1 WARN and 70 SKIP; `EXPECTED_PASSES` is 128 and `EXPECTED_SKIPS` is 70. The lines in `pinned-run.txt` are the ones
the CI run of the change printed. The second and third passes are unchanged.

Amendment line, 2026-12-24 (#840): the pin is unchanged at `v0.1.0-rc.1`. The core advertises `delete-refuse-cascade`, and
`REQUIRED_FEATURES` has it. That binary has no check for the token, so no count moves. restactd's
`OPT/DELETE-REFUSE-CASCADE` and `AUTHZ/CASCADE-REFUSE-PARITY` run once
[#761](https://github.com/restact/restact-js/issues/761) moves the pin; until then
[`cascadeRefuse.test.ts`](../../packages/core/test/cascadeRefuse.test.ts) covers the rule.

Amendment line, 2026-12-26 (#261, #761): the asset job pins release `v0.1.0-rc.2` (restactd commit
`9060bd7904ddda0e6a4ae8ef7e69197a5e731b60`), asset `restact-conformance-v0.1.0-rc.2-x86_64-unknown-linux-gnu.tar.gz`,
sha256 `c82aac06f0109b89254b1001b8dae8da514de8cbb92c06f4e63682ae9a887a9d`, with the runners of the same release. The first
pass is 193 PASS, 0 FAIL, 1 WARN and 91 SKIP; `EXPECTED_PASSES` is 193 and `EXPECTED_SKIPS` is 91. That binary states the
kind of an upload, so the twelve checks listed for it pass and `AUTHZ/EXEC-STRICT` tests `exec`. `CORE/META-ENTRY` asks
whether the server exposes a verb's `/props` (restact/restactd#2313) and `OPT/LEADSLASH-VERB` no longer needs the event
capability (restact/restactd#2282), so both pass and leave the list, which holds the WARN of `CORE/LIM-02` alone.
The 27 `OPT/JSG-` checks of the JavaScript guest contract that the core draft holds are new and pass. The new SKIPs are
for features the core does not advertise and for Python, and `CORE/CORS-01` skips because the run names no allowed origin
(`RESTACT_CONFORMANCE_CORS_ORIGIN`).

The second pass also selects `OPT/PRES-`, `OPT/SECRETS-`, `OPT/FAILDETAIL-TRAP`, the ten `OPT/JSG-` checks of the HTTP
Verbs draft (and `OPT/JSG-JOBS-HANDLED`, which shares a prefix with one of them), and `OPT/DELETE-REFUSE-CASCADE` and `AUTHZ/CASCADE-REFUSE-PARITY`, which the Objects draft holds and
`--profile core` leaves out. It gets the mount's path in
`RESTACT_CONFORMANCE_SECRETS_PATH` and the fixture `http_probe_query.wasm` in `RESTACT_FIX_HTTP_QUERY`, and requires
`secrets-management`. The MCP checks call the six tools, the webhook checks
write their keys through `seal`, and `OPT/HTTPV-LOCATION` leaves the relative reference to `OPT/HTTPV-LOCATION-RELATIVE`.
The third pass also runs `OPT/ACCESSOR-QUERY-01`, which its prefix selects, and
`OPT/PRES-VIEW-01`, whose verb `get` this core deploys only with accessors on; it is 14 PASS and 0 SKIP. No entry under
#761 is left, so `conformancePinGuard.test.ts` is removed with it.

Amendment line, 2026-12-26 (#706): the core advertises `request-api-root`, so `OPT/HTTPV-API-ROOT` runs. The pin
and the other passes are unchanged.

Amendment line, 2026-12-26 (#689): the core advertises `verb-http-query` with `verb-http-handler`, so the six
`OPT/HTTPV-QUERY-` checks run in the second pass, which now requires the token. The pin and the other
passes are unchanged.

Amendment line, 2026-12-26 (#703): the core advertises `object-delete`, and `REQUIRED_FEATURES` has it. The second pass
also selects `OPT/OBJDELETE-`, seven checks of the Objects draft. Six pass. `OPT/OBJDELETE-FUNCTION` sends a function's
input as `GET` content, which the core draft makes a MAY and this core refuses, so it gets `400` before the function runs.
Nathan Byrd ruled on 2026-12-26 that it is an expected FAIL, pinned to that refusal, until a checker with
[restact/restactd#2749](https://github.com/restact/restactd/issues/2749) fixed is pinned.
[`objectDelete.test.ts`](../../packages/core/test/objectDelete.test.ts) covers a function's refused delete until then. The
pin and the other passes are unchanged.

Amendment line, 2026-12-27 (#983): the core serves secrets at `/secrets` and has no mount and no `seal`
([ADR 0030](0030-secrets-mount.md)), so what this record says of a mount path, `RESTACT_CONFORMANCE_SECRETS_PATH` and
`RESTACT_CONFORMANCE_WEBHOOK_SECRET_PATH` no longer applies: the second pass gives the binary the owner of the webhook keys
alone. The checks of `/secrets` are in restact/restactd#2779. `v0.1.0-rc.2` seeds its keys through `seal`, so its
`OPT/SECRETS-` and `OPT/WEBHOOK-` checks skip and the second pass is off its counts until `RESTACT_CONFORMANCE_TAG` names a
release with the new checks. `pinned-run-http-verbs.txt`, `HTTPV_PASSES` and `HTTPV_SKIPS` record the pinned binary's run and
move with the tag. No skip is listed as expected meanwhile, so the job stays red and this change cannot merge unnoticed.

### The Objects checks

`--profile core` leaves out the checks of the Objects draft. The second pass runs those whose feature the core advertises
and that a server can answer without a verb's `/props`. It is 90 PASS, 3 FAIL, 0 WARN and 5 SKIP.

- Two FAILs, `OPT/OBJDELETE-FUNCTION` and `OPT/OBJREMOVE-01`, send a function's input as `GET` content, which this core
  refuses ([restact/restactd#2749](https://github.com/restact/restactd/issues/2749)). The third, `OPT/PUTNULL-05`, refuses
  the `200` that this core answers to a `PUT` that replaces an object
  ([restact/restactd#2785](https://github.com/restact/restactd/issues/2785)).
- The checks that declare a property through `/props` are not selected, since the core serves no `/props` for a verb
  (#186): `OPT/DATAPROP-`, `OPT/PROPDEF-`, `OPT/PUTNULL-FINAL` and `OPT/OBJQUERY-ORDER-`. `OBJ/READ-TIER-GET` and
  `AUTHZ/ANCESTOR-CLAIM-VERB-FRAME` are selected and skip for the same reason.
- `OPT/OBJBIND-IMPLICIT-DELETE` is not selected: it needs implicit binding, and every pass runs with strict binding.
- `OBJ/READ-TIER-WRITE-REFUSED` is not selected: it needs a server without `object-data-access`, which the core advertises.
- The checks of Python and of features the core does not advertise are not selected.

## Amendment, 2026-12-15: composition under Deno and Bun (#614)

Nathan Byrd's ruling on [#614](https://github.com/restact/restact-js/issues/614) lists composition on the pool over
child processes (ADR 0010, amendment of 2026-12-15), so the run no longer stops at Node. "The harness" above says it runs
on Node only and that Deno, Bun and workerd are not under the run; that holds now for workerd alone.

- `pnpm conformance:deno` and `pnpm conformance:bun` run `packages/hono/test/conformance/main.ts` with `--composition
  --runtime deno|bun` on the named runtime, with the binary and fixtures configured as for `pnpm conformance`. Each of
  the three passes is narrowed to its composition cells, and each cell is expected as the Node pass's pinned table has it,
  counts and reds derived from the pinned files. The run exits 2 when the process is not on the named runtime.
- It warms a chain of 8 verbs to `200` before it starts the binary, so the first call to each new child process (50 to 90
  ms) and the process starts do not fall inside a cell's 2 s wall. No cell is skipped.
- The `conformance` job in `ci.yml` sets up Deno 2.9.7 and Bun 1.4.4 and runs both after the Node passes, 8 minutes
  each; the job timeout goes from 15 to 30 minutes. Measured on a development machine: core 12 passed and 1 skipped, HTTP
  verbs 1, accessors 1, each as the Node pass has it. The hosted runner's timings are not measured yet.
- No cell has a Deno or Bun exemption. Bun answers a guest stack overflow `memory-limit` like every other engine (#80, closed by the 2026-12-16 re-pin), so the pool smoke has no exemption either.

## Amendment, 2026-12-30: a leg on the process pool

For ADR 0024 slice 9 ([#247](https://github.com/restact/restact-js/issues/247),
[#1030](https://github.com/restact/restact-js/pull/1030)).
[Nathan approved](https://github.com/restact/restact-js/issues/247#issuecomment-8165599146) the line and the limit on
2026-12-28.

- The `conformance` job runs the three passes again, with `main.ts --driver process`: `createProcessPool({ size:
  8 })` under bubblewrap, the image's own, on `ubuntu-26.04`. The leg fails with exit 2 unless `containment` is
  `bubblewrap` with reach `test`. The step has 20 minutes and the job's limit is 60, up from 30.
- `sameCells` compares every pass, on both drivers, with its pinned table by id, so a PASS and a SKIP that change places
  fail the run.
- `sameDiscovery` requires the contained server's `service.features` and each verb's `interfaces` to equal those of a
  server on the thread pool, before and after the deploys. It does not compare the whole documents.
- The leg times one start before it deploys the chain and `conf:fan`. The first call is not timed, the second is.
- The chain of depth 8 and `conf:fan` are deployed with a `wall_ms` of 2,000 plus one measured start for each of their 9
  and 18 starts, at most 30,000.
- The harness's `startServer` takes the runner to test as `makeRunner`.
