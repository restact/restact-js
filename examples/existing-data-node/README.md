# Your app's data, two ways

[Documentation](../../docs/README.md) · [Project overview](../../README.md) · [The guide](../../docs/existing-data.md)

A board game club keeps its games and loans in a database it already has. This example reaches that database two ways,
through two cores. Native verbs wrap two operations of the app, `loans:mine` and `loans:return`, on the core at
`/restact`. A read-only store of the host's own serves the games table as objects at `/games/{id}`, on the core at
`/restact-games`. [The guide](../../docs/existing-data.md) explains when to pick which. Every snippet on it is an excerpt
of [src/](src).

Both routes go through one function, `db.query(sql, params, { signal })`, in [src/db.ts](src/db.ts). The example backs it
with an in-memory SQLite database, and a Prisma, Drizzle or raw driver client fits behind the same function.

## Run

This example calls `core.fetch` directly and signs its own tokens, so you won’t need a
listening server or a login. [Clone the repository](../../README.md#try-it), then run
these commands from its root with Node 22.18+ and pnpm 12.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @restact/example-existing-data-node start
```

## What to look for

- Alice and Bob call the same `/act/loans:mine` and each gets their own loans. A caller with no token gets `403`.
- Returning a loan twice answers `200` and then `404`: the second `UPDATE` finds no open loan. Another member's loan
  answers `404` too.
- Alice uploads `members/alice:titles`, which composes `loans:mine`. Each caller gets their own titles through it.
- The host creates `/loans` and `/members` at startup, owned by the club, so no member can own either path or deploy at
  `loans` or at a pattern such as `members/{id}`. Paths below them stay first come, first served. The tests cover both.
- The games store answers `GET` with an `ETag`, `304` for a matching `If-None-Match` and `405` for a write.
- The games store runs as a second core at `/restact-games`. A core has one object store, and the core that takes uploads
  needs writable ones.

The tests in [test/example.test.ts](test/example.test.ts) also cover the database going down (`503` with `Retry-After`), a
database bug (`500` with a fixed detail) and the compose refused with `403` when the upload does not declare `calls`.

## Output

Node prints an `ExperimentalWarning` for `node:sqlite` on stderr. The lines below are stdout. An ETag depends on the per-run
key, so the transcript only says whether one came back.

```text
alice GET    /act/loans:mine
      200  [{"id":1,"title":"Catan"},{"id":3,"title":"Azul"}]  (with an ETag)
bob   GET    /act/loans:mine
      200  [{"id":2,"title":"Wingspan"}]  (with an ETag)
anon  GET    /act/loans:mine
      403  {"type":"about:blank","title":"Forbidden","status":403,"restact_code":"forbidden","detail":"sign in to see you
alice POST   /act/loans:return
      200  {"returned":1}
alice POST   /act/loans:return
      404  {"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found","detail":"no open loan of yo
alice POST   /act/loans:return
      404  {"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found","detail":"no open loan of yo
alice GET    /act/loans:mine
      200  [{"id":3,"title":"Azul"}]  (with an ETag)
alice PUT    /act/members/alice
      201  {"name":"alice"}  (with an ETag)
alice POST   /act/modules?verb=members/alice:titles&kind=function&calls=loans:mine&exec=public
      201  {"route":"members/alice:titles","verb":{"name":"titles","kind":"function","produces":"application/json","callG
alice GET    /act/members/alice:titles
      200  ["Azul"]  (with an ETag)
bob   GET    /act/members/alice:titles
      200  ["Wingspan"]  (with an ETag)
alice GET    /act/games/1
      200  {"title":"Catan","min_players":3,"max_players":4}  (with an ETag)
alice GET    /act/games/1
      304    (with an ETag)
alice PUT    /act/games/1
      405  {"type":"about:blank","title":"Method not allowed","status":405,"restact_code":"method-not-allowed"}
alice GET    /act/games/9999
      404  {"type":"about:blank","title":"Not found","status":404,"restact_code":"not-found"}
```

Run `pnpm --filter @restact/example-existing-data-node test` to check the outcomes. The core reference explains
[native verbs](../../packages/core/README.md#native-verbs) and [stores](../../packages/core/README.md#stores).
