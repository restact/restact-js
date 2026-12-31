// An HTTP verb that is a wasm component runs in an HTTP frame (mode 0x03, #174, ADR 0015 section 4 as amended, H17).
// A fake driver records each run's options and lets the test play the guest, calling the imports the core supplied
// the way a runner would. The real drivers are in wasmHttpReal.test.ts.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ArtifactStore } from "../src/index.ts";
import { ROUTE } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { json, seed } from "./object.helpers.ts";
import {
  artifactKey,
  COMPONENT,
  COMPONENT2,
  envelope,
  fakeWasm,
  HTTP_FUNCTIONS,
  HTTP_IMPORTS,
  PIN,
  putWasmRaw,
  type RunCall,
  type RunOutcome,
  runErr,
  STORED_HTTP_IMPORTS,
  wasmRig,
} from "./wasm.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const ok = (s = ""): RunOutcome => ({ ok: true, value: enc(s) });
const HTTPV = { requestHeaders: [], produces: ["text/plain"], redirects: "none" };

type Rig = ReturnType<typeof wasmRig>;
type Imports = NonNullable<RunCall["imports"]>;
const req = (o: RunCall) =>
  (o.imports as Imports).request as Record<string, (...a: unknown[]) => unknown>;
const res = (o: RunCall) =>
  (o.imports as Imports).response as Record<string, (...a: unknown[]) => unknown>;

// A rig whose fake compiles to the http handler's envelope, with one HTTP component stored at `route`.
async function httpRig(
  o: { route?: string; kind?: string; httpVerbs?: object | undefined; record?: object } = {},
) {
  const wasm = fakeWasm(() => envelope({ imports: HTTP_IMPORTS, functions: HTTP_FUNCTIONS }));
  const r = wasmRig({
    wasm,
    ...("httpVerbs" in o ? { httpVerbs: o.httpVerbs as never } : {}),
  });
  await putWasmRaw(r, o.route ?? ROUTE, {
    kind: o.kind ?? "action",
    imports: STORED_HTTP_IMPORTS,
    httpVerb: HTTPV,
    ...o.record,
  });
  return r;
}
const post = (r: Rig, route = ROUTE, headers: Record<string, string> = {}) =>
  r.call("POST", `/${route}`, { as: "alice", body: "hi", headers });
const get = (r: Rig, route = ROUTE, headers: Record<string, string> = {}) =>
  r.call("GET", `/${route}`, { as: "alice", headers });

