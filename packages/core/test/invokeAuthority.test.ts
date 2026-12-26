// ADR 0009 section 3: authority, core.invoke and its parity with HTTP. Line numbers are the draft's.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { CoreOptions } from "../src/index.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { putPolicy, rig } from "./deploy.helpers.ts";
import { grantRig, noScan } from "./grants.helpers.ts";
import { assertProblem, makeCore, outErr, outOk, stubRunner } from "./helpers.ts";
import { input, MAX_INPUT, put, putFn, putRaw, text, verbProblem, who } from "./invoke.helpers.ts";

const enc = new TextEncoder();
const none = (r: Rig) => assert.deepEqual(r.stub.calls, [], "the runner must not be called");

describe("execute is decided on the effective definition's stored policy (l.1298-1302)", () => {
  it("execute: sub:alice runs alice, refuses bob 403 and the anonymous 401 with a challenge", async () => {
    const r = rig();
    await put(r, "a:v");
    assert.equal((await putPolicy(r, "/a:v", { execute: ["sub:alice"] })).status, 200);
    assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
    await verbProblem(await r.call("POST", "/a:v", { as: "bob", body: "x" }), 403, "forbidden");
    const anon = await r.call("POST", "/a:v", { body: "x" });
    await verbProblem(anon, 401, "unauthorized");
    assert.ok(anon.headers.get("www-authenticate"), "the provider's challenge");
    assert.equal(r.stub.calls.length, 1, "only alice's call reached the runner");
  });

  it("a record with no owner and execute: owner runs for the anonymous and refuses alice", async () => {
    const r = rig();
    await putRaw(r, "a:v", { owner: null, policy: { execute: "owner" } });
    assert.equal((await r.call("POST", "/a:v", { body: "x" })).status, 200);
    await verbProblem(await r.call("POST", "/a:v", { as: "alice", body: "x" }), 403, "forbidden");
    assert.equal(r.stub.calls.length, 1);
  });

  it("an unparseable stored policy is 503 and the runner is not called", async () => {
    const r = rig();
    await putRaw(r, "a:v", { policy: { execute: 5 } });
    await verbProblem(await r.call("POST", "/a:v", { as: "alice", body: "x" }), 503, "unavailable");
    none(r);
  });

  it("a verb requiring an unadvertised token is 501 to a caller with execute and 403 to one without (l.995-996)", async () => {
    const r = rig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", requiresFeatures: ["x-no-such-feature"] },
      policy: { execute: "owner" },
    });
    await verbProblem(
      await r.call("POST", "/a:v", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
    await verbProblem(await r.call("POST", "/a:v", { as: "bob", body: "x" }), 403, "forbidden");
    none(r);
  });
});

describe("core.invoke and HTTP refuse alike for one principal (ADR 0007, 0009 section 3)", () => {
  type Case = {
    name: string;
    setup: (r: Rig) => Promise<void>;
    as: string | null;
    big?: boolean;
    status: number;
    code: string;
  };
  const cases: Case[] = [
    {
      name: "an unresolved route",
      setup: async () => {},
      as: "alice",
      status: 404,
      code: "not-found",
    },
    {
      name: "a refused caller",
      setup: (r) => put(r, "a:v", { query: "exec=owner" }),
      as: "bob",
      status: 403,
      code: "forbidden",
    },
    {
      name: "the anonymous refused",
      setup: (r) => put(r, "a:v", { query: "exec=owner" }),
      as: null,
      status: 401,
      code: "unauthorized",
    },
    {
      name: "an unadvertised requirement",
      setup: (r) =>
        putRaw(r, "a:v", {
          declarations: { kind: "action", requiresFeatures: ["x-no-such-feature"] },
        }),
      as: "alice",
      status: 501,
      code: "unsupported-feature",
    },
    {
      name: "input over 12 MiB",
      setup: (r) => put(r, "a:v"),
      as: "alice",
      big: true,
      status: 413,
      code: "payload-too-large",
    },
    {
      name: "a runner timeout",
      setup: async (r) => {
        await put(r, "a:v");
        r.stub.handler = () => outErr("timeout", "slow", true);
      },
      as: "alice",
      status: 504,
      code: "timeout",
    },
    {
      name: "a forged timeout",
      setup: async (r) => {
        await put(r, "a:v");
        r.stub.handler = () => outErr("timeout", "forged", false);
      },
      as: "alice",
      status: 422,
      code: "invalid-input",
    },
  ];
  for (const c of cases) {
    it(`${c.name}: ${c.status} ${c.code} through both`, async () => {
      const r = rig();
      await c.setup(r);
      const body = c.big ? new Uint8Array(MAX_INPUT + 1) : enc.encode("x");
      const http = await r.core.fetch(
        new Request("http://localhost/restact/act/a:v", {
          method: "POST",
          headers: c.as ? { "x-as": c.as } : {},
          body,
        }),
        {},
        "/restact/act/a:v",
      );
      const viaHttp = await assertProblem(http, c.status, c.code);
      const out = await r.core.invoke("a:v", body, { principal: who(c.as) });
      assert.equal(out.ok, false);
      if (!out.ok) {
        assert.equal(out.status, c.status);
        assert.equal(out.code, c.code);
        assert.equal(out.code, viaHttp.restact_code);
      }
    });
  }
});

