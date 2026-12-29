# External executor

**This part is new.** It has no conformance run yet ([#319](https://github.com/restact/restact-js/issues/319)), so its options can still change.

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

The server is a Node program of its own. It takes the socket's path as its argument.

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
`createExternalHandler` calls `makeApp` once, after the first handshake.

```ts
// worker.ts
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
  driver: { binding: env.EXECUTOR, tenantKey: env.TENANT_KEY, onEvent: logEvent },
  app: (runner) => makeApp(runner, env),
}));
```

`esbuild` and `workerd` are development dependencies of the app. Install them first
(`npm install --save-dev esbuild workerd`), so that `npx` runs the installed one.

```sh
# bundle the Worker
npx esbuild worker.ts --bundle --format=esm --platform=neutral --outfile=dist/worker.js
```

`--platform=neutral` makes a `node:` import in the Worker's code fail the build.

## Set up the host

These steps install the example on a Linux host with systemd, under the bubblewrap preset. Run them as a user who may
use `sudo`, from the app's directory, after the bundle command. The host needs:

- Linux, Node 22.18 or later, `setfacl` and `openssl`;
- bubblewrap, as [Choose by host](process-executor.md#choose-by-host) describes, Ubuntu 24.04's profile included;
- 2.5 GiB of `MemAvailable` for the server's startup proof (see [mem-available](process-executor.md#mem-available)).

The uid preset needs another unit: see
[the two ways to start the host](process-executor.md#the-two-ways-to-start-the-host). It is not measured behind this
front.

CI checks the three units below with `systemd-analyze verify`. They have not been run as services.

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

The next block also copies `probe.mjs`, the script in the operating part of this page that reads a running server's
hello. Save it beside `executor.ts` first.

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

The front unit has `Requires=` on the server, so stopping or restarting the server by hand stops or restarts workerd
too. The server listens only after its startup proof has passed. Until the front reaches it, the front answers 503 and
writes the reason to its own log. It tries again when a request arrives after a wait of 1, 2, 4, 8, 16 and then every
30 s. Both services log to the journal, which root and the members of the journal's groups can read.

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

Each instance needs its own memory: count `MemoryMax` for every server on the machine.

## Limits

An import's answer may hold at most 65,536 list items in all and 64 MiB. Past either the front ends the call as `host-error`. Neither half reports an event for it. The process pool without the external front has only the 64 MiB limit.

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

Wrangler 4.173.1 has no binding to an external address in its config, so `wrangler dev` cannot use the binding form above. Two ways reach the server, both measured on 2026-12-15 with wrangler 4.173.1 (ADR 0042, evidence M1 to M10).

### Plugin binding

A Miniflare plugin loaded through `unsafe.bindings` and `dev.plugin` declares the external service, and the Worker's binding upgrades to 101 over the Unix socket. It needs no loopback and no `trustedLocalUsers`. Wrangler prints that "unsafe" fields are experimental and may change or break at any time.

### URL form

Start the server on a loopback port with `trustedLocalUsers: true`:

```ts
// executor.ts, development only
import { startExecutorServer } from "@restact/runner/process/server";

const server = await startExecutorServer({
  loopback: { host: "127.0.0.1", port: 8787 },
  trustedLocalUsers: true,
  pool: { memoryLimitBytes: 1024 * 1024 * 1024 },
});
```

Build the front with the same address and the same flag:

```ts
// worker.ts, development only
import { createExternalHandler } from "@restact/runner/workerd/external";
import { makeApp } from "./app.ts";

type Env = { TENANT_KEY: string };

export default createExternalHandler((env: Env) => ({
  driver: { url: "http://127.0.0.1:8787", trustedLocalUsers: true, tenantKey: env.TENANT_KEY },
  app: (runner) => makeApp(runner, env),
}));
```

The front accepts `url` only in this form: `http://127.0.0.1:<port>` or `http://[::1]:<port>`, port 1 to 65535, with no path, query, fragment or user info. A trailing `/` is allowed. Set exactly one of `binding` and `url`. A `url` without `trustedLocalUsers: true` throws with "needs trustedLocalUsers: true; the URL form is for development only". A `url` outside the rule throws with "must be http://127.0.0.1:<port> or http://[::1]:<port>, port 1 to 65535, with no path, query, fragment or user info".

The server's flag and the front's flag are separate checks. A loopback server's hello says `transport: "loopback"`, and a front without `trustedLocalUsers: true` refuses it with [external-loopback](#external-loopback).

The cost: any local user who can reach the loopback port can submit jobs to the executor or stand in for the server. Use the URL form on a development machine and never on a shared host or in production.

Under `wrangler dev` the upgrade, binary messages, 31 MiB messages, an unfollowed 302, 32 sockets at once and 300 in turn all passed.

### Message limit

A 33 MiB message from the server to the Worker is dropped with no close and no refusal, in both forms. The server sees close 1006. Messages up to 31 MiB arrive.
