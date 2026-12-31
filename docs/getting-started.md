# Give the club a hand picking a game

[Documentation](README.md) · [Project overview](../README.md)

The club’s filter suggests games for a given number of players. This week the
club picked Kites. Next week they’d like to try something else. You’ll save
their choice and change the filter to skip it, all while the server is running.

**Coming from the README?** Keep both terminals open. You can
[check the shelf](#create-the-object) or [go straight to recording a game](#remember-what-you-played).
Restarting the example clears the shelf and invalidates your token.

## Start a server

If you’re starting here, follow the [Hono setup](../examples/hono-node/README.md#run)
or the [Express setup](../examples/express-node/README.md#run). Stop after the discovery
request. Keep the `BASE` and `TOKEN` you set in your second terminal.

## Create the object

If you haven’t yet, [create the shelf](../README.md#create-the-shelf) and
[add the filter](../README.md#add-the-filter). Use your running server’s `BASE` for both.
The shelf is an **object**, a collection of properties at a path. The filter is a
**function**, a verb that can read those properties. Inspect them and try four players.

```sh
curl -sS "$BASE/act/shelf"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/act/shelf:fits/meta"
curl -sS "$BASE/act/shelf:fits?input=4"
```

The first request returns all three games. The second describes the function, including
its name, kind and the interfaces it can use. Only you can read that description,
so the second request needs your token. Anyone can run the filter. The last runs the function and returns `["Kites","Red Moon"]`. A client
that doesn’t know the route yet can look it up in
[discovery](../packages/core/README.md#discovery-document).

## Remember what you played

The vote goes to Kites. The club wants to give the other games a turn next week. You need
a way to record the choice, and `fits` is a function, so it can’t write. Add an **action**
called `played` to the same shelf.

```sh
curl -sS "$BASE/act/modules?verb=shelf:played&kind=action" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/javascript' \
  --data 'function invoke(title) {
    if (!obj.get("games").some(g => g.title === title)) {
      throw new Error("Pick a game on the shelf");
    }
    obj.set("lastPlayed", title);
    return { lastPlayed: title };
  }'
```

This upload leaves out the `exec=public` you gave `fits`, so only the verb’s owner can call
this action. The example token identifies you as `dev-user`, the owner of both the shelf and
the verb. Send the title in a POST body.

```sh
curl -sS "$BASE/act/shelf:played" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/plain' --data 'Kites'
```

```json
{ "lastPlayed": "Kites" }
```

Read the shelf again with `curl -sS "$BASE/act/shelf"`. You’ll see `lastPlayed` alongside
`games`. Try sending a title that isn’t on the shelf. You’ll get `422 script-error` and
the previous choice will still be there. You own this verb, so the response has your
“Pick a game on the shelf” in `restact_failure.message`. A caller who may run a verb
but not replace its code sees only a [fixed `detail`](authoring-verbs.md#errors).

## Change the rule

Ask for four-player games again. You’ll still get Kites. The shelf remembers it, but the
filter hasn’t learned the club’s new rule yet.

A verb has its own URL for its source. Replace just the code with `PUT`. This keeps
the function’s name, output type and permissions.

```sh
curl -sS -i -X PUT "$BASE/act/shelf:fits/code" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/javascript' \
  --data 'function invoke(input) {
    const n = Number(input);
    const last = obj.get("lastPlayed");
    return (obj.get("games") ?? [])
      .filter(g => g.min <= n && n <= g.max && g.title !== last)
      .map(g => g.title);
  }'
```

Now follow the same link you gave the club.

```sh
curl -sS "$BASE/act/shelf:fits?input=4"
```

```json
["Red Moon"]
```

If you’re following the [agent walkthrough](agents.md#see-what-the-agent-sees), repeat
the MCP request now. If you have [the club page](#put-the-filter-on-a-page) open, click
**Check the shelf** again. Next, compare what a visitor and the shelf’s owner can see.

## Set a policy

So far anyone who can reach this example can read the shelf, because its `$policy` says so. Make it private.

```sh
curl -sS -i -X PUT "$BASE/act/shelf" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"$policy":{"read":"owner"}}'
```

A policy-only update returns `204` and leaves the games alone. Compare these requests.

```sh
curl -sS -i "$BASE/act/shelf"
curl -sS "$BASE/act/shelf:fits?input=4"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/act/shelf:fits?input=4"
```

- The anonymous read gets `404`. The server hides the existence of a private object.
- The anonymous function call returns `[]`. Anyone can still run `fits`, but `obj.get("games")`
  returns `undefined` for this visitor. That’s why the revised function has a fallback.
- With your token the same function sees the games and returns `["Red Moon"]` if Kites
  was the last game played.

Three permissions matter here. Visitors can run `fits` because you set `exec=public`.
They can’t read the games or the source code. To share the code while keeping the
games private, change the verb’s policy. Keep credentials out of the source.

```sh
curl -sS -i -X PUT "$BASE/act/shelf:fits/policy" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"read":["public"]}'
```

See [who may do what](access.md) to share with one person or a group, and
[policy matchers](../packages/core/README.md#the-policy-profile) for every entry a rule can hold. The
[two-caller example](../examples/two-principal-node/README.md) shows how object policies apply to a query across many
objects.

To let everyone read this demo shelf again, send the policy you created it with.

```sh
curl -sS -i -X PUT "$BASE/act/shelf" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"$policy":{"read":["public"]}}'
```

Sending `null` for `$policy` removes it instead. An
[object without a policy](../packages/core/README.md#an-object-without-a-policy) is its owner’s alone.

## Put the filter on a page

Give club members a form where they can enter a player count. It calls the same
public URL you tried with curl, so the browser never needs an operator token.
Adding the page requires a restart. After that you can change the filter
without editing the page or restarting the server.

Start with the [Hono server](../examples/hono-node/src/server.ts) or the
[Express server](../examples/express-node/src/server.ts). Put this block immediately
before `serve(...)` in Hono or `app.listen(...)` in Express. Then add the route for your framework right below the
block, still before the server starts.

```ts
const page = `<!doctype html>
<html lang="en">
  <title>Game night</title>
  <h1>What can we play?</h1>
  <form>
    <label>Players <input name="input" type="number" min="1" value="4" required></label>
    <button>Check the shelf</button>
  </form>
  <p role="status"></p>
  <script>
    const form = document.querySelector("form");
    const result = document.querySelector('[role="status"]');
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const query = new URLSearchParams(new FormData(form));
      try {
        const response = await fetch("/restact/act/shelf:fits?" + query);
        if (!response.ok) throw new Error();
        const games = await response.json();
        result.textContent = games.join(", ") || "No matches tonight.";
      } catch {
        result.textContent = "Couldn’t read the shelf.";
      }
    });
  </script>
</html>`;
```

For Hono, add this route.

```ts
app.get("/club", (c) => c.html(page));
```

For Express, use this one.

```ts
app.get("/club", (_req, res) => res.send(page));
```

Start or restart [Hono](../examples/hono-node/README.md#run) or
[Express](../examples/express-node/README.md#run) to serve the new page.
Use the fresh token and the matching `BASE` in your second terminal, then
[create the shelf and add the filter](../README.md#create-the-shelf).
Open [the Hono page](http://127.0.0.1:8787/club) or [the Express page](http://127.0.0.1:8788/club)
and click **Check the shelf**. You should see **Kites, Red Moon**.

Keep the page open. In the terminal, [record Kites and change the rule](#remember-what-you-played).
Click the button again. This time only **Red Moon** appears. The club can revise the
rule again tomorrow without touching this page.

## Mounting

The examples keep everything in memory, so Ctrl-C gives you a clean slate.
To keep the shelf between restarts, [mount the core in your app](mounting.md)
and [use SQLite](../packages/store-sql/README.md#sqlite). To keep experimenting
locally, [write a verb in a file](authoring-verbs.md#a-first-verb) or
[connect an agent over MCP](agents.md).

## When the first call fails

Add `-i` to curl to see the status. Look for `restact_code` and `detail` in the JSON response.

| Symptom                                     | What to check                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 unauthorized`                          | Paste the current server’s entire `TOKEN=...` line into the shell running curl. The token expires after an hour and changes on restart.                                                                                                                                                                                         |
| `403 forbidden` on a write                  | Check the owner and [binding rules](../packages/core/README.md#object-binding). Only an operator may install a site-wide verb like `:ping`.                                                                                                                                                                                     |
| `401` or `403` on someone else’s call       | A new verb is its owner’s alone. Upload it with `exec=public`, or set its [`policy`](#set-a-policy).                                                                                                                                                                                                                            |
| `403` mentioning the host                   | Use `127.0.0.1` locally. For a deployed app, configure the [host allowlist](../packages/core/README.md#host-allowlist).                                                                                                                                                                                                         |
| `405`                                       | Call a function with GET and an action with POST. To install a verb, `POST` it to `/act/modules`; to change one, `PUT` to its `/code`.                                                                                                                                                                                          |
| `409 object-binding`                        | On a deploy, create the object first; a caller who can’t read the object sees the same error. On an object `DELETE`, delete the verbs in `restact_blocking_verbs` first.                                                                                                                                                        |
| `415` on upload                             | Send `Content-Type: text/javascript` for source and `application/json` for object data.                                                                                                                                                                                                                                         |
| `422`                                       | Check `detail`. A syntax error is reported at deployment. A runtime exception shows its message in `restact_failure` to callers who may replace the verb.                                                                                                                                                                       |
| `createCore` says the runner cannot preempt | Use [a pool](../packages/runner/README.md#node-worker-pool) for user uploads, or the [process pool](../packages/runner/README.md#node-on-linux-process-pool) on Linux for tenants who don’t trust each other. Only opt into [trusted verbs](../packages/core/README.md#trusted-verbs) if you control all the code in the store. |