describe("core.invoke (ADR 0009 section 3)", () => {
  it("runs a function and an action, whichever the method would be", async () => {
    const r = rig();
    await putFn(r, "a:fn", { query: "produces=text/plain" });
    await put(r, "a:act");
    r.stub.handler = (c) => outOk(`got ${text(c.input)}`);
    const fn = await r.core.invoke("a:fn", enc.encode("1"), { principal: who("alice") });
    assert.ok(fn.ok);
    if (fn.ok) {
      assert.equal(text(fn.output), "got 1");
      assert.equal(fn.contentType, "text/plain");
    }
    const act = await r.core.invoke("a:act", enc.encode("2"), { principal: who("alice") });
    assert.ok(act.ok);
    if (act.ok) {
      assert.equal(text(act.output), "got 2");
      assert.equal(act.contentType, "application/json");
    }
  });

  it("refuses a route with a property or a further segment, 400", async () => {
    const r = rig();
    await put(r, "a:v");
    for (const route of ["a:v/code", "a:v/code/x", "a/:v/x"]) {
      const out = await r.core.invoke(route, new Uint8Array(), { principal: who("alice") });
      assert.deepEqual([out.ok, !out.ok && out.status], [false, 400], route);
    }
    none(r);
  });

  it("never decodes the route: a%2Fb:v is not a/b:v", async () => {
    const r = rig();
    await put(r, "a/b:v");
    const enc1 = await r.core.invoke("a%2Fb:v", new Uint8Array(), { principal: who("alice") });
    assert.deepEqual([enc1.ok, !enc1.ok && enc1.status], [false, 404]);
    none(r);
    const plain = await r.core.invoke("a/b:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(plain.ok, true, "control: the same verb by its real route runs");
  });

  it("a malformed principal is 500 internal and nothing runs", async () => {
    const r = rig();
    await put(r, "a:v");
    for (const principal of [
      { sub: 5 },
      null,
      { sub: "alice", roles: "x", groups: [], scopes: [], claims: new Map() },
      // act is dropped, but the other non-string claim value still makes it malformed.
      {
        sub: "alice",
        roles: [],
        groups: [],
        scopes: [],
        claims: new Map<string, unknown>([
          ["act", { sub: "x" }],
          ["n", 1],
        ]),
      },
    ]) {
      const out = await r.core.invoke("a:v", new Uint8Array(), {
        principal: principal as never,
      });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, 500, "internal"],
      );
    }
    none(r);
  });

  it("applies the principal's authority, not a caller's header", async () => {
    const r = rig();
    await put(r, "a:v", { query: "exec=owner" });
    const out = await r.core.invoke("a:v", new Uint8Array(), { principal: who("bob") });
    assert.deepEqual([out.ok, !out.ok && out.status], [false, 403]);
    none(r);
  });
});

