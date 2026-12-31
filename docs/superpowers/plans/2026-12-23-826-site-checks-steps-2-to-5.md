# Site checks, steps 2 to 5 (#826): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a site can put one `check` on `/` with no `skip`, and nothing an uploader controls leaves unjudged through the kinds this host serves.

**Spec:** the [shared contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#shared-contract-for-embedding-applications) at restact/restact 00af28da, called "the contract" below. It wins over this plan. The choices it leaves to this host are in [ADR 0049](../../decisions/0049-site-checks.md).

**Issue:** https://github.com/restact/restact-js/issues/826, steps 2 to 5 of its build order. Four pull requests, each "Part of #826". `filter` (step 6) is not here.

**Runtimes:** all that `@restact/core` runs on (Node, Deno, Bun, workerd, each executor and the in-process runner). No driver, adapter, wire format or dependency changes.

**Line numbers** are of `packages/core/src` at 43621cec.

## Order and what stays open

The issue's order stands. Step 2 fixes the signature of `judge` and the time rule that the other three use. Step 3 closes the widest gap in one file. Step 4 moves judging ahead of an early return that step 5 also passes. Step 5 removes the startup refusal.

| After step        | A `check` on `/` must still skip  | What leaves unjudged                                           |
| ----------------- | --------------------------------- | -------------------------------------------------------------- |
| 2, slow hooks     | `objects`, `responses`, `actions` | any stored object, any HTTP verb's answer, any action's answer |
| 3, stored objects | `responses`, `actions`            | the last two                                                   |
| 4, HTTP responses | `actions`                         | an action's answer                                             |
| 5, actions        | nothing                           | nothing in the served kinds                                    |

A public site with uploads is not protected before step 5. `responses` is asked only where `httpVerbs` is set. A site that keeps an old name in `skip` keeps that gap, so each step's changelog entry says to remove it. Source, descriptions, schemas, discovery, verb metadata and `restact_failure` are outside the contract. A replay stored before a rule existed goes out as it was approved.

## Rulings

Q9 to Q15 are readings of the contract that both servers must share. C3 to C6 are this host's own. A test that depends on a point carries its number. Nathan Byrd approved every answer below on 2026-12-23. The contract carries Q9 to Q15 through https://github.com/restact/restact/pull/368.

| #   | Question                                                                                                                                                       | Ruling                                                                                                                                                                                                                                                                     | Tasks        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Q9  | A hook "shares the invocation's deadline". Is that the verb's own limit or the call tree's deadline?                                                           | The verb's limit. A site may extend it for hooks alone, never past the tree's deadline or what a parent has left.                                                                                                                                                          | 1, 2         |
| Q10 | A predicate may return a promise, and the contract gives it no `signal`.                                                                                       | `accept(value, { signal })`. The signal given to `prepare` ends with preparation.                                                                                                                                                                                          | 1, 2         |
| Q11 | An action or a response may have no body, and its type is JSON by default. Read literally, no body is a malformed answer: `422`, and the writes are discarded. | No body is judged with no `value` and nothing from the body in `strings`. A function without a body stays malformed.                                                                                                                                                       | 8, 9, 11, 12 |
| Q12 | A write's response "leaves the representation out". With which status and tag, and does it apply to the echo that a writer who may not read gets?              | `201` for a new object and `204` for an existing one, no body, no `ETag`. It applies to whatever members the response would carry.                                                                                                                                         | 6, 7         |
| Q13 | `headers` has no shape, and `strings` no order for them.                                                                                                       | A frozen object from lower-case names to the values the verb set, as the server's own checks left them. `Content-Type` is `mediaType` alone. `strings` holds the body's strings, then the header values in the order set, then the decoded name of an encoded `filename*`. | 8, 9         |
| Q14 | `strings` is `null` for a binary body, so header text is then in no `strings`. An escaped `Location` is not decoded.                                           | As written: the hook reads `headers`. A site that accepts `strings === null` must look there.                                                                                                                                                                              | 8, 9         |
| Q15 | `prepare` on `:get`: does the hook run for a read that storage answers? Is a write's response such a read?                                                     | The read is `422` after authorization and the hook is not called. A write's response leaves its representation out.                                                                                                                                                        | 4 to 7       |
| C3  | How does a site give a model more time?                                                                                                                        | A `createCore` option `siteCheckTimeMs`, an integer from 0 to 30,000, default 0.                                                                                                                                                                                           | 1, 2         |
| C4  | How long may a hook take where no verb runs?                                                                                                                   | 2,000 ms plus `siteCheckTimeMs`, within the request deadline.                                                                                                                                                                                                              | 4 to 7       |
| C5  | Does a covered read of a stored object take an admission slot?                                                                                                 | No, as today. A hook that calls a model bounds its own calls.                                                                                                                                                                                                              | 4, 5         |
| C6  | `:seal` answers a version the server minted. Is it a judged action?                                                                                            | No.                                                                                                                                                                                                                                                                        | 6, 11        |

The issue lists the webhook claim under step 5. A verify-gated verb must be an HTTP verb, so its answer is always a response and the claim belongs to step 4.

## Setup and commands

```sh
cd /home/cognitivegears/code/restact-js-wt-826-next
pnpm install --frozen-lockfile
pnpm exec node -v                             # must print v22.23.4
node packages/runner/scripts/ensure-gen.ts
cd packages/core
node --test test/siteChecksAsync.test.ts      # or the file the task names
```

Each implementer finishes with `pnpm lint`, `pnpm typecheck` and `pnpm --filter @restact/core test` from the root. Send long output to a file and read it with `grep -nE '^# (tests|pass|fail)|^not ok' FILE | tail -50`. Each step after the first starts on a new branch from `main` once the one before it has merged.

Tests use `siteChecks.helpers.ts` (`recorder`, `under`, `atRoute`, `checkedRig`, `MARKER`) and `clock(t)` from `deadline.helpers.ts`. No test sleeps. `console.error` is mocked where a hook fails. "Refused" below means `422 result-refused` with `RESULT_REFUSED`, no `ETag`, and no marker in the body or a header. "Late" means `504 timeout`. "Failed" means `500 internal` with `CHECK_FAILED`.

## Order of tasks

| Task                                                   | Agent                         | Depends on                   |
| ------------------------------------------------------ | ----------------------------- | ---------------------------- |
| 1. Failing tests: slow hooks                           | test-engineer                 | Q9, Q10, C3                  |
| 2. Asynchronous judging and check time                 | ts-engineer                   | 1                            |
| 3. Docs, step 2                                        | docs-keeper                   | 2                            |
| 4. Failing tests: stored reads and `prepare` on `:get` | test-engineer                 | step 2 merged, Q15, C4, C5   |
| 5. Stored reads                                        | ts-engineer                   | 4                            |
| 6. Failing tests: write responses and caching          | test-engineer                 | 5, Q12, C6                   |
| 7. Write responses, caching, docs of step 3            | ts-engineer, then docs-keeper | 6                            |
| 8. Failing tests: HTTP responses                       | test-engineer                 | step 3 merged, Q11, Q13, Q14 |
| 9. HTTP responses                                      | ts-engineer                   | 8                            |
| 10. Docs, step 4                                       | docs-keeper                   | 9                            |
| 11. Failing tests: actions and the whole-site check    | test-engineer                 | step 4 merged, Q11, C6       |
| 12. Actions, and no kind left to skip                  | ts-engineer                   | 11                           |
| 13. Docs, step 5                                       | docs-keeper                   | 12                           |

code-reviewer reads the diff after tasks 2, 5, 7, 9 and 12. A finding is fixed and read again before the next task starts. Step 1's reviews found these kinds of mistake: coverage taken from the definition's address instead of the called one, a malformed answer that was also late, a side door that skipped judging, and a guard no test failed without.

## Step 2: slow hooks

**Files:** `src/siteChecks.ts`, `src/invoke.ts`, `src/core.ts`, `src/verbs.ts`, `src/types.ts`. Tests: `test/siteChecksAsync.test.ts` (new), `test/siteChecksOption.test.ts`, `test/siteChecksFunction.test.ts`, `test/siteChecksPrepare.test.ts`, `test/siteChecksHttp.suite.ts`.

### Behavior

1. `judge` (siteChecks.ts l.505) returns a value or a promise of one. Its loop stays synchronous until a hook returns a thenable, waits for it, and goes on with the next hook. Hooks run one after another, since the first refusal ends the step. The five places in `invoke.ts` that use its answer (l.1180, 1183, 1340, 1357, 1400) wait for it.
2. A settled value must be a boolean. Anything else, a rejection, and a thenable that throws are `500` with the log line of a hook that throws.
3. Judging ends at `min(frameEnd + siteCheckTimeMs, until)`. The guest's limit does not move.
4. `judge` owns one deadline from `startDeadline`, ending when judging ends. It is made the first time a hook reads `signal` or returns a promise. When judging is done its timer is cleared and its signal aborts, as at the end of a request, so nothing a hook left running outlives the answer. A `signal` first read after that is already aborted and starts no timer. Promises wait through its `gate`, which already handles a rejection that comes after the limit. The `signal` of a check is this deadline's, in place of the request's.
5. A hook still pending at the end gives `504` and one log line with the entry's index and scope, "did not finish in time". It holds no content.
6. A synchronous hook costs what it does now plus one microtask per judged result. It starts no timer and makes no `AbortController` unless it reads `signal`.
7. The startup refusal of an `async` `check` goes. `siteCheckTimeMs` is checked beside `requestTimeoutMs`. A value without `siteChecks` is allowed and has no effect.

While a hook is pending, the guest has ended and no import of the frame is answered. Held writes stay in memory and lock nothing. The commit decides each one again on a fresh read, so a slow check widens the window in which a shared property answers `409`. The admission slot stays taken. By default a caller holds 8 calls, and all anonymous callers together hold 8, so while a model hangs they get 8 answers of `504` per limit and refusals beyond that. A root's worker is free. A parent's worker, or its suspended instance where JSPI is used, waits as for any slow child. Idempotency and webhook leases outlast the request deadline and need no change.

A covered child gets no more time than its parent has left, because the draft gives one deadline to a tree and the drivers enforce the parent's limit. The parent's deployer sets `wall_ms`, so the site cannot fix this from its side. The README says so and tells hooks to remember verdicts by content.

A verb or a caller that makes a hook slow holds its own share for longer and gains nothing else: no import is open, and nothing held is written before the verdict.

### Task 1: failing tests

| Test     | Case                                                                                                                              | Expected                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| S1       | a check returns a promise of `true`, of `false`; an `async` function; a thenable that is not a `Promise`                          | `200` with the same bytes; refused; both accepted at startup                             |
| S2       | an async check at `club/rules:pick`, a sync one at `/`; the first refuses                                                         | order kept; after a refusal the second is not called                                     |
| S3       | a promise that rejects, or settles to `undefined`, `1` or `"true"`; a thenable whose `then` throws                                | failed; one log line; the exception's text is not in the body; no unhandled rejection    |
| S4 (Q9)  | a check that never settles; one that rejects, and one that settles to `true`, after the limit                                     | late at 2,000 ms and not before; one log line without the marker; no unhandled rejection |
| S5       | the promise settles to `true` when the clock is past the end and no timer has fired (`skew`)                                      | late                                                                                     |
| S6       | `signal` read by a sync check, by a pending check at the limit, and after an answer that was in time                              | not aborted; aborted; aborted with an `AbortError`                                       |
| S7       | `setTimeout` calls in a request with a sync check that does not read `signal`, and without the option                             | the same number                                                                          |
| S8 (Q10) | the P6 cases with a promise: a predicate settles to `true`, `false`, `1`, rejects, hangs; its second argument                     | `200`; refused; failed; failed; late; an object with a live `signal`                     |
| S9 (C3)  | `siteCheckTimeMs` of -1, 1.5, `"5"`, `NaN`, 30,001; of 0 and 30,000; 5,000 without `siteChecks`                                   | `TypeError` that names the option; starts; starts                                        |
| S10 (C3) | 5,000: the check settles 6,900 ms and 7,000 ms after the call; the runner's `deadlineMs`                                          | `200`; late; at most 2,000                                                               |
| S11 (Q9) | 5,000 with `requestTimeoutMs` 3,000; a hung check on a child whose parent has 1,000 ms left                                       | late at 3,000 ms with `TIMEOUT_DETAIL`; the parent's `504` at 1,000 ms                   |
| S12      | an async check on a raised error, plain and on a `prepare` route; on a native function; through `call_function` and `core.invoke` | accepted, refused and late as for a function                                             |
| S13      | `admission` of one call per caller, a check pending; a second call; a third after the check settles                               | the share's own refusal; `200`                                                           |

- [ ] Change O3 (an `async` check starts), the promise rows of F10 and P6, and the `signal` assertion where it names the request's. Add one async check to the HTTP suite.
- [ ] Write the file and run it. S7 passes before the change. The others fail.

### Task 2: asynchronous judging and check time

- [ ] Build the behavior above in `judge` and its callers, then the option and its place on `VerbsCtx`.
- [ ] Widen the types: `check` and `accept` may return a promise, `accept` takes `{ signal }`, `CoreOptions.siteCheckTimeMs`.
- [ ] Run the site check files, then lint, typecheck and the package's tests.

### Task 3: docs

- [ ] README "Site checks": slow hooks with a short example that remembers verdicts by content and passes `signal` to its call, `siteCheckTimeMs`, the parent's limit, the rows for `signal` and `504`. CHANGELOG. A line in ADR 0036 (the slot is held while a result is judged). Say that a check that pays per call must remember its verdicts and limit its own calls to the model, and that a site owner can add outside limits, such as a rate limit in front of the server.

## Step 3: stored objects

**Files:** `src/objects.ts`, `src/siteChecks.ts`, `src/core.ts`, `src/verbs.ts`, `src/types.ts`, `src/texts.ts`. Tests: `test/siteChecksObject.test.ts`, `test/siteChecksWrite.test.ts` (new), `test/siteChecksOption.test.ts`, `test/siteChecksHttp.suite.ts`.

### Every place that sends a stored value to a client

| Place                                                                                | Code                                 | What it does after step 3 |
| ------------------------------------------------------------------------------------ | ------------------------------------ | ------------------------- |
| `GET` and `HEAD` on an object path, its `200`, `304` and tag                         | `get`, objects.ts l.398              | judged                    |
| the same read with accessors on and no `:get` or `:list` resolving                   | core.ts l.877                        | judged by the same code   |
| MCP `get_object`                                                                     | mcp.ts l.159                         | judged by the same code   |
| the body and tag of a `PUT` response, the echo to a writer who may not read included | `put`, objects.ts l.825              | judged after the write    |
| a read under a secrets mount (`version` and other members, never `value`)            | the same `get`                       | judged                    |
| `?meta=policy` and `?meta=access`                                                    | not served: answered as a plain read | judged                    |
| any verb's answer, an accessor's included                                            | `frameBody`                          | judged under its own kind |

These send none: `DELETE`, `OPTIONS`, a policy-only `PUT` (`204`), `:seal` (a minted version), a `412`, quota details, `/act/modules`, verb metadata and discovery. `list_objects` is `501`. The adapters pass the core's answer on.

### Behavior

1. The registry moves to `ObjectsCtx`, so it is built before `objectsCtx` (core.ts l.477). `siteChecks.ts` and `objects.ts` import functions from each other, and neither may call the other while loading.
2. In `get`, after `represent` and before the tag, look up `<path>:get` and judge the bytes that would be sent as kind `object`. `value` is parsed from those bytes, so a hook never holds the store's object. `404` and `503` come first. Refused, failed and late replace the answer, so none of them can be a `304` or a `412`.
3. Judging a read or a write's response ends at `min(start + 2,000 ms + siteCheckTimeMs, request deadline)` (C4). A late read is the `504` that a read past the request deadline gets.
4. `put` judges after the write has landed, only where the response would carry members. If a hook refuses, fails or is late, the write stands. The answer is `201` or `204` with no body, `Content-Type` or `ETag`, and one log line names the path through `logSafe` and no content.
5. `prepare` on a `:get` route starts. After authorization, a read that storage would answer is refused and the hook is not called. A `:get` accessor that is eligible, or a `:list` one that answers a bare read, is prepared like any function. A write's response leaves its representation out.
6. In the object branch of core.ts (l.871) an answer on a covered path without `Cache-Control` gets `private` and `Vary`, also where the site skips `objects`.
7. `skipsErrors` becomes the set of kinds a check skips. `objects` leaves `UNCHECKED`.

An attacker who may write an object can make it unreadable by storing refused content. That holds for a writer whom a declaration limits to one member, because the contract judges the whole representation. They gain no read and no write. A hook can admit the owner by `caller` so the object can be repaired. An anonymous reader decides how often the hook runs, and admission does not count object reads. A covered read of a 1 MiB object took about 0.2 s of the thread on a laptop, against 0.11 s unchecked.

### Task 4: failing tests for reads

| Test      | Case                                                                                                                                       | Expected                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1        | an accepted `GET` and `HEAD`                                                                                                               | the bytes and `ETag` of a rig without the option, `private` and `Vary`; one result with `kind` "object", `route` "pets/fido:get", `application/json`, `value`, `strings`, `bytes`; no `code` or `status` |
| G2        | refused: `GET`, `HEAD`, `GET ?meta=policy`                                                                                                 | refused, private; `HEAD` without a body                                                                                                                                                                  |
| G3        | refused, with `If-None-Match` of the old tag and `*`, and with a wrong `If-Match`; accepted with the same fields                           | refused each time; `304`, `304`, `412`                                                                                                                                                                   |
| G4        | no object; a caller who may not read; a store that throws; a policy that cannot be parsed                                                  | `404`, `404`, `503`, `503`; check not called                                                                                                                                                             |
| G5        | a declared member that only alice may read; a member inherited from an ancestor; a shared one                                              | each caller's hook sees what that caller would get                                                                                                                                                       |
| G6 (C4)   | the check throws; assigns into `value`; hangs; hangs with `siteCheckTimeMs` 5,000; with `requestTimeoutMs` 1,000                           | failed; failed; late at 2,000 ms; at 7,000; at 1,000                                                                                                                                                     |
| G7        | scopes `under: "/"`, `under: "pets"`, `route: "pets:get"`, `route: ":get"`; and `route: "pets:list"`, `route: "pets:pick"`, `under: "pet"` | `/act/pets/fido` covered by the first four alone                                                                                                                                                         |
| G8        | a check that skips `objects`, alone and beside one that does not                                                                           | not called; `private` still set; the other judges                                                                                                                                                        |
| G9        | accessors on: none stored; a `:get` function stored, then deleted; a `:list` function under `route: "pets:get"`                            | kind "object"; kind "function" once, then "object"; judged once                                                                                                                                          |
| G10       | MCP `get_object`: accepted, refused, late; `/modules`                                                                                      | the object; `isError` with `result-refused`; with `timeout`; not judged                                                                                                                                  |
| G11       | an object under a secrets mount                                                                                                            | judged; the secret is in no `bytes` or `strings`                                                                                                                                                         |
| G12       | a stored member of 64 levels (65 with the object); a lone surrogate; `9007199254740993`                                                    | refused, check not called; the same; accepted                                                                                                                                                            |
| G13       | a function reads a refused object and returns part of it                                                                                   | the read succeeds; the function's answer is judged                                                                                                                                                       |
| G14 (Q15) | `prepare` on `pets:get`, accessors off: `GET`, `HEAD`, `get_object`; a missing or unreadable object                                        | refused, hook not called; `404`                                                                                                                                                                          |
| G15 (Q15) | the same with accessors on: an eligible `:get`; a `text/plain` one; the accessor deleted; an eligible `:list`                              | prepared, `200`; refused; refused; prepared                                                                                                                                                              |
| G16       | startup: a check that does not name `objects`                                                                                              | starts, if it names the other two where asked                                                                                                                                                            |
| G17 (C5)  | nine reads by anonymous callers, all held by a pending check                                                                               | all nine reach the check                                                                                                                                                                                 |

- [ ] Change O8 and O9. Write the file and run it. The rows that need a check to judge objects fail at startup before the change, G4 and G13 among them.

### Task 5: stored reads

- [ ] Behavior 1 to 3, 5 for reads, 6 and 7. Run the site check files, `objects`, `accessors` and `mcp` tests, then the package.

### Task 6: failing tests for write responses and caching

| Test     | Case                                                                                                                  | Expected                                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| W1       | an accepted create and update                                                                                         | `201` and `200` with body and `ETag` as without the option                                                              |
| W2 (Q12) | a refused create and update                                                                                           | `201` and `204`, no body, `Content-Type` or `ETag`; the store holds the write; one log line with the path and no marker |
| W3       | the check throws; hangs                                                                                               | the same answers, the second at 2,000 ms; the throw also writes its own line                                            |
| W4       | the store as the hook sees it                                                                                         | the write has landed before the hook is called                                                                          |
| W5 (Q12) | a writer who may not read, accepted and refused                                                                       | `200` with the echo; `204`                                                                                              |
| W6 (C6)  | a policy-only `PUT`, `:seal`, `DELETE`                                                                                | as without the option; check not called                                                                                 |
| W7       | `PUT` on a refused object with `If-Match` of the stored tag, and of another                                           | `204`; `412`, check not called                                                                                          |
| W8       | a `PUT` refused with `400`, `403`, `409`, `413` or `429`; a lost store answer                                         | the same status and code; check not called                                                                              |
| W9 (Q15) | `PUT` where `prepare` covers `:get`                                                                                   | `201` and `204` without a representation; hook not called                                                               |
| W10      | `Cache-Control` and `Vary` on a covered path: `200`, `304`, `404`, `405`, `412`, `PUT`, `DELETE`; on an uncovered one | set; header for header as without the option                                                                            |

- [ ] Write the file and add object rows (`GET`, `HEAD`, conditional `GET`, `PUT`) to the HTTP suite. W6 to W8 and W10 pass before the change.

### Task 7: write responses, caching and docs

- [ ] ts-engineer: behavior 4, and 5 for writes. Run the same files, then the package.
- [ ] docs-keeper: README skip table, result table, the time of a read, a write's response, `prepare` on `:get`, hooks that pay per call. Reads of stored objects take no admission slot, so repeat there that such a hook remembers its verdicts and limits its own model calls, and that the owner can add outside limits. CHANGELOG, with the note that public objects under a check leave shared caches. Lines in ADR 0005 and ADR 0039.

## Step 4: HTTP responses

**Files:** `src/invoke.ts`, `src/siteChecks.ts`, `src/http.ts` or `src/frame.ts` (the decoded file name), `src/types.ts`. Tests: `test/siteChecksResponse.test.ts` (new), `test/siteChecksOption.test.ts`, `test/siteChecksHttp.suite.ts`.

### Behavior

1. After `fr.outcome` (invoke.ts l.1348) and the refused setters, an HTTP verb's answer is judged once, before the return at 400 or more (l.1350) and before the commit. A root, a composed child, an MCP call and `core.invoke` all pass here.
2. The kind is `response` whatever the verb's own kind. `status` is the one that will be sent. `mediaType` is the type the verb set, else its `produces`, through `outputHeaders`. `headers` and `strings` follow Q13 and Q14. The 12 MiB cap applies at every status.
3. No body gives no `value` and adds nothing to `strings` (Q11). A JSON type with other bytes that are not one strict value is refused at every status.
4. Refused, failed and late discard every write, since an HTTP verb's writes are all held, and store nothing under an idempotency key. The tag and preconditions of an HTTP function are computed later, from an accepted answer.
5. For a webhook delivery `hook.accept` stays unset on those three outcomes, so the claim is released and the sender gets `422`, `500` or `504`. A provider may send the delivery again, and the verb then runs again. `caller` is the principal that sent the request.
6. The commit of writes to other objects stops at the frame's end (objectImport.ts l.714). Where judging used extra time, that end moves to the end of judging.
7. `responses` leaves `UNCHECKED`.

An attacker who controls the verb chooses status, body and four headers, and each reaches the hook. The declared `Vary` names come from the host's own list. An attacker who can make a delivery's answer be refused causes redeliveries, each charged to the owner's webhook share.

### Task 8: failing tests

| Test     | Case                                                                                                          | Expected                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| H1 (Q13) | an HTTP action and an HTTP function answer `200` JSON with a `Content-Language` and an ASCII file name        | sent as without the option; `kind` "response" for both, `status`, frozen `headers` with lower-case names, `value`, `strings` in order; no `code` |
| H2 (Q13) | the marker in the body; in `filename`; in an encoded `filename*`; in `Location` with `303`                    | refused each time, with none of the verb's headers                                                                                               |
| H3       | the verb answers `404` and `422` with the marker, and without                                                 | refused; its own status and body                                                                                                                 |
| H4 (Q11) | `204`, `303` and `202` without a body                                                                         | judged with no `value`; sent as set                                                                                                              |
| H5 (Q14) | `image/png` bytes; text with another charset; both with a marked file name                                    | `strings` is `null`; the name is in `headers`                                                                                                    |
| H6       | a JSON type with malformed bytes at `200` and at `422`; 12 MiB and one byte at `200` and `404`                | refused, check not called; `500 internal`                                                                                                        |
| H7       | the verb writes its own object and two others; the check accepts, refuses, throws, hangs                      | all three written; none; none; none                                                                                                              |
| H8       | the same, wall limit 1,000 ms, `siteCheckTimeMs` 5,000, the check takes 1,500 ms                              | all three written                                                                                                                                |
| H9       | an HTTP function: `HEAD`, and `If-None-Match` with the old tag after the rule tightened                       | `422` without a body; refused, never `304`                                                                                                       |
| H10      | a parent composes a refused HTTP child that answered `200`, and one that answered `404`                       | the parent receives `result-refused` both times                                                                                                  |
| H11      | `call_function` and `call_action` over MCP; `core.invoke`                                                     | `isError` with the code; `{ ok: false, status: 422, code: "result-refused" }`                                                                    |
| H12      | a verified delivery whose answer is refused, whose check throws, hangs; one that answers `404` and is refused | `422`, `500`, `504`, `422`; nothing written; the claim is released once                                                                          |
| H13      | the same delivery again, now accepted; then once more                                                         | the verb runs and answers; the duplicate's answer as today, check not called                                                                     |
| H14      | an HTTP action with an `Idempotency-Key`, refused, then accepted, then repeated                               | the verb runs twice; the repeat is replayed and not judged                                                                                       |
| H15      | a check that skips `responses`; startup without naming it                                                     | not called, sent as set; starts if it names `actions`                                                                                            |

- [ ] Write the file and add an HTTP action and a `404` to the HTTP suite. The `skip` half of H15 passes before the change.

### Task 9: HTTP responses

- [ ] Build the behavior above. Run the site check, `http`, webhook and idempotency files, then the package.

### Task 10: docs

- [ ] README result table (`status`, `headers`), what `strings: null` means for headers, webhook redelivery. CHANGELOG. Lines in ADR 0011 section 8 and ADR 0032 section 6.

## Step 5: actions

**Files:** `src/invoke.ts`, `src/siteChecks.ts`, `src/types.ts`. Tests: `test/siteChecksAction.test.ts`, `test/siteChecksGoal.test.ts` (new), `test/siteChecksOption.test.ts`, `test/siteChecksHttp.suite.ts`.

### Behavior

1. `judged` (invoke.ts l.1060) takes an action's output as kind `action`, on the uploaded and the native path, before `objects.pending()` and the commit. The 12 MiB cap applies. No body follows Q11.
2. A refused, failed or late answer commits nothing the frame holds: writes to its own object and to shared properties.
3. These stay: `setAt` and `removeAt` on other objects, every `setAtIf`, a child action that finished, and what a native handler did outside its context. The answer does not say so. The README does.
4. A claim under `Idempotency-Key` is released and a retry runs the action again. A replay repeats the approved answer without judging.
5. `UNCHECKED` and its startup refusal go. `skip` is optional and may still name any kind.

An attacker who controls an action can still have written to other objects before the refusal, within the authority the action ran with. That is no more than without checks.

### Task 11: failing tests

| Test     | Case                                                                                                                                                    | Expected                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A1       | an accepted uploaded and native action                                                                                                                  | `200`, the same bytes; `kind` "action"; `private`                                     |
| A2       | an action sets its own object, a shared property, another object by `setAt` and by `setAtIf`, and calls a child action that writes; refused             | `422`; the first two unchanged; the last three written                                |
| A3       | the same with a check that throws, and one that hangs                                                                                                   | failed; late; the same store                                                          |
| A4       | a native action sets its object and changes a host variable; refused                                                                                    | `422`; the object unchanged; the variable changed                                     |
| A5 (Q11) | no bytes, declared JSON and `text/plain`                                                                                                                | judged with no `value` and an empty `strings`; accepted, `200` and the write is there |
| A6       | JSON with other malformed bytes; 12 MiB and one byte                                                                                                    | refused, check not called; `500 internal`; nothing committed                          |
| A7       | an `Idempotency-Key`: refused, then accepted, then repeated; a second request while a check is pending; the ledger given to a core with a stricter rule | runs twice, then replays unjudged; `409` as today; the old answer is replayed         |
| A8       | a parent catches a refused child action, and one passes it on                                                                                           | the parent's own answer, judged; `422 result-refused`                                 |
| A9       | another writer changes the object while a check is pending; the same for a shared property                                                              | both writes are in the object; `409 conflict`                                         |
| A10      | accessors on, `PUT /act/pets/fido` taken by `:update`, refused                                                                                          | `422`; `route` "pets/fido:update"; the object unchanged                               |
| A11      | an action that runs as its owner; `call_action`; `core.invoke`                                                                                          | `caller` is the original; `isError`; `{ ok: false, status: 422 }`                     |
| A12      | O9 again: every scope without `skip`, and with every name                                                                                               | starts                                                                                |
| A13      | `list_objects` over MCP, and the feature list                                                                                                           | `501`; no event stream. The test's name says that serving either needs a check first. |

`siteChecksGoal.test.ts` has one core with accessors, MCP, HTTP verbs, webhooks, idempotency and one check on `/`, without `skip`, that refuses the marker or `strings === null`. No status, header or body of any answer may hold the marker, and each answer is `422` unless noted.

| Exit     | Cases                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| function | `GET`, `HEAD`, old tag, inherited address, composed child passed on, `call_function`, `core.invoke`, native |
| error    | thrown code and text, refused setter, a child's error passed on, native `VerbError`                         |
| object   | `GET`, `HEAD`, old tag, `?meta=policy`, `get_object`, accessors on; `PUT` create `201` and update `204`     |
| response | body, each header, `404`, binary body, webhook delivery, HTTP child                                         |
| action   | uploaded, native, by accessor, `call_action`, with an `Idempotency-Key`                                     |

- [ ] Write both files and add an action to the HTTP suite. A12 fails at startup before the change, and so does the whole goal file.

### Task 12: actions, and no kind left to skip

- [ ] Build the behavior above. Run the site check, idempotency, native and accessor files, then the package and `pnpm test` from the root.

### Task 13: docs

- [ ] README: replace "What a check does not see" with what is outside the contract, drop `skip` from the first example, add what a refused action leaves written. `docs/authoring-verbs.md` l.409. CHANGELOG, with the note to remove old `skip` names. A line in ADR 0029 section 4. ADR 0049: status, and the rulings with their date.
