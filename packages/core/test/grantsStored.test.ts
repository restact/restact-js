// ADR 0025 section 7, "Stored records": a record may come from another host or from a write around the deploy, and a
// store or driver may hand its members back as class instances, prototype getters or objects of another realm. Every
// rule fails closed, and every entry (the route, a composed call, core.invoke and MCP) refuses alike.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import type { VerbHeader, VerbRecord, VerbStore } from "../src/index.ts";
import { act, actPublic, type CRig, composeRig, prog } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { entryFor, listing, member, routeOf } from "./deploy.helpers.ts";
import { grantRig, grantWasmRig, handedOf, outOk } from "./grants.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put, putRaw, who } from "./invoke.helpers.ts";
import { run } from "./object.helpers.ts";
import { envelope, fakeWasm, putWasmRaw } from "./wasm.helpers.ts";

const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const OWNER = { read: ["owner"], execute: ["owner"] };
const JS_HTTP = { requestHeaders: [], produces: [], redirects: "none" };
const VERIFY = { scheme: "standard-webhooks" };
const enc = new TextEncoder();

type Decl = Record<string, unknown>;

// A store whose answers for the named verbs carry `edit`'s result as their declarations, as an ORM or another host's
// driver might hand them back: the memory store flattens a class instance on write, so the record is rewritten on the
// way out. `hits` counts the rewritten records, so a test can tell the interception fired.
function through(
  names: string[],
  edit: (d: Decl) => unknown,
  hits: { n: number },
  o: { list?: boolean } = { list: true },
) {
  const fix = <T extends { name: string; declarations: Decl }>(h: T): T => {
    if (!names.includes(h.name)) return h;
    hits.n++;
    return { ...h, declarations: edit(h.declarations) } as T;
  };
  // The memory store answers synchronously, and so does this wrapper.
  return (v: VerbStore): VerbStore => ({
    ...v,
    list: (verb, cursor) => {
      const page = v.list(verb, cursor) as Awaited<ReturnType<VerbStore["list"]>>;
      return o.list ? { ...page, items: page.items.map(fix) } : page;
    },
    candidates: (p, n) => (v.candidates(p, n) as VerbHeader[]).map(fix),
    get: (p, n) => {
      const rec = v.get(p, n) as VerbRecord | undefined;
      return rec && fix(rec);
    },
  });
}

// The ways a stored object member can arrive without being a plain object of this realm.
class Col {}
function viaGetters(m: Decl): object {
  class Row {}
  for (const [k, v] of Object.entries(m)) {
    Object.defineProperty(Row.prototype, k, { get: () => v, enumerable: true });
  }
  return new Row();
}
const SHAPES: [string, (m: Decl) => object][] = [
  ["a class instance whose members are prototype getters", viaGetters],
  ["a class instance with own members", (m) => Object.assign(new Col(), m)],
  [
    "a plain object from another realm",
    (m) => Object.assign(vm.runInNewContext("({})") as object, m),
  ],
];

describe("the fixtures are what they claim to be (harness check)", () => {
  it("the getter shape has no own keys, and the other-realm object has another Object.prototype", () => {
    assert.deepEqual(Object.keys(viaGetters({ a: 1 })), []);
    assert.equal((viaGetters({ a: 1 }) as { a: number }).a, 1);
    const other = vm.runInNewContext("({})") as object;
    assert.notEqual(Object.getPrototypeOf(other), Object.prototype);
  });
});

describe("the stored kind read at compose binding", () => {
  for (const [language, binding] of [
    ["script", "none"],
    ["script", "full"],
    ["Wasm", "none"],
    ["Wasm", "stub"],
    ["Wasm", "full"],
  ] as const) {
    it(`${language} with ${binding} compose reads kind after the HTTP frame unless it gets a stub`, async () => {
      const fault = new Error("compose kind");
      let reads = 0;
      const verbs = through(
        ["g"],
        (d) => ({
          ...d,
          get kind() {
            // core.invoke reads kind for the entry and the HTTP frame before binding compose.
            if (++reads === 3) throw fault;
            return d.kind;
          },
        }),
        { n: 0 },
      );
      const r = grantWasmRig({ verbs, composes: binding === "full" });
      if (language === "script") await putRaw(r, "a:g", {});
      else await putWasmRaw(r, "a:g", { imports: binding === "none" ? [] : [COMPOSE] });
      const result = r.core.invoke("a:g", new Uint8Array(), { principal: who("alice") });
      if (binding === "stub") {
        assert.equal((await result).ok, true);
        assert.equal(reads, 2);
        assert.equal(r.wasm.invokes.length, 1);
      } else {
        await assert.rejects(result, (e) => e === fault);
        assert.equal(reads, 3);
        assert.equal(r.wasm.compiles.length, 0);
        assert.equal(r.wasm.invokes.length, 0);
        assert.equal(r.stub.calls.length, 0);
      }
    });
  }
});

