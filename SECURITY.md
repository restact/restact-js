# Security policy

[Documentation](docs/README.md) · [Project overview](README.md)

restact-js hosts untrusted verb code in a sandbox and enforces a caller's authority on every object access, so security reports are welcome and taken seriously.

## Report a vulnerability

Report privately through GitHub. Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to <https://github.com/restact/restact-js/security/advisories/new>.

If you cannot use GitHub private reporting, email <security@restact.org> instead. GitHub is preferred because the report, the discussion and the fix stay in one private advisory.

Please do not open a public issue or pull request for a vulnerability, and do not post details anywhere public until a fix is available.

### What to include

- The affected package and the release or commit you tested (`git rev-parse HEAD`).
- What you expected and what happened instead, and why you think it is a security problem.
- Steps to reproduce: the Node version, the configuration, the requests you sent and, for sandbox or capability issues, the verb source.
- The impact as you understand it: what an attacker needs to start with and what they gain.
- Any suggested fix, if you have one.

A minimal reproduction is the most useful thing you can send.

## What to expect

These are targets, not promises. We aim to acknowledge a report within 3 working days, to say whether we can reproduce it within 10 working days, and to ship a fix or a mitigation for a confirmed issue within 90 days. We will keep you updated until it is resolved, and credit you in the advisory if you want that. restact-js has no bug bounty.

No third party has audited restact-js yet. Treat its confinement guarantees as claims that still need outside review.

## Automated and LLM-generated reports

A report produced by a scanner or a language model is welcome only if a person has read it and reproduced the problem against a current build. Include the reproduction. Automated reports that are unverified, or that describe a weakness without showing it, will be closed without a reply.

## Running code from other people

For the current choices, see the [runtime table](README.md#runtimes).
[Isolation for shared hosts](packages/runner/README.md#isolation-for-shared-hosts)
says what to run for tenants who do not trust each other: on Node on Linux, the process pool, `createProcessPool` from
`@restact/runner/process`. On self-hosted workerd the
[external executor](docs/external-executor.md) runs
[untrusted verbs](packages/runner/README.md#untrusted-verbs-on-workerd) in a process pool on the same
machine. The [process executor guide](docs/process-executor.md) says what that pool will and will not contain, host by host, and
[Isolation evidence](docs/isolation-evidence.md) what its tests showed. Base deployment decisions on the runner
you have installed. `trustedVerbs: true` means you trust every verb the store can
return, including code written through another host.

## Scope

In scope:

- The packages in this repository: the runner and its WASI stubs, and any host code added here (discovery, policy, invocation, the data plane and the HTTP adapters).
- The wasm verb path: restact-js runs an uploaded component in restactd's `wasm_runner.wasm`, which uses Pulley, a
  Wasmtime Tier 2 feature that gets no security advisories. The security boundary is that outer runner instance, which
  the host bounds by size, fuel, memory and the pool's deadline, and not Pulley. Untrusted verbs, wasm included, belong
  on a runner that preempts (`createPool` on Node, Deno or Bun, `createProcessPool` on Linux, the Dynamic Workers driver on hosted Cloudflare,
  or the external executor on self-hosted workerd),
  and `createCore` refuses an in-process runner unless the host sets `trustedVerbs: true`
  ([ADR 0019](docs/decisions/0019-trusted-verbs.md)). See [ADR 0015](docs/decisions/0015-wasm-verbs.md) and the runner's
  [README](packages/runner/README.md#wasm-verbs).
- The confinement claims of the REST:ACT core profile as this repository implements them, and the security claims in the specification ([restact/restact](https://github.com/restact/restact)).

Out of scope:

- Findings that need an operator to misconfigure a host in a way the documentation warns against, such as exposing it with no authentication.
- Denial of service by a caller who is within their granted quota.
- Vulnerabilities in third-party dependencies with no demonstrated effect on restact-js; report those upstream.
- Problems in the pinned WebAssembly builds themselves (`js_runner.wasm`, `wasm_compiler.wasm` and `wasm_runner.wasm`); report those to [restact/restactd](https://github.com/restact/restactd), which builds them.

## Supported versions

Security fixes land on `main`. For npm installs, upgrade all your `@restact` packages to the latest release together.
See the [version rule](CONTRIBUTING.md#version-rule) before upgrading across minor versions.
