# Use data your app already has

The game club already keeps its games and loans in a database. You can use that
database in two ways. A native verb lets people call an operation your app already
performs. A custom store gives each row its own REST:ACT URL.
[Compare the two approaches](#which-route) or start with this native verb.
It lists only the games the caller has borrowed
([`native-verbs.ts`](../examples/existing-data-node/src/native-verbs.ts)).

```ts
{
  route: "loans:mine",
  kind: "function",
  owner: CLUB,
  policy: { execute: "public" },
  produces: "application/json",
  async handler(ctx) {
    if (ctx.principal.sub === null)
      throw new VerbError("forbidden", "sign in to see your loans");
    // Scoped to the caller. The signal goes to the query function so it can cancel when the request ends.
    const loans = await db
      .query(
        `SELECT loans.id, games.title FROM loans JOIN games ON games.id = loans.game_id
         WHERE loans.member = ? AND loans.returned_at IS NULL ORDER BY loans.id`,
        [ctx.principal.sub],
        { signal: ctx.signal },
      )
      .catch(failed(db, ctx));
    return json(loans);
  },
},
```

The handler reaches the database through one function, `db.query(sql, params, { signal })`. Prisma, Drizzle or a raw driver
all fit behind a function of that shape.

## Which route

| You have                                                | Use                                               |
| ------------------------------------------------------- | ------------------------------------------------- |
| A query, a write or a domain action your app implements | A [native verb](#a-native-verb-over-an-app-table) |
| Rows that callers should read or write as objects       | A [store of your own](#rows-as-objects)           |

A native verb keeps your rules where they are. The handler runs your query and your checks and returns bytes. The core adds
discovery, the caller's identity and the response headers. Pick it when the operation matters more than the row: returning a
loan, or listing what one member has out with a join.

A store exposes each row as an object with an owner, a policy and a version. The core serves it with its own policy
checks, ETags and data-plane verbs. Pick it when callers should treat your rows as objects at a path.

A host can use both routes, and the example does, as two cores. An uploaded verb can also compose a native one, as
[below](#an-uploaded-verb-that-composes-it).

## A native verb over an app table

The club needs two operations. The function above lists a member’s loans. An action below records
a return. Both use this helper to distinguish a database outage from other errors.

```ts
// An outage is one the caller may retry. Any other failure is logged for the host, since a thrown error's text is sent
// nowhere, and rethrown so the caller gets the fixed-detail 500.
const failed =
  (db: ClubDb, ctx: Ctx) =>
  (e: unknown): never => {
    if (db.isUnreachable(e)) throw ctx.unavailable(5);
    console.error("loans query failed", e);
    throw e;
  };
```

Only the member who borrowed a game can return it. This action checks ownership and records
the return in a single database update.

```ts
{
  route: "loans:return",
  kind: "action",
  owner: CLUB,
  policy: { execute: "public" },
  produces: "application/json",
  async handler(ctx) {
    if (ctx.principal.sub === null)
      throw new VerbError("forbidden", "sign in to return a loan");
    // The input is untrusted, even when another verb composed this one.
    const loan = parseLoan(ctx.input);
    // One conditional UPDATE: of any number of overlapping requests, one changes the row.
    const changed = await db
      .query(
        `UPDATE loans SET returned_at = CURRENT_DATE
         WHERE id = ? AND member = ? AND returned_at IS NULL RETURNING id`,
        [loan, ctx.principal.sub],
        { signal: ctx.signal },
      )
      .catch(failed(db, ctx));
    // Another member's loan and a missing one answer alike.
    if (changed.length === 0)
      throw new VerbError("not-found", "no open loan of yours has that id");
    return json({ returned: loan });
  },
},
```

When adapting these handlers, check the following details. The full list is in
[Rules for handler authors](../packages/core/README.md#rules-for-handler-authors).

- Both queries filter on `ctx.principal.sub`, so a caller only touches their own rows. A caller without a subject is
  refused before the database is asked.
- `ctx.signal` goes to every query, so the query function can cancel when the request ends. A real query function maps the
  signal to its client's own cancel.
- `ctx.unavailable(5)` is the error to throw when the database cannot be reached. A function's `503` carries
  `Retry-After` only while the call tree has made no write through the core and no native action has run, which holds for
  `loans:mine`. An action's `503` never carries it (`loans:return`), because the core cannot see what an action wrote to
  your state. See [Outcomes](../packages/core/README.md#outcomes).
- Any other failure is logged by the handler, here with `console.error`, because the core sends and logs the text of a thrown
  error nowhere. The caller gets a `500` with a fixed detail, so your SQL error never leaves the server.
- `ctx.input` is untrusted, including when an uploaded verb composed this one, so `parseLoan` checks it.
- The write is one conditional `UPDATE`. Of any number of overlapping requests for the same loan, one changes the row and
  the rest find nothing to change.
- `owner` is `CLUB`, a subject no principal provider issues to a person (rule 12), because owner matchers and `meta` read it.

Hand the verbs to `createCore` with `nativeVerbs`
([`example.ts`](../examples/existing-data-node/src/example.ts)). `common` holds the runner, the principal provider and the
ETag key. A real host loads one stable ETag key from its configuration and shares it between instances.

```ts
const stores = memoryStore();
await claimAnchors(stores.objects);

const loans = createCore({
  ...common,
  basePath: BASES.loans,
  ...stores,
  nativeVerbs: loanVerbs(db),
});
```

`claimAnchors` runs first. Strict object binding is the default once a principal provider is set. Under it the first
caller to `PUT` a path owns the object there and can deploy verbs on it, so the host creates the anchor object of its
native verbs at startup, owned by a subject of its own. The example does the same for `/members`, the parent of the
objects members create.

```ts
// A native verb runs without its anchor object. The host creates it anyway so no member can: the first to PUT a path
// owns it and can deploy verbs there. On a restart the write answers false because the object exists, so the check
// reads the owner back and stops startup if it is not the host's. An anchor holds nothing, so anyone may read it and
// a member's write there is 403.
export async function claimAnchors(objects: ObjectStore): Promise<void> {
  for (const path of ["/loans", "/members"]) {
    await objects.putObject?.(path, { owner: CLUB, members: {}, policy: { read: "public" } }, null);
    if ((await objects.getObject(path))?.owner !== CLUB)
      throw new Error(`${path} is not owned by the host`);
  }
}
```

With the anchors in place, alice's `PUT /act/loans` and her deploy of `loans:all` answer `403`, and so do bob's
`PUT /act/members` and his deploy of `members/{id}:whoami`. Without them each of those answers `201`, and `/loans`
cannot be deleted while the native verbs are registered. See
[Discovery and writes](../packages/core/README.md#discovery-and-writes).

An anchor covers its own path and [the patterns anchored at it](../packages/core/README.md#the-anchor), those whose first
`{id}` comes right after it, such as `members/{id}`. It does not reserve the paths below it:
alice's `PUT /act/members/alice` answers `201`, and so would her `PUT /act/members/bob`, because the first caller to
create a path owns it. A host that needs `members/<sub>` tied to its member creates that object for them.

These are the answers the example prints (alice holds loans 1 and 3, bob holds loan 2):

| Request                                     | Status | Answer                                               |
| ------------------------------------------- | ------ | ---------------------------------------------------- |
| alice `GET /act/loans:mine`                 | 200    | `[{"id":1,"title":"Catan"},{"id":3,"title":"Azul"}]` |
| bob `GET /act/loans:mine`                   | 200    | `[{"id":2,"title":"Wingspan"}]`                      |
| no token `GET /act/loans:mine`              | 403    | problem document, `forbidden`                        |
| alice `POST /act/loans:return` loan 1       | 200    | `{"returned":1}`                                     |
| alice `POST /act/loans:return` loan 1 again | 404    | problem document, `not-found`                        |
| alice `POST /act/loans:return` loan 2       | 404    | problem document, `not-found`                        |

The second return finds no open loan. Loan 2 is bob's, and alice gets the same answer as for a loan that does not exist.
The reference covers the rest of the contract in [Native verbs](../packages/core/README.md#native-verbs).

## An uploaded verb that composes it

A member can upload a verb that calls yours. This one asks `loans:mine` for the caller's loans and returns the titles
([`example.ts`](../examples/existing-data-node/src/example.ts)).

```js
function invoke() {
  const loans = JSON.parse(compose("loans:mine"));
  return JSON.stringify(loans.map((loan) => loan.title));
}
```

Alice first creates an object she owns. With strict binding, trying to upload a verb before creating
that object gets `409` `object-binding`. The `calls` parameter names the other verbs the script can call. The verb is the member's alone unless the deploy sends `exec=public`, which lets everyone
run it. In this excerpt of [`main.ts`](../examples/existing-data-node/src/main.ts), `show` sends
one request through the core as that member and prints the answer.

```ts
await show("loans", "alice", "PUT", "/act/members/alice", {
  body: JSON.stringify({ name: "alice", $policy: { read: "owner", write: "owner" } }),
  type: JSON_TYPE,
});
await show(
  "loans",
  "alice",
  "POST",
  "/act/modules?verb=members/alice:titles&kind=function&calls=loans:mine&exec=public",
  {
    body: TITLES_SOURCE,
    type: "text/javascript",
  },
);
```

Alice wrote the filter, but `loans:mine` looks up the person using it. After Alice returns loan 1,
her `GET /act/members/alice:titles` returns `["Azul"]`. Bob gets `["Wingspan"]` at the same URL.
If Alice omits `calls=loans:mine` when she uploads the verb, the nested call fails with `403` and `not-declared`.

## Rows as objects

A store of your own serves rows as objects. This one is read-only: the games row with id 1 is the object at `/games/1`
([`games-store.ts`](../examples/existing-data-node/src/games-store.ts)).

```ts
export function gamesStore(db: ClubDb): ObjectStore {
  return {
    consistency: "eventual",
    atomicConditional: false,
    async getObject(path, opts) {
      const id = /^\/games\/([1-9]\d*)$/.exec(path)?.[1];
      if (id === undefined) return undefined;
      const [row] = await db.query(
        "SELECT title, min_players, max_players FROM games WHERE id = ?",
        [Number(id)],
        opts,
      );
      if (row === undefined) return undefined;
      return {
        owner: CLUB,
        policy: { read: "public", write: "owner" },
        // The row's content is its version, so the ETag changes when the row does.
        version: JSON.stringify(row),
        members: row,
      };
    },
  };
}
```

The store supplies the owner, the policy and a version. The version drives the ETag. Without the `policy` member the
row would be [its owner's alone](../packages/core/README.md#an-object-without-a-policy): a store that returns an owner
has to return a policy for anyone else to read the object. For a caller of the example:

- `GET /act/games/1` answers `200` with the row and an `ETag`.
- The same request with `If-None-Match` set to that ETag answers `304`.
- `PUT /act/games/1` answers `405`, because the store has no write methods.
- `GET /act/games/9999` answers `404`, and so does `GET /act/games/01`, because the pattern takes no leading zero.

If the store throws, the caller gets `503`. Log the failure in the store because the core doesn’t log it.

A writable store has to do more. `putObject` and `deleteObject` take an `ifVersion` and must check it and write in one
atomic step, and the store declares `atomicConditional: true`. A store that declares `atomicConditional: false` and still
has write methods is treated as read-only, and `createCore` logs a warning naming it. Strict binding also needs the object
store to have `foreignBelow`, and the verb store to be built as its pair: `anchored`, and for a writable verb store `putBound` and `anchors` set to that object store. `createCore` throws a
`TypeError` naming a missing member. See [Object binding](../packages/core/README.md#object-binding). The suites in
`@restact/core/contract` check a writable store against these rules; see
[The store contract suites](../packages/core/README.md#the-store-contract-suites) and the rest of
[Stores](../packages/core/README.md#stores).

The example runs the games store as a second core. A core has one object store, and under strict binding a core that takes
member uploads needs writable stores for its objects and verbs. The loans core keeps `memoryStore()` and the native verbs.
The games core takes the host's store with a verb store that has no write methods, so it takes no uploads:

```ts
const games = createCore({
  ...common,
  basePath: BASES.games,
  objects: gamesStore(db),
  verbs: readOnlyVerbs,
  artifacts,
});
```

The two cores mount at different base paths, `/restact` and `/restact-games`, so a host serves both.

## What is not there yet

- Mounting stores by path prefix, so one core could serve your rows next to its own objects:
  [restact-js#266](https://github.com/restact/restact-js/issues/266).
- Native HTTP verbs, a native verb that answers as an HTTP verb and chooses its own status, headers and body
  ([ADR 0011](decisions/0011-http-verbs.md)). [ADR 0040](decisions/0040-native-verbs.md) covers function and action verbs
  only: [restact-js#541](https://github.com/restact/restact-js/issues/541).

## Run it

```sh
pnpm --filter @restact/example-existing-data-node start
```

The [example's README](../examples/existing-data-node/README.md) shows the output and what to look for.