describe("a component HTTP verb: the frame mode and the supplied imports (H17, H5)", () => {
  it("the driver is told http: true and given request and response, beside what the record lists", async () => {
    const r = await httpRig({
      record: { imports: [...STORED_HTTP_IMPORTS, "rest-act:plugin/object"] },
    });
    assert.equal((await post(r)).status, 200);
    const o = r.wasm.invokes[0]?.opts;
    assert.equal(o?.http, true);
    // host is ambient, so whether a record that does not list it is handed it is no grant and not asserted.
    assert.deepEqual(
      Object.keys(o?.imports ?? {})
        .filter((k) => k !== "host")
        .sort(),
      ["object", "request", "response"],
    );
  });

  it("a component verb without the declaration gets neither http: true nor request or response", async () => {
    const r = wasmRig();
    await putWasmRaw(r, ROUTE);
    assert.equal((await post(r)).status, 200);
    const o = r.wasm.invokes[0]?.opts;
    assert.notEqual(o?.http, true);
    assert.equal(o?.imports?.request, undefined);
    assert.equal(o?.imports?.response, undefined);
  });

  // Negative: the mode comes from the declaration, so a record that merely lists the imports is a plain run.
  it("a component that lists request and response but has no httpVerb gets neither http: true nor them", async () => {
    const r = wasmRig();
    await putWasmRaw(r, ROUTE, { imports: STORED_HTTP_IMPORTS });
    assert.equal((await post(r)).status, 200);
    const o = r.wasm.invokes[0]?.opts;
    assert.notEqual(o?.http, true);
    assert.equal(o?.imports?.request, undefined);
    assert.equal(o?.imports?.response, undefined);
  });

  for (const [name, record] of [
    ["lists request", { imports: STORED_HTTP_IMPORTS }],
    ["lists no import", {}],
  ] as const) {
    it(`on a core without httpVerbs a component whose record ${name} is handed no request import`, async () => {
      const r = wasmRig({ httpVerbs: undefined });
      await putWasmRaw(r, ROUTE, record);
      assert.equal((await post(r)).status, 200);
      assert.equal(r.wasm.invokes.length, 1, "the driver ran");
      const o = r.wasm.invokes[0]?.opts;
      assert.equal(o?.imports?.request, undefined);
      assert.equal(o?.imports?.response, undefined);
    });
  }

  it("an HTTP verb whose record does not list request is not handed it, whatever it imported", async () => {
    const r = await httpRig({ record: { imports: ["rest-act:plugin/response"] } });
    assert.equal((await post(r)).status, 200);
    const o = r.wasm.invokes[0]?.opts;
    assert.equal(o?.http, true);
    assert.equal(o?.imports?.request, undefined);
    assert.notEqual(o?.imports?.response, undefined);
  });

  it("without verb-http-handler a stored HTTP component is 501 naming it and the driver is not called", async () => {
    const r = await httpRig({ httpVerbs: undefined });
    const b = await assertProblem(await post(r), 501, "unsupported-feature");
    assert.match(String(b.detail), /verb-http-handler/);
    const out = await r.core.invoke(ROUTE, enc("x"), { principal: who("alice") });
    assert.equal(!out.ok && out.status, 501);
    assert.equal(r.wasm.invokes.length, 0);
    assert.equal(r.wasm.compiles.length, 0);
  });
});

