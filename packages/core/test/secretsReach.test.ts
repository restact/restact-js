// ADR 0030 section 8: no verb, query or tool can name a secret, and nothing the core lists shows that one exists.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy } from "./deploy.helpers.ts";
import { DISCOVERY } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { type ORig, objectRig, refusal, run, text } from "./object.helpers.ts";
import { ask, FULL, type Host, mk, type Page, seed } from "./objectQuery.helpers.ts";
import {
  assertClean,
  backendOf,
  captureLogs,
  DELEGATED,
  KEY,
  kept,
  NAME,
  OWNER_ONLY,
  REF,
  type SRig,
  secret,
  secretRig,
  send,
  VALUE,
} from "./secrets.helpers.ts";

const secrets = () => ({ backend: backendOf() });
const plant = (r: ORig, name: string, members: Record<string, unknown> = { version: "v1" }) =>
  seed(r.inner, `/@secrets/${name}`, { owner: "alice", policy: OWNER_ONLY, members } as never);

describe("a verb of the secret's owner", () => {
  it("is refused every import at the internal key, before the store is asked", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    await plant(r, NAME);
    const got: Record<string, [string, number]> = {};
    r.use(async (o) => {
      const calls = o as unknown as Record<string, (...a: unknown[]) => unknown>;
      for (const at of [KEY, KEY.slice(1)]) {
        for (const [name, ...args] of [
          ["getAt", "version"],
          ["getBytesAt"],
          ["shapeAt"],
          ["setAt", "version", text("x")],
          ["setAtIf", "version", text("x"), null],
          ["removeAt", "version"],
          ["deleteAt"],
        ] as [string, ...unknown[]][]) {
          const before = r.spy.calls.length;
          const { code } = await refusal(async () => calls[name]?.(at, ...args));
          got[`${name} ${at}`] = [code, r.spy.calls.length - before];
        }
      }
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).status, 200);
    assert.equal(Object.keys(got).length, 14);
    for (const [what, [code, stores]] of Object.entries(got)) {
      assert.notEqual(code, undefined, `${what} was not refused`);
      assert.equal(stores, 0, what);
    }
    assert.deepEqual((await r.inner.getObject(KEY))?.members, { version: "v1" });
  });

  it("reads and writes the object at the secret's own path as ordinary data", async () => {
    const b = backendOf();
    const r = objectRig({ secrets: { backend: b } } as never);
    await plant(r, NAME);
    r.use(async (o) => {
      await o.setAt?.(REF, "value", text("plain"));
      await o.setAt?.(REF, "version", text("mine"));
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).status, 200);
    assert.deepEqual((await r.inner.getObject(REF))?.members, { value: "plain", version: "mine" });
    assert.deepEqual((await r.inner.getObject(KEY))?.members, { version: "v1" });
    assert.deepEqual(b.ops, []);
  });
});

for (const h of FULL as Host[]) {
  describe(`query, ${h.name}`, () => {
    const asked = async (r: ORig, args: Record<string, unknown>[]) => {
      let pages: Page[] = [];
      r.use(async (o) => {
        pages = [];
        for (const a of args) pages.push(await ask(o, a as never));
        return "done";
      });
      const res = await run(r, ":v", "alice");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      return pages;
    };

    it("over everything lists the objects alone, in both directions, past any number of secrets", async () => {
      const r = await mk(h, { secrets: secrets() } as never);
      // More than the 10,000 records one call may examine.
      for (let i = 0; i < 10_500; i++) await plant(r, `k/${i}`);
      for (const p of ["/!first", "/a", "/z"]) {
        await seed(r.inner, p, { owner: "alice", policy: OWNER_ONLY, members: { n: 1 } });
      }
      const [up, down] = await asked(r, [{ prefix: "" }, { prefix: "", descending: true }]);
      const paths = (p?: Page) => p?.objects.map((x) => x.path);
      assert.deepEqual(paths(up), ["!first", "a", "z"]);
      assert.deepEqual(paths(down), ["z", "a", "!first"]);
      assert.ok(!JSON.stringify([up, down]).includes("@secrets"));
    });

    it("refuses a prefix below @secrets/", async () => {
      const r = await mk(h, { secrets: secrets() } as never);
      await plant(r, NAME);
      let code: unknown;
      r.use(async (o) => {
        code = (await refusal(() => ask(o, { prefix: "@secrets/" } as never))).code;
        return "done";
      });
      await run(r, ":v", "alice");
      assert.notEqual(code, undefined);
    });
  });
}

const tool = async (r: SRig, name: string, args: unknown) => {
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
  const body = await rpc.text();
  r.seen.push(body);
  return body;
};

