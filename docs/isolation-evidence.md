# Isolation evidence

[Documentation](README.md) · [Process executor](process-executor.md) · [Security policy](../SECURITY.md)

This page is for an operator who wants to run code from tenants who do not trust each other. It lists what the
project's tests showed for the [process pool](process-executor.md), at which revision and on which hosts, and what no
test covered. Test results are not a proof of isolation, and no third party has audited restact-js.

The results hold for `createProcessPool` from `@restact/runner/process`, on Node on Linux x64. They say nothing about
`createPool`, which does not contain a verb that escapes the engine, or about
[the other drivers](../packages/runner/README.md#which-driver-does-what).

## What was tested

|                       | Main run                                                                                                                       | Hostile programs                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Run                   | [CI, 2026-12-31](https://github.com/restact/restact-js/actions/runs/52987417715)                                               | [Slow, 2026-12-31](https://github.com/restact/restact-js/actions/runs/53004002898)                                             |
| restact-js            | [`6cf83f65f`](https://github.com/restact/restact-js/commit/6cf83f65f901f203042f7d2a230bfea7ae0548b4)                           | [`7ac17789e`](https://github.com/restact/restact-js/commit/7ac17789e80f59c2816f162dd6d0e86f979996c0)                           |
| Runners from restactd | [v0.1.0-rc.4](https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4), commit `a05aa521ba71d8e00f79fd38694896edbdbb0ea6` | [v0.1.0-rc.4](https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4), commit `a05aa521ba71d8e00f79fd38694896edbdbb0ea6` |
| `js_runner.wasm`      | sha256 `f9825fc335db96870286eb54ff9433d80ef55c925cb9998dbd245405ddf0d6b0`                                                      | sha256 `f9825fc335db96870286eb54ff9433d80ef55c925cb9998dbd245405ddf0d6b0`                                                      |
| `SHA256SUMS` (wasm)   | sha256 `3641d94415016ae6baea1e0d75738e2fced968379993f7471c7b2a7f853db577`                                                      | sha256 `3641d94415016ae6baea1e0d75738e2fced968379993f7471c7b2a7f853db577`                                                      |
| Conformance binary    | v0.1.0-rc.4, archive sha256 `3f2084528c993d341847c83218d7ab2528ff55cb2f323d6defa8d4cee17cee2d`                                 | not run                                                                                                                        |
| Node                  | 22.23.4, 24.22.2 in one job, and the image's own Node on Alpine                                                                | 22.23.4                                                                                                                        |
| bubblewrap            | 0.11.1 on Ubuntu 26.04, 0.9.0 on Ubuntu 24.04                                                                                  | 0.11.1, and 0.8.0 for four tests                                                                                               |
| Machines              | GitHub-hosted `ubuntu-26.04` and `ubuntu-24.04`, x64                                                                           | GitHub-hosted `ubuntu-26.04`, x64                                                                                              |

The two commits differ only in `CHANGELOG.md`, so both runs tested the same code and the same runners. The hostile programs
run weekly and by hand, not for each change.

GitHub deletes job logs after a time. The conformance results are also kept [in the repository](#conformance).

## Results by host

No test failed in these jobs. The last column counts tests that the job skipped;
[Skipped in every job](#skipped-in-every-job) names those that no job ran.

| Host                                                            | Preset                        | What ran                                                                                                                                                                         | Job                                                                                             | Passed | Skipped |
| --------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------ | ------- |
| Ubuntu 26.04, Node 22                                           | bubblewrap                    | all tests of the runner package                                                                                                                                                  | [ci](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481617)           | 7,558  | 381     |
| Ubuntu 26.04, Node 24                                           | bubblewrap                    | all tests of the runner package                                                                                                                                                  | [test-node24](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481626)  | 7,843  | 96      |
| Ubuntu 24.04 with the `bwrap-userns-restrict` profile           | bubblewrap                    | start, end, reach, startup proof, pool and driver contract                                                                                                                       | [presets-2404](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481675) | 234    | 8       |
| Ubuntu 24.04 without that profile                               | bubblewrap                    | the pool refuses to start                                                                                                                                                        | [presets-2404](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481675) | 1      | 0       |
| Ubuntu 24.04, host as root                                      | uid                           | start, end, reach and startup proof                                                                                                                                              | [presets-2404](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481675) | 145    | 6       |
| Ubuntu 26.04, host as root                                      | uid                           | start, end, reach and startup proof                                                                                                                                              | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 145    | 6       |
| Ubuntu 26.04, host not root, with four capabilities             | uid                           | the same tests                                                                                                                                                                   | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 144    | 7       |
| Ubuntu 26.04, host as root                                      | bubblewrap                    | the pool refuses to start                                                                                                                                                        | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 1      | 0       |
| Debian in rootless podman and in rootful Docker                 | uid                           | the startup proof and one pool, in each                                                                                                                                          | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 3 each | 0       |
| Alpine in rootful Docker, with `setpriv` and `dash-binsh` added | uid                           | a pool that runs JavaScript and wasm                                                                                                                                             | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 2      | 0       |
| Ubuntu 26.04 with user namespaces off                           | bubblewrap, then uid          | bubblewrap refuses; the uid startup proof and one pool                                                                                                                           | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 1, 3   | 0       |
| Ubuntu 26.04, a podman container for each child                 | [your own launcher][launcher] | a pool runs JavaScript and wasm, ends a loop and leaves no container; a launcher with no working `end` is refused; what remains after the host is killed is recorded, not judged | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 3      | 0       |
| Ubuntu 26.04, systemd and `setpriv`                             | [your own launcher][launcher] | two unsafe launchers and one without `uncontained` are refused; a user scope runs a verb                                                                                         | [uid](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481622)          | 4      | 0       |

[launcher]: process-executor.md#your-own-launcher

Smaller steps of the same jobs, such as the startup proof at full memory and the driver contract under uid, also passed
and are not in the table.

## A second tenant is still served

These tests drive the pool over HTTP under bubblewrap, on Ubuntu 26.04 with Node 22 and Node 24. They are rows 9d.L01 to
9d.L08 of [the suite](../packages/core/test/processPoolHttp.suite.ts), in the jobs [ci](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481617) and
[test-node24](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061481626). All passed.

| While Alice's verb does this                                    | Bob's call                                                                | Tested on            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------- |
| loops until its deadline                                        | answers within 5 s, before her loop ends                                  | Hono 4 and Express 5 |
| sends five calls that fill the eight places one caller may hold | is answered after at most one of her five calls                           | Hono 4               |
| fills the JavaScript heap to its limit                          | answers before her call ends                                              | Hono 4               |
| is a component that asks for more memory than its limit         | answers **after** her call; no test sends his call while the memory grows | Hono 4               |
| is a component of 2,049,746 bytes being compiled at deploy      | answers before the compile ends                                           | Hono 4               |

Her loop and her full heap end with the same status and error code as on `createPool`, and her component is refused the
extra memory. One test searches the pool's responses up to that point, errors included, and finds neither the containment
report nor the host paths it looks for.

The live rows did not run on Hono 5, on Express 4, under the uid preset, on Ubuntu 24.04, or with more than two tenants. They check
that Bob is served, not how much slower he is served.

[One verb, two callers](../examples/two-principal-node/README.md) shows the other half: two callers run the same verb,
each gets only the objects that the policies admit, and only the owner of a namespace decides what runs there. Its test
runs on `createPool`, not on the process pool.

[When a verb runs out of time](when-time-runs-out.md) says what happens to validation, compilation, asynchronous imports
and commits at the deadline.

## Conformance

The job [conformance](https://github.com/restact/restact-js/actions/runs/52987417715/job/164061702096) runs restactd's conformance suite against the core on Hono 4, once on `createPool` and once on
the process pool under bubblewrap. Both gave the same outcome for every check.

| Pass                                                                                                 | Passed | Failed | Warned | Skipped |
| ---------------------------------------------------------------------------------------------------- | ------ | ------ | ------ | ------- |
| [Core](../packages/hono/test/conformance/pinned-run.txt)                                             | 197    | 0      | 1      | 106     |
| [HTTP verbs, MCP, webhooks and secrets](../packages/hono/test/conformance/pinned-run-http-verbs.txt) | 105    | 0      | 0      | 12      |
| [Accessors](../packages/hono/test/conformance/pinned-run-accessors.txt)                              | 14     | 0      | 0      | 0       |

- **The warning** is `CORE/LIM-02`. The check expects `429`, the answer of a server with a compute limit, which the
  protocol recommends but does not require. Here the loop meets its deadline first and gets `504`, the protocol's answer for
  a deadline.
- **The skips** are mostly for features that restact-js does not offer, such as verbs in Python, background calls and
  event subscriptions. A few depend on the test setup: one needs an allowed CORS origin, which the run does not set. Each
  linked file gives the reason for every skip.

The suite tests the protocol, permissions included. It does not test the sandbox. It has not run on the process pool under
the uid preset, on Express, or against the [external executor](external-executor.md)
([#319](https://github.com/restact/restact-js/issues/319)).

## Hostile programs

The job [destructive](https://github.com/restact/restact-js/actions/runs/53004002898/job/164117027833) runs 15 tests, and all passed with none skipped, on the revision in the second column of [the table](#what-was-tested). Eleven
put the pool under attack or stress: programs that misbehave on purpose inside a child, a killed host, and three minutes
of load. The other four are ordinary tests on bubblewrap 0.8.0.

| Preset           | What passed                                                                                                                                                                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bubblewrap       | Zombies count against `taskLimit`. A killed host leaves no process of its pool. Three minutes of load leave the process counts where they began.                                                                                                                                                           |
| bubblewrap 0.8.0 | Two tests of a child's start, one of its end, and the whole startup proof.                                                                                                                                                                                                                                 |
| uid              | Zombies count against `taskLimit`. The helper ends a chain of forks. Children that signal their own uid do not stop the helper. The pids limit stops forks. At the scope's task limit a dead helper blocks the pool until tasks are free. A killed host and three minutes of load end as under bubblewrap. |

One of the eleven passes by recording a gap. With `kernel.yama.ptrace_scope` at 0, a program in the bubblewrap sandbox can keep
processes running after its call ends ([#909](https://github.com/restact/restact-js/issues/909)).
[Set scope 1](process-executor.md#set-yama-scope-1). That scope 1 prevents this is the kernel's documentation, not a test
result.

## What the pool leaves open

The pool reports these itself, in `runner.containment`:

- [under bubblewrap](process-executor.md#what-an-escape-keeps-under-bubblewrap): among others, the host's memory can be
  used up, no filter restricts system calls, and system files can be read;
- [under uid](process-executor.md#choose-by-host): more, such as the host's network, shared memory, `/tmp` and files that
  others may read. One test records that a slot can open another slot's file in `/dev/shm`, can see its SysV shared
  memory segment, and can reach the host's loopback address.

Use bubblewrap for tenants who are hostile to each other.

## Not tested

- **ARM.** The uid preset was [checked once by hand](process-executor.md#choose-by-host). Bubblewrap on ARM and memory
  pages larger than 4 KiB were not ([#859](https://github.com/restact/restact-js/issues/859)). The Slow run has an
  [ARM job](https://github.com/restact/restact-js/actions/runs/53004002898/job/164117027756) for the external executor; it
  skips its three tests that start a bubblewrap pool.
- **Other Linux distributions** as the host. Debian and Alpine ran only as containers on Ubuntu.
- **Kubernetes.** By reading, neither preset runs under its Restricted level.
- **The uid preset with Node 24,** and with a host that is not root on Ubuntu 24.04.
- **Bubblewrap on Ubuntu 24.04 with Node 24.**
- **The hostile programs** on Ubuntu 24.04, on Node 24, and with a uid host that is not root.
- **The conformance suite** on Node 24, on Ubuntu 24.04 and on Hono 5.
- **Your own launcher** on Ubuntu 24.04 and on Node 24.
- **File capabilities on Node** (`setcap`) for the uid host. By reading, they do not work.
- **The `docker run` command and the systemd unit** in the process executor guide. They are written from documentation.
- **Yama scope 1,** as above.
- **Real engine exploits.** The tests start programs in the place of an escaped verb. None breaks out of V8 or of the
  WebAssembly runner.
- **Side channels,** such as timing, between tenants on one machine.

The process pool runs on Linux with Node only.

### Skipped in every job

Most skips belong to another job: the uid tests, for example, skip where the host is not set up for them. On Node 22, 283
skips need JSPI, a WebAssembly feature that Node 24 has. Nineteen tests of the runner ran in no job:

- sixteen that make a startup check misread the host, such as one that finds `/dev/null` replaced. They need a shell that
  Ubuntu's `/bin/sh` is not;
- two that use nested user namespaces: the machine refused one, and CI does not turn on the other, because Ubuntu's setting
  refuses it;
- one of the uid preset that needs an account whose name is a slot's uid number, which no machine has.

Four more are marked as to do: no test yet makes those four startup checks fail on a real host.

## Repeat the checks

The [CI](../.github/workflows/ci.yml) and [slow](../.github/workflows/slow.yml) workflows hold every command. The uid and
hostile tests change settings of the machine and signal other processes, so run them only on a machine you can throw away.
For the conformance suite, see [the Hono README](../packages/hono/README.md#conformance-run). For your own host, start
the pool: it tests what a child can reach before it takes a call, and
[refuses to start](process-executor.md#refusals) where a check fails.