describe("the request a component sees (H17: its own frame, H§http-request)", () => {
  // The guest records method() and header() as it runs.
  const probe = (r: Rig, header = "x-a") => {
    const seen: { method?: unknown; header?: unknown } = {};
    r.wasm.run = (_i, o) => {
      seen.method = req(o).method?.();
      seen.header = req(o).header?.(header);
      return ok();
    };
    return seen;
  };
  const decl = { record: { httpVerb: { ...HTTPV, requestHeaders: ["x-a"] } } };
  const verbs = { requestHeaders: ["x-a"] };

  it("a route sees its own method, GET for a function and POST for an action, and a declared header's value", async () => {
    for (const [kind, send, want] of [
      ["action", post, "POST"],
      ["function", get, "GET"],
    ] as const) {
      const r = await httpRig({ kind, httpVerbs: verbs, ...decl });
      const seen = probe(r);
      assert.equal((await send(r, ROUTE, { "x-a": "v1" })).status, 200, kind);
      assert.deepEqual(seen, { method: want, header: "v1" }, kind);
    }
  });

  it("core.invoke sees the synthetic method of its kind and no field", async () => {
    for (const [kind, want] of [
      ["action", "POST"],
      ["function", "GET"],
    ] as const) {
      const r = await httpRig({ kind, httpVerbs: verbs, ...decl });
      const seen = probe(r);
      const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
      assert.ok(out.ok, kind);
      assert.deepEqual(seen, { method: want, header: undefined }, kind);
    }
  });

  it("a composed call sees the synthetic GET and no field, not the root's request", async () => {
    // A recompile (the store holds no artifact) is only checked for its hash, so one envelope serves both verbs.
    const wasm = fakeWasm();
    const r = wasmRig({ wasm, composes: true, httpVerbs: verbs });
    await putWasmRaw(r, "c:v", {
      kind: "function",
      imports: STORED_HTTP_IMPORTS,
      httpVerb: { ...HTTPV, requestHeaders: ["x-a"] },
    });
    await putWasmRaw(r, "p:v", {
      kind: "action",
      imports: ["rest-act:plugin/compose"],
      callGraph: [{ verb: "c:v", kind: "function" }],
    });
    const seen: { method?: unknown; header?: unknown; http?: unknown } = {};
    wasm.run = async (_i, o) => {
      if (o.imports?.compose) {
        (await o.imports.compose.invoke?.("c:v", new Uint8Array(), {
          remainingMs: 5_000,
        })) as unknown;
        return ok();
      }
      seen.http = o.http;
      seen.method = req(o).method?.();
      seen.header = req(o).header?.("x-a");
      return ok();
    };
    assert.equal((await post(r, "p:v", { "x-a": "root" })).status, 200);
    assert.deepEqual(seen, { http: true, method: "GET", header: undefined });
    assert.equal(
      wasm.invokes[0]?.opts.http === true,
      false,
      "the non-HTTP parent runs in mode 0x01",
    );
    assert.equal(wasm.invokes.length, 2);
  });

  it("the MCP facet's call_action sees the synthetic method of its kind", async () => {
    const wasm = fakeWasm();
    const r = wasmRig({ wasm, mcp: true });
    await putWasmRaw(r, ROUTE, { kind: "action", imports: STORED_HTTP_IMPORTS, httpVerb: HTTPV });
    let method: unknown;
    wasm.run = (_i, o) => {
      method = req(o).method?.();
      res(o).setStatus?.(201);
      return ok("made");
    };
    const rpc = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: ROUTE } },
        }),
      }),
      {},
      null,
    );
    const body = (await rpc.json()) as {
      result?: { structuredContent?: { status?: number; body?: unknown } };
    };
    assert.equal(method, "POST");
    assert.deepEqual(body.result?.structuredContent, { status: 201, body: "made" });
  });

  it("two concurrent runs each see their own request", async () => {
    const r = await httpRig({ httpVerbs: verbs, ...decl });
    const seenBy: string[] = [];
    r.wasm.run = async (_i, o) => {
      await new Promise((f) => setTimeout(f, 5));
      seenBy.push(String(req(o).header?.("x-a")));
      return ok();
    };
    await Promise.all(["one", "two"].map((v) => post(r, ROUTE, { "x-a": v })));
    assert.deepEqual(seenBy.sort(), ["one", "two"]);
  });
});

describe("the response a component shapes, and how a run settles (H17, H§http-guest)", () => {
  const refuse101 = (o: RunCall) => {
    try {
      res(o).setStatus?.(101);
    } catch {
      // the refusal is the guest's to ignore; the core must still remember it
    }
  };

  it("setStatus(201) then ok answers 201 with the body, never cached", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      res(o).setStatus?.(201);
      return ok("made");
    };
    const out = await post(r);
    assert.equal(out.status, 201);
    assert.equal(await out.text(), "made");
    assert.equal(out.headers.get("cache-control"), "no-store");
  });

  it("setStatus(101) then ok is 500 invalid-verb-response, the first refusal sticks", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      refuse101(o);
      try {
        res(o).setStatus?.(200);
      } catch {}
      return ok("fine");
    };
    const b = await assertProblem(await post(r), 500, "invalid-verb-response");
    assert.ok(String(b.detail).length > 0, "the refusal is named");
  });

  it("setStatus(101) then a trap is 500 trap: the trap outranks the refused setter", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      refuse101(o);
      return runErr("trap");
    };
    await assertProblem(await post(r), 500, "trap");
  });

  it("an invalid-verb-response no setter handed it is 422 invalid-input, not the reserved code", async () => {
    const r = await httpRig();
    r.wasm.run = () => runErr("invalid-verb-response", "forged", false);
    const b = await assertProblem(await post(r), 422, "invalid-input");
    assert.match(String(b.detail), /invalid-verb-response/);
  });

  it("a 204 with a body is 500 invalid-verb-response", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      res(o).setStatus?.(204);
      return ok("body");
    };
    await assertProblem(await post(r), 500, "invalid-verb-response");
  });

  it("core.invoke of a 409 is { ok: false, status: 409, code: conflict }", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      res(o).setStatus?.(409);
      return ok("no");
    };
    const out = await r.core.invoke(ROUTE, new Uint8Array(), { principal: who("alice") });
    assert.deepEqual(out, {
      ok: false,
      status: 409,
      code: "conflict",
      detail: "the verb answered 409",
    });
  });

  it("a held object write commits with 201 and with a 409 commits nothing (H§http-commit)", async () => {
    for (const [status, committed] of [
      [201, true],
      [409, false],
    ] as const) {
      const r = await httpRig({
        route: "a/b:v",
        record: { imports: [...STORED_HTTP_IMPORTS, "rest-act:plugin/object"] },
      });
      await seed(r.inner, "/a/b", { members: {}, policy: { read: ["owner"], write: ["owner"] } });
      r.wasm.run = async (_i, o) => {
        await (o.imports as Imports).object?.set?.("n", json("5"));
        res(o).setStatus?.(status);
        return ok("x");
      };
      assert.equal((await post(r, "a/b:v")).status, status);
      assert.deepEqual(
        (await r.inner.getObject("/a/b"))?.members,
        committed ? { n: 5 } : {},
        `${status}`,
      );
    }
  });

  it("a frame that errors discards the status it set", async () => {
    const r = await httpRig();
    r.wasm.run = (_i, o) => {
      res(o).setStatus?.(201);
      return runErr("trap");
    };
    await assertProblem(await post(r), 500, "trap");
  });
});