describe("what the runner is handed", () => {
  // ADR 0025 section 3: the imports a frame carries are the grants it holds, and nothing else reaches the runner. Each
  // configuration is an exact list, never a subset: a new import, or one given where the host or the ceiling holds it
  // back, must fail here, since each could carry the principal.
  const POOL = { asyncImports: true, preempts: true, httpFrames: true };
  const pooled = (o: { httpVerbs?: object; grants?: CoreOptions["grants"] }) =>
    grantRig({ runner: Object.assign(stubRunner(), POOL), ...o });
  const configs: [string, () => Rig, string[]][] = [
    ["a sync store and a runner that cannot compose", () => rig(), ["object", "request"]],
    ["a pool-like runner", () => pooled({}), ["compose", "object", "request"]],
    [
      "a pool-like runner and httpVerbs",
      () => pooled({ httpVerbs: {} }),
      ["compose", "object", "request", "response"],
    ],
    [
      "a pool-like runner, httpVerbs and a ceiling that denies compose and object",
      () => pooled({ httpVerbs: {}, grants: { compose: "deny", object: "deny" } }),
      ["request", "response"],
    ],
  ];
  for (const [name, mk, want] of configs) {
    it(`exactly ${want.join(", ")} with ${name}`, async () => {
      const r = mk();
      await put(r, "a:v");
      assert.equal((await r.call("POST", "/a:v", { as: "alice", body: "x" })).status, 200);
      assert.equal(r.stub.calls.length, 1, "the runner was reached");
      const imports = r.stub.calls[0]?.opts.imports as Record<string, unknown> | undefined;
      assert.deepEqual(Object.keys(imports ?? {}).sort(), want);
      // Without httpVerbs, request.apiRoot alone is supplied, to trap (H§http-features).
      if (!want.includes("response"))
        assert.deepEqual(Object.keys((imports?.request as object) ?? {}), ["apiRoot"]);
    });
  }

  // ADRs 0010 and 0011 section 8: the function lists of each import, on the host that grants all four.
  it("only the compose, object, request and response imports, so a verb reaches nothing that carries the principal (l.1477-1481)", async () => {
    const r = pooled({ httpVerbs: {} });
    await put(r, "a:v");
    await r.call("POST", "/a:v", { as: "alice", body: "x" });
    const imports = r.stub.calls[0]?.opts.imports as Record<string, unknown> | undefined;
    assert.deepEqual(Object.keys(imports ?? {}).sort(), [
      "compose",
      "object",
      "request",
      "response",
    ]);
    // ADR 0013 and 0014 give the reads and shape, ADR 0031 the two byte reads and, over a store with scan, query
    const obj = Object.keys((imports?.object as object) ?? {});
    for (const f of ["path", "get", "getAt", "shape", "shapeAt", "getBytes", "getBytesAt", "query"])
      assert.ok(obj.includes(f), f);
    assert.deepEqual(Object.keys((imports?.compose as object) ?? {}), ["invoke"]);
    assert.deepEqual(Object.keys((imports?.request as object) ?? {}), [
      "method",
      "apiRoot",
      "header",
      "query",
      "queryAll",
    ]);
    assert.deepEqual(Object.keys((imports?.response as object) ?? {}), [
      "setStatus",
      "setHeader",
      "setContentType",
    ]);
    assert.equal(input(r), "x");
  });

  it("a store without scan is handed no query under the full tier, and every other object function stays", async () => {
    const r = grantRig({
      runner: Object.assign(stubRunner(), POOL),
      httpVerbs: {},
      objects: noScan,
    });
    await put(r, "a:v");
    await r.call("POST", "/a:v", { as: "alice", body: "x" });
    const imports = r.stub.calls[0]?.opts.imports as Record<string, unknown> | undefined;
    const obj = Object.keys((imports?.object as object) ?? {});
    assert.ok(
      obj.includes("get") && obj.includes("shape"),
      "the control: the object import is handed",
    );
    assert.ok(!obj.includes("query"), "query");
  });

  it("its log lines reach the core's log with the route and depth 0", async () => {
    const seen: { line: string; route: string; depth: number }[] = [];
    const r = rig({ log: (e, f) => seen.push({ line: e.line, ...f }) });
    await put(r, "pets/fido:noise");
    r.stub.handler = (c) => {
      c.opts.onLog?.({ stream: "log", line: "hello", truncated: false });
      return outOk("out");
    };
    await r.call("POST", "/pets/fido:noise", { as: "alice", body: "x" });
    assert.deepEqual(seen, [{ line: "hello", route: "pets/fido:noise", depth: 0 }]);
  });

  it("an onLog given to core.invoke replaces the core's log (ADR 0007)", async () => {
    const core: string[] = [];
    const mine: string[] = [];
    const r = rig({ log: (e) => core.push(e.line) });
    await put(r, "a:v");
    r.stub.handler = (c) => {
      c.opts.onLog?.({ stream: "log", line: "hello", truncated: false });
      return outOk("out");
    };
    await r.core.invoke("a:v", new Uint8Array(), {
      principal: who("alice"),
      onLog: (e, f) => mine.push(`${e.line}@${f.route}/${f.depth}`),
    });
    assert.deepEqual(mine, ["hello@a:v/0"]);
    assert.deepEqual(core, []);
  });
});