describe("a stored grants that is not a plain object withholds both kinds, however it is built (ADR 0025 section 7)", () => {
  async function scenario(grants: unknown) {
    const hits = { n: 0 };
    const r = grantRig({ verbs: through(["g"], (d) => ({ ...d, grants }), hits) });
    await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
    await put(r, "c:v", { src: "child" });
    // g carries the grants under test, t is the same record with none: the control.
    for (const name of ["g", "t"]) {
      await putRaw(r, "a/b:" + name, {
        declarations: { kind: "action", callGraph: [{ verb: "c:v", kind: "action" }] },
        src: "parent",
      });
    }
    r.runner.use(async (c) => {
      if (c.source === "child") return outOk("child");
      const im = c.opts.imports as {
        object?: { get(n: string): unknown };
        compose?: { invoke(t: string, i: Uint8Array, o: { remainingMs: number }): unknown };
      };
      let compose = "no import";
      try {
        compose = new TextDecoder().decode(
          (await im.compose?.invoke("c:v", new Uint8Array(), { remainingMs: 5000 })) as Uint8Array,
        );
      } catch (e) {
        compose = String((e as { code?: unknown }).code);
      }
      return outOk(JSON.stringify({ get: await im.object?.get("n"), compose }));
    });
    const interfaces = async (route: string) => {
      const entry = await entryFor(r, route, "alice");
      const meta = (await (
        await r.call("GET", "/" + route + "/meta", { as: "alice" })
      ).json()) as Decl;
      const of = (o: Decl | undefined) =>
        (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
      assert.deepEqual(of(meta), of(entry), route + ": discovery and meta list one thing");
      return of(entry);
    };
    const out = async (route: string) => {
      const res = await run(r, route);
      assert.equal(res.status, 200, JSON.stringify(res.out));
      return res.out;
    };
    const got = {
      listed: await interfaces("a/b:g"),
      ran: await out("a/b:g"),
      control: { listed: await interfaces("a/b:t"), ran: await out("a/b:t") },
    };
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    return got;
  }

  for (const [name, build] of SHAPES) {
    it(name + ": discovery, meta and the run all see compose and object withheld", async () => {
      const got = await scenario(build({ compose: "allow" }));
      assert.deepEqual(got.control, {
        listed: [COMPOSE, HOST, OBJECT],
        ran: { get: { tag: "json", val: "1" }, compose: "child" },
      });
      assert.deepEqual(got.listed, [HOST], "neither kind is listed");
      assert.deepEqual(got.ran, { compose: "forbidden" }, "get is none and compose is forbidden");
    });
  }

  // The catch around the read is what keeps a hostile store from crashing the frame, and what makes it fail closed.
  const trap = (target: object, hook: "getPrototypeOf" | "getOwnPropertyDescriptor") =>
    new Proxy(target, {
      [hook]: () => {
        throw new Error("trap " + hook);
      },
    });
  for (const hook of ["getPrototypeOf", "getOwnPropertyDescriptor"] as const) {
    it("a grants Proxy whose " + hook + " throws withholds both kinds", async () => {
      const got = await scenario(trap({ compose: "allow" }, hook));
      assert.deepEqual(got.listed, [HOST], "neither kind is listed");
      assert.deepEqual(got.ran, { compose: "forbidden" });
    });
  }

  it("a null-prototype object is plain: only the members it holds withhold", async () => {
    const got = await scenario(Object.assign(Object.create(null) as object, { compose: "allow" }));
    assert.deepEqual(got.listed, [HOST, OBJECT]);
    assert.deepEqual(got.ran, { get: { tag: "json", val: "1" }, compose: "forbidden" });
  });
});

describe("a stored httpVerb with a verify reachable in any way marks a verify-gated verb (ADR 0025 section 7)", () => {
  async function scenario(httpVerb: unknown) {
    const hits = { n: 0 };
    const r = grantRig({ httpVerbs: {}, verbs: through(["g"], (d) => ({ ...d, httpVerb }), hits) });
    await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER });
    await putRaw(r, "a/b:t", {
      declarations: { kind: "action", httpVerb: JS_HTTP },
      policy: OWNER,
    });
    const routes = (await listing(r, "alice")).map(routeOf);
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    assert.ok(routes.includes("a/b:t"), "the control is listed");
    return { routes, res: await r.call("POST", "/a/b:g", { as: "alice", body: "x" }), r };
  }

  for (const [name, build] of SHAPES) {
    it(
      name + ": the verb is not listed and answers 501 naming webhook-verification, never running",
      async () => {
        const { routes, res, r } = await scenario(build({ ...JS_HTTP, verify: VERIFY }));
        assert.ok(!routes.includes("a/b:g"), "not listed");
        assert.equal(res.status, 501);
        const b = (await res.json()) as Decl;
        assert.equal(b.restact_code, "unsupported-feature");
        assert.match(String(b.detail), /webhook-verification/);
        assert.equal(r.runner.calls.length, 0, "the verb never ran");
      },
    );
  }

  it("an httpVerb Proxy whose has trap throws is verify-gated: 501, never running", async () => {
    const hostile = new Proxy(
      { ...JS_HTTP },
      {
        has: () => {
          throw new Error("trap has");
        },
      },
    );
    const { routes, res, r } = await scenario(hostile);
    assert.ok(!routes.includes("a/b:g"), "not listed");
    assert.equal(res.status, 501);
    assert.match(String(((await res.json()) as Decl).detail), /webhook-verification/);
    assert.equal(r.runner.calls.length, 0, "the verb never ran");
  });

  it("the same shapes without a verify are listed and run (the control)", async () => {
    for (const [name, build] of SHAPES) {
      const { routes, res, r } = await scenario(build(JS_HTTP));
      assert.ok(routes.includes("a/b:g"), name + ": listed");
      assert.equal(res.status, 200, name);
      assert.equal(r.runner.calls.length, 1, name + ": the verb ran");
    }
  });
});