describe("a component HTTP verb as a child: its 404 reaches the parent, and an HTTP parent composes functions only", () => {
  it("a parent composing it is handed its body, and a 404 reaches the parent as not-found", async () => {
    const wasm = fakeWasm();
    const r = wasmRig({ wasm, composes: true });
    await putWasmRaw(r, "c:v", { kind: "function", imports: STORED_HTTP_IMPORTS, httpVerb: HTTPV });
    await putWasmRaw(r, "p:v", {
      kind: "action",
      imports: ["rest-act:plugin/compose"],
      callGraph: [{ verb: "c:v", kind: "function" }],
    });
    let caught: unknown;
    wasm.run = async (_i, o) => {
      if (o.imports?.compose) {
        try {
          await o.imports.compose.invoke?.("c:v", new Uint8Array(), { remainingMs: 5_000 });
        } catch (e) {
          caught = e;
        }
        return ok();
      }
      res(o).setStatus?.(404);
      return ok("gone");
    };
    assert.equal((await post(r, "p:v")).status, 200);
    assert.deepEqual(
      {
        code: (caught as { code?: string })?.code,
        message: (caught as { message?: string })?.message,
      },
      { code: "not-found", message: "the verb answered 404" },
    );
  });

  // Entries rule (ADR 0011 section 9): an HTTP verb composes functions only, whatever its own kind.
  it("an HTTP wasm parent composing an action is refused 403 forbidden-side-effect", async () => {
    const wasm = fakeWasm();
    const r = wasmRig({ wasm, composes: true });
    await putWasmRaw(r, "c:a", { kind: "action" });
    await putWasmRaw(r, "p:h", {
      kind: "action",
      imports: [...STORED_HTTP_IMPORTS, "rest-act:plugin/compose"],
      httpVerb: HTTPV,
      callGraph: [{ verb: "c:a", kind: "action" }],
    });
    let caught: unknown;
    wasm.run = async (_i, o) => {
      try {
        await o.imports?.compose?.invoke?.("c:a", new Uint8Array(), { remainingMs: 5_000 });
      } catch (e) {
        caught = e;
      }
      return ok();
    };
    await post(r, "p:h");
    assert.equal(wasm.invokes.length, 1, "the parent ran");
    assert.equal((caught as { code?: string })?.code, "forbidden-side-effect");
  });
});

