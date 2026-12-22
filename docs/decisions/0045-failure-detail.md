# 0045. Runtime failure detail goes only to a caller who may replace the code

[Decision records](README.md) · [Invoking verbs](../../packages/core/README.md#verbs-resolution-and-invocation)

Status: Accepted, 2026-12-22, for [#704](https://github.com/restact/restact-js/issues/704). It amends ADR 0009 section 5,
ADR 0010 section 5, ADR 0011 section 1 and ADR 0017 section 6 (listed under Consequences).

References: [restact/restact#309](https://github.com/restact/restact/issues/309) (the ruling, 2026-12-17),
[restact/restact#342](https://github.com/restact/restact/pull/342) and
[restact/restact#349](https://github.com/restact/restact/pull/349) (the spec text), ADR 0025 (held records), ADR 0027
(object binding and the full-authority mark), ADR 0032 (webhook verification), ADR 0038 (runs as owner), ADR 0040 (native
verbs), ADR 0043 (lent reach). The rule is the "Failure detail" paragraphs of draft-byrd-restact-protocol-00, sections
"Errors" and "Composition", and the "Parity" paragraph of draft-byrd-restact-mcp-00, at restact/restact aec22c8e. Code
references are to main at a48acb1b.

## Context

When a verb traps or ends on an error it did not handle, the runtime holds a message and often a source position. A
message can quote data that the caller may not read. The draft puts both in one Problem Details member,
`restact_failure`, requires it for a caller who may replace the code of the verb that failed, and forbids any part of
either, anywhere in the answer, for everyone else.

Every driver reports a failure as a code, a message and a `minted` flag. The pinned runners (nightly-20261215) report:

| Failure                                         | `code`                  | `minted` | `message`                                                         |
| ----------------------------------------------- | ----------------------- | -------- | ----------------------------------------------------------------- |
| A script throws, or is unparseable              | `script-error`          | false    | `Error: <text>`, then a QuickJS stack (`at f (eval_script:3:10)`) |
| A script throws a value that is not an `Error`  | `script-error`          | false    | text about the value, no stack                                    |
| An entry promise never settles                  | `script-error`          | false    | a fixed sentence                                                  |
| A component traps                               | `trap`                  | true     | the engine's trap name (`UnreachableCodeReached`), no position    |
| A verb returns an `invocation-error` of its own | the verb's code         | false    | the verb's text, no stack                                         |
| An import's refusal is left uncaught            | the refusal's code      | true     | the text the core handed over                                     |
| An HTTP `handle` returns a malformed response   | `invalid-verb-response` | true     | a sentence that can quote a returned key, no stack                |

A position arrives only as text inside the message.

## Decision

### 1. What counts as the runtime's message

Three outcomes carry one: a minted `trap`, the runner's minted `invalid-verb-response` for a malformed `handle` return,
and an unminted `script-error` from a script's frame. `settle` makes the
distinction, because it already maps every driver outcome. It is told whether the frame is a script's by a required
argument, so a new call site cannot leave it out. A component or a native handler that returns the code `script-error` is
giving its own text, which this record does not govern.

These stay as they are, in `detail`, for every caller:

- the text of an error the verb returned with a code of its own;
- the core's fixed texts for `timeout`, `cpu-budget`, `memory-limit`, `unavailable` and `internal`;
- the refusals of the core's imports, and the core's own `invalid-verb-response` (a refused setter, the checks on the
  assembled response), whose detail the HTTP verbs draft requires;
- the `trap` of a verb that calls `request` or `response` without `http=true`, a fixed text of the core.

The deploy-time `422` `invalid-source` is out of scope. No invocation failed, and the parser's message describes the bytes
the caller sent in that same request.

### 2. `detail` is a fixed text for everyone

`script-error` answers "the verb's script failed", `trap` answers "the verb's code faulted while it ran" and the runner's
`invalid-verb-response` answers "the verb returned a response the server cannot send", to every caller, admitted or not. Status and `restact_code` do not change. A path that knows nothing of this record therefore
withholds.

### 3. The message travels beside the answer

`frameBody` puts a failure on the settled outcome: the message, the failed definition's header fields (pattern, name,
owner, policy, declarations) and whether the frame ran on lent authority. The verb's code bytes are not kept.

A child's answer to its parent is a `Response`, and the failure is held beside it in a `WeakMap` keyed by that
`Response`, as a native handler's retry hint is (ADR 0040 section 6). The compose import throws `{ code, message }` with
the fixed text and stores the failure on the parent's record entry. The calling verb, uploaded or native, receives
neither the message nor the position. If the parent passes the refusal up unchanged, the entry brings the child's failure
to the root. If two children of one frame fail with the same code, the entry holds the later one, so a parent that saves
the first refusal and throws it after the second reports the second. The gate tests the verb the entry names, so this can
misattribute a failure and cannot disclose one.

### 4. One gate, at the root

`runVerb` is the one function every entry goes through: HTTP, accessors, webhook deliveries, `/mcp` and `core.invoke`.
At depth 0, after the frame has ended, it looks up the failure of the answer it is about to return. If there is one and
the caller passes the gate, it adds the member. No other code writes `restact_failure`.

The gate tests the request's principal, never the principal a frame ran as, against the verb that failed:

1. The core would accept `PUT …:verb/code` for that definition from this principal. The handler's authority checks are two
   helpers, which `mayReplaceCode` combines for the gate: `codeRouteRefusal`, which the `PUT` runs before it reads the
   body, and `codeWriteDecision`, which reads the stored record. They cover a writable verb store, the anonymous
   refusal, root scope, object binding, native routes, the `write` policy, the owner-only rules of ADRs 0032 and 0038,
   the delegated credential rule and the held-record rules. The gate writes nothing.
2. If the frame ran on lent authority (ADR 0038 section 6), the principal is also the failed verb's owner and holds the
   full-authority mark of ADR 0027. The draft requires the owner and permits the mark.

A thrown error, a failed store read (one the deadline cuts off included) or an unreadable record withholds the member and
leaves the answer otherwise as it was. The gate runs only for an answer that has a failure. It costs no store read under
`implicit` binding, one under `strict`, and a read of the secret for a verify-gated verb.

`Restact-Write-Scope` does not enter the test. It narrows one request's writes and leaves the credential as it was.

### 5. The member

```json
"restact_failure": {
  "message": "Error: cannot read property 'have' of undefined\n    at invoke (eval_script:3:10)\n",
  "source": { "name": "pantry:recount" }, "line": 3, "column": 10
}
```

- `message` is the runtime's text, unedited. An empty message sends no member.
- `source.name` is the failed definition's route key, the form `calls` and the call graph use. A pattern verb is named by
  its pattern (`orders/{id}:view`).
- `line` and `column` come from the stack at the end of the message: the first `eval_script` frame of the unbroken run of
  `at` lines that ends the text. At most the last 8,192 characters are read. When nothing matches, all three position
  members are absent, as they always are for a component.
- `stackFrames` is not sent. The frames are in `message`, and all of them lie in the failed verb's own code, since a
  composed call runs in another instance.

`core.invoke` returns the same object as `failure` on a refused result, under the same gate and for the principal it was
given. The `/mcp` tool error needs no code: it is built from the same `Response`.

### 6. Operators

The `log` sink's contract does not change. The core has never written a failure's message to it, so a failure that only
other people's calls meet is visible to no one until a caller who may replace the code reproduces it. An operator entry
for failures is a separate decision.

## Threat model

- A caller who controls the input can make a verb quote data in an error. The answer holds the fixed text unless that
  caller may replace the verb, and such a caller could have the verb return the same data.
- A verb's author can compose someone else's verb and make it fail. Their code sees a code and a fixed text, and as the
  caller they are tested against the verb that failed.
- An author whose verb runs on another principal's lent authority gains nothing by failing, since the message goes to the
  failed verb's owner alone.
- A verb cannot set the member. It can choose the text of its own errors, which only those who may replace it now see.
- A script can write any stack text, and an error that quotes input can carry a false `at` line. The result is a wrong
  line number beside the full message, shown to a caller who may edit the code. Nothing in the core acts on a position.
- A script that tags its own error `script-error` is taken for the runtime, because the pinned runner reports both the same
  way. Its text is withheld from callers who may not replace the verb. It gains nothing that `throw new Error(text)` lacks.

## Runtimes

The change is in `@restact/core` and uses no runtime API, so it covers the Node pool, Deno and Bun, the process and external
executors, the Dynamic Workers driver and the in-process runner. No driver or wire format changes. The pool cuts a
message at 4,096 bytes, which can remove the stack and with it the position.

## Alternatives considered

- Gate in each adapter or at each problem builder. Lost: five entries would each have to remember it.
- Gate at the frame that failed. Lost: it would test failures that a parent catches, and pass the request's principal
  into frames that run as someone else.
- The `write` policy alone as the test. Lost: the draft rules it out, and a write grantee would read the errors of a verb
  that runs as its owner.
- `message` alone, with no position members, until a runner reports one. Lost: the ruling asks for structured members, and
  the text is regular enough to read. The cost of reading it is a dependency on QuickJS's stack format; a runner with
  another format loses the position and keeps the message.
- Parse the position in the drivers. Lost: five drivers and their wire formats would change to carry two integers the
  core can derive.
- Repeat the message in `detail` for an admitted caller. Lost: two places to gate.

## Consequences

- Breaking for a client that reads an uncaught error's text in `detail`. It moves to `restact_failure.message`, for callers
  who may replace the code.
- On a host whose verb store is read-only no caller may replace code, so no caller gets the member.
- ADR 0009 section 5 (the `trap`, `script-error` and `invalid-verb-response` rows), ADR 0010 section 5, ADR 0011
  section 1 (the minted `invalid-verb-response` row) and ADR 0017 section 6 carry an amendment line naming this record.
- Docs: the core README (invocation, `core.invoke`, composition, MCP), the authoring guide's errors section, the
  getting-started guide and the CHANGELOG.
- A runner that reports a structured position, and that refuses a script's own `script-error` tag as it refuses
  `cpu-budget`, would end the parsing and the last threat-model entry. Both are changes for restact/restactd.
