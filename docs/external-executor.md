# External executor

**This part is new.** Its options can still change.

CI runs the [conformance suite](../packages/hono/README.md#conformance-run) through self-hosted workerd on x86-64
Linux. The Worker calls the executor server over a Unix socket, and the server runs the process pool under bubblewrap.
This run checks protocol behaviour. It does not cover loopback TCP, `wrangler dev`, arm64 or the uid preset.

In this page, "by reading" means that a statement comes from documentation or source code and that no test has run it.

On a self-hosted workerd installation, two processes on the same machine split the work.

- A Cloudflare Worker runs the front end, `createExternalDriver`. It holds the stores,
  secrets and the caller’s authority.
- A Node process runs the executor server, `startExecutorServer`. It manages a process
  pool. The verb runs in a child process and sends each host import call back to the front end.

[ADR 0042](decisions/0042-external-executor.md) explains the design.

## Example

The files below are a small app: a Worker with a Hono app as the front, and the executor server beside it on the same
machine. The app is an ESM project installed with npm, with `@restact/core`, `@restact/hono`, `@restact/runner`,
`hono` and `ws`. The packages are not on npm yet:
[use the packages outside this checkout](mounting.md#use-the-packages-outside-this-checkout). The server needs `ws`
beside the runner (`npm install ws@^8.23.4`, see [ws-missing](#ws-missing)).

The workerd configuration binds the Worker to the server's socket and reads three keys from workerd's environment.

```capnp
# config.capnp
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "app", worker = (
      compatibilityDate = "2026-10-01",
      modules = [(name = "worker.js", esModule = embed "dist/worker.js")],
      bindings = [
        (name = "EXECUTOR", service = "restact-executor"),
        (name = "TENANT_KEY", fromEnvironment = "RESTACT_TENANT_KEY"),
        (name = "ETAG_KEY", fromEnvironment = "RESTACT_ETAG_KEY"),
        (name = "TOKEN_KEY", fromEnvironment = "RESTACT_TOKEN_KEY"),
      ],
    )),
    (name = "restact-executor", external = (address = "unix:/run/restact/executor.sock", http = ())),
  ],
  sockets = [(name = "http", address = "127.0.0.1:8080", http = (), service = "app")],
);
```

The config holds no key, only the names of environment variables, so keep it that way: the installed copy is readable
by every user. It listens on 127.0.0.1 and has no TLS. Requests carry bearer tokens, so put a proxy that ends TLS in
front of `127.0.0.1:8080`. `compatibilityDate` is 2025-01-01 or later. The server's address is `unix:` and a path,
never `unix-abstract:`, since an abstract socket has no owner, group or mode.

`TENANT_KEY` is a secret. Every front that reaches one server has the same one. Fronts with different keys start and
answer, but each then counts the same caller apart, so the per-caller share of the pool no longer holds across them.
Nothing reports it.

The server is a Node program of its own. `startExecutorServer` runs on Node only: on Bun or Deno it rejects with
`ProcessPoolRefusedError`, code [`not-node`](process-executor.md#not-node), which no option clears. `createPool`, which that refusal names, is no
replacement here: a front in workerd cannot use it. The program takes the socket's path as its argument.

```ts
// executor.ts
import { startExecutorServer } from "@restact/runner/process/server";

const server = await startExecutorServer({
  socketPath: process.argv[2] ?? "/run/restact/executor.sock",
  pool: { memoryLimitBytes: 1024 * 1024 * 1024 },
});
console.log(server.address, server.containment);
process.once("SIGTERM", () => void server.close());
```

`app.ts` holds `makeApp`, which takes the driver, builds the core and returns the app.
[`memoryStore`](../packages/core/README.md#stores) forgets everything at a restart; use a database's stores to keep
data. The HS256 key is for this example: whoever holds it can sign a token for any caller. For an identity provider,
see [the bearer provider](../packages/core/README.md#the-bearer-provider).

```ts
// app.ts
import { type Core, createCore, memoryStore } from "@restact/core";
import { bearerProvider } from "@restact/core/bearer";
import { restact } from "@restact/hono";
import type { ExternalDriver, ExternalDriverOptions } from "@restact/runner/workerd/external";
import { type Context, Hono } from "hono";

export type AppEnv = { ETAG_KEY: string; TOKEN_KEY: string };

let core: Core<Context> | undefined;

export const makeApp = (runner: ExternalDriver, env: AppEnv) => {
  core = createCore({
    basePath: "/restact",
    runner,
    ...memoryStore(), // forgets everything at a restart
    etagKey: env.ETAG_KEY,
    principal: bearerProvider({
      issuer: "local",
      audience: "restact",
      algorithms: ["HS256"],
      key: new TextEncoder().encode(env.TOKEN_KEY),
    }),
  });
  const app = new Hono();
  app.all("/restact/*", restact(core));
  return app;
};

type ExecutorEvent = Parameters<NonNullable<ExternalDriverOptions["onEvent"]>>[0];

// One JSON line per event. The id joins it to the executor server's line for the same call.
export const logEvent = (e: ExecutorEvent): void => {
  const call = e.correlationId === null ? undefined : core?.executorContext(e.correlationId);
  console.warn(JSON.stringify({ ...e, route: call?.route, depth: call?.depth }));
};
```

The front builds its driver inside a handler, because the handshake is I/O and workerd refuses I/O at global scope.
`createExternalHandler` calls `makeApp` once, after the first handshake. Pass the `waitUntil` export from
`cloudflare:workers` so each shared compile and its writes can finish after the initiating request responds.
The driver is cached across requests, so a method bound to the first request's context would hold the wrong request.

```ts
// worker.ts
import { waitUntil } from "cloudflare:workers";
import {
  createExternalHandler,
  type ExternalDriverOptions,
} from "@restact/runner/workerd/external";
import { type AppEnv, logEvent, makeApp } from "./app.ts";

type Env = AppEnv & {
  EXECUTOR: NonNullable<ExternalDriverOptions["binding"]>;
  TENANT_KEY: string;
};

export default createExternalHandler((env: Env) => ({
  driver: { binding: env.EXECUTOR, waitUntil, tenantKey: env.TENANT_KEY, onEvent: logEvent },
  app: (runner) => makeApp(runner, env),
}));
```

`esbuild` and `workerd` are development dependencies of the app. Install them first
(`npm install --save-dev esbuild workerd`), so that `npx` runs the installed one.

```sh
# bundle the Worker
npx esbuild worker.ts --bundle --format=esm --platform=neutral --external:cloudflare:workers --outfile=dist/worker.js
```

`--platform=neutral` makes a `node:` import in the Worker's code fail the build.

## Set up the host

These steps install the example on a Linux host with systemd, under the bubblewrap preset. Run them as a user who may
use `sudo`, from the app's directory, after the bundle command. The host needs:

- Linux, Node 22.18 or later, `setfacl` and `openssl`;
- bubblewrap, as [Choose by host](process-executor.md#choose-by-host) describes, Ubuntu 24.04's profile included;
- 2.5 GiB of `MemAvailable` for the server's startup proof (see [mem-available](process-executor.md#mem-available));
- `kernel.yama.ptrace_scope` at 1, 2 or 3 ([Set Yama scope 1](process-executor.md#set-yama-scope-1)). At 0 an escaped
  verb can keep processes running after its call.

The uid preset needs another unit: see
[the two ways to start the host](process-executor.md#the-two-ways-to-start-the-host). It is not measured behind this
front.

The three units below pass `systemd-analyze verify` on Ubuntu 26.04. They have not been run as services.

### Users and the socket's directory

Save the two files at the paths in their first lines. Root writes them, and every user may read them; they hold no
secret.

```conf
# /etc/sysusers.d/restact.conf
u restact-executor - "REST-ACT executor server"
u restact-front - "REST-ACT front"
```

```conf
# /etc/tmpfiles.d/restact.conf
d /run/restact 2750 restact-executor restact-front -
```

```sh
# create the users and the socket's directory
sudo systemd-sysusers /etc/sysusers.d/restact.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/restact.conf
sudo setfacl -b -k /run/restact
```

`/run/restact` belongs to the server's user, which alone may create the socket in it. Its group is that of workerd's
user, which may reach the socket, and others have no access: mode 2750. The setgid bit gives the socket that group.
workerd's user is the only member of `restact-front`. Add nobody else to it, since every member can send jobs to the
server. `/run` is empty after a boot, so the server's unit clears the directory's ACLs at each start.

### The front's keys

```sh
# make the front's environment file
sudo install -d -m 0755 /etc/restact
sudo install -m 0600 /dev/null /etc/restact/front.env
for name in RESTACT_TENANT_KEY RESTACT_ETAG_KEY RESTACT_TOKEN_KEY; do
  printf '%s=%s\n' "$name" "$(openssl rand -hex 32)"
done | sudo tee /etc/restact/front.env > /dev/null
```

`/etc/restact/front.env` belongs to root with mode 0600, so only root can read or change the file. systemd reads it
and gives the values to workerd. The server gets none of them: put no key into its unit, its user's files,
`/srv/restact` or `/run/restact`. Running the block again replaces all three keys, and tokens signed with the old
`RESTACT_TOKEN_KEY` stop working. A second front for the same server needs the same `RESTACT_TENANT_KEY`.

### The files and the binary

The next block also copies `probe.mjs`, the script that [reads a running server's
hello](#read-a-servers-hello). Save it beside `executor.ts` first.

```sh
# install the server and the front
sudo install -d -m 0755 /srv/restact/server /srv/restact/front/dist
sudo cp -r package.json node_modules executor.ts probe.mjs /srv/restact/server/
sudo install -m 0644 config.capnp /srv/restact/front/config.capnp
sudo install -m 0644 dist/worker.js /srv/restact/front/dist/worker.js
sudo chmod -R a+rX,go-w /srv/restact
```

Everything under `/srv/restact` belongs to root and only root can change it, so neither service can alter what it
starts next. Every local user can read these files, so put no secret among them, in `package.json`,
`executor.ts` or the bundle either. The copy keeps a link as a link: `node_modules` must hold the packages
themselves, not links to directories outside it.

On x64 the next block installs the binary of `@cloudflare/workerd-linux-64`. On arm64 the package is
`@cloudflare/workerd-linux-arm64`. The `workerd` command from npm is a Node script that starts the binary, so the
unit runs the binary itself.

```sh
# install the workerd binary
sudo install -m 0755 "$(node -p 'require("node:module").createRequire(require.resolve("workerd/package.json")).resolve("@cloudflare/workerd-linux-64/bin/workerd")')" /usr/local/bin/workerd
```

Root owns `/usr/local/bin/workerd`; every user can run it and only root can replace it.

### The units

Save each unit at the path in its first line. Root writes them and every user may read them, so no key goes into a
unit. Both name programs by absolute path. Put the path of a Node 22.18 or later where the server's unit says
`/usr/bin/node`: one that the server's user can run and that no user but root can change.

```ini
# /etc/systemd/system/restact-executor.service
[Unit]
Description=REST:ACT executor server

[Service]
Type=exec
User=restact-executor
ExecStartPre=+/usr/bin/setfacl -b -k /run/restact
ExecStart=/usr/bin/env -i /usr/bin/node /srv/restact/server/executor.ts /run/restact/executor.sock
KillMode=mixed
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
LimitNOFILE=4096
MemoryMax=12G
OOMPolicy=continue

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/restact-front.service
[Unit]
Description=REST:ACT front on workerd
Requires=restact-executor.service
After=restact-executor.service

[Service]
Type=exec
User=restact-front
EnvironmentFile=/etc/restact/front.env
ExecStart=/usr/local/bin/workerd serve /srv/restact/front/config.capnp
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

| Setting              | Why                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env -i`             | The server starts with an empty environment.                                                                                                                                                                                |
| `KillMode=mixed`     | A stop sends `SIGTERM` to the server alone, so that open calls can finish. This is by reading `systemd.kill(5)`.                                                                                                            |
| `TimeoutStopSec=60`  | Keep it above the core's `requestTimeoutMs` plus 5 s.                                                                                                                                                                       |
| `LimitNOFILE=4096`   | 374 are needed at the defaults: twice `maxConnections` (137), plus 4 for each of `maxProcesses` (9), plus 64.                                                                                                               |
| `MemoryMax=12G`      | The worst case at the defaults is 10.9 GiB for verbs that stay in the engine. Each of the `maxProcesses` children adds its `memoryLimitBytes`, 64 MiB and the server's buffers for it. Raise this value with either option. |
| `OOMPolicy=continue` | A child that the kernel kills for memory does not stop the server. This is by reading `systemd.service(5)`.                                                                                                                 |

The units leave out further hardening options, such as `NoNewPrivileges=` and `RestrictNamespaces=`, since none is
measured with the sandbox.

### Start

```sh
# start both
sudo systemctl daemon-reload
sudo systemctl enable --now restact-executor.service restact-front.service
```

The front unit has `Requires=` on the server, so stopping the server by hand stops workerd too. A restart of the
server, by hand or by its `Restart=on-failure`, restarts workerd as well. That cuts every open request and empties a
`memoryStore`. The restart after a failure is by reading `systemd.unit(5)` and `systemd.service(5)`
([#1010](https://github.com/restact/restact-js/issues/1010)). The server listens only after its startup proof has
passed. Until the front reaches it, the front answers 503 and writes the reason to its own log. It tries again when a request arrives after a wait of 1, 2, 4, 8, 16 and then every
30 s. A front that has started and then loses its server waits less
([Upgrade](#upgrade)). Both services log to the journal, which root and the members of the journal's groups can read.

The front connects on its first request, so send one: `curl -i http://127.0.0.1:8080/restact/.well-known/restact`. A 503
means that the front does not reach the server. Once it does, `journalctl -u restact-front.service` holds a line that
starts `restact: external executor containment:`, followed by the server's containment as JSON.

### One server per deployment

Each deployment gets a server of its own, with its own two users, directory, files, front and keys. A server shared by
two deployments would mix their callers' shares, and an escape that owns it would reach both. This template is the
server's unit for an instance:

```ini
# /etc/systemd/system/restact-executor@.service
[Unit]
Description=REST:ACT executor server %i

[Service]
Type=exec
User=restact-executor-%i
ExecStartPre=+/usr/bin/setfacl -b -k /run/restact-%i
ExecStart=/usr/bin/env -i /usr/bin/node /srv/restact-%i/server/executor.ts /run/restact-%i/executor.sock
KillMode=mixed
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
LimitNOFILE=4096
MemoryMax=12G
OOMPolicy=continue

[Install]
WantedBy=multi-user.target
```

For an instance named `club`, add the following. A user name has at most 31 characters, so an instance name has at
most 14.

1. In `/etc/sysusers.d/restact-club.conf`, the two users:
   `u restact-executor-club - "REST-ACT executor server club"` and
   `u restact-front-club - "REST-ACT front club"`.
2. In `/etc/tmpfiles.d/restact-club.conf`, the directory:
   `d /run/restact-club 2750 restact-executor-club restact-front-club -`.
3. Create them: `sudo systemd-sysusers /etc/sysusers.d/restact-club.conf`,
   `sudo systemd-tmpfiles --create /etc/tmpfiles.d/restact-club.conf` and
   `sudo setfacl -b -k /run/restact-club`. `restact-front-club` is the only member of the group of that name; add nobody else.
4. Its own tree under `/srv/restact-club`, owned by root: in the app's copy of `config.capnp` set the address to
   `unix:/run/restact-club/executor.sock` and the port to one of its own, such as `127.0.0.1:8081`, then run the
   install block with `/srv/restact-club` for `/srv/restact`. The proxy that ends TLS stands before that port too.
5. Its own key file: run the block for the keys with `/etc/restact/front-club.env` for `/etc/restact/front.env`. It
   makes a `RESTACT_TENANT_KEY` of its own, and root alone can read it.
6. Its own front unit, `/etc/systemd/system/restact-front-club.service`, a copy of the front unit with these lines:
   `Requires=restact-executor@club.service`, `After=restact-executor@club.service`, `User=restact-front-club`,
   `EnvironmentFile=/etc/restact/front-club.env` and
   `ExecStart=/usr/local/bin/workerd serve /srv/restact-club/front/config.capnp`.
7. Start both: `sudo systemctl daemon-reload`, then
   `sudo systemctl enable --now restact-executor@club.service restact-front-club.service`.

Name no instance `next` and none that ends in `-next`: [an upgrade](#upgrade) uses those names. Each instance needs
its own memory: count `MemoryMax` for every server on the machine.

## Operate

### Upgrade

Both halves run one `@restact/runner` version and refuse each other otherwise ([external-pin](#external-pin)). Start
the new server beside the old one, then move the front to it. The old server runs from `/srv/restact` until you stop
it, so copy nothing over that tree. The new release gets a tree of its own, `/srv/restact-next`.

1. Run `systemctl cat restact-front.service`. The tree that its `ExecStart=` names is in use. If that is
   `/srv/restact-next`, an earlier upgrade ran: swap the names of the trees, the server's units and the sockets
   wherever these steps give them, in the next command too. Each name with `-next` becomes the one without it, and the
   other way round. Then, after you see that no active or enabled unit names the other tree, remove what an earlier
   upgrade left there: `sudo rm -rf /srv/restact-next`. A copy over an old tree keeps files of the old release.
2. In the app's directory, install the new release, run the bundle command, and set the address in `config.capnp` to
   `unix:/run/restact/executor-next.sock`.
3. Run [the install block](#the-files-and-the-binary) with `/srv/restact-next` for `/srv/restact`. Root owns the second
   tree, with the same modes as the first.
4. Run the block that installs the workerd binary, with the new release's workerd in `node_modules`. Every front on the
   machine runs `/usr/local/bin/workerd` from its next start.
5. Copy `/etc/systemd/system/restact-executor.service` to `restact-executor-next.service`. In the copy, `ExecStart=`
   names `/srv/restact-next/server/executor.ts` and `/run/restact/executor-next.sock`. The directory and its setup stay
   as they are.
6. Run `sudo systemctl daemon-reload` and `sudo systemctl enable --now restact-executor-next.service`. Wait until
   `journalctl -u restact-executor-next.service` shows the server's address.
7. In `restact-front.service`, set the path in `ExecStart=` to `/srv/restact-next/front/config.capnp`, and set both
   `Requires=` and `After=` to `restact-executor-next.service`. Run `sudo systemctl daemon-reload`, then
   `sudo systemctl restart restact-front.service`. Requests that are open at the restart can end.
8. Send the request of [Start](#start). Go on when it is not a 503 and the front's log holds a new containment line.
   Otherwise go back: restore the three lines of `restact-front.service` that step 7 changed. Put the old workerd
   back: run the block that installs the binary in the `server` directory of the tree that the front used before. Then
   run step 7's two commands; the old server is still running. Last, run
   `sudo systemctl disable --now restact-executor-next.service`, so that no enabled unit names the new tree.
9. Run `sudo systemctl disable --now restact-executor.service`.

Keep that order: while the front unit has `Requires=` on the old server, stopping that server stops the front too. Both
servers count against memory while they run, and the new one needs its 2.5 GiB of `MemAvailable` to start. After the
upgrade, this page's `/srv/restact`, `restact-executor.service` and `executor.sock` are the `-next` ones on your host.
The next upgrade goes the other way, into the tree, the unit and the socket that are not in use.

An instance such as `club` has no template for its second server. Write a plain unit,
`/etc/systemd/system/restact-executor-club-next.service`, with the instance's user `restact-executor-club`, the tree
`/srv/restact-club-next` and the socket `/run/restact-club/executor-next.sock`. Its `ExecStartPre=` runs `setfacl` on
`/run/restact-club`. Then follow the steps with those names,
with `restact-front-club.service` as the front, and disable `restact-executor@club.service` at the end.

The wait of up to 30 s in [Start](#start) is for a front that has not started yet. A front that has started and then
loses its server tries to connect again when a call arrives after 1, 2, 4 and then every 5 s.

### Read a server's hello

A server tells each front its version and digests when it connects. The event `server-changed` already names the fields
that differ, with the server's values. For a server that no front accepts, save this file as `probe.mjs` beside
`executor.ts`; the install block copies it.

<!-- biome-ignore format: the line is kept short on purpose -->
```js
// probe.mjs
import { WebSocket } from "ws";

const socket = new WebSocket(`ws+unix:${process.argv[2]}:/restact-executor`, {
  headers: { Host: "restact-executor" },
  maxPayload: 65_536,
  perMessageDeflate: false,
});
socket.once("message", (hello) => {
  console.log(hello.toString("latin1").match(/[\w./:;, -]{4,}/g)?.join("\n"));
  socket.close();
});
socket.once("error", (e) => {
  console.error(e.message);
  process.exitCode = 1;
});
```

Run it as workerd's user, which may reach the socket:
`sudo -u restact-front /usr/bin/node /srv/restact/server/probe.mjs /run/restact/executor.sock`. Use the Node of the
server's unit. The first lines it prints are the runner's version, the pin, the `integrityDigest` and the preset's
version. It exits 1 if it cannot connect.

### Join the logs

`logEvent` in the example prints one JSON line per event, with the `correlationId`. It adds the route and the depth
while the core still knows the id, which it does for running calls and the last 256 that ended. The server's
`executor.ts` passes no `onEvent`, so its events print as text lines; one that is about a call holds
`correlation=<id>` with the same id. A burst of one kind of event prints at most one line a second and counts the rest
as `dropped`. A value under `untrustedHead` comes from outside the front, and `JSON.stringify` keeps it on one line.

A proxy's request log names no caller. Have the app log the subject of each request that it authenticates, with the
time, and never the `Authorization` header. [Recovery](#after-an-escape-that-owns-the-server) needs that list.

### A lost call

The front reports `executor-lost` when the connection ends before the call has an answer. With the classification
`no-import-served` the call wrote nothing through the front, since the front answered no import. It says nothing about
anything else that the child did. With either classification the caller gets 500, and the verb may have written.

### A server that stops answering

The front answers 504 at the call's limit and serves no later import of that call. The child runs on until the server
resumes or dies, or until it has used 300 s of CPU time (`RLIMIT_CPU`). A server that has gone is connected to again
on the shorter wait that [Upgrade](#upgrade) gives, at most 5 s between attempts.

### After an escape that owns the server

A server that a verb has taken over reaches the calls whose sockets are open. It can read their inputs and sources, call
their imports with the authority of the caller, or of the verb's owner where the verb runs as its owner, and answer
them. Through a call's `compose` it reaches every verb that the caller or owner may compose, with that verb's imports.
It can also answer compile requests, so a stored artifact can carry the change into later calls, also through other
fronts on the same store ([ADR 0042, Threat model](decisions/0042-external-executor.md#threat-model)).

The recovery covers every deployment on the host and installs the host again, since an escape that owns the server can
have gone through the kernel. In the steps, the period runs from the earliest time at which the escape can have
happened until step 5 has deleted the artifacts. It counts for every front that uses the same artifact store. Do the
steps in order, and each command for the units of every deployment on the host. The names are those of
[Set up the host](#set-up-the-host); use yours after an [upgrade](#upgrade) or for an
[instance](#one-server-per-deployment).

1. Stop this host first, then every other front that uses the same artifact store. On this host, run
   `sudo systemctl stop --no-block restact-front.service restact-executor.service`, then
   `sudo systemctl kill --signal=SIGKILL restact-executor.service`, since a plain stop waits up to `TimeoutStopSec=`
   for a server that may ignore `SIGTERM`. Then run
   `sudo systemctl disable restact-front.service restact-executor.service`. Done when
   `systemctl status restact-front.service restact-executor.service` shows both inactive or failed, the same holds for
   every other unit here, and no front that uses this store runs.
2. Copy off the host, for every deployment, the proxy's request log, the app's log, the output of
   `sudo journalctl -u restact-front.service -u restact-executor.service` and the front's own data, such as a database
   on this host. Copy no program, unit or file of the server's user. Then run `sudo systemctl poweroff`. Done when the
   copies are on another machine and the host is off.
3. Review. For every front, list the calls that were open in the period from the proxy's request log and the
   [subjects the app logged](#join-the-logs); the front logs events, not every call. Without the subjects, take every
   caller who could reach the front in the period. Add the owners of the verbs they called, and the owners of every
   verb that those callers or owners may compose, repeated until the list stops growing. What these principals could
   read counts as disclosed, the inputs and sources of the calls included. Check everything that they could write.
   Replace the secrets that were on the host and those that their imports could return. Done when each principal on
   the list is checked and each such secret is replaced.
4. Install the host again with the cause patched: a package, the kernel or a setting. For every deployment, follow
   [Set up the host](#set-up-the-host) up to [Start](#start), and for an instance also the template and steps 1 to 6 of
   [One server per deployment](#one-server-per-deployment). Start nothing yet. Work from the app's own sources and not
   from the old host's trees. Restore each front's data. If a database or its credentials were on the host, restore a
   backup from before the period, or check the whole database and not only what the listed principals could write. The setup makes new keys:
   tokens signed with the old `TOKEN_KEY` stop working, and every front that shares a `TENANT_KEY` gets the new one.
   Done when each deployment is set up and its data is restored or checked.
5. Delete every compiled artifact, whatever its pin. The store is a cache, so each wasm verb is built again on its next
   call. For `@restact/store-sql` with its default prefix and namespace, run the statement below; in another store,
   delete every entry. Do so for each store and namespace that a deployment on the host used. Done when
   `SELECT count(*) FROM restact_artifacts WHERE ns = '';` gives 0.

```sql
-- forget every compiled artifact
DELETE FROM restact_artifacts WHERE ns = '';
```

6. Start: `sudo systemctl daemon-reload`, then
   `sudo systemctl enable --now restact-executor.service restact-front.service`. Then start the other fronts that
   step 1 stopped. Done when the check in [Start](#start) passes for each front.

The core answers 500 for a component whose listed hash a clean compiler does not give: deploy that component again.
Deploy again each component that was deployed in the period too, since that server named its imports. A `memoryStore`
is empty after a restart.

## Limits

An import's answer may hold at most 65,536 list items in all and 64 MiB. Past either the front ends the call as `host-error` and reports `answer-too-large`, at most once a second, classified by the import that was called, such as `object.query`. Have the verb ask for less at once, such as a smaller page. The process pool without the external front has only the 64 MiB limit.

## What refuses a wrong setup

Each mistake below stops the setup with a code. Behind `createExternalHandler`, a front code makes every request 503,
and the text is in the front's log; `external-global-scope` is thrown where the driver is built. A server code ends the
server with the text on stderr.

| Mistake                                                                                                          | Refused as                                        |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| The server is not running, its path differs from the config's, or workerd's user is not in the directory's group | [`external-unreachable`](#external-unreachable)   |
| The binding leads to another HTTP service, or the server is at its `maxConnections`                              | [`external-upgrade`](#external-upgrade)           |
| What answers is not an executor server, or sends no hello within 5 s                                             | [`external-hello`](#external-hello)               |
| The halves speak two wire versions                                                                               | [`external-wire`](#external-wire)                 |
| The halves come from two releases, or the front's runner files changed after its build                           | [`external-pin`](#external-pin)                   |
| The server listens on loopback and the front has no `trustedLocalUsers: true`                                    | [`external-loopback`](#external-loopback)         |
| The server's pool is uncontained and the front has no `uncontained: true`                                        | [`external-uncontained`](#external-uncontained)   |
| The driver is built at module scope                                                                              | [`external-global-scope`](#external-global-scope) |
| The socket's directory is missing, is no directory of its own, or has another owner or a wider mode              | [`socket-dir`](#socket-dir)                       |
| A part of the way to the directory has another owner or can be written by group or others, as `/tmp`             | [`socket-ancestor`](#socket-ancestor)             |
| The path holds something that is no socket, or another user's socket                                             | [`socket-path`](#socket-path)                     |
| Another server listens there                                                                                     | [`socket-in-use`](#socket-in-use)                 |
| The socket does not get the directory's group                                                                    | [`socket-group`](#socket-group)                   |
| The directory lies in the package or under `/usr`                                                                | [`socket-in-sandbox`](#socket-in-sandbox)         |

## Refusals

If the front end can’t start, it throws `ExternalExecutorRefusedError`. Find the heading named on the last `Docs:` line of the error. Each entry explains what failed, how to fix it and the cost of any available opt-out.

### external-unreachable

Cause: the executor server did not answer the upgrade at the place the error names, with workerd's message and reference when it gave them. workerd does not tell these apart: no server at the path; a `socketPath` that differs from the config's `unix:` address; the front's user outside the socket directory's group, a missing setgid bit, or a default ACL on the directory; a stale socket with nothing listening. workerd's log line whose `wdErrId` equals the reference names the OS error.

Fix: start the executor server, then check that its `socketPath` equals the config's `unix:` address and that workerd's user is in the socket directory's group.

Opt-out: none clears this.

### external-upgrade

Cause: the place the error names answered the upgrade with a status other than 101, or with no HTTP status. A status adds a reading:

- 404: it answers HTTP but is not an executor server.
- 503: the executor server is at its `maxConnections`.
- 300 to 399: the redirect was not followed.
- 101: the answer lacked a `webSocket`, or named an extension or a subprotocol.

With no status the text reads "answered the upgrade with no HTTP status".

Fix: point the binding at the executor server's socket. For a 503: retry once the server's calls drain, or raise its `maxConnections`.

Opt-out: none clears this.

### external-hello

Cause: the executor server's first frame was not a valid hello within 5 s. The reason is one of the front's own phrases, or "the server refused: " followed by the server's reason, quoted.

Fix: start the executor server and this front from one `@restact/runner` version; if they match, report it.

Opt-out: none clears this.

### external-wire

Cause: the executor server speaks a wire version, at the `@restact/runner` version it reported, that this front does not. This front speaks wire 1 at its own version.

Fix: build the Worker bundle and start the server from one `@restact/runner` version, then restart both.

Opt-out: none clears this.

### external-pin

Cause, when the server's value differs: the executor server's field named in the error differs from this front's, so the two run different runner bytes.

Fix: build the Worker bundle and start the server from one `@restact/runner` install, then restart both.

Cause, when the front's own digest differs: this front's own `integrityDigest`, recomputed at construction, differs from the one its build wrote, so this front's runner files changed after the build.

Fix: Rebuild the front from one restact-js release and deploy it again.

Opt-out: none clears this.

### external-loopback

Cause: the executor server listens on loopback, where any local user can submit jobs or stand in for the server.

Fix: bind the front to the server over a Unix socket. [wrangler-dev](#wrangler-dev) covers `wrangler dev`.

Opt-out: `trustedLocalUsers: true` on both halves, development only. Its cost: any local user can submit jobs or stand in for the server.

### external-uncontained

Cause: the executor server reports `uncontained: true`, with the preset and reach the error names.

Fix: start the executor server without `uncontained: true`, under a preset (bubblewrap or uid) or under [a launcher of your own](process-executor.md#your-own-launcher) that passes the reach test.

Opt-out: `uncontained: true` on the front. Its cost: an engine escape owns a process of the host's uid, with that user's files and network; it reads the host's `environ`, signals the host and the other children, writes the package files and outlives its call, and at Yama scope 0 it reads their memory, credentials and other callers' inputs included. It is for internal systems, trusted code and development; code that an agent able to read untrusted content chose or deployed without a person's review, or with that agent's credential, is not trusted code. An escape that owns the server reaches every open call's imports, inputs and answers.

### external-global-scope

Cause: the driver was built outside a request, and workerd refuses I/O at global scope. The error carries workerd's message, quoted.

Fix: build the driver inside a handler: use `createExternalHandler`, or call `createExternalDriver` from `fetch`.

Opt-out: none clears this.

## Executor server refusals

The executor server throws `ExecutorServerRefusedError` when a start precondition fails. Its message has the same Cause, Fix, Opt-out and Docs lines as the front's, and the Docs line names one of the headings below. When several preconditions fail, the message lists one block each, in the order of this page. Values in angle brackets are the operator's own paths and numbers, which the message prints escaped on one line.

A bundle that inlines `@restact/runner` makes `startExecutorServer` reject with the error that [Bundle the server](mounting.md#bundle-the-server) explains.

No server refusal has an opt-out.

The pool's own refusals follow unchanged, and one of them is about the socket, [`reach-socket`](process-executor.md#reach-socket): a child can search the socket's directory.

With `uncontained: true` in the pool's options, no child tests the directory, and neither does the privilege floor of an operator's own launcher. The server still checks the path, the directory's owner and mode, the socket's group and that the directory lies outside what bubblewrap binds. A verb that escapes the engine may then connect and submit jobs as a client, and the containment report says so in the socket line: "The executor server's socket directory was not tested: an escaped verb may connect to the server and submit jobs as a client."

### gen-hash

Cause: `gen/integrity.js` records integrityDigest `<recorded>`, but its exports hash to `<computed>`, so the generated files changed after the generator wrote them.

Fix: reinstall `@restact/runner`, or in a checkout run `node scripts/ensure-gen.ts`.

Opt-out: none clears this.

### server-uid

Cause: the executor server runs as uid 0 and its pool does not use the uid preset.

Fix: run it as a user of its own: `User=` in the systemd unit, or the container's user; only the uid preset has a use for root.

Opt-out: none clears this.

Under the uid preset the server may be root; [the two ways to start the host](process-executor.md#the-two-ways-to-start-the-host) show both forms. A user of its own there guards against a wrong file being read or written, not against code that runs in the server. Without the uid preset, uid 0 of a rootless container is refused too. The real and the effective uid both count.

### socket-dir

Cause: the socket's directory `<dir>` `<why>`. The reason is one of: is a symbolic link; does not exist; is not a directory; is owned by uid `<uid>`, not the server's uid `<uid>`; is writable by its group or others (mode `<mode>`); is searchable by others (mode `<mode>`).

Fix: make the directory owned by the server's user, group workerd's user's group, mode 2750, as the tmpfiles.d line `d /run/restact 2750 restact-executor restact-front -` does.

Opt-out: none clears this.

### socket-ancestor

Cause: `<path>`, on the way to the socket, `<why>`. The reason is one of: cannot be read (`<errno>`); is a symbolic link owned by uid `<uid>`; is owned by uid `<uid>`, neither root nor the server's uid `<uid>`; is writable by its group or others (mode `<mode>`); takes more than the link limit of symbolic links to resolve.

Fix: put the socket under `$XDG_RUNTIME_DIR` for one-user development, or in a tmpfiles.d directory under `/run` for production.

Opt-out: none clears this.

### socket-path

Cause: either `<path>` is a socket owned by uid `<owner>`, not the server's uid `<uid>`, and it was neither connected to nor removed; or `<path>` is a `<kind>`, not a socket, and it was not removed. The kind is one of: directory, symbolic link, regular file, special file, missing entry, unreadable entry.

Fix: remove it, or choose another `socketPath`.

Opt-out: none clears this.

### socket-in-use

Cause: either a server answers at `<path>`, or after listen, `<path>` is not this server's socket of mode 0660 (`<what>`). The detail is "it is a `<kind>`", or "uid `<uid>`, mode `<mode>`".

Fix: stop the other executor server, or give this one another `socketPath`.

Opt-out: none clears this.

### socket-group

Cause: the socket's group `<gid>` is not its directory's group `<dirGid>`.

Fix: set the directory's setgid bit, as mode 2750 does.

Opt-out: none clears this.

### socket-in-sandbox

Cause: either the socket's directory `<dir>` lies in `<source>`, which the bubblewrap preset binds into every child, and a child can connect to a socket through a read-only bind; or `<source>`, which the bubblewrap preset binds into every child, cannot be resolved (`<errno>`), so the socket's directory `<dir>` cannot be compared with it. The server applies this rule under every launcher.

Fix: put the socket in a directory of its own outside the package and `/usr`: a tmpfiles.d directory under `/run` for production, or one under `$XDG_RUNTIME_DIR` for one-user development.

Opt-out: none clears this.

### ws-missing

Cause: the `ws` package cannot be imported from `<base>`.

Fix: install it beside `@restact/runner`: `pnpm add ws@^8.23.4` (`npm install ws@^8.23.4`).

Opt-out: none clears this.

### ws-version

Cause: ws `<found>` is outside ^8.23.4; 8.23.4 fixes GHSA-25qv-j4h4-x525.

Fix: install it beside `@restact/runner`: `pnpm add ws@^8.23.4` (`npm install ws@^8.23.4`).

Opt-out: none clears this.

### open-files

Cause: either the soft open-file limit is `<soft>`, below the `<need>` this server needs: `<acceptCap>` for connections, `<children>` for the pool's children and `<own>` of its own; or the soft open-file limit could not be read from `/proc/self/limits`.

Fix: raise the open-file limit (`LimitNOFILE=` in the systemd unit, `ulimit -n` in a shell), or lower `maxConnections` or the pool's `maxProcesses`.

Opt-out: none clears this.

Node raises its soft limit to the hard limit when it starts, so a limit below the need means that the hard limit is too low.

## wrangler-dev

| Your machine                         | Path                                                                                          | State                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Linux, `workerd serve`               | the binding over the Unix socket ([Set up the host](#set-up-the-host))                        | the binding is tested on Ubuntu 26.04 x64 with workerd 1.20261029.1 |
| Linux, `wrangler dev`                | the [plugin binding](#plugin-binding); the [URL form](#url-form) if it fails                  | tested weekly on Ubuntu 26.04 x64 at wrangler 4.173.1               |
| Linux, miniflare                     | [`dev.ts`](#miniflare)                                                                        | tested on Ubuntu 26.04 x64 at miniflare 4.20260730.0                |
| macOS                                | the server in a [Lima virtual machine](#a-virtual-machine), reached by the URL form           | not measured                                                        |
| Any, with Docker Desktop             | none: it does not forward a container's loopback listener                                     | not a path                                                          |
| Any, for verbs that are all your own | `trustedVerbs: true` with the in-process runner ([ADR 0019](decisions/0019-trusted-verbs.md)) | no server needed                                                    |

Wrangler 4.173.1 has no binding to an external address in its config, so `wrangler dev` cannot use the binding form
above ([#612](https://github.com/restact/restact-js/issues/612)). Three ways reach the server from a development
machine: miniflare, a plugin binding and a URL. This repository tests the last two once a week. Before you choose
between them, open the newest run of [the weekly workflow](https://github.com/restact/restact-js/actions/workflows/slow.yml)
and look at its part named `wrangler-xw`, which is that test. The run as a whole shows as passed even when this part
failed. If the part passed, use the plugin binding. If it failed, find `"M10"` in its output: that check is the plugin
binding, and `"M1"` to `"M8"` are the URL form. Use the URL form only when `M10` has `"ok": false`, since the URL form
lets any local user submit jobs. If the output has no `M10`, the test ended early and says nothing about either form:
look at the run before it.

### miniflare

[miniflare](https://www.npmjs.com/package/miniflare) takes the socket as a binding. Install it
(`npm install --save-dev miniflare@4.20260730.0`) and run the bundle command. One user can run both halves, with the
socket in a directory of mode 0700: `mkdir -m 0700 "$XDG_RUNTIME_DIR/restact"`, then
`node executor.ts "$XDG_RUNTIME_DIR/restact/executor.sock"`. With one user an escape also reaches the front's keys, so
this is for development. Each of the three keys has at least 32 bytes; make each with `openssl rand -hex 32`, as in
`export RESTACT_TENANT_KEY="$(openssl rand -hex 32)"`. `dev.ts` takes the socket's path as its argument
and the three keys from the environment:
export `RESTACT_TENANT_KEY`, `RESTACT_ETAG_KEY` and `RESTACT_TOKEN_KEY`, then run
`node dev.ts "$XDG_RUNTIME_DIR/restact/executor.sock"`.

```ts
// dev.ts, development only
import { Miniflare } from "miniflare";

const socket = process.argv[2] ?? "/run/restact/executor.sock";
const { RESTACT_TENANT_KEY = "", RESTACT_ETAG_KEY = "", RESTACT_TOKEN_KEY = "" } = process.env;

const mf = new Miniflare({
  modules: [{ type: "ESModule", path: "dist/worker.js" }],
  compatibilityDate: "2026-07-01",
  host: "127.0.0.1",
  port: 8080,
  serviceBindings: { EXECUTOR: { external: { address: `unix:${socket}`, http: {} } } },
  bindings: {
    TENANT_KEY: RESTACT_TENANT_KEY,
    ETAG_KEY: RESTACT_ETAG_KEY,
    TOKEN_KEY: RESTACT_TOKEN_KEY,
  },
});
console.log((await mf.ready).href);
```

### Plugin binding

A Miniflare plugin loaded through `unsafe.bindings` and `dev.plugin` declares the external service, and the Worker's
binding upgrades to 101 over the Unix socket. It needs no loopback and no `trustedLocalUsers`. Wrangler prints that
"unsafe" fields are experimental and may change or break at any time. The plugin binding was tested with wrangler
4.173.1 on Linux x64 ([ADR 0042](decisions/0042-external-executor.md), evidence M10).

Save the plugin's two files in a directory `restact-ext-plugin` in the app: the script below as
`restact-ext-plugin/index.mjs` and the JSON after it as `restact-ext-plugin/package.json`. Then run
`npm install ./restact-ext-plugin` and `npm install --save-dev wrangler@4.173.1`.

```js
// restact-ext-plugin/index.mjs
const NAME = "restact-ext";

function entries(options) {
  const env = options?.config?.env ?? {};
  return Object.entries(env).filter(
    ([, b]) => b?.type === "unsafe:restact-ext" && b.dev?.plugin?.name === NAME,
  );
}

export const plugins = {
  [NAME]: {
    getBindings(options) {
      return entries(options).map(([name]) => ({ name, service: { name: `restact-ext-${name}` } }));
    },
    getNodeBindings() {
      return {};
    },
    getServices({ options }) {
      return entries(options).map(([name, b]) => ({
        name: `restact-ext-${name}`,
        external: { address: `unix:${b.dev.options.socket}`, http: {} },
      }));
    },
  },
};
```

```json
{
  "name": "restact-ext-plugin",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "index.mjs"
}
```

In `wrangler.toml`, `socket` is the server's socket path; change it if yours is elsewhere. Wrangler reads the Worker's
keys, `TENANT_KEY`, `ETAG_KEY` and `TOKEN_KEY`, from a `.dev.vars` file, one `NAME=value` line each; keep it out of version
control. Each key has at least 32 bytes:
use the output of `openssl rand -hex 32` for each. Start with `npx wrangler dev`.

```toml
# wrangler.toml
name = "restact-app"
main = "worker.ts"
compatibility_date = "2026-10-01"

[[unsafe.bindings]]
name = "EXECUTOR"
type = "restact-ext"

[unsafe.bindings.dev.plugin]
package = "restact-ext-plugin"
name = "restact-ext"

[unsafe.bindings.dev.options]
socket = "/run/restact/executor.sock"
```

### URL form

This form was tested with wrangler 4.173.1 on Linux x64 too (evidence M1 to M8). Start the server on a loopback port
with `trustedLocalUsers: true`:

```ts
// executor.ts, development only
import { startExecutorServer } from "@restact/runner/process/server";

await startExecutorServer({
  loopback: { host: "127.0.0.1", port: 8787 },
  trustedLocalUsers: true,
  pool: { memoryLimitBytes: 1024 * 1024 * 1024 },
});
```

Build the front with the same address and the same flag:

```ts
// worker.ts, development only
import { waitUntil } from "cloudflare:workers";
import { createExternalHandler } from "@restact/runner/workerd/external";
import { type AppEnv, makeApp } from "./app.ts";

type Env = AppEnv & { TENANT_KEY: string };

export default createExternalHandler((env: Env) => ({
  driver: {
    url: "http://127.0.0.1:8787",
    trustedLocalUsers: true,
    waitUntil,
    tenantKey: env.TENANT_KEY,
  },
  app: (runner) => makeApp(runner, env),
}));
```

The front accepts `url` only in this form: `http://127.0.0.1:<port>` or `http://[::1]:<port>`, port 1 to 65535, with no path, query, fragment or user info. A trailing `/` is allowed. Set exactly one of `binding` and `url`. A `url` without `trustedLocalUsers: true` throws with "needs trustedLocalUsers: true; the URL form is for development only". A `url` outside the rule throws with "must be http://127.0.0.1:<port> or http://[::1]:<port>, port 1 to 65535, with no path, query, fragment or user info".

The server's flag and the front's flag are separate checks. A loopback server's hello says `transport: "loopback"`, and a front without `trustedLocalUsers: true` refuses it with [external-loopback](#external-loopback).

The cost: any local user who can reach the loopback port can submit jobs to the executor or stand in for the server. Use the URL form on a development machine and never on a shared host or in production.

Under `wrangler dev` the upgrade, binary messages, 31 MiB messages, an unfollowed 302, 32 sockets at once and 300 in turn all passed.

### Message limit

A 33 MiB message from the server to the Worker is dropped with no close and no refusal, in both forms. The server sees close 1006. Messages up to 31 MiB arrive.

### A virtual machine

On macOS, run the server in a Linux virtual machine and reach it by the URL form over a forwarded port. The forward's
host side must listen on 127.0.0.1 only. By reading, Lima forwards a guest's 127.0.0.1 listener to the host's
127.0.0.1, while Colima and OrbStack can expose it on 0.0.0.0 or on the LAN. A forward that the LAN can reach gives the
server to every machine there, and no header check stops that. An Ubuntu 24.04 guest needs the
`bwrap-userns-restrict` profile ([Bubblewrap](process-executor.md#bubblewrap)), or `uncontained: true` on both halves at
[its cost](#external-uncontained).

### Another deployment

workerd can also be a thin proxy to a Hono or Express host on Node that runs
[`createProcessPool`](process-executor.md). That needs nothing on this page. The stores and imports then live in the
Node host, so the verbs cannot reach the Worker's own bindings (D1, KV, Durable Objects).

## Not measured

- The units, the users and the `systemctl` and `sudo -u` lines as running services, the upgrade and the recovery steps
  among them. systemd's own commands check the unit files
  ([#1010](https://github.com/restact/restact-js/issues/1010)).
- Of the recovery: that `systemctl kill` after `stop --no-block` leaves the server stopped (by reading).
- That the front restarts when `Restart=` restarts the server, an instance's upgrade, and going back during an upgrade.
- The workerd install line on arm64.
- [The thin proxy](#another-deployment) in front of a Hono or Express host.
- arm64 with a sandbox. On GitHub's Ubuntu 24.04 arm64 image bubblewrap 0.9.0 did not start. The tests without a
  sandbox passed there in one run.
- The uid preset behind the external front.
- macOS and virtual machines.
- The recovery's statement and its count on Postgres and D1.
- The example app under `wrangler dev`, its `.dev.vars` and the commands that start it: the weekly test runs a Worker of
  its own.

Containers are not covered at release: the socket's directory needs an owner, a mode and parents that a volume does not
have by default ([#1009](https://github.com/restact/restact-js/issues/1009)).
