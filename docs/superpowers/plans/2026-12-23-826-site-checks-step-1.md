# Site checks, step 1 (#826): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `createCore({ siteChecks })` holds every function answer and raised error at a covered address to the site's rules, with `prepare` and a synchronous `check`.

**Spec:** the [shared contract](https://github.com/restact/restact/blob/main/USAGE-CONSTRAINTS.md#shared-contract-for-embedding-applications) at restact/restact e0c63157, called "the contract" below. It wins over this plan. The choices it leaves to this host are in [ADR 0049](../../decisions/0049-site-checks.md).

**Issue:** https://github.com/restact/restact-js/issues/826, step 1 of its build order. One pull request, "Part of #826".

**Runtimes:** all that `@restact/core` runs on. No driver, adapter, wire or dependency change.

**Line numbers** are of `packages/core/src` at bd184811.

## Rulings

Nathan Byrd approved every reading below on 2026-12-23, C1 and C2 included. The contract carries Q1 to Q8 and C1 through https://github.com/restact/restact/pull/367. A test that depends on a point carries its number.

| #   | Question                                                                                                                                                                                       | Ruling                                                                                               | Tasks |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----- |
| Q1  | The contract names `kind` and says a result has a media type. It gives neither the values of `kind` nor the member's name.                                                                     | `kind` is `"function"` or `"error"`, singular as in the contract's table. The member is `mediaType`. | 1, 3  |
| Q2  | "Each result has its `bytes` and media type". What are they for an error?                                                                                                                      | The message in UTF-8 and `text/plain; charset=utf-8`. No `value`.                                    | 3     |
| Q3  | One row skips the hooks for a host limit. Another keeps "a refusal the host raised in this call tree" after the hooks accept. Do the hooks run when a verb lets out a refusal it was handed?   | Yes, at each covered address the refusal leaves. They are skipped for a failure of the frame itself. | 3     |
| Q4  | A check refuses an uncaught script error. "Discard the entire result", but checks do not apply to `restact_failure`, and the draft requires that member for a caller who may replace the code. | The `422 result-refused` keeps `restact_failure` for that caller.                                    | 3     |
| Q5  | The contract lists what strict JSON rejects and names no nesting depth. `parseJson` refuses more than 64 levels.                                                                               | More than 64 levels is a malformed answer. The contract should state one depth for both servers.     | 1     |
| Q6  | No row covers a replacement input that is too large or cannot be serialized.                                                                                                                   | Over the input cap: `413 payload-too-large`. Not serializable: `500 internal`.                       | 5     |
| Q7  | A refused response setter answers `500 invalid-verb-response`, and its detail can hold a header name of up to 64 characters that the verb chose. Is it a result?                               | Yes, an error with that code and detail.                                                             | 3     |
| Q8  | "Mark every response from a covered address `Cache-Control: private`". Does that hold for a kind the site skips, such as a public stored object under `/`?                                     | Verb routes now. Stored objects with step 3.                                                         | 1     |

Two more choices, both approved:

- **C1.** `skip` is asked only for kinds the scope can cover. `{ route: "club/rules:pick", check }` must name `actions`, and `responses` when `httpVerbs` is set. It need not name `objects`.
- **C2.** A covered function's output is held to 12 MiB, and a larger one is `500 internal`. The core has no cap for uploaded verbs today.

## Behavior

### Texts (`texts.ts`)

| Name                  | Text                                                       | Used for                                            |
| --------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| `RESULT_REFUSED`      | the site's rules refused this result                       | every `422 result-refused`                          |
| `CHECK_FAILED`        | the server could not check this result                     | `500` from a hook, before or after the guest        |
| `VERB_RAISED`         | the verb raised an error                                   | a raised error on a `prepare` route                 |
| (built from the code) | the verb returned `<code>`, a code only the server attests | the same, when the verb itself returned such a code |

An output over the cap reuses `NATIVE_TOO_LARGE`.

### Steps of a covered frame (`frameBody`)

A frame with no registry, or with no registration at its address, runs none of these.

1. **Look up** the registrations once the definition is resolved (after line 626). An absent definition keeps its `404`.
2. **Target test**, only where a `prepare` applies: after `o.admit` (line 831), before the declared-length check. An ineligible target (ADR 0049 section 7) is `422 result-refused`. The method, execute, hold, cycle and depth refusals come first.
3. **Prepare**, after the input is read and charged (line 933). Run the hooks one after another, deepest path first. The first that refuses or fails ends the step. The input comes from the closest hook that gave one. Charge it with `slot.need`. The byte limit is the smallest given.
4. **Run** with the wall limit less the time preparation took. The same reduced limit replaces `own` where a component's limit is measured again (line 1169).
5. **Judge the output** of a function that is not an HTTP verb: in the `out.ok` branch before `objects.pending()` (line 1260), and on the native path before the same call (line 1091). In this order: the 12 MiB cap, the byte limit, the strict parse for a JSON type, then checks and predicates in the walk's order. Return the original bytes.
6. **Judge an error** the verb raised or let out, before `settledAnswer` (lines 1090 and 1291), and a refused setter (line 1245). Predicates do not run on errors. On a `prepare` route then replace the code and message.

Read the clock before the first hook and after each one. Past the frame's end the answer is `treeTimeout(ctx)`, whatever the hook returned.

### Outcome of an error on a `prepare` route

| The settled error                                                        | Status and code     | Detail           |
| ------------------------------------------------------------------------ | ------------------- | ---------------- |
| `invalid-input`, `forbidden`, `not-found`, `conflict`, raised            | unchanged           | `VERB_RAISED`    |
| a code only the server attests, raised by the verb                       | `422 invalid-input` | names that code  |
| `verb-not-deployed`, raised                                              | `404 not-found`     | `VERB_RAISED`    |
| any other code, raised here or by a called verb, `script-error` included | `422 invalid-input` | `VERB_RAISED`    |
| `result-refused`, passed on                                              | unchanged           | `RESULT_REFUSED` |
| one of the four host texts below, passed on                              | unchanged           | unchanged        |
| any other refusal the host raised, passed on                             | unchanged           | `VERB_RAISED`    |

The four texts are `CALLER_FULL`, `WEBHOOK_FULL`, `TOO_LARGE` and `FAILED`: the root adds "the verb may have written" to them.

`restact_failure`, a retry hint and the quota's `errors` stay, since only the host writes them.

## File map

| File                                                     | Change                                                                                                                                                                        |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/siteChecks.ts` (new)                                | registration check, coverage walk, result objects, judging, preparation and the scoped read                                                                                   |
| `src/types.ts`                                           | `CoreOptions.siteChecks` and the exported hook types                                                                                                                          |
| `src/core.ts`, `src/verbs.ts`                            | build the registry after `http` is known; carry it on `VerbsCtx`                                                                                                              |
| `src/invoke.ts`                                          | the six steps above; `Place.by` becomes the original `Principal`; `serveInvoke` header; the extra `:get` lookup for a `:list` accessor; the mark on a called verb's own error |
| `src/settle.ts`, `src/native.ts`                         | which outcomes a verb raised; `result-refused` reserved                                                                                                                       |
| `src/texts.ts`                                           | the texts above                                                                                                                                                               |
| `test/siteChecks*.ts` (new), `test/dataPlane.helpers.ts` | tests; the rig gains `siteChecks?: unknown`, passed on as `nativeVerbs` is                                                                                                    |

## Order

| Task                                                | Agent         | Depends on         |
| --------------------------------------------------- | ------------- | ------------------ |
| 1. Failing tests: registration and function answers | test-engineer | Q1, Q5, Q8, C1, C2 |
| 2. Registry, coverage and output checks             | ts-engineer   | 1                  |
| 3. Failing tests: raised errors                     | test-engineer | 2, Q2, Q3, Q4, Q7  |
| 4. Error checks and the reserved code               | ts-engineer   | 3                  |
| 5. Failing tests: `prepare`                         | test-engineer | 4, Q6              |
| 6. Preparation, the scoped read and predicates      | ts-engineer   | 5                  |
| 7. Docs and records                                 | docs-keeper   | 6                  |

code-reviewer reads the diff after tasks 2, 4 and 6. A finding is fixed and read again before the next task starts.

## Setup and commands

```sh
cd /home/cognitivegears/code/restact-js-wt-826
pnpm install --frozen-lockfile
pnpm exec node -v                             # must print v22.23.4
node packages/runner/scripts/ensure-gen.ts
cd packages/core
node --test test/siteChecksOption.test.ts     # or the file the task names
```

Each implementer finishes with `pnpm lint`, `pnpm typecheck` and `pnpm --filter @restact/core test` from the root. Send long output to a file and read it with `grep -nE '^# (tests|pass|fail)|^not ok' FILE | tail -50`.

## Shared fixture

`test/siteChecks.helpers.ts`, written in Task 1:

- `recorder(verdict)` returns a `check` that keeps a plain copy of each result it was given, and the list of copies. `verdict` is a value or a function of the result.
- `SKIP = ["objects", "actions"]`, and with `"responses"` for a rig with `httpVerbs`.
- `refusedResult(res, verb)` asserts `422`, `result-refused`, the `RESULT_REFUSED` detail and no `ETag`, and that the body does not hold a marker text the test passes.
- Uploaded verbs run on `composeRig` and `prog` from `compose.helpers.ts`. A JSON function needs JSON in `out`, since a script declares `application/json` by default.
- Time is `clock(t)` from `deadline.helpers.ts`. No test sleeps.
- `console.error` is mocked in every test where a hook fails.

## Tasks

### Task 1: failing tests for registration and function answers

**Files:** `test/siteChecks.helpers.ts`, `test/siteChecksOption.test.ts`, `test/siteChecksFunction.test.ts`, `test/dataPlane.helpers.ts` (one option).

Every refusal in O1 to O9 is a `TypeError` from `createCore` that names the entry's index and the member.

| Test    | Case                                                                                                                                                                                                                             | Expected                                                                                                                 |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| O1      | `siteChecks` is an object, a string, `null`; an entry is `null`, an array, a class instance                                                                                                                                      | refused                                                                                                                  |
| O2      | an unknown member (`revision`, `chek`); no scope; both scopes; no hook; two hooks; a hook that is not a function                                                                                                                 | refused                                                                                                                  |
| O3      | `prepare` with `under`; `prepare` with `skip`; `filter`; an `async` `check`                                                                                                                                                      | refused; the last two say what is not available yet                                                                      |
| O4      | `route`: `"club"`, `"club:"`, `"club//x:pick"`, `"a/{id}:pick"`, `"a/*:pick"`, `"@x:pick"`, `"a:onPlay"`, `5`, one over `maxPathBytes`                                                                                           | refused                                                                                                                  |
| O5      | `under`: `""`, `"club/"`, `"a//b"`, `"a/../b"`, `"a/{id}"`, `"a/*"`, `"@x"`, `"club:pick"`, `5`                                                                                                                                  | refused                                                                                                                  |
| O6      | `skip`: a string, `["functions"]`, `["object"]`                                                                                                                                                                                  | refused                                                                                                                  |
| O7      | `prepare` on `club/rules:plan` and on `/club/rules/:plan`                                                                                                                                                                        | refused as a repeat. Two checks on one scope are accepted.                                                               |
| O8      | `prepare` on `club:get`                                                                                                                                                                                                          | refused                                                                                                                  |
| O9 (C1) | `check` with `skip` one name short, for: `under: "/"` (objects, actions); the same with `httpVerbs` (and responses); `route: "x:pick"` (actions); the same with `httpVerbs` (and responses); `route: "x:get"` (objects, actions) | refused, naming the missing kind. The full list starts, and so does a list that adds `listings` and `events`.            |
| O10     | each member is a counting getter; the list, an entry and `skip` are changed after `createCore`                                                                                                                                   | each getter read once; behavior unchanged                                                                                |
| O11     | `siteChecks` absent and `[]`                                                                                                                                                                                                     | the same discovery document and the same `GET`, `POST` and `/mcp` answers as a rig without the option, header for header |

Function answers. Unless a row says otherwise the check is `under: "/"` and the call is `GET /act/club/rules:pick`.

| Test     | Case                                                                                                                                                                                                                                                                           | Expected                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1 (Q1)  | accepted JSON with inner spaces                                                                                                                                                                                                                                                | `200`, the same bytes. One result: `kind` "function", `route` "club/rules:pick", `mediaType` "application/json", `value`, `strings`, `bytes`, `caller`, an `AbortSignal`; no `code` or `message` member. |
| F2       | refused                                                                                                                                                                                                                                                                        | `refusedResult`; `Cache-Control: private`                                                                                                                                                                |
| F3       | `HEAD`, accepted then refused                                                                                                                                                                                                                                                  | `200` with the `GET`'s `ETag`; `422` without a body                                                                                                                                                      |
| F4       | take the `ETag`, make the check refuse, send `If-None-Match` with the tag and with `*`                                                                                                                                                                                         | `422` both times, never `304`                                                                                                                                                                            |
| F5       | `under: "club/rules"`; `route: "club/rules:pick"`; `route: ":pick"`. Call `club/rules:pick`, `club/rules/unstored:pick` (inherited, no object), an override at `club/rules/x:pick`, `club/rules:other`, `club:pick`, `clubhouse:pick`, `club%2Frules:pick`, `club/rules/:pick` | covered exactly as the contract's scope table says                                                                                                                                                       |
| F6       | five checks at `/`, `:pick`, `club/rules` and twice at `club/rules:pick`, called at `club/rules/x:pick`                                                                                                                                                                        | order: `club/rules:pick` twice in registration order, `club/rules`, `:pick`, `/`. After a refusal no later check runs.                                                                                   |
| F7       | `text/plain`; `text/plain; charset=utf-16`; `text/plain` with invalid UTF-8; a byte order mark in `text/plain`; `application/vnd.x+json`; an illegal stored type                                                                                                               | `strings` is the text; `null`; `null`; the mark is kept; `value` is present; `mediaType` is `application/octet-stream`                                                                                   |
| F8       | a word written with JSON escapes, as a value and as a member name; numbers beside them                                                                                                                                                                                         | both decoded in `strings`; no number in it                                                                                                                                                               |
| F9 (Q5)  | JSON type with invalid UTF-8, a byte order mark, a repeated member, an escaped lone surrogate, `1e400`, two values, no bytes, 65 levels                                                                                                                                        | `422` each, check not called. `9007199254740993` is accepted and sent unchanged.                                                                                                                         |
| F10      | the check throws; returns `undefined`, `1`, `"true"`; returns a resolved and a rejected promise                                                                                                                                                                                | `500 internal`, `CHECK_FAILED`, one `console.error` line that holds the exception as a JSON string; the body does not hold it; no unhandled rejection                                                    |
| F11      | the first check writes into `bytes`; assigns into `value`                                                                                                                                                                                                                      | the sent bytes and the second check's `bytes` are intact; the assignment throws, so `500`                                                                                                                |
| F12      | the check moves the clock past the verb's limit and returns `true`; the clock is past it before the first check                                                                                                                                                                | `504 timeout`; the check is not called in the second case                                                                                                                                                |
| F13      | a script parent composes a refused child: catches it, passes it on; a native parent does the same through `ctx.compose`                                                                                                                                                        | the parent's own `200`; `422 result-refused`. The caught code is `result-refused`.                                                                                                                       |
| F14      | one parent calls the child twice                                                                                                                                                                                                                                               | the child is checked twice                                                                                                                                                                               |
| F15      | a refused native function; `core.invoke`; `call_function` over MCP                                                                                                                                                                                                             | `422`; `{ ok: false, status: 422, code: "result-refused" }`; `isError` with that code                                                                                                                    |
| F16      | `accessors: true`: a `:get` function and a `:list` function answer a bare `GET` and `HEAD`, with a check on `route: "pets:get"`                                                                                                                                                | both checked, once each                                                                                                                                                                                  |
| F17      | an action's output and an HTTP verb's answer, both skipped                                                                                                                                                                                                                     | sent as without the option; check not called                                                                                                                                                             |
| F18 (Q8) | `POST` to an action, a `404` and a `405`, at a covered and at an uncovered address                                                                                                                                                                                             | `private` on each covered answer; the uncovered ones as today                                                                                                                                            |
| F19      | a parent with `runs_as=owner` composes the child; the check clears `caller.claims`                                                                                                                                                                                             | `caller` is the original principal with roles and claims; a later call in the tree still has them                                                                                                        |
| F20      | the caller may not execute the verb; the verb is missing                                                                                                                                                                                                                       | `403` and `404` as today; check not called                                                                                                                                                               |
| F21 (C2) | an output of 12 MiB and one byte more                                                                                                                                                                                                                                          | accepted; `500 internal` with `NATIVE_TOO_LARGE`                                                                                                                                                         |

- [ ] Write the helpers and both files. Run them.
- [ ] Expected: O1 to O9 and F1 to F21 fail because the option is ignored, except the rows that assert unchanged behavior. No test fails on a type or import error.

### Task 2: registry, coverage and output checks

**Files:** `src/siteChecks.ts`, `src/types.ts`, `src/core.ts`, `src/verbs.ts`, `src/texts.ts`, `src/invoke.ts`.

- [ ] Build steps 1 and 5 of the frame, the registration check and the `serveInvoke` header.
- [ ] Replace `Place.by` with the original `Principal`. The executor context keeps receiving its `sub`.
- [ ] Copy the caller for a hook as `native.ts` does for a handler. Export that helper instead of writing a second one.
- [ ] Until Task 6 a call that a `prepare` covers is `422 result-refused` before the guest runs, so no commit on the branch lets one through.
- [ ] Run both files, then lint, typecheck and the package's tests.

### Task 3: failing tests for raised errors

**Files:** `test/siteChecksErrors.test.ts`. E6 and E12 use the Node pool, as `composeReal.test.ts` does, since only the real runner marks a pair it handed over.

| Test        | Case                                                                                                                                                 | Expected                                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| E1 (Q1, Q2) | a verb raises `oops` with a text; accepted, then refused                                                                                             | `422 oops` with its text; `refusedResult`. The result: `kind` "error", `code`, `message`, `strings` of both, no `value` member. |
| E2          | `skip` also names `errors`                                                                                                                           | the check is not called                                                                                                         |
| E3          | a verb raises `timeout`                                                                                                                              | the check sees `invalid-input` and the text that names `timeout`; accepted, `422 invalid-input`                                 |
| E4          | a script, a component and a native handler raise `result-refused` at an uncovered address, with a registry                                           | `422 invalid-input`, detail names the code                                                                                      |
| E5          | the same without a registry                                                                                                                          | `422 result-refused` with the verb's text                                                                                       |
| E6          | on the pool: a parent catches a child's refusal and throws it again; a parent throws the code with `RESULT_REFUSED` as its text and no refused child | `422 result-refused`; `422 invalid-input`                                                                                       |
| E7 (Q3)     | an uncovered child raises a marked word, and a covered parent lets it out                                                                            | checked at the parent, `refusedResult`                                                                                          |
| E8 (Q3)     | a covered parent lets out `not-declared`                                                                                                             | the check sees that code; accepted, `403 not-declared`                                                                          |
| E9 (Q4)     | a script throws a marked text; refused; read by the verb's owner and by another caller                                                               | the check sees `script-error` and the fixed text only; `422 result-refused`; `restact_failure` for the owner alone              |
| E10         | minted `trap`, `timeout`, `cpu-budget`, `memory-limit`, `unavailable` and `host-error`; a lost object read                                           | the answers of a rig without the option; check not called                                                                       |
| E11         | a native handler throws a `VerbError`; a plain `Error`; `ctx.unavailable()`                                                                          | checked; `500` and `503` as today, not checked                                                                                  |
| E12 (Q7)    | an HTTP verb raises an error; an HTTP verb sets a header with a marked name                                                                          | both checked although `responses` is skipped; refused, `422`                                                                    |
| E13         | an action writes its object and raises an error that is refused                                                                                      | `422`; the object is unchanged                                                                                                  |
| E14         | a verb raises `verb-not-deployed`; the check throws on an error; the check ends late                                                                 | `404 not-found`; `500`; `504`                                                                                                   |

- [ ] Write the file and run it. E5, E10 and the first part of E14 pass before the change. The others fail.

### Task 4: error checks and the reserved code

**Files:** `src/settle.ts`, `src/native.ts`, `src/invoke.ts`, `src/siteChecks.ts`.

- [ ] `settle` reports that an unminted outcome is the verb's own, and which attested code it replaced. It takes a flag that reserves `result-refused`, and `startNative` passes the same flag.
- [ ] A native result says whether the handler raised or let out the error, so `frameBody` can tell it from a host failure.
- [ ] `settledAnswer` marks an answer whose code a verb chose, in a `WeakSet` beside `hints` and `failures`. `composeImport` copies the mark to the parent's record entry.
- [ ] Build step 6 of the frame without the `prepare` replacement.
- [ ] Run the three files, then lint, typecheck and the package's tests.

### Task 5: failing tests for `prepare`

**Files:** `test/siteChecksPrepare.test.ts`, `test/siteChecksRead.test.ts`, `test/siteChecksHttp.suite.ts` with `packages/hono/test/siteChecks.test.ts` and `packages/express/test/siteChecks.test.ts`.

| Test    | Case                                                                                                                        | Expected                                                                                                                                                                            |
| ------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1      | a fixed list; the caller's input is kept                                                                                    | `200`; the guest got the caller's bytes. An ID off the list is `422`.                                                                                                               |
| P2      | `prepare` returns `null`                                                                                                    | `422`; the runner is not called                                                                                                                                                     |
| P3      | `input` is an array; `null`; `undefined`                                                                                    | the guest gets its JSON; `null`; the caller's bytes                                                                                                                                 |
| P4 (Q6) | `input` is cyclic, a `BigInt`, a function; its JSON is over 12 MiB                                                          | `500 internal`; `413 payload-too-large`; the runner is not called                                                                                                                   |
| P5      | `maxBytes: 512` with 512 and 513 bytes, white space counted; `maxBytes` of 0, 1.5, `"512"`, `NaN`                           | accepted; `422` with the predicate not called; `500` before the guest                                                                                                               |
| P6      | `prepare` throws; returns `undefined`, `true`, `{}`; the predicate returns `1` or a promise                                 | `500 internal`, one log line. The runner is called only in the last case.                                                                                                           |
| P7      | the target is an action, an HTTP verb, a native function, `runs_as=owner`, `text/plain`, `application/json; charset=utf-16` | `422`; neither the hook nor the runner is called                                                                                                                                    |
| P8      | an ineligible target and a caller without execute; a wrong method; no definition                                            | `403`; `405`; `404`                                                                                                                                                                 |
| P9      | `prepare` on `club:plan` and `club/rules:plan`, called at `club/rules:plan`                                                 | both run, the closer first; its input wins, or the outer one's if it gave none; the smaller `maxBytes` holds; both predicates judge. If the closer refuses, the outer does not run. |
| P10     | a `check` on `club/rules:plan` and a predicate from `club:plan`                                                             | the check runs first                                                                                                                                                                |
| P11     | preparation takes 600 ms of a 1,000 ms limit; it takes 1,000 ms                                                             | the guest gets at most 400 ms; `504` and the runner is not called                                                                                                                   |
| P12     | each row of the error table above, and `trap`                                                                               | as the table says; `500 trap` unchanged. A script's text is in no `detail`; the owner still gets `restact_failure`.                                                                 |
| P13     | the route is registered first, then deployed, edited, overridden below, deleted back to inheritance                         | `404`, then the rule holds after each step                                                                                                                                          |
| P14     | a parent calls the function twice                                                                                           | two preparations                                                                                                                                                                    |

The scoped read. The guest never runs when the read fails.

| Test | Case                                                                                                                                                                                        | Expected                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| R1   | the caller may read `lineup.games`                                                                                                                                                          | the hook gets the stored value; one `getObject` call          |
| R2   | the object is missing, unreadable, or has another owner; the member is missing, denied by its declaration, inherited from an ancestor, a default, shared; the path is under a secrets mount | `422`, one and the same body. No ancestor is read.            |
| R3   | for one case of R2 the hook catches the rejection and returns a valid preparation; or never awaits the read                                                                                 | `422`; no unhandled rejection                                 |
| R4   | the store throws; the stored policy cannot be parsed                                                                                                                                        | `503 unavailable` with `Retry-After`                          |
| R5   | a second `read`; a `read` from the predicate; no `owner`; a `$owner` member; a path with `..`                                                                                               | rejects without a store call; `500` when the hook lets it out |
| R6   | the store hangs past the verb's limit; past what a parent has left                                                                                                                          | `504` at the limit                                            |
| R7   | below a parent that runs as its owner: the caller may read and the owner may not; the reverse; a `role:` grant of the caller                                                                | accepted; `422`; accepted                                     |
| R8   | the list holds games of 45 and 75 minutes with the two-hour predicate; the second becomes 76; the guest edits its copy; the reader's access is revoked and the old `ETag` sent              | `200`; `422`; `422`; `422`                                    |

The HTTP suite registers `clubEvening` from the contract on `club/rules:plan` and a word check on `/`. Through Hono, Express 4 and Express 5 it asserts an accepted `GET`, a refused `GET` and `HEAD`, a conditional `GET` after the catalog changed, and the `POST` header of F18. One case runs the ranking script on the Node pool.

- [ ] Write the files and run them. Expected: failures from Task 2's blanket `422`.

### Task 6: preparation, the scoped read and predicates

**Files:** `src/siteChecks.ts`, `src/invoke.ts`.

- [ ] Build steps 2, 3 and 4 of the frame and remove the blanket refusal of Task 2.
- [ ] Put each predicate at its registration's place in step 5, and add the error table to step 6.
- [ ] Use `startDeadline` for the preparation limit and its `gate` for the store call. After the hook ends, wait for a read it left pending before deciding.
- [ ] Decide a read with `decide` and `ctx.props` on the one record. Do not call `represent`.
- [ ] Run every `siteChecks` file, then `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` and `pnpm conformance` from the root.

### Task 7: docs and records

**Files:** `packages/core/README.md`, `docs/authoring-verbs.md`, `docs/decisions/README.md`, `docs/decisions/0049-site-checks.md`, one amendment line each in ADRs 0009, 0010 and 0040, `CHANGELOG.md`.

- [ ] README, a "Site checks" section after "Native verbs": the option, the coverage table, what a hook receives, `read`, the kinds to name in `skip` and what skipping one lets an uploader do, the outcome table, and the rules for hook authors (bounded work, no caller data in the replacement input, `maxBytes` for large answers).
- [ ] README examples: the word check, the fixed list and `clubEvening`. Run each once against the built package.
- [ ] Authoring guide: `result-refused`, and that a function declared as JSON must return JSON. A script that returns text sets `produces=text/plain`.
- [ ] ADR 0049: the rulings on Q1 to Q8, C1 and C2, and the status.
- [ ] Changelog: the option, and that it is limited to functions and errors.

## Threat model

ADR 0049 has it. The reviewer checks these in the diff:

- No guest text, rule or rejected value in a `422 result-refused` or in a hook's `500`.
- No path from `frameBody` returns a covered function's bytes or a raised error without step 5 or 6.
- The original principal reaches only the hooks and the scoped read. The guest's identity view, grants and imports do not change.

## Risks

- A check under `/` refuses every script that returns text and declares nothing, because its type defaults to JSON.
- Parsing holds the request's thread: about 1.4 s for 12 MiB of small objects, measured with Node 24 on a laptop. `maxBytes` bounds it on a `prepare` route. A plain `check` has only the 12 MiB cap.
- Task 6 builds on `deadline.ts`, which the open https://github.com/restact/restact-js/pull/667 changes, and https://github.com/restact/restact-js/pull/769 changes `texts.ts`. No open pull request changes `invoke.ts`, `settle.ts` or `native.ts`. Rebase before Task 2 and before Task 6.

## Not in this step

Promises from a `check` or a predicate, `filter`, stored objects, custom HTTP responses and actions are steps 2 to 6 of https://github.com/restact/restact-js/issues/826. Input checks are https://github.com/restact/restact-js/issues/841.
