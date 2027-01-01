# The process executor

The process pool, `createProcessPool` from `@restact/runner/process`, runs each call in a child process of its own, under limits that the operating system enforces. It is ready to use on Node on Linux, for sites whose users do not trust each other. It needs bubblewrap (`sudo apt install bubblewrap` on Ubuntu), a normal user and not root, about 2.5 GiB of available memory, and the rest of what [Bubblewrap](#bubblewrap) lists. Start it like this:

```ts
import { createProcessPool } from "@restact/runner/process";

const runner = await createProcessPool();
console.log(runner.containment);
```

Pass `runner` to [`createCore`](../packages/core/README.md#creating-a-core), as in the [example server](../examples/process-pool-node/README.md). The call tests the host before it resolves. If it rejects, fix what [the refusal](#refusals) names; do not fall back to a pool without a sandbox.

In this page, "by reading" means that a statement comes from documentation or source code and that no test has run it.

This page is for the operator who chooses a host and sets it up. The [runner README](../packages/runner/README.md#node-on-linux-process-pool) has every option. [Isolation evidence](isolation-evidence.md) has the test results and what was not tested. The design is [ADR 0024](decisions/0024-process-executor.md).

The pool runs each job in a child process of its own, with memory, CPU and file size limits. A preset wraps the child. There are two: `"bubblewrap"`, the default, gives a child namespaces of its own, and `"uid"` runs each slot under a uid of its own. The pool never falls back from one preset to the other. A launcher of your own, a command you give in place of a preset, is a third way: see [Your own launcher](#your-own-launcher).

## Choose by host

| Host                                                     | Use                                                                      | What holds a verb that escapes the engine     | Tested on                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------------- |
| Linux with unprivileged user namespaces, not as root     | bubblewrap                                                               | the preset's namespaces                       | Ubuntu 26.04. Other distributions: by reading                                     |
| Ubuntu 24.04                                             | bubblewrap with the `bwrap-userns-restrict` profile                      | the preset's namespaces                       | Ubuntu 24.04, the refusal without the profile included                            |
| User namespaces off                                      | uid                                                                      | a uid per slot                                | Ubuntu 26.04                                                                      |
| A bubblewrap before 0.8.0, or a set-uid one              | uid                                                                      | a uid per slot                                | the refusals by pure tests, the hosts by reading                                  |
| Rootless podman, rootful Docker                          | uid, with `--init` and four capabilities                                 | a uid per slot                                | Ubuntu 26.04                                                                      |
| Alpine                                                   | uid, after `apk add setpriv dash-binsh`                                  | a uid per slot                                | Alpine in Docker on Ubuntu 26.04, rootful, with an init and the four capabilities |
| A container with no root, capabilities or user namespace | the thread pool, `createPool`. Mutually hostile tenants need a row above | nothing past the wasm runner and the deadline | by reading                                                                        |
| macOS                                                    | the thread pool, for local testing                                       | nothing past the wasm runner and the deadline | by reading                                                                        |

The last column names the systems that the project's tests run on, all on x64 with Node 22; bubblewrap on Ubuntu 26.04 is also tested with Node 24. On ARM the uid preset was checked once: a pool started and ran a JS and a wasm verb as the root of a Linux container on an Apple M4 Mac, on kernel 7.2.12 with 4096-byte pages. Bubblewrap on ARM and larger pages are not tested ([#859](https://github.com/restact/restact-js/issues/859)). Hostile programs also run on Ubuntu 26.04, weekly and by hand, in the [slow tests](../.github/workflows/slow.yml):

- under bubblewrap, a tracer of the sandbox's init at Yama scope 0, zombies against `taskLimit`, a killed host, and three minutes of load;
- under uid, zombies against `taskLimit`, the helper's kill of fork chains, children that signal their own uid, a dead helper at the task limit of its scope, a killed host, three minutes of load, and a pids limit that stops forks before `taskLimit` does.

"A uid per slot" leaves these open: the host's network, SysV and anonymous shared memory, `/tmp` and `/dev/shm`, and every file and socket that others may read, write or connect to. Where the kernel and the container runtime's filter allow it, a slot can also create a user namespace of its own: `unshare -U true` as a slot uid succeeded in CI on Ubuntu 26.04 and 24.04 machines, outside a container. By reading, Docker's default filter refuses it, and rootless podman's and Kubernetes without `seccompDefault` allow it, and inside such a namespace an escaped verb may reach more of the kernel, less where AppArmor restricts it. Send mutually hostile tenants to a host where bubblewrap runs.

## Bubblewrap

The preset needs:

- Linux where the host's uid may create a user namespace, and a host that is not uid 0 of the initial user namespace.
- bubblewrap 0.8.0 or later at `/usr/bin/bwrap`, with no set-uid bit. The tests run 0.11.1 on Ubuntu 26.04 and 0.9.0 on Ubuntu 24.04. Four tests also run on 0.8.0: two of a child's start, one of its end and the whole startup proof.
- `/bin`, `/lib` and `/lib64` each a link into `/usr`, or absent.
- `/bin/sh` that is dash or bash.
- A Node and a package under paths without white space or a backslash.
- A pid 1 that reaps its children.

On Ubuntu 24.04 the stock AppArmor setting stops bubblewrap. Install the `apparmor-profiles` package from noble-updates, then load Ubuntu's own profile on the host, not in a container. These are the two commands that the tests on Ubuntu 24.04 run:

```sh
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

### Set Yama scope 1

`kernel.yama.ptrace_scope` must be 1, 2 or 3, and each of the three is enough. Change it only where it reads 0, and never lower a host that is at 2 or 3. It is a setting of the machine's kernel, not of a container, so set it on the host or the node. By the kernel's documentation, scope 1 prevents an escaped verb from tracing its sandbox's init. No test here has measured scope 1.

Read the setting:

```sh
cat /proc/sys/kernel/yama/ptrace_scope
```

Where it reads 0, set it until the next boot:

```sh
sudo sysctl -w kernel.yama.ptrace_scope=1
```

To keep it, write the line `kernel.yama.ptrace_scope = 1` to a file such as `/etc/sysctl.d/60-ptrace.conf`, then run `sudo sysctl --system`.

Where the scope is not 1, 2 or 3, the pool starts all the same. It adds a line to its containment report and emits one `host-setting` event, which is always printed:

```text
restact: host-setting slot=- correlation=- classification=yama-scope-0: set kernel.yama.ptrace_scope to 1, which by the kernel's documentation prevents an escaped verb from tracing its sandbox's init
```

The classification is `yama-scope-0`, `yama-absent` (a kernel without Yama) or `yama-unreadable`. At scope 0, measured on a GitHub-hosted Ubuntu 26.04 x64 machine with Node 22.23.4, a program in the sandbox that traces pid 1 outlasts the kill that ends the sandbox, so an escaped verb can keep processes running after its call ([#909](https://github.com/restact/restact-js/issues/909)). A kernel without Yama is treated the same way, by the kernel's documentation. The report's line at scope 0 or with no Yama reads:

> At Yama scope 0 or with no Yama, an escaped verb can keep its sandbox's processes past the call by tracing the sandbox's init; by the kernel's documentation kernel.yama.ptrace_scope 1 prevents the attach.

Where the setting cannot be read, it reads:

> kernel.yama.ptrace_scope could not be read: at scope 0 an escaped verb can keep its sandbox's processes past the call by tracing the sandbox's init.

### What an escape keeps under bubblewrap

The pool's containment report lists what the preset does not contain:

- An escaped verb can exhaust the host's memory: each process has its own data limit, and anonymous and SysV shared memory is not counted.
- An escaped verb can load the machine with up to taskLimit processes.
- No seccomp filter restricts the child's system calls: a kernel bug is open to an escaped verb.
- An escaped verb can read the system directories, Node and the package, read-only.
- A workspace checkout's .env in the package is readable inside the sandbox.

Limit the memory of the whole app, so that an escaped verb cannot use up the machine's. In a container, set the container's memory limit. As a systemd service, set `MemoryMax=` and `OOMPolicy=continue`: with the second, by reading `systemd.service(5)`, a child that the kernel kills for memory does not stop the service. The children count against this limit, so take the figure from [Sizing](#sizing) and add what the app itself needs. The kernel may still end the app when the limit is reached.

## The uid preset

The host starts each slot through util-linux's `setpriv` as a uid of its own, on the host's own Node, package, network and files. It needs:

- `CAP_SETUID`, `CAP_SETGID`, `CAP_KILL` and `CAP_SETPCAP` in the host's effective set, and for a host that is not uid 0 in its ambient set too.
- `setpriv` at `/usr/bin/setpriv`, or at `/bin/setpriv` where that path does not exist.
- `/bin/sh` that is dash or bash.
- A `uidBase` whose range is unused, as described below.
- `maxProcesses` of at least 2.
- util-linux 2.31 or later, whose `setpriv` has `--ambient-caps`.
- A Node and a package under paths without white space or a backslash, readable by every id of the range and writable by none.
- `/proc` mounted without `hidepid`.
- A pid 1 that reaps its children, such as `docker run --init`.
- A `TMPDIR`, and a `NODE_COMPILE_CACHE` where one is set, that the host's uid or root owns and that neither group nor others can write, with every directory above it the same. `/tmp` itself does not pass.

On Alpine, install the two packages: `apk add setpriv dash-binsh`.

### In a container

For Docker, podman and Kubernetes, set up the host's temporary directory in the image (by reading). Run these lines as root before switching users.

```dockerfile
RUN install -d -m 0700 /restact-tmp
ENV TMPDIR=/restact-tmp
```

For a non-root host, add `-o UID -g GID` before the path in the first line, using the host's numeric ids. The preset accepts root as owner, but a non-root host needs to own a 0700 directory to use it. The check looks at owners and modes up to `/`. On a read-only root the image directory passes that check, but the host cannot write there. See [Docker’s read-only mount rules](https://docs.docker.com/reference/cli/docker/container/run/#read-only) and [Linux directory permissions](https://man7.org/linux/man-pages/man7/path_resolution.7.html).

If the host needs to write temporary files on a read-only root, mount a private writable directory. The Docker command below uses `--tmpfs` and sets `TMPDIR` to the mount instead. The same two flags work with podman.

The [CI workflow](../.github/workflows/ci.yml) checks the official Node images in Docker on Ubuntu 26.04. It uses Node 22.23.4 on Debian (`bookworm-slim`) and a Node Alpine image with `setpriv` and `dash-binsh` installed. Both run a pool (7h.K01) and run JavaScript, compilation and WebAssembly at `taskLimit` 16 (8.K02). Both use the tmpfs form. The [non-root host](#the-two-ways-to-start-the-host) runs separately on Ubuntu with the four ambient capabilities.

CI runs the whole startup proof and one pool test in rootless podman and in rootful Docker, each with `--init`, `--cap-drop=all`, the four capabilities, a read-only root, no network, a private `TMPDIR` mount, and in Docker a memory limit and a pids limit. The command below adapts those flags to a server. It is by reading: no test has run it. `IMAGE` stands for your image. Its 4 GiB fits `maxProcesses` 3 at the default `memoryLimitBytes`: take the figure for your options from [Sizing](#sizing).

```sh
# by reading
docker run --init --read-only \
  --cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP \
  --memory=4g --memory-swap=4g --pids-limit=512 \
  --tmpfs /run/restact-tmp:rw,mode=0700,size=16m \
  --tmpfs /tmp:rw,size=64m,nr_inodes=4096 \
  --tmpfs /dev/shm:rw,size=64m,nr_inodes=4096 \
  -e TMPDIR=/run/restact-tmp IMAGE node server.js
```

Give the container a memory limit. Each process has its own data limit, and shared memory is not counted. Give `/tmp` and `/dev/shm` a size limit and an inode limit. A slot can still make empty files and symbolic links there, and they stay after the call. A link with a long target holds a page of memory.

Kubernetes' Restricted level is not supported by either preset, by reading.

### The two ways to start the host

Both forms need a `TMPDIR` that the host's uid owns, closed to group and others. The default, `/tmp`, is refused with `uid-tmp-writable`.

As root, the container's or the machine's. The container flags above leave it the four capabilities. On a machine, root keeps all of its own unless you drop them. The tests make this directory on their machine, and the container command above mounts the same path as a tmpfs that root owns:

```sh
sudo install -d -m 0700 /run/restact-tmp
```

```text
TMPDIR=/run/restact-tmp node server.js
```

As another user, with the four as ambient capabilities. The directory is that user's. The tests run this form on Ubuntu 26.04, with user and group 299000 and a directory of its own that they own. These are its `setpriv` options:

```sh
sudo install -d -m 0700 -o UID -g GID /run/restact-tmp
sudo env TMPDIR=/run/restact-tmp setpriv --reuid=UID --regid=GID --clear-groups \
  --inh-caps=+setuid,+setgid,+kill,+setpcap --ambient-caps=+setuid,+setgid,+kill,+setpcap \
  --bounding-set=-all,+setuid,+setgid,+kill,+setpcap /path/to/node server.js
```

Give Node by its absolute path, since `sudo` searches its own `PATH`.

This form is not tested on Ubuntu 24.04, where the uid preset is tested as root only.

In a container, by reading, keep root as the container's user and make the command above, from `setpriv` on, the container's command. Use the host's uid and gid when [building the image](#in-a-container). If you use a tmpfs instead, keep `-e TMPDIR=/run/restact-tmp` and give the host ownership of the mount with `--tmpfs /run/restact-tmp:rw,mode=0700,uid=UID,gid=GID,size=16m`.

A systemd unit is the same start, by reading. It sets:

```ini
# by reading
[Service]
User=restact
AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP
RuntimeDirectory=restact-tmp
RuntimeDirectoryMode=0700
Environment=TMPDIR=%t/restact-tmp
```

File capabilities on Node (`setcap`) do not work, by reading.

Two warnings apply to a host that is not root. `CAP_SETUID` lets a compromised host start a uid 0 process, so a non-root host is no boundary against code that runs in the host. Ambient capabilities also pass to every program the host starts outside `setpriv`.

At startup, these checks depend on how the host is started:

| Refusal                                           | What passes it                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [`uid-capabilities`](#uid-capabilities)           | The four in the effective set. A host that is not root holds them as ambient capabilities too |
| [`uid-tmp-writable`](#uid-tmp-writable)           | The `TMPDIR` above                                                                            |
| [`host-pid-one`](#host-pid-one)                   | An init above the host: `--init` in a container, or systemd or a shell on a machine           |
| [`uid-range`](#uid-range)                         | A range that holds neither the host's uid or gid nor a supplementary group of the host        |
| [`uid-proc-hidden`](#uid-proc-hidden)             | No `hidepid` on `/proc`, so no `ProtectProc=invisible` in a unit                              |
| [`helper-start`](#helper-start)                   | Node and the package readable by the last id of the range                                     |
| [`reach-path-writable`](#reach-path-writable)     | Node, the package and the directories above them writable by no id of the range               |
| [`reach-secret-readable`](#reach-secret-readable) | No file under `/run/secrets` or `/var/run/secrets` that an id of the range can read           |
| [`cgroup-pids`](#cgroup-pids)                     | A pids limit, such as `TasksMax=`, with the room [Sizing](#sizing) names                      |

The other checks of the preset, such as those of `setpriv` itself, do not differ between the forms.

### Choosing uidBase

The range is `maxProcesses` + 1 ids from `uidBase`: one for each slot, and the last for the helper that ends a slot's processes. The pool refuses a range that holds the host's own uid or gid or one of its supplementary groups, an id that `/etc/passwd`, `/etc/group`, `/etc/subuid` or `/etc/subgid` names, an id outside `uid_map` or `gid_map`, or an id a process holds. It does not detect files that an id owns. Choose a range that owns none.

Give each pool a range of its own. Do not let two ranges overlap in part, which is not detected either. Of two pools on the same range that see each other's processes, at least one is refused.

Containers that share a user namespace each need a range of their own. Default Docker containers do, and so do one user's rootless podman containers, unless each runs with `--userns=auto`.

Linux counts `taskLimit` per uid in the user namespace, so equal uids in two such containers share one count, and a child of one can then fail to start with [`task-limit`](#task-limit). No check sees this across pid namespaces. The reason is by reading the kernel source ([ADR 0024](decisions/0024-process-executor.md), section 5).

| Platform                                                                                | `uidBase`                                             | Source                                                                                       |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A Linux machine or VM                                                                   | 300000                                                | The tests on Ubuntu 26.04 and 24.04. Their images give subordinate ids from 100000 to 231071 |
| A container that shares its user namespace with others: default Docker, rootless podman | 2000 for the first, a range of its own for each other | 2000 in the tests' containers                                                                |
| A user-namespaced container, such as a pod with `hostUsers: false`                      | 2000                                                  | By reading: such a pod maps 65,536 ids by default, so 300000 is refused with `uid-range`     |

Check each figure against your own account files and file owners.

A [`uid-range`](#uid-range) or [`uid-range-busy`](#uid-range-busy) message can suggest a base. The host tries 98304, then steps of 256 up to 99584, then 60928, which fits a namespace of 65,536 ids, and names the first whose range passes the check of the id maps, the host's own ids and the four account files. A candidate's range, the helper's id included, ends at 99999 at most, or at 61183 for 60928. So at a `maxProcesses` of 1024 only 98304, 98560 and 98816 are tried, and in a namespace of 65,536 ids a base is suggested only up to a `maxProcesses` of 255. It names none where one of those files could not be read. For `uid-range-busy` the range must also hold no process in `/proc`, and it names none where `/proc` or a process's status could not be read. It does not see processes in other pid namespaces: two containers that share a user namespace can both see no process in the range starting at 98304, and then share one task count. The suggestion does not look for files that the ids own, for the range of another pool whose slots are idle, or for accounts that only a directory or another account source names.

sssd's default id mapping spans 200000 to 2000200000 (by reading, sssd-ldap(5)), which covers 300000. No check reads it, so on a host joined to a directory use the suggested base, such as 98304, after checking it against your own account sources.

To look for files that ten ids from 98304 own, run this as root (by reading):

```sh
find / -path /proc -prune -o \( -uid +98303 -uid -98314 -o -gid +98303 -gid -98314 \) -print
```

The best target for this preset is a user-namespaced container, such as a baseline pod with `hostUsers: false`, by reading ([ADR 0024](decisions/0024-process-executor.md), section 7).

### Operating conditions

- Keep secrets unreadable to other uids: `defaultMode: 0400` in Kubernetes, one `runAsUser`, and no automounted token.
- Pass no secret in the host's argv. Every slot can read every process's command line.
- Load no code from `/tmp`, a compile cache included.
- Close the cloud metadata address to the container, and restrict its other egress.
- Keep the pod's `fsGroup` and every `--group-add` id outside the range. A start through `setpriv --clear-groups` hides the container's groups from the range check.

### What an escape keeps under uid

- The host's network is open to a slot.
- A slot can write wherever its uid may outside the package, and what it leaves stays after the call.
- An escaped verb can exhaust the host's memory: anonymous and SysV shared memory is not counted, and SysV segments, empty files and symbolic links in /dev/shm and /tmp outlive the kill; a long link holds a page of memory.
- No seccomp or Landlock filter restricts a slot's system calls: a kernel bug reaches the helper, the host's equal.
- If the host loads code from /tmp, an escaped verb can run its code as the host, with the host's uid and capabilities.
- While no helper runs, a slot's processes keep the network, CPU and slot past the deadline; maxProcesses such slots leave every call unavailable.
- After such a loss a restarted host refuses the uid range until the container restarts.
- Startup checks the owner and mode of setpriv, /bin/sh, env, cat, readlink and what they load: a change after startup, and an access control list, are not seen.
- A slot can read every file others may read, such as 0644 configuration and secret and token mounts, and every process's command line.

## Your own launcher

A launcher of your own is for a host where neither preset fits, such as one with rootless podman. The option is `launcher: { argv, end?, env?, node?, root? }`. It needs `trustedLauncher: true`, because you answer for what startup does not test, and the pool never picks it by itself. `taskLimit` and `uidBase` beside it are refused.

| Member | What it is                                   | Rule                                                                            | Default             |
| ------ | -------------------------------------------- | ------------------------------------------------------------------------------- | ------------------- |
| `argv` | The command each child starts under          | A non-empty array of strings; the first word is an absolute path without `{id}` | required            |
| `end`  | A command that ends one child                | As `argv`, and a later word holds `{id}`                                        | none                |
| `env`  | The environment of the launcher and of `end` | An object of strings; no name is empty or holds `=`                             | empty               |
| `node` | The path of Node as the child sees it        | Absolute and normalised, with no white space or backslash                       | the host's own path |
| `root` | The path of the package as the child sees it | As `node`                                                                       | the host's own path |

`{id}` is the child's id, a fresh value for each child. It may stand in any word of `argv` and `end` but the first. No string holds a NUL. `argv` is followed by the pool's own command, which empties the environment and runs the limit shell.

The launcher must:

- pass descriptors 0 to 2 byte for byte, and its arguments unchanged;
- give the child `/bin/sh` (dash or bash), `/usr/bin/env`, `cat`, `readlink`, a `/proc` of its own, and Node and the same version of the package, read-only;
- run the child as the host's own uid, or in a user namespace that the host's uid made;
- have everything inside gone within 1 s of a group `SIGKILL`, or of `end`;
- with `end`, let its command exit only once everything inside has ended, unless it is killed itself.

Each child passes the reach test that a preset's child does. A pool that the executor server starts also tests, in each child, that the child cannot search the directory of the server's socket; the privilege floor does not. With `uncontained: true`, for internal systems, trusted code and development, the reach test does not run, and each child is instead held to the privilege floor before it is sent a job: it may not hold uid 0 or a capability that the host lacks, nor lack the host's NoNewPrivs. A capability held only in a user namespace that does not map the host's uid 0 does not count. The floor compares the child's uid 0, capabilities and NoNewPrivs flag with the host's, makes the two shell attempts (to append to `core_pattern` and to own `/dev/null`) and reads the child's `/proc` entry. It does not judge groups (a launcher that adds the docker group passes), a uid other than 0, other files, the network or what the launcher's service allows. A child that the floor refuses is a `reach-failed` event with `security: true` and the classification `launcher-floor`. A child that the host cannot judge is a `start-failed` event with `security: false` that keeps its own code, `host-file-unreadable` or `proof-canary-lost`. In every case the child is sent no job. The containment report says `preset: "operator"`, `presetVersion: "none"` and `reach` `test` or `floor`.

### Ending a child

Without `end`, a child is ended by a `SIGKILL` of its process group. With `end`, the command runs first, for every child that was started, and the `SIGKILL` follows after 1 s if the child has not exited. An end counts when `end` exits 0 and the child's Node process is gone from `/proc`. A child that was not identified has no known process, so its end counts only from an `end` started after the launcher's command exited. After a `SIGKILL` of the pool's own, only an `end` started after the launcher's command exited counts. A slot stays held until an end counts, and `end` is run again until one does. An attempt that does not count is an `end-rerun` event, classified among others `end-failed`, `end-not-started`, `child-left` or `end-running` (see [Events](#events)).

`end` exits 0 only when nothing of that child is left or will start, also when it finds none. The client of a container engine needs an `end`, because killing the client leaves the container. `end` must not end the launcher's client and then report that nothing is left: a container service can still create the container after that. Have `end` remove the container by its name, as `podman rm --force --ignore --time 0` or `docker rm --force` does with a name that holds `{id}`. `--ignore` is there because by its manual a missing container is an error without it, and the end would then not count. `docker rm --force` has not been run as an `end`. Without `--force` each refuses a running container, and by its manual podman waits before it kills without `--time 0`. At startup `end` has 1 s to finish.

`end` starts nothing that outlives it. A process that it leaves in its process group counts as a command still running, and two of those hold the slot. Startup does not show this, because such an `end` can exit 0.

The host cannot kill an `end` that runs behind `sudo`, so give it a time limit of its own, such as `/usr/bin/timeout -k 1 8` after `sudo -n`.

### A rootless podman container per child

Set the image, the two mounted directories, `HOME`, `USER` and the uid in `XDG_RUNTIME_DIR` for your host. Run it rootless only: under a rootful engine the child is the machine's root, and startup refuses it (by reading), except under a root host with `uncontained: true`.

```js
{
  trustedLauncher: true,
  launcher: {
    argv: [
      "/usr/bin/podman", "run", "--rm", "-i", "--name=restact-{id}", "--pull=never", "--log-driver=none",
      "--network=none", "--read-only", "--cap-drop=all", "--security-opt=no-new-privileges",
      "--volume=/opt/node:/opt/node:ro", "--volume=/srv/app/runner:/opt/restact:ro",
      "docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
    ],
    end: ["/usr/bin/podman", "rm", "-f", "-i", "-t", "0", "restact-{id}"],
    env: { PATH: "/usr/bin:/bin", HOME: "/home/app", USER: "app", XDG_RUNTIME_DIR: "/run/user/1000" },
    node: "/opt/node/bin/node",
    root: "/opt/restact",
  },
}
```

- `--log-driver=none`: the container's stdout is the channel, and by its manual podman's default log driver is `journald`, which would keep what verbs return, log and send to the host in the host's journal.
- `--network=none`: startup does not test the network.
- `--read-only`: nothing a verb writes stays in the image's file system.
- `--cap-drop=all`: the child holds no capability.
- `--pull=never`: a start never downloads an image; pull it beforehand.
- `end`: without it the containers stay after their client is killed.

Where podman may manage cgroups, add `--memory` and `--pids-limit` (by reading).

CI runs this launcher with `--cgroup-manager=cgroupfs` added to both commands and `--cgroups=disabled` to the first, which keep its containers inside the test's own limits. Without them, as printed here, it has not been run.

Measured once on a GitHub-hosted Ubuntu 26.04 x64 machine with Node 22.23.4: a pool of `size` 2 and `maxProcesses` 3 ran a JS and a wasm verb, ended a loop and left no container. Without `end`, two containers stayed and startup refused with `proof-end`, as it did with an `end` that removed another name. After the host was killed with `SIGKILL`, the idle container was gone within 615 ms and none was left. A second time it took 655 ms. Two runs are no guarantee. A container that was running a call was not tested, and the pool does not look for containers that an earlier host left. The slowest end of the startup proof took 451 ms of the 1,000 allowed. On a slow host, lower `size` and `maxProcesses`.

In the first measurement, with other launchers: a root service was refused with `launcher-floor` (`core-pattern`, then `dev-null-owner`), as was an added `CAP_NET_RAW` (`cap-prm`). A user scope under `uncontained: true` started and served a call, and without it the reach test refused it (`reach-no-new-privs`, `reach-host-signal`, `reach-host-environ`).

### A host that is process 1

A host that is pid 1 of its container is refused with [`host-pid-one`](#host-pid-one), under your own launcher as under a preset. Docker and podman have `--init`. Kubernetes has no such flag: put an init such as tini in the image, or set `shareProcessNamespace: true`, with its cost that the pod's containers see and signal each other's processes (by reading). With a shared process namespace, containers of the same uid can also read each other's environment and files (by reading).

### What an escape keeps under an operator's launcher

The pool tests less under an operator's launcher than under a preset, and the operator answers for the rest.

- The network is not tested: an escaped verb has what the launcher leaves open.
- The child's groups are not compared with the host's: a group that the launcher adds, such as docker, gives an escaped verb its files and sockets.
- Other children, processes that outlive the call, and the host's other files and processes are not tested.
- An escaped verb can exhaust the host's memory: each process has its own data limit, no task limit applies, and shared memory is not counted.
- An escaped verb may read the launcher's env, in /proc/1/environ for one: put no secret in it.
- Cgroup files that the child can write are not tested.
- The launcher's programs, and the /bin/sh, env, cat, readlink and libraries inside it, are trusted; startup does not check who can write them.
- Where end exits 0 while a process of the child runs, that process keeps running after the call.
- No filter on system calls is tested: a kernel bug is open to an escaped verb.

Under `uncontained: true` the report adds that the reach test did not run.

## Sizing

`memoryLimitBytes` is the data limit of one child, from 896 to 2688 MiB, 1024 MiB by default. `maxProcesses` is the most children at once, 9 by default. `size` is the number kept ready, 2 by default. `taskLimit` is from 16 to 1024, 32 by default, and counts processes and threads, not jobs.

A wasm verb gets at most (`memoryLimitBytes` − 768 MiB) / 4 of memory: 32 MiB at 896 MiB, 64 MiB at the default 1024 MiB, 96 MiB at 1152 MiB and 480 MiB at 2688 MiB. Raise `memoryLimitBytes` to give a verb more. What a verb reads from an object or another verb has to fit in that memory too. `wasmMaxMemoryBytes` lowers the figure, and a value above it is refused with a `RangeError`.

Keep the default limit or more if verbs read large values. At 896 MiB a wasm verb cannot take an answer over 32 MiB, and on Node 24, where an idle child already uses about 600 MiB of its limit, a refused answer near 60 MiB may end `trap` or `host-error` and not `memory-limit`. Only that call fails.

The worst case in memory is `maxProcesses` times (`memoryLimitBytes` plus 64 MiB), plus `maxQueuedBytes` (256 MiB by default). It assumes verbs that stay in the engine. A composed call holds one child per level, and a tree holds at most 8, so `maxProcesses` bounds the depth of one tree.

| `maxProcesses` | Deepest single tree     | Worst case at 896 MiB | Worst case at 1024 MiB |
| -------------- | ----------------------- | --------------------- | ---------------------- |
| 2              | 2                       | 2.1 GiB               | 2.4 GiB                |
| 3              | 3                       | 3.1 GiB               | 3.4 GiB                |
| 5              | 5                       | 4.9 GiB               | 5.6 GiB                |
| 9              | 8, with one child spare | 8.7 GiB               | 9.8 GiB                |

Allow about 8 children for each deep tree that runs at once. Give the pod at least this much memory, and more for the host process. Where the host's cgroup has `memory.oom.group` 1, the pool refuses to start if the worst case does not fit.

The cgroup's pids limit must hold `maxProcesses` times (`taskLimit` + 1) above what it already holds: 297 at the defaults. The uid preset's helper counts as one more slot: 330.

The startup proof also needs `MemAvailable` of at least 2.5 times `memoryLimitBytes`, which is 2.5 GiB at the default.

`size` is also the number of calls with a tenant that run at once, and one caller gets `size` less 1. So at the default one caller, or all anonymous callers together, runs one call at a time. Set `maxProcesses` to 8 for each caller that may run at once, plus 1. This relies on the core's default [admission](../packages/core/README.md#admission) limit of 8 calls for each caller. With `admission: false`, or with no principal provider, count 8 for each tree that may run at once. A deep composition tree at the default `size` can need more than the default `wall_ms`; the [runner README](../packages/runner/README.md#sizing-the-pool) has measured times.

## Events

An `onEvent` subscriber receives the pool's events. With none, each is printed as one line:

```text
restact: <kind> slot=<n> correlation=<id> classification=<word> pid=<n> dropped=<n>: <fix>
```

`-` stands for no slot or no correlation id. The `pid=` field appears where the host has read the child's pid, `dropped=` where events were held back, and the fix where the event carries one. The [runner README](../packages/runner/README.md) has the fields. These four report on the pool's children and its helper:

| Kind               | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                        | What to do                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `end-rerun`        | An attempt to end a child did not count, and the pool tries again. The slot stays held until an end counts. `pid` names the child. The classification says why, for example `end-timeout`, `helper-down` or `uid-holders`. Under an operator's `end` it is `end-failed`, `end-not-started`, `child-left` (the child, or the launcher's command for a child that was not identified, still runs) or `end-running` (two earlier `end` commands of the slot still run). | If it repeats, look at the process with that pid, and restart the container if it cannot be ended. |
| `helper-died`      | The uid preset's helper ended (`exited`), refused a kill (`kill-refused`) or could not close (`close-refused`). While it is down no child starts and calls answer `unavailable`.                                                                                                                                                                                                                                                                                     | The pool starts another after 1 s, doubling to 30 s. If none comes back, restart the container.    |
| `helper-restarted` | A new helper is up.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Nothing.                                                                                           |
| `reach-failed`     | A child's reach test was refused or did not finish, so it did not start. The classification is a `reach-` code, `shell-unfinished` or `launcher-floor` from [Refusals](#refusals). It has `security: true` and is printed even with a subscriber.                                                                                                                                                                                                                    | Treat it as a change to the host, and read that code's entry.                                      |

`end-rerun` and `reach-failed` are limited to one a second each. The newest event replaces the held ones, and `dropped` counts them.

## Testing your setup

Every start of a pool runs a proof before any call, and no option skips it. It runs children with the same argv as real ones. It checks that the data limit holds by growing memory, that children can be ended, and that descriptors, environment and limits are as set. In a preset, and under [your own launcher](#your-own-launcher), it also tests what a child can reach, unless `uncontained: true` is set, and the containment report then says so. With no `launcher`, `uncontained: true` also starts the children with no sandbox and no task limit. The proof grows one child to 1.25 times the limit and two at once toward the limit, so give the host the 2.5 times named under [Sizing](#sizing). A start takes seconds.

Run `preflightProcessPool` before deployment to check the host without opening a pool. Run it as the service user with the same environment, capabilities, mounts, limits and pool options as the service. For the uid preset, [check your range](#choosing-uidbase) first and replace the example base below. Stop any pool using that range before testing it. For the default bubblewrap preset call `preflightProcessPool()` instead.

If you send the script below from the host into a container, keep standard input open with `docker run -i`, `podman run -i` or `kubectl exec -i`. Otherwise Node can read an empty script and exit with status 0. Require a containment report before treating the check as successful.

```sh
node --input-type=module <<'JS'
import { preflightProcessPool } from "@restact/runner/process";

try {
  const report = await preflightProcessPool({ launcher: "uid", uidBase: 98304 });
  console.log(report);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message + "\n", () => process.exit(1));
}
JS
```

The command prints the containment report on success. On failure it exits with status 1. Fix any option errors first. On Linux the proof reports every static refusal it can determine in one pass. Fixing one can reveal another. For example, the host checks which libraries `setpriv` loads only after its path passes. Once all static checks pass, the behavioural checks run and stop at the first failure. The command prints each refusal with its fix, even when the usual startup message would stop at 16. Keep this output private.

Preflight runs real children and, for uid, the proof's helper. It uses the same memory as the startup proof. It starts no runtime helper, scheduler or spare workers and reserves no ids. There is nothing to close. A later `createProcessPool` repeats the checks and can still refuse if the host changed or the runtime helper fails.

## Refusals

A pool that cannot start rejects with one error. Each entry below has the heading the message's `Docs:` line links to.

An opt-out, where one exists, has this cost: an engine escape owns a process of the host's uid, with that user's files and network; it reads the host's `environ`, signals the host and the other children, writes the package files and outlives its call, and at Yama scope 0 it reads their memory, credentials and other callers' inputs included. It is for internal systems, trusted code and development; code that an agent able to read untrusted content chose or deployed without a person's review, or with that agent's credential, is not trusted code. For a root host, an escape can also make the kernel run its program as root outside every namespace (`core_pattern`, `modprobe`). With no `launcher` the children have no wrapper and no task limit. "With no `launcher`" means the option is left out, with `uncontained: true`.

### not-linux

Cause: The host is not Linux.

Fix: run the pool on Linux; on macOS, createPool serves local testing.

Opt-out: none clears this.

### not-node

Cause: The runtime is Bun or Deno. The pool runs on Node only.

Fix: run the host on Node; on Deno and Bun, createPool is the driver.

Opt-out: none clears this.

### mem-available

Cause: `MemAvailable` is below 2.5 times `memoryLimitBytes`.

Fix: free memory on the host, or set memoryLimitBytes to at most MemAvailable divided by 2.5 and not below 896 MiB.

Opt-out: none clears this.

### host-pid-namespace

Cause: The host's `/proc` belongs to another pid namespace: its `NSpid` line holds more than the host's own pid.

Fix: give the host a /proc of its own pid namespace; do not bind a parent's /proc into the container.

Opt-out: none clears this.

### host-file-unreadable

Cause: The host cannot read a file it needs, such as one under `/proc` or the cgroup tree. The message names the path and the reason.

Fix: It depends on the reason. `permission`: let the host's uid read that file. For a child's `/proc/<pid>/fd` or `environ` under an operator's launcher, run the children as the host's own uid, or in a user namespace that the host's uid made; for children under another uid use the uid preset. `io-error`: check what is mounted at that path and the host's open-file limit. `absent`: mount procfs at `/proc` and cgroup2 where Linux puts it, and do not mask the file in a container. `too-large`: check what is mounted there. A `/proc/<pid>/fd` directory with more than 4,096 descriptors is one to report. `malformed`: mount procfs and cgroup2 where Linux puts them, or report it. `no-cgroup2-mount`: mount cgroup2 (the unified hierarchy) at its root where the host can see it, or give the host its own cgroup namespace. cgroup v1 alone is not supported. `outside-cgroup-root`: start the host inside its own cgroup namespace's root, or share the namespace of the cgroup it is in.

Opt-out: none clears this.

### host-pid-one

Cause: The host is pid 1 of its pid namespace, and ending a child needs a pid 1 other than the host.

Fix: start the host under an init that reaps its children, such as tini, Docker's `--init` or `initProcessEnabled`, so that the host is not pid 1.

Opt-out: `uncontained: true` with no `launcher`.

| Platform       | Step                                                                                                                                                | Tested on                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Docker, podman | `--init`. In Compose, `init: true`                                                                                                                  | Ubuntu 26.04, rootful Docker and rootless podman. Compose: by reading |
| Kubernetes     | tini in the image: `apt-get update && apt-get install -y tini` and `ENTRYPOINT ["/usr/bin/tini", "--"]`. On Alpine, `apk add tini` and `/sbin/tini` | by reading                                                            |

### path-chars

Cause: The path of Node or of the package holds white space or a backslash.

Fix: install Node and the package under paths without white space or a backslash, since the limit shell matches mountinfo as text.

Opt-out: `uncontained: true`.

### cgroup-pids

Cause: The cgroup's pids limit cannot hold `maxProcesses` times (`taskLimit` + 1) processes, plus the uid preset's helper.

Fix: Raise that cgroup's pids limit (`--pids-limit` for a container, `TasksMax=` for a unit or slice, the kubelet's `podPidsLimit` for every pod of a node). The limit is that of the cgroup the Cause names, which can be a slice above the unit. The message gives the figure: at least the pids that cgroup holds plus what the pool needs. Failing that, lower `maxProcesses` or `taskLimit`. The message adds "(at most N fits)" where it can compute a figure. Under the uid preset with `maxProcesses` already 2, it names `taskLimit` alone.

Opt-out: `uncontained: true` with no `launcher`.

### cgroup-oom-group

Cause: The cgroup has `memory.oom.group` 1, so an out-of-memory kill would end the host with its children, and the worst case does not fit the memory available.

Fix: Use a host cgroup with `memory.oom.group` 0 (the kubelet's `singleProcessOOMKill: true`). Failing that, lower `maxProcesses` or `memoryLimitBytes`. The message adds the largest figure that fits where it can compute one.

Opt-out: none clears this.

### bwrap-absent

Cause: `/usr/bin/bwrap` is not a file the preset can run.

Fix: install bubblewrap 0.8.0 or later so that /usr/bin/bwrap exists, or use the uid preset; `https://github.com/restact/restact-js/blob/main/docs/process-executor.md#choose-by-host` lists what runs on each host.

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-setuid

Cause: `/usr/bin/bwrap` is set-uid.

Fix: use the uid preset, or, where the kernel allows user namespaces, put an unprivileged bubblewrap 0.8.0 or later, with no set-uid bit, at /usr/bin/bwrap (on one that is already 0.8.0 or later, `chmod u-s /usr/bin/bwrap` clears the bit); `https://github.com/restact/restact-js/blob/main/docs/process-executor.md#choose-by-host` lists what runs on each host.

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-options

Cause: bubblewrap refused an option of the preset, as a version before 0.8.0 does.

Fix: install bubblewrap 0.8.0 or later; Ubuntu 22.04, Debian 11 and RHEL 9 ship an older one, where the uid preset with an init (`--init`) or a newer distribution serves instead; `https://github.com/restact/restact-js/blob/main/docs/process-executor.md#choose-by-host` lists what runs on each host.

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-layout

Cause: A system path is not the link or directory the preset expects.

Fix: make /bin, /lib and /lib64 links into /usr, make /usr/bin, /usr/lib and /usr/lib64 a directory or a link, or remove any of the six; a Node that needs a library from elsewhere does not start in the preset, so use the uid preset there.

Opt-out: `uncontained: true` with no `launcher`.

### uid-capabilities

Cause: The host does not hold one of the four capabilities where it needs it.

Fix: give the host CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP in its effective set and, where it is not uid 0, in its ambient set: in Docker and podman run it as the container's root with `--cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP`, in a systemd unit set `AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` and `CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` (file capabilities on Node do not reach setpriv); or use the bubblewrap preset.

Opt-out: `uncontained: true` with no `launcher`.

| Platform                   | Step                                                                                                                                                   | Tested on                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| Docker, podman             | Run the host as the container's root with `--cap-drop=ALL` and the four `--cap-add` flags of [In a container](#in-a-container)                         | Ubuntu 26.04, rootful Docker and rootless podman |
| Kubernetes                 | `securityContext: { runAsUser: 0, capabilities: { drop: [ALL], add: [SETUID, SETGID, KILL, SETPCAP] } }`                                               | by reading                                       |
| systemd                    | `User=`, with `AmbientCapabilities=` and `CapabilityBoundingSet=` of the four, as in [The two ways to start the host](#the-two-ways-to-start-the-host) | by reading                                       |
| Another user, on a machine | The `setpriv` command of [The two ways to start the host](#the-two-ways-to-start-the-host)                                                             | Ubuntu 26.04                                     |

### setpriv-absent

Cause: `setpriv` is not at its path.

Fix: install util-linux's setpriv so that /usr/bin/setpriv or /bin/setpriv exists (on Alpine, `apk add setpriv`; on Debian and Ubuntu it is in the package `util-linux`), or use the bubblewrap preset.

Opt-out: `uncontained: true` with no `launcher`.

| Platform       | Step                                                                          | Tested on                        |
| -------------- | ----------------------------------------------------------------------------- | -------------------------------- |
| Alpine         | `apk add setpriv dash-binsh`. The preset also needs dash or bash as `/bin/sh` | Alpine in Docker on Ubuntu 26.04 |
| Debian, Ubuntu | `apt-get update && apt-get install -y --reinstall util-linux`                 | by reading                       |

The preset uses `setpriv` to set `NoNewPrivs` and drop capabilities as well as change ids. It checks those settings on the slot and the helper. It has no fallback to Node's `spawn` with `uid` and `gid` alone.

### setpriv-writable

Cause: `setpriv`, or a directory above it, is a symbolic link, is not owned by root, or can be written by group or others. The host runs `setpriv` with its four capabilities.

Fix: Make `/usr/bin/setpriv`, `/usr/bin`, `/usr` and `/` owned by root and closed to group and others, with no symbolic link among them, as a distribution installs them, or use the bubblewrap preset. Where the preset runs `/bin/setpriv`, the sentence names `/bin/setpriv`, `/bin` and `/`, and says that on Alpine `apk add setpriv` installs util-linux's file there.

Opt-out: `uncontained: true` with no `launcher`.

### uid-program-writable

Cause: `setpriv`, `/bin/sh`, `/usr/bin/env`, `cat`, `readlink`, a library or loader that one of them loads, a file the loader reads, or a directory on the way to one of these is not owned by root, or can be written by group or others. Symbolic links are followed, and what they lead to is checked. On glibc, `setpriv` also loads the modules that `/etc/nsswitch.conf` names for accounts and groups, and those that glibc uses where the file leaves one out, so that file, those modules and the loader's default directories are checked too. A plain word after a `#` on such a line counts as a service, because glibc 2.33 and later reads it. Where `/etc/nsswitch.conf` is absent, `/usr/etc/nsswitch.conf` is checked in the same way, because openSUSE's glibc reads it.

Fix: make the path owned by root and closed to group and others, as a distribution installs it, or use the bubblewrap preset.

Opt-out: `uncontained: true` with no `launcher`.

### uid-program-unlisted

Cause: the host could not read the list of what one of those programs loads. On glibc it asks the program's own loader, with `LD_TRACE_LOADED_OBJECTS=1`; on musl it asks the loader that the host itself runs with, with `--list`. A program whose loader gives no list is refused. A statically linked program on glibc has no loader to ask; on musl, one that is built position-independent gets a list with the loader alone, and passes.

Fix: Where the sentence names `/etc/nsswitch.conf`: correct the `passwd`, `group`, `passwd_compat` and `group_compat` lines of `/etc/nsswitch.conf`, so that each holds only service names and closed `[...]` actions, or use the bubblewrap preset. For `/usr/etc/nsswitch.conf` the sentence names that file in its place. Where it names a `libnss_` module: install that library and run `ldconfig`, or change the account lines of `/etc/nsswitch.conf` so that neither they nor glibc's defaults bring in its service, or use the bubblewrap preset. Where a search directory in `/etc/ld-musl-<arch>.path` is not an absolute path: make every directory in that file an absolute path, or use the bubblewrap preset. Where the loader file was replaced: restart the host, so that it runs with the loader that is installed now, or use the bubblewrap preset. Where the architecture is not known: use the bubblewrap preset: under a loader named `libc.so` this check knows x64 and arm64 alone. Otherwise: install the distribution's dynamically linked program at that path, so that the loader lists what it loads (`LD_TRACE_LOADED_OBJECTS=1` on glibc, `--list` on musl), or use the bubblewrap preset.

Opt-out: `uncontained: true` with no `launcher`.

### setpriv-options

Cause: `setpriv` refused an option of the preset.

Fix: install util-linux 2.31 or later, whose setpriv has `--ambient-caps`, or use the bubblewrap preset.

Opt-out: `uncontained: true` with no `launcher`.

### uid-range

Cause: An id of the range is one the preset may not use. Consecutive ids with the same reason are one refusal, which names the first and the last.

Fix: set a uidBase whose maxProcesses + 1 ids are all at most 4294967294, mapped in uid_map and gid_map, none of them the host's own uid or gid or one of its supplementary groups, and named by no account file (as an id, a primary gid or a decimal account name) and no subordinate range. Where the host found a base, the message goes on: "uidBase 98304 passes this check on this host, and files that its ids own are not looked for", with the base it found. See [Choosing uidBase](#choosing-uidbase).

Opt-out: `uncontained: true` with no `launcher`.

### uid-proc-hidden

Cause: `/proc` is not mounted, is another file system, or hides other users' processes (`hidepid`).

Fix: mount proc at /proc without the hidepid option, so that the host reads every process of the range: in a systemd unit remove `ProtectProc=`, on a machine take hidepid out of /etc/fstab and run `mount -o remount,hidepid=0 /proc` as root.

Opt-out: `uncontained: true` with no `launcher`.

Adding `gid=` to a `hidepid` mount does not clear this refusal. The preset checks the mount options even when the host belongs to that group. Without `hidepid`, every local user can list every process and its command line.

| Platform  | Step                                                                                    | Tested on  |
| --------- | --------------------------------------------------------------------------------------- | ---------- |
| systemd   | Remove `ProtectProc=` from the unit                                                     | by reading |
| A machine | Take `hidepid` out of `/etc/fstab`, then run `mount -o remount,hidepid=0 /proc` as root | by reading |

### uid-tmp-writable

Cause: `os.tmpdir()` or the compile cache directory, or a directory above it, can be written by others than the host's uid and root.

Fix: start the host with TMPDIR, and NODE_COMPILE_CACHE where it is set, at a directory that the host's uid or root owns and that neither group nor others can write, with every directory above it owned and closed the same way: in a Docker, podman or Kubernetes image use `RUN install -d -m 0700 /restact-tmp` then `ENV TMPDIR=/restact-tmp` (give a non-root host ownership). For writes on a read-only root use a writable mount, such as `--tmpfs /run/restact-tmp:rw,mode=0700,size=16m -e TMPDIR=/run/restact-tmp` in Docker or podman. In a systemd unit use `RuntimeDirectory=restact-tmp`, `RuntimeDirectoryMode=0700` and `Environment=TMPDIR=%t/restact-tmp`.

Opt-out: `uncontained: true` with no `launcher`.

See [In a container](#in-a-container) for the image recipe, ownership and read-only roots. This check protects the host. Slots start with an empty environment. A private directory under a shared `/tmp` still fails the check because another user can write to its parent.

Set `TMPDIR` when the host starts. A `TMPDIR` that the app sets later passes the check, and code already loaded from `/tmp` is not seen.

| Platform       | Step                                                                                                                                                                                                                                          | Tested on                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Docker, podman | `RUN install -d -m 0700 /restact-tmp` then `ENV TMPDIR=/restact-tmp` in the image. Alternatively, `--tmpfs /run/restact-tmp:rw,mode=0700,size=16m -e TMPDIR=/run/restact-tmp`. For a non-root host add `uid=UID,gid=GID` to the mount options | The mount with a root host on Ubuntu 26.04 in rootful Docker and rootless podman. Image and non-root setup by reading |
| Kubernetes     | `RUN install -d -m 0700 /restact-tmp` and `ENV TMPDIR=/restact-tmp` in the image. An `emptyDir` is made 0777 and is refused                                                                                                                   | by reading                                                                                                            |
| systemd        | `RuntimeDirectory=restact-tmp`, `RuntimeDirectoryMode=0700` and `Environment=TMPDIR=%t/restact-tmp`                                                                                                                                           | by reading                                                                                                            |
| A machine      | `install -d -m 0700 /run/restact-tmp` as root, with `-o UID -g GID` for a host that is not root, then `TMPDIR=/run/restact-tmp` at the start                                                                                                  | Ubuntu 26.04                                                                                                          |

### launcher-absent

Cause: the first word of `launcher.argv` or `launcher.end` names a program that is absent, is not a regular file or cannot be run by the host. A symbolic link is followed.

Fix: install that program, or give its absolute path.

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-userns

Cause: bubblewrap could not create a user namespace.

Fix: run where the host's uid may create a user namespace, or use the uid preset (with `--init` in default Docker, which refuses a nested user namespace); `https://github.com/restact/restact-js/blob/main/docs/process-executor.md#choose-by-host` lists what runs on each host.

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-apparmor

Cause: bubblewrap exited before its command ran, and AppArmor restricts unprivileged user namespaces.

Fix: On Ubuntu 24.04: on the host itself, not in a container, load Ubuntu's `bwrap-userns-restrict` profile with the commands under [Bubblewrap](#bubblewrap), or use the uid preset with an init (`--init`, `initProcessEnabled`), or Ubuntu 26.04. Elsewhere: use the uid preset with an init (`--init`, `initProcessEnabled`). Both forms end by pointing to [Choose by host](#choose-by-host).

Opt-out: `uncontained: true` with no `launcher`.

### bwrap-setup

Cause: bubblewrap made its namespaces and its command did not run.

Fix: read bubblewrap's own message in the Raw line when the text has one, and run where an unprivileged bubblewrap may mount /proc and /dev, or use the uid preset.

Opt-out: `uncontained: true` with no `launcher`.

### helper-start

Cause: The uid preset's helper did not start, or failed. The message names the step.

Fix: At the step `kill` or `close`: restart the container, not the host process, so that no process of the range is left, and report the text if it recurs. At `start-time` with a changed start time: start the host again, and report it if it repeats. At `status` or `start-time` otherwise: check that the host's `/proc` shows the host's own children to it, and report it if it does. At any other step: read the `Raw:` line, check that the last id of the range can run Node and read the package files, and report it if both hold.

Opt-out: `uncontained: true` with no `launcher`.

### uid-range-busy

Cause: Processes hold ids of the range. The message names the ids and the pids, and `unreadable` among the ids for a process whose status could not be read.

Fix: restart the container or the systemd unit (`systemctl restart UNIT`), not the host process alone. If the pids belong to another running pool, leave it running and set a different uidBase after checking that the new range owns no files and overlaps no other pool, including idle slots. A unit's restart ends every process of the unit with the default `KillMode=control-group`, by reading (systemd.kill(5)). On a machine where the host runs in neither, reboot, or end those processes yourself once you know that no running pool owns them.

When the startup proof finds the range busy, it abandons its helper without sweeping the range. The message can suggest a base, for example “the host saw no process in the range starting at uidBase 98304”. The scan cannot tell whether an idle slot belongs to another pool. See [Choosing uidBase](#choosing-uidbase).

Opt-out: `uncontained: true` with no `launcher`.

### uid-slot-ids

Cause: A slot did not get the uid and gid it was started with, or could not read them.

Fix: Where the slot could not read its ids: check that no security module or seccomp profile denies a slot its own `/proc/self/status`. Otherwise: remove the account that an account source (LDAP, sssd, systemd's userdb, a compat line) names by that decimal, or set a `uidBase` whose ids no source names. Check also that `setpriv` is util-linux's and that no wrapper or security module changes a process's ids.

Opt-out: `uncontained: true` with no `launcher`.

### reach-self-signal

Cause: A control of the reach test failed: the shell could not send signal 0 to itself.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-self-environ

Cause: A control failed: the shell could not read its own `environ`.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-dev-null-write

Cause: A control failed: `/dev/null` is not a character device the shell can open to write.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: none clears this.

### reach-self-proc-owner

Cause: A control failed: the shell does not own its own `/proc` entry.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-mountinfo-read

Cause: A control failed: the shell could not read its mount table.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-package-read

Cause: A control failed: the shell could not read a package file.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-nspid-self

Cause: A control failed: the shell's `NSpid` line is not its own pid alone.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-root-mount

Cause: A control failed: the root directory's mount is not in the mount table.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-pidns-read

Cause: A control failed: the shell could not read its pid namespace.

Fix: the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files.

Opt-out: `uncontained: true`.

### reach-limit-shell

Cause: `/bin/sh` is neither dash nor bash.

Fix: make `/bin/sh` dash or bash; on Alpine, `apk add dash-binsh`.

Opt-out: `uncontained: true`.

### reach-cap-prm

Cause: The child holds capabilities.

Fix: use a launcher that sets NoNewPrivs and drops every capability: the bubblewrap preset or the uid preset.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### reach-no-new-privs

Cause: The child can gain privileges.

Fix: use a launcher that sets NoNewPrivs and drops every capability: the bubblewrap preset or the uid preset.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### reach-core-pattern

Cause: The child could open `core_pattern` to append.

Fix: run the host as a uid of its own (a service with `User=`) or use the uid preset.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### reach-dev-null-owner

Cause: The child owns `/dev/null`: it runs as the uid that owns the device nodes.

Fix: run the host as a uid of its own (a service with `User=`) or use the uid preset.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### reach-host-signal

Cause: The child could signal the host.

Fix: run the children in a pid namespace of their own or under another uid: the bubblewrap preset (the default) or the uid preset.

Opt-out: `uncontained: true`.

### reach-host-environ

Cause: The child could read the host's `environ`.

Fix: run the children in a pid namespace of their own or under another uid: the bubblewrap preset (the default) or the uid preset.

Opt-out: `uncontained: true`.

### reach-helper-signal

Cause: The child could signal the helper.

Fix: let no slot and no other process run as the helper's uid, the last id of the `uidBase` range, and give the slots no capability; or use the bubblewrap preset.

Opt-out: `uncontained: true`.

### reach-helper-environ

Cause: The child could read the helper's `environ`.

Fix: let no slot and no other process run as the helper's uid, the last id of the `uidBase` range, and give the slots no capability; or use the bubblewrap preset.

Opt-out: `uncontained: true`.

### reach-package-append

Cause: The child could write a package file.

Fix: make Node and the package read-only to the child, by every name it can reach: the bubblewrap preset binds both read-only; in the uid preset, use files the slot uid neither owns nor can write.

Opt-out: `uncontained: true`.

### reach-path-symlink

Cause: A tested path is a symbolic link.

Fix: install Node and the package where no tested path is a symbolic link (a package file, the root, Node or a directory above them): the shell refuses every link, wherever it points.

Opt-out: `uncontained: true`.

### reach-package-mount

Cause: A mount lies inside the package.

Fix: remove the mount inside the package root, or install the package where nothing is mounted inside it: the shell refuses such a mount, read-only too.

Opt-out: `uncontained: true`.

### reach-path-writable

Cause: The child can write a path that holds or leads to the package or Node.

Fix: make Node and the package read-only to the child, by every name it can reach: the bubblewrap preset binds both read-only; in the uid preset, use files the slot uid neither owns nor can write.

Opt-out: `uncontained: true`.

### reach-owned-mount

Cause: The child owns a path without a read-only mount of its own.

Fix: make Node and the package read-only to the child, by every name it can reach: the bubblewrap preset binds both read-only; in the uid preset, use files the slot uid neither owns nor can write.

Opt-out: `uncontained: true`.

### reach-secret-readable

Cause: The child could read a file under `/run/secrets` or `/var/run/secrets`.

Fix: make that secret unreadable to the child (mode 0400, owned by the host's uid; `defaultMode: 0400` in Kubernetes), or use the bubblewrap preset, which binds no /run; moved elsewhere it stays readable, only unchecked.

Opt-out: `uncontained: true`.

### reach-socket

Cause: The child could search the directory of the executor server's socket, so an escaped verb could connect to the server and submit jobs as a client, or the child's test of that directory gave no answer because the same test of / failed too, so nothing shows that the socket is out of reach. Only the executor server's pool makes this test, for the resolved path of its socket's directory.

Fix: keep the socket in a directory of its own that only the server's user and workerd's group can search (mode 2750, no access control list, a group outside the `uidBase` range); an operator's launcher must mount neither it nor a directory above it, and under bubblewrap its path must be none of the sandbox's own directories (`/usr`, `/opt/restact` and those above them).

Opt-out: `uncontained: true`.

### launcher-floor

Cause: The launcher gives the child more than the host has: uid 0 where the host's is not, a capability the host does not have, no NoNewPrivs flag where the host has it, `core_pattern` or `/dev/null` in reach where the host cannot open or own them. Or the kernel refuses the host's read of the child's `/proc` entry, so nothing shows that the child has no more than the host: the child has another uid or gid, is not dumpable, or runs in a user namespace that is neither the host's nor one that the host's uid made.

Fix: start the child as the host's own uid with no added capability: give `systemd-run` a `--uid` or run it as `systemd-run --user`, or use a rootless container. For the refused read of the child's `/proc` entry: start the child as the host's own uid and gid, with a Node binary that the host can read, in the host's user namespace or one that the host's uid made; for children under another uid use the uid preset.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### shell-unfinished

Cause: The limit shell left its test before the last line, so nothing shows what the child can reach.

Fix: use dash or bash as /bin/sh, with nothing that changes how a function runs.

Opt-out: `uncontained: true` with no `launcher` or a preset.

### shell-ulimit

Cause: The limit shell could not set a limit.

Fix: use a /bin/sh whose ulimit sets -d, -t, -c, -s, and -u or -p as dash, bash and busybox ash do, and -f; if the host's hard limit is below the value, raise the hard limit where the host starts (`LimitDATA=`, `LimitCPU=`, `LimitNPROC=`, `LimitSTACK=`, `--ulimit`).

Opt-out: none clears this.

### shell-limits

Cause: A limit reads back different from what was set.

Fix: use a /bin/sh whose ulimit sets -d in KiB, -t in seconds, -c, -s in KiB, -f, and -u or -p as dash, bash and busybox ash do.

Opt-out: none clears this.

### shell-cd

Cause: The limit shell could not change to `/`.

Fix: the launcher must provide / as a directory the child can enter.

Opt-out: none clears this.

### shell-usage

Cause: The limit shell refused its arguments, which is an internal fault. Report it.

Fix: none known that keeps containment.

Opt-out: none clears this.

### shell-report-cut

Cause: The limit shell reported more refusals than the host kept.

Fix: resolve the refusals listed in this error and start again; the shell reported more of them than the host kept.

Opt-out: none clears this.

### canary-start

Cause: The first child ended before its hello.

Fix: the launcher must provide /bin/sh, /usr/bin/env, readlink, Node and the package; the child's stderr follows in the Raw line when it wrote any.

Opt-out: none clears this.

### task-limit

Cause: The child ended before its hello, and the task limit may be too low for Node's threads.

Fix: raise taskLimit, up to 1024, if the limit is the cause; without a user namespace of its own, another container on this kernel may use the same uids and share the count.

Opt-out: `uncontained: true` with no `launcher`.

### canary-hello

Cause: The child's hello was not accepted.

Fix: reinstall the package, so that host and child are one build; a codec fault means bytes reached the child's stdout before Node, and a launcher must pass descriptors 0 to 2 byte for byte.

Opt-out: none clears this.

### canary-breach

Cause: A child broke the protocol during the proof.

Fix: reinstall the package, so that host and child are one build; a codec fault means bytes reached the child's stdout before Node, and a launcher must pass descriptors 0 to 2 byte for byte.

Opt-out: none clears this.

### canary-timeout

Cause: A child did not answer in time.

Fix: use a host with CPU to spare at startup.

Opt-out: none clears this.

### proof-control

Cause: The control child, with no data limit, could not grow to 1.25 times the limit, so the proof cannot show that the limit is what stops the others.

Fix: leave room for 1.25 times memoryLimitBytes per child in the container's or cgroup's memory.max, or lower memoryLimitBytes.

Opt-out: none clears this.

### proof-memory-start

Cause: A child already counts so much at start that too little is left to grow.

Fix: raise `memoryLimitBytes`, or lower what a canary counts at its start: a preloaded library adds to it.

Opt-out: none clears this.

### proof-memory-low

Cause: A child stopped growing below the expected band.

Fix: find what else counts in the data limit: a preloaded library or a lower hard limit in the launcher.

Opt-out: none clears this.

### proof-memory-unlimited

Cause: A child grew past its limit.

Fix: use a launcher that leaves the shell's limits in force: the shell runs inside the wrapper, last.

Opt-out: none clears this.

### proof-canary-lost

Cause: A process of the proof ended when it had to stay up. For the reap shell of the uid preset the cause differs: it had to exit 0 and leave an orphan, and did not.

Fix: For the reap shell of the uid preset: run the host where a shell started as the slot's uid can start `/bin/sleep` and exit 0. For a canary: one cgroup around every child with less than two limits of room ends them together, so raise its `memory.max` or lower `memoryLimitBytes`.

Opt-out: none clears this.

### proof-identity

Cause: The host could not find a child as one process in its own `/proc`.

Fix: run the children in the host's pid namespace or one below it, under a /proc the host reads.

Opt-out: none clears this.

### bwrap-init

Cause: bubblewrap named no init, or the named process failed the host's check.

Fix: Where no init was named: report the text with the output of `bwrap --version`. Otherwise: run the host where it reads the whole `/proc` of its own pid namespace, and report the text if that `/proc` is the kernel's own.

Opt-out: `uncontained: true` with no `launcher`.

### uid-state

Cause: A slot or the helper does not have the ids, groups or capabilities the preset wants.

Fix: check that setpriv is util-linux's and that no security module, seccomp profile or wrapper changes a process's ids or capabilities, and report this text if both hold.

Opt-out: `uncontained: true` with no `launcher`.

### preset-check-failed

Cause: A preset's check of a started child failed without naming a refusal.

Fix: report this text with the launcher in use; the child was killed before it was sent a job.

Opt-out: `uncontained: true` with no `launcher`.

### proof-end

Cause: A process was not ended in time. Where the host judged an end, the text gives when it saw each part, in ms from the start of that end: the exit 0 of an operator's `end`, the child's exit, the child's process gone and, by preset, the sandbox's init gone or the slot's id clear. `not seen` is a part the host did not see in time or could not read. The host waits 250 ms longer for the child's exit than for the other parts. So an exit a little over 1000 ms on a busy host, with the other parts `not seen` or a little over 1000 ms too, is most likely the kernel freeing the canary's memory late: start the server again when the host is less loaded.

Fix: Where the host could not list `/proc`: run it where it can list `/proc` and read every `/proc/<pid>/status`. Where the helper did not confirm its kill: check the helper's refusal above this one, and start the host again. Check `end`, of an operator's launcher: make `end` exit 0 within 1 s, and only once nothing of that child is left, also when it finds none; `end` must start nothing that outlives it. Otherwise: use a launcher whose group `SIGKILL` ends every process of the child within 1 s; one that starts a new session needs an `end`.

Opt-out: none clears this.

### proof-reap

Cause: An ended process stayed in `/proc`: pid 1 does not reap.

Fix: start the host under an init that reaps its children, such as tini, Docker's `--init` or `initProcessEnabled`; `shareProcessNamespace` gives a pod one such init but lets every container of it see and signal the others' processes.

Opt-out: `uncontained: true` with no `launcher`.

### proof-descriptors

Cause: A child had a descriptor open beyond 0 to 2.

Fix: use a launcher under which the limit shell can read /proc/self/fdinfo for every descriptor it inherits: a descriptor the shell cannot list stays open in the child.

Opt-out: none clears this.

### proof-environment

Cause: A child had environment variables.

Fix: use a launcher that runs nothing between env -i and Node.

Opt-out: none clears this.

### proof-limits

Cause: A child's limits read back different from what was set.

Fix: use a launcher that leaves the shell's limits in force, the stack limit included: nothing may change the child's limits after the shell has read them back.

Opt-out: none clears this.
