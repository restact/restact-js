# 0024. Process executor

[Decision records](README.md) · [Isolation for shared hosts](../../packages/runner/README.md#isolation-for-shared-hosts)

Status: Accepted by Nathan, 2026-11-28, for #247, under [ADR 0023](0023-executor-family.md). Proposed 2026-11-24 against
main cda5e6a, amended 2026-11-28 by the expert board (summary on #262; consensus, 6-0 as amended), and questions 6 to 12
ruled by Nathan, 2026-11-28 (rulings 16 to 24). The range of `memoryLimitBytes` amended by Nathan, 2026-12-03, issue
#424 (section 5). The limit shell's kind amended by Nathan, 2026-12-03, issue #434 (sections 2, 4 and 7), with a probe
that would let busybox stay left to issue #435, for slice 8. The growers' stop and the data-limit comparison of
section 6 amended by Nathan, 2026-12-04, issue #247. The stack limit and the `proof-memory-start` refusal ruled by
Nathan, 2026-12-04, issue #247 (sections 2 and 6). The bubblewrap preset's status stream (`--json-status-fd`), its
tests' gate and the unreadable host setting ruled by Nathan, 2026-12-04, issue #247 (sections 7 and 8, and the
Proposals). The `/dev/null` check, first in both modes, found by the first run of the reach tests under bubblewrap
(2026-12-04, issue #247; sections 2 and 4). The limit shell reads `overflowuid` with `cat`, amended 2026-12-13 for
issue #578 and ruled by Nathan, 2026-12-29 (sections 4 and 7): dash and busybox read an integer sysctl one byte at a time, so
`read` gets only its first digit, and a launcher without `cat` fails closed (`dev-null-owner`). The reach test's
`unshare` case has its own gate, `RESTACT_UNSHARE=1`, which CI does not set, ruled by Nathan, 2026-12-13, issue #247 (the
Proposals). The `/dev/null` check also refuses a `/dev/null` that is not a character device or is a link, amended
2026-12-14 for issue #509 and ruled by Nathan, 2026-12-29 (sections 2 and 4). No opt-out clears `dev-null-write`, ruled the
same day. The end of a bubblewrap child whose init was
not checked amended by Nathan, 2026-12-19, issue #247 (section 8).

The uid preset and its helper (slice 6c, issue #247) are amended by Nathan's rulings of 2026-12-05 (the five questions of
the slice's design note: the slot's reads in step 4, the `pids.max` count and the range scan's place, sections 6 and 7),
2026-12-13 (the helper's answer never passes an end, and the proof's end after `uid-range-busy`, sections 6 and 8; the
limit shell's check of a slot's ids and the startup check of setpriv's path, issues #557 and #558, sections 2 and 7) and
2026-12-14 (the `proof-canary-lost` text of step 5, sections 6 and 8; the design of the two codes `uid-slot-ids` and
`setpriv-writable`, the shell's new argument, and no startup check of Node and the package, sections 2, 4 and 7). Two
points were ruled by Nathan, 2026-12-15, issue #247: `launcher` is the only opt-out of the uid preset's refusals
(section 7); and the startup proof's helper close has one bound (work #674, section 8). A third was ruled the same day
on issue #671: a host that is not uid 0 is allowed if it holds the four capabilities in its effective set and in its
ambient set, the ambient form is the supported one, and the file-capability form is refused at startup (section 7).
The uid preset runs `/bin/setpriv` where `/usr/bin/setpriv` does not exist, as on Alpine, ruled by Nathan, 2026-12-23,
issue #858 (section 7).
The uid preset's `maxProcesses` is at least 2, ruled by Nathan, 2026-12-23, issue #857 (section 1).
Startup also checks what setpriv, `/bin/sh`, `env`, `cat` and `readlink` load, ruled by Nathan, 2026-12-22 and
2026-12-29, issue #635 (sections 4 and 7). The two codes, the directories musl searches, the refusal of a program whose
loader gives no list and the check of the account modules are this record's design. The
other details of the uid preset were accepted by Nathan, 2026-12-29 (Proposals). The slice's measured runs of 2026-12-06 and its CI job are
under Evidence.

The wire layout, the item cap and the version rule of section 3, the order of the option check and what the limits and
`memory.oom.group` checks read (section 6) are recorded 2026-12-22 for issue #406, as built and as Nathan ruled on
2026-12-02 (issue #247). The kernel floor stays with issue #413.

Amended 2026-12-22 for slice 7 as built, issue #247: the pool's options (section 1), the measured share (section 5), the
uid preset's second helper, the loss times and the event words (section 8), the Evidence, the as-built paragraph under
Slices, the Consequences and the Proposals.

Amended 2026-12-22 for issue #502 (ruled 2026-12-15): a set-uid `/usr/bin/bwrap` is refused at startup, and a namespace
limit of 0 is named before AppArmor (section 7).

Amended 2026-12-24 (issue #247, ruled by Nathan) after the first hosted run of slice 8: at Yama scope 0 the bubblewrap
preset starts with a warning, and the survivor stays in the threat model (section 8, Threat model, What slice 8 checks).

Amended 2026-12-24 (issue #247): what slice 8's hosted runs showed (sections 5, 7 and 8, Threat model, What slice 8
checks, Slices, Test matrix, Consequences).

Amended by [ADR 0036](0036-admission.md) (2026-12-04), for #248 (its ruling R9): the last line under "Consequences", on
one caller holding the process pool, is replaced.

Amended 2026-12-26 for slice 6d, an operator's launcher, issue [#247](https://github.com/restact/restact-js/issues/247) (sections 2, 4, 6, 7 and 8 and the Evidence). Each
amendment says whether it is Nathan's ruling or this record's design.

Amended 2026-12-29 (issue [#790](https://github.com/restact/restact-js/issues/790), ruled by Nathan): the base of the wasm
clamp is 768 MiB (section 5 and the Evidence).

Amended 2026-12-30 for slice 9, issue [#247](https://github.com/restact/restact-js/issues/247): what was built (Slices),
the tenant ruling there, two notes in section 2, the Consequences and the Proposals.

Amended 2026-12-31 for [#673](https://github.com/restact/restact-js/issues/673), ruled by Nathan. The public
`./process` entry adds `preflightProcessPool` (section 1). The uid preset still requires `uidBase` and still checks
the host's temporary directory and all its ancestors, sticky directories included (sections 4 and 7).

## Context

Ruled (ruling B, Nathan, 2026-11-24): an in-repo child process with memory and time limits, an empty environment, a
launcher hook, one reference wrapper documented and tested, and a missing memory limit refused at startup. Section 4 has
the containment and preset rulings, which amend it. ADR 0023 lists the rulings cited here by number under Rulings.

ADR 0023 has what every executor shares; this record has what is true of a process alone, and continues its slice and
question numbers. Proposals are gathered under Proposals.

## Decision

### 1. The pool

`createProcessPool`, from `@restact/runner/process`, returns a promise, since it proves its limits first, and rejects
off Linux. On macOS it refuses at startup, and the thread pool serves local testing (ruling 4). Options:
`memoryLimitBytes` (1024 MiB), `taskLimit` (32), `size` (2), `maxProcesses` (9), `maxQueue` (64), `maxQueuedBytes` (256
MiB), `maxTicks`, `wasmMaxMemoryBytes`, `onLog` and `onEvent` as on `createPool`, `launcher`, `uidBase`,
`trustedLauncher` (ruling 22; was `unverifiedLauncher`), `uncontained`. A wrong type, or an option without its preset,
is a `TypeError`, and a number out of range a `RangeError`, as for `maxTicks`; the runner README has one table of the
options, with the worst case and the wasm ceilings. A started pool has a read-only `containment` report, never in
discovery, `/openapi.json` or a response: the preset and its version, whether the reach test ran, the limits, the wasm
ceiling, the uid range (the last id the helper's), `uncontained`, and `notContained`, the threat model's residuals for
that preset. The examples print it at boot (ruling 20).

Amended 2026-12-22 (issue #247; rulings by Nathan of
[2026-12-17](https://github.com/restact/restact-js/issues/247#issuecomment-7816222482) and
[2026-12-19](https://github.com/restact/restact-js/issues/247#issuecomment-7876713502)). The list above is completed as
follows (`src/process/options.ts`):

- `size` is a whole number from 1 to `maxProcesses`, `maxProcesses` from 1 to 1,024, the uid range's slot bound, and
  `maxQueue` from 0 to 4,096. Out of range is a `RangeError`. Under the uid preset `maxProcesses` is at least 2 and 1 is
  refused, since the startup proof runs two processes at once, each under its own uid (ruling by Nathan, 2026-12-23,
  [#857](https://github.com/restact/restact-js/issues/857)).
- `maxRunningPerKey` is a whole number from 1 to `size`, `max(1, size − 1)` by default. The four calls take `tree`
  (ADR 0023, Amendment, 2026-12-04).
- `precompile` is `"none"`, `"js"`, `"wasm-run"` or `"compile"`, and `"js"` by default: what a spare compiles before its
  hello. A value that is not a string is a `TypeError` and an unknown string a `RangeError`. Under a sandbox, `"js"`
  took 27 to 78 ms off a JS job's median wall time, and it costs an idle spare 6 to 8 MiB of `VmData` (Evidence, task
  11).
- `correlationId` is 1 to 128 printable ASCII characters, else the call is `host-error`, as on `createPool`.

The executor server passes the pool an internal list of extra reach targets, which no option of `createProcessPool`
reaches (section 4). The pool starts up to `size` spares as soon as it resolves.

`preflightProcessPool(options?)` takes the same `ProcessPoolOptions` and runs the same runtime, package, option
and host checks and section 6 proof as `createProcessPool`. It resolves to the same kind of read-only
`ContainmentReport`. It rejects with the same errors, with a fix for every refusal found even beyond the first
16 in the ordinary startup message. The proof still stops at the first failed behavioural step. Its canaries and
uid helper have the same cleanup rules. No runtime helper, scheduler or spare starts. No later pool can use the
result in place of its own proof.

### 2. The child

One child runs one job, with no reuse option (ruling 1). `size` warm spares that have never run a guest wait; at most
`size` start at once. A child has cwd `/`, its own process group, and stderr, of which the host keeps the first 4 KiB
and scans the rest for section 9's line. A limit shell, `/bin/sh` inside the launcher (dash or bash where the reach test
runs), runs `cd /` first, since after a `chroot` the working directory can lie outside the root, and then requires
`/dev/null` to be a character device, not a symbolic link, and opens it to write, in every mode, before any other use
of it. The open creates a regular file where `/dev` is writable and follows a link, and Node reads `/dev/null` as its
OpenSSL configuration. Where the reach test runs, the shell also requires its
own write-access test of the path to agree; where the reach test is skipped, the open alone decides, since a
write-access test there could refuse a host whose container runtime denies the access system call, and it guards
nothing in that mode. If the check fails, the shell ends at once with the one refusal `dev-null-write`, which no opt-out
clears: every later step sends its errors to `/dev/null`, so with one that does not open none of those commands runs and
their results cannot be trusted (decided 2026-12-04, issue #247; ruled by Nathan, 2026-12-29).
Under the uid preset the host also passes the slot's id, as one more argument after the helper's pid (`-` under
bubblewrap and an operator's argv, which check nothing new, as for the task limit and the helper's pid). The shell then
reads the real, effective, saved and file-system uids and gids of its own `/proc/self/status`, in both modes, right
after the `/dev/null` check and before the reach test, and ends at once with the one refusal `uid-slot-ids` when any of
the eight is not that id or they cannot be read: setpriv looks `--reuid` and `--regid` up as account names before it
parses a number, and an account source other than the files that section 7's range check reads (systemd, sss, LDAP) can
name an account by a decimal (ruling, Nathan, 2026-12-13, issue #557; the code, its text and the argument, 2026-12-14).
It runs at every start, not once at startup, since such a source can change its answer between starts, and it runs with
`uncontained: true` too, since the preset's end depends on the id. The host derives the id the shell expects and the id
setpriv is given from one value. The shell takes no slot id when it is given no helper pid, since the reach tests run it
under ids that are no slot's. The contract number of the limit shell stays 1: nothing is exported, and the host passes the
shell its own copy of the text, so no other shell reads the argument list.
It makes the reach test (section 4), sets `ulimit -d`, `-t` 300, `-c` 0, `-s` 8192, in a preset the task limit (section
5) and `-f` 0 after the reach test's opens, raises `oom_score_adj` where it can, and execs Node
through `/usr/bin/env -i`, so no variable of the host or a wrapper reaches it, under `--permission`, `--no-addons`,
`--disallow-code-generation-from-strings`, `--max-old-space-size=128` and `--openssl-config=/dev/null`, which do not
hold native code. Without the last, Node reads `/etc/ssl/openssl.cnf`, and where `/etc/ssl` stays writable a library one
child planted ran in the next (measured). A core file would hold a caller's input; a piped `core_pattern` ignores a
limit of 0, and its handler decides (source; systemd-coredump 257 stores none). The stack limit is 8 MiB, soft and hard,
for every child, whatever the host sets (ruling, Nathan, 2026-12-04, issue #247). Node's thread stacks follow
`RLIMIT_STACK` and count against `RLIMIT_DATA`: on a host whose stack limit was 16 MiB a Node 24 child counted 638 to
640 MiB at start against 600 MiB at 8 MiB, and the proof at the 896 MiB floor refused. With one stack limit the memory a
child counts at start does not depend on the host's setting. A hard stack limit under 8 MiB fails the start
(`shell-ulimit`), and a real child's main thread stack is capped at 8 MiB. A shell without these limits (POSIX 2017
requires only `ulimit -f`) fails the start. The first message carries the pid, runner pin, `integrityDigest` (the digest `gen/integrity.js` exports, [ADR 0042](0042-external-executor.md) R6 amendment) and
protocol version; one of the last three that differs from the host's fails the start, so the core never records one
compiler's hash under another's pin (ADR 0015 section 6). The child reads and hash-checks `gen/` itself, and recomputes `integrityDigest` through `src/workerd/digest.ts`, which
it imports, refusing with the `integrity` start error before its hello when the recomputation differs.

As built (2026-12-30): the code of this refusal is `reach-dev-null-write` (`src/process/refusals.ts`, and the guide's
heading). Where this record says `dev-null-write`, it is that code.

As built (2026-12-30): the pool is exported now, and the limit shell's contract number stays 1 because the host passes
the shell its own copy of the text.

A child holds any host descriptor that is not close-on-exec, inside bubblewrap too (measured). The limit shell lists
those above 2, leaving out the close-on-exec ones, its own among them, and the child closes them before it reads its
job. Node cannot list them itself: at start it sets the flag on the low ones.

Amended 2026-12-26 (issue [#247](https://github.com/restact/restact-js/issues/247); this record's design): the limit shell shows that its test finished. A shell can leave a
function early and go on. The shell empties a flag, only the last line of the reach test or of the floor's attempts sets
it, and outside skip mode a shell that finds it unset refuses with `shell-unfinished` in a command of its own, since bash
drops the whole `case` around a test that it discards.

### 3. The channel

The child's stdin and stdout carry frames, and a child's bytes are hostile. A frame is a length, a type, an id and typed
fields, read without JSON or the V8 deserializer, with UTF-8 decoded fatally. A decoded value is built only from the WIT
type table: a record gets the table's keys and a null prototype. Bytes are buffered as they arrive, one frame a child,
so a declared length allocates and reserves nothing. Over 64 MiB it ends the call `memory-limit`, components included
(ruling 3). Discovery advertises the cap as a component verb's `maxOutputBytes`, a member the draft has, from a driver
property beside `maxMemoryBytes`. By estimate a 24 MiB heap cannot produce that much UTF-8. The child cuts a `compose`
input over 12 MiB to one byte past it, which the core answers `413` as on the pool (ADR 0010). An import result over the
cap is not sent and ends the call `host-error`.

2026-12-27 (this record's design): the host holds at most one unread reply for each child. A child reads its job and each
reply whole before it sends again. The count is `stdin.writableLength`: bytes whose write Node has not reported as
finished. Node reports a finished write only when its callback has run, so a frame that arrives while the count is above 0
is held, what arrives behind it is buffered under the 64 MiB cap and not parsed, and the count is read again in a `setImmediate`. Still above 0 is a
`protocol-breach`, classification `unread-reply`: the child is ended and the call is `host-error`. At 0 the frames are
delivered in order, and a child's exit waits for them. By estimate, one escaped child holds in the host a reply of at most
64 MiB and an unfinished frame of at most 64 MiB; for the one turn a frame is held, that frame as well
([issue 946](https://github.com/restact/restact-js/issues/946)).

The layout (`src/process/frames.ts` and `wire.ts`, pinned by the tests' golden bytes) is the same in both directions. A
9-byte header holds the length, a little-endian u32 that counts the bytes after itself, then the type, a u8, and the id,
a little-endian u32. Only a `call` and its `result` carry a request's id; every other frame has 0.

| From      | Types                                                              | Proof only                                                    |
| --------- | ------------------------------------------------------------------ | ------------------------------------------------------------- |
| the child | 0x01 hello, 0x02 start error, 0x03 `call`, 0x04 `log`, 0x05 `done` | 0x20 grown, 0x21 pong, 0x22 state, of 0x20 to 0x2f            |
| the host  | 0x81 job, 0x82 `result`                                            | 0xa0 grow, 0xa1 ping, 0xa2 loop, 0xa3 report, of 0xa0 to 0xaf |

Fields follow in a fixed order with no names and no type tags, so a decoder reads each one from the frame's own row or
the WIT table. A record is its fields in the table's order, and an optional field is a byte, 0 or 1, before its value.
Numbers are little-endian: a u32, a u64 or an f64; a bool is a byte, 0 or 1, and a tuple is its members in order. A
string, a byte array and a list start with a u32 count, and an enum or a variant is its case's index in a u8, a
variant's value after it. A frame with bytes left over is refused.

The 64 MiB cap, 67,108,864 bytes, counts the whole frame, its length field included. A `done` frame spends 14 of them on
the header, the outcome's tag and the output's length, so `maxOutputBytes` is 67,108,850. A frame from a child also
holds at most 65,536 list items, counted across all its lists (ruling, Nathan, 2026-12-02, issue #247), since 64 MiB of
empty records would decode to millions of objects. While a job runs with no import outstanding, a frame over either cap
ends the call `memory-limit`. With an import outstanding, or with no job, it is a breach, as any frame is there; before
the child is ready, the start fails. A job over the byte cap is not sent and ends the call `host-error`; the limits on
input and source keep an ordinary one far below it. The proof's channel has a cap of its own, 32 KiB a frame, and there
an oversize frame after the hello is a breach. The cost of the item cap: a verb whose one import call or compile
envelope holds more items gets `507` here and works on the thread pool. The host is trusted, so its frames have no item
cap.

The protocol version is 1. The header, the hello's type and id, and its first field, the version as a u32, never change
between versions. A host reads the version first and, when it is not its own, fails the start with `protocol-version`
and reads no further, since the rest may have a layout it does not know. There is no negotiation: host and child come
from one package.

### 4. Reach

The pool starts only if its children cannot read the host's `environ`, signal the host or write the package files
(ruling 6), and only in a wrapper that it builds from a tested preset, with the test in every child still (ruling 9).
bubblewrap is the first preset and a uid per child slot the second (rulings 9 and 12). Ruling 9 amends ruling 6, under
which behaviour alone decided: four of five new ways tried in one review got past this test before they were closed. The
rest is the design's.

`launcher` is `"bubblewrap"` by default; `"uid"` is chosen by name, and neither preset stands in for the other.
`uncontained: true`, for internal systems, trusted code and development, skips the reach test. Trusted code excludes a
verb chosen or deployed, without a person's review, by an agent that can read untrusted content, or with any credential
such an agent holds. `trustedLauncher: true` lets `launcher` be the operator's own `{ argv, ... }` (section 7), tested
as a preset is (ruling 9), or under `uncontained` held to the privilege floor below (ruling 16). Both booleans are
`false` by default; any other value but `undefined` is a `TypeError` (ADR 0019), which here rejects the promise.

| `launcher`                    | `trustedLauncher` | `uncontained` | Wrapper           | Reach test                | `taskLimit` | `uidBase`   |
| ----------------------------- | ----------------- | ------------- | ----------------- | ------------------------- | ----------- | ----------- |
| absent                        | `false`           | `false`       | bubblewrap preset | yes                       | valid       | `TypeError` |
| absent                        | `false`           | `true`        | none              | skipped                   | `TypeError` | `TypeError` |
| `"bubblewrap"`                | `false`           | either        | bubblewrap preset | yes, unless `uncontained` | valid       | `TypeError` |
| `"uid"`                       | `false`           | either        | uid preset        | yes, unless `uncontained` | valid       | required    |
| an operator's `{ argv, ... }` | `true`            | `false`       | the operator's    | yes                       | `TypeError` | `TypeError` |
| an operator's `{ argv, ... }` | `true`            | `true`        | the operator's    | the privilege floor       | `TypeError` | `TypeError` |
| any other combination         |                   |               | `TypeError`       |                           |             |             |

Any other combination includes an argv without `trustedLauncher`, `trustedLauncher` without one, and a `launcher` that
is `null`, an array, or a missing or empty argv. "Valid" and "required" are as sections 5 and 7 have them. Under
`uncontained` an operator's argv is not reach-tested, but a child may hold nothing the host lacks: its `CapPrm` within
the host's, its `NoNewPrivs` not lower than the host's, uid 0 only if the host's is, and a root-host attempt failing
wherever it fails for the host (ruling 16). Uid and capabilities are read as the host's user namespace sees them: uid 0
when the child's `uid_map` maps it to uid 0 of the host's namespace, and capabilities held in a namespace below the
host's counted only where that namespace maps uid 0 of the host's. So `sudo systemd-run` without `--uid` is refused
there, and a user scope alone starts.

A refusal names, in order, the cause with the values read, the fix that keeps containment where one is known, each
opt-out that would clear the cause with its cost (none where none does), and a docs anchor; a raw shell or bubblewrap
line comes last, escaped, never as the fix. Each has a stable `code`, the runner README's catalogue lists every refusal
this record names with its fix, "unmeasured" until slice 8 runs it, and golden tests pin the code and values. There is
no warning (ruling 6). The spike on more presets and a fuller test, after the release, is #275.

Amended 2026-12-24 (issue #791, ruled by Nathan): the list of refusals, each with its cause, fix and opt-out, is in
`docs/process-executor.md`, which the runner README links to, and not in a catalogue in the runner README.

The limit shell makes every attempt, in every child, just before it becomes Node: with the child's uid, capabilities,
namespaces and mounts, and without Node's permission flags, which hide reach. With no wrapper the child's JavaScript got
`ERR_ACCESS_DENIED` for the host's `environ` and for a package file, and the shell opened both (measured). JavaScript
reports its own state alone: versions, descriptors, limits, environment. The first attempt is a check, in both modes:
`/dev/null` has to be a character device, not a symbolic link, and has to open to write, and where the reach test runs
the shell's write-access test of it has to agree (`dev-null-write`, no opt-out). The attempts keep four rules:

1. Controls have to succeed, among them signal 0 to itself and reading `mountinfo` and each package file, so a blocked
   call or a wrong `/proc` or path fails the start.
2. Privileges: `CapPrm` is zero and `NoNewPrivs` 1; opening `core_pattern` to append fails, and the child does not own
   `/dev/null`, which the kernel uid that owns the machine's device nodes does (a root host, section 7).
3. The host: in the host's pid namespace, signal 0 to its pid and opening its `environ` fail, and the same for the uid
   preset's helper (section 8).
4. The package and Node: no package file opens to append and nothing above them is writable, by any name the child can
   reach.

The attempts themselves are a test-owned spec beside the limit shell (slice 6a). Removing or weakening an attempt amends
this record; adding one may land in the test-owned spec and is folded in at the next revision. One more: opening any
regular file under `/run/secrets` or `/var/run/secrets`, to a depth of 4, has to fail, and a success refuses, naming the
path and its fixes (ruling 18). bubblewrap, which binds no `/run`, meets it trivially; it catches an operator's argv or
a uid-preset pod that exposes the commonest credentials, and is a tripwire, not a boundary, as the docs say.

Amended 2026-12-27 (issue [#319](https://github.com/restact/restact-js/issues/319), ADR 0042 X5): the last attempt,
`socket`, takes each directory of that list and refuses, `reach-socket`, if the child can search it, asked by `test -x`
and by a lookup through it, or if the shell cannot ask. The list is empty for a pool that an embedder starts. The
privilege floor makes no such attempt: it looks at no path. Not shown: another name of the directory, and what a running
child can reach after its start.

What the shell cannot tell apart it refuses: a limit shell that is neither dash nor bash (`readlink /proc/$$/exe`, the
last component exactly `dash` or `bash`; code `reach-limit-shell`), a capability that gives no reach, a layer the
wrapper discards, an unrelated writable mount of the package's file system, a `chroot` into a plain directory, a sticky
directory above the package, a symbolic link, the machine's root in a container with nodes of its own. An attempt that
works, or a control that does not, ends the shell before Node runs, with a line on stderr: the pool rejects at startup,
and later that start has failed. #247 has each way by which an escape got past an earlier form of the test, every one
refused, and what started.

The limit shell has to be dash or bash because busybox 1.38.0 decides `test -r`, `-w` and `-x` from mode bits without
asking the kernel (source): it passes a directory or the Node binary that an ACL makes writable and calls a path on a
read-only mount writable. dash built with `HAVE_FACCESSAT` and bash's `sh_eaccess` call `faccessat` with `AT_EACCESS`
(source; that a musl build of dash defines it is inferred). On Alpine the fix is `apk add dash-binsh`; elsewhere
`/bin/sh` is made dash or bash. A `touch -c` probe that would let busybox stay is #435, for slice 8.

Not shown: the network, loopback services included; sibling children; survivors; a cgroup file system the child can
write; another process that the child can see and that has another root, by whose `/proc/<pid>/root` a child wrote the
package (measured); the host's other files, processes, sockets and credentials, its `/proc` mounted elsewhere included;
what else uid 0 of the initial user namespace owns (section 7); `/bin/sh`, `env`, `cat`, `readlink`, the loader, shared
libraries and what those read (under the uid preset startup judges by owner and mode those four programs, setpriv and
what the five load, not what Node loads, section 7); another name of a tested path under another device number (an
overlay's layers, FUSE, a network mount), or of one that the child does not own but whose mode lets it write; kernel bugs.

The host does not judge Node's binary and the package root by owner and mode at startup, under the uid preset or any
other: the reach test makes the write attempt in every child, as the slot, and sees access control lists and read-only
mounts as the kernel applies them, where an owner rule would refuse a package owned by an account no slot can write, as
the official Node images' `node` user (uid 1000) owns theirs (ruling, Nathan, 2026-12-14, issue #247). The
exceptions are setpriv, which the host runs fresh, with its four capabilities, for every slot start and for the helper,
the shell and the utilities that later slots run before the reach test, and what all of them load: section 7 has the
check.

Amended 2026-12-26 (issue [#247](https://github.com/restact/restact-js/issues/247); this record's design): under an operator's argv with `uncontained`, the host judges the
floor from its own `/proc` after the child's hello and before the child gets a job. How ruling 16's floor is judged is this record's design.
Uids are read as the host reads them, and a child with uid 0 where the host has none is refused. A capability that the
host lacks counts where the child's `uid_map` equals the host's or maps the host's uid 0, and where either map does not
parse. A lower `NoNewPrivs` is refused. The shell's two attempts refuse where they succeed for the child and fail for
the host. Each refusal is `launcher-floor`. A child that cannot be judged keeps the code of what stopped the judgement,
is a `start-failed` event with `security: false`, and is no `launcher-floor`.

Ruled by Nathan, 2026-12-26
(https://github.com/restact/restact-js/issues/247#issuecomment-8085185109): the host also has to be able to read the link
`/proc/<pid>/ns/mnt` of every child, which the kernel allows only to a process with at least the child's authority. A
refused read is `launcher-floor`. By reading, not measured: from about Linux 6.15 a root host with `CAP_SYS_ADMIN` or
`CAP_PERFMON` and without `CAP_SYS_PTRACE`, whose launcher moves the child to another uid, could pass the startup reads
and is refused by this one.

### 5. Memory

`RLIMIT_DATA`, always set, counts one process's private writable mappings. A refused growth leaves the child alive, but
a refusal of V8's own memory ends it, as 896 MiB of `SharedArrayBuffer` under 512 MiB did (exit 134, measured). That
bounds a verb in its engine. An escape's processes each have a limit of their own, and shared mappings, SysV shared
memory and files are not counted: under 512 MiB, three forks held 400 MiB each, and, with no file size limit, a child 896
MiB in `/dev/shm` (measured).

Amended 2026-12-23 (issue #247, ruled by Nathan): the limit shell sets `-f` 0, soft and hard, after the reach test's
opens, and the shell and the proof read it back as they do the other limits (`shell-ulimit`, `shell-limits`,
`proof-limits`). No file can grow, a file in `/tmp` or `/dev/shm` or a memfd included: a write gets `EFBIG` in Node, which
ignores `SIGXFSZ` (measured, 22.23.4), and the signal ends a program that does not ignore it. Empty files and symbolic
links can still be made where the file system takes them, which is in the uid preset and not under bubblewrap (section
7). A link is not counted by the limit, and one with a 4,000-byte target holds a page on a tmpfs (measured 2026-12-24),
so the size and inode limits of the mount are what bounds them. SysV and anonymous shared memory stay uncounted. In the
uid preset SysV segments, empty files and links outlive the kill. Only a cgroup bounds the rest, as an option of a preset, which is not designed here
(question 4), or in an operator's own argv.

`taskLimit` is `RLIMIT_NPROC`, the threads and processes a uid may have in its user namespace: 32 a child by default, in
both presets (ruling 13). Its name stays (ruling 22), and the docs say of it "processes and threads, not jobs". It is
set nowhere else: with no wrapper, or in an operator's argv, the uid can be the host's, whose every thread Linux counts
(under 64 Node failed there, beside 839 threads, measured). It is a whole number from 16 to 1024, else a `RangeError`,
and without a preset a `TypeError` (section 4). Node 22.23.4 started in bubblewrap under 12, its 11 threads and pid 1,
and not under 11 (measured; not the real runner, the uid preset or other CPU counts). The limit shell uses `ulimit -u`,
or `-p` where there is no `-u` (dash, by its manual). The start fails if neither works, and the proof if Node cannot
start under it, naming the value, what to raise and, without user namespaces, that another container on this kernel may
use the same uids.

Amended 2026-12-24 (issue #247): in slice 8's runs the real runner ran a JS verb, a compile and a wasm verb at a
`taskLimit` of 16 under both presets on `ubuntu-26.04` and `ubuntu-24.04`, and under uid on Alpine (What slice 8
checks). Hosts with more CPUs are not measured ([#506](https://github.com/restact/restact-js/issues/506)).

It counts zombies until they are reaped, and a nested user namespace does not lift it. Up to Linux 5.13 it counts the
uid in every namespace, so under a busy user bubblewrap's children do not start and startup refuses. Equal uids in
containers without user namespaces share one count (source). It bounds neither CPU, since a fork renews that limit, nor
memory beyond `taskLimit` times what `RLIMIT_DATA` counts, 32 GiB by default, and it does not stop the kill race
(section 8), for which two processes suffice.

`memoryLimitBytes` is from 896 to 2688 MiB, 1024 MiB by default, on every Node version and architecture (ruling,
Nathan, 2026-12-03, issue #424). On Node 22.23.4 at 320 MiB 7 of 16 valid compiles failed and from 384 MiB none of 48, a
2 MiB component unmeasured. V8 from 12.5 makes its code range (512 MiB on x64, 256 MiB on arm64, source) writable at
start, and `RLIMIT_DATA` counts it. On Node 24.22.3 a child does not start at 384, 512 or 576 MiB and starts from 640
MiB; an idle child counts 600 MiB there against 84 MiB on Node 22.23.4, with resident memory of 94 to 97 MiB on both
(measured). The floor is Node 22.23.4's measured 384 MiB plus the 512 MiB code range; the ceiling was chosen as the
limit at which the clamp reached 512 MiB over a base of 640 MiB. `wasmVerbs.maxMemoryBytes` is (limit − 768 MiB) / 4 in
whole wasm pages, since a runner holds just under four times a verb's memory: 32 MiB at the minimum, 64 MiB by default,
96 MiB at 1,152 MiB and 480 MiB at the maximum. A lower `wasmMaxMemoryBytes` (#280) lowers it; a higher one is a
`RangeError`, which names the `memoryLimitBytes` it needs where the range holds one. The 768 MiB base is the code range
and the child's own memory. The clamp has to bind first: a verb that meets `RLIMIT_DATA` can end `trap`, where §limits
asks for `507`.

Amended 2026-12-22 (issue #247): slice 7 measured part of the share (Evidence, task 11). On Node 24 the limit that
passed was 624 MiB for a JS run that allocates about 20 MiB of its 24 MiB heap and 816 MiB for the 2 MiB compile, 112
and 304 MiB above the 512 MiB code range. On Node 22, which does not count the code range, the compile needed 304 MiB.
The wasm grow's limits measure no share: its verb returns when a growth is refused, and the probe did not check the
memory it reached. The four-times term is neither confirmed nor refuted. The clamp and its 640 MiB base are unchanged.

Amended 2026-12-29 (issue [#790](https://github.com/restact/restact-js/issues/790), [ruled by
Nathan](https://github.com/restact/restact-js/issues/247#issuecomment-8202584570)): the base is 768 MiB, not 640. The
default of `memoryLimitBytes` and its range are unchanged, and there is no new option. Measured with a 12 MiB input,
growth only (Evidence): the clamp held on Node 22.23.4 and did not hold on Node 24.22.2, where the child needs 650 to
714 MiB beside the modelled buffers, against 120 to 122 MiB on Node 22. It is inferred from those numbers and the model
that a verb whose growth makes the runner hold close to four times its memory could meet `RLIMIT_DATA` before the clamp
(at the default limit, 714 + 4 x 96 = 1,098 MiB against 1,024). No such verb was run. The measurement covers growth only,
not a large component or a large output. An import's answer has to fit in the verb's memory, so at 896 MiB an answer over
32 MiB is refused, where 48 MiB passed before.

Amended 2026-12-30 (issue [#994](https://github.com/restact/restact-js/issues/994), [ruled by
Nathan](https://github.com/restact/restact-js/issues/994#issuecomment-8204442452)): a large answer of an import at
the smallest limit is a known limit. On Node 24 at 896 MiB the clamp does not always bind first: the child holds at least
120 MiB of buffers for a 60 MiB answer before the verb's memory refuses it (by reading), so the call may end `trap` or
`host-error` where §limits asks for `507`. With the 64 MiB clamp of that time, a 60 MiB answer failed in most runs there
and passed 10 of 10 at the default limit. The minimum stays 896 MiB, and neither it nor the clamp counts the largest
answer.

### 6. The proof

A limit is shown by behaviour, never read from configuration. Canaries run the argv of real children, but for the
control's limit argument, `unlimited`. They learn their mode over the channel, and grow in touched 16 MiB buffers off
the JavaScript heap, to a stop the host plans.

1. The control, without `-d`, reaches 1.25 times the limit, so no refusal for another cause passes for ours. It is
   granted the same 64 MiB request.
2. Two canaries at once each grow to a stop the host plans from its own read of the canary's `VmData`, 32 MiB short of
   the limit, and are then refused one 64 MiB request. Each holds between 0.5 times (limit − 512 MiB) and 1 times the
   limit when refused, and both answer while both hold it. After the growth and again while both hold it, the host reads
   each canary's `VmData` itself, and refuses when it is above the limit or below what the canary reported. A death
   fails, so neither a heap abort nor one cgroup around all children passes.
   When the host sees, before a canary grows, that what the canary counts at start leaves a stop below the band's low
   edge, it refuses with `proof-memory-start` and does not grow it (ruling, Nathan, 2026-12-04, issue #247).
   The 32 MiB and the 64 MiB are constants of the proof, not options. V8 runs garbage collections when an allocation
   is refused, and a collection that has to map pages while less than one 16 MiB step of the data limit is left aborts
   the process ("Committing semi space failed"): a grower that grew until a step was refused died in 3 runs of 5 on
   Node 22.23.4 (measured).
3. One is sent into a loop and ended as in section 8, and the other still answers. Then `maxProcesses` canaries are up,
   `size` of them looping, and all are ended at once. Before an end the host finds the child itself in its own `/proc`:
   one process whose command line begins with the child's own, Node first and the random id in it (a launcher's client
   has its own before that), and whose `NSpid` ends in the pid the child reported. This puts the child in the host's pid
   namespace or one below it, since the host's `/proc` is its own namespace's (below). Within 1 s, and without the
   fallback, the spawned process has exited, `end`, if there is one, counts (section 8), and the process found is gone,
   by its start time in the host's `/proc`, and in the bubblewrap preset the namespace's init is gone too.
4. Each was given one descriptor too many, `/dev/null` on number 100, and reports it closed, by `fstat`; the host then
   reads that `/proc/<pid>/fd/100` is not there, and a refusal says which of the two reads made it. The number is high
   because both reads go by number, and a running Node opens files of its own, such as `/proc/stat`, on the lowest free
   one: on 3, which the child has just closed, such a file reads as a descriptor left open. A host whose hard
   open-file limit is below 102 cannot start a canary. The child closes what the limit shell listed before Node
   started (section 2); the planted descriptor tests the list and the close only where the launcher passes it on.
   Apart from the bubblewrap status stream, which the host knows by its link, no read looks for other descriptors in a
   running canary, since none could find them all. Node opens files, pipes and event descriptors of its own on the
   lowest free numbers, and which ones differs by version, so a number does not show that a descriptor was inherited.
   A link shows it only for a pipe or socket the host holds too. A missing close-on-exec flag shows it only above 16:
   Node sets the flag on its own descriptors, on inherited ones up to 16, and on those above 16 up to the first free
   number. An inherited file on a low number shows neither sign. Each reports an empty environment and, once it has
   used Node's thread pool, so that all its threads are up, CPU and core limits of 300 s and 0 and the task limit,
   from `/proc/self/limits`, which its permission flags name. The host also compares the data-limit row of its
   own `/proc/<pid>/limits` read with the configured limit, soft and hard (`unlimited` for the control), and the stack
   row with 8 MiB, soft and hard, for every canary, the control's too, and refuses with `proof-limits` when either
   differs. The canary's report and the host's read are each held to the wanted CPU, core, data, stack and, under a task
   limit, process rows; the two tables are not compared whole. Under the uid preset the host cannot read a slot's
   `/proc/<pid>/fd` or `environ`: it lacks `CAP_SYS_PTRACE`, and ptrace's read access needs the reader's ids to equal
   the target's three uids and gids. A short process started as the slot's uid makes those two reads instead, from a
   fixed text with the canary's pid as its argument, and reports whether `fd/100` is there and whether `environ` holds a
   first byte. A timeout, an output it was not built to print and a start that failed read as denied, never as a pass
   (ruling, Nathan, 2026-12-05). The limits rows are still the host's own read.
5. In the uid preset the helper (section 8) first reports its uids and capability sets, and makes each end. A shell run
   as a slot leaves a background process and exits, and the helper's kill has to leave no process of that uid, zombies
   included, within 1 s. Where pid 1 does not reap, startup refuses (ruling 14), so a default container whose host is
   pid 1 is refused without an init. The error names, by reading, tini as the entrypoint, `--init` or ECS's
   `initProcessEnabled`, and `shareProcessNamespace: true` only with its cost, that the slots see every container's
   processes. There the orphan stayed a zombie, and under podman's `--init` it was gone (measured). The refusal applies
   in every preset (ruling 17): where bubblewrap's outer process dies before section 8's kill, a Node that is pid 1
   never reaps the init, and the slot is lost for the host's life. The bubblewrap preset's check kills one canary's
   outer and needs its init gone within 1 s. Under the uid preset the shell has to exit 0, and the host has to see a
   process holding the slot's id after that exit and before it asks for the kill; a shell that does neither is
   `proof-canary-lost`, so that a pid 1 is never judged on a test that did not run. Its text names the status found:
   "the reap shell of step 5 was found in this state: <status>; it had to exit 0 and leave an orphan", with the fix "run
   the host where a shell started as the slot's uid can start /bin/sleep and exit 0" (ruling, Nathan, 2026-12-14). What
   is left after the kill is a zombie (`proof-reap`) or a live process (`proof-end`).

Any failure rejects. So do, before any canary, `MemAvailable` below 2.5 times the limit and an `NSpid` of the host, in
its `/proc`, that is not its own pid alone. Such a `/proc` is a parent namespace's: there the host found a child beside
it, which could signal it and, in one user namespace, read its `environ` (measured). Steps 1 and 2 failed in one 700 MiB
cgroup.

Startup also rejects where `maxProcesses` times (`taskLimit` + 1), the one being bubblewrap's outer process, does not
fit in each `pids.max` of cgroup v2 from the host's up, less `pids.current`. Under the uid preset the count is
(`maxProcesses` + 1) times (`taskLimit` + 1): there is no outer process, and the helper, a Node process under no task
limit, counts as one more slot (ruling, Nathan, 2026-12-05). Where a cgroup v2 that holds both the host
and a child, by the `/proc/<pid>/cgroup` of each, has `memory.oom.group` 1, the kernel ends the host with the child
(measured). There the threat model's worst case has to fit in `MemAvailable` and in each `memory.max`, less
`memory.current` without `inactive_file`, the page cache the kernel drops first. A file that is there and cannot be read
rejects. In an out-of-memory kill the kernel ends the highest cgroup with `memory.oom.group` 1, looking no higher than
the one whose limit was hit (source), while the refusal `cgroup-oom-group` names the nearest such level to the host's
own. So a `memory.max` below that level cannot end the host with the child, and counting each one refuses more than it
needs to. Not seen: cgroup v1, ancestors that a cgroup namespace hides, and any change after startup. A child can make
one where the host's uid owns the cgroup and a nested user namespace lets it mount cgroup2: `memory.oom.group` is
writable there under `nsdelegate` too, and `cgroup.kill` without it (source). `--disable-userns` is against that.

Options are checked first, and one error names every bad one: a `TypeError` if any is a type error, else a `RangeError`
(ruling, Nathan, 2026-12-02, issue #247). With valid options, off Linux the platform is the one refusal; on it, every
static precondition (the preset's binary and, under the uid preset, setpriv's path, `CapEff`, the uid range's maps and
account files, `pids.max`, the cgroup files, `MemAvailable`, and pid 1's reaping where it shows before a canary) is
evaluated, and one rejection lists each failure; the behavioural steps stop at the first. The uid range's scan of
processes is the first behavioural step, after the helper starts, with its own refusal `uid-range-busy` (ruling, Nathan,
2026-12-05). These refusals print their arithmetic and the options that change it, pod-level fixes first, the
`memory.oom.group` one the largest `maxProcesses` and `memoryLimitBytes` that fit; the docs give a sizing table from pod
memory to `maxProcesses` to composition depth.

Amended 2026-12-26 (issue [#247](https://github.com/restact/restact-js/issues/247)). This record's design: step 4 has the host read the child's descriptors and environment,
which a host that is not root cannot do for a child under another uid (by reading). Such a launcher, a `setpriv` or a
systemd service that changes the uid under a non-root host, is refused.
https://github.com/restact/restact-js/issues/247#issuecomment-7248670155 lists another uid by `setpriv`, and a systemd
service, as started under the reach test. Step 4 was then the child's own report; the host's reads came on 2026-12-03 and
refuse where denied since 2026-12-04. Ruled by Nathan, 2026-12-25
(https://github.com/restact/restact-js/issues/247#issuecomment-8057458545): under an operator's own launcher too, a host
that is pid 1 of its container is refused (`host-pid-one`), and the fix is an init above the host.

### 7. The launcher

The limit shell and the child's argv are appended to a preset's argv or the operator's, so limits are set inside.

The package owns the bubblewrap preset's argv, and spawns it with an empty environment:

```text
/usr/bin/bwrap --unshare-user --disable-userns --unshare-all --unshare-cgroup --die-with-parent --new-session
  --cap-drop ALL --json-status-fd <fd>
  <system directories>
  --ro-bind <Node> /opt/restact/node --ro-bind <package> /opt/restact/runner
  --proc /proc --dev /dev --remount-ro /dev --remount-ro / --chdir / --
```

- Node and the package are the host's own: the real paths of `process.execPath` and of the running `@restact/runner`,
  which has no runtime dependency, so nothing else of `node_modules` is bound.
- The system directories are `/usr/bin`, `/usr/lib` and `/usr/lib64`, each bound read-only or made the symbolic link it
  is on the host, and the links `/bin`, `/lib` and `/lib64`. An absent one is left out. One of the last three that is
  there but is no link into `/usr` is a refusal, and a Node that needs a library from elsewhere does not start.
- `--unshare-all` only tries the user and cgroup namespaces (bubblewrap's manual), hence both by name.
  `--disable-userns` is against the mount of section 6 and fails closed: a version before 0.8.0 (release notes) refuses
  the option, and bubblewrap exits unless a nested user namespace is refused, or where the host's `/proc/sys` is
  read-only (source). The path is fixed, so no `PATH` picks the binary.

Amended 2026-12-23 (issue #247, ruled by Nathan): `--remount-ro /dev` follows `--dev /dev`, so no file, empty file or link
can be made in `/dev` or `/dev/shm`, whose memory no limit counts. The device nodes stay usable. Anonymous and SysV
shared memory stay uncounted.

Support is found by starting it: no version is compared, since one, 0.13.1, has been run, on one host. `bwrap --version`
goes into the error, and the README lists the versions CI ran. An absent file, an unknown option and no user namespace
left, all measured, reject at startup with their own line, the first with how to install it. No user namespace because
of AppArmor has its own line, chosen by `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` and the failure at the
user-namespace step, never by bwrap's text. A setting that cannot be read is reported as unreadable and treated as
the restricted case (1). The line tells Ubuntu 24.04 from 26.04, where by reading a shipped profile makes
the sysctl moot, and names the per-binary `bwrap-userns-restrict` profile only if slice 8 shows the preset starts under
it, never an unconfined profile or the machine-wide sysctl. Where by reading the preset cannot start, with a bubblewrap
before 0.8.0 (Ubuntu 22.04, Debian 11, RHEL 9) or in default Docker, the line names the uid preset (with `--init`) or a
newer distribution, never an `unconfined` security option.

Amended 2026-12-24 (issue #247, ruled by Nathan): `docs/process-executor.md` lists the bubblewrap versions CI ran, not the
README.

Amended 2026-12-22 (issue #502, ruled 2026-12-15): a set-uid `/usr/bin/bwrap` is refused at startup as `bwrap-setuid`,
read from the file's mode before any probe, and `uncontained` with the preset does not waive it. The file is read once,
when the pool starts: a later change to it is not seen. On a file that root owns, as distributions install it, only root
can make that change; the preset does not check the owner. Where no child was reported and `max_user_namespaces` is 0,
the refusal is `bwrap-userns`, whatever the AppArmor setting says or whether it can be read.

Amended 2026-12-24 (issue #247), measured in slice 8 on hosted x64 VMs
([run](https://github.com/restact/restact-js/actions/runs/51623440579)). On `ubuntu-24.04` with bubblewrap 0.9.0 the
stock image refuses with `bwrap-apparmor`, and with Ubuntu's `bwrap-userns-restrict` profile loaded the preset starts
and passes the proof and the contract suite. On stock `ubuntu-26.04` with 0.11.1 it starts with no change to the host.
On `ubuntu-26.04` a root host is refused by the privilege attempts, and with `user.max_user_namespaces` 0 the preset
refuses with `bwrap-userns` and the uid preset passes its proof. On ARM the uid preset was
checked once, by hand, on 2026-12-24: as the root of an arm64 Linux container in Docker mode on an Apple M4 Mac (OrbStack,
kernel 7.2.12, 4096-byte pages, Node 22.23.4, `setpriv` 2.41.5), the pool started, its startup proof included, and ran a
JS and a wasm verb (7h.K01, 8.K02). ARM in CI, bubblewrap on ARM and pages of 16 or 64 KiB are not measured
([#859](https://github.com/restact/restact-js/issues/859)).

A host that is uid 0 of the initial user namespace, such as a system service without `User=`, is refused by section 4's
two attempts. The kernel grants `core_pattern` by uid alone, and bubblewrap keeps that uid and leaves `/proc/sys`
uncovered: the child could set a pipe that runs as root outside every namespace, whatever the core limit. Where a
security module blocks that file, or the kernel lacks it, the child still owns the host's device nodes in its `/dev`,
bound writable, and could `chmod` `/dev/null` and `/dev/urandom` closed to the machine; where it is lacking, the child
could also write `kernel/modprobe`, whose program the kernel runs as root (source). Such a host takes a uid of its own,
the uid preset (not measured there) or an opt-out.

What was measured in the preset, without `--unshare-cgroup` and `--disable-userns`, which are not run then, and in its
reference form is in #247.

In the uid preset a child runs as the uid of its slot, on the host's own paths, with an empty environment:

```text
/usr/bin/setpriv --reuid=<uid> --regid=<uid> --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all
```

The program is `/usr/bin/setpriv`. Only where that path does not exist (`lstat` answers `ENOENT`), as on Alpine, is it
`/bin/setpriv` (ruling, Nathan, 2026-12-23, issue #858). Any other state of `/usr/bin/setpriv` is judged as before, so
that spoiling it does not pick another program. The pool makes this choice once at its start, from no option or caller
input, and the checks, the option probe, the helper and every slot start use that one path. With `/bin/setpriv` in use,
`/usr` and `/usr/bin` are not judged, so who can write `/usr/bin` can remove setpriv there and the pool starts on root's
`/bin/setpriv`, which gives no choice of program; the check of what the programs load (below) judges both directories,
since `/usr/bin/env` is one of them.

It needs a host that holds `CAP_SETUID`, `CAP_SETGID`, `CAP_KILL` and `CAP_SETPCAP` in its effective set and, where it
is not uid 0, in its ambient set as well (ruling, Nathan, 2026-12-15, issue #671: a non-root host is allowed, the
ambient form is the supported one, and startup requires the ambient set). The reason is the kernel's rule
(capabilities(7); by reading, not measured): a process that is not uid 0 passes only its ambient set to a program
without file capabilities, so `setpriv`, started by a non-root host, holds what the host's `CapAmb` holds. The preset
also needs util-linux's `setpriv` and a range of unused ids. Startup refuses and names what is missing; the
`uid-capabilities` refusal carries `CapEff` and `CapAmb`. The rest of this paragraph was accepted by
Nathan, 2026-12-29.
`uidBase` is the first of `maxProcesses` + 1 ids, each a slot's uid and gid and the last the helper's (section 8);
without `"uid"` it is a `TypeError`, and with it a value that is not a whole number from 1 a `RangeError`. Under
`"uid"` `maxProcesses` is at least 2, so the range holds at least 3 ids; 1 is a `RangeError` (ruled, Nathan,
2026-12-23, issue #857; section 1). Missing is a
capability not in `CapEff` (or, for a host that is not uid 0, not in `CapAmb`), `setpriv` at either path, an option it does
not know, an id outside `uid_map` or `gid_map`, one that is the host's own uid or gid in any of its four fields or one
of its supplementary groups (`uid-range`, before the helper starts; the process scan stays behind it), one that
`/etc/passwd`, `/etc/group` or a range in `/etc/subuid` or `/etc/subgid` names, or one that a process has, a zombie
included; the last is looked for before each start too, and its refusal names the pids and says that the container, not
the host process, must restart. The helper starts before the scan, and startup also refuses where any process but this
pool's own helper has the spare uid, so of two pools on one range at least one is refused. The docs say that ranges are
identical or disjoint and own no files, which is not detected, and give a `uidBase` per platform, one range per
container on a kernel without user namespaces (section 5). A slot's id is used again once its child's end is known
(section 8).

Amended 2026-12-29 (issue #673): a `uid-range` refusal names a `uidBase` that passes the check, and a
`uid-range-busy` refusal a free one, where the host can compute one from a short list of candidates. Consecutive
ids with one reason are one `uid-range` refusal, which names the first and the last.

Startup also refuses (`setpriv-writable`) where the chosen `setpriv` or a directory above it (`/usr/bin`, `/usr` and
`/`, or `/bin` and `/`) is a symbolic link (a dangling one at `setpriv`'s path included; one that cannot be resolved is
`host-file-unreadable`), is owned by a uid other than root (an overflow uid included), or has a group or other write
bit, and then does not run the option probe, the first run of setpriv: the host runs it with CAP_SETUID, CAP_SETGID,
CAP_KILL and CAP_SETPCAP for every slot start and for the helper, and a slot that could write it, or replace a directory
above it, would run its own program as the host (ruling, Nathan, 2026-12-13, issue #558; the code and its text, 2026-12-14). The
check reads each path with `lstat` and follows no link. Only root can change an owner or a mode, so a change after
startup is the operator's and is not seen. It runs with `uncontained: true` too, as every need of the preset does. Node
and the package are not judged this way (section 4).

Where setpriv's own path passes, startup then judges what the preset's programs load, before the option probe (ruling,
Nathan, 2026-12-22, issue #635). The programs are setpriv, `/bin/sh`, `/usr/bin/env`, and `cat` and `readlink` where the
limit shell's `PATH` finds them. For each, the program, every library and the loader it loads, and every directory passed
on the way must be owned by uid 0 with no group or other write bit; links are followed, and a directory that only holds
a link is judged too. `/etc/ld.so.preload` and `/etc/ld.so.cache` are absent or closed in the same way. A path that is not
is `uid-program-writable`, which names it and the program. A program's own path and the loader's files are judged before
its loader runs.

The list is the loader's own, with no ELF reader: the program with `LD_TRACE_LOADED_OBJECTS=1` on glibc, and
`<loader> --list <program>` on musl, whose loader ignores that variable and runs the program. Node's own memory map says
which of the two it is. The glibc form therefore passes arguments that do nothing. A list that cannot be read refuses
startup and names the program (ruling, Nathan, 2026-12-29, issue #635).

Four points are this record's design. The codes are `uid-program-writable` and `uid-program-unlisted`. A program whose
loader gives no list is refused. A statically linked program on glibc has no loader to ask, so it is refused; on musl one
that is built position-independent gets a list with the loader alone, and passes. On musl `/etc/ld-musl-<arch>.path` is
absent or closed, and the directories that the loader searches (that file's, or `/lib`, `/usr/local/lib` and `/usr/lib`)
are judged too, because a library placed in an earlier one would be loaded and is in no list made before it.

The fourth is the account modules. On glibc setpriv looks its ids up as names, and glibc loads for that the modules that
`/etc/nsswitch.conf` names for `passwd` and `group`, which are in no loader's list. That file is absent or closed, and
the services of its `passwd`, `group`, `passwd_compat` and `group_compat` lines are read. `compat` with no `_compat` line
adds `nis`, as in glibc. A plain word after a `#` counts, because glibc 2.33 and later reads it, and a last line with no
newline is read both ways, because glibc ignores it (both measured on 2.36 and 2.41). A database with no line, or with
one that names no service, adds `files`, `compat` and `nis`, the defaults of all builds together. Where the file is
absent, `/usr/etc/nsswitch.conf`, which openSUSE's glibc reads then, is judged and read with those defaults. Each
module is listed by setpriv's own loader, with `LD_PRELOAD` naming it beside `LD_TRACE_LOADED_OBJECTS=1`, and judged
with what it loads. A module that is not installed, in neither the loader's cache nor a directory it searches, is
passed over; one that is there and is not listed refuses startup. The loader's default directories are judged, with
their `glibc-hwcaps` and the older `tls` and processor subdirectories.

The check runs once, at startup. A later change by root and an access control list are not seen, and Landlock is #300.
Directories named in `/etc/ld.so.conf` are not judged as such: a library added to one is loaded only after root runs
`ldconfig`.

setpriv looks `--reuid` and `--regid` up as account names before it parses a number, and ignores a failure of its
ambient-capability step. The range check therefore also refuses a decimal account name inside the range, and the host
reads the helper's ids and capability sets before its first kill (section 8). The host holds the four capabilities in
its effective set and need not be uid 0 (ruling, Nathan, 2026-12-15, issue #671). The ambient form is the supported one:
the host is started with the four capabilities inheritable and ambient, so that they survive the exec of Node and the
host's later exec of `setpriv` (by reading). The launching `setpriv` keeps its permitted set across its change from uid
0 by `PR_SET_KEEPCAPS` (by reading). The file-capability form (`setcap` on Node) is refused at startup with
`uid-capabilities` (ruling, Nathan, 2026-12-15, issue #671; by reading, since the approved container cannot
build this host: `setcap` needs `CAP_SETFCAP`). An exec of a file with file capabilities clears the ambient set, so such
a host holds the four in its effective set and none in its ambient set, and `setpriv` would get none. Every uid-preset
code (`uid-capabilities`, `setpriv-absent`, `setpriv-writable`, `uid-program-writable`, `uid-program-unlisted`,
`setpriv-options`, `uid-range`, `uid-proc-hidden`, `uid-tmp-writable`, `helper-start`, `uid-range-busy`, `uid-state`,
`uid-slot-ids`) names `launcher` as its opt-out, and
`uncontained: true` clears none of them: `trustedLauncher` with an operator's argv replaces the preset, a row of section
4's table of its own (ruled for `uid-slot-ids` and `setpriv-writable`, 2026-12-14, and for the eleven codes of that
time, 2026-12-15, issue #247; the two `uid-program-` codes follow them). Usability is kept by making
refusals rarer and their fixes exact (#673), never by loosening a check.

It starts where bubblewrap's reference form does not, a default rootless podman container (#247 has its error, and the
flags under which it does). #247 has what was measured there with the host as the container's root, one run each, by a
script's attempts and not section 4's.

Its limits: a child has no namespace of its own. It keeps the container's network, the database, the cluster API and the
cloud metadata address included (there was none in the runs); every file, directory and socket that others may read,
write or connect to (not tested), such as the host's 0644 configuration and secret and token mounts, 0644 in Kubernetes
and 0444 in swarm by default (by reading); every container process's command line; SysV and POSIX IPC, whose shared
memory outlives the kill (source); the disk; and `/tmp` and `/dev/shm`, writable and shared with the host and siblings
(measured). A nested user namespace is open to it where the runtime allows one, by reading under rootless podman and
Kubernetes without `seccompDefault`, not Docker's default. A host that loads code from such a place, a compile cache in
`/tmp` say, runs an escape's code as the container's root, so the docs say that it loads nothing from `/tmp`, and
startup refuses where Node's compile cache (`module.getCompileCacheDir()`, `NODE_COMPILE_CACHE`) or `os.tmpdir()` is
slot-writable: it or an ancestor owned by neither the host's uid nor root, or writable by group or others, sticky
included (ruling 18). The refusal names `TMPDIR` and `NODE_COMPILE_CACHE`; a cache enabled after startup is not seen, as
the docs say.

The host holds four capabilities, which a host compromise gains. As the user namespace's root, in a container without a
user namespace that root is kernel uid 0, in default Docker with 14 capabilities (by reading). A host that is not uid 0
changes what a read-only bug or a slot reaches. `setpriv` starts as that uid for every slot start and for the helper's,
and every read the host makes runs as that uid (by reading). A slot cannot signal or read the host (measured: 6c.L01
with a uid 1000 host), and a capless uid 0 process cannot signal a host that is not uid 0 (measured: 6c.L05). A path
traversal in the host reads as that uid and not as root (by reading). It does not change what code execution in the host
reaches. `CAP_SETUID` lets a compromised host start a uid 0 process (measured: 6c.L05 starts a uid 0 shell from the uid
1000 host with `--reuid=0`), and uid 0 owns root's files whatever its capability sets, so a non-root host is no boundary
against code execution in the host. The deployment docs name its best target, user-namespaced containers such as
baseline pods with `hostUsers: false`, Kubernetes' Restricted level as unsupported by either preset (by reading),
rootful Docker only once slice 8 has run it, and its operating conditions: secrets that no other uid can read
(`defaultMode: 0400`, one `runAsUser`, no automounted token), none in the host's argv, and egress to the metadata
address restricted.

Two starts of the host, each with the four capabilities in its effective set. The container's root, with the
capabilities the container is given (`--cap-drop=all` and the four, measured):

```text
node server.js
```

For that host `CapEff` shows what `setpriv` will hold, because the kernel rule that gives `setpriv` its set gave the host
its own when it was started: a bounding set without `CAP_KILL`, and `SECBIT_NOROOT` with nothing ambient, each left both
the host and its child without the same capabilities (measured in a user namespace on Linux 7.3.10; ruling, Nathan,
2026-12-22, issue #693). Only a process that cuts its own bounding set after its exec differs. `setpriv` with a slot's
options then exits 127 for a late cut of `CAP_SETGID`, `CAP_SETUID` or `CAP_SETPCAP`, and runs without `CAP_KILL`, which
it does not use (measured the same way).

A non-root start, the ambient form (measured without `--bounding-set`, as uid 1000 in the same container):

```text
setpriv --reuid=<uid> --regid=<gid> --clear-groups --bounding-set=-all,+setuid,+setgid,+kill,+setpcap \
  --inh-caps=+setuid,+setgid,+kill,+setpcap --ambient-caps=+setuid,+setgid,+kill,+setpcap node server.js
```

CI's non-root leg starts its host with these `setpriv` options, `--bounding-set` included, and passed (pull request
#686, 2026-12-15); in the measured container, `--cap-drop=all` with the four added back had already cut the bounding
set to the four. `CAP_SETUID` lets code in the host become uid 0, and an exec as uid 0 gains the whole bounding set (by
reading), so the set is cut to the four.

A systemd unit with `User=`, `AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` and
`CapabilityBoundingSet=` of the same four is the same start by reading, not measured. Ambient capabilities pass to every
program the host starts outside `setpriv` (by reading), as a root host's bounding set does. Two conditions hold for the
non-root form. `uidBase`'s range, its last id the helper's, holds neither the host's uid nor its gid nor one of its
supplementary groups; with the host as uid 1000 and `uidBase` 998 startup refuses with `uid-range`, "the id 1000 of the
uid preset's range is the host's own uid" (measured). And `CAP_SETUID` is the host's, as the paragraph above says.

The form above starts the host with `--clear-groups`, so the range check can't see the groups the container was given (by
reading, not measured). Its volumes may still belong to them, and a slot with such an id would reach those files. Choose
a range that holds neither the pod's `fsGroup` nor any `--group-add` id: this is a case of a range that must own no
files, which startup does not detect.

Not measured: Docker, Kubernetes, busybox's `setpriv`, a host that is root in the initial user namespace outside CI's
root leg, a non-root host with file capabilities on Node (refused at startup with `uid-capabilities`, by reading: the
exec clears the ambient set, and `setcap` needs `CAP_SETFCAP`, which the container does not grant), and a non-root host
outside a container other than CI's non-root leg, such as one started by the systemd unit above.

Amended 2026-12-24 (issue #247): Docker leaves the list above, and the docs may name rootful Docker. Slice 8 ran the uid
preset on hosted x64 VMs ([run](https://github.com/restact/restact-js/actions/runs/51623440579)): the proof and a pool
as the root of a rootless podman container and of a rootful Docker container on `ubuntu-26.04`, each with `--init`, the
four capabilities alone, no network and a read-only root; and as root of an `ubuntu-24.04` VM, the contract suite
included. On Alpine 3.24 (util-linux `setpriv` 2.42.3, dash 0.5.13.1, musl 1.2.6) a pool in rootful Docker served its
calls ([run](https://github.com/restact/restact-js/actions/runs/51659337735)). The host in every container run is the
container's root, and no non-root host was run on `ubuntu-24.04`.

Also amended 2026-12-24: the limit above on a nested user namespace is measured for one case. `unshare -U true` as a
slot uid exited 0 on the `ubuntu-26.04` and `ubuntu-24.04` VMs, outside any container. In a container it is not
run.

An operator's `launcher` is copied once and frozen: `{ argv, end?, env?, node?, root? }`. `end` is a command that ends
one child, and exits 0 only when nothing of that child is left or will start, also when it finds none. `{id}`, random
per child, is replaced in both and is an argument of each child; the argv is otherwise the proven one. `env` is the
wrapper's own and holds no secret: in bubblewrap the child reads it in `/proc/1/environ` (measured). `node` and `root`
name Node and the package inside it, by default the host's real paths, absolute, normalised (no empty segment, `.` or
`..`, no final `/`) and without white space or a backslash, since `mountinfo` is matched as text.

It passes descriptors 0 to 2 byte for byte, provides `/bin/sh` (dash or bash where the reach test runs), `/usr/bin/env`,
`cat`, `readlink`, a `/proc` of its own, Node and the host's version of the package, read-only, and has everything
inside gone within 1 s of a group `SIGKILL`, or of `end`. With `end`, the spawned process exits only once the command
inside has ended, unless it is killed itself. The deployment docs hold a container recipe (#247 has its flags and
`end`), and say that it needs `trustedLauncher`.

Amended 2026-12-26 (issue [#247](https://github.com/restact/restact-js/issues/247)). This record's design: under an operator's argv `/usr/bin/env -i` stands between the
argv and the limit shell, in the proof's children and in real ones, so nothing that the wrapper or its image exports
reaches the shell. The first word of `argv` and of `end` is an absolute path, and an `end` holds `{id}`. A first word that
names no runnable file is `launcher-absent` at startup. By reading, podman's default log driver would write the child's
stdout, which is the channel, into the host's journal, so the recipe in `docs/process-executor.md` turns logging off.

Ruled by Nathan, 2026-12-26
(https://github.com/restact/restact-js/issues/247#issuecomment-8112172213): `{id}` in the first word of `argv` or of `end` is a
`TypeError` in the options. It may stand in every later word, and an `end` still holds it in one of them.

### 8. The end

A child never exits by itself. After every outcome, as at a limit, the host ends it and closes the channel. Without
`end`, as with no wrapper, it sends `SIGKILL` to the group, and the executor's end is the spawned process's exit. With
`end`, which an operator's launcher can have and whose place the init's kill takes in the bubblewrap preset and the
helper's in the uid preset, that runs alone first, and a `SIGKILL` to the child's group is only a fallback after 1 s
without an exit (ruling 7). `end` has a process group of its own. The executor's end is then the exit and an `end` that
has exited 0, both (for the init's and the helper's kill, the `/proc` checks below): an exit alone says nothing about
what a client started, and a daemon's restart ends clients and fails `end` together. After the group `SIGKILL` only an
`end` started after the exit counts, not a first one that exits 0 late.

The bubblewrap preset passes `--json-status-fd` (descriptor 4) and reads `child-pid`, the namespace's init, cross-checked
as the outer process's child (`PPid`, `NSpid` ending in 1), never by command line; the host records its start time from its own
`/proc` before the job is sent. At the end the host re-checks the start time and sends that init `SIGKILL` first, while
the outer process is alive and unreaped; the group `SIGKILL` is the fallback after 1 s. By reading of the kernel source,
not run, that ends every process in the namespace, traced or not, and the outer reaps the init. The slot is free once
the outer process has exited and the init is gone from the host's `/proc`; if the outer exits before the kill, none is
sent blind, the slot waits on the init's pid by start time, and after 1 s the child is lost, as below. The stream also
carries an `exit-code` object, written only after the command was exec'd and exited: it is the one text-free way to tell a
sandbox that never set up from a shell or Node that failed after, and a first start that exits before its hello is
classified by it, never by bubblewrap's text. Readers ignore objects and members they do not know, as bubblewrap's
manual asks. Every bubblewrap that takes `--disable-userns` (0.8.0 and later) has the option, so none is refused for
lacking it. Cost: the host holds one descriptor a child for its life, nine at the default `maxProcesses`, where
`--info-fd` closes at once. Residual: a pid reused between the re-check and the kill.

Amended 2026-12-24 (issue #247): the sentence above on the kernel source does not hold at Yama scope 0. In the
[first hosted run](https://github.com/restact/restact-js/actions/runs/51661739962) a program in the sandbox traced
pid 1, and 1 s after the init's kill the namespace was not empty. Ruled by Nathan: the preset starts there with a
warning. The warning's form is this record's design. At the start of the pool the bubblewrap preset reads
`/proc/sys/kernel/yama/ptrace_scope` once. Where it is not 1, 2 or 3, the containment report's `notContained` gains a
line and the pool emits `host-setting` (`security: true`, null slot), classified `yama-scope-0`, `yama-absent` or
`yama-unreadable`, with the fix; the pool starts. The uid preset, no preset and an operator's launcher read nothing. A
fix for the survivor is [#909](https://github.com/restact/restact-js/issues/909).

Amended 2026-12-24 (issue #247): `--json-status-fd` is measured on bubblewrap 0.8.0, Debian 12's binary on an `ubuntu-26.04` VM. There the start of a child, its end
and the whole proof passed, and no process in the sandbox held the status stream
([run](https://github.com/restact/restact-js/actions/runs/51685596463), with the tests of pull request
[#913](https://github.com/restact/restact-js/pull/913)).

Amended 2026-12-19 (ruling by Nathan, issue #247): a child whose init was never checked is one whose start check
refused, threw or timed out, so no job was sent. The host sends it only the child's process-group `SIGKILL`, and only
while the outer process has not exited. A pid the host never checked is never signalled. Its end counts once the outer
process has exited and the Node process the host found at hello, matched by pid and start time, is absent from the
host's `/proc` or present with another start time. Until both hold, the attempt is not counted and the reruns and the
loss below apply.

The uid preset ends a child by a helper under the range's spare uid (ruling 15; its details accepted by Nathan, 2026-12-29): one Node
process a pool, started before any canary and the range scan of section 7 and kept until every end is known, by section
7's argv with `,+setuid` after each `-all` and `--ambient-caps=-all,+setuid`.

The host writes a slot's number to its stdin. The helper checks it and adds `uidBase` itself, so no message names uid 0;
then, one slot at a time, it sets its effective uid to the slot's, calls `kill(-1, SIGKILL)`, sets it back and answers.
The answer does not count: the host's `/proc` has to show no process of that uid, zombies included, and only a scan
begun after the helper's kill answered ok counts, since a scan taken before a `kill(-1)` can miss a fork chain. The
helper's answer never passes an end, and a missing or refusing answer fails it (ruling, Nathan, 2026-12-13, issue #247).
Until the scan is clear the kill is made again, as an `end` that fails is, and the slot waits. The helper already runs,
under the spare's real uid, so neither limit on processes stops a kill.

By the source, a change between two effective uids that are not 0 leaves every capability set as it was; the kill
reaches the slot's uid and the spare's alone, as the helper has no `CAP_KILL`; no fork outruns one call; and a survivor,
with neither its real nor its saved uid and no capability, cannot signal it, trace it or change its scheduling. #247 has
the helper's measured runs. A slot cannot read the helper's `environ` or memory either, though the helper may be
dumpable until its first `seteuid`: ptrace's read check also needs the target's permitted capabilities, here
`CAP_SETUID`, to be a subset of the reader's effective set, and a slot has none (man 2 ptrace; measured as tests 6c.L04
and 6c.L05, where a process with the spare's ids reads neither the helper's `environ` nor the host's). The same step
keeps the host's `environ` from a process that is uid 0 with no capability. The host reads the helper's ids and
capability sets before its first kill, since setpriv ignores a failure of its ambient-capability step.

The helper can become uid 0, so it is trusted as the host is. Its environment is empty, it has its three standard
streams, whose other ends the host alone has, and it runs no verb. If it does not start, startup refuses. If it dies,
which an escape can cause by using up memory and not by a signal, the host starts another as after a failed start (ADR
0023 section 5). Until then no child starts, the fallback is sent at once, and a child whose end is not shown is lost
with its slot. At end of file, as when the host dies, it ends every slot once and exits.

The host's close writes the end of file and then waits for the helper's `end` line and its exit together, for at most
the reply wait plus 10 ms for each slot; past that it sends `SIGKILL` to the helper's group, and the slots not yet swept
keep their processes until a new helper clears the range or the container ends. A helper that refuses a kill line ends
at once with no sweep, and a close after that returns the same refusal: a fresh helper, closed, sweeps the range, or the
range is not used again. No kill is asked after the first refusal or after a close. At startup the reply wait is 1 s.
The close's bound, the reply wait plus 10 ms for each slot, is the proof's only time limit on the time from end of file to
the helper's exit; a close that had to fall back to `SIGKILL` fails as `helper-start` (step `close`). The close's other
refusals (a refuse line, a non-zero exit inside the bound, no `end` line, a bad reply) still fail the proof. Ruled by
Nathan, 2026-12-15, issue #247 (work #674). The `uid` job's TAP output shows the measured time of a real close
(`helper close ms`).

A proof that holds `uid-range-busy` found processes it did not start, and kills nothing it did not start: it sends the
helper no kill line, not even for the slots it used, since a helper kill reaches every process of those uids and of the
spare uid, and no end of file, whose sweep ends every slot of the range. It abandons the helper by `SIGKILL` to the
helper's own process group, and `SIGKILL`s only its own process groups that are not yet reaped, by their pids and never
by a pid read from `/proc`. It then reads the ids of the slots it used, and a survivor fails the proof (`proof-end`).
The range is not swept, and it is not used again (rulings, Nathan, 2026-12-13, ruling 5, and 2026-12-14, ruling 1,
issue #247).

One `end` of a child runs at a time. A child that exits unasked gets one at once; one that fails, or that still runs at
10 s and is sent `SIGKILL` as a group, is run again, at once and then after 1 s doubling to 30 s, until one counts.
Reruns go on after `close()`, and neither they nor a running `end` keep the host process alive. End of file does not
count, since a survivor can hold the channel open, and no group is signalled after the exit, since the number may be
another process's, so a leader that exits first can leave group members behind.

A child whose end is unknown 1 s after its group `SIGKILL`, or after an exit that does not show it, is lost: an
`onEvent` event names the pid that holds its slot, and the slot waits for the end. The check runs after a poll turn, so
a host that stalled first reads the exits it has. While every slot is lost, calls are `unavailable`. `close()` ends new
and queued calls `unavailable`, lets running ones reach their limits, and resolves when every child has ended or is
lost. If the host dies, a waiting child reads end of file and exits, and `RLIMIT_CPU` ends a looping one. It also caps a
direct caller's longer `deadlineMs` (`host-error`).

Amended 2026-12-22 (issue #247), as built in slice 7:

- Under the uid preset there are two helpers (ruling by Nathan,
  [2026-12-17](https://github.com/restact/restact-js/issues/247#issuecomment-7816222482)). The proof closes its own, as
  ruled in #674. The pool starts a second after the proof, with its own spare-uid scan, keeps it for its life and closes
  it at `close()`. This replaces "one Node process a pool" above.
- While that helper is down no child starts, and a spare that already waits takes no job: the call is `unavailable` with
  the operator's message.
- Under a preset `end` a slot is therefore lost at most 2 s after its end is asked, the ruled bound: the `end`, the
  group `SIGKILL` after 1 s and 1 s more. It is 1 s when the group `SIGKILL` goes out at once (the uid helper is down,
  or a bubblewrap child's init was never checked) or the child has already exited. The scheduler also marks a slot lost,
  without a pid, when its executor settles neither its end nor its loss in 10 s.
- A lost child's pipes are closed, bubblewrap's status stream among them.
- An `end` that does not count emits `end-rerun`, at most once a second, with the child's pid where the host has it. Its
  classification is `end-timeout`, `end-before-exit`, `end-not-counted`, or the preset's own word: `helper-down`,
  `uid-holders`, `helper-answer` and `not-ended` from the uid preset, and `init-unchecked` (no init passed the check)
  or a refusal code from bubblewrap's.
- A failed start emits `start-failed`, or `reach-failed` (`security: true`) for a `reach-*` code. The classification is
  a refusal code of section 4's catalogue, among them `preset-check-failed` for a preset's own check that threw or
  answered with no refusal the host could read, or `constructor-threw`, `ready-timeout`, `exited-before-ready`, or a
  word of the channel such as `runner-pin`, `integrity-digest`, `gen-hash`, `child-setup` or `protocol-version`.
- The uid preset's helper emits `helper-died`, classified `exited`, `kill-refused` or, at `close()`, `close-refused`,
  with a fix, and `helper-restarted`, classified `restarted`. Both have a null slot and no pid.

Amended 2026-12-26 (issue [#247](https://github.com/restact/restact-js/issues/247); this record's design), on an operator's `end`:

- For a child that was never identified, an attempt counts only when it began after the launcher's command had exited: a
  client that lives on may still be creating the child.
- A group `SIGKILL` of the host's own clears an answer that had counted before it, also where the signal was refused or
  could not be sent, as under `sudo`, and the slot's 1 s to loss starts then. A cleared count emits no `end-rerun`.
- An `end` that outlives its attempt is killed by its group. One that the host cannot kill is left and counted by that
  group until the group is empty, as is a process that an exited `end` leaves there. A slot may have two such commands;
  then no other is started and the attempt is `end-running`.
- `reach-failed` in this section's list of events also carries `shell-unfinished` and `launcher-floor`.

Ruled by Nathan, 2026-12-27 (https://github.com/restact/restact-js/issues/247#issuecomment-8125566149), an amendment of
this section's definition of the end under an operator's `end`: besides the exit and an `end` that has exited 0, the
child's Node process, where the host identified it at hello by pid and start time, is gone from the host's `/proc`. The
startup proof checks it, and the pool checks it after every call. Until it holds, the attempt is `child-left` and the
slot stays held, so an `end` that exits 0 while the program runs does not free the slot.

### 9. Loss

| Event                                                       | Code                                                       | Core's answer           |
| ----------------------------------------------------------- | ---------------------------------------------------------- | ----------------------- |
| An `invoke` child dies with an out-of-memory line on stderr | `memory-limit`                                             | 507                     |
| That line in a compile                                      | `invalid-component` on a deploy, `internal` on a recompile | 400, 500, as H14 has it |
| That line in a `validate`, or any other death               | as a lost executor (ADR 0023 section 5)                    | as there                |

Memory is read from V8's line, one that starts `FATAL ERROR:` or `# Fatal` and says `out of memory`, wherever it falls
in stderr, never from the exit status, which a wrapper changes. A `SIGKILL` the driver did not send is memory pressure,
a cgroup or an operator: `host-error` for one call where `oom_score_adj` was raised and `memory.oom.group` is 0. Only an
escaped verb can write the line, and it gains a wrong code for its own call.

### 10. Approaches

| Point         | Chosen, and its cost                                                                                                                                | Lost                                                                                                                                                                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Channel       | stdin and stdout, a blocking read; stray output kills a call                                                                                        | descriptor 3: containers and sudo drop it. Node IPC: no synchronous read, and the V8 deserializer. Threads in the child: still need this channel                                                                                                                    |
| Reuse         | one job per child; about 200 ms of CPU a frame                                                                                                      | shared children: an escape stays for later callers. Per tenant: idle tenants hold memory                                                                                                                                                                            |
| Memory        | `RLIMIT_DATA` a process and `taskLimit` processes; more is not bounded                                                                              | cgroup: often not delegated in containers. `RLIMIT_AS`: stops Node before it bounds. Polling RSS: no limit. `--v8-pool-size=1`: slower compiles                                                                                                                     |
| Reach test    | the limit shell, in every child; about 5 ms and one `readlink` for its own kind (3 ms), and an unrelated writable mount is refused                  | JavaScript: its flags fail the attempts. A second Node: another start. Canaries alone: a wrapper can change later. `chmod` or error text: changes what is tested, or varies by libc                                                                                 |
| Identity      | the host's pid namespace, the child's command line and `NSpid`; a host that cannot see its children is refused                                      | start times: a time namespace shifts them. The id alone: the launcher's client has it too                                                                                                                                                                           |
| Launcher      | presets, whose argv the package owns, and the operator's own behind an opt-out; distributions' faults are the package's                             | the test alone: nothing shows its list complete. The attempts alone: an escape writes what later children run. A function per spawn: unproven answers. A group kill only: no containers. A supervisor in the wrapper: an escape kills it                            |
| Preset        | by name, `"bubblewrap"` unless named                                                                                                                | falling back from bubblewrap to the uid: a host loses containment with no change of its own                                                                                                                                                                         |
| Uid end       | `kill(-1)` by a helper under a spare uid; one more trusted Node process, and startup refuses without it                                             | a reaper as the slot's uid: a survivor ended it (measured). `seteuid` in the host: real uid 0 matches every root process. The host's `SIGKILL` per pid: forks outrun it. The group kill alone: a grandchild survived (measured)                                     |
| Kernel filter | none at release: seccomp for both presets and Landlock for the uid preset's files are deferred to a follow-up issue beside #275, not a release gate | a filter now: one denying forks, `ptrace`, sockets and `unshare` closes the kill race, process exhaustion, the scope-0 survivor and the uid preset's network, but the limit shell must not fork, and a syscall table per architecture is new security-critical code |

The Lost column in full is in #247. A preset is an internal unit: its argv, its needs check, its end and its proof
steps; the driver core has one path, and #275 adds a preset without touching it. The follow-up issue on kernel filters
records how each preset would take one and which versions carry it.

Amended 2026-12-22 (issue #247): the reach test row's "about 5 ms" does not describe a start under bubblewrap as
measured. A child with the reach test skipped was ready in 143.49 ms (median of 20, Node 22, `js`; Evidence, task 11).
A replacement start in the pool, which runs the test, took about 1.1 s at p50: a call wall of 40.98 ms and then a wait
of 1054.03 ms (Evidence, task 12). That the reach test causes the difference is inferred, not measured
([#608](https://github.com/restact/restact-js/issues/608)).

Amended 2026-12-22 (issue #608): the reach test did cause it, and most of its cost is gone. Median spawn to ready of a
`js` child under bubblewrap (20 starts each, Node 22.23.4, load 5 to 6): 164.09 ms with the test skipped, 1140.44 ms
with the script as it was, 222.67 ms with the script that scans a mount once per run of paths on it and walks its lists
in one pass. The build was `890816ba` with only `limit.sh` changed, and `/bin/sh` was bash; dash is not timed. An earlier
round ran while the load fell from 17 to 6, so its legs do not compare; there too the old script was much the slowest.

## Threat model

- With `uncontained: true`, an engine escape owns a process of the host's uid, and no more with an operator's argv
  (section 4). Measured: it read the host's `environ`, could signal the host and siblings and write the package files,
  and left a survivor. At Yama scope 0 it opens their memory too, with credentials and other callers' inputs. It has
  that user's files and network. That exceeds the caller's authority, and one job per child does not keep it from other
  callers. The README says what the option gives up.
- In the bubblewrap preset an escape reaches what sections 4 and 7 leave it, of the host's files the system directories,
  Node and the package, read-only; a workspace checkout's `.env` in the package is readable. It keeps its own call,
  a read-only `/dev` of its own, any value and any code ADR 0023 section 3 lets it mint for that call. It can exhaust
  the host's memory and load the machine with `taskLimit` processes (section 5). With the init killed first (section 8),
  by reading no survivor is left at Yama scope 0, which is revised once slice 8 has measured it. A kernel bug is open to
  it, with no seccomp filter (section 10). A root host is refused (section 7).
  Amended 2026-12-24 (issue #247, ruled by Nathan): a survivor is left at Yama scope 0, measured in the
  [first hosted run](https://github.com/restact/restact-js/actions/runs/51661739962): a program in
  the sandbox that traces pid 1 outlasts the init's kill. A kernel without Yama has no such rule, so it is treated as scope 0 (by the
  kernel's documentation, not run). The preset starts
  there with a warning (section 8), and the survivor stays in the threat model until
  [#909](https://github.com/restact/restact-js/issues/909).
  Amended 2026-12-24 (issue #247), from slice 8's hostile runs on `ubuntu-26.04`. At scope 0 what is left of the
  namespace is at most the init and the tracer, until the tracer's own end
  ([run on main](https://github.com/restact/restact-js/actions/runs/51687165038)). At the image's own scope of 1, zombies
  count against `taskLimit`, a killed host whose two verbs only looped left no process of its pool, and three minutes of
  load left the counts where they began ([run](https://github.com/restact/restact-js/actions/runs/51685596463), with the
  tests of pull request [#913](https://github.com/restact/restact-js/pull/913)).
- In the uid preset it could not signal the host, its helper or another uid's child, read their `environ` or memory, or
  write the package (sections 7 and 8). It exceeds the caller's authority by section 7's limits, where what it leaves
  stays, and by the host's uid and capabilities if the host loads code from `/tmp`. Its processes end with its call.
  While no helper runs they keep the network, CPU and slot past the deadline: nine such frames, which one tree can have,
  leave every call `unavailable`, and a restarted host refuses the range until the container restarts. No uid is reused,
  so calls stay apart. A slot reaches the helper, the host's equal, by a kernel bug alone. A slot that could
  write setpriv, `/bin/sh`, `env`, `cat`, `readlink` or what they load would run its own code as the host or in later
  calls; startup refuses where owner or mode allow it, and does not see an access control list or a later change
  (section 7). The docs point mutually hostile tenants to
  bubblewrap first (ruling 12).
  Amended 2026-12-24 (issue #247): slice 8 ran hostile programs as slot uids on `ubuntu-26.04`. Zombies count against
  `taskLimit`; the helper's kill ended fork chains and children that signal their own uid, in one slot and in four; a
  dead helper at the scope's task limit blocked the pool until tasks were free; and a pids limit stopped the forks of
  four slots ([run on main](https://github.com/restact/restact-js/actions/runs/51687165038)). The test itself, not a
  slot, filled that scope and killed the helper. A killed host whose two verbs only looped left no process of its pool, and three minutes of load left the counts where they began
  ([run](https://github.com/restact/restact-js/actions/runs/51685596463), with the tests of pull request
  [#913](https://github.com/restact/restact-js/pull/913)).
- With `trustedLauncher: true` the operator answers for what section 4 does not show. Where the argv leaves one open, an
  escape exceeds the caller's authority.
- For verbs that stay in the engine, worst-case memory is `maxProcesses` times the limit and a 64 MiB frame, 9.6 GiB by
  default, plus `maxQueuedBytes`, against 18.6 GiB on the thread pool at its default `wasmMaxMemoryBytes`.

## Evidence

Throwaway probes on one Linux x64 machine, 2026-11-24, as uid 1000 at Yama scope 1: Node 22.23.4, bash as `/bin/sh`,
bubblewrap 0.13.1 (not set-uid), rootless podman 6.1.4, systemd 262, and a stand-in package. The uid preset and its
helper ran as a Debian container's root there, the helper on 2026-11-25. "Source" is bubblewrap 0.13.1 and Linux 6.12,
or the version named, read and not run. Not shown: other distributions, bubblewrap versions and `/usr` layouts, a
distribution's Node in the preset, AppArmor's limit on user namespaces, dash as the limit shell, busybox as the limit
shell in skip mode, a shell of another kind installed under the name dash or bash, Docker, Kubernetes, sudo,
`memory.oom.group` with children in their own cgroup, and whether the preset starts unmodified on the CI runner's image
or stock Ubuntu.

Section 5's Node 24 figures are from 11 runs on the same machine, 2026-12-03: Node 24.22.3 (V8 13.6.233.17) and Node
22.23.4, one idle child at a time under `RLIMIT_DATA`, each in its own systemd 262 scope. The growers' runs of
2026-12-04 were 10 of 10 passes on Node 22.23.4 and on Node 24.22.3, each grower refused with 46.8 to 51.1 MiB of
its limit free. The stack limit's figures are from 2026-12-04, a GitHub-hosted runner at a 16 MiB stack limit against
the same machine at 8 MiB: five thread stacks at 16 MiB count 40 MiB more than at 8 MiB (computed from libuv's and
Node's sources), and 37 to 40 MiB more were measured on Node 24 and 35 to 42 on Node 22.

The contained start of slice 6b was run on 2026-12-04 on the development machine: bubblewrap 0.13.1, Node 22.23.4. Tests 6b.C03 to 6b.C08 pass. The status stream reaches the outer as a socket pair. Task limits of 4 and 6 give no hello within the window, and limits of 8 to 11 are ready (https://github.com/restact/restact-js/issues/506).

The uid preset of slice 6c was run on 2026-12-06 as root of a rootless podman 6.2.1 container (debian trixie-slim at a
pinned digest, Node 22.23.4, the four capabilities). Tests 6c.P04 to P09 (the helper starts under `--permission` with
`seteuid` and its kill working), 6c.C04 to C07, 6c.L01 to L09 and 6c.R04, R05, R07, R08, R15, R16 and R17 pass. Under the
preset the limit shell and Node are one process by exec, the canary being the spawned pid with the host as its parent;
a host with the four capabilities cannot read a slot's `/proc/<pid>/fd` or `environ` (EACCES), which is why step 4's
reads are made as the slot (section 6). Task limits of 8 to 12 each give ready. The whole proof at 896 MiB, `size` 2 and
`maxProcesses` 3 resolves with the preset named, and leaves no process of the range and no helper. Test 6c.R06 failed
on its first run: after `uid-range-busy` the proof's close ended the foreign process the refusal had named, which is why
the proof abandons the helper then (section 8). Test 6c.N17, which needs a read-only
`/etc/passwd` naming an account with the slot's number, has its own container line (ruling, Nathan, 2026-12-14, issue
#247); no run of it is recorded here.

On 2026-12-15, at ffd9aebe, in the same kind of container (rootless podman, debian trixie-slim, `--cap-drop=all` and the
four capabilities), tests 6c.P04 to P09, C04 to C07, N14 to N16, E03 to E07, R04 to R08, R15 to R17 and L01 to L09 (40
tests) passed with the host as the container's root, and again with the host as uid 1000 holding the four capabilities
in all five sets (`CapEff` 0x1e0), one run each. Under the uid 1000 host a slot has uid and gid 2000 in all four fields,
every capability set 0 and `NoNewPrivs` 1. The ruling and the first measurement are on
https://github.com/restact/restact-js/issues/671. On 2026-12-15 the 40 tests passed again with both hosts at 4640f48a,
the first run with the ambient check live in `needUid` and the proof's static gate.

The `uid` job of CI (`ubuntu-26.04`, sudo; [ADR 0001](0001-toolchain.md), amendment of 2026-12-15) runs the uid preset's
K tests twice: as root of the runner's disposable VM, in a copy of the workspace that root owns, and as a non-root host
(uid and gid 299000, the four capabilities inheritable and ambient, the bounding set cut to them, started by
`setpriv`), each under `systemd-run --scope` with 512 tasks and 4 GiB of memory, with `RESTACT_UID=1` and
`GITHUB_ACTIONS=true` set on the `sudo env` line. The proof's live tests, which reach about 2 GiB resident, run in a
second step of their own as root, and the whole proof (6c.R17) runs as the non-root host too. The root leg's host is
root of the initial user namespace; its first green run, on pull request #656 ([ADR 0001](0001-toolchain.md)), is the
first measurement of that case. The non-root legs' first green run is on pull request #686 (2026-12-15), the first
measurement of a non-root host outside a container. Test 6c.N17 skips there.

### Slice 7, one child (task 11)

Measured 2026-12-18 on the development machine, x64, with the built package and one child at a time; probe at b08a693b,
the uid leg and the split compile runs at e5f11ac6. Node 22.23.4 and Node 24 (24.22.3 without a sandbox, as
[#734](https://github.com/restact/restact-js/pull/734) records; the bubblewrap leg's patch version was not recorded). No
load was recorded for any leg. The uid leg is a container run on Node 22.23.4, and it is not compared with the other
legs.

Every child ran with the reach test skipped, as the pool starts one with no preset. Under a preset the pool runs that
test in every child, so the bubblewrap and uid rows leave out its time and CPU; task 12's starts include it.

Time to ready from spawn to hello, at the default 1024 MiB, medians of 20 children: milliseconds, then the child's CPU
milliseconds, then its `VmData` in KiB, for each `precompile`.

| Preset, Node   | `none`                | `js`                  | `wasm-run`            | `compile`             |
| -------------- | --------------------- | --------------------- | --------------------- | --------------------- |
| none, 22       | 132.96 / 130 / 56314  | 160.68 / 160 / 61946  | 152.76 / 160 / 61784  | 183.85 / 220 / 83376  |
| none, 24       | 138.77 / 130 / 583926 | 156.36 / 150 / 592272 | 150.21 / 150 / 593060 | 187.98 / 220 / 628700 |
| bubblewrap, 22 | 118.09 / 105 / 55888  | 143.49 / 140 / 62428  | 124.89 / 120 / 61482  | 160.49 / 190 / 83150  |
| bubblewrap, 24 | 175.89 / 160 / 584170 | 166.73 / 160 / 592440 | 135.45 / 130 / 593416 | 171.95 / 200 / 629224 |
| uid, 22        | 178.19 / 170 / 55884  | 236 / 240 / 62432     | 216.94 / 220 / 61502  | 278.23 / 335 / 83164  |

One job on a ready child, 20 each, lazy and then precompiled for its kind: median and p95 milliseconds from the job frame
to `done`, then the child's median CPU milliseconds over its whole life. The JS run is the echo verb with 3 bytes; the
wasm run and the compile use the identity fixture.

| Preset, Node   | JS run lazy           | JS run precompiled    | wasm run lazy         | wasm run precompiled  | compile lazy           | compile precompiled    |
| -------------- | --------------------- | --------------------- | --------------------- | --------------------- | ---------------------- | ---------------------- |
| none, 22       | 69.56 / 74.02 / 220   | 41.32 / 45.06 / 210   | 70.99 / 80.51 / 220   | 62.01 / 64.52 / 220   | 254.29 / 266 / 775     | 211.8 / 232.94 / 800   |
| none, 24       | 48.32 / 55.14 / 190   | 37.63 / 60.24 / 240   | 71.62 / 86.53 / 240   | 55.35 / 66.72 / 210   | 267.47 / 280.12 / 850  | 226.84 / 239.9 / 870   |
| bubblewrap, 22 | 177.26 / 206.97 / 410 | 99.65 / 109.51 / 410  | 189.59 / 250.17 / 430 | 73.9 / 202.04 / 260   | 252.32 / 273.76 / 770  | 207.74 / 221.82 / 750  |
| bubblewrap, 24 | 161.32 / 225.04 / 395 | 134.78 / 241.49 / 520 | 178.89 / 268.98 / 420 | 133.84 / 209.62 / 410 | 311.63 / 408.72 / 970  | 229.39 / 244.07 / 870  |
| uid, 22        | 126.91 / 152.47 / 340 | 70.19 / 106.15 / 310  | 193.03 / 246.26 / 475 | 122.21 / 158.5 / 365  | 530.85 / 762.14 / 1400 | 429.63 / 600.52 / 1290 |

- The share: the smallest data limit, on 16 MiB steps, at which 5 runs of 5 passed. Node 24, no sandbox: the wasm grow
  with a 12 MiB input at 64, 96 and 128 MiB, 784 (768 failed once with a Zone out-of-memory; nothing lower was tried),
  656 (640 failed) and 656 (640 failed) MiB; the JS run 624 (608 failed); the compile 816 (800 failed). Under
  bubblewrap on Node 24, JS 624 and compile 816. Node 22.23.4: every wasm and JS part passed at the 144 MiB floor of the
  search, which is not a minimum, and the compile needed 304 (288 failed). Sampled at a 2688 MiB limit with a 512 MiB
  guest memory ceiling, peak `VmData` was 1655 MiB on Node 22 and 2204 MiB on Node 24. A wasm run passed when the call
  ended ok; the memory the guest reached was not checked.
- The 2 MiB compile: the component is 2,049,746 bytes, 3,744 functions, SHA-256
  `c927b1304ea6afb893837451b0787cb52e4feade00f5cd9ff6394c0dcbb7b9b5`. 20 of 20 compiles passed at 896 MiB and 20 of 20
  at 1024 MiB, on Node 22 without a sandbox (peak `VmData` 302.7 MiB), on Node 24 without one (median peak about 820
  MiB) and on Node 24 under bubblewrap (818.48 and 819.36 MiB).
- Hand-off: on both Node versions `v8.serialize` of a compiled `WebAssembly.Module` wrote 2 bytes and did not round
  trip, so no module passes from one process to another.

### Slice 7, the pool (task 12)

Measured 2026-12-22, x64, Linux 7.3.10, Node 22.23.4, 896 MiB a child, `size` 2 and `maxProcesses` 3 (the tree: 8 and
9). The legs without a sandbox and under bubblewrap started on an idle machine (load 0.36) and ran one at a time (load
to 4.14). A replacement child starts when a job is sent, so its start overlaps that call: the wait until the spares are
ready again is the rest of the start, and a whole start is about the call's wall plus the wait. Times are milliseconds.

| Measurement                                   | none                | bubblewrap         |
| --------------------------------------------- | ------------------- | ------------------ |
| pool start, 5 runs, to resolve                | 1304.76 to 1350.79  | 5713.65 to 6528.23 |
| pool start, to spares ready                   | 1447.76 to 1505.74  | 6771.95 to 7641.93 |
| echo invoke on a ready spare, p50 / p95 of 50 | 31.35 / 37.55       | 40.98 / 72.82      |
| wait until the spares are ready, p50 / p95    | 108.87 / 117.61     | 1054.03 / 1463.28  |
| `done` to `ended`, p50 / p95 of 20            | 2.93 / 3.86         | 10.67 / 11.48      |
| depth-8 tree, 8 spares ready, 5 runs          | 416.5 to 449.53     | 1377.61 to 1460.1  |
| identity read, p50 / p95 of 20                | 11.24 / 13.61       | 12.8 / 21.46       |
| `afterHello`, p50 / p95                       | the preset has none | 13.06 / 16.94      |

The scope's `memory.peak` over a start, the test runner included, was 1638 to 1650 MiB without a sandbox and 1635 to
1647 MiB under bubblewrap. The identity read scanned 338 and 356 `/proc` entries. The tree starts with 8 spares, so one
child starts inside its wall.

The uid preset ran in a rootless container at load 3 to 10 on a shared machine, so these figures are not compared with the
table above, and they rank no preset. Its `memory.peak` is a running maximum of the container's cgroup, not reset for a
start. Each figure has the load around its run:

- pool start, 5 runs (load 3.03 to 5.13): 4745.99 to 5111.33 to resolve, 5530.36 to 5969.16 to spares ready, peak 1633 to
  1641 MiB;
- echo invoke, p50 / p95 (load 5.13 to 8.76): 84.59 / 104.95, and the wait for the spares 661.39 / 807.95;
- `done` to `ended`, p50 / p95 (load 8.76 to 9.04): 14.42 / 40.54;
- depth-8 tree (load 9.04 to 9.50): 944.31 to 1446.24;
- identity read, p50 / p95 (load 9.50 to 9.68): 1.2 / 3.36, scanning 6 `/proc` entries, so this is not its cost on a
  host with many processes. The preset has no `afterHello`.

### The clamp's base and the pool (2026-12-29)

Measured 2026-12-29, 07:41 to 07:43 UTC, on the development machine: x64, Linux 7.3.11, bubblewrap preset, commit
`e9113832`, each line once, load 0.7 at the start and at most 3.4 on 8 CPUs
([numbers](https://github.com/restact/restact-js/issues/790#issuecomment-8178438496)).

W: the smallest data limit in MiB, on 16 MiB steps, at which a verb reached M in 5 runs of 5, with a 12 MiB input,
growth only. The pass mark is the highest limit at which the clamp's arithmetic held over the 640 MiB base of that day.

| M       | Pass mark | Node 22.23.4, `js` | Node 24.22.2, `js` | Node 24.22.2, `compile` | The pool's limit for M then |
| ------- | --------- | ------------------ | ------------------ | ----------------------- | --------------------------- |
| 64 MiB  | 816       | 304, holds         | 832, does not      | 848, does not           | 896                         |
| 96 MiB  | 816       | 304, holds         | 896, does not      | 880, does not           | 1,024 (default)             |
| 128 MiB | 1,008     | 496, holds         | 1,040, does not    | 1,056, does not         | 1,152                       |

By the model in `test/bench/m3-clamp.ts` the probe's growth makes the runner hold about 182, 182 and 376 MiB, less than the
four times M that the clamp reserves. The 650 to 714 MiB of section 5 are the limits that passed less these figures.
An idle child counts 580 MiB (`js`) and 614 to 615 MiB (`compile`) on Node 24, and 61 MiB on Node 22.

P: the pool, Node 22.23.4, 896 MiB a child, `size` 2, beside the bubblewrap leg of task 12. Times are milliseconds.

| Measurement                                   | 2026-12-29         | 2026-12-22         |
| --------------------------------------------- | ------------------ | ------------------ |
| pool start, 5 runs, to resolve                | 1952.61 to 2115.64 | 5713.65 to 6528.23 |
| pool start, to spares ready                   | 2193.26 to 2369.04 | 6771.95 to 7641.93 |
| echo invoke on a ready spare, p50 / p95 of 50 | 20.63 / 27.66      | 40.98 / 72.82      |
| wait until the spares are ready, p50 / p95    | 199.8 / 223.94     | 1054.03 / 1463.28  |
| `done` to `ended`, p50 / p95 of 20            | 10.64 / 11.66      | 10.67 / 11.48      |
| depth-8 tree, 5 runs                          | 299.01 to 341.1    | 1377.61 to 1460.1  |
| identity read, p50 / p95 of 20                | 14.15 / 23.27      | 12.8 / 21.46       |
| `afterHello`, p50 / p95                       | 14.41 / 22.01      | 13.06 / 16.94      |

The scope's `memory.peak` over a start was 1622.87 to 1638.64 MiB, and the identity read scanned 367 `/proc` entries.

### Slice 6d, an operator's launcher (task 6)

Measured 2026-12-26, one [run](https://github.com/restact/restact-js/actions/runs/52021291992) of the `uid` job on
`ubuntu-26.04` x64.

- O1, a rootless podman container per child, with `--cgroup-manager=cgroupfs` and `--cgroups=disabled`: a pool of `size`
  2 and `maxProcesses` 3 ran a JS and a wasm verb, ended a loop and left no container. Without `end` two containers were
  left and startup refused with `proof-end` (`gone`); with an `end` for another name it refused with `proof-end` (`exit`).
  After the host was killed with `SIGKILL` the idle container was gone within 615 ms and none was left. A second
  [run](https://github.com/restact/restact-js/actions/runs/52062689487) on 2026-12-27 showed 655 ms. The
  slowest end of the proof took 451 ms of the 1,000 allowed. The recipe without the two flags has not been run.
- O2, `systemd-run`: a root service was refused (`launcher-floor`, `core-pattern`, then `dev-null-owner`), as was an added
  `CAP_NET_RAW` (`launcher-floor`, `cap-prm`). A user scope under `uncontained: true` started and served a call, slowest
  end 93 ms; without `uncontained` the reach test refused it (`reach-no-new-privs`, `reach-host-signal`,
  `reach-host-environ`).

## What slice 8 checks

| Assumption                                                                                                                                                                                     | If it fails                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The whole bubblewrap argv, `--disable-userns` and `--unshare-cgroup` included, starts on `ubuntu-24.04` with `bwrap-userns-restrict` loaded and on stock `ubuntu-26.04`                        | drop the option, say that section 6's cgroup risk returns, and go back to Nathan                |
| On stock `ubuntu-24.04` the preset refuses with the AppArmor line                                                                                                                              | the line is keyed on the failure seen there                                                     |
| `--json-status-fd` works on bubblewrap 0.8.0 without reaching the command; one child tracing the init at Yama scope 0, no fork loop, leaves nothing of the namespace 1 s after the init's kill | the threat model keeps the survivor; a bubblewrap without `--json-status-fd` refuses at startup |
| The bubblewrap preset's pid-1 check (section 6) works under a reaping pid 1                                                                                                                    | ruling 17 goes back to Nathan                                                                   |
| A root host is refused by section 4's privilege attempts                                                                                                                                       | refuse uid 0 of the initial user namespace by `uid_map` at startup                              |
| The real runner starts at a `taskLimit` of 16 and 32, and forks with zombies stop at it                                                                                                        | raise the floor                                                                                 |
| dash's `ulimit -p` works                                                                                                                                                                       | refuse dash                                                                                     |
| `-f` 0, set after the reach test's opens, leaves Node and the compile working, and writes fail with `EFBIG`                                                                                    | leave it out                                                                                    |
| The helper holds against fork chains, killers at the task and pid limits, several slots at once, its death and start at the pid limit, and a host that dies                                    | the uid preset is not exported; back to Nathan                                                  |
| The uid preset runs in rootful Docker as in rootless podman                                                                                                                                    | the docs do not name Docker                                                                     |
| `unshare -U true` as a slot uid fails (the exit alone recorded)                                                                                                                                | section 7's limits name a nested user namespace                                                 |

Amended 2026-12-24 (issue #247, ruled by Nathan), on the row on `--json-status-fd` and the init's kill: the
[first hosted run](https://github.com/restact/restact-js/actions/runs/51661739962) found that at Yama scope 0
the traced namespace is not empty 1 s after the kill, so the threat model keeps the survivor. The preset warns there and does not refuse to start;
[#909](https://github.com/restact/restact-js/issues/909) has the fix.

Amended 2026-12-24 (issue #247): the results of the table above, on hosted x64 VMs, where 24.04 and 26.04 are the runner
images. [F1] is the file size job on Task 2's branch, [T4] the CI legs, [First] the first destructive run, [Soak] the
destructive job with the tests of pull request [#913](https://github.com/restact/restact-js/pull/913), not merged on
2026-12-24, and [Main] the destructive job on main. ARM has no row: section 7
has its one check ([#859](https://github.com/restact/restact-js/issues/859)). The kernel floor stays with
[#413](https://github.com/restact/restact-js/issues/413).

| Assumption                                                                        | Result                                                  | Run                           |
| --------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------- |
| The whole argv starts on 24.04 with the profile and on stock 26.04                | Held: 0.9.0 with the profile, 0.11.1 stock              | [T4]                          |
| Stock 24.04 refuses with the AppArmor line                                        | Held: `bwrap-apparmor`                                  | [T4]                          |
| `--json-status-fd` on 0.8.0 does not reach the command                            | Held (6b.C03, C04, E03, R17)                            | [Soak]                        |
| A child tracing the init at scope 0 leaves nothing 1 s after the kill             | Did not hold: the survivor stays in the threat model    | [First]                       |
| The pid-1 check works under a reaping pid 1                                       | Held (6b.R04, 6b.E07)                                   | [T4]                          |
| A root host is refused by the privilege attempts                                  | Held on 26.04 (8.H02); not run on 24.04                 | [T4]                          |
| The runner starts at a `taskLimit` of 16 and 32                                   | Held, both presets, 24.04 and 26.04                     | [T4]                          |
| Forks with zombies stop at `taskLimit`                                            | Held, both presets (8.X02)                              | uid [Main], bubblewrap [Soak] |
| dash's `ulimit -p` works                                                          | Held: 32 read back (6a.L11, 6b.C04, 6c.C04)             | [T4]                          |
| `-f` 0 leaves Node and the compile working, and writes fail with `EFBIG`          | Held on 26.04: the limit is set                         | [F1]                          |
| The helper holds against chains, killers at both limits, four slots and its death | Held (8.X03 to X05, X08, 7g.K02)                        | [Main], [T4]                  |
| The helper holds against a host that dies, and under load                         | Held (8.X06, 8.X07)                                     | [Soak]                        |
| The uid preset runs in rootful Docker as in rootless podman                       | Held on 26.04                                           | [T4]                          |
| `unshare -U true` as a slot uid fails                                             | Did not hold: exit 0 on both images; section 7 names it | [T4]                          |

[F1]: https://github.com/restact/restact-js/actions/runs/51507737882
[T4]: https://github.com/restact/restact-js/actions/runs/51623440579
[First]: https://github.com/restact/restact-js/actions/runs/51661739962
[Soak]: https://github.com/restact/restact-js/actions/runs/51685596463
[Main]: https://github.com/restact/restact-js/actions/runs/51687165038

Each probe is bounded, writes nothing, and runs only on an ephemeral VM, inside process and memory limits that it
verifies first. Five are approved in principle (ruling 24), on a throwaway VM only and never on the development machine:
the init kill with pid 1 traced at Yama scope 0 (one child, no fork loop), the bubblewrap argv once on Ubuntu 26.04, one
orphan under bubblewrap reaped within 1 s, `unshare -U true` as a slot uid, and `ulimit -f 0` under Node and the runner.
Their exact commands are shown to Nathan when slice 8 is written, and any other probe still needs his approval. Nothing
is exported before slice 8 has run the whole argv. The limit shell sets `-f` 0 (section 5); under bubblewrap the read-only
`/dev` refuses a new file in `/dev/shm` with `EROFS` before that limit applies.

## Slices

Nothing is exported before slice 9; slices 6 and 7 stay internal. Slices 5 to 9 together are larger than ADR 0022's
implementation.

5. The frame codec, the argument table and the re-checks of ADR 0023 section 3: pure, with fuzz tests, keys a child
   names among them.
6. With canaries only, each part from its own failing tests: 6a the limit shell (pure parse functions tested against
   `/proc` text recorded where CI runs, live attempts tested by built launchers, `shellcheck` in POSIX mode pinned in
   `mise.toml`), the reach test and its spec, `taskLimit`, `uncontained`, the proof and their refusals, with no preset;
   6b the bubblewrap preset; 6c the uid preset and the helper; 6d an operator's launcher, `end` and `trustedLauncher`.
7. The process driver over slices 2, 5 and 6: one job, versions, end, loss, attribution, the suite; measure the 128 MiB,
   a 2 MiB compile, and time to ready and CPU for each kind of job (JS run, wasm run, compile), the `gen/` hash check
   included, and choose between spares per kind and lazy module compiles. It takes `tree` on its four calls and
   `maxRunningPerKey` on `createProcessPool` and passes both to the shared scheduler (ADR 0023, Amendment 2026-12-04);
   a wrong-typed `maxRunningPerKey` is a `TypeError` and an out-of-range one a `RangeError`.
8. The presets' own tests and the deployment docs (`docs/process-executor.md`, linked from the runner README,
   `SECURITY.md` and the catalogue): the container and uid recipes, a testing section, and where each preset starts,
   each cell "by reading" until CI measures it. Its gating set fails, not skips, without bubblewrap: each preset's
   start, the reach refusals that need no root, the proof and the contract suite, on `ubuntu-24.04` and `ubuntu-26.04`,
   never `ubuntu-latest`, with the distribution's bubblewrap, and the uid preset as root in a rootless container with an
   init, each image's host change named for the docs. Its destructive set, the table's rows that need it and a few
   minutes' soak at `size` + 1 with composition (no descriptor, zombie or slot leak), is opt-in: `slow.yml` or its own
   workflow, an ephemeral GitHub-hosted VM, `sudo systemd-run --scope -p TasksMax=… -p MemoryMax=…`, a refusal to run
   without its own `pids.max` and `memory.max`, and skipped by `pnpm test` unless `RESTACT_DESTRUCTIVE=1`.
9. The `./process` export: core error text, Hono and Express black-box runs, a second tenant, READMEs with the tables of
   drivers and options, CHANGELOG. ADR 0008's conformance job gains a leg on the bubblewrap preset at default options,
   sharing the expected-red list; an outcome that differs from the pool leg fails the job, and its `size`, image and
   host change are stated. For `OPT/COMP-05`, at risk from start cost, it runs at `size` 8 or more or sizes the deadline
   from a measured start, and the README's sizing says which. The tarball smoke calls `createProcessPool()` with no
   opt-out from the installed package and passes only if the pool proves containment or rejects with the preset's error,
   and, on an image that slice 8 records as starting the preset, only if it proves containment; `uncontained: true`
   stays an added case in test code, and no shipped example sets it.

Process-executor test files run one proof at a time at a `memoryLimitBytes` of 896 MiB, and the depth-8 composition
check at `size` 8 or more or a deadline scaled from a measured start.

### As built, slice 7

The process driver is in `src/node/process/pool.ts` and `executor.ts`, over the scheduler it shares with `createPool`;
nothing is exported. It was built by [#721](https://github.com/restact/restact-js/pull/721),
[#733](https://github.com/restact/restact-js/pull/733), [#737](https://github.com/restact/restact-js/pull/737),
[#727](https://github.com/restact/restact-js/pull/727), [#740](https://github.com/restact/restact-js/pull/740),
[#720](https://github.com/restact/restact-js/pull/720), [#724](https://github.com/restact/restact-js/pull/724),
[#742](https://github.com/restact/restact-js/pull/742), [#728](https://github.com/restact/restact-js/pull/728),
[#755](https://github.com/restact/restact-js/pull/755), [#734](https://github.com/restact/restact-js/pull/734) and
[#776](https://github.com/restact/restact-js/pull/776), with
[#763](https://github.com/restact/restact-js/pull/763). The forwarding pool of
[ADR 0042](0042-external-executor.md) is internal. Spares for each kind of job were not built. The core does not read
`maxOutputBytes` yet, so discovery does not advertise section 3's cap. It does not read `memoryLimitBytes`, which a host
checks itself (ADR 0023 section 2).

2026-12-28: the core now reads `maxOutputBytes`, and discovery advertises it for a component verb
([#792](https://github.com/restact/restact-js/issues/792)).

The contract suite runs on the pool under no preset, bubblewrap and uid. Its process pools use `size` 4, since the queued
checks need the pool full at the suite's concurrency. Four checks allow for a child's start, for every driver (rulings by
Nathan, 2026-12-22, [silence checks](https://github.com/restact/restact-js/issues/247#issuecomment-7939839777) and
[signal checks](https://github.com/restact/restact-js/issues/247#issuecomment-7954925989)):
`p3-no-import-after-settle` and `p3-no-log-after-settle` give their call 5 s instead of 500 ms;
`p1-signal-invoke-run` and `p1-signal-wasm-invoke-run` allow 5 s to reach the import instead of 1.5 s and give their
call 6.5 s instead of 3 s. An abort still has 1 s to end the call.

### As built, slice 8

Built by [#825](https://github.com/restact/restact-js/pull/825), [#860](https://github.com/restact/restact-js/pull/860),
[#827](https://github.com/restact/restact-js/pull/827), [#882](https://github.com/restact/restact-js/pull/882),
[#861](https://github.com/restact/restact-js/pull/861), [#864](https://github.com/restact/restact-js/pull/864),
[#875](https://github.com/restact/restact-js/pull/875), [#886](https://github.com/restact/restact-js/pull/886),
[#904](https://github.com/restact/restact-js/pull/904), [#905](https://github.com/restact/restact-js/pull/905) and
[#907](https://github.com/restact/restact-js/pull/907). The destructive set's host, soak, bubblewrap zombie and 0.8.0 tests are
[#913](https://github.com/restact/restact-js/pull/913) and the guide, `docs/process-executor.md`, is
[#915](https://github.com/restact/restact-js/pull/915); neither is merged on 2026-12-24. Nothing is exported.

In the [CI legs](https://github.com/restact/restact-js/actions/runs/51623440579) `setpriv` was 2.41.3 on 26.04 and
2.39.3 on 24.04. In them and in the VM jobs of [a later run](https://github.com/restact/restact-js/actions/runs/51659337735), on
Node 22.23.4 at 896 MiB, each grower of 6b.R16 and 6c.R16 stopped at its planned 736.0 MiB from a start of 117.3 to
121.5 MiB, and the controls 6b.R15 and 6c.R15 reached 1184.0 MiB. On Node 24 (26.04) the growers of 6b.R16 stopped at
their planned 224.0 MiB from a start of 632.6 to 633.9 MiB.

### As built, slice 9

The pool is exported from `@restact/runner/process`. The plan is
[slice 9's](../superpowers/plans/2026-12-27-247-slice-9-export.md)
([#981](https://github.com/restact/restact-js/pull/981)). Tasks 0 to 7 merged on 2026-12-30 unless said:

| Task | What                                                                 | Pull request                                             |
| ---- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| 0    | the wasm measurement checks the memory reached (2026-12-29)          | [#986](https://github.com/restact/restact-js/pull/986)   |
| 0b   | a child that does not read its answers is ended (2026-12-28)         | [#989](https://github.com/restact/restact-js/pull/989)   |
| 1    | the entry and its types (2026-12-29)                                 | [#993](https://github.com/restact/restact-js/pull/993)   |
| 2    | `not-node`, and each refusal links to the guide                      | [#1032](https://github.com/restact/restact-js/pull/1032) |
| 3    | the fault checks in `./contract` (2026-12-29)                        | [#995](https://github.com/restact/restact-js/pull/995)   |
| 4    | the core's refusal and `maxOutputBytes` (2026-12-29)                 | [#992](https://github.com/restact/restact-js/pull/992)   |
| 5    | over HTTP through Hono and Express, with a second tenant             | [#1033](https://github.com/restact/restact-js/pull/1033) |
| 6    | the conformance leg                                                  | [#1030](https://github.com/restact/restact-js/pull/1030) |
| 7    | the example `examples/process-pool-node`, installed from the tarball | [#1031](https://github.com/restact/restact-js/pull/1031) |
| 8    | the READMEs, the guide and the CHANGELOG                             | [#1036](https://github.com/restact/restact-js/pull/1036) |

Beside them, [#1025](https://github.com/restact/restact-js/pull/1025) raised the clamp's base to 768 MiB (section 5) and
[#1026](https://github.com/restact/restact-js/pull/1026) recorded the known limit on Node 24 (section 5). Section 3 has
the bound on unread answers of Task 0b.

The points this record did not decide, as built (this record's design, from the plan):

1. The entry is a file of its own, `src/node/process/index.ts`, under the `./process` key. `pool.ts` stays internal.
2. Its run-time names at slice 9 were `createProcessPool` and `ProcessPoolRefusedError`. Section 1 adds
   `preflightProcessPool` for #673. The rest is types. The refusal codes are a type and a page of the guide, not an array.
3. `createProcessPool` takes a public type, `ProcessPoolOptions`, and still checks every option at run time, reading own
   properties only.
4. A package that a bundler inlined is refused by name before anything is read from the host.
5. Deno and Bun are refused with `not-node`, which no option clears. `createPool` stays their driver.
6. A refusal's `Docs:` line is the full URL of `docs/process-executor.md` on `main`, with the code as its anchor.
7. The conformance leg runs `createProcessPool({ size: 8 })`, and so a `maxRunningPerKey` of 7.
8. Each conformance leg is compared cell by cell with the pinned table, by id.
9. One new example, `examples/process-pool-node`, runs the default pool, prints `containment` and ends on a refusal.
10. The tarball smoke installs that example. Its live test runs in a CI step of its own, behind `RESTACT_PROOF_LIVE=1`
    and `RESTACT_BWRAP=1` ([ADR 0020](0020-tarball-smoke.md)).
11. The fault checks are a second call, `runFaultChecks`, and `runContract` is unchanged.
12. The core's refusal is one static sentence on every runtime.

Where the build differs from the plan:

- Task 2: the entry imports `pool.ts` statically, so the options are read during the call (test 9a.15).
- Task 5: each live test file runs in a lane of its own (`scripts/run-lanes.mts`). 9d.L05 does not cover a component's
  memory growth itself: the growth ends within one call, so the second tenant is checked during the heap's filling and
  after.
- Task 6: `conf:fan` has a wall of its own, 2,000 ms plus 18 measured starts and at most 30,000, which the review asked
  for. The first timing call is not timed, discovery is compared before the deploys too, and the chain and the fan are
  deployed last.
- Task 8: in [#1036](https://github.com/restact/restact-js/pull/1036), test 8.D04 ties the Ubuntu version in each
  CI-tested row of "Choose by host" to that job's `runs-on`.

Slices item 9 asks for a leg at default options, and also for `size` 8 or more or a deadline sized from a measured
start. The leg takes `size` 8 and passes no other option. 9d.L04 measures the default `size` (Consequences).

Not built: a runtime check in `./process/server`. That entry makes the package check of `./process` and does not refuse
Bun and Deno by name (https://github.com/restact/restact-js/issues/1029).

[Nathan ruled on 2026-12-30](https://github.com/restact/restact-js/issues/249#issuecomment-8208030570) that the
documentation says now that the process pool is for tenants who do not trust each other. The page that collects the
evidence stays open in https://github.com/restact/restact-js/issues/249.

## Test matrix

Beyond the process column of ADR 0023's:

- bubblewrap: each address, id and path #247 lists, two children at once, a survivor, a host layout it refuses, its
  three startup failures and the AppArmor line; the init killed first, and an outer that exits before the kill.
- Reach: each case #247 lists, package files unchanged; each row of section 4's table, and both options' values; under
  `uncontained` an argv that holds more than the host, refused, and a user scope alone, started; a readable file under a
  secret mount (ruling 18); a planted `openssl.cnf`, a host whose `/proc` is a parent namespace's with an engine in that
  one.
- uid: each need missing, named in the refusal, an id in a file or a process too, the pids named; two pools on one range
  that start at once, at least one refused and no uid ever shared; a compile cache or `os.tmpdir()` that a slot can
  write, built with `chmod` as a non-root user; section 7's runs, siblings of one uid and of two; `/tmp`, `/dev/shm`,
  IPC; a survivor looping in `kill(-1)`; a helper that does not start, and one that dies; a pid 1 that does not reap; a
  slot whose uid or gid differs from its id, in both modes (issue #557); a setpriv path with a link, another owner, or a
  group or other write bit, and no probe run (issue #558); a proof that holds `uid-range-busy`, with no helper kill sent
  and no process it did not start ended; the reap shell of step 5 in each state `proof-canary-lost` names.
- CI lanes: the `ci` job runs the pure and B tests of every preset, and the uid preset's K tests skip there. The `uid`
  job (`ubuntu-26.04`, under sudo) runs them as root of the runner's VM and again as a non-root host, and the whole
  proof 6c.R17 as that host too, `RESTACT_UID=1`; the bubblewrap tests need `RESTACT_BWRAP=1` and the `unshare` case
  `RESTACT_UNSHARE=1`, which CI does not set.
  Amended 2026-12-24 (issue #247): slice 8 adds the job `presets-2404` (`ubuntu-24.04`: the stock refusal, the
  bubblewrap tests under the profile, the uid tests as root); in the `uid` job, a root host that must be refused, a
  rootless podman and a rootful Docker container, a pool on Alpine and a host with user namespaces off; and in
  `slow.yml` the job `destructive`, weekly and by hand, with `RESTACT_DESTRUCTIVE=1`
  ([ADR 0001](0001-toolchain.md), amendment of 2026-12-24).
  Amended 2026-12-31 (issue #673, approved by Nathan). In the `uid` job on GitHub-hosted Ubuntu 26.04 only, A8b
  runs 7h.K01 and 8.K02 on the official Node 22.23.4 Debian bookworm-slim image before Alpine. The workflow and
  its test pin the digest and command. Like Alpine it uses the image's Node, four capabilities, a read-only root,
  no network, a private tmpfs, 512 tasks, 4 GiB with no swap and a 13-minute step. Both tests must pass.
- `taskLimit`: its range (`RangeError`), none without a preset (`TypeError`), a shell without either letter, a
  `pids.max` too small.
- End: an `end` that fails and then works, one that hangs, one that exits 0 after the fallback, an engine the host
  cannot see, a stalled host.
- An empty environment, descriptors, a version mismatch, each startup refusal's code, cause and fix, the static ones in
  one rejection, V8's line past 4 KiB of stderr, survivors, host death.

## Consequences

- It runs about five frames a second per core; slice 7 states the figure for each kind of job. By estimate a depth-8
  tree that finds two spares spends 1.2 s on starts, 60% of the 2 s default wall limit (`invoke.ts:66`). A container's
  `end` adds a start per frame. A host sizes `maxProcesses` at about 8 per concurrent tree.
- A component's output and import arguments gain a 64 MiB cap off the pool, and one whose compile needs more than the
  limit deploys on the pool and is 400 here. A component's `maxMemoryBytes` in discovery is clamped to
  `wasmVerbs.maxMemoryBytes` (ADR 0015 section 5), 64 MiB by default against up to 512 MiB on the pool, and a record
  deployed through another executor runs clamped here (ADR 0015 section 2); `memoryLimitBytes` raises it. The docs tell
  verb authors these differences, and that a composed call spends about 120 to 215 ms of the tree's wall starting its
  child, with the `createPool` settings that reproduce its guest caps.
- By reading, not run: the default preset refuses on stock Ubuntu 22.04 and 24.04, Debian 11, RHEL 9 and default Docker,
  where the uid preset with `--init` is the path, and neither starts at Kubernetes' Restricted level. Where neither
  starts, the only path is `uncontained`. #275 ranks Kubernetes first.
- Admission bounds the executor slots that one root principal's trees, and anonymous callers together, may hold at once,
  at `calls` each, 8 by default (ADR 0036). The bound is per key, not per attacker, so `maxProcesses` is sized at
  `calls` for each key that may run at once, plus 1. A host that turns admission off, or an open host (ADR 0036 R2),
  keeps the gap: one caller can hold the process pool, availability, not confidentiality.

Amended 2026-12-22 (issue #247), from slice 7's measurements:

- Frames a second a core, 1,000 over the child's median whole-life CPU milliseconds, lazy then precompiled. Under
  bubblewrap the figure counts the Node process alone, not the sandbox's own processes. The bubblewrap rows leave out
  the reach test, so they are upper bounds.

  | Preset, Node   | JS run    | wasm run  | compile   |
  | -------------- | --------- | --------- | --------- |
  | none, 22       | 4.5 / 4.8 | 4.5 / 4.5 | 1.3 / 1.3 |
  | none, 24       | 5.3 / 4.2 | 4.2 / 4.8 | 1.2 / 1.1 |
  | bubblewrap, 22 | 2.4 / 2.4 | 2.3 / 3.8 | 1.3 / 1.3 |
  | bubblewrap, 24 | 2.5 / 1.9 | 2.4 / 2.4 | 1.0 / 1.1 |

  A start with the default `precompile` costs the child 140 to 160 ms of CPU in these four legs, without the
  reach test (Evidence).
- The estimate of 1.2 s for a depth-8 tree that finds two spares is not confirmed. The easier case measured, 8 spares
  ready under bubblewrap, took 1.38 to 1.46 s.
- A replacement bubblewrap child's start overlaps the call that causes it: the call's wall was 40.98 ms at p50 and
  72.82 ms at p95, and the wait after it until the spares were ready was 1054.03 ms at p50 and 1463.28 ms at p95. Slice
  9 sizes from these.
  Amended 2026-12-22 (issue #608): these are from before the reach test's change (section 10, amendment), so slice 9
  measures the pool again before it sizes. One start fell from 1140.44 to 222.67 ms; the pool's wait is not measured
  since.
- The 120 to 215 ms a composed call above is from before these starts. Under bubblewrap a replacement start in the pool
  took about 1.1 s at p50, with the reach test, which task 11's children skipped and task 12's did not. That the test
  causes the difference is inferred, not measured ([#608](https://github.com/restact/restact-js/issues/608)). A depth-8
  tree that finds two spares under bubblewrap is unmeasured, and the 1.2 s estimate predates these starts.
  Amended 2026-12-22 (issue #608): the test's cost is measured, and the 1.1 s is from before the test's change (section
  10, amendment).
- On the admission bullet above: with admission off, the share (`maxRunningPerKey`) still keeps one key's plain calls
  from holding the process pool, and only a composing tree's executors remain (ADR 0023, Amendment, 2026-12-04, Residual
  risk).

Amended 2026-12-24 (issue #247), on the "By reading, not run" bullet above: stock `ubuntu-24.04` is measured and refuses
the default preset (section 7). The uid preset with `--init` is measured as the root of a rootful Docker container with
the four capabilities. The refusal in default Docker, Ubuntu 22.04, Debian 11, RHEL 9 and Kubernetes stay by reading.

Amended 2026-12-30 (slice 9):

- The 2 s wall is `DEFAULT_WALL_MS` in `packages/core/src/invoke.ts`, not line 66 of that file.
- The pool was measured again on 2026-12-29 (Evidence, "The clamp's base and the pool (2026-12-29)"): the wait for the
  spares fell from 1054.03 to 199.8 ms at p50. The tree that finds two spares, unmeasured above, is the next bullet.
- A tree of depth 8 over HTTP at the default `size` of 2 returned inside the 2 s wall on hosted machines, runs
  [52655987311](https://github.com/restact/restact-js/actions/runs/52655987311) and
  [52661452403](https://github.com/restact/restact-js/actions/runs/52661452403): 1,377 to 1,867 ms on Node 22.23.4 and
  1,739 to 1,803 ms on Node 24.22.2. The test itself allows a longer wall (9d.L04).
- The conformance leg at `size` 8, runs [52652760305](https://github.com/restact/restact-js/actions/runs/52652760305)
  (two attempts) and [52658456049](https://github.com/restact/restact-js/actions/runs/52658456049): the step took 237 to
  387 s and one start 185 to 328 ms. `OPT/COMP-05`, the chain of depth 8, took 437 to 830 ms and `OPT/COMP-06` 2,191 to
  3,767 ms. The second is over a default wall of 2,000 ms, so the leg gives that verb a longer one ([ADR
  0008](0008-conformance-ci.md)).

## Open questions

None is open. Questions 6 to 12, the expert board's (2026-11-28), are rulings 16 to 22, listed in ADR 0023. Nathan ruled on
questions 2 and 4 on 2026-12-29, as each says.

### Question 2: a host in a container

Keep the refusal under `memory.oom.group` 1, or only document it? Without it deployers within their limits can end the
host. The kubelet sets it on cgroup v2 from 1.28 unless `singleProcessOOMKill`, a node setting from 1.32 by reading, is
on (documented, not run), and the default pool then needs 9.8 GiB, so a small pod would lower `maxProcesses`.

Ruling (Nathan, 2026-12-29): the refusal stays.

### Question 4: memory after an escape

Is memory after an escape bounded at release, beyond `taskLimit`? The candidate is a systemd user scope as an option of
the bubblewrap preset, off by default. It needs a user manager that delegates memory and `XDG_RUNTIME_DIR`, and costs
a manager call per child (a start of 7.2 ms against 2.9) and a user session in CI. Rootless podman, the other candidate,
needs an image and an `end`, and starts in 200 to 236 ms.

Ruling (Nathan, 2026-12-29): not at the first release. It is part of the study in
[#275](https://github.com/restact/restact-js/issues/275). Until then `docs/process-executor.md` tells a host to limit the
memory of the whole app, which keeps an escape from using up the machine's.

Revisit when Node can set resource limits or a parent-death signal, or a host needs reuse enough to accept section 10's
cost.

## Proposals

None is open. Ruling (Nathan, 2026-12-29): everything in this table is accepted as built.

| Proposal                                                     | Where            |
| ------------------------------------------------------------ | ---------------- |
| `uidBase`, `containment`: names; `taskLimit` from 16 to 1024 | sections 1, 4, 5 |
| `"uid"` by name, no fallback between presets                 | section 4        |
| refusal `code`s and catalogue                                | section 4        |
| the uid range and the helper's details (ruling 15)           | sections 7, 8    |
| `docs/process-executor.md`, `RESTACT_DESTRUCTIVE`: names     | slice 8          |
| `RESTACT_BWRAP`: name                                        | slice 6b         |
| `RESTACT_UNSHARE`: name                                      | slice 6b         |
| the `/dev/null` type check (issue #509)                      | sections 2, 4    |
| `end-rerun`, `helper-died`, `helper-restarted`: event names  | section 8        |
| `reach-failed`, `ExecutorEvent.pid`: names                   | section 8        |
| `containment.notContained`'s lines (`NOT_CONTAINED`)         | section 1        |

Amended 2026-12-30:
[Nathan ruled Question 2 of slice 9's plan](https://github.com/restact/restact-js/issues/247#issuecomment-8165543066) on
2026-12-28. The public names of the `./process` entry are final as that plan lists them. Options, members, event kinds
and refusal codes keep their meaning. New refusal codes and event kinds may come in any release. The refusal texts,
their `values`, the classification words and the `notContained` lines may change in any release.