// ADR 0013, amendment of 2026-11-23: an HTTP frame's commit stops at the frame's deadline. A root's deadline is its wall limit
// counted from the start of the run, so the time a first call spends building or reading its artifact is not part of it.
// The clock is a counter the test advances from inside the driver and the stores, so no case waits.
describe("a component HTTP verb: the commit deadline and the build", () => {
  const ROUTE_B = "a/b:v";
  const IMPORTS_B = [...STORED_HTTP_IMPORTS, "rest-act:plugin/object"];
  const SLOW = 5000;
  const nowOf = (t: TestContext) => {
    const clock = { skew: 0, fired: t.mock.method(performance, "now", () => real() + clock.skew) };
    return clock;
  };
  const real = performance.now.bind(performance);
  const WALL = { capabilities: { maxDurationSeconds: 1 } };

  // The verb writes the bound path and one other, then answers 201; each step may move the clock.
  async function rigged(
    t: TestContext,
    o: {
      artifacts?: (clock: ReturnType<typeof nowOf>) => (i: ArtifactStore) => ArtifactStore;
      hashes?: unknown;
      build?: number;
      run?: number;
      putSlow?: string;
      record?: object;
    } = {},
  ) {
    const clock = nowOf(t);
    const wasm = fakeWasm(() => {
      clock.skew += o.build ?? 0;
      return envelope({ imports: HTTP_IMPORTS, functions: HTTP_FUNCTIONS });
    });
    const r = wasmRig({
      wasm,
      objects: (i) => ({
        ...i,
        putObject: async (p, next, v) => {
          const out = await i.putObject?.(p, next, v);
          if (p === o.putSlow) clock.skew += SLOW;
          return out ?? false;
        },
      }),
      ...(o.artifacts ? { artifacts: o.artifacts(clock) } : {}),
    });
    await putWasmRaw(
      r,
      ROUTE_B,
      { imports: IMPORTS_B, httpVerb: HTTPV, ...WALL, ...o.record },
      o.hashes === undefined ? {} : { artifactHashes: o.hashes },
    );
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    await seed(r.inner, "/x/y", { members: { v: "old" } });
    wasm.run = async (_i, c) => {
      const obj = (c.imports as Imports).object;
      await obj?.setAt?.("x/y", "v", { tag: "text", val: "new" });
      await obj?.set?.("n", json("2"));
      res(c).setStatus?.(201);
      clock.skew += o.run ?? 0;
      return ok("made");
    };
    return { r, clock, wasm };
  }
  const members = async (r: Rig, path: string) => (await r.inner.getObject(path))?.members;
  const built = (c: ReturnType<typeof nowOf>) =>
    assert.ok(c.fired.mock.callCount() > 0, "the clock this test moves is the one the core reads");

  it("a first call whose build outlasts the wall limit still commits every path and answers 201", async (t) => {
    const { r, clock, wasm } = await rigged(t, {
      build: SLOW,
      hashes: [{ pin: "pin-other", sha256: "cd".repeat(32) }],
    });
    const a = await post(r, ROUTE_B);
    assert.equal(wasm.compiles.length, 1, "the pin was not listed, so the call built");
    assert.ok(clock.skew >= SLOW, "the build used up more than the 1 s wall limit");
    built(clock);
    assert.equal(a.status, 201, await a.clone().text());
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
    assert.deepEqual(await members(r, "/x/y"), { v: "new" });
  });

  it("a listed pin whose artifact read outlasts the wall limit still commits every path and answers 201", async (t) => {
    let reads = 0;
    const { r, clock, wasm } = await rigged(t, {
      artifacts: (c) => (inner) => ({
        get(k) {
          reads++;
          c.skew += SLOW;
          return inner.get(k);
        },
        put: (k, b) => inner.put(k, b),
      }),
    });
    await r.innerArtifacts.put(artifactKey(COMPONENT, PIN), new Uint8Array([7, 7, 7]));
    const a = await post(r, ROUTE_B);
    assert.equal(reads, 1, "the artifact was read from the store");
    assert.equal(wasm.compiles.length, 0, "a hit builds nothing");
    built(clock);
    assert.equal(a.status, 201, await a.clone().text());
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
    assert.deepEqual(await members(r, "/x/y"), { v: "new" });
  });

  // The limit still holds: time the run or a path write uses up after the build stops the commit.
  it("a run that outlasts the wall limit stops the commit with 504 after the bound path", async (t) => {
    const { r, clock } = await rigged(t, { run: SLOW });
    await assertProblem(await post(r, ROUTE_B), 504, "timeout");
    built(clock);
    assert.deepEqual(await members(r, "/a/b"), { n: 2 }, "bound landed first");
    assert.deepEqual(await members(r, "/x/y"), { v: "old" }, "the other path is not attempted");
  });

  it("a build then a path write that outlasts the wall limit stops the commit with 504", async (t) => {
    const { r, clock } = await rigged(t, {
      build: SLOW,
      hashes: [{ pin: "pin-other", sha256: "cd".repeat(32) }],
      putSlow: "/a/b",
    });
    await assertProblem(await post(r, ROUTE_B), 504, "timeout");
    built(clock);
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
    assert.deepEqual(await members(r, "/x/y"), { v: "old" });
  });
});