describe("an ORM-shaped httpVerb is read: produces and header names come through, however it is built", () => {
  const STORED = { requestHeaders: ["Accept"], produces: ["text/plain"], redirects: "same-origin" };
  for (const [name, build] of SHAPES) {
    it(name + ": discovery, meta and the frame agree", async () => {
      const hits = { n: 0 };
      const r = grantRig({
        httpVerbs: {},
        verbs: through(["g"], (d) => ({ ...d, httpVerb: build(STORED) }), hits),
      });
      await putRaw(r, "a/b:g", { declarations: { kind: "action", produces: "text/plain" } });
      r.runner.use(async (c) => {
        const im = c.opts.imports as { request?: { header(n: string): unknown } };
        return outOk(JSON.stringify({ accept: (await im.request?.header("accept")) ?? null }));
      });
      const want = {
        requestHeaders: ["accept"],
        requestQuery: [],
        produces: ["text/plain"],
        redirects: "same-origin",
      };
      assert.deepEqual(member(await entryFor(r, "a/b:g", "alice"), "httpVerb"), want, "discovery");
      const meta = (await (await r.call("GET", "/a/b:g/meta", { as: "alice" })).json()) as Decl;
      assert.deepEqual(member(meta, "httpVerb"), want, "meta");
      const res = await r.call("POST", "/a/b:g", {
        as: "alice",
        body: "x",
        headers: { accept: "text/x" },
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(
        await res.json(),
        { accept: "text/x" },
        "the frame sees the declared header",
      );
      assert.ok(hits.n > 0, "the record was handed back through the interception");
    });
  }
});

// An httpVerb whose members throw when read declares nothing: the verb is still an HTTP verb, never an exception.
describe("an httpVerb whose members throw on read declares nothing (ADR 0025 section 7)", () => {
  const NOTHING = { requestHeaders: [], requestQuery: [], produces: [], redirects: "none" };
  const hostile: [string, () => object][] = [
    [
      "a throwing produces getter",
      () =>
        Object.defineProperty(
          { requestHeaders: ["Accept"], redirects: "same-origin" },
          "produces",
          {
            enumerable: true,
            get: () => {
              throw new Error("trap produces");
            },
          },
        ),
    ],
    [
      // The members read before it must not survive the throw either.
      "a throwing redirects getter beside good produces and requestHeaders",
      () =>
        Object.defineProperty(
          { requestHeaders: ["Accept"], produces: ["text/plain"] },
          "redirects",
          {
            enumerable: true,
            get: () => {
              throw new Error("trap redirects");
            },
          },
        ),
    ],
    [
      "a requestHeaders array that throws on an element read",
      () => ({
        produces: ["text/plain"],
        redirects: "same-origin",
        requestHeaders: new Proxy(["Accept"], {
          get(t, k, rcv) {
            if (k === "0") throw new Error("trap element");
            return Reflect.get(t, k, rcv);
          },
        }),
      }),
    ],
  ];
  for (const [name, build] of hostile) {
    it(name + ": listed and run as an HTTP verb with no headers declared", async () => {
      const hits = { n: 0 };
      const r = grantRig({
        httpVerbs: {},
        verbs: through(["g"], (d) => ({ ...d, httpVerb: build() }), hits),
      });
      await putRaw(r, "a/b:g", { declarations: { kind: "action" } });
      const entry = await entryFor(r, "a/b:g", "alice");
      assert.ok(hits.n > 0, "the record was handed back through the interception");
      const http = member(entry, "httpVerb") as Decl;
      // Whole, so a member kept after the throw (produces, redirects) fails as loudly as one dropped.
      assert.deepEqual(http, NOTHING);
      const res = await r.call("POST", "/a/b:g", { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
    });
  }
});

// The four entries of a verb: the route, a composed call, core.invoke and MCP. Each answers (status, code, detail).
type Seen = { status: number; code: string; detail: string };
type Entry = (r: CRig, route: string, as: string) => Promise<Seen>;
const problemSeen = (b: Decl, status: number): Seen => ({
  status,
  code: String(b.restact_code),
  detail: String(b.detail ?? ""),
});
let parents = 0;
const ENTRIES: [string, Entry][] = [
  [
    "the route",
    async (r, route, as) => {
      const res = await r.call("POST", "/" + route, { as, body: "x" });
      return problemSeen((await res.json()) as Decl, res.status);
    },
  ],
  [
    "a composed call",
    async (r, route, as) => {
      const parent = "p:c" + parents++;
      await actPublic(r, parent, [["call", route, { mode: "pass" }]], [route]);
      const res = await r.call("POST", "/" + parent, { as, body: "x" });
      return problemSeen((await res.json()) as Decl, res.status);
    },
  ],
  [
    "core.invoke",
    async (r, route, as) => {
      const out = await r.core.invoke(route, enc.encode("x"), { principal: who(as) });
      assert.equal(out.ok, false, "a refusal");
      return out.ok ? { status: 0, code: "", detail: "" } : { ...out, detail: out.detail ?? "" };
    },
  ],
  [
    "MCP call_action",
    async (r, route, as) => {
      const res = await r.core.fetch(
        new Request("http://localhost" + BASE + "/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": as },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_action", arguments: { route } },
          }),
        }),
        {},
        null,
      );
      const out = (await res.json()) as {
        result?: { isError?: boolean; structuredContent?: Decl };
        error?: unknown;
      };
      assert.equal(out.error, undefined, JSON.stringify(out.error));
      assert.equal(out.result?.isError, true, "a tool error");
      const p = out.result?.structuredContent as Decl;
      return problemSeen(p, Number(p.status));
    },
  ],
];

