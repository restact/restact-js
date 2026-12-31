# One verb, two callers

[Documentation](../../docs/README.md) · [Project overview](../../README.md)

Alice and Bob each keep a private note. Alice also shares a note with everyone.
Both ask for their notes at the same URL. Here’s what each gets back.

| Caller | GET `/restact/act/notes:mine`    |
| ------ | -------------------------------- |
| Alice  | `["notes/alice","notes/shared"]` |
| Bob    | `["notes/bob","notes/shared"]`   |

Here’s the entire function from [the example](src/example.ts).

```js
function invoke() {
  const page = obj.query({ prefix: "notes/", limit: 100 });
  return JSON.stringify(page.objects.map((o) => o.path));
}
```

The operator installs it once, with `exec=public` so that others may run it. Each time
it runs, `obj.query` returns only the notes the caller may read. That’s why the function
can leave out a check for Alice or Bob.

## Run

This example calls `core.fetch` directly and signs its own tokens, so you won’t need a
listening server or a login. [Clone the repository](../../README.md#try-it), then run
these commands from its root with Node 22.18+ and pnpm 12.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-two-principal-node start
```

## What to look for

After the two reads, Bob tries to install code on Alice’s notes. The errors are
part of the example.

- **409 on the private note.** Bob can’t see the object, so the error is the same one
  he’d get for a missing path.
- **403 on the shared note.** He can read it. Only the owner with write access can
  attach a verb there. Alice’s next request succeeds.
- **403 on `:mine`.** A verb installed at the root reaches across the site. Only
  the operator can replace it here.

The discovery line lists `host` and `object`. The app sets `grants: { compose: "deny" }`,
so this function can’t call another verb, even though it’s running on the Node pool.

## Output

```text
alice PUT  /act/notes/alice
      201
bob   PUT  /act/notes/bob
      201
alice PUT  /act/notes/shared
      201
ops   POST /act/modules?verb=:mine&kind=function&exec=public
      201  deployed :mine
alice GET  /act/notes:mine
      200  ["notes/alice","notes/shared"]
bob   GET  /act/notes:mine
      200  ["notes/bob","notes/shared"]
alice GET  /.well-known/restact
      200  :mine has host, object
bob   POST /act/modules?verb=notes/alice:peek&kind=function
      409  object-binding: no object exists at /notes/alice; create it first with PUT /restact/act/notes/alice
bob   POST /act/modules?verb=notes/shared:peek&kind=function
      403  forbidden: only the owner of /notes/shared, with write access to it, may bind or change a verb there
alice POST /act/modules?verb=notes/alice:peek&kind=function
      201  deployed notes/alice:peek
bob   POST /act/modules?verb=:mine&kind=function
      403  forbidden: a verb at root scope reaches every object, so only an operator may define or replace one; deploy it under an object path, or set the operator option of createCore to accept this caller
alice GET  /act/notes:mine
      200  ["notes/alice","notes/shared"]
```

Run `pnpm --filter @restact/example-two-principal-node test` to check the outcomes.
[Who may do what](../../docs/access.md) explains the rules behind them.
The core reference explains [object policies](../../packages/core/README.md#object-data-and-policy),
[grant limits](../../packages/core/README.md#grant-ceiling) and
[who can attach code](../../packages/core/README.md#object-binding).