describe("HTTP and MCP", () => {
  it("no object path, tool or document names a secret", async () => {
    const r = secretRig({ mcp: true });
    const version = await kept(r);
    for (const path of ["/@secrets/vault/db", "/%40secrets/vault/db"]) {
      for (const m of ["GET", "PUT", "DELETE"]) {
        const res = await send(r, m, path, "alice", m === "PUT" ? { a: 1 } : undefined);
        assert.ok(res.status === 400 || res.status === 404, `${m} ${path}: ${res.status}`);
      }
    }
    const shown = [
      await tool(r, "get_object", { path: KEY }),
      await tool(r, "get_object", { path: REF }),
      await tool(r, "list_verbs", {}),
    ];
    const q = new Request(`http://localhost${DISCOVERY}`, { headers: { "x-as": "alice" } });
    shown.push(await (await r.core.fetch(q, {}, DISCOVERY)).text());
    for (const s of shown) assert.ok(!s.includes(version) && !s.includes("connectors"), s);
  });

  it("seal is an ordinary verb name", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    r.use(() => "ran");
    const made = await deploy(r, "vault/db:seal", { as: "alice", kind: "action" });
    assert.equal(made.status, 201, await made.clone().text());
    const res = await r.call("POST", "/vault/db:seal", { as: "alice", body: { value: "x" } });
    assert.equal(res.status, 200, await res.clone().text());
  });
});

describe("the value never appears", () => {
  it("in an answer, a record, an event or a log line, over writes, refusals, failures and a delete", async (t) => {
    const logs = captureLogs(t);
    const lines: string[] = [];
    const r = secretRig({
      mcp: true,
      maxObjectBytes: 2048,
      log: (e) => void lines.push(JSON.stringify(e)),
    });
    await kept(r);
    await kept(r);
    const good = { value: VALUE };
    const refuse = async (status: number, what: string, res: Promise<Response>) =>
      assert.equal((await res).status, status, what);
    const PUT = (body: unknown, as: string | null = "alice", h: Record<string, string> = {}) =>
      secret(r, "PUT", as, body, NAME, h);

    for (const m of ["GET", "PUT", "DELETE"]) {
      for (const q of ["value", "input", "pageToken"]) {
        const body = m === "PUT" ? good : undefined;
        await refuse(400, q, secret(r, m, "alice", body, `${NAME}?${q}=${VALUE}`));
      }
    }
    for (const q of ["pageToken", "prefix", "pageSize", "filter"]) {
      const res = send(r, "GET", `/secrets?${q}=${VALUE}`, "alice", undefined, {}, true);
      await refuse(400, q, res);
    }
    await refuse(412, "if-match", PUT(good, "alice", { "if-match": `"${VALUE}"` }));
    await refuse(400, "write scope", PUT(good, "alice", { "restact-write-scope": VALUE }));
    await refuse(200, "idempotency key", PUT(good, "alice", { "idempotency-key": VALUE }));
    await refuse(200, "prefer", PUT(good, "alice", { prefer: `respond-async, x=${VALUE}` }));
    await refuse(405, "POST", secret(r, "POST", "alice", good));
    await refuse(403, "delegated", PUT(good, DELEGATED));
    await refuse(401, "anonymous", PUT(good, null));
    await refuse(404, "a stranger", PUT(good, "bob"));
    await refuse(415, "text", PUT(VALUE, "alice", { "content-type": "text/plain" }));
    await refuse(413, "over the cap", PUT({ ...good, connectors: ["x".repeat(4096)] }));
    for (const [what, body] of [
      ["malformed JSON", `{"value":"${VALUE}`],
      ["no JSON at all", VALUE],
      ["form text", `value=${VALUE}`],
      ["a value without quotes", `{"value":${VALUE}}`],
      ["text after the object", `{"value":"x"}${VALUE}`],
      ["single quotes", `{'value':'${VALUE}'}`],
      ["a JSON string", JSON.stringify(VALUE)],
      ["a repeated name", `{"value":"${VALUE}","value":"${VALUE}"}`],
      ["a value that is not a string", { value: [VALUE] }],
      ["a wrong member", { secret: VALUE }],
      ["the value as a member name", { value: "x", [VALUE]: 1 }],
      ["version", { value: "x", version: VALUE }],
      ["a connector", { connectors: [`${VALUE}:x`] }],
      ["a policy", { $policy: { read: [VALUE] } }],
    ] as const) {
      await refuse(400, what, PUT(body));
    }
    r.b.opts.failPut = true;
    await refuse(503, "backend down", PUT(good));
    r.b.opts.failPut = false;

    for (const who of ["alice", "bob", null]) {
      await secret(r, "GET", who);
      await send(r, "GET", "/secrets", who, undefined, {}, true);
    }
    await tool(r, "get_object", { path: REF });
    r.b.opts.failDelete = true;
    await refuse(503, "delete, backend down", secret(r, "DELETE", "alice"));
    r.b.opts.failDelete = false;
    assert.ok([...r.b.kept.values()].includes(VALUE), "the backend holds the value");
    await assertClean(r, [...logs, ...lines]);
    await refuse(204, "delete", secret(r, "DELETE", "alice"));
    await assertClean(r, [...logs, ...lines]);
  });
});