const GATED = { ...JS_HTTP, verify: VERIFY };
const mk = (http = true) => composeRig({ mcp: true, ...(http ? { httpVerbs: {} } : {}) });
// The child the entries call: it must never run, so its program answers a marker no refusal could carry.
const RAN = prog(["out", "ran"]);
const ranCount = (r: CRig) => r.stub.calls.filter((c) => c.source === RAN).length;

describe("a verify-gated verb is held on every entry, after authority (ADR 0025 section 7, H l.231-237)", () => {
  for (const [name, entry] of ENTRIES) {
    it(
      name +
        ": 501 unsupported-feature naming webhook-verification for the owner, 403 for a caller without authority",
      async () => {
        const r = mk();
        await putRaw(r, "a/b:g", {
          declarations: { kind: "action", httpVerb: GATED },
          policy: OWNER,
          src: RAN,
        });
        await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
        const held = await entry(r, "a/b:g", "alice");
        assert.deepEqual([held.status, held.code], [501, "unsupported-feature"]);
        assert.match(held.detail, /webhook-verification/);
        assert.equal(ranCount(r), 0, "the verb never ran");
        const twin = await entry(r, "a/b:t", "bob");
        const bob = await entry(r, "a/b:g", "bob");
        assert.deepEqual(
          [twin.status, twin.code],
          [403, "forbidden"],
          "the premise: bob is refused",
        );
        assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
        assert.doesNotMatch(bob.detail, /webhook-verification/, "and the hold is not disclosed");
        assert.equal(ranCount(r), 0);
      },
    );
  }
});

describe("a record whose lang and imports disagree is 500 internal on every entry, after authority (ADR 0025 section 7)", () => {
  const WASM_BYTES = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const writers: [string, (r: CRig, route: string) => Promise<void>][] = [
    [
      "a script with an imports array",
      (r, route) =>
        putRaw(r, route, {
          declarations: { kind: "action", imports: [HOST] },
          policy: OWNER,
          src: RAN,
        }),
    ],
    [
      "an application/wasm record without imports",
      async (r, route) => {
        const i = route.lastIndexOf(":");
        const v = await r.innerVerbs.put?.(
          {
            pattern: route.slice(0, i),
            name: route.slice(i + 1),
            declarations: { kind: "action" },
            owner: "alice",
            policy: OWNER,
            lang: "application/wasm",
            code: WASM_BYTES,
          },
          null,
        );
        assert.equal(typeof v, "string", "the record was written");
      },
    ],
  ];
  for (const [what, write] of writers) {
    for (const [name, entry] of ENTRIES) {
      it(
        what + ", " + name + ": 500 internal for the owner, 403 for a caller without authority",
        async () => {
          const r = mk();
          await write(r, "a/b:m");
          await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
          const owner = await entry(r, "a/b:m", "alice");
          assert.deepEqual([owner.status, owner.code], [500, "internal"]);
          assert.equal(ranCount(r), 0, "nothing ran");
          const twin = await entry(r, "a/b:t", "bob");
          const bob = await entry(r, "a/b:m", "bob");
          assert.deepEqual(
            [twin.status, twin.code],
            [403, "forbidden"],
            "the premise: bob is refused",
          );
          assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
        },
      );
    }
  }
});

