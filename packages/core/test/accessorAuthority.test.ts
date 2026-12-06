// ADR 0039 sections 4, 5, 7, 9, 10 and 12 (task A2), the negative half: what dispatch must NOT let a caller or a
// writer do. Each case that names a restactd issue is a lesson that bug taught. O is draft-byrd-restact-objects-00.md,
// P the protocol draft.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { memoryLedger } from "../src/index.ts";
import { acc, ask, deployAll, none, OBJ, routes, STORED, world } from "./accessor.helpers.ts";
import { adm, arig, spyBody, until } from "./admission.helpers.ts";
import { act, type CRig } from "./compose.helpers.ts";
import { rig as baseRig, type Rig, seed } from "./dataPlane.helpers.ts";
import { streamRequest } from "./deadline.helpers.ts";
import { deploy, rig } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put, putFn, putRaw } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { type Obj, objectRig, refusal, text } from "./object.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import { dep, listing, putRef } from "./webhook.helpers.ts";
import { assertScopeRefused, HDR, STATE_CALLS, scopeOf, watching } from "./writeScope.helpers.ts";

afterEach(() => mock.restoreAll());
const body = (m: string) => (["GET", "HEAD", "DELETE"].includes(m) ? undefined : '{"a":1}');

describe("execute governs a dispatched request (O l.1037-1040)", () => {
  it("the anonymous caller is 401 with the challenge and the accessor does not run", async () => {
    const r = await world();
    await acc(r, "pets/fido:get", { exec: "owner" });
    const res = await ask(r, "GET", OBJ, { as: null });
    await assertProblem(res, 401, "unauthenticated");
    assert.ok(res.headers.get("www-authenticate"), "the provider's challenge");
    none(r);
  });

  for (const [method, name] of [
    ["GET", "get"],
    ["HEAD", "get"],
    ["PUT", "update"],
    ["PATCH", "set"],
    ["POST", "create"],
    ["DELETE", "delete"],
  ] as const) {
    it(`${method} by a caller the ${name} accessor's execute excludes is 403, never the stored answer`, async () => {
      const r = await world();
      await acc(r, `pets/fido:${name}`, { exec: "owner" });
      const res = await ask(r, method, OBJ, { as: "bob", body: body(method) });
      assert.equal(res.status, 403, "not the stored read or write");
      if (method !== "HEAD")
        assert.equal(((await res.json()) as { restact_code: string }).restact_code, "forbidden");
      none(r);
      assert.deepEqual((await r.inner.getObject(OBJ))?.members, STORED);
    });
  }

  it("a less specific accessor never runs in place of the one the caller may not run", async () => {
    const r = await world();
    await acc(r, "pets/fido:get", { exec: "owner" });
    await acc(r, "pets/{id}:get", { exec: "public" });
    const res = await ask(r, "GET", OBJ, { as: "bob" });
    assert.equal(res.status, 403);
    none(r);
    // the control: the wildcard accessor does answer a path the specific one does not cover
    await ask(r, "GET", "/pets/rex", { as: "bob" });
    assert.deepEqual(routes(r), ["pets/{id}:get"]);
  });

  it("the owner reaches the accessor whose execute names the owner only", async () => {
    const r = await world();
    await acc(r, "pets/fido:get", { exec: "owner" });
    const res = await ask(r, "GET", OBJ);
    assert.equal(res.status, 200);
    assert.deepEqual(routes(r), ["pets/fido:get"]);
  });
});

describe("a secrets-mount path is never dispatched (O l.1051; ADR 0030)", () => {
  const mounted = () => {
    const r = baseRig({ accessors: true, secrets: { mounts: MOUNTS, backend: backendOf() } });
    return r;
  };

  it("no method reaches an accessor bound at a mount; the same accessor at an ordinary path does run", async () => {
    const r = mounted();
    for (const [n, kind] of [
      ["get", "function"],
      ["update", "action"],
      ["set", "action"],
      ["create", "action"],
      ["delete", "action"],
    ] as const) {
      await putRaw(r, `vault/{id}:${n}`, {
        declarations: { kind },
        policy: { execute: ["public"] },
      });
      await putRaw(r, `pets/{id}:${n}`, {
        declarations: { kind },
        policy: { execute: ["public"] },
      });
    }
    for (const m of ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"]) {
      await r.call(m, "/vault/db", {
        as: "alice",
        ...(m === "GET" || m === "HEAD" || m === "OPTIONS" || m === "DELETE"
          ? {}
          : { body: '{"value":"x"}' }),
      });
    }
    assert.equal(r.stub.calls.length, 0, "no accessor ran for any method at the mount");
    const res = await r.call("GET", "/pets/rex", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 1, "control: the accessor resolves at an ordinary path");
  });

  it("OPTIONS at a mount keeps today's Allow", async () => {
    const on = mounted();
    const off = baseRig({ secrets: { mounts: MOUNTS, backend: backendOf() } });
    await putRaw(on, "vault/{id}:update", { declarations: { kind: "action" } });
    const a = await on.call("OPTIONS", "/vault/db", { as: "alice" });
    const b = await off.call("OPTIONS", "/vault/db", { as: "alice" });
    assert.equal(a.headers.get("allow"), b.headers.get("allow"));
  });
});

