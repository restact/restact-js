# Authoring JavaScript verbs

A JavaScript verb is a script with an `invoke(input)` function. You upload the source and the server runs it in a
QuickJS runner compiled to WebAssembly, so there is no build step. This page lists what a script can call: the
globals the runner provides, what each one returns and throws, what turns it on, and the limits a call runs under.
It assumes you have deployed and called a verb once, as [Getting started](getting-started.md) does.

The runner is restactd's `js_runner.wasm`, pinned by hash in
[`packages/runner/vendor/js_runner.json`](../packages/runner/vendor/js_runner.json). restactd documents the same
globals in its [authoring guide](https://github.com/restact/restactd/blob/main/docs/authoring-verbs.md#javascript-server-side-no-toolchain).
The runner is identical on both servers, but the host side is not: restact-js supplies fewer imports, and some it
supplies only when `createCore` gets an option. [Differences from restactd](#differences-from-restactd) lists
them.

## A first verb

```js
function invoke(input) {
  const views = (obj.get("views") ?? 0) + 1; // a number stored as JSON reads back as a number
  obj.set("views", views);
  log(`viewed ${views} times`);
  return { views }; // an object is sent as JSON
}
```

Deploy it as an action on an object you own, then call it with `POST`:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{}' "$BASE/v1/counter"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/javascript' --data-binary @view.js "$BASE/v1/modules?verb=counter:view&kind=action"
curl -sS -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/counter:view"
curl -sS "$BASE/v1/counter"
```

```text
201
201
{"views":1}
{"views":1}
```

## Deploying the source

The request's `Content-Type` says the source is JavaScript: `text/javascript` or `application/javascript`, with
no charset or `charset=utf-8`. Any other charset is `415`, and so is a request with no `Content-Type`. The `lang`
parameter is optional; if you send it, it must name a JavaScript type too, or the deploy is `400` with "parameter
lang does not match the Content-Type". On `POST /v1/modules` restactd reads the language from `lang` instead (its
`PUT <route>/code` reads `Content-Type`), so a deploy that sends both works on either server.

The server parses the source before it stores it. A script that does not parse is `422` `invalid-source`, with
the parser's message in `detail`, and nothing is stored. Source over 256 KiB is `413`. Errors that only show up
when the script runs, such as a `ReferenceError`, surface at the call as `script-error`.

The other parameters (`kind`, `exec`, `produces`, `calls`, `wall_ms`, `mem_mb`, `compose`, `object`, the
HTTP verb parameters) are in the core README under [Deploy parameters](../packages/core/README.md#deploy-parameters).
Replacing only the code is a `PUT` to `<route>/code`, with the same `Content-Type` rule.

## The entry point

The script is evaluated once per call, at global scope, and then the runner calls a global function:

- `invoke(input)`, for every verb. A script without it fails the call with `invalid-input` "script must define a
  function `invoke(input)`".
- `handle(input)`, for a verb deployed with `http=true`, when the script defines it; otherwise `invoke`. See
  [HTTP verbs](#http-verbs).

`input` is always a string: the `?input=` query parameter of a function's `GET`, or an action's request body,
decoded as UTF-8 with invalid bytes replaced. It is never parsed for you, so call `JSON.parse(input)` yourself.
An absent input is the empty string.

A call is synchronous. The runner does not wait for a returned `Promise`, so do not return one.

Each call gets a fresh instance: nothing survives from one call to the next, globals and top-level state included.
Keep state in object properties.

## What a return value becomes

| `invoke` returns                | The response body                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `undefined` or `null`           | empty                                                                                       |
| a string                        | its UTF-8 bytes                                                                             |
| a `Uint8Array` or `ArrayBuffer` | the raw bytes (a `Uint8Array` view sends only its own range)                                |
| anything else                   | `JSON.stringify(value)`; a value with no JSON form, such as a function, gives an empty body |

The response type is the verb's `produces` type, or `application/octet-stream` when it declared none. Returning
an object that looks like an error, such as `{error: "..."}`, is an ordinary `200`. To fail a call, throw (see
[Errors](#errors)).

## Globals

These are the globals the runner adds. Each one calls a host import, and the server decides whether the import is
supplied and whether a call is allowed. Pass only the arguments a function takes, and leave an optional one out
rather than passing `undefined`. A wrong-typed argument throws a `TypeError` before the host is asked.

When the host refuses a call, one of two things happens:

- Functions that return a result (`obj.set` and the other writes, `compose`, `publish`, `llm.complete`,
  `request.header` and the `response` setters) throw a catchable `Error` that carries the refusal's code. See
  [Telling host errors apart](#telling-host-errors-apart).
- Functions with no error result (`obj.get`, `obj.getAt`, `obj.path`, `obj.query`, `obj.shape`, `obj.shapeAt`,
  `request.method` and every `caller` function) end the call when the host refuses them. `try`/`catch` cannot
  stop that.

### `log`

| Global                                 | Returns | Notes                                                                             |
| -------------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `log(message)`, `console.log(message)` | nothing | One line to the server's log sink. There is no `console.error` or `console.warn`. |

A call writes at most 64 lines, each cut to 4096 bytes, and a call tree at most 256 lines and 256 KiB. Lines go to
the `log` option of `createCore`; without one they are dropped.

### `obj`: the bound object and others

A verb is bound to the object its route names. `obj` reads and writes that object's properties, and other objects
by path, with the caller's authority: the object's policy and each property's ACL decide as they would for the
caller's own request.

| Global                                                 | Returns                         | Notes                                                                                                                                                                                |
| ------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `obj.path()`                                           | string or `null`                | The concrete path of the bound object, such as `notes/1` for a route `notes/{id}:view`. `null` for an unbound verb or one deployed with `object=deny`.                               |
| `obj.get(name)`                                        | value or `undefined`            | A text property reads as a string and a JSON property as its parsed value. `undefined` when the property is absent or the caller may not read it.                                    |
| `obj.getAt(path, name)`                                | value or `undefined`            | The same, for the object at `path`. An invalid path also reads as `undefined`.                                                                                                       |
| `obj.set(name, value)`                                 | nothing                         | A string is stored as text and anything else as JSON. `null`, `undefined` or a value with no JSON form throws `invalid-input`.                                                       |
| `obj.setAt(path, name, value)`                         | nothing                         | The same, on the object at `path`.                                                                                                                                                   |
| `obj.setAtIf(path, name, value, expected?)`            | nothing                         | Writes only if the property still equals `expected`; leaving `expected` out means "only if absent". Otherwise it throws `precondition-failed`.                                       |
| `obj.remove(name)`, `obj.removeAt(path, name)`         | nothing                         | Removes a property. `removeAt` throws `not-found` when no object is stored at `path`.                                                                                                |
| `obj.setSubject(name)`, `obj.setSubjectAt(path, name)` | nothing                         | Stores the caller's real subject as the property's text. Needs `createCore({identity})`; see [Writing the caller's subject](../packages/core/README.md#writing-the-callers-subject). |
| `obj.shape()`, `obj.shapeAt(path)`                     | `{properties, children, verbs}` | Arrays of the names the caller may read. At most 1000 children are examined (`maxShapeChildren`).                                                                                    |
| `obj.query(options?)`                                  | `{objects, cursor}`             | One page of objects under a path prefix. See [Query](#query).                                                                                                                        |
| `obj.getBytes()`, `obj.getBytesAt(path)`               | `undefined`                     | restact-js stores no binary values, so these always answer `undefined`.                                                                                                              |

The writes throw these codes:

| Code                      | Status   | When                                                                                                                                                                                                                     |
| ------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `forbidden`               | 403      | The object's policy refuses the caller, the verb was deployed with `object=deny`, the path or name is invalid, the write falls outside the caller's `Restact-Write-Scope`, or the server has only the read tier (below). |
| `forbidden-side-effect`   | 403      | The verb is a `function`. A function may not write.                                                                                                                                                                      |
| `unauthorized`            | 401      | The caller is anonymous, on a server that authenticates callers.                                                                                                                                                         |
| `property-final`          | 409      | The property is `final` and already set.                                                                                                                                                                                 |
| `precondition-failed`     | 412      | `setAtIf` found another value.                                                                                                                                                                                           |
| `unsupported-consistency` | 501      | `setAtIf` in an HTTP verb, whose writes commit only when it returns.                                                                                                                                                     |
| `conflict`                | 409      | The write kept losing to concurrent writes.                                                                                                                                                                              |
| `ancestor-claim`          | 409      | Under strict binding, creating the object would place it above an object another owner holds.                                                                                                                            |
| `unavailable`, `timeout`  | 503, 504 | The store failed, or the request ran out of time.                                                                                                                                                                        |
| `object-too-large`        | 413      | The object would exceed `maxObjectBytes` (1 MiB by default).                                                                                                                                                             |
| `quota`                   | 429      | The owner's quota is spent.                                                                                                                                                                                              |
| `invalid-input`           | 422      | The value cannot be stored.                                                                                                                                                                                              |

A write refused by a property's ACL, or by a `final` property, ends the call with that refusal even if the script
catches it, so a verb cannot probe which properties it may write.

Writes to the bound object are buffered and committed when `invoke` returns. A throw that ends the call discards
them, and so does a refused commit, which becomes the call's answer. Reads see the call's own buffered writes.
Writes to other paths, and every `setAtIf`, go to the store as each call is made. An HTTP verb buffers every write
and refuses `setAtIf`.

All of the writes need a store that can write and list children (`memoryStore()` and `@restact/store-sql` can).
On a read-only store the reads work, `obj.shape()` answers empty lists and every write throws `forbidden`; see
[Grant ceiling](../packages/core/README.md#grant-ceiling).

#### Query

`obj.query(options)` reads a page of objects under a path prefix, filtered to the ones the caller may read. It
needs an object store with `scan` (`memoryStore()` and `@restact/store-sql` have it), and the server then
advertises `verb-object-query`. All options are optional:

| Option       | Type           | Meaning                                                                                                                                                                  |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prefix`     | string         | `""` or a prefix ending in `/`, such as `"notes/"`. Any other prefix gives an empty page.                                                                                |
| `orderBy`    | string         | The property to order by.                                                                                                                                                |
| `descending` | boolean        | Reverse the order.                                                                                                                                                       |
| `limit`      | number         | Page size, 1 to 100. Leaving it out, or `0`, gives 100.                                                                                                                  |
| `predicate`  | `{key, value}` | Keep only objects whose property `key` equals `value`. `value` is a string; for a property that is not text it is read as a JSON literal, so `"2"` matches the number 2. |
| `cursor`     | object         | The `cursor` of the previous page.                                                                                                                                       |

The page is `{objects: [{path, properties, orderValue}], cursor}`, where `cursor` is `null` on the last page.
A query ordered by a property that would examine more than 10,000 objects (`queryExaminedLimit`) ends the call
with `501`; in path order it returns a short page with a `cursor` instead. See
[Query](../packages/core/README.md#query) for the order rules.

### `compose`: calling another verb

| Global                   | Returns | Notes                                                                                                                                                     |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose(route, input?)` | string  | Calls the verb at `route` as the same caller and returns its output decoded as UTF-8. A refusal or a failure of the callee throws with the callee's code. |

The verb must declare each route it calls at deploy (`calls=notes/1:summary,notes/2:summary`); a call to an
undeclared route throws `not-declared`. A `function` can call only functions. The whole tree shares the first
call's deadline, is at most 8 calls deep and makes at most 16 calls from one frame; past either it throws
`composition-cycle`.

Composition needs a runner that can stop a call at its deadline. Only the Node worker pool (`createPool`) can, so
only a core built on it advertises `composition` and accepts `calls`. Elsewhere `compose` throws
`unsupported-feature`. See [Composition](../packages/core/README.md#composition).

### `caller`: who is calling

| Global                                                 | Returns                  | Notes                                                                                                                                          |
| ------------------------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `caller.subject()`                                     | string or `undefined`    | The caller's id. By default it is a pairwise id, the same for every verb of one owner and different across owners. `undefined` when anonymous. |
| `caller.subjectKind()`                                 | `"pairwise"` or `"real"` | Which kind `subject()` returns.                                                                                                                |
| `caller.isAnonymous()`                                 | boolean                  |                                                                                                                                                |
| `caller.roles()`, `caller.scopes()`, `caller.groups()` | string array             | Possibly empty.                                                                                                                                |
| `caller.claim(name)`                                   | string or `undefined`    | Only the claims the server's `identity.claims` lists, unless it discloses the real identity.                                                   |

These need `createCore({identity})`. Without it, any `caller` call ends the verb's call with `501`
`unsupported-feature`. See [Caller identity](../packages/core/README.md#caller-identity).

### HTTP verbs

A verb deployed with `http=true`, on a core created with `httpVerbs`, can read declared request header fields and
shape its own response. See [HTTP verbs](../packages/core/README.md#http-verbs) for the deploy parameters and the
statuses and fields each kind may send.

| Global                            | Returns          | Notes                                                                                                                        |
| --------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `request.method()`                | string           | The HTTP method.                                                                                                             |
| `request.header(name)`            | string or `null` | A field the verb declared in `request_headers`; `null` when the request lacks it. An undeclared name throws `invalid-input`. |
| `response.setStatus(status)`      | nothing          | An integer status the verb's kind may send.                                                                                  |
| `response.setHeader(name, value)` | nothing          | `Content-Disposition`, `Cache-Control` (functions only), `Content-Language` or `Location`.                                   |
| `response.setContentType(type)`   | nothing          | One of the verb's `produces` and `http_produces` types.                                                                      |

A refused setter throws `invalid-verb-response`, and the call then ends `500` with the rule in `detail`, even if
the script catches it. On a core with `httpVerbs`, any `request` or `response` call in a verb deployed without
`http=true` ends the call `500` `trap`. On a core without it, `request.method()` ends the call `501`
`unsupported-feature`, and `request.header()` and the setters throw a catchable `unsupported-feature`.

An HTTP verb may define `handle(input)` and return the response in one value instead of calling the setters:

```js
function handle(input) {
  const note = JSON.parse(input);
  obj.setAt(`notes/${note.id}`, "title", note.title);
  return {
    status: 201,
    headers: { location: `/restact/v1/notes/${note.id}` },
    body: { id: note.id },
  };
}
```

`status`, `headers` and `body` are each optional, and any other key fails the call with `invalid-verb-response`.
`headers` maps names to string values; `content-type` sets the content type and the other names go through
`setHeader`. `body` follows the [return value](#what-a-return-value-becomes) rules. An HTTP verb's writes commit
only when its status is below 400.

### Not supplied

| Global                               | What happens                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `publish(topic, name, data?)`        | Throws `unsupported-feature`, which the script can catch. Uncaught, the call ends `501`. |
| `llm.complete(request)`              | Throws `unsupported-feature` in the same way.                                            |
| `caller.invoker()`, `caller.actor()` | End the call with `501` `unsupported-feature`, even inside `try`/`catch`.                |

### The language

The runner is QuickJS, with the standard built-ins of current ECMAScript plus `atob`, `btoa`, `performance`,
$1

## Errors

An uncaught exception fails the call. What the caller sees depends on what was thrown.

| Thrown                                                                             | Answer                                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| An `Error` with no host code, such as `throw new Error("no title")`                | `422` `script-error`, with the message in `detail`         |
| A host error the script did not catch, or rethrew unchanged                        | The host's code and status, such as `409` `property-final` |
| An `Error` carrying `forbidden`, `not-found`, `conflict` or `invalid-input`        | That code, with `403`, `404`, `409` or `422`               |
| An `Error` carrying any other lower-kebab-case code of at most 64 bytes            | `422` with that code                                       |
| An `Error` carrying a code only the server may raise, such as `quota` or `timeout` | `422` `invalid-input`, with the code named in `detail`     |

The message of a thrown error reaches the caller in `detail`, QuickJS source location included. Keep secrets out of
error messages.

### Telling host errors apart

A host error has no `.code` property. The code is inside its message, between `U+0001` characters:

```text
\u0001restact-host-error\u0001<code>\u0001<message>
```

So `e.code` is always `undefined`, and a test on it never matches. Read the code from the message:

```js
function hostCode(e) {
  const m = String(e?.message ?? "");
  return m.startsWith("\u0001restact-host-error\u0001") ? m.split("\u0001")[2] : null;
}

function invoke(input) {
  try {
    obj.setAtIf("counters/a", "n", 1);
  } catch (e) {
    if (hostCode(e) !== "precondition-failed") throw e;
    return "already set";
  }
  return "set";
}
```

Rethrowing the error you caught keeps its code and status. To raise a code of your own, throw an `Error` whose
message has the same form:

```js
throw new Error("\u0001restact-host-error\u0001conflict\u0001that name is taken");
```

The codes a server attests, such as `unauthorized`, `quota`, `timeout` and `cpu-budget`, cannot be raised this
way: the call is answered `422` `invalid-input` instead. The one exception is rethrowing, unchanged, an error an
import handed the script during the same call.

## Running as its owner

On a host that sets `runsAsOwner: true`, a verb deployed with `runs_as=owner` runs with its owner's authority instead of
its caller's:

```js
function invoke(input) {
  obj.set("note", String(input.note)); // written as alice, though the caller may not write alice/notes
  return { subject: caller.subject() }; // alice's identifier, not the caller's
}
```

```sh
curl -sS -X POST -H "Authorization: Bearer $ALICE" -H 'Content-Type: text/javascript' --data-binary @note.js \
  "$BASE/v1/modules?verb=alice/notes:touch&kind=action&exec=public&runs_as=owner"
curl -sS -X POST -H "Authorization: Bearer $BOB" -H 'Content-Type: application/json' --data '{"note":"hi"}' \
  "$BASE/v1/alice/notes:touch"
```

The frame is the owner's subject with no roles, scopes, groups or claims, so it writes where that subject may and
nowhere else. The verb never learns who called it. Only the owner may replace such a verb, and the deploy carries a
warning when its `execute` policy admits the anonymous principal. The `exec=public` deploy above draws that warning. The host's limits and refusals are in
[Runs as owner](../packages/core/README.md#runs-as-owner).

## Limits

| Limit       | Default                    | Set by                                                                                                                                 | When exceeded                                 |
| ----------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Wall clock  | 2 s                        | `wall_ms` at deploy, at most 30 s                                                                                                      | `504` `timeout`                               |
| CPU         | 4,000,000 runner ticks     | `maxTicks` on the runner, lower only                                                                                                   | `429` `cpu-budget`, which `catch` cannot stop |
| Heap        | 24 MiB                     | `mem_mb` at deploy, lower only, down to 1 MiB on a runner with a heap cap (the Node pool has one; elsewhere a value below 24 is `501`) | `507` `memory-limit`                          |
| Input       | 12 MiB                     |                                                                                                                                        | `413` `payload-too-large`                     |
| Source      | 256 KiB                    |                                                                                                                                        | `413` at deploy                               |
| One object  | 1 MiB                      | `maxObjectBytes`                                                                                                                       | `413` `object-too-large`                      |
| Composition | 8 deep, 16 calls per frame |                                                                                                                                        | `508` `composition-cycle`                     |

A call also ends when its request runs out of time (45 s by default, `requestTimeoutMs`). A stack overflow ends
the call with `memory-limit` too. The runner README lists built-ins that can run past their tick charge.

## Differences from restactd

The runner is the same, so a script that uses only what both servers supply behaves the same on both. These are the
differences:

- **Language.** restact-js takes the language from `Content-Type`; restactd takes it from `lang` on
  `POST /v1/modules`.
- **Imports restact-js does not supply.** `publish`, `llm.complete`, `caller.invoker()` and `caller.actor()`
  (above). restact-js stores no binary values, so `obj.getBytes` and `obj.getBytesAt` answer `undefined`.
- **`runs_as=owner`** is off by default: without `createCore({ runsAsOwner: true })` every verb runs as its caller and the
  parameter is `400`. See [Running as its owner](#running-as-its-owner).
- **Optional parts.** Composition needs the Node pool, `caller` needs `createCore({identity})`, `obj.query` needs a
  store with `scan`, HTTP verbs need `httpVerbs`, and writes need a writable store with `children`.
- **Limits.** restactd meters verbs with WebAssembly fuel as well as ticks and has its own defaults; its
  [configuration](https://github.com/restact/restactd/blob/main/docs/configuration.md) lists them.