describe("a held verb answers 501 on every entry even when lang and imports also disagree (ADR 0025 section 7, H l.231-237)", () => {
  // Every invocation of a held verb is 501, so the hold wins over the mismatch's 500, both after authority.
  const cases: [string, boolean, Decl, RegExp][] = [
    [
      "a script with imports that is verify-gated",
      true,
      { kind: "action", imports: [HOST], httpVerb: GATED },
      /webhook-verification/,
    ],
    [
      "a script with imports that is an HTTP verb on a host without httpVerbs",
      false,
      { kind: "action", imports: [HOST], httpVerb: JS_HTTP },
      /verb-http-handler/,
    ],
  ];
  for (const [what, http, declarations, token] of cases) {
    for (const [name, entry] of ENTRIES) {
      it(what + ", " + name + ": 501 naming the token for the owner, 403 otherwise", async () => {
        const r = mk(http);
        await putRaw(r, "a/b:g", { declarations, policy: OWNER, src: RAN });
        const owner = await entry(r, "a/b:g", "alice");
        assert.deepEqual([owner.status, owner.code], [501, "unsupported-feature"]);
        assert.match(owner.detail, token);
        const bob = await entry(r, "a/b:g", "bob");
        assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
        assert.doesNotMatch(bob.detail, token);
        assert.equal(ranCount(r), 0);
      });
    }
  }
});

describe("the hold names its token even when the record also requires it (ADR 0025 section 7)", () => {
  // A record that lists the token it is held for: the hold comes after authority and before the requires check, so
  // the refusal says what the verb needs, as it does for a record that does not list it.
  const cases: [string, boolean, Decl, RegExp][] = [
    [
      "verify with requiresFeatures webhook-verification",
      true,
      { kind: "action", httpVerb: GATED, requiresFeatures: ["webhook-verification"] },
      /webhook-verification/,
    ],
    [
      "an HTTP verb from another host with requiresFeatures verb-http-handler, on a host without httpVerbs",
      false,
      { kind: "action", httpVerb: JS_HTTP, requiresFeatures: ["verb-http-handler"] },
      /verb-http-handler/,
    ],
  ];
  for (const [what, http, declarations, token] of cases) {
    for (const [name, entry] of ENTRIES) {
      it(
        what +
          ", " +
          name +
          ": 501 naming the token for the owner, 403 for a caller without authority",
        async () => {
          const r = mk(http);
          await putRaw(r, "a/b:g", { declarations, policy: OWNER, src: RAN });
          await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
          const owner = await entry(r, "a/b:g", "alice");
          assert.deepEqual([owner.status, owner.code], [501, "unsupported-feature"]);
          assert.match(owner.detail, token);
          const bob = await entry(r, "a/b:g", "bob");
          assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
          assert.doesNotMatch(bob.detail, token);
          assert.equal(ranCount(r), 0);
        },
      );
    }
  }
});

describe("a stored record whose declarations is null (ADR 0025 section 7)", () => {
  for (const [name, entry] of ENTRIES) {
    it(
      name + ": a caller with authority gets 500 internal and the runner is never called",
      async () => {
        const hits = { n: 0 };
        const r = composeRig({
          mcp: true,
          verbs: through(["g"], () => null, hits, { list: false }),
        });
        await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
        const got = await entry(r, "a/b:g", "alice");
        assert.ok(hits.n > 0, "the record was handed back with null declarations");
        assert.deepEqual([got.status, got.code], [500, "internal"]);
        // The composed entry's child is refused on the null check itself, not crashed into the generic detail.
        assert.doesNotMatch(got.detail, /the verb failed/);
        assert.equal(ranCount(r), 0);
      },
    );
  }
});

describe("a stored record whose declarations is null is refused like any record for a caller without authority (ADR 0025 section 7)", () => {
  for (const [name, entry] of ENTRIES) {
    it(name + ": a caller without authority gets the refusal a normal record gives", async () => {
      const hits = { n: 0 };
      // Only the single-record reads: a null declarations in a listing is not what is under test.
      const r = composeRig({
        mcp: true,
        verbs: through(["g"], () => null, hits, { list: false }),
      });
      await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
      await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
      const twin = await entry(r, "a/b:t", "bob");
      assert.deepEqual([twin.status, twin.code], [403, "forbidden"], "the premise");
      const got = await entry(r, "a/b:g", "bob");
      assert.ok(hits.n > 0, "the record was handed back with null declarations");
      assert.deepEqual([got.status, got.code], [twin.status, twin.code]);
      assert.equal(ranCount(r), 0);
    });
  }
});

// A declarations that is not an object at all (a driver bug or a foreign write) is treated as null is: refused 500,
// and refused like any record for a caller without authority. An array is an object to typeof, so it is the case a
// typeof-only check lets through.
describe("a stored record whose declarations is not an object is refused on every entry (ADR 0025 section 7)", () => {
  const values: [string, unknown][] = [
    ["undefined", undefined],
    ["a string", "action"],
    ["a number", 5],
    ["an array", []],
  ];
  for (const [what, value] of values) {
    for (const [name, entry] of ENTRIES) {
      it(
        what + ", " + name + ": 500 internal for the owner, 403 for a caller without authority",
        async () => {
          const hits = { n: 0 };
          const r = composeRig({
            mcp: true,
            verbs: through(["g"], () => value, hits, { list: false }),
          });
          await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
          await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
          const owner = await entry(r, "a/b:g", "alice");
          assert.ok(hits.n > 0, "the record was handed back with the odd declarations");
          assert.deepEqual([owner.status, owner.code], [500, "internal"]);
          assert.doesNotMatch(owner.detail, /the verb failed/);
          const twin = await entry(r, "a/b:t", "bob");
          const bob = await entry(r, "a/b:g", "bob");
          assert.deepEqual([twin.status, twin.code], [403, "forbidden"], "the premise");
          assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
          assert.equal(ranCount(r), 0);
        },
      );
    }
  }
});

