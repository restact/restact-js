# Hosted contract run kit

[Documentation](../../../../docs/README.md) · [Runner contract suite](../../README.md#driver-contract-suite)

Use this kit to test the runner, verb composition and the core on Cloudflare Dynamic Workers.
The [first run](https://github.com/restact/restact-js/issues/318) fell short of the release criteria
in [ADR 0026](../../../../docs/decisions/0026-dynamic-workers-executor.md). [#609](https://github.com/restact/restact-js/issues/609)
tracks recurring runs. The kit lives in this checkout and is excluded from the runner tarball.

## Local checks

[Set up the checkout](../../../../CONTRIBUTING.md#set-up) and run `pnpm build` first.
Run from the repository root with Node 22.18 or later first on PATH. `w8.sh` wraps every Node, npm and wrangler process in `systemd-run --user --scope` with a 2 GB memory cap, no swap and 256 tasks.

```sh
export W8_SCRATCH=$HOME/restact-w8-scratch
w8=packages/runner/test/hosted/w8.sh

bash "$w8" build         # scratch project: packed runner and core, wrangler 4.172.1, three configs
bash "$w8" dry-run       # wrangler deploy --dry-run for each config, no network to Cloudflare
```

Stop here for a local check. The remaining steps create credentials and deploy three Workers.

## Prerequisites

- A Cloudflare account on the Workers Paid plan.
- Spending limits set on Workers and on Durable Objects before `deploy`.
- An API token with the Workers Admin permission on that one account only, with a short expiry.
- The token file `~/.config/restact-w8.env` at mode 0600, created by hand with two lines. The kit never writes it:

```
export CLOUDFLARE_API_TOKEN=<the token>
export CLOUDFLARE_ACCOUNT_ID=<the account id>
```

A line may also be a plain `NAME=VALUE`. The name is upper case, and the value has no whitespace, quotes, `$`, backtick, backslash, semicolon, parenthesis or other character bash reads as syntax.

- `secrets-gen` creates `~/.config/restact-w8-secrets.env` (`W8_GATE` and `W8_TENANT_ROOT`, two random 32-byte keys) and `~/.config/restact-w8-run.env` (`W8_GATE`), both 0600. It refuses to run if either exists.

`deploy` checks the token file and the secrets file, `teardown` the token file only. A check names any line number that does not fit, or a file that is not mode 0600, without printing a value.

## Run on Cloudflare

Continue in the same shell so `W8_SCRATCH` and `w8` still point to the local build and script.
Only the account operator should run `deploy` and `teardown`.

```sh
bash "$w8" secrets-gen   # writes restact-w8-secrets.env and restact-w8-run.env, both 0600
bash "$w8" deploy        # operator: probe, executor, front, then the front's secrets
bash "$w8" run           # the suite, composition, core and measurements: at most 120 requests
# after 00:00 UTC on the next day, before W8_UNTIL:
bash "$w8" burst         # one request: four 3 s spins across the day boundary
bash "$w8" teardown      # operator: delete all three scripts, list what is left
```

Set `W8_RUN_DATE=YYYY-MM-DD` for `build` and `deploy` to override the UTC date the run is stamped with.

## Phases

| Phase         | Who      | Reads the token    | Writes                                                                               |
| ------------- | -------- | ------------------ | ------------------------------------------------------------------------------------ |
| `build`       | anyone   | no                 | `$W8_SCRATCH`: package.json, lockfile, tarballs, three `wrangler.*.jsonc`, the mains |
| `dry-run`     | anyone   | no                 | `$W8_SCRATCH/dry-run/` and `$W8_SCRATCH/wrangler-logs/`                              |
| `secrets-gen` | anyone   | no                 | `~/.config/restact-w8-secrets.env` and `~/.config/restact-w8-run.env`                |
| `deploy`      | operator | yes, in a subshell | three Workers; `W8_FRONT_URL` appended to `restact-w8-run.env`                       |
| `run`         | anyone   | no                 | `$W8_OUT` (default `$W8_SCRATCH/results`): `results.md`, `results.json`              |
| `burst`       | anyone   | no                 | the same directory: `burst.md`, `burst.json`                                         |
| `teardown`    | operator | yes, in a subshell | nothing; prints what is left                                                         |

`restact-w8-run.env` holds `W8_GATE` and `W8_FRONT_URL` and nothing of the account. `run` and `burst` unset every Cloudflare variable before they start, and the runner refuses a run file readable by group or others. The results scrub the front's URL, the gate token and 32-digit hex ids, so they are safe to attach to an issue.

`deploy` stamps the expiry `W8_UNTIL` into the front as 00:00 UTC two days after the run date, so a forgotten teardown answers 404 on its own. It refuses to start if any `restact-w8-*` script already exists on the account. If `wrangler` rejects the `exports` key in the configs, run `W8_MIGRATIONS=1 bash "$w8" deploy`: the three configs are rewritten to declare the same classes as SQLite migrations before anything is deployed.

`build` packs the runner, then the core; each package builds its `dist/` in `prepack`. It reads both tarballs and stops with an error naming the package when one holds no file under `package/dist/`. `build-record.json` lists each tarball's `sha256` and `distFiles`, the number of files under `package/dist/`.

## The run

`run` sends the fixed plan one request at a time, 180 s each. A transport error, or a gate item that fails, is sent once more as attempt 2 after 70 s, and both results are kept. Two transport errors in a row stop the run, and results are written after every attempt, so a stopped run keeps what it finished.

| Item | What it covers                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------ |
| G1   | each contract check from `contractChecks`, one request per check                                 |
| G2   | the four composition scenarios: depth 8, two children, a lost parent, depth 8 under load         |
| G3   | the core composing to depth 8 over a memory store                                                |
| G4   | every G1 to G3 answer, and each measurement that built a driver, carries the frozen-clock header |
| G5   | a retired child is replaced by a fresh isolate, for three ids                                    |

A gate item holds only when it passed on attempt 1. The exit code is 0 only when G1 to G5 all pass and the run was not stopped; it is 1 otherwise, including when an item ran only once as attempt 2 or never ran (reported as `unknown`). A gate item that passes on attempt 2 still needs its cause in an issue before the gate PR.

The measurements (M2 to M10) record numbers and do not decide a gate item. M10 repeats a cold first call on eight tenants no slot has seen, each followed by a warm call.

Every answer carries `calls`, the driver's `diagnostics` records in order (the option is experimental, so their shape may change): for each call the cause it ended on, the CPU limit it sent, the front's times (`admitMs`, `holdMs`, `runMs`, `totalMs`), the executor's wall time for the child with whether this executor first used that isolate id (`child`), the child's scrubbed end reason when its run rejected (`end`: `cpu-limit`, `startup-limit`, `memory-limit`, `wall-time`, `exception` or `other`, with the length of the error text and the platform's `overloaded` and `retryable` flags), why the front's run call to the executor itself rejected when the executor answered nothing (`rejection`: `memory-limit`, `cpu-limit`, `code-updated`, `overloaded`, `wall-time`, `connection-lost`, `reset`, `exception` or `other`, with the length of the error text and the platform's `remote`, `retryable`, `overloaded` and `durableObjectReset` flags), and the executor's refusal reason (`refusal`). G3 adds a `note` line after each deploy and call with the core's status and problem code, so a 503 on a deploy sits beside the cause of the driver call that made it ([#621](https://github.com/restact/restact-js/issues/621), [#622](https://github.com/restact/restact-js/issues/622)). `results.md` keeps `events` and `calls` for the core item and for any gate item that did not pass. `end.category` is best effort: it matches the platform's message by pattern, so a message the patterns miss, or one a tenant steers, can land in another category, and `textChars` then shows only that a message existed. `startup-limit` is the platform's own limit on a Worker's global scope, not the call's `cpuMs`; its pattern comes from the documented deploy error, and the text a Dynamic Worker gives is unconfirmed. `rejection.category` is best effort too: read it with the flags and `textChars`, and note that `connection-lost`, `reset` and `exception` do not rule out memory. The driver's record carries no error text, so the kit adds a `note` beside the call when a granted session's run rejects: `run rejected: <name>: <message>`, with every run of 16 or more hex digits replaced by `[id]` and the note cut to 240 characters. A rejected admit adds `admit rejected: <method>: <name>: <message>` the same way; `<method>` is `tryAdmit` or `admit`. Each note comes just before its call's record, `run-rejected` or `admit-rpc-failed`; a note with no such record after it is from a call that had already ended, and follows that call's record. The kit runs only its own fixed verbs behind the gate, so that text is the platform's or the kit's. `m6a` answers before its call ends, so a later rejection there is not noted. `calls` holds at most 150 records and notes, and the answer carries `truncated` with the number dropped when it overflowed. Compare `child.wallMs` and `cpuMs` with `end.category` on a cold first call: wall time is the only startup figure the driver can measure, since the platform exposes no CPU reading for a child. `burst` is the overrun-billing measurement: it keeps the deployment up across 00:00 UTC, so run it after that time and before `W8_UNTIL`. Its exit code is 0 when at least one answer carried the clock header.

## Teardown and revocation

`teardown` deletes the front, the executor and the probe, then prints the `restact-w8-*` scripts and Durable Object namespaces still on the account, which should be none. It exits 1 if a delete or a listing failed. With an API token that holds only Workers Admin, `wrangler delete` prints a Forbidden warning from the Containers check and an Authentication error from the KV namespaces listing for each script, and the delete still succeeds. Those lines are expected; the final listing is what counts. Afterward:

1. Read the period's usage in the dashboard.
2. Delete the API token.
3. Remove `restact-w8-secrets.env` and `restact-w8-run.env` in `~/.config` (`teardown` prints this), then the token file `restact-w8.env`.

## Expected cost

About 150 to 250 Dynamic Worker creations, plus 4 on the burst day, against 1,000 included each month on the Paid plan. CPU, requests, Durable Object duration and SQLite rows stay far below their included amounts, so the bill beyond the plan is `$0`. A runaway is capped by `childSecondsPerDay: 3600`, a limit of 12 heavy probe calls, `W8_UNTIL` and the account's spending limits. The design and the estimate are in [ADR 0026](../../../../docs/decisions/0026-dynamic-workers-executor.md).
