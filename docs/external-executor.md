# External executor

**This part is new.** It has no conformance run yet ([#319](https://github.com/restact/restact-js/issues/319)), so its options can still change.

On a self-hosted workerd installation, two processes on the same machine split the work.

- A Cloudflare Worker runs the front end, `createExternalDriver`. It holds the stores,
  secrets and the caller’s authority.
- A Node process runs the executor server, `startExecutorServer`. It manages a process
  pool. The verb runs in a child process and sends each host import call back to the front end.

[ADR 0042](decisions/0042-external-executor.md) explains the design.

## Before the first start

The server's host needs Linux, Node 22.18 or later, and either bubblewrap (the default preset) or the uid preset: see [Choose by host](process-executor.md#choose-by-host).

Make a tenant key from 32 random bytes and give every front that reaches one executor server the same key:

```sh
openssl rand -hex 32
```

## Example

These examples illustrate how the pieces fit together. Start by binding the Worker to the executor’s socket in the workerd configuration.

```capnp
# config.capnp, illustrative
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "app", worker = (
      compatibilityDate = "2026-10-01",
      modules = [(name = "worker.js", esModule = embed "dist/worker.js")],
      bindings = [
        (name = "EXECUTOR", service = "restact-executor"),
        (name = "TENANT_KEY", fromEnvironment = "RESTACT_TENANT_KEY"), # a secret: 32 random bytes, one per deployment
      ],
    )),
    (name = "restact-executor", external = (address = "unix:/run/restact/executor.sock", http = ())),
  ],
  sockets = [(name = "http", address = "*:8080", http = (), service = "app")],
);
```

The server runs as a user of its own. The socket's directory belongs to that user, with the group of workerd's user and mode 2750. The server needs `ws` installed beside the runner: see [ws-missing](#ws-missing).

```ts
// executor.ts
import { startExecutorServer } from "@restact/runner/process/server";

const server = await startExecutorServer({
  socketPath: "/run/restact/executor.sock",
  pool: { memoryLimitBytes: 1024 * 1024 * 1024 },
});
console.log(server.address, server.containment);
process.once("SIGTERM", () => void server.close());
```

The front builds its driver inside a handler, because the handshake is I/O and workerd refuses I/O at global scope.

```ts
// worker.ts
import {
  createExternalHandler,
  type ExternalDriverOptions,
} from "@restact/runner/workerd/external";
import { makeApp } from "./app.ts";

type Env = {
  EXECUTOR: NonNullable<ExternalDriverOptions["binding"]>;
  TENANT_KEY: string;
};

export default createExternalHandler((env: Env) => ({
  driver: { binding: env.EXECUTOR, tenantKey: env.TENANT_KEY },
  app: (runner) => makeApp(runner, env),
}));
```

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