describe("the mismatch's 500 comes before the requires refusal (ADR 0025 section 7)", () => {
  // The record both disagrees on lang/imports and requires a token this host lacks: it is malformed, so 500, not 501.
  for (const [name, entry] of ENTRIES) {
    it(name + ": 500 internal for the owner, 403 for a caller without authority", async () => {
      const r = mk();
      await putRaw(r, "a/b:g", {
        declarations: { kind: "action", imports: [HOST], requiresFeatures: ["no-such-token"] },
        policy: OWNER,
        src: RAN,
      });
      await putRaw(r, "a/b:r", {
        declarations: { kind: "action", requiresFeatures: ["no-such-token"] },
        policy: OWNER,
        src: RAN,
      });
      const premise = await entry(r, "a/b:r", "alice");
      assert.deepEqual([premise.status, premise.code], [501, "unsupported-feature"], "the premise");
      const owner = await entry(r, "a/b:g", "alice");
      assert.deepEqual([owner.status, owner.code], [500, "internal"]);
      const bob = await entry(r, "a/b:g", "bob");
      assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
      assert.equal(ranCount(r), 0);
    });
  }
});

describe("a stored record whose httpVerb getter throws is unavailable, never a crash (ADR 0025 section 7)", () => {
  // Unreadable means a failed store read: 503 for the owner, nothing runs.
  const hostile = (d: Decl) =>
    Object.defineProperty({ ...d }, "httpVerb", {
      enumerable: true,
      get: () => {
        throw new Error("trap httpVerb");
      },
    });
  // Armed after the composer is deployed: a deploy that names the record as an edge reads it too, and is refused.
  const on = { v: true };
  const armed = (d: Decl) => (on.v ? hostile(d) : d);
  it("a composed call: 503 unavailable for the owner, nothing runs", async () => {
    const hits = { n: 0 };
    const r = composeRig({ mcp: true, httpVerbs: {}, verbs: through(["g"], armed, hits) });
    on.v = false;
    await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    await actPublic(r, "p:hostilehttp", [["call", "a/b:g", { mode: "pass" }]], ["a/b:g"]);
    on.v = true;
    const res = await r.call("POST", "/p:hostilehttp", { as: "alice", body: "x" });
    const got = problemSeen((await res.json()) as Decl, res.status);
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    assert.deepEqual([got.status, got.code], [503, "unavailable"]);
    const bob = await r.call("POST", "/p:hostilehttp", { as: "bob", body: "x" });
    const seen = problemSeen((await bob.json()) as Decl, bob.status);
    assert.deepEqual([seen.status, seen.code], [403, "forbidden"], "authority comes first");
    assert.equal(ranCount(r), 0);
  });
  for (const [name, entry] of ENTRIES.filter(([n]) => n !== "a composed call")) {
    it(name + ": 503 unavailable for the owner, 403 for a caller without authority", async () => {
      const hits = { n: 0 };
      const r = composeRig({ mcp: true, httpVerbs: {}, verbs: through(["g"], hostile, hits) });
      await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
      await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
      const owner = await entry(r, "a/b:g", "alice");
      assert.ok(hits.n > 0, "the record was handed back through the interception");
      assert.deepEqual([owner.status, owner.code], [503, "unavailable"]);
      const twin = await entry(r, "a/b:t", "bob");
      const bob = await entry(r, "a/b:g", "bob");
      assert.deepEqual([twin.status, twin.code], [403, "forbidden"], "the premise");
      assert.deepEqual([bob.status, bob.code], [403, "forbidden"], "authority comes first");
      assert.doesNotMatch(bob.detail, /webhook-verification/);
      assert.equal(ranCount(r), 0);
    });
  }

  it("discovery and the MCP listing leave it out and list the other verbs; meta is 503", async () => {
    const hits = { n: 0 };
    const r = composeRig({ mcp: true, httpVerbs: {}, verbs: through(["g"], hostile, hits) });
    await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    const routes = (await listing(r, "alice")).map(routeOf);
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    assert.ok(routes.includes("a/b:t"), "the other verb is listed: " + routes);
    assert.ok(!routes.includes("a/b:g"), "the unreadable verb is left out: " + routes);
    const meta = await r.call("GET", "/a/b:g/meta", { as: "alice" });
    assert.equal(meta.status, 503, await meta.clone().text());
    const res = await r.core.fetch(
      new Request("http://localhost" + BASE + "/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_verbs", arguments: {} },
        }),
      }),
      {},
      null,
    );
    const out = (await res.json()) as {
      result?: { isError?: boolean; structuredContent?: { verbs?: { route: string }[] } };
    };
    assert.notEqual(out.result?.isError, true, JSON.stringify(out));
    const listed = (out.result?.structuredContent?.verbs ?? []).map((e) =>
      e.route.replace(/^\//, ""),
    );
    assert.ok(listed.includes("a/b:t"), "MCP lists the other verb: " + listed);
    assert.ok(!listed.includes("a/b:g"), "MCP leaves the unreadable verb out: " + listed);
    assert.equal(ranCount(r), 0);
  });
});

