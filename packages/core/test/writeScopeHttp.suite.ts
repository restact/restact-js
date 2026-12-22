// #323 Restact-Write-Scope end to end, shared by the Hono and Express adapters so the core's behaviour is asserted through
// both. Real js_runner.wasm (in process and on the Node pool); the Idempotency-Key replay (ADR 0035 section 6) with a
// recording ledger. Each test names the draft line it pins (P = protocol, O = object interface).
import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { Core, CoreOptions, Principal, PrincipalProvider } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { ensureAnchor } from "./helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { assertScopeRefused, HDR, SCOPE403, scopeOf } from "./writeScope.helpers.ts";

export const BASE = "/restact";
type Served = { origin: string; port: number; close(): Promise<void> };
// varyOrigin mounts host middleware that sets Vary: Origin before the adapter; only an adapter that can say so sets it.
export type Adapter = {
  name: string;
  serve(core: Core, o?: { varyOrigin?: boolean }): Promise<Served>;
  varyOrigin?: boolean;
};

const person = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
// x-sub picks the caller: absent is alice.
const provider: PrincipalProvider = {
  configured: true,
  identityFields: ["authorization"],
  challenge: 'Bearer realm="restact"',
  authenticate: (req: Request) =>
    Promise.resolve({
      // "-" is the anonymous caller, which has no subject.
      principal: person(
        req.headers.get("x-sub") === "-" ? null : (req.headers.get("x-sub") ?? "alice"),
      ),
    }),
};

