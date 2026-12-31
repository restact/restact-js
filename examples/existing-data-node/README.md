# Your app's data, two ways

[Documentation](../../docs/README.md) · [Project overview](../../README.md) · [The guide](../../docs/existing-data.md)

The game club already tracks games and loans in a database. This example shows
two ways to let people use that data through REST:ACT.

- **Call an operation the app already has.** Native verbs `loans:mine` and
  `loans:return` run on the core mounted at `/restact`.
- **Read rows as objects.** A read-only store makes each game available at
  `/games/{id}` on a second core mounted at `/restact-games`.

[The guide](../../docs/existing-data.md) explains how to choose. Its examples come from
[src/](src). Both approaches call `db.query(sql, params, { signal })` in [src/db.ts](src/db.ts).
This example uses SQLite in memory. You can put Prisma, Drizzle or a database
driver behind the same function.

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
- The games store runs as a second core at `/restact-games`. Each core has one object store.
  The core that accepts uploads needs a writable store.

The tests in [test/example.test.ts](test/example.test.ts) also cover the database going down (`503` with `Retry-After`), a
database bug (`500` with a fixed detail) and a `403` when a verb tries to call another verb without declaring `calls`.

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