describe("a composed HTTP child: the commit deadline stays inside the tree's", () => {
  it("a child whose first path write uses up the tree's time writes no further path, whatever its wall limit", async (t) => {
    const real = performance.now.bind(performance);
    let skew = 0;
    const fired = t.mock.method(performance, "now", () => real() + skew);
    const wasm = fakeWasm(() => {
      skew += 1000; // each build costs a second, inside the child's 3 s
      return envelope({
        imports: [...HTTP_IMPORTS, "rest-act:plugin/compose@0.1.0", "rest-act:plugin/object@0.1.0"],
        functions: HTTP_FUNCTIONS,
      });
    });
    const r = wasmRig({
      wasm,
      composes: true,
      objects: (i) => ({
        ...i,
        putObject: async (p, next, v) => {
          const out = await i.putObject?.(p, next, v);
          if (p === "/a/b") skew += 2500; // past what the build left of the 3 s, not past 3 s from its end
          return out ?? false;
        },
      }),
    });
    await putWasmRaw(r, "a/b:parent", {
      imports: ["rest-act:plugin/compose"],
      callGraph: [{ verb: "a/b:child", kind: "action" }],
      capabilities: { maxDurationSeconds: 10 },
    });
    // Its own component, so the child's frame builds too.
    await putWasmRaw(
      r,
      "a/b:child",
      {
        imports: [...STORED_HTTP_IMPORTS, "rest-act:plugin/object"],
        httpVerb: HTTPV,
        capabilities: { maxDurationSeconds: 10 },
      },
      { code: COMPONENT2 },
    );
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    await seed(r.inner, "/x/y", { members: { v: "old" } });
    let child: unknown = "never ran";
    wasm.run = async (_i, c) => {
      const imp = c.imports as Imports;
      if (imp.compose) {
        try {
          await imp.compose.invoke?.("a/b:child", new Uint8Array(), { remainingMs: 3000 });
          child = "answered";
        } catch (e) {
          child = e;
        }
        return ok("parent");
      }
      await imp.object?.setAt?.("x/y", "v", { tag: "text", val: "new" });
      await imp.object?.set?.("n", json("2"));
      res(c).setStatus?.(201);
      return ok("child");
    };
    await post(r, "a/b:parent");
    assert.ok(fired.mock.callCount() > 0, "the clock this test moves is the one the core reads");
    assert.notEqual(child, "never ran", "the parent ran");
    assert.equal(wasm.compiles.length, 2, "the parent and the child each built");
    assert.notEqual(child, "answered", "the child's late commit is an error to its parent");
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 2 }, "bound landed first");
    assert.deepEqual((await r.inner.getObject("/x/y"))?.members, { v: "old" });
  });
});