// Counts runner invocations (the verb ran) and can hold them on a latch, so the 409 case needs no wall-clock race.
function counting(inner: object) {
  const st = {
    runs: 0,
    held: undefined as Promise<void> | undefined,
    waiters: [] as { n: number; go: () => void }[],
  };
  const runner = new Proxy(inner, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (p === "invoke") {
        return async (...a: unknown[]) => {
          st.runs++;
          for (const w of st.waiters.filter((x) => st.runs >= x.n)) w.go();
          if (st.held) await st.held;
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      }
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  // The latch opens itself after ms, so a server that never answers 409 fails the test instead of hanging it.
  const hold = (ms = 20_000) => {
    let open!: () => void;
    const timer = setTimeout(() => open(), ms);
    st.held = new Promise<void>((r) => {
      open = () => {
        clearTimeout(timer);
        st.held = undefined;
        r();
      };
    });
    return open;
  };
  const entered = (n: number) =>
    new Promise<void>((resolve, reject) => {
      if (st.runs >= n) return resolve();
      const t = setTimeout(() => reject(new Error("the verb never reached the runner")), 10_000);
      st.waiters.push({
        n,
        go: () => {
          clearTimeout(t);
          resolve();
        },
      });
    });
  return { runner, st, hold, entered };
}

const Q = "kind=action&produces=text/plain";
const QF = "kind=function&produces=text/plain";
const RAND = 'function invoke(i) { return "r" + Math.random(); }';

type Rig = Awaited<ReturnType<typeof rig>>;
async function rig(
  a: Adapter,
  o: {
    driver?: "runner" | "pool";
    ledger?: unknown;
    maxResultBytes?: number;
    mcp?: boolean;
    readOnlyStore?: boolean;
    varyOrigin?: boolean;
    runsAsOwner?: boolean;
  } = {},
) {
  const driver = o.driver ?? "runner";
  const inner =
    driver === "pool" ? ((await makePool()) as object) : ((await makeRunner()) as object);
  const c = counting(inner);
  const m = memoryStore();
  const objects = o.readOnlyStore
    ? {
        consistency: m.objects.consistency,
        atomicConditional: m.objects.atomicConditional,
        getObject: m.objects.getObject.bind(m.objects),
      }
    : m.objects;
  const core = createCore({
    basePath: BASE,
    runner: c.runner,
    ...(driver === "runner" ? { trustedVerbs: true } : {}),
    etagKey: "k".repeat(32),
    objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: provider,
    httpVerbs: {},
    ...(o.readOnlyStore ? { objectBinding: "implicit" } : {}),
    ...(o.mcp ? { mcp: true } : {}),
    ...(o.runsAsOwner ? { runsAsOwner: true } : {}),
    ...(o.ledger === undefined
      ? {}
      : {
          idempotency: {
            ledger: o.ledger,
            ...(o.maxResultBytes === undefined ? {} : { maxResultBytes: o.maxResultBytes }),
          },
        }),
  } as unknown as CoreOptions);
  const srv = await a.serve(core, o.varyOrigin ? { varyOrigin: true } : undefined);
  const send = (path: string, init?: RequestInit) => fetch(`${srv.origin}${BASE}${path}`, init);
  const have = new Set<string>();
  // Deploys once per route, as alice.
  const deploy = async (route: string, query: string, src: string) => {
    if (have.has(route)) return;
    await ensureAnchor(send, route);
    const res = await send(`/act/modules?verb=${encodeURIComponent(route)}&${query}`, {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: src,
    });
    assert.ok(
      res.status === 201 || res.status === 200,
      `deploying ${route}: ${res.status} ${await res.text()}`,
    );
    have.add(route);
  };
  return {
    ...c,
    core,
    srv,
    send,
    deploy,
    close: async () => {
      await srv.close();
      await (inner as { close(): Promise<void> }).close();
    },
  };
}

type Got = { status: number; headers: Headers; text: string };
type Call = {
  scope?: string | null;
  sub?: string;
  body?: string;
  ct?: string;
  key?: string;
  method?: string;
};
const call = async (r: Rig, method: string, path: string, c: Call = {}): Promise<Got> => {
  const headers: Record<string, string> = {};
  if (c.scope !== undefined && c.scope !== null) headers[HDR] = c.scope;
  if (c.sub) headers["x-sub"] = c.sub;
  if (c.key) headers["idempotency-key"] = c.key;
  const hasBody = method === "POST" || method === "PUT";
  if (hasBody) headers["content-type"] = c.ct ?? "text/plain";
  const res = await r.send(path, { method, headers, body: hasBody ? (c.body ?? "x") : null });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const vary = (g: Got) =>
  (g.headers.get("vary") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
const problem = (g: Got) => JSON.parse(g.text) as { restact_code?: string; detail?: string };
let n = 0;
const key = () => `k${++n}-${crypto.randomUUID()}`;

// A raw socket, so field lines and bytes reach the core as written (fetch refuses to send some of these).
function rawGet(
  port: number,
  path: string,
  fields: string[],
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        [`GET ${BASE}${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...fields, "Connection: close"]
          .join("\r\n")
          .concat("\r\n\r\n"),
        "latin1",
      ),
    );
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    sock.setTimeout(5000, () => sock.destroy(new Error("no response within 5 s")));
    sock.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
      if (!(status > 0)) return reject(new Error(`no HTTP status line in: ${text}`));
      resolve({ status, head, body: rest.join("\r\n\r\n") });
    });
  });
}
const headOf = (head: string, name: string) =>
  new RegExp(`^${name}:[ \t]*(.*)$`, "im").exec(head)?.[1]?.trim() ?? null;

// Objects the verbs write: ws/1 and ws/2 hold n and k; ws/10 and the parent ws exist; ws/1/a is absent. Reset per test.
async function reset(r: Rig) {
  for (const p of ["ws", "ws/10"])
    await call(r, "PUT", `/act/${p}`, { ct: "application/json", body: "{}" });
  for (const p of ["ws/1", "ws/2"]) {
    const res = await call(r, "PUT", `/act/${p}`, {
      ct: "application/json",
      body: '{"n":1,"k":1}',
    });
    assert.ok(res.status < 300, `seeding ${p}: ${res.status} ${res.text}`);
  }
  await call(r, "DELETE", "/act/ws/1/a");
}
const state = async (r: Rig, p: string) => (await call(r, "GET", `/act/${p}`)).text;

// The writes a script verb can make, one per object function. Each writes target ws/1 and answers "ok".
const ROWS = [
  {
    name: "set",
    route: "ws/1:wset",
    src: 'function invoke(i) { obj.set("n", 2); return "ok"; }',
    done: (t: string) => /"n":\s*2/.test(t),
  },
  {
    name: "setAt",
    route: "a:wsetat",
    src: 'function invoke(i) { obj.setAt("ws/1", "n", 2); return "ok"; }',
    done: (t: string) => /"n":\s*2/.test(t),
  },
  {
    name: "setAtIf",
    route: "a:wsetatif",
    src: 'function invoke(i) { obj.setAtIf("ws/1", "n", 2, 1); return "ok"; }',
    done: (t: string) => /"n":\s*2/.test(t),
  },
  {
    name: "remove",
    route: "ws/1:wrm",
    src: 'function invoke(i) { obj.remove("k"); return "ok"; }',
    done: (t: string) => !/"k"/.test(t),
  },
  {
    name: "removeAt",
    route: "a:wrmat",
    src: 'function invoke(i) { obj.removeAt("ws/1", "k"); return "ok"; }',
    done: (t: string) => !/"k"/.test(t),
  },
] as const;

export function writeScopeSuite(a: Adapter) {
  describe(`write scope over ${a.name}: discovery (P l.1771-1773, ADR 0035 section 8)`, () => {
    for (const [label, o] of [
      ["a writable store", {}],
      ["a read-only store", { readOnlyStore: true }],
      ["mcp on", { mcp: true }],
      ["mcp off", { mcp: false }],
    ] as const) {
      it(`advertises invocation-write-scope with ${label}`, async () => {
        const r = await rig(a, o);
        try {
          const res = await call(r, "GET", "/.well-known/restact");
          assert.equal(res.status, 200, res.text);
          const features = (JSON.parse(res.text) as { service: { features: string[] } }).service
            .features;
          assert.ok(features.includes("invocation-write-scope"), features.join(","));
        } finally {
          await r.close();
        }
      });
    }
  });

  describe(`write scope over ${a.name}: script verbs and the data plane`, () => {
    let r: Rig;
    before(async () => {
      r = await rig(a, { mcp: true });
      for (const w of ROWS) await r.deploy(w.route, Q, w.src);
      await r.deploy(
        "a:wasset",
        Q,
        'function invoke(i) { obj.setAt("ws/1/a", "n", 2); return "ok"; }',
      );
      await r.deploy(
        "a:wten",
        Q,
        'function invoke(i) { obj.setAt("ws/10", "n", 2); return "ok"; }',
      );
      await r.deploy(
        "a:wparent",
        Q,
        'function invoke(i) { obj.setAt("ws", "n", 2); return "ok"; }',
      );
      await r.deploy("a:rand", Q, RAND);
      await r.deploy("a:fn", QF, 'function invoke(i) { return "f"; }');
    });
    after(() => r.close());

    for (const w of ROWS) {
      it(`${w.name}: outside the scope the frame is 403 forbidden with the echo and the target is unchanged`, async () => {
        await reset(r);
        const before = await state(r, "ws/1");
        const runs = r.st.runs;
        const res = await call(r, "POST", `/act/${w.route}`, { scope: scopeOf("zz/1") });
        assert.ok(r.st.runs > runs, "the verb reached the runner (the intercept fired)");
        await assertScopeRefused(
          new Response(res.text, { status: res.status, headers: res.headers }),
          scopeOf("zz/1"),
        );
        assert.equal(await state(r, "ws/1"), before);
      });
      it(`${w.name}: inside the scope it writes, and the echo is on the answer`, async () => {
        await reset(r);
        const res = await call(r, "POST", `/act/${w.route}`, { scope: scopeOf("ws/1") });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.headers.get(HDR), scopeOf("ws/1"));
        assert.ok(w.done(await state(r, "ws/1")), "the write landed");
      });
      it(`${w.name}: the scope none refuses it (P l.1783)`, async () => {
        await reset(r);
        const before = await state(r, "ws/1");
        const res = await call(r, "POST", `/act/${w.route}`, { scope: "none" });
        await assertScopeRefused(
          new Response(res.text, { status: res.status, headers: res.headers }),
          "none",
        );
        assert.equal(await state(r, "ws/1"), before);
      });
    }

    it("the segment boundary: ws/1 holds ws/1/a, and refuses ws/10 and the parent ws (P l.1780-1782)", async () => {
      await reset(r);
      const inside = await call(r, "POST", "/act/a:wasset", { scope: scopeOf("ws/1") });
      assert.equal(inside.status, 200, inside.text);
      for (const route of ["a:wten", "a:wparent"]) {
        const res = await call(r, "POST", `/act/${route}`, { scope: scopeOf("ws/1") });
        await assertScopeRefused(
          new Response(res.text, { status: res.status, headers: res.headers }),
          scopeOf("ws/1"),
        );
      }
    });

    it("a function GET under a scope carries the echo and Vary (P l.1843-1844)", async () => {
      const res = await call(r, "GET", "/act/a:fn", { scope: scopeOf("ws/1") });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.headers.get(HDR), scopeOf("ws/1"));
      assert.ok(vary(res).includes(HDR), res.headers.get("vary") ?? "");
    });

    for (const [method, why] of [
      ["PUT", "replaces"],
      ["DELETE", "removes"],
    ] as const) {
      it(`${method} outside the scope is 403 and the object stays; inside, it ${why}`, async () => {
        await reset(r);
        const before = await state(r, "ws/1");
        const opts = { ct: "application/json", body: '{"n":9}' };
        const out = await call(r, method, "/act/ws/1", { ...opts, scope: scopeOf("zz/1") });
        await assertScopeRefused(
          new Response(out.text, { status: out.status, headers: out.headers }),
          scopeOf("zz/1"),
        );
        assert.equal(await state(r, "ws/1"), before, "unchanged");
        const inn = await call(r, method, "/act/ws/1", { ...opts, scope: scopeOf("ws/1") });
        assert.ok(inn.status < 300, `${inn.status} ${inn.text}`);
        assert.equal(inn.headers.get(HDR), scopeOf("ws/1"));
        assert.notEqual(await state(r, "ws/1"), before, "changed");
      });
    }

    it("the echo is on a verb answer, an object GET, an object PUT, a 404 and a 403, and on no unscoped request (P l.1839-1842)", async () => {
      await reset(r);
      const s = scopeOf("ws/1");
      const cases: [string, Got][] = [
        ["verb answer", await call(r, "POST", "/act/a:rand", { scope: s })],
        ["object GET", await call(r, "GET", "/act/ws/1", { scope: s })],
        [
          "object PUT",
          await call(r, "PUT", "/act/ws/1", { scope: s, ct: "application/json", body: '{"n":3}' }),
        ],
        ["404", await call(r, "POST", "/act/a:nope", { scope: s })],
        [
          "403",
          await call(r, "PUT", "/act/ws/2", { scope: s, ct: "application/json", body: "{}" }),
        ],
      ];
      assert.equal(cases[3]?.[1].status, 404);
      assert.equal(cases[4]?.[1].status, 403);
      for (const [what, g] of cases) assert.equal(g.headers.get(HDR), s, what);
      for (const [what, g] of [
        ["verb answer", await call(r, "POST", "/act/a:rand")],
        ["object GET", await call(r, "GET", "/act/ws/1")],
        ["404", await call(r, "POST", "/act/a:nope")],
      ] as const) {
        assert.equal(g.headers.get(HDR), null, `no field on an unscoped ${what}`);
        assert.ok(!vary(g).includes(HDR), `no Vary entry on an unscoped ${what}`);
      }
    });

    it("two field lines arrive joined and echo as one list (P l.1775-1783)", async () => {
      const res = await rawGet(r.srv.port, "/act/ws/1", [
        `${HDR}: "a"`,
        `${HDR}: "b"`,
        "X-Sub: alice",
      ]);
      assert.equal(res.status, 200, res.body);
      assert.equal(headOf(res.head, HDR), '"a", "b"');
    });

    it("an empty field line beside a valid one is 400, and a raw byte 0x80 in the value is 400 (P l.1785)", async () => {
      const empty = await rawGet(r.srv.port, "/act/ws/1", [`${HDR}:`, `${HDR}: "a"`]);
      assert.equal(empty.status, 400, empty.body);
      assert.equal(headOf(empty.head, HDR), null);
      const high = await rawGet(r.srv.port, "/act/ws/1", [`${HDR}: "a\x80"`]);
      assert.equal(high.status, 400, high.body);
    });
  });

  describe(`write scope over ${a.name}: a composed leaf is bound by the root's scope`, () => {
    let r: Rig;
    before(async () => {
      r = await rig(a, { driver: "pool" });
      await r.deploy(
        "a:leafout",
        Q,
        'function invoke(i) { obj.setAt("ws/2", "n", 2); return "ok"; }',
      );
      await r.deploy(
        "a:leafin",
        Q,
        'function invoke(i) { obj.setAt("ws/1", "n", 2); return "ok"; }',
      );
      // No try/catch, so the leaf's refusal reaches the HTTP answer as the root's status.
      await r.deploy(
        "a:rootraw",
        `${Q}&calls=${encodeURIComponent("a:leafout")}`,
        "function invoke(i) { return compose('a:leafout', ''); }",
      );
      for (const leaf of ["a:leafout", "a:leafin"]) {
        const root = leaf.replace("leaf", "root");
        await r.deploy(
          root,
          `${Q}&calls=${encodeURIComponent(leaf)}`,
          `function invoke(i) { try { return compose('${leaf}', ''); } catch (e) { return 'ERR:' + e.message; } }`,
        );
      }
    });
    after(() => r.close());

    it("the leaf writes outside: refused, and the caller's own authority does not widen it", async () => {
      await reset(r);
      const before = await state(r, "ws/2");
      const runs = r.st.runs;
      const res = await call(r, "POST", "/act/a:rootout", { scope: scopeOf("ws/1") });
      assert.ok(r.st.runs >= runs + 2, "the root and the leaf ran (the intercept fired)");
      assert.ok(/forbidden/.test(res.text), res.text);
      assert.equal(await state(r, "ws/2"), before);
    });
    it("the same call unscoped succeeds, scoped it is 403 with the scope detail and the echo (none l.1783)", async () => {
      await reset(r);
      const open = await call(r, "POST", "/act/a:rootraw");
      assert.equal(open.status, 200, open.text);
      assert.equal(open.headers.get(HDR), null, "the unscoped control has no echo");
      await reset(r);
      const before = await state(r, "ws/2");
      const runs = r.st.runs;
      const res = await call(r, "POST", "/act/a:rootraw", { scope: scopeOf("ws/1") });
      assert.ok(r.st.runs >= runs + 2, "the root and the leaf ran (the intercept fired)");
      assert.equal(res.status, 403, res.text);
      assert.equal(problem(res).detail, SCOPE403);
      assert.equal(
        res.headers.get(HDR),
        scopeOf("ws/1"),
        "the response carries the scope as applied",
      );
      assert.equal(await state(r, "ws/2"), before);
    });
    it("the leaf writes inside: written", async () => {
      await reset(r);
      const res = await call(r, "POST", "/act/a:rootin", { scope: scopeOf("ws/1") });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.text, "ok");
      assert.match(await state(r, "ws/1"), /"n":\s*2/);
    });
  });

  for (const driver of ["runner", "pool"] as const) {
    describe(`write scope over ${a.name}: a verb that runs as its owner (ADR 0038 section 7), ${driver === "pool" ? "Node worker pool" : "in process"}`, () => {
      const OWN = `${Q}&runs_as=owner&exec=public`;
      let r: Rig;
      // Deploys as `sub` (the rig's own deploy is alice's), creating the anchor under that subject.
      const deployAs = async (sub: string, route: string, query: string, src: string) => {
        const send = (path: string, init?: RequestInit) =>
          r.send(path, { ...init, headers: { ...(init?.headers as object), "x-sub": sub } });
        await ensureAnchor(send, route);
        const res = await send(`/act/modules?verb=${encodeURIComponent(route)}&${query}`, {
          method: "POST",
          headers: { "content-type": "text/javascript" },
          body: src,
        });
        assert.equal(res.status, 201, `deploying ${route}: ${await res.clone().text()}`);
      };
      before(async () => {
        r = await rig(a, { driver, runsAsOwner: true });
        await deployAs(
          "alice",
          "ws/1:oset",
          OWN,
          'function invoke(i) { obj.set("n", 2); return "ok"; }',
        );
        await deployAs(
          "alice",
          "a:oout",
          OWN,
          'function invoke(i) { obj.setAt("ws/2", "n", 2); return "ok"; }',
        );
        await deployAs("bob", "b:child", OWN, 'function invoke(i) { return "child-ran"; }');
        // Of the two drivers only the pool composes, so only there does a declared call edge deploy (ADR 0010 section 7).
        if (driver === "pool") {
          await deployAs(
            "alice",
            "a:oroot",
            `${Q}&exec=public&calls=${encodeURIComponent("b:child")}`,
            "function invoke(i) { try { return compose('b:child', ''); } catch (e) { return 'ERR:' + e.message; } }",
          );
          await deployAs(
            "alice",
            "a:oraw",
            `${Q}&exec=public&calls=${encodeURIComponent("b:child")}`,
            "function invoke(i) { return compose('b:child', ''); }",
          );
        }
      });
      after(() => r.close());

      it("bob's scoped call is 403 with the fixed detail and the echo, and the verb never reached the runner", async () => {
        await reset(r);
        const before = await state(r, "ws/1");
        const runs = r.st.runs;
        const res = await call(r, "POST", "/act/ws/1:oset", { scope: scopeOf("ws/1"), sub: "bob" });
        assert.equal(res.status, 403, res.text);
        assert.equal(problem(res).restact_code, "forbidden");
        assert.equal(
          problem(res).detail,
          "this verb runs as another principal, outside the request's write scope",
        );
        assert.equal(res.headers.get(HDR), scopeOf("ws/1"));
        assert.equal(r.st.runs, runs, "nothing ran");
        assert.equal(await state(r, "ws/1"), before);
      });
      it("an anonymous scoped call is refused the same way", async () => {
        await reset(r);
        const runs = r.st.runs;
        const res = await call(r, "POST", "/act/ws/1:oset", { scope: scopeOf("ws/1"), sub: "-" });
        assert.equal(res.status, 403, res.text);
        assert.equal(
          problem(res).detail,
          "this verb runs as another principal, outside the request's write scope",
        );
        assert.equal(r.st.runs, runs, "nothing ran");
      });
      it("control: bob's unscoped call runs and writes what only alice may write", async () => {
        await reset(r);
        const runs = r.st.runs;
        const res = await call(r, "POST", "/act/ws/1:oset", { sub: "bob" });
        assert.equal(res.status, 200, res.text);
        assert.ok(r.st.runs > runs, "the verb ran (the intercept fired)");
        assert.match(await state(r, "ws/1"), /"n":\s*2/);
      });
      it("alice's scoped call of her own verb writes inside the scope and is forbidden outside it", async () => {
        await reset(r);
        const inside = await call(r, "POST", "/act/ws/1:oset", { scope: scopeOf("ws/1") });
        assert.equal(inside.status, 200, inside.text);
        assert.match(await state(r, "ws/1"), /"n":\s*2/);
        const before = await state(r, "ws/2");
        const outside = await call(r, "POST", "/act/a:oout", { scope: scopeOf("ws/1") });
        assert.ok(r.st.runs > 0);
        await assertScopeRefused(
          new Response(outside.text, { status: outside.status, headers: outside.headers }),
          scopeOf("ws/1"),
        );
        assert.equal(await state(r, "ws/2"), before);
      });
      if (driver === "pool") {
        it("a composed child of another owner under a scope is the parent's forbidden error, and the parent catches it", async () => {
          const runs = r.st.runs;
          const res = await call(r, "POST", "/act/a:oroot", { scope: scopeOf("ws/1") });
          assert.equal(r.st.runs, runs + 1, "only the parent reached the runner");
          assert.equal(res.status, 200, res.text);
          assert.match(res.text, /^ERR:.*forbidden|^ERR:.*write scope/s);
          assert.ok(!res.text.includes("child-ran"));
        });
        it("uncaught, it is the root's 403 with the fixed detail and the echo", async () => {
          const res = await call(r, "POST", "/act/a:oraw", { scope: scopeOf("ws/1") });
          assert.equal(res.status, 403, res.text);
          assert.equal(
            problem(res).detail,
            "this verb runs as another principal, outside the request's write scope",
          );
          assert.equal(res.headers.get(HDR), scopeOf("ws/1"));
        });
        it("control: without the scope the child runs", async () => {
          const res = await call(r, "POST", "/act/a:oraw");
          assert.equal(res.status, 200, res.text);
          assert.equal(res.text, "child-ran");
        });
      }
    });
  }

  if (a.varyOrigin) {
    describe(`write scope over ${a.name}: host middleware that sets Vary (P l.1843-1844)`, () => {
      it("keeps Restact-Write-Scope in the union with the host's Origin", async () => {
        const r = await rig(a, { varyOrigin: true });
        try {
          await reset(r);
          const res = await call(r, "GET", "/act/ws/1", { scope: scopeOf("ws/1") });
          assert.equal(res.status, 200, res.text);
          assert.ok(
            vary(res).includes("origin"),
            `the host's entry survives: ${res.headers.get("vary")}`,
          );
          assert.ok(
            vary(res).includes(HDR),
            `the scope entry joins it: ${res.headers.get("vary")}`,
          );
        } finally {
          await r.close();
        }
      });
    });
  }

  // The echoed field and its Vary entry are part of the stored result, so they count against maxResultBytes (#369).
  describe(`write scope over ${a.name}: the echo counts against maxResultBytes`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger();
      r = await rig(a, { ledger: rec.ledger, maxResultBytes: 2048 });
      await r.deploy("a:rand", Q, RAND);
    });
    after(() => r.close());

    // Sixteen members of about 160 bytes: an echo of some 2.7 KB, more than the cap by itself.
    const wide = scopeOf(...Array.from({ length: 16 }, (_, i) => `ws/${"p".repeat(150)}${i}`));

    it("an unscoped result under the cap is stored and replayed", async () => {
      const k = key();
      const first = await call(r, "POST", "/act/a:rand", { key: k });
      assert.equal(first.status, 200, first.text);
      const runs = r.st.runs;
      const again = await call(r, "POST", "/act/a:rand", { key: k });
      assert.equal(again.text, first.text, "a replay");
      assert.equal(r.st.runs, runs, "the verb did not run again");
    });

    it("the same result with a wide scope is answered whole, not stored, and its key is free again", async () => {
      const k = key();
      const accepts = rec.accepts.length;
      const first = await call(r, "POST", "/act/a:rand", { key: k, scope: wide });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.headers.get(HDR), wide, "the original echoed its scope");
      assert.ok(vary(first).includes(HDR), first.headers.get("vary") ?? "");
      assert.equal(rec.accepts.length, accepts, "nothing was stored");
      const runs = r.st.runs;
      const again = await call(r, "POST", "/act/a:rand", { key: k, scope: wide });
      assert.equal(again.status, 200, again.text);
      assert.notEqual(again.text, first.text, "a fresh run, not a replay");
      assert.equal(r.st.runs, runs + 1, "the key was released, so the verb ran again");
      assert.equal(again.headers.get(HDR), wide, "the fresh run echoes its own scope");
    });
  });

  describe(`write scope over ${a.name}: Idempotency-Key replays the original's scope (ADR 0035 section 6)`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger();
      r = await rig(a, { ledger: rec.ledger });
      await r.deploy("a:rand", Q, RAND);
    });
    after(() => r.close());

    const hasField = (res: { headers: [string, string][] }) =>
      res.headers.filter(([k]) => k.toLowerCase() === HDR).map(([, v]) => v);
    const lastRecord = () => {
      const acc = rec.accepts.at(-1)?.result;
      assert.ok(acc, "the ledger accepted a stored result");
      return acc;
    };

    it("a scoped original and an unscoped repeat: the repeat replays the field and Vary, and the verb ran once", async () => {
      const k = key();
      const s = scopeOf("ws/1");
      const first = await call(r, "POST", "/act/a:rand", { key: k, scope: s });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.headers.get(HDR), s, "the premise: the original echoed");
      const runs = r.st.runs;
      assert.ok(rec.claims.length >= 1, "the key was claimed (the intercept fired)");
      const again = await call(r, "POST", "/act/a:rand", { key: k });
      assert.equal(again.text, first.text, "a replay");
      assert.equal(again.headers.get(HDR), s);
      assert.ok(vary(again).includes(HDR), again.headers.get("vary") ?? "");
      assert.equal(r.st.runs, runs, "one run");
    });

    it("an unscoped original and a scoped repeat: the replay has no field and no Vary entry, and the verb ran once", async () => {
      const k = key();
      const first = await call(r, "POST", "/act/a:rand", { key: k });
      assert.equal(first.status, 200, first.text);
      const runs = r.st.runs;
      const again = await call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("ws/1") });
      assert.equal(again.text, first.text, "a replay, not a 422");
      assert.equal(again.headers.get(HDR), null, "the repeat's own field is never echoed");
      assert.ok(!vary(again).includes(HDR), again.headers.get("vary") ?? "");
      assert.equal(r.st.runs, runs);
    });

    it("a differently scoped repeat gets the original's field", async () => {
      const k = key();
      const first = await call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("ws/1") });
      const runs = r.st.runs;
      const again = await call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("zz/9") });
      assert.equal(again.text, first.text, "a replay");
      assert.equal(again.headers.get(HDR), scopeOf("ws/1"));
      assert.equal(r.st.runs, runs, "the repeat did not run the verb");
      assert.deepEqual(vary(again), vary(first), "the Vary entry is the original's");
      assert.ok(vary(again).includes(HDR), again.headers.get("vary") ?? "");
    });

    it("a malformed field with a key is 400, claims nothing, and a following valid keyed request runs", async () => {
      const k = key();
      const claims = rec.claims.length;
      const runs = r.st.runs;
      const bad = await call(r, "POST", "/act/a:rand", { key: k, scope: "ws/1" });
      assert.equal(bad.status, 400, bad.text);
      assert.equal(problem(bad).restact_code, "invalid-input");
      assert.equal(bad.headers.get(HDR), null);
      assert.equal(rec.claims.length, claims, "nothing was claimed");
      assert.equal(r.st.runs, runs, "nothing ran");
      const ok = await call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("ws/1") });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(r.st.runs, runs + 1, "the same key was free");
    });

    it("the stored record holds the field exactly when the original was scoped", async () => {
      const s = scopeOf("ws/1", "ws/2");
      const scopedKey = key();
      await call(r, "POST", "/act/a:rand", { key: scopedKey, scope: s });
      const held = lastRecord();
      assert.deepEqual(hasField(held), [s], "the field as the client saw it");
      assert.ok(
        held.headers.some(([k, v]) => k.toLowerCase() === "vary" && v.toLowerCase().includes(HDR)),
        "and the Vary entry",
      );
      const accepted = rec.accepts.length;
      await call(r, "POST", "/act/a:rand", { key: key() });
      assert.equal(
        rec.accepts.length,
        accepted + 1,
        "the control: an unscoped original stores too",
      );
      const bare = lastRecord();
      assert.deepEqual(hasField(bare), [], "no field");
      assert.ok(
        !bare.headers.some(([k, v]) => k.toLowerCase() === "vary" && v.toLowerCase().includes(HDR)),
        "no Vary entry",
      );
    });

    it("a 409 to a scoped repeat while the first runs carries the repeat's scope", async () => {
      const k = key();
      const open = r.hold();
      const before = r.st.runs;
      const first = call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("ws/1") });
      try {
        await r.entered(before + 1);
        const dup = await call(r, "POST", "/act/a:rand", { key: k, scope: scopeOf("zz/9") });
        assert.equal(dup.status, 409, dup.text);
        assert.equal(dup.headers.get(HDR), scopeOf("zz/9"), "a new answer to the current request");
      } finally {
        open();
        await first;
      }
    });

    it("a 422 to a scoped repeat with a different body carries the repeat's scope (echo l.1839-1842, Vary l.1843-1844)", async () => {
      const k = key();
      const first = await call(r, "POST", "/act/a:rand", { key: k, body: "one" });
      assert.equal(first.status, 200, first.text);
      const bad = await call(r, "POST", "/act/a:rand", {
        key: k,
        body: "two",
        scope: scopeOf("zz/9"),
      });
      assert.equal(bad.status, 422, bad.text);
      assert.equal(bad.headers.get(HDR), scopeOf("zz/9"));
      assert.ok(vary(bad).includes(HDR), bad.headers.get("vary") ?? "");
    });
  });

  describe(`write scope over ${a.name}: a 503 from the claim carries the request's scope (echo l.1839-1842, Vary l.1843-1844)`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger({
        claim: () => {
          throw new Error("the ledger is down");
        },
      });
      r = await rig(a, { ledger: rec.ledger });
      await r.deploy("a:rand", Q, RAND);
    });
    after(() => r.close());

    it("the unavailable answer echoes the scope and varies on it", async () => {
      const runs = r.st.runs;
      const res = await call(r, "POST", "/act/a:rand", { key: key(), scope: scopeOf("ws/1") });
      assert.ok(rec.claims.length >= 1, "the claim was attempted (the intercept fired)");
      assert.equal(res.status, 503, res.text);
      assert.equal(res.headers.get(HDR), scopeOf("ws/1"));
      assert.ok(vary(res).includes(HDR), res.headers.get("vary") ?? "");
      assert.equal(r.st.runs, runs, "nothing ran");
    });
  });
}
