# Let an agent use the shelf

[Documentation](README.md) · [Project overview](../README.md)

Suppose you ask your assistant, “Five of us are coming tonight. What can we play?”
If the club already has a filter, the assistant can call it. It doesn’t need to
download the collection or invent its own rules for choosing games.

restact-js has an optional [Model Context Protocol (MCP) endpoint](../packages/core/README.md#mcp).
It lets a client discover and invoke verbs and read objects. To **install or edit** a
verb, a person or an authorized agent uses the regular HTTP API. This implementation
doesn’t offer a deployment tool over MCP.

## Turn on MCP

Use the Node example for [Hono](../examples/hono-node/src/server.ts) or
[Express](../examples/express-node/src/server.ts). This walkthrough uses the Node pool
because one verb calls another. Add this option inside the existing `createCore({ ... })` call.

```ts
mcp: true,
```

1. Start or restart [Hono on port 8787](../examples/hono-node/README.md#run) or
   [Express on port 8788](../examples/express-node/README.md#run). Set `BASE` and
   paste the new `TOKEN=...` line in a second terminal.
2. Check that the discovery response lists `mcp-facet` in `service.features`.
   If it’s missing, check that you restarted the server you edited.
3. The in-memory store starts empty. [Create the shelf](../README.md#create-the-shelf)
   and [install the filter](../README.md#add-the-filter) with your server’s `BASE`.
   Come back here once the five-player request returns `["Kites","Night Ferry"]`.

## Describe the question

The club’s link passes the player count as `?input=5`. The MCP tools expect a JSON
object. You’ll add a verb that reads a `players` field and passes the count to
`shelf:fits`. That way the agent and the website always use the same filter.

Run this on the Node example with curl 7.87 or later. `--url-query` handles URL encoding
for the schemas. The `calls` declaration tells the host which other verb this one uses, and
`exec=public` lets callers other than you run it.

```sh
curl -sS "$BASE/act/modules" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/javascript' \
  --url-query 'verb=shelf:suggest' --url-query 'kind=function' --url-query 'exec=public' \
  --url-query 'calls=shelf:fits' \
  --url-query 'description=Find games on the club shelf for this many players.' \
  --url-query 'input_schema={"type":"object","properties":{"players":{"type":"integer","minimum":1}},"required":["players"]}' \
  --url-query 'output_schema={"type":"object","properties":{"games":{"type":"array","items":{"type":"string"}}},"required":["games"]}' \
  --data 'function invoke(input) {
    const { players } = JSON.parse(input);
    if (!Number.isInteger(players) || players < 1) throw new Error("Expected a positive player count");
    return { games: JSON.parse(compose("shelf:fits", String(players))) };
  }'
```

The host publishes [the schemas](../packages/core/README.md#verb-schemas) for clients.
Your code still has to check the input. Here it also parses the result because
`compose` returns text. The two calls share the caller’s permissions and deadline.

## See what the agent sees

The shelf is public and everyone may run both verbs, so you can leave the token out of the MCP
requests. Start with a handshake, then ask for the verbs visible to this caller.

```sh
curl -sS "$BASE/mcp" -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'

curl -sS "$BASE/mcp" -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_verbs","arguments":{}}}'
```

Look for `shelf:suggest` and its description. The MCP tool names stay the same when
someone adds a verb. The client learns the new route from `list_verbs`, then passes
it to `call_function`, because `shelf:suggest` is a function. An action is called with
`call_action`.

```sh
curl -sS "$BASE/mcp" -H 'Content-Type: application/json' --data '{
  "jsonrpc":"2.0", "id":3, "method":"tools/call",
  "params":{"name":"call_function","arguments":{"route":"shelf:suggest","input":{"players":5}}}
}'
```

In the response, look for `result.structuredContent`.

```json
{ "games": ["Kites", "Night Ferry"] }
```

[Record Kites and revise the filter](getting-started.md#remember-what-you-played),
then repeat the last MCP request. Both the shared link and the agent now suggest
only Night Ferry for five players.

## Connect a client

Use `$BASE/mcp` in a client that supports stateless HTTP POST with JSON responses.
For Hono that’s `http://127.0.0.1:8787/restact/mcp`. For Express it’s
`http://127.0.0.1:8788/restact/mcp`. The client needs to be able to
reach that address. A remote agent can’t use your machine’s loopback URL.

For private data, configure the client to send the caller’s bearer token on each request.
The local demo token has operator privileges. Keep it out of prompts and give a real
agent only the authority it needs. Treat descriptions and schemas from other people as
untrusted data. For actions, a client can further restrict writes with
[`Restact-Write-Scope`](../packages/core/README.md#write-scope).

If the server returns HTTP 200 but the tool didn’t work, check `result.isError` and
the problem in `structuredContent`. The [MCP reference](../packages/core/README.md#mcp)
lists supported revisions, request limits and tools, including the current
`list_objects` limitation.
