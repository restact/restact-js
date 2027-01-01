# Authoring JavaScript verbs

[Documentation](README.md) · [Project overview](../README.md)

A JavaScript verb is a plain file with a function named `invoke`. You can upload
the file directly, without a build step. On every call the server starts a fresh
QuickJS sandbox and passes your function a string. Use the `obj` global to work
with the object at the URL.

The [JavaScript guest contract](https://github.com/restact/restact/blob/main/registries/source-language-javascript.md)
in the REST:ACT spec defines what every server that accepts `text/javascript` gives a script. This guide shows
how to write verbs and what restact-js adds: its limits, its host options and its extra globals.

| If you want to…        | Use                                                     | Example                                                               |
| ---------------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| Answer a question      | A **function** called with GET                          | [Find games for five players](../README.md#try-it)                    |
| Change something       | An **action** called with POST                          | [Remember the last game](getting-started.md#remember-what-you-played) |
| Reuse another verb     | [`compose`](#compose-calling-another-verb) on the pool  | [Give an agent a named input](agents.md#describe-the-question)        |
| Set a status or header | An [HTTP verb](#http-verbs) on a host that enables them | Return a `201` with a `Location`                                      |

For autocomplete and type checking, add the [editor declarations](../packages/core/README.md#editor-types-for-javascript-verbs)
to your project. Upload JavaScript today. [Direct TypeScript uploads](https://github.com/restact/restact-js/issues/22)
are under consideration for after the first release.

For exact behavior, see [inputs](#the-entry-point), [outputs](#what-a-return-value-becomes),
[globals](#globals), [errors](#errors) and [limits](#limits).

## A first verb

The club wants to count how often it plays Kites. Each call adds one to the
count, so you’ll write an action. Save this as `tally.js` in your working directory.

```js
function invoke() {
  const plays = (obj.get("plays") ?? 0) + 1;
  obj.set("plays", plays);
  return { plays };
}
```

Use your running server or start [Hono](../examples/hono-node/README.md#run)
or [Express](../examples/express-node/README.md#run). Once you’ve set `BASE` and
`TOKEN`, return here. You can skip creating the shelf. This action lives on a separate object,
`games/kites`. Create it, then upload the file from the same directory.

```sh
curl -sS -X PUT "$BASE/act/games/kites" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"plays":0}'
curl -sS "$BASE/act/modules?verb=games/kites:tally&kind=action" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' --data-binary @tally.js
```

Call it twice and read the object.

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" "$BASE/act/games/kites:tally"
curl -sS -X POST -H "Authorization: Bearer $TOKEN" "$BASE/act/games/kites:tally"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/act/games/kites"
```

The first call returns `{"plays":1}`, the second `{"plays":2}`. The final read also
returns `{"plays":2}`. It needs your token, since an
[object without a policy](../packages/core/README.md#an-object-without-a-policy) is its owner’s alone. The object holds the count between calls. A global variable in
the script would start over every time.

Each successful POST adds one, so blindly retrying after a lost response can count
the same play twice. See [safe retries](../packages/core/README.md#partial-commits-and-retries)
and [Idempotency-Key](../packages/core/README.md#idempotency-key) before using this
pattern with a client that retries writes.

## Deploying the source

Send the file as the request body. Use `Content-Type: text/javascript` or
`application/javascript`. You can omit the charset or specify UTF-8. A different charset
gives `415`. On `POST /act/modules` you can name the type in `lang` instead and send no
`Content-Type`, which also works on restactd. curl adds a type of its own to a body, so pass
`-H 'Content-Type:'` to send none. If you send both, an unsupported `Content-Type` gives
`415` and one that does not agree with `lang` gives `400`. With neither you get `415`.

Specify `kind=function` or `kind=action` on every upload. If you leave out `kind`,
the server returns `400`. Uploading to a route you already own replaces the verb.
To create a verb only if the route is free, add `-H 'If-None-Match: *'`. If the
verb exists, you get `412` and the original stays in place.

Check the [characters of a new path](../packages/core/README.md#characters-of-a-new-path)
in your route and each `calls` entry. For example, `my files:save` works, but a trailing
space in `my files :save` gives `400 invalid-input` even when replacing code. An action
that tries to create an object at such a path gets a catchable `invalid-input`. It can
still update an existing object there if the caller has permission.

A verb you create is yours alone to call, read and replace. Add `exec=public` to let everyone
call it. Its source stays private until you open `read` with a `PUT` to `<route>/policy`. Keep
credentials out of the source all the same. Replacing a verb keeps its policy.

The bundled runner parses the file before storing it. A syntax error gives `422 invalid-source`
with the parser’s message in `detail`. The previous version stays in place. A script over
256 KiB gets `413`. A mistake like reading an undefined variable only shows up when
someone calls the verb.

See [deploy parameters](../packages/core/README.md#deploy-parameters) for permissions,
schemas, limits and output types. To change just the script, [PUT the new source to
`<route>/code`](getting-started.md#change-the-rule) with the same content type.

## The entry point

The runner evaluates the script at global scope, then calls `invoke(input)`. For a
verb deployed with `http=true`, it uses `handle(input)` if present and falls back to
`invoke`, also when the global `handle` is not a function. A script with no entry
point fails the call with `422` `invalid-input`; the contract does not define that outcome.

`input` is always a string. A function gets the `?input=` query parameter. An action
gets the request body decoded as UTF-8, with replacement characters for invalid bytes.
Missing input becomes `""`. Even with `Content-Type: application/json`, parse JSON yourself.
An `?input=` that is not UTF-8 is refused with `400`, and so is any other query parameter, before the verb runs, except those an
[HTTP verb](#http-verbs) declares with `request_query`.

```js
function invoke(input) {
  const { players } = JSON.parse(input);
  if (!Number.isInteger(players) || players < 1) throw new Error("Invalid player count");
  return { tables: Math.ceil(players / 4) };
}
```

An entry point may be `async`, or return a promise. The runner runs queued promise jobs inside the call, under the same
tick cap and deadline, and answers the resolved value:

```js
async function invoke(input) {
  obj.set("seen", "before");
  await Promise.resolve();
  obj.set("seen", "after");
  return { ok: true };
}
```

The caller gets `200` with `{"ok":true}`, and both writes land with the call. Code after an `await`, `.then`
callbacks and `queueMicrotask` callbacks all run, and so do their writes and `log` calls. An async `handle` on an
`http=true` verb applies its status, headers and body like a synchronous one. Work queued at the top level of the script
runs before the entry point is called.

The sandbox has no timers and no `fetch`, so nothing asynchronous arrives from outside the call. `await` only orders
work within it.

A rejected promise fails the call as the same throw would (see [Errors](#errors)). The call's buffered writes are
discarded, those made before an `await` included. A `setAtIf`, or a write to another object by an action that is
not an HTTP verb, stays once it has succeeded, as [described below](#obj-the-bound-object-and-others). Also:

- A rejection nobody handles fails the call even when `invoke` returns a value, and so does a `queueMicrotask` callback
  that throws. A rejection handled before the queue empties does not. The queue also empties before the entry point is
  called, so a promise rejected at the top level of the script fails the call even if `invoke` handles it. The contract's
  [Queued jobs](https://github.com/restact/restact/blob/main/registries/source-language-javascript.md#queued-jobs) has
  the full rule.
- An entry promise that never settles answers `422` `script-error`, with the message "the entry point returned a
  promise that never settled" for those who [may read it](#errors).
- After a synchronous throw no queued job runs.
- A loop after an `await`, such as `await null; for (;;) {}`, ends `504` `timeout` like any loop.

## What a return value becomes

| `invoke` returns                | The response body                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `undefined` or `null`           | empty                                                                                                                           |
| a string                        | its UTF-8 bytes                                                                                                                 |
| a `Uint8Array` or `ArrayBuffer` | the raw bytes (a `Uint8Array` view sends only its own range)                                                                    |
| anything else                   | `JSON.stringify(value)`; a value with no JSON form, such as a function, gives an empty body; a promise gives its resolved value |

The response type is the verb's `produces` type. A script verb deployed without `produces` answers
`application/json`, and discovery, `meta` and the MCP verb listing show it. A redeploy without `produces` goes back to
`application/json`, whatever type the verb had. `PUT …:verb/code` keeps a declared type, and one that
[overrides an inherited verb](../packages/core/README.md#verb-properties) keeps a type the inherited verb declares.
Without a declared type the default follows the new code.

A returned string is sent as it is, not JSON-encoded, so a verb that returns text sets `produces=text/plain`. A verb
that returns bytes sets its own type. A verb that returns nothing (`undefined` or `null`) sends an empty body under its
response type, which a JSON parser rejects, so return a value such as `{}` when a client parses the answer.

A [component](../packages/core/README.md#webassembly-components) and a
[native verb](../packages/core/README.md#native-verbs) without `produces` answer `application/octet-stream`.

A value that `JSON.stringify` throws on, such as a `BigInt` or an object that contains itself, fails the call with
`422` `script-error`.

Returning an object that looks like an error, such as `{error: "..."}`, is an ordinary `200`. To fail a call, throw from
the entry point or return a rejected promise (see [Errors](#errors)).

## Globals

The [contract](https://github.com/restact/restact/blob/main/registries/source-language-javascript.md#bindings)
declares each binding and the feature token that covers it. Here each one calls a host import, and the server decides
whether the import is supplied and whether a call is allowed. Pass only the arguments a function takes, and leave an
optional one out rather than passing `undefined`. A wrong-typed argument throws a `TypeError` before the host is
asked.

When the host refuses a call, one of two things happens:

- Functions that return a result (`obj.set` and the other writes, `compose`, `publish`, `llm.complete`,
  `request.header`, `request.query`, `request.queryAll` and the `response` setters) throw a catchable `Error` that
  carries the refusal's code. See [Telling host errors apart](#telling-host-errors-apart).
- Functions with no error result (`obj.get`, `obj.getAt`, `obj.path`, `obj.query`, `obj.shape`, `obj.shapeAt`,
  `request.method`, `apiRoot` and every `caller` function) end the call when the host refuses them. `try`/`catch` cannot
  stop that.

### `log`

| Global                                                            | Returns | Notes                                                                              |
| ----------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `log(...values)`                                                  | nothing | One line to the server's log sink at level `info`, the values joined with a space. |
| `console.log`, `.info`, `.debug`, `.warn`, `.error` (`...values`) | nothing | The same line at the method's own level; `console.log` writes at `info`.           |

A string is written as itself, an `Error` as its name, message and stack, and any other object as its JSON. A value that
cannot be formatted, such as an object with a cycle, throws, and nothing is written. `console` is not in the contract.

A call writes at most 64 lines, each cut to 4096 bytes, and a call tree at most 256 lines and 256 KiB. Lines go to
the `log` option of `createCore`; without one they are dropped.

### `apiRoot`: the path of the API root

| Global      | Returns | Notes                                             |
| ----------- | ------- | ------------------------------------------------- |
| `apiRoot()` | string  | The path of the API root, such as `/restact/act`. |

Every verb can call it, for the links it writes into its output. It returns the core's `publicBasePath` (else
`basePath`) followed by `/act`, with no scheme, authority or trailing slash, and `/act` when the prefix is empty. The
value is the server's and never the request's. Add a path to it as text:

```js
function invoke(input) {
  const id = Number(JSON.parse(input).id);
  return { order: apiRoot() + "/orders/" + id };
}
```

Under `/restact` the link is `/restact/act/orders/17` for the id `17`. The id is the caller's input, and `Number` keeps
any other text out of the link. Pass an id that is text through `encodeURIComponent`, and refuse `.` and `..`, which it
leaves as they are and a client resolves to another path.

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
| `obj.setAtIf(path, name, value, expected)`             | nothing                         | Writes only if the property still equals `expected`; `null` means "only if absent". Otherwise it throws `precondition-failed`.                                                       |
| `obj.remove(name)`, `obj.removeAt(path, name)`         | nothing                         | Removes a property. `removeAt` throws `not-found` when no object is stored at `path`.                                                                                                |
| `obj.delete()`, `obj.deleteAt(path)`                   | nothing                         | Removes the object, never a verb. Needs the object's `delete` rule; see [Deleting an object](../packages/core/README.md#deleting-an-object).                                         |
| `obj.setSubject(name)`, `obj.setSubjectAt(path, name)` | nothing                         | Stores the caller's real subject as the property's text. Needs `createCore({identity})`; see [Writing the caller's subject](../packages/core/README.md#writing-the-callers-subject). |
| `obj.shape()`, `obj.shapeAt(path)`                     | `{properties, children, verbs}` | Arrays of the names the caller may read. At most 1000 children are examined (`maxShapeChildren`).                                                                                    |
| `obj.query(options?)`                                  | `{objects, cursor}`             | One page of objects under a path prefix. See [Query](#query).                                                                                                                        |
| `obj.getBytes()`, `obj.getBytesAt(path)`               | `undefined`                     | [Binary object values](https://github.com/restact/restact-js/issues/344) are planned for after the first release. The server does not advertise `object-binary`.                     |

The writes throw these codes:

| Code                      | Status   | When                                                                                                                                                                                                                                      |
| ------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forbidden`               | 403      | The object's policy refuses the caller, the verb was deployed with `object=deny`, the path or name is invalid, the write falls outside the caller's `Restact-Write-Scope`, or the server has only the read tier (below).                  |
| `not-found`               | 404      | `remove` found no object, or the caller may neither read nor write it; `delete` found none, or the caller may neither read nor delete it.                                                                                                 |
| `object-binding`          | 409      | Under strict binding, `delete` of an object with a verb anchored at it.                                                                                                                                                                   |
| `forbidden-side-effect`   | 403      | The verb is a `function`. A function may not write.                                                                                                                                                                                       |
| `unauthorized`            | 401      | The caller is anonymous, on a server that authenticates callers.                                                                                                                                                                          |
| `property-final`          | 409      | The property is `final` and already set.                                                                                                                                                                                                  |
| `precondition-failed`     | 412      | `setAtIf` found another value.                                                                                                                                                                                                            |
| `unsupported-consistency` | 501      | `setAtIf` in an HTTP verb, whose writes commit only when it returns.                                                                                                                                                                      |
| `conflict`                | 409      | The write kept losing to concurrent writes, or it wrote to an object `delete`d earlier in the call. A `delete` held until the verb returns also answers it when the object is gone by then, or the caller may neither read nor delete it. |
| `ancestor-claim`          | 409      | Under strict binding, creating the object would place it above an object another owner holds.                                                                                                                                             |
| `unavailable`, `timeout`  | 503, 504 | The store failed, or the request ran out of time.                                                                                                                                                                                         |
| `object-too-large`        | 413      | The object would exceed `maxObjectBytes` (1 MiB by default), or a `delete` passed the call's budget for deleted paths.                                                                                                                    |
| `quota`                   | 429      | The owner's quota is spent.                                                                                                                                                                                                               |
| `invalid-input`           | 422      | The value cannot be stored.                                                                                                                                                                                                               |

A write refused by a property's ACL, or by a `final` property, ends the call with that refusal even if the script
catches it, as the spec's objects draft requires, so a verb cannot probe which properties it may write.

Writes to the bound object are buffered and committed when `invoke` returns. A throw that ends the call discards
them, and so does a refused commit, which becomes the call's answer. `obj.get` and `obj.getAt` see the call's own
buffered writes; `obj.query` and `obj.shape` read committed state. Writes to other paths, and every `setAtIf`, go to
the store as each call is made. An HTTP verb buffers every write and refuses `setAtIf`. A buffered write that would
create an object is checked against `ancestor-claim` and `quota` when it is made, so you can catch either at the call;
the commit checks both again.

All of the writes need a store that can write and list children (`memoryStore()` and `@restact/store-sql` can).
On a read-only store the reads work, `obj.shape()` answers empty lists and every write throws `forbidden`; see
[Grant ceiling](../packages/core/README.md#grant-ceiling).

A verb that needs no objects can be deployed with `object=deny`, and one that calls no other verb with
`compose=deny`. `event=deny`, `llm=deny` and `webhook=deny` are accepted too, so one deploy request that denies
everything the verb does not use works on this server and on any other. The deploy answer lists what the verb was
granted in `imports`, and a later redeploy keeps a `deny` until it says `allow`; see
[Grants and requirements](../packages/core/README.md#grants-and-requirements).

#### Query

`obj.query(options)` reads a page of objects under a path prefix, filtered to the ones the caller may read. It
needs an object store with `scan` (`memoryStore()` and `@restact/store-sql` have it), and the server then
advertises `verb-object-query`. All options are optional:

| Option       | Type           | Meaning                                                                                                                                                                  |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prefix`     | string         | `""` or a prefix ending in `/`, such as `"notes/"`. A malformed prefix ends the call with `422` `invalid-input`.                                                         |
| `orderBy`    | string         | The property to order by.                                                                                                                                                |
| `descending` | boolean        | Reverse the order.                                                                                                                                                       |
| `limit`      | number         | Page size, 1 to 100. Leaving it out, or `0`, gives 100.                                                                                                                  |
| `predicate`  | `{key, value}` | Keep only objects whose property `key` equals `value`. `value` is a string; for a property that is not text it is read as a JSON literal, so `"2"` matches the number 2. |
| `cursor`     | object         | The `cursor` of the previous page.                                                                                                                                       |

Write `"notes/"`, not `"notes"`. A prefix that does not end in `/`, or that no object path can begin with, ends the
call with `422` `invalid-input`, and catching the error does not change the answer. A row's path with `/` added
(`row.path + "/"`) is always a valid prefix, however long the path is; when nothing can be stored under it, the page is
empty.

The page is `{objects: [{path, properties, orderValue}], cursor}`, where `cursor` is `null` on the last page.
A query ordered by a property that would examine more than 10,000 objects (`queryExaminedLimit`) ends the call
with `501`; in path order it returns a short page with a `cursor` instead. See
[Query](../packages/core/README.md#query) for the order rules.

A query reads committed state, so its rows leave out what the call has written and not yet committed. Say this verb
is bound to `notes/1`, whose `title` is `"Old"`, and gets the input `New`:

```js
function invoke(input) {
  obj.set("title", input);
  const page = obj.query({ prefix: "notes/" });
  const row = page.objects.find((o) => o.path === obj.path());
  return { stored: row?.properties.title, written: obj.get("title") };
}
```

It returns `{"stored":"Old","written":"New"}`. Use `obj.get` or `obj.getAt` for a value the call has just written, or
run the query in a later call.

### `compose`: calling another verb

| Global                   | Returns | Notes                                                                                                                                                     |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose(route, input?)` | string  | Calls the verb at `route` as the same caller and returns its output decoded as UTF-8. A refusal or a failure of the callee throws with the callee's code. |

The verb must declare each route it calls at deploy (`calls=notes/1:summary,notes/2:summary`); a call to an
undeclared route throws `not-declared`. A `function` can call only functions. The whole tree shares the first
call's deadline, is at most 8 calls deep and makes at most 16 calls from one frame; past either it throws
`composition-cycle`.

Check discovery for `composition`. The pool in `@restact/runner/node` supports it on Node,
Deno and Bun. Dynamic Workers also support it on hosted Cloudflare. Runners without
composition reject the `calls` parameter and `compose` throws `unsupported-feature`. On Deno and Bun each frame of a tree holds a
child process, so a tree costs memory (see [the pool's sizing](../packages/runner/README.md#the-pool-on-deno-and-bun)).
See [composition](../packages/core/README.md#composition) for the full rules.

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
| `request.query(name)`             | string or `null` | The first value of a parameter declared in `request_query`. An undeclared name throws `invalid-input`.                       |
| `request.queryAll(name)`          | array of strings | Every value in the order sent, or `[]`.                                                                                      |
| `response.setStatus(status)`      | nothing          | An integer status the verb's kind may send.                                                                                  |
| `response.setHeader(name, value)` | nothing          | `Content-Disposition`, `Cache-Control` (functions only), `Content-Language` or `Location` (may be relative).                 |
| `response.setContentType(type)`   | nothing          | One of the verb's `produces` and `http_produces` types.                                                                      |

A refused setter throws `invalid-verb-response`, and the call then ends `500` with the rule in `detail`, even if the
script catches it, as the spec's HTTP verbs draft requires. On a core with `httpVerbs`, any `request` or `response` call
in a verb deployed without `http=true` ends the call `500` `trap`. On a core without it, `request.method()` ends the
call `501` `unsupported-feature`, and `request.header()`, `request.query()`, `request.queryAll()` and the setters throw
a catchable `unsupported-feature`.

An HTTP verb may define `handle(input)` and return the response in one value instead of calling the setters. This one is
deployed as `notes:add`:

```js
function handle(input) {
  const note = JSON.parse(input);
  obj.setAt(`notes/${note.id}`, "title", note.title);
  return {
    status: 201,
    headers: { location: `notes/${note.id}` },
    body: { id: note.id },
  };
}
```

A relative `Location` is resolved against the URL of the request, so from `notes:add` under `/restact`, `notes/17` names
`/restact/act/notes/17`. A reference whose first segment holds `:` starts with `./`, as `./notes:view`.

`status`, `headers` and `body` are each optional, and any other key fails the call with `invalid-verb-response`.
`detail` is then "the verb returned a response the server cannot send", and the runner's message, which names the key, is
in `restact_failure` for a caller who may replace the verb's code. A symbol key is refused the same way.
`headers` maps names to string values; `content-type` sets the content type and the other names go through
`setHeader`. `body` follows the [return value](#what-a-return-value-becomes) rules, except that a promise there is not
awaited. An HTTP verb's writes commit only when its status is below 400.

A relative `Location` follows the URL the caller used. A verb that an object inherits and that names a fixed object
therefore uses [`apiRoot()`](#apiroot-the-path-of-the-api-root) plus a path in a `Location` too.

### Not supplied

These names exist in the shared JavaScript runner. restact-js does not supply them and does not advertise their feature
tokens (`event-subscriptions`, `llm-connector`, `identity-invoker`, `identity-actor`, `object-binary-write`,
`object-update`, `verb-object-query-select`, `composition-limits`), so what a script sees here is
this package's behavior and not portable. The
[model connector](https://github.com/restact/restact-js/issues/341) is planned for after the first release. An agent can
already [call a verb over MCP](agents.md) without the verb itself needing to call a model.

| Global                                                                                    | What happens                                                                                                                                        |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish(topic, name, data?)`                                                             | Throws `unsupported-feature`, which the script can catch. Uncaught, the call ends `501`.                                                            |
| `llm.complete(request)`                                                                   | Throws `unsupported-feature` in the same way.                                                                                                       |
| `obj.removeBytes()`, `obj.removeBytesAt(path)`                                            | The same. On a server with only the read tier they throw `forbidden`, as every write does.                                                          |
| `composeLimited(verb, input, limits)`                                                     | Throws `unsupported-feature`, and the other verb does not run. Use `compose`.                                                                       |
| `obj.updateAt(path, name, value)`, `obj.updateAtIf(path, name, value, expected, compare)` | The same as `obj.removeBytes()`.                                                                                                                    |
| `obj.querySelect(options)`                                                                | Ends the call with `501` `unsupported-feature`, even inside `try`/`catch`. On a server with only the read tier it answers no rows. Use `obj.query`. |
| `caller.invoker()`, `caller.actor()`                                                      | End the call with `501` `unsupported-feature`, even inside `try`/`catch`.                                                                           |

### The language

The [pinned QuickJS runner](../packages/runner/vendor/js_runner.json) provides the ECMAScript standard built-ins,
`eval` and `new Function` included, and the bindings above. It also has these globals, which are not
in the contract: `console`, `TextEncoder`, `TextDecoder` (UTF-8 only), `URL`, `URLSearchParams`, `structuredClone`,
`crypto.getRandomValues` and `crypto.randomUUID` (there is no `crypto.subtle`), `atob`, `btoa`, `performance`,
`queueMicrotask`, `reportError`, `navigator.userAgent`, `self`, `DOMException` and `InternalError`.
A portable script tests for one with `typeof` before it uses it, as in
`if (typeof console !== "undefined") console.log("played");`. A `queueMicrotask` callback runs inside the call (see
[The entry point](#the-entry-point)). There’s no module loader, so `import`, `export` and
`require` won’t work. The sandbox has no `fetch`, timers, `process`, `Buffer`, `Intl` or
`AbortController`. Avoid naming a top-level variable after a host global you need to use.

## Errors

An uncaught exception in an entry point fails the call, and so does a rejected promise it returns. What the caller sees depends on what was thrown.

| Thrown                                                                                             | Answer                                                     |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| An `Error` with no host code, such as `throw new Error("no title")`                                | `422` `script-error`, with a fixed `detail`                |
| A host error the script did not catch, or rethrew unchanged                                        | The host's code and status, such as `409` `property-final` |
| An `Error` carrying `forbidden`, `not-found`, `conflict` or `invalid-input`                        | That code, with `403`, `404`, `409` or `422`               |
| An `Error` carrying any other lower-kebab-case code of at most 64 bytes                            | `422` with that code                                       |
| An `Error` carrying a code only the server may raise, such as `quota`, `timeout` or `script-error` | `422` `invalid-input`, with the code named in `detail`     |

The same rules apply to a rejected promise.
For `script-error`, `detail` is "the verb's script failed" whatever was thrown. The thrown message and its line and
column are in `restact_failure`, which only a caller who may replace the verb's code receives. See
[when a verb fails while it runs](../packages/core/README.md#when-a-verb-fails-while-it-runs).

To tell every caller why, throw an error with a code of your own. This action refuses an unknown title with `422`
`no-such-game` and the detail "Pick a game on the shelf":

```js
function refusal(code, message) {
  return new Error(`\u0001restact-host-error\u0001${code}\u0001${message}`);
}

function invoke(title) {
  if (!obj.get("games").some((g) => g.title === title)) {
    throw refusal("no-such-game", "Pick a game on the shelf");
  }
  obj.set("lastPlayed", title);
  return { lastPlayed: title };
}
```

That text is sent to whoever called the verb, so put nothing in it that the caller may not read.

A site can also refuse what your verb answers or raises, by a rule it registers on its own server
([site checks](../packages/core/README.md#site-checks)). The caller then gets `422` `result-refused`, with a `detail` that
names neither the rule nor the value. The call's buffered writes are dropped, as for a throw. Writes to other paths,
every `setAtIf` and what a composed action wrote stay, and the answer does not say so. A retry runs your verb again, with
the same `Idempotency-Key` too, so make those writes safe to repeat. For an HTTP verb all writes are dropped and none of
your response header fields is sent.

An action that returns nothing is judged too, and a site's rule may refuse an answer that has no value. A script that
returns plain text must be deployed with `produces=text/plain`. The default type is JSON, and a checked address refuses
text that is not JSON.

### Telling host errors apart

A host error has no `.code` property. The [contract](https://github.com/restact/restact/blob/main/registries/source-language-javascript.md#errors)
puts the code inside its message, between `U+0001` characters:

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
    obj.setAtIf("counters/a", "n", 1, null);
  } catch (e) {
    if (hostCode(e) !== "precondition-failed") throw e;
    return "already set";
  }
  return "set";
}
```

The example returns text, so deploy it with `produces=text/plain`.

Rethrowing the error you caught keeps its code and status. A code of your own uses the same message form, as
`refusal` does above.

The codes a server attests, such as `unauthorized`, `quota`, `timeout` and `cpu-budget`, cannot be raised this
way: the call is answered `422` `invalid-input` instead. The one exception is rethrowing, unchanged, an error an
import handed the script during the same call.

## Running as its owner

By default, a verb uses the caller’s permissions. A host can enable `runsAsOwner: true`
to let an owner deliberately lend their authority to callers. This is separate from
`exec`, which sets who may call a verb.

For example, Alice wants visitors to leave a short message on an object she owns.
On a host with this option enabled, she saves the following as `note.js`. The path and
property are fixed so a visitor can only replace this one message through the verb.

```js
function invoke(input) {
  const { note } = JSON.parse(input);
  if (typeof note !== "string" || note.length > 200) throw new Error("Expected a short note");
  obj.set("note", note);
  return "saved";
}
```

With Alice’s object `alice/notes` already created and separate tokens in `ALICE` and
`BOB`, Alice installs the action and Bob calls it.

```sh
curl -sS -X POST -H "Authorization: Bearer $ALICE" -H 'Content-Type: text/javascript' --data-binary @note.js \
  "$BASE/act/modules?verb=alice/notes:touch&kind=action&exec=public&runs_as=owner&produces=text/plain"
curl -sS -X POST -H "Authorization: Bearer $BOB" -H 'Content-Type: application/json' --data '{"note":"hi"}' \
  "$BASE/act/alice/notes:touch"
```

**Anyone, including an anonymous visitor, can now overwrite this message.** The server
warns Alice about that on deployment. The verb runs as Alice’s subject without her roles,
scopes, groups or claims. It can’t identify the visitor. Only Alice can replace the verb.
See [Runs as owner](../packages/core/README.md#runs-as-owner) for restrictions and audit details.

## Limits

The contract leaves limits to the server. These are the ones in restact-js.

| Limit       | Default                    | Set by                                                                                                                                 | When exceeded                                   |
| ----------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Wall clock  | 2 s                        | `wall_ms` at deploy, at most 30 s                                                                                                      | `504` `timeout`                                 |
| CPU         | 4,000,000 runner ticks     | `maxTicks` on the runner, lower only                                                                                                   | `429` `cpu-budget`, which `catch` cannot stop   |
| Heap        | 24 MiB                     | `mem_mb` at deploy, lower only, down to 1 MiB on a runner with a heap cap (the Node pool has one; elsewhere a value below 24 is `501`) | `507` `memory-limit`, which `catch` cannot stop |
| Input       | 12 MiB                     |                                                                                                                                        | `413` `payload-too-large`                       |
| Source      | 256 KiB                    |                                                                                                                                        | `413` at deploy                                 |
| One object  | 1 MiB                      | `maxObjectBytes`                                                                                                                       | `413` `object-too-large`                        |
| Composition | 8 deep, 16 calls per frame |                                                                                                                                        | `508` `composition-cycle`                       |

A call also ends when its request runs out of time (45 s by default, `requestTimeoutMs`). A stack overflow ends
the call with `507` `memory-limit` too, and `catch` cannot stop it either: the handler never runs.
The runner README lists built-ins that can run past their tick charge.

### Measure a representative call

If discovery lists `invocation-compute-units`, try a function you own with a typical input.
Use a credential for the owner of every verb it calls.

```sh
curl -i -H "Authorization: Bearer $TOKEN" -H 'Prefer: restact-compute-units' \
  'https://example.org/restact/act/demo:greet?input=Sam'
```

`Restact-Compute-Units` gives the total ticks for the call tree on this server. Compare runs on
the same server. The runner enforces `maxTicks` separately for each verb, so a successful tree
can use more than that in total. If the field is absent, usage is unknown. See
[when the core sends the report](../packages/core/README.md#invocation-compute-units).

## Differences from restactd

restact-js uses [restactd’s JavaScript runner](../packages/runner/README.md#provenance).
When moving a script between hosts, check what each host makes available.

- **Language.** On `POST /act/modules` without `lang`, both restact-js and current restactd use
  `Content-Type` to identify the language. Check which languages the target server accepts.
- **Imports restact-js does not supply.** `publish`, `llm.complete`, `obj.removeBytes` and the others
  under [Not supplied](#not-supplied). restact-js stores no binary values, so `obj.getBytes` and `obj.getBytesAt` answer `undefined`.
- **`runs_as=owner`** is off by default: without `createCore({ runsAsOwner: true })` every verb runs as its caller and the
  parameter is `400`. See [Running as its owner](#running-as-its-owner).
- **Optional parts.** Composition needs a compatible runner, `caller` needs `createCore({identity})`, `obj.query` needs a
  store with `scan`, HTTP verbs need `httpVerbs`, and writes need a writable store with `children`.
- **Limits.** restactd meters verbs with WebAssembly fuel as well as ticks and has its own defaults; its
  [configuration](https://github.com/restact/restactd/blob/main/docs/configuration.md) lists them.
