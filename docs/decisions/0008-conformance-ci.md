# 0008. Conformance in CI

Status: Accepted, 2026-11-10.

## Context

`restact-conformance --profile core` runs the checks whose defining document is the core draft, and passing it
is what passing the core means (restactd `conformance/README.md`, "Profiles"). It is a Rust binary in
restactd, a private repository with no downloadable release yet (restactd#485). Its release layout puts the
fixtures beside the binary, in `share/restact-conformance/fixtures/`: `demo.wasm`, `word_count.wasm`,
`netizen.wasm` and `counter.js`.

Before its checks, the runner's setup deploys the `conf:*` verbs it tests against as `application/wasm`
through `POST /v1/modules`, and exits 2 on any answer other than `201`. A server MUST be able to produce and
execute the WebAssembly representation (§languages), and restact-js runs uploaded components only once #27
lands. Until then the setup cannot deploy its fixtures here. `RESTACT_CONFORMANCE_NO_SETUP=1` skips the setup
for a server that has the `conf:*` verbs deployed already.

## Decision

The binary:

- CI downloads a pinned restactd release asset, the conformance binary with its fixtures, and checks it
  against a sha256 committed with the workflow before running it. A mismatch fails the job.
- The job waits on restactd#485. While the repositories are private it needs a CI secret holding a
  fine-grained token with `Contents: read` on restactd alone. GitHub grants release assets under that
  permission, so the token reads restactd's code as well as its releases; it writes to neither repository.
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
- The harness deploys the ports through the core's own `POST /v1/modules` under the `RESTACT_CONFORMANCE_TOKEN`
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
  (restactd#1239, re-pinned under #17).
- `CORE/LIM-04`, which wants `408` for a verb's timeout, and `OPT/COMP-04`, which wants `429` or `408`, while
  the draft (§limits) and restact-js answer `504`, until restactd#1149 is in the pinned release.

The job lists the expected reds by check id. A red not on the list fails the job, and so does a listed check
that passes, so the list shrinks as fixes land.

## Threat model

The binary comes from another repository's release, so the sha256 check runs before it executes. The token can
read restactd's code and releases and cannot write to either repository; it is scoped to restactd alone. The
run talks to a server on `127.0.0.1` and holds no long-lived signing secret, since the HS256 secret lives for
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

- The job cannot run until restactd#485 ships and the read token exists. Until then the core's own black-box
  tests are the gate.
- The ports can drift from the fixtures they copy, so a check can pass on a port that would fail on the
  fixture.
- The expected-red list is part of the job and changes in the same PR as the fix that turns a check green.
- The Express adapter is not under the conformance run; its black-box tests are its gate.

Revisit when:

- restactd#485 ships: pin the release asset.
- #27 lands: the run uses the runner's own setup and the wasm fixtures, and whether the ports stay as a second
  run over the JavaScript runner is decided then.
- restactd#1239 is fixed and re-pinned (#17): `CORE/LIM-01` leaves the list.
- restactd#1149 is in the pinned release: `CORE/LIM-04` and `OPT/COMP-04` leave the list.
- The repositories become public: drop the token.