describe("a verify-gated accessor answers the entry gate (H l.1049-1053; ADR 0032 section 8)", () => {
  it("a dispatched request to a gated update is 403 with the gate's detail, and the accessor does not run", async () => {
    const rec = recordingLedger({ durable: true });
    const r = objectRig({
      http: true,
      accessors: { implicitBinding: "allow" },
      secrets: { mounts: MOUNTS, backend: backendOf() },
      webhooks: { ledger: rec.ledger },
    } as never);
    const runs: string[] = [];
    r.use((_o, c) => {
      runs.push(c.source);
      return "ok";
    });
    await putRef(r as unknown as Rig, {
      verifiers: listing({ route: "a/b:update", owner: "alice" }),
    });
    const d = await dep(r, { route: "a/b:update", over: { verify: "github" } });
    assert.equal(d.status, 201, await d.clone().text());
    await seed(r.inner, "/a/b", {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
      members: {},
    });
    const res = await r.call("PUT", "/a/b", { as: "alice", body: '{"x":1}' });
    const b = await assertProblem(res, 403, "forbidden");
    assert.equal(b.detail, "this verb accepts only signed deliveries at its own route");
    assert.deepEqual(runs, [], "the accessor did not run");
    assert.equal(rec.claims.length, 0, "no claim was made for a request that is no delivery");
  });
});

