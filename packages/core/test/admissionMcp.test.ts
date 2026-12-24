// Admission over /mcp (ADR 0036 sections 10 and 14, R6, R10): the facet authenticates before it reads a body, charges the
// principal's share (the anonymous bucket without a credential), and answers a bad credential as an HTTP 401 before any
// byte is read. A tools/call holds a slot like an invocation does.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, arig, enc, MiB, okVerb, okVerbPublic, spyBody, until } from "./admission.helpers.ts";
import { ANON, assertProblem, BASE } from "./helpers.ts";

const MCP = `http://localhost${BASE}/mcp`;
const call = (route: string, id = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "call_action", arguments: { route } },
  });
const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const init = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18" },
});
const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

type R = ReturnType<typeof mrig>;
function mrig(over: Parameters<typeof arig>[0] = {}) {
  const r = arig({ ...over, mcp: true });
  // x-as names the caller; "Bearer bad" is a credential the provider refuses.
  r.provider.authenticate = ((req: Request) => {
    r.provider.calls++;
    if (req.headers.get("authorization") === "Bearer bad")
      return Promise.resolve({ refuse: "unauthorized" as const });
    const sub = req.headers.get("x-as");
    return Promise.resolve(
      sub === null
        ? { principal: ANON }
        : { principal: { sub, roles: [], groups: [], scopes: [], claims: new Map() } },
    );
  }) as never;
  return r;
}
const mcp = (
  r: R,
  body: string | ReadableStream<Uint8Array>,
  as: string | null = "alice",
  headers: Record<string, string> = {},
) =>
  r.core.fetch(
    new Request(MCP, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(as === null ? {} : { "x-as": as }),
        ...headers,
      },
      body,
      ...(typeof body === "string" ? {} : { duplex: "half" }),
    } as RequestInit),
    {},
    null,
  );

describe("mcp: a bad credential is an HTTP 401 before any byte is read", () => {
  for (const [name, body] of [
    ["initialize", init],
    ["ping", ping],
    ["tools/list", list],
    ["tools/call", call("k:v")],
  ] as const) {
    it(`${name} with a refused credential is 401 with www-authenticate, the provider asked once, the body unread`, async () => {
      const r = mrig({ hold: false });
      await okVerb(r);
      const before = r.provider.calls;
      const spy = spyBody([enc(body)]);
      const res = await mcp(r, spy.body, null, { authorization: "Bearer bad" });
      await assertProblem(res, 401, "unauthorized");
      assert.ok(res.headers.get("www-authenticate"), "a challenge");
      assert.equal(spy.pulls, 0, "no byte of the body was read");
      assert.equal(r.provider.calls - before, 1, "authenticated once");
      assert.equal(r.stub.h.entered, 0);
    });
  }

  it("a good credential is authenticated once, before the first read of the body", async () => {
    const r = mrig({ hold: false });
    await okVerb(r);
    const order: string[] = [];
    const inner = r.provider.authenticate;
    r.provider.authenticate = (req: Request, host: unknown) => {
      order.push("auth");
      return inner(req, host);
    };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          order.push("pull");
          c.enqueue(enc(ping));
          c.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await mcp(r, body);
    assert.equal(res.status, 200);
    assert.equal(order[0], "auth");
    assert.equal(order.filter((x) => x === "auth").length, 1);
  });
});

describe("mcp: the caller's share is charged", () => {
  it("a tools/call holds a slot until it settles; a second one over calls: 1 is refused, nothing ran", async (t) => {
    const r = mrig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const first = mcp(r, call("k:v"));
    await until(() => r.stub.h.entered === 1, "the first call held");
    const spy = spyBody([enc(call("k:v"))]);
    const res = await mcp(r, spy.body);
    const b = await assertProblem(res, 429, "quota");
    assert.equal(res.headers.get("retry-after"), "1");
    assert.ok(b.detail);
    assert.equal(spy.pulls, 0, "refused before the body was read");
    assert.equal(r.stub.h.entered, 1);
    r.stub.h.release();
    assert.equal((await first).status, 200);
  });

  it("a slow body holds the caller's slot while it is read", async (t) => {
    const r = mrig({ admission: adm({ calls: 1 }), hold: false });
    await okVerb(r);
    let finish!: () => void;
    const gate = new Promise<void>((f) => {
      finish = f;
    });
    const slow = new ReadableStream<Uint8Array>({
      async pull(c) {
        await gate;
        c.enqueue(enc(ping));
        c.close();
      },
    });
    t.after(() => finish());
    const first = mcp(r, slow);
    await new Promise((f) => setTimeout(f, 100));
    await assertProblem(await mcp(r, ping), 429, "quota");
    finish();
    assert.equal((await first).status, 200);
  });

  it("a caller at its limit does not refuse another caller", async (t) => {
    const r = mrig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    r.stub.h.when = () => true;
    const first = mcp(r, call("k:v"), "alice");
    await until(() => r.stub.h.entered === 1, "alice's call held");
    r.stub.h.release();
    assert.equal((await mcp(r, ping, "bob")).status, 200);
    await first;
  });

  it("no credential charges the anonymous bucket, not any caller's share", async (t) => {
    const r = mrig({ admission: adm({ calls: 8, anonCalls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    const first = mcp(r, call("k:v"), null);
    await until(() => r.stub.h.entered === 1, "the anonymous call held");
    await assertProblem(await mcp(r, ping, null), 429, "quota");
    assert.equal((await mcp(r, ping, "alice")).status, 200, "an identified caller is untouched");
    r.stub.h.release();
    await first;
  });

  it("a Content-Length over the 12 MiB input cap is 413 after authentication and unread", async () => {
    const r = mrig({ hold: false });
    const spy = spyBody([enc(ping)]);
    const res = await mcp(r, spy.body, "alice", { "content-length": String(12 * MiB + 1) });
    await assertProblem(res, 413, "payload-too-large");
    assert.equal(spy.pulls, 0);
  });

  it("a Content-Length that cannot fit the share is refused unread", async (t) => {
    const r = mrig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const spy = spyBody([enc(ping)]);
    const res = await mcp(r, spy.body, "alice", { "content-length": String(17 * MiB) });
    assert.ok(res.status === 413 || res.status === 429, `was ${res.status}`);
    assert.equal(spy.pulls, 0);
  });

  it("a chain of 8 frames through a tools/call fits calls: 8 (an /mcp call counts one call)", async () => {
    const r = mrig({ admission: adm({ calls: 8 }), hold: false });
    const { chain } = await import("./admission.helpers.ts");
    const route = await chain(r as never, 8);
    const res = await mcp(r, call(route));
    assert.equal(res.status, 200);
    assert.notEqual(
      (JSON.parse(await res.text()) as { result?: { isError?: boolean } }).result?.isError,
      true,
    );
  });
});