// A component whose `imports` read succeeds where runVerb checks it and throws where the grants are computed has
// unreadable imports there: it must be given nothing, never the grants of a script (ADR 0025 section 7).
describe("a stored component whose imports read throws part-way is given and lists no import (ADR 0025 section 7)", () => {
  const REQUEST = "rest-act:plugin/request";
  const RESPONSE = "rest-act:plugin/response";
  const ALL = [COMPOSE, OBJECT, HOST, REQUEST, RESPONSE];
  const FOUR = ["compose", "object", "request", "response"];
  const ROUTE = "a/b:g";
  // "arm": imports reads fine until requiresFeatures is read (runVerb reads it right after the lang check and before
  // the grants). "first": the first imports read throws and later ones answer (the listing reads the grants first).
  const flaky = (mode: "arm" | "first") => (d: Decl) => {
    let armed = false;
    let reads = 0;
    return Object.defineProperties(
      { ...d },
      {
        imports: {
          enumerable: true,
          get() {
            if (mode === "arm" ? armed : reads++ === 0) throw new Error("trap imports");
            return d.imports;
          },
        },
        requiresFeatures: {
          enumerable: true,
          get() {
            armed = true;
            return d.requiresFeatures;
          },
        },
      },
    );
  };
  const mkRig = (edit?: (d: Decl) => unknown, hits = { n: 0 }) =>
    grantWasmRig({
      composes: true,
      wasm: fakeWasm(() => envelope()),
      ...(edit ? { verbs: through(["g"], edit, hits) } : {}),
    });

  it("the control: the same record, read steadily, is handed all four", async () => {
    const r = mkRig();
    await putWasmRaw(r, ROUTE, { imports: ALL, httpVerb: JS_HTTP });
    const res = await r.call("POST", "/" + ROUTE, { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    const handed = Object.keys(handedOf(r.wasm.invokes[0]?.opts.imports));
    for (const k of FOUR) assert.ok(handed.includes(k), "the premise: " + k + " in " + handed);
  });

  it("a run is handed no compose, object, request or response", async () => {
    const hits = { n: 0 };
    const r = mkRig(flaky("arm"), hits);
    await putWasmRaw(r, ROUTE, { imports: ALL, httpVerb: JS_HTTP });
    const res = await r.call("POST", "/" + ROUTE, { as: "alice", body: "x" });
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran");
    const handed = Object.keys(handedOf(r.wasm.invokes[0]?.opts.imports));
    for (const k of FOUR) assert.ok(!handed.includes(k), k + " was handed: " + handed);
  });

  it("discovery and meta list none of the four", async () => {
    const hits = { n: 0 };
    const r = mkRig(flaky("first"), hits);
    await putWasmRaw(r, ROUTE, { imports: ALL, httpVerb: JS_HTTP });
    const entry = await entryFor(r, ROUTE, "alice");
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    const meta = (await (
      await r.call("GET", "/" + ROUTE + "/meta", { as: "alice" })
    ).json()) as Decl;
    for (const [what, e] of [
      ["discovery", entry],
      ["meta", meta],
    ] as const) {
      const listed = (member(e, "capabilities") as { interfaces?: string[] } | undefined)
        ?.interfaces;
      assert.ok(Array.isArray(listed), what + " lists interfaces");
      for (const k of [COMPOSE, OBJECT, REQUEST, RESPONSE]) {
        assert.ok(!listed.includes(k), what + " lists " + k + ": " + listed);
      }
    }
  });
});

describe("a stored own __proto__ member is shown as an own member of the entry (ADR 0025 section 7)", () => {
  it("discovery and meta carry it as data, not as the entry's prototype", async () => {
    const hits = { n: 0 };
    const r = grantRig({
      verbs: through(
        ["g"],
        // JSON.parse makes a true own "__proto__" key, which an object literal would not.
        (d) => ({ ...d, ...(JSON.parse('{"__proto__":{"tag":1}}') as Decl) }),
        hits,
      ),
    });
    await putRaw(r, "a/b:g", { declarations: { kind: "action" } });
    const entry = await entryFor(r, "a/b:g", "alice");
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    const meta = (await (await r.call("GET", "/a/b:g/meta", { as: "alice" })).json()) as Decl;
    for (const [what, e] of [
      ["discovery", entry],
      ["meta", meta],
    ] as const) {
      const verb = e?.verb as Decl;
      assert.ok(Object.hasOwn(verb, "__proto__"), what + ": an own __proto__ key");
      assert.deepEqual(Object.getOwnPropertyDescriptor(verb, "__proto__")?.value, { tag: 1 });
      assert.equal(Object.getPrototypeOf(verb), Object.prototype, what + ": prototype untouched");
    }
  });
});

// A store or driver may hand the whole declarations row back as a class instance (ADR 0025 section 7). It is still the
// record's declarations, so the verb runs on every entry: a core that demanded a plain object would refuse it.
describe("a stored declarations row that is a class instance runs on every entry (ADR 0025 section 7)", () => {
  const RUNS: [string, (r: CRig, route: string) => Promise<boolean>][] = [
    [
      "the route",
      async (r, route) =>
        (await r.call("POST", "/" + route, { as: "alice", body: "x" })).status === 200,
    ],
    [
      "a composed call",
      async (r, route) => {
        const parent = "p:c" + parents++;
        await act(r, parent, [["call", route, { mode: "pass" }]], [route]);
        return (await r.call("POST", "/" + parent, { as: "alice", body: "x" })).status === 200;
      },
    ],
    [
      "core.invoke",
      async (r, route) =>
        (await r.core.invoke(route, enc.encode("x"), { principal: who("alice") })).ok,
    ],
    [
      "MCP call_action",
      async (r, route) => {
        const res = await r.core.fetch(
          new Request("http://localhost" + BASE + "/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", "x-as": "alice" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "call_action", arguments: { route } },
            }),
          }),
          {},
          null,
        );
        const out = (await res.json()) as { result?: { isError?: boolean } };
        return out.result !== undefined && out.result.isError !== true;
      },
    ],
  ];
  for (const [shape, build] of SHAPES) {
    for (const [name, run] of RUNS) {
      it(shape + ", " + name + ": the verb runs", async () => {
        const hits = { n: 0 };
        const r = composeRig({
          mcp: true,
          httpVerbs: {},
          verbs: through(["g"], (d) => build(d), hits),
        });
        await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
        assert.equal(await run(r, "a/b:g"), true, "answered success");
        assert.ok(hits.n > 0, "the record was handed back through the interception");
        assert.equal(ranCount(r), 1, "the verb ran once");
      });
    }
  }
});