describe("createCore refuses a runner without an invoke function", () => {
  const invoke = () => Promise.resolve(outOk(""));
  // None of these preempts and none sets trustedVerbs, so the message proves the shape error is reported first.
  for (const [runner, message] of [
    [{}, /invoke/],
    [undefined, /invoke/],
    [null, /invoke/],
    [{ invoke: 5 }, /invoke/],
    ["runner", /invoke/],
    [{ invoke, validate: true }, /validate/],
    [{ invoke, validate: {} }, /validate/],
  ] as const) {
    it(`runner: ${JSON.stringify(runner) ?? "undefined"} throws the shape error, not the preemption one`, () => {
      assert.throws(
        () => makeCore({ runner: runner as never }),
        (e: unknown) =>
          e instanceof TypeError && message.test(e.message) && !/cannot preempt/.test(e.message),
      );
    });
  }
  it("a runner with invoke is accepted once the host trusts its verbs, and nothing is warned", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      assert.doesNotThrow(() =>
        makeCore({ runner: { invoke: () => Promise.resolve(outOk("")) }, trustedVerbs: true }),
      );
      assert.deepEqual(warn.mock.calls, []);
    } finally {
      warn.mock.restore();
    }
  });
});

// #246 (draft l.1501): act is never exposed to policy, over HTTP or core.invoke, scalar or structured.
describe("an act claim confers nothing, through HTTP and core.invoke alike", () => {
  const ACTS: unknown[] = ["x", { sub: "x" }];
  const holder = (act: unknown, claims: Record<string, string> = {}) => ({
    sub: "d",
    roles: [],
    groups: [],
    scopes: [],
    claims: new Map<string, unknown>([...Object.entries(claims), ["act", act]]),
  });
  const http = (r: Rig, p: ReturnType<typeof holder>) =>
    r.call("POST", "/a:v", {
      as: JSON.stringify({ sub: p.sub, claims: Object.fromEntries(p.claims) }) as never,
      body: "x",
    });

  for (const act of ACTS) {
    const tag = JSON.stringify(act);
    it(`execute: claim:act=x refuses an act holder 403 both ways (act=${tag})`, async () => {
      const r = rig();
      await put(r, "a:v");
      assert.equal((await putPolicy(r, "/a:v", { execute: ["claim:act=x"] })).status, 200);
      await verbProblem(await http(r, holder(act)), 403, "forbidden");
      const out = await r.core.invoke("a:v", enc.encode("x"), { principal: holder(act) as never });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, 403, "forbidden"],
      );
      none(r);
    });

    it(`a stored execute: claim:act=x is no 503 and still refuses (act=${tag})`, async () => {
      const r = rig();
      await putRaw(r, "a:v", { policy: { execute: ["claim:act=x"] } });
      await verbProblem(await http(r, holder(act)), 403, "forbidden");
      const out = await r.core.invoke("a:v", enc.encode("x"), { principal: holder(act) as never });
      assert.deepEqual([out.ok, !out.ok && out.status], [false, 403]);
      none(r);
    });

    it(`execute on another claim admits the same principal both ways, act is no 500 (act=${tag})`, async () => {
      const r = rig();
      await put(r, "a:v");
      assert.equal((await putPolicy(r, "/a:v", { execute: ["claim:tier=gold"] })).status, 200);
      const p = holder(act, { tier: "gold" });
      assert.equal((await http(r, p)).status, 200);
      const out = await r.core.invoke("a:v", enc.encode("x"), { principal: p as never });
      assert.equal(out.ok, true);
    });
  }

  it("a verb's read policy of claim:act=x refuses an act holder its code and keeps the owner's access", async () => {
    const r = rig();
    await put(r, "a:v");
    assert.equal((await putPolicy(r, "/a:v", { read: ["owner", "claim:act=x"] })).status, 200);
    const as = JSON.stringify({ sub: "d", claims: { act: "x" } }) as never;
    assert.equal((await r.call("GET", "/a:v/code", { as: "alice" })).status, 200);
    await verbProblem(await r.call("GET", "/a:v/code", { as }), 403, "forbidden", ":v/code");
  });
});
