// ADR 0030 threat model: a value sent to the mount is found nowhere the core can show it. One long session of seals,
// every refusal and failure, with the value in the body, the query, a header, a wrong member and ifVersion, then a
// scan of every response, every record written to the store, the object at rest and every log line.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertClean,
  captureLogs,
  DELEGATED,
  mounted,
  PUT,
  REF,
  SEAL,
  sealed,
  send,
  VALUE,
} from "./secrets.helpers.ts";

const SEAL_REF = `${REF}:seal`;

describe("the value never appears", () => {
  it("across seals, refusals, backend failures, reads and a delete", async (t) => {
    const logs = captureLogs(t);
    const lines: string[] = [];
    const r = mounted({
      mcp: true,
      maxObjectBytes: 2048,
      log: (e) => void lines.push(JSON.stringify(e)),
    });
    await sealed(r);
    await sealed(r);

    const refuse = async (status: number, what: string, res: Promise<Response>) =>
      assert.equal((await res).status, status, what);
    const post = (path: string, body: unknown, h: Record<string, string> = {}, as = "alice") =>
      send(r, "POST", path, as, body, h);
    const good = { value: VALUE };

    for (const q of [`value=${VALUE}`, `input=${VALUE}`, `ifVersion=${VALUE}`]) {
      await refuse(400, q, post(`${SEAL_REF}?${q}`, good));
    }
    await refuse(405, "GET with input", send(r, "GET", `${SEAL_REF}?input=${VALUE}`, "alice"));
    const headers: Record<string, string>[] = [
      { "if-match": `"${VALUE}"` },
      { "idempotency-key": VALUE },
      { prefer: `respond-async, x=${VALUE}` },
    ];
    for (const h of headers) {
      await refuse(400, Object.keys(h).join(), post(SEAL_REF, good, h));
    }
    await refuse(403, "delegated", SEAL(r, DELEGATED, good));
    await refuse(403, "out of scope", post(SEAL_REF, good, { "restact-write-scope": '"/pets"' }));
    await refuse(401, "anonymous", SEAL(r, null, good));
    await refuse(413, "over the cap", SEAL(r, "alice", { value: VALUE, pad: "x".repeat(4096) }));
    for (const [what, body] of [
      ["malformed JSON", `{"value":"${VALUE}`],
      ["a JSON string", JSON.stringify(VALUE)],
      ["a repeated name", `{"value":"${VALUE}","value":"${VALUE}"}`],
      ["a value that is not a string", { value: [VALUE] }],
      ["a wrong member alone", { secret: VALUE }],
      ["a wrong member beside value", { value: "x", secret: VALUE }],
      ["the value as a member name", { value: "x", [VALUE]: 1 }],
      ["ifVersion that is not a string", { value: "x", ifVersion: [VALUE] }],
    ] as const) {
      await refuse(400, what, SEAL(r, "alice", body));
    }
    await refuse(412, "ifVersion", SEAL(r, "alice", { value: "x", ifVersion: VALUE }));
    await refuse(404, "a stranger", SEAL(r, "bob", good));
    await refuse(404, "off the mount", post("/pets/fido:seal", good));
    await refuse(400, "a PUT of value", PUT(r, "alice", good));
    await refuse(
      415,
      "a PUT of text",
      PUT(r, "alice", VALUE, REF, { "content-type": "text/plain" }),
    );

    // a failing backend, quoting the value in its own error
    r.b.opts.failPut = true;
    await refuse(503, "backend down", SEAL(r, "alice", good));
    r.b.opts.failPut = false;

    // reads by owner, stranger and anonymous, and the MCP facet
    for (const who of ["alice", "bob", null]) await send(r, "GET", REF, who);
    for (const [name, args] of [
      ["get_object", { path: REF }],
      ["call_action", { route: SEAL_REF.slice(1), input: good }],
      ["list_verbs", {}],
    ] as const) {
      const rpc = await r.core.fetch(
        new Request("http://localhost/restact/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        {},
        null,
      );
      r.seen.push(await rpc.text());
    }
    // a delete whose backend fails, then one that succeeds
    r.b.opts.failDelete = true;
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 503);
    r.b.opts.failDelete = false;
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);

    assert.ok(
      r.b.ops.some((o) => o.op === "put"),
      "the backend did receive a value, so the scan has something to miss",
    );
    await assertClean(r, [...logs, ...lines], [REF, "/vault/other"]);
  });
});