// A record whose own `declarations` getter throws cannot be judged at all: no entry runs it or describes it, and the
// store reads that fail answer 503, as for a store that is down. Discovery skips it and lists the rest.
describe("a stored record whose declarations getter throws is unavailable, never a crash or a run (ADR 0025 section 7)", () => {
  const hostile = (h: object) =>
    Object.defineProperty({ ...h }, "declarations", {
      enumerable: true,
      get: () => {
        throw new Error("trap declarations");
      },
    });
  // Armed after the records are written: a deploy that names the record as an edge reads it too (reported separately).
  const on = { v: false };
  function rigOf(hits: { n: number }) {
    on.v = false;
    const wrap = (v: VerbStore): VerbStore => {
      const fix = <T extends { name: string }>(h: T): T => {
        if (h.name !== "g" || !on.v) return h;
        hits.n++;
        return hostile(h) as T;
      };
      return {
        ...v,
        list: (verb, cursor) => {
          const page = v.list(verb, cursor) as Awaited<ReturnType<VerbStore["list"]>>;
          return { ...page, items: page.items.map(fix) };
        },
        candidates: (p, n) => (v.candidates(p, n) as VerbHeader[]).map(fix),
        get: (p, n) => {
          const rec = v.get(p, n) as VerbRecord | undefined;
          return rec && fix(rec);
        },
      };
    };
    return composeRig({ mcp: true, httpVerbs: {}, verbs: wrap });
  }
  const direct = ENTRIES.filter(([n]) => n !== "a composed call");
  it("a composed call: 503 unavailable, nothing runs", async () => {
    const hits = { n: 0 };
    const r = rigOf(hits);
    await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    await act(r, "p:hostile", [["call", "a/b:g", { mode: "pass" }]], ["a/b:g"]);
    on.v = true;
    const res = await r.call("POST", "/p:hostile", { as: "alice", body: "x" });
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    const body = (await res.json()) as Decl;
    const got = problemSeen(body, res.status);
    assert.deepEqual([got.status, got.code], [503, "unavailable"]);
    assert.equal(ranCount(r), 0);
  });
  for (const [name, entry] of direct) {
    it(name + ": 503 unavailable, nothing runs", async () => {
      const hits = { n: 0 };
      const r = rigOf(hits);
      await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
      on.v = true;
      const got = await entry(r, "a/b:g", "alice");
      assert.ok(hits.n > 0, "the record was handed back through the interception");
      assert.deepEqual([got.status, got.code], [503, "unavailable"]);
      assert.equal(ranCount(r), 0);
    });
  }

  it("meta is 503 unavailable and discovery answers, listing the other verbs only", async () => {
    const hits = { n: 0 };
    const r = rigOf(hits);
    await putRaw(r, "a/b:g", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER, src: RAN });
    on.v = true;
    const meta = await r.call("GET", "/a/b:g/meta", { as: "alice" });
    assert.ok(hits.n > 0, "the record was handed back through the interception");
    await assertProblem(meta, 503, "unavailable");
    const routes = (await listing(r, "alice")).map(routeOf);
    assert.deepEqual(routes, ["a/b:t"]);
    assert.equal(ranCount(r), 0);
  });
});
