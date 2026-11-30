// ADR 0030 threat model: a value written through the mount is found nowhere the core can show it. One long session of
// writes, refusals and failures, then a scan of every response, every record written to the store, the object at rest
// and every log line.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertClean, captureLogs, mounted, PUT, REF, send, VALUE } from "./secrets.helpers.ts";

describe("the value never appears", () => {
  it("across writes, rotations, refusals, backend failures, reads and a delete", async (t) => {
    const logs = captureLogs(t);
    const r = mounted({ mcp: true, maxObjectBytes: 2048 });
    assert.equal((await PUT(r, "alice", { value: VALUE, label: "db" })).status, 201);
    assert.equal((await PUT(r, "alice", { value: VALUE })).status, 200);
    // refusals that carry the value in the request body
    for (const body of [
      { value: VALUE, a: null },
      { value: VALUE, version: "mine" },
      { value: VALUE, $policy: null },
    ]) {
      assert.equal((await PUT(r, "alice", body)).status, 400);
    }
    assert.equal((await PUT(r, "alice", VALUE, REF, { "content-type": "text/plain" })).status, 415);
    assert.equal((await PUT(r, "alice", `{"value":"${VALUE}`)).status, 400, "malformed JSON");
    assert.equal((await PUT(r, "alice", { value: VALUE, pad: "x".repeat(4096) })).status, 413);
    assert.equal(
      (await PUT(r, "alice", { value: VALUE, $policy: { read: ["public"] } }, "/vault/other"))
        .status,
      400,
    );
    assert.equal((await PUT(r, "bob", { value: VALUE })).status >= 400, true);
    assert.equal((await PUT(r, null, { value: VALUE })).status, 401);
    // a failing backend, quoting the value in its own error
    r.b.opts.failPut = true;
    assert.equal((await PUT(r, "alice", { value: VALUE })).status, 503);
    r.b.opts.failPut = false;
    // reads by owner, stranger and anonymous, and the discovery document
    for (const who of ["alice", "bob", null]) await send(r, "GET", REF, who);
    const rpc = await r.core.fetch(
      new Request("http://localhost/restact/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_object", arguments: { path: REF } },
        }),
      }),
      {},
      null,
    );
    r.seen.push(await rpc.text());
    // a delete whose backend fails, then one that succeeds
    r.b.opts.failDelete = true;
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 503);
    r.b.opts.failDelete = false;
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);

    assert.ok(
      r.b.ops.some((o) => o.op === "put"),
      "the backend did receive a value, so the scan has something to miss",
    );
    await assertClean(r, logs, [REF, "/vault/other"]);
  });
});
