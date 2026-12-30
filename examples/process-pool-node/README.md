# Run REST:ACT on the process pool

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

This example needs Linux, Node, bubblewrap 0.8.0 or later at `/usr/bin/bwrap` and about
2.5 GiB of available memory. Run it as a normal user, not as root.

It is the [Hono server](../hono-node/README.md) with one change: verbs run in
[child processes inside a sandbox](../../docs/process-executor.md), so you can
use it for code you don’t trust, within [what the sandbox leaves open](../../docs/process-executor.md#what-an-escape-keeps-under-bubblewrap).

## Run

You also need Node 22.18+, pnpm 12, curl and [a local checkout](../../README.md#try-it).
Run these commands from the repository root. If you’ve already built the checkout,
run just the last one.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-process-pool-node start
```

The pool tests the sandbox before the server listens, which takes some seconds and the
memory above. Then copy the printed `TOKEN=...` line into a second terminal and press Enter.

```sh
BASE=http://127.0.0.1:8789/restact
curl -sS "$BASE/.well-known/restact"
```

From there, [create a shelf and give it a filter](../../README.md#create-the-shelf) as in the
other examples.

## What `CONTAINMENT=` shows

The line before the token is the pool’s report of what it established at startup.

- `preset` is the sandbox in use. It is `bubblewrap` here.
- `reach` is `test` when the pool tested what an escaped verb can reach on this host.
- `uncontained` is `false`. The server sets no option, so it has no way to run without a sandbox.
- `notContained` lists what an escaped verb could still do. Read it before you let other
  people upload verbs.

## When the pool refuses

The server prints the refusal and exits with status 1. It never falls back to another runner.
The message names a code, the cause, a fix and a link into
[the refusals](../../docs/process-executor.md#refusals).

- On Ubuntu 24.04 the stock AppArmor setting stops bubblewrap. Load
  [the profile Ubuntu ships](../../docs/process-executor.md#bubblewrap).
- With too little available memory, free some and start again.
- On a host that cannot run bubblewrap, [choose another preset by host](../../docs/process-executor.md#choose-by-host).

Ctrl-C clears the demo store. The token expires after one hour or on restart.
It grants operator access to `dev-user`, so keep it local. When adapting this example,
[use your own issuer](../../docs/mounting.md#build-the-core).