describe("the write scope (ADR 0035; P l.1807-1830)", () => {
  const IN = scopeOf("pets/fido");
  const OUT = scopeOf("other/x");

  for (const method of ["PUT", "PATCH", "DELETE"]) {
    it(`${method} to a path outside the scope is 403 before the body is read, the frame and any stored read`, async () => {
      const w = watching();
      const r = await world({ objects: w.wrap });
      await deployAll(r, ["update", "set", "delete"]);
      w.log.length = 0;
      const spy = spyBody([new TextEncoder().encode('{"a":1}')]);
      const target = `${BASE}/v1${OBJ}`;
      const res = await r.core.fetch(
        streamRequest(method, target, spy.body, { [HDR]: OUT, "content-type": "application/json" }),
        {},
        target,
      );
      await assertScopeRefused(res, OUT);
      assert.equal(spy.pulls, 0, "the body was not read");
      none(r);
      assert.deepEqual(
        w.log.filter((l) => STATE_CALLS.test(l)),
        [],
        "no stored state was touched",
      );
    });
  }

  it("PATCH to a path whose update resolves, with the scope outside and then inside it (OPT/WSCOPE-PATCH)", async () => {
    const r = await world();
    await deployAll(r, ["update"]);
    const out = await ask(r, "PATCH", OBJ, { body: "{}", headers: { [HDR]: OUT } });
    await assertScopeRefused(out, OUT);
    none(r);
    const inside = await ask(r, "PATCH", OBJ, { body: "{}", headers: { [HDR]: IN } });
    assert.equal(inside.status, 200, await inside.clone().text());
    assert.deepEqual(routes(r), ["pets/fido:update"]);
    assert.equal(inside.headers.get(HDR), IN, "the echo is sent on the dispatched answer");
  });

  it("POST is not refused by its path: the accessor runs, and its write outside the scope is forbidden", async () => {
    const r = await world();
    await deployAll(r, ["create"]);
    r.behave["pets/fido:create"] = async (o: Obj) => {
      const e = await refusal(() => o.setAt?.("/other/x", "n", text("v")));
      return { refused: e.code };
    };
    const res = await ask(r, "POST", OBJ, { body: "{}", headers: { [HDR]: IN } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(routes(r), ["pets/fido:create"]);
    assert.deepEqual(await res.json(), { refused: "forbidden" });
    assert.equal(await r.inner.getObject("/other/x"), undefined, "nothing was written there");
  });
});

describe("Idempotency-Key is ignored on a dispatched POST (ADR 0029 section 2)", () => {
  it("two POSTs with one key run the accessor twice and replay nothing", async () => {
    const r = baseRig({ accessors: true, idempotency: { ledger: memoryLedger() } });
    await seed(r.inner, OBJ, { policy: { read: ["public"] }, members: { ...STORED } });
    await put(r, "pets/fido:create", { query: "exec=public" });
    for (let i = 0; i < 2; i++) {
      const res = await r.call("POST", OBJ, {
        as: "alice",
        body: "x",
        headers: { "idempotency-key": "k-1" },
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(res.headers.get("idempotent-replayed"), null);
    }
    assert.equal(r.stub.calls.length, 2, "the second request ran the accessor too");
  });
});

describe("the request takes an admission slot charged to its caller, not the accessor's owner (ADR 0036 section 13)", () => {
  const PUT = (r: ReturnType<typeof arig>, as: string, headers: Record<string, string> = {}) =>
    r.call("PUT", OBJ, { as, body: '{"a":1}', headers });

  it("a second request over the caller's limit is 429 quota; another caller is not held back; a refused precondition takes no slot", async (t) => {
    const r = arig({ accessors: true, admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await seed(r.inner, OBJ, { policy: { read: ["public"] }, members: { ...STORED } });
    await act(r as unknown as CRig, "pets/fido:update", [["out", "ok"]], [], "exec=public");
    const held = PUT(r, "alice");
    await until(() => r.stub.h.entered === 1, "alice's request in the runner", 3000);
    const over = await PUT(r, "alice");
    await assertProblem(over, 429, "quota");
    assert.equal(r.stub.h.entered, 1, "the runner was not called for it");
    const pre = await PUT(r, "alice", { "if-match": "*" });
    await assertProblem(pre, 400, "invalid-input");
    r.stub.h.when = () => false;
    const bob = await PUT(r, "bob");
    assert.equal(bob.status, 200, "bob's request is his own: the owner's slot is not his");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });
});

describe("no read-before-write oracle through an accessor (stackumi/restactd#1323; #404)", () => {
  it("dispatch and Allow decide with an object store whose reads throw", async () => {
    let broken = false;
    const wrap = (inner: object) =>
      new Proxy(inner, {
        get(t, k, rcv) {
          const v = Reflect.get(t, k, rcv);
          if (broken && (k === "getObject" || k === "getAccess") && typeof v === "function")
            return () => {
              throw new Error("store down");
            };
          return v;
        },
      }) as never;
    const r = await world({ objects: wrap });
    await deployAll(r, ["get", "update"]);
    broken = true;
    const get = await ask(r, "GET", OBJ);
    assert.deepEqual(routes(r), ["pets/fido:get"]);
    assert.equal(get.status, 200, await get.clone().text());
    const opt = await ask(r, "OPTIONS", OBJ);
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("allow"), "GET, HEAD, PUT, PATCH, DELETE, OPTIONS");
    const put = await ask(r, "PUT", OBJ, { body: "{}" });
    assert.equal(put.status, 200, await put.clone().text());
    assert.deepEqual(routes(r), ["pets/fido:get", "pets/fido:update"]);
  });

  // The object is unreadable to bob, and the path he asks about may or may not hold one: the answer is one answer.
  for (const exec of ["public", "owner"] as const) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      it(`a non-reader's ${method} to an accessor with execute ${exec} is the same for a present and an absent object`, async () => {
        const r = await world();
        await seed(r.inner, "/pets/hidden", {
          policy: { read: ["owner"] },
          members: { secret: 1 },
        });
        const name = method === "GET" ? "get" : method === "PUT" ? "update" : "delete";
        await acc(r, `pets/{id}:${name}`, { exec });
        const norm = async (res: Response) => ({
          status: res.status,
          code:
            res.status >= 400
              ? ((await res.json()) as { restact_code?: string }).restact_code
              : "ok",
          allow: res.headers.get("allow"),
          cache: res.headers.get("cache-control"),
        });
        const present = await ask(r, method, "/pets/hidden", { as: "bob", body: body(method) });
        const absent = await ask(r, method, "/pets/nothing-here", {
          as: "bob",
          body: body(method),
        });
        assert.equal(
          r.ran.length,
          exec === "public" ? 2 : 0,
          "dispatch decided on the definition alone",
        );
        assert.deepEqual(await norm(present), await norm(absent));
        assert.ok(
          present.status !== 404,
          "the accessor answered, not the object's own non-reader 404",
        );
      });
    }
  }

  it("an accessor's own read of what the caller may not read stays under the object policy", async () => {
    const r = await world();
    await seed(r.inner, "/pets/hidden", { policy: { read: ["owner"] }, members: { secret: 1 } });
    await acc(r, "pets/{id}:get");
    r.behave["pets/{id}:get"] = (o: Obj) => ({ saw: o.get?.("secret") });
    const res = await ask(r, "GET", "/pets/hidden", { as: "bob" });
    assert.ok(!JSON.stringify(await res.json()).includes('"saw":1'), "no secret in the answer");
  });
});

describe("a non-owner cannot bind an accessor on an ancestor and answer its descendants (stackumi/restactd#282)", () => {
  it("bob's deploy of an accessor above alice's object is refused, and alice's requests run nothing of his", async () => {
    const r = rig({ accessors: true });
    await seed(r.inner, "/pets", { owner: "alice", policy: { read: ["public"] }, members: {} });
    await seed(r.inner, OBJ, {
      owner: "alice",
      policy: { read: ["public"] },
      members: { ...STORED },
    });
    for (const route of ["pets:get", "pets/{id}:get", "pets:update"]) {
      const res = await deploy(r, route, {
        as: "bob",
        kind: route.endsWith("get") ? "function" : "action",
        query: "exec=public",
      });
      assert.ok(res.status === 403 || res.status === 409, `${route}: ${res.status}`);
    }
    assert.equal((await r.innerVerbs.list()).items.length, 0, "nothing of bob's was stored");
    const res = await r.call("GET", OBJ, { as: "alice" });
    assert.deepEqual(await res.json(), STORED);
    assert.equal(r.stub.calls.length, 0);
  });

  it("an accessor bob owns on his own object answers that object only, not a sibling or an ancestor", async () => {
    const r = rig({ accessors: true });
    await seed(r.inner, "/zoo/other", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { ...STORED },
    });
    const res = await deploy(r, "zoo/bobs:get", {
      as: "bob",
      kind: "function",
      query: "exec=public",
    });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal((await r.call("GET", "/zoo/bobs", { as: "alice" })).status, 200);
    assert.equal(r.stub.calls.length, 1, "control: it answers his own object");
    const sib = await r.call("GET", "/zoo/other", { as: "alice" });
    assert.deepEqual(await sib.json(), STORED);
    assert.equal(r.stub.calls.length, 1, "alice's sibling object ran nothing of bob's");
  });
});

describe("what an accessor reads and is charged (ADR 0039 sections 8, 10, 12)", () => {
  it("path() reads the requested object, for a literal route, a wildcard one and a child", async () => {
    const r = await world();
    await acc(r, "pets/{id}:get");
    await acc(r, "pets/{id}/legs:get");
    r.behave["pets/{id}:get"] = (o: Obj) => o.path?.();
    r.behave["pets/{id}/legs:get"] = (o: Obj) => o.path?.();
    const a = await ask(r, "GET", "/pets/fido");
    assert.equal(await a.json(), "pets/fido");
    const b = await ask(r, "GET", "/pets/rex");
    assert.equal(
      await b.json(),
      "pets/rex",
      "the matched segment, for an object that holds nothing",
    );
    const c = await ask(r, "GET", "/pets/rex/legs");
    assert.equal(await c.json(), "pets/rex/legs");
  });

  it("the stored PUT's quota check does not run for a dispatched PUT (ADR 0033)", async () => {
    const r = baseRig({ accessors: true, ownerQuota: { objectBytes: 200 } });
    await put(r, "pets/fido:update", { query: "exec=public" });
    const big = JSON.stringify({ s: "x".repeat(400) });
    const stored = await r.call("PUT", "/pets/rex", { as: "alice", body: big });
    assert.equal(stored.status, 429, "control: a stored PUT of this body is over the cap");
    const res = await r.call("PUT", OBJ, { as: "alice", body: big });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 1);
  });

  it("MCP get_object reads storage with a get accessor defined, while HTTP runs the accessor", async () => {
    const r = baseRig({ accessors: true, mcp: true });
    await seed(r.inner, OBJ, { policy: { read: ["public"] }, members: { ...STORED } });
    await putFn(r, "pets/fido:get", { query: "exec=public" });
    const http = await r.call("GET", OBJ, { as: "alice" });
    assert.equal(r.stub.calls.length, 1, "HTTP ran the accessor");
    assert.equal(await http.text(), "out");
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_object", arguments: { path: OBJ } },
        }),
      }),
      {},
      null,
    );
    const rpc = (await res.json()) as {
      result?: { structuredContent?: unknown; isError?: boolean };
    };
    assert.notEqual(rpc.result?.isError, true, JSON.stringify(rpc));
    assert.deepEqual(rpc.result?.structuredContent, STORED);
    assert.equal(r.stub.calls.length, 1, "the tool did not run the accessor");
  });
});
