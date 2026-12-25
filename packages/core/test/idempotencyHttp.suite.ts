// ADR 0029 slice L3: Idempotency-Key over HTTP, shared by the Hono and Express adapters so the core's behaviour is
// asserted through both. Real js_runner.wasm (in process and on the Node pool); a ledger that records or misbehaves
// where HTTP cannot show the behaviour.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, before, describe, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type {
  Core,
  CoreOptions,
  LedgerAnswer,
  LedgerClaim,
  Principal,
  PrincipalProvider,
  RequestLedger,
} from "../src/index.ts";
import { createCore, memoryLedger, memoryStore } from "../src/index.ts";
import { MAX_INPUT } from "../src/invoke.ts";
import { NOTHING_RAN } from "../src/texts.ts";
import { MAX_WALL_MS } from "../src/verbRecord.ts";
import { ensureAnchor } from "./helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";

export const BASE = "/restact";
type Served = { origin: string; port: number; close(): Promise<void> };
export type Adapter = { name: string; serve(core: Core): Promise<Served> };

const person = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
// x-sub picks the caller: absent is alice, "anon" the anonymous principal.
const provider: PrincipalProvider = {
  configured: true,
  identityFields: ["authorization"],
  challenge: 'Bearer realm="restact"',
  authenticate: (req: Request) => {
    const s = req.headers.get("x-sub");
    return Promise.resolve({ principal: person(s === "anon" ? null : (s ?? "alice")) });
  },
};

// `idem` is unknown so a test can pass a malformed option; the cast is the one place that lets it through.
const withIdem = (o: object, idem: unknown): CoreOptions =>
  ({ ...o, ...(idem === undefined ? {} : { idempotency: idem }) }) as CoreOptions;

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
  // The latch opens itself after `ms`, so a server that never answers 409 fails the test instead of hanging it. Generous:
  // a passing run opens it by hand, and a loaded machine must not open it before the duplicate has been sent.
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

const SRC = {
  rand: 'function invoke(i) { return "r" + Math.random(); }',
  fn: 'function invoke(i) { return "f" + Math.random(); }',
  http: 'function handle(i) { return { status: 201, headers: { Location: "/pets/1" }, body: "made" + Math.random() }; }',
  http404: 'function handle(i) { return { status: 404, body: "no" + Math.random() }; }',
  err: 'function invoke(i) { throw new Error("boom"); }',
  trap: 'function invoke(i) { try { request.method(); } catch (e) { return "caught"; } return "ran"; }',
  heap: "function invoke(i) { var a = []; for (var k = 0; k < 8; k++) a.push(new Uint8Array(1 << 20)); return String(a.length); }",
  loop: "function invoke(i) { while (true) {} }",
  markedLoop: `function invoke(i) { try { obj.getAt("/mark", "n"); } catch (e) {} while (true) {} }`,
  big: 'function invoke(i) { return "x".repeat(200) + Math.random(); }',
  outer:
    "function invoke(i) { compose('a:inner', ''); compose('a:inner', ''); return compose('a:inner', ''); }",
};
const Q = "kind=action&produces=text/plain";
// The same for a verb that callers other than alice, who deploys it, may run.
const OPEN = `${Q}&exec=public`;
// The longest wall limit, for a verb whose own answer is asserted on the pool: a worker's start on a loaded machine can
// take more than the default 2 s.
const PATIENT = `${Q}&wall_ms=${MAX_WALL_MS}`;

// The request deadline driven by hand: the core's own timer for DEADLINE_MS is recorded and fired by `expire`. Every
// other request in the test, its setup deploys included, has a deadline no machine load reaches.
const DEADLINE_MS = 600_011;
function handDeadline() {
  const real = globalThis.setTimeout;
  let latest: (() => void) | undefined;
  const m = mock.method(globalThis, "setTimeout", ((
    fn: () => void,
    ms?: number,
    ...a: unknown[]
  ) => {
    const t = real(fn, ms, ...a);
    if (ms === DEADLINE_MS) {
      latest = fn;
      // A request the core never answers must not keep the process alive for ten minutes.
      (t as unknown as { unref(): void }).unref();
    }
    return t;
  }) as typeof setTimeout);
  return {
    expire: () => {
      assert.ok(latest, "a request deadline is running");
      latest();
    },
    restore: () => m.mock.restore(),
  };
}

type Rig = Awaited<ReturnType<typeof rig>>;
async function rig(
  a: Adapter,
  driver: "runner" | "pool",
  o: {
    ledger?: unknown;
    idem?: Record<string, unknown>;
    requestTimeoutMs?: number;
    mcp?: boolean;
  } = {},
) {
  const inner =
    driver === "pool" ? ((await makePool()) as object) : ((await makeRunner()) as object);
  const c = counting(inner);
  const m = memoryStore();
  const idem = o.ledger === undefined ? o.idem : { ledger: o.ledger, ...o.idem };
  const core = createCore(
    withIdem(
      {
        basePath: BASE,
        runner: c.runner,
        ...(driver === "runner" ? { trustedVerbs: true } : {}),
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: provider,
        httpVerbs: {},
        ...(o.mcp ? { mcp: true } : {}),
        ...(o.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: o.requestTimeoutMs }),
      },
      idem,
    ),
  );
  const srv = await a.serve(core);
  const send = (path: string, init?: RequestInit) => fetch(`${srv.origin}${BASE}${path}`, init);
  const deploy = async (route: string, query: string, src: string) => {
    await ensureAnchor(send, route);
    const res = await send(`/act/modules?verb=${encodeURIComponent(route)}&${query}`, {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: src,
    });
    // 200 when the route already holds a verb (a replacement).
    assert.ok(
      res.status === 201 || res.status === 200,
      `deploying ${route}: ${res.status} ${await res.text()}`,
    );
  };
  return {
    ...c,
    core,
    objects: m.objects,
    srv,
    send,
    deploy,
    close: async () => {
      await srv.close();
      await (inner as { close(): Promise<void> }).close();
    },
  };
}

let n = 0;
const key = () => `k${++n}-${crypto.randomUUID()}`;
type Got = { status: number; headers: Headers; text: string };
const answer = async (res: Response): Promise<Got> => ({
  status: res.status,
  headers: res.headers,
  text: await res.text(),
});
type Call = { key?: string | null; sub?: string; body?: string; ct?: string; method?: string };
const call = async (r: Rig, route: string, c: Call = {}): Promise<Got> => {
  const headers: Record<string, string> = { "content-type": c.ct ?? "text/plain" };
  if (c.key !== undefined && c.key !== null) headers["idempotency-key"] = c.key;
  if (c.sub) headers["x-sub"] = c.sub;
  const method = c.method ?? "POST";
  return answer(
    await r.send(`/act/${route}`, {
      method,
      headers,
      body: method === "POST" ? (c.body ?? "x") : null,
    }),
  );
};
const problem = (g: Got) =>
  JSON.parse(g.text) as { restact_code?: string; detail?: string; restact_verb?: string };
// A raw socket, so a header value reaches the core as written (fetch refuses to send some of these).
function rawPost(port: number, route: string, fields: string[]): Promise<Got> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        [
          `POST ${BASE}/act/${route} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Content-Type: text/plain",
          "Content-Length: 0",
          ...fields,
          "Connection: close",
        ].join("\r\n") + "\r\n\r\n",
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
      const body = rest.join("\r\n\r\n");
      // The body may be chunked; the JSON object is what matters.
      const json = body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1);
      resolve({ status, headers: new Headers(), text: json || body });
    });
  });
}

const SKIP = new Set(["date", "connection", "keep-alive", "transfer-encoding", "content-length"]);
const fields = (g: Got) =>
  [...g.headers].filter(([k]) => !SKIP.has(k)).map(([k, v]) => `${k}: ${v}`);

export function idempotencySuite(a: Adapter) {
  describe(`Idempotency-Key over ${a.name}: replay, conflict and mismatch`, () => {
    let r: Rig;
    before(async () => {
      r = await rig(a, "runner", { ledger: memoryLedger() });
      await r.deploy("a:rand", OPEN, SRC.rand);
      await r.deploy("a:made", `${Q}&http=true`, SRC.http);
      await r.deploy("a:slow", Q, SRC.rand);
    });
    after(() => r.close());

    it("a repeat replays a plain action's status, content type and body without running the verb", async () => {
      const k = key();
      const first = await call(r, "a:rand", { key: k });
      assert.equal(first.status, 200, first.text);
      const runs = r.st.runs;
      assert.ok(runs >= 1, "the runner was reached (the intercept fired)");
      const again = await call(r, "a:rand", { key: k });
      assert.equal(again.status, 200);
      assert.equal(again.text, first.text, "the stored body, not a fresh run's");
      assert.equal(again.headers.get("content-type"), first.headers.get("content-type"));
      assert.equal(again.headers.get("content-type"), "text/plain");
      assert.equal(r.st.runs, runs, "the verb did not run again");
    });

    it("a repeat replays an HTTP verb's status, header fields and body without running the verb", async () => {
      const k = key();
      const first = await call(r, "a:made", { key: k });
      assert.equal(first.status, 201, first.text);
      assert.equal(first.headers.get("location"), "/pets/1", "the premise: the verb set a field");
      const runs = r.st.runs;
      const again = await call(r, "a:made", { key: k });
      assert.equal(again.status, 201);
      assert.equal(again.headers.get("location"), "/pets/1");
      assert.equal(again.headers.get("content-type"), first.headers.get("content-type"));
      assert.equal(again.text, first.text);
      assert.equal(r.st.runs, runs, "the verb did not run again");
    });

    it("a replay carries no field of its own, and no Set-Cookie", async () => {
      const k = key();
      const first = await call(r, "a:rand", { key: k });
      const again = await call(r, "a:rand", { key: k });
      assert.equal(again.text, first.text, "the premise: this is a replay");
      assert.equal(again.headers.get("set-cookie"), null);
      assert.equal(again.headers.get("restact-webhook-replay"), null);
      // Every field the core builds for the first answer is on the replay (the request-scoped ones aside).
      for (const f of ["content-type", "cache-control"]) {
        assert.equal(again.headers.get(f), first.headers.get(f), f);
      }
      assert.ok(fields(again).length > 0);
    });

    it("a repeat while the first still runs is 409 request-in-flight at once, and the first is unaffected", async () => {
      const k = key();
      const open = r.hold();
      const before = r.st.runs;
      const first = call(r, "a:slow", { key: k });
      await r.entered(before + 1);
      const dup = await call(r, "a:slow", { key: k });
      assert.equal(dup.status, 409, dup.text);
      assert.equal(problem(dup).restact_code, "request-in-flight");
      assert.equal(dup.headers.get("retry-after"), "1");
      assert.equal((JSON.parse(dup.text) as { title?: string }).title, "Request in flight");
      assert.equal(problem(dup).detail, "a request with this Idempotency-Key is still in flight");
      assert.equal(r.st.runs, before + 1, "the duplicate did not run");
      open();
      const done = await first;
      assert.equal(done.status, 200, done.text);
      const replay = await call(r, "a:slow", { key: k });
      assert.equal(replay.text, done.text, "once finished, the repeat replays");
    });

    it("a changed body is 422 invalid-input and does not run the verb", async () => {
      const k = key();
      await call(r, "a:rand", { key: k, body: "x" });
      const runs = r.st.runs;
      const res = await call(r, "a:rand", { key: k, body: "y" });
      assert.equal(res.status, 422, res.text);
      assert.equal(problem(res).restact_code, "invalid-input");
      assert.equal(problem(res).detail, "this Idempotency-Key was used with a different request");
      assert.equal(r.st.runs, runs);
    });

    it("a changed Content-Type is 422 invalid-input and does not run the verb", async () => {
      const k = key();
      await call(r, "a:rand", { key: k, ct: "text/plain" });
      const runs = r.st.runs;
      const res = await call(r, "a:rand", { key: k, ct: "text/plain; charset=utf-8" });
      assert.equal(res.status, 422, res.text);
      assert.equal(problem(res).restact_code, "invalid-input");
      assert.equal(problem(res).detail, "this Idempotency-Key was used with a different request");
      assert.equal(r.st.runs, runs);
    });

    it("the same key from two subjects is two requests, each replayed to its own caller", async () => {
      const k = key();
      const alice = await call(r, "a:rand", { key: k, sub: "alice" });
      const bob = await call(r, "a:rand", { key: k, sub: "bob" });
      assert.equal(alice.status, 200);
      assert.equal(bob.status, 200);
      assert.notEqual(bob.text, alice.text, "bob did not get alice's result");
      const runs = r.st.runs;
      assert.equal((await call(r, "a:rand", { key: k, sub: "alice" })).text, alice.text);
      assert.equal((await call(r, "a:rand", { key: k, sub: "bob" })).text, bob.text);
      assert.equal(r.st.runs, runs);
    });

    it("the same key on two object paths that inherit one verb is two requests", async () => {
      await r.deploy("conf/{id}:item", Q, SRC.rand);
      // Strict binding: a pattern verb answers at objects that exist.
      for (const id of [1, 2]) {
        const put = await r.send(`/act/conf/${id}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert.ok(put.status < 300, `creating /conf/${id}: ${put.status}`);
      }
      const k = key();
      const one = await call(r, "conf/1:item", { key: k });
      const two = await call(r, "conf/2:item", { key: k });
      assert.equal(one.status, 200, one.text);
      assert.equal(two.status, 200, two.text);
      assert.notEqual(two.text, one.text, "the second path ran its own request");
      const runs = r.st.runs;
      assert.equal((await call(r, "conf/1:item", { key: k })).text, one.text);
      assert.equal((await call(r, "conf/2:item", { key: k })).text, two.text);
      assert.equal(r.st.runs, runs);
    });

    it('"abc" and ""abc"" are two keys', async () => {
      const bare = `q${key()}`;
      const quoted = `"${bare}"`;
      const one = await call(r, "a:rand", { key: bare });
      const two = await call(r, "a:rand", { key: quoted });
      assert.notEqual(two.text, one.text, "the quoted form ran as its own request");
      assert.equal(two.status, 200, two.text);
      const runs = r.st.runs;
      assert.equal((await call(r, "a:rand", { key: bare })).text, one.text);
      assert.equal((await call(r, "a:rand", { key: quoted })).text, two.text);
      assert.equal(r.st.runs, runs);
    });
  });

  describe(`Idempotency-Key over ${a.name}: a malformed key`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger();
      r = await rig(a, "runner", { ledger: rec.ledger });
      await r.deploy("a:rand", Q, SRC.rand);
    });
    after(() => r.close());

    const MSG = "Idempotency-Key must be 1 to 256 visible ASCII characters";
    const refused = async (g: Got, why: string) => {
      assert.equal(g.status, 400, `${why}: ${g.text}`);
      assert.equal(problem(g).restact_code, "invalid-input", why);
      assert.equal(problem(g).detail, MSG, why);
    };

    it("an empty value is 400 invalid-input, before the verb runs", async () => {
      const runs = r.st.runs;
      await refused(await rawPost(r.srv.port, "a:rand", ["Idempotency-Key:"]), "empty");
      assert.equal(r.st.runs, runs);
    });
    it("257 bytes is 400; 256 bytes is accepted", async () => {
      await refused(await call(r, "a:rand", { key: "k".repeat(257) }), "257 bytes");
      const ok = await call(r, "a:rand", { key: "k".repeat(256) });
      assert.equal(ok.status, 200, ok.text);
    });
    it("a tab inside the value is 400", async () => {
      await refused(await rawPost(r.srv.port, "a:rand", ["Idempotency-Key: a\tb"]), "tab");
    });
    it("a non-ASCII byte is 400", async () => {
      await refused(await rawPost(r.srv.port, "a:rand", ["Idempotency-Key: caf\xe9"]), "non-ASCII");
    });
    it("a value holding a comma and a space is 400 (field lines combined by a Fetch runtime)", async () => {
      await refused(await call(r, "a:rand", { key: "a, b" }), "one line");
      await refused(
        await rawPost(r.srv.port, "a:rand", ["Idempotency-Key: a", "Idempotency-Key: b"]),
        "two lines",
      );
    });
    it("a refused key claims nothing and stores nothing", async () => {
      const before = rec.claims.length;
      await call(r, "a:rand", { key: "k".repeat(300) });
      assert.equal(rec.claims.length, before, "no claim for a malformed key");
      const ctl = await call(r, "a:rand", { key: key() });
      assert.equal(ctl.status, 200);
      assert.equal(rec.claims.length, before + 1, "the control: a valid key does claim");
    });
  });

  describe(`Idempotency-Key over ${a.name}: where the key is ignored`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger();
      r = await rig(a, "runner", { ledger: rec.ledger, mcp: true });
      await r.deploy("a:rand", OPEN, SRC.rand);
      await r.deploy("a:fn", "kind=function&produces=text/plain", SRC.fn);
    });
    after(() => r.close());

    // Each case first proves a keyed action POST claims, so a ledger that is never consulted fails it loudly.
    const armed = async () => {
      const before = rec.claims.length;
      const ctl = await call(r, "a:rand", { key: key() });
      assert.equal(ctl.status, 200, ctl.text);
      assert.equal(rec.claims.length, before + 1, "the control: a keyed action POST claims");
      return rec.claims.length;
    };
    // A malformed key is the sharpest probe: if anything read it, the answer would be 400.
    const BAD = "k".repeat(300);

    it("the anonymous principal: the verb runs every time, with no error", async () => {
      const claims = await armed();
      const k = key();
      const one = await call(r, "a:rand", { key: k, sub: "anon" });
      const two = await call(r, "a:rand", { key: k, sub: "anon" });
      const bad = await call(r, "a:rand", { key: BAD, sub: "anon" });
      for (const g of [one, two, bad]) assert.equal(g.status, 200, g.text);
      assert.notEqual(two.text, one.text, "a shared identity must not replay");
      assert.equal(rec.claims.length, claims);
    });

    for (const method of ["GET", "HEAD"]) {
      it(`${method}: every run is fresh and nothing is claimed`, async () => {
        const claims = await armed();
        const runs = r.st.runs;
        const k = key();
        const one = await call(r, "a:fn", { key: k, method });
        const two = await call(r, "a:fn", { key: BAD, method });
        assert.ok(one.status < 400 && two.status < 400, `${one.status} ${two.status}`);
        assert.equal(r.st.runs, runs + 2, "the verb ran both times");
        assert.equal(rec.claims.length, claims);
      });
    }

    it("deploy: two different sources under one key both succeed", async () => {
      const claims = await armed();
      const put = (src: string, k: string) =>
        r.send(`/act/modules?verb=a:dep&${Q}`, {
          method: "POST",
          headers: { "content-type": "text/javascript", "idempotency-key": k },
          body: src,
        });
      await ensureAnchor(r.send, "a:dep");
      const k = key();
      const one = await put(SRC.rand, k);
      const two = await put(SRC.fn, k);
      const bad = await put(SRC.rand, BAD);
      for (const g of [one, two, bad]) assert.ok(g.status < 300, String(g.status));
      assert.equal(rec.claims.length, claims);
    });

    it("a verb property write is not claimed", async () => {
      const claims = await armed();
      const k = key();
      for (const kk of [k, k, BAD]) {
        const res = await r.send("/act/a:rand/policy", {
          method: "PUT",
          headers: { "content-type": "application/json", "idempotency-key": kk },
          body: JSON.stringify({ execute: "public" }),
        });
        assert.ok(res.status < 300, `${res.status}: ${await res.text()}`);
      }
      assert.equal(rec.claims.length, claims);
    });

    it("the data plane: two different writes under one key both succeed", async () => {
      const claims = await armed();
      const k = key();
      for (const [kk, body] of [
        [k, "{}"],
        [k, '{"a":1}'],
        [BAD, '{"a":2}'],
      ] as const) {
        const res = await r.send("/act/idem-obj", {
          method: "PUT",
          headers: { "content-type": "application/json", "idempotency-key": kk },
          body,
        });
        assert.ok(res.status < 300, `${res.status}: ${await res.text()}`);
      }
      assert.equal(rec.claims.length, claims);
    });

    it("/mcp: a keyed tools/call runs each time and nothing is claimed", async () => {
      const claims = await armed();
      const runs = r.st.runs;
      for (const kk of [key(), BAD]) {
        const res = await r.send("/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": kk },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "a:rand", input: {} } },
          }),
        });
        assert.equal(res.status, 200);
        const out = (await res.json()) as { result?: { isError?: boolean } };
        assert.notEqual(out.result?.isError, true, JSON.stringify(out));
      }
      assert.equal(r.st.runs, runs + 2);
      assert.equal(rec.claims.length, claims);
    });

    it("core.invoke has no request header: nothing is claimed", async () => {
      const claims = await armed();
      const runs = r.st.runs;
      for (let i = 0; i < 2; i++) {
        const res = await r.core.invoke("a:rand", new Uint8Array(), { principal: person("alice") });
        assert.ok(res.ok, JSON.stringify(res));
      }
      assert.equal(r.st.runs, runs + 2);
      assert.equal(rec.claims.length, claims);
    });

    // Composition needs a preempting runner (the pool); the in-process one has none.
    it("a composed call is not claimed: one keyed request with three composed calls is one claim", async () => {
      const claims = await armed();
      const own = recordingLedger();
      const p = await rig(a, "pool", { ledger: own.ledger });
      try {
        await p.deploy("a:inner", PATIENT, SRC.rand);
        await p.deploy("a:outer", `${PATIENT}&calls=${encodeURIComponent("a:inner")}`, SRC.outer);
        const res = await call(p, "a:outer", { key: key() });
        assert.equal(res.status, 200, res.text);
        assert.ok(p.st.runs >= 4, `the root and three composed calls ran: ${p.st.runs}`);
        assert.equal(own.claims.length, 1, "the root, and no child");
      } finally {
        await p.close();
      }
      assert.equal(rec.claims.length, claims);
    });
  });

  for (const driver of ["runner", "pool"] as const) {
    describe(`Idempotency-Key over ${a.name}: an outcome that is not a committed success releases the claim, ${driver}`, () => {
      let r: Rig;
      let rec: ReturnType<typeof recordingLedger>;
      before(async () => {
        rec = recordingLedger();
        r = await rig(a, driver, { ledger: rec.ledger });
        await r.deploy("a:rand", PATIENT, SRC.rand);
        await r.deploy("a:err", PATIENT, SRC.err);
        await r.deploy("a:h404", `${PATIENT}&http=true`, SRC.http404);
        await r.deploy("a:trap", PATIENT, SRC.trap);
        await r.deploy("a:heap", `${PATIENT}&mem_mb=2`, SRC.heap);
      });
      after(() => r.close());

      // The repeat of a released key runs the verb again, as it would without a key (the verb's own idempotency covers a partial commit).
      const reruns = async (route: string, expectStatus?: (s: number) => boolean) => {
        const k = key();
        const runs = r.st.runs;
        const first = await call(r, route, { key: k });
        assert.ok(
          first.status >= 400,
          `the premise: ${route} fails: ${first.status} ${first.text}`,
        );
        if (expectStatus) assert.ok(expectStatus(first.status), String(first.status));
        const claimed = rec.claims.some((c) => c.owner === "alice");
        assert.ok(claimed, "the key was claimed (the intercept fired)");
        const again = await call(r, route, { key: k });
        assert.notEqual(again.status, 409, "the claim was released, not left in flight");
        assert.equal(again.status, first.status);
        assert.equal(r.st.runs, runs + 2, "the verb ran again");
      };

      it("the verb's own error", () => reruns("a:err"));
      it("an HTTP verb's status of 400 or more", () => reruns("a:h404", (s) => s === 404));
      it("a trap", () => reruns("a:trap", (s) => s === 500));
      it("a memory limit, and the host answers the next request", async () => {
        await reruns("a:heap", (s) => s === 507);
        const next = await call(r, "a:rand", { key: key() });
        assert.equal(next.status, 200, "the host stayed responsive");
      });
      if (driver === "pool") {
        // The in-process runner cannot preempt a loop (ADR 0019), so only the pool carries this case.
        it("a 504 (a loop past its wall limit), and the host answers the next request", async () => {
          await r.deploy("a:loop", `${Q}&wall_ms=300`, SRC.loop);
          await reruns("a:loop", (s) => s === 504);
          const next = await call(r, "a:rand", { key: key() });
          assert.equal(next.status, 200, "the host stayed responsive");
        });
      }
    });
  }

  describe(`Idempotency-Key over ${a.name}: authority is checked again on a repeat`, () => {
    let r: Rig;
    let rec: ReturnType<typeof recordingLedger>;
    before(async () => {
      rec = recordingLedger();
      r = await rig(a, "runner", { ledger: rec.ledger });
    });
    after(() => r.close());

    it("a caller whose execute grant was revoked gets the refusal, never the stored result", async () => {
      await r.deploy("a:rev", OPEN, SRC.rand);
      const k = key();
      const first = await call(r, "a:rev", { key: k, sub: "bob" });
      assert.equal(first.status, 200, first.text);
      assert.equal(rec.claims.length, 1, "the first request was claimed (the intercept fired)");
      const put = await r.send("/act/a:rev/policy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ execute: "owner" }),
      });
      assert.ok(put.status < 300, `revoking: ${put.status}`);
      const fresh = await call(r, "a:rev", { sub: "bob" });
      assert.ok(fresh.status >= 400, "the premise: bob is refused without a key");
      const runs = r.st.runs;
      const again = await call(r, "a:rev", { key: k, sub: "bob" });
      assert.equal(again.status, fresh.status, again.text);
      assert.ok(!again.text.includes(first.text), "the stored result is not served");
      assert.equal(r.st.runs, runs);
    });

    it("a verb removed since the first request is 404", async () => {
      await r.deploy("a:gone", OPEN, SRC.rand);
      const k = key();
      assert.equal((await call(r, "a:gone", { key: k, sub: "bob" })).status, 200);
      const claimed = rec.claims.length;
      assert.ok(claimed >= 1, "the first request was claimed (the intercept fired)");
      const del = await r.send("/act/a:gone/code", { method: "DELETE" });
      assert.ok(del.status < 300, `removing: ${del.status}`);
      const again = await call(r, "a:gone", { key: k, sub: "bob" });
      assert.equal(again.status, 404, again.text);
      assert.equal(rec.claims.length, claimed, "the refusal came before any claim");
    });

    it("a verb replaced since the first request still answers with the stored result", async () => {
      await r.deploy("a:swap", Q, SRC.rand);
      const k = key();
      const first = await call(r, "a:swap", { key: k });
      await r.deploy("a:swap", Q, SRC.fn);
      const again = await call(r, "a:swap", { key: k });
      assert.equal(again.text, first.text);
    });
  });

  describe(`Idempotency-Key over ${a.name}: the ledger's answers`, () => {
    const TEXT = (g: Got) => {
      assert.equal(g.status, 503, g.text);
      assert.equal(problem(g).restact_code, "unavailable");
      assert.ok(String(problem(g).detail).includes(NOTHING_RAN), g.text);
      assert.equal(g.headers.get("retry-after"), "1", "a client told to retry is told when");
    };

    for (const [name, claim] of [
      ["full", () => ({ state: "full" as const })],
      [
        "a claim that throws",
        () => {
          throw new Error("secret-ledger-internals");
        },
      ],
      ["a claim that rejects", () => Promise.reject(new Error("secret-ledger-internals"))],
      ["an unknown answer", () => ({ state: "secret-ledger-internals" }) as never],
      // A done entry without a stored result is a store fault: 503, and the verb does not run.
      ["done with no stored result", () => ({ state: "done" as const })],
    ] as const) {
      it(`${name}: 503 unavailable with the "nothing ran" text, and the verb does not run`, async () => {
        const rec = recordingLedger({ claim });
        const r = await rig(a, "runner", { ledger: rec.ledger });
        try {
          await r.deploy("a:rand", Q, SRC.rand);
          const runs = r.st.runs;
          const g = await call(r, "a:rand", { key: key() });
          assert.equal(rec.claims.length, 1, "the ledger was asked (the intercept fired)");
          TEXT(g);
          assert.ok(
            !g.text.includes("secret-ledger-internals"),
            "no ledger text reaches the client",
          );
          assert.equal(r.st.runs, runs, "the verb did not run");
        } finally {
          await r.close();
        }
      });
    }

    it("a committed result larger than maxResultBytes: the first response is whole, and a repeat runs the verb again", async () => {
      const rec = recordingLedger();
      const r = await rig(a, "runner", { ledger: rec.ledger, idem: { maxResultBytes: 64 } });
      try {
        await r.deploy("a:big", Q, SRC.big);
        const k = key();
        const first = await call(r, "a:big", { key: k });
        assert.equal(first.status, 200, first.text);
        assert.ok(first.text.length > 200, "the first response is unaffected");
        assert.equal(rec.claims.length, 1, "the key was claimed (the intercept fired)");
        const runs = r.st.runs;
        const again = await call(r, "a:big", { key: k });
        assert.equal(again.status, 200, again.text);
        assert.equal(r.st.runs, runs + 1, "nothing was stored, so the verb ran again");
        assert.notEqual(again.text, first.text);
      } finally {
        await r.close();
      }
    });

    // 1000 quoted pairs: 2000 characters of header value, 4000 bytes as the JSON a store keeps (#369). The raw count
    // fits under 3000 and the JSON count does not; 6000 holds either, so the refusal comes from the size.
    for (const [most, stored] of [
      [3000, false],
      [6000, true],
    ] as const) {
      it(`headers count at their JSON size: an escaped content type under maxResultBytes ${most} is ${stored ? "" : "not "}stored`, async () => {
        const r = await rig(a, "runner", {
          ledger: memoryLedger(),
          idem: { maxResultBytes: most },
        });
        try {
          await r.deploy(
            "a:esc",
            `${Q}&http=true`,
            String.raw`function handle(i) { return { status: 200, headers: { "Content-Type": 'text/plain; a="' + '\\"'.repeat(1000) + '"' }, body: "e" + Math.random() }; }`,
          );
          const k = key();
          const first = await call(r, "a:esc", { key: k });
          assert.equal(first.status, 200, first.text);
          assert.equal(
            first.headers.get("content-type")?.length,
            2016,
            "the escaped content type was sent",
          );
          const runs = r.st.runs;
          const again = await call(r, "a:esc", { key: k });
          assert.equal(again.status, 200, again.text);
          assert.equal(
            r.st.runs,
            stored ? runs : runs + 1,
            stored ? "the stored result replayed" : "the verb ran again",
          );
        } finally {
          await r.close();
        }
      });
    }

    // The request deadline expires during the run (a pool loop with a wall limit past it), so the request's signal is
    // aborted by the time the claim is settled; a release that borrowed that signal would be dead on arrival.
    it("release is not bound by the request's signal: a request whose deadline passed mid-run still gives the claim back", async () => {
      const rec = recordingLedger();
      const deadline = handDeadline();
      const r = await rig(a, "pool", { ledger: rec.ledger, requestTimeoutMs: DEADLINE_MS });
      // Only the verb reads /mark, as its first statement, so the read shows a worker is running the script. The
      // deadline passes then.
      let marked = () => {};
      const read = r.objects.getObject.bind(r.objects);
      mock.method(r.objects, "getObject", (...x: Parameters<typeof read>) => {
        if (x[0] === "/mark") marked();
        return read(...x);
      });
      const spin = async (k: string) => {
        const running = new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("the verb never read /mark")), 30_000);
          marked = () => {
            clearTimeout(t);
            resolve();
          };
        });
        const res = call(r, "a:spin", { key: k });
        await running;
        deadline.expire();
        return res;
      };
      try {
        await r.deploy("a:spin", PATIENT, SRC.markedLoop);
        const k = key();
        const runs = r.st.runs;
        const first = await spin(k);
        assert.equal(first.status, 504, first.text);
        assert.equal(problem(first).restact_verb, ":spin");
        assert.equal(
          r.st.runs,
          runs + 1,
          "the verb ran and the deadline ended it (the intercept fired)",
        );
        assert.equal(rec.claims.length, 1);
        const rel = rec.releases[0];
        assert.ok(rel, "the claim was released");
        assert.equal(rel.holder, rec.claims[0]?.holder);
        assert.equal(rel.hadSignal, true, "the write carries a bound of its own");
        assert.equal(rel.aborted, false, "the write ran under a signal that was already aborted");
        const again = await spin(k);
        assert.notEqual(again.status, 409, "the claim did not stay in flight");
        assert.equal(again.status, 504);
        assert.equal(r.st.runs, runs + 2, "the repeat ran");
      } finally {
        deadline.restore();
        await r.close();
      }
    });
  });

  describe(`Idempotency-Key over ${a.name}: a claim that landed in the store but did not answer well`, () => {
    // The store commits the claim and then the answer goes wrong; only the core knows the holder, so only the core can
    // give it back. Left alone the key reads in-flight (409) for the whole lease.
    const landed = async (
      how: (late: Promise<void>) => (c: LedgerClaim, inner: RequestLedger) => Promise<LedgerAnswer>,
      expect: { status: number; text?: boolean },
      o: { expires?: boolean } = {},
    ) => {
      let calls = 0;
      let wake!: () => void;
      const late = new Promise<void>((res) => {
        wake = res;
      });
      const mk = how(late);
      // Only the first claim misbehaves; the repeat meets a plain ledger.
      const rec = recordingLedger({
        claim: (c, inner) => (++calls === 1 ? mk(c, inner) : inner.claim(c)),
      });
      const deadline = handDeadline();
      const r = await rig(a, "runner", { ledger: rec.ledger, requestTimeoutMs: DEADLINE_MS });
      try {
        await r.deploy("a:rand", Q, SRC.rand);
        const runs = r.st.runs;
        const k = key();
        const answered = call(r, "a:rand", { key: k });
        if (o.expires) {
          await rec.until(() => rec.claims.length === 1, 10_000, "claim");
          deadline.expire();
        }
        const first = await answered;
        wake();
        assert.equal(rec.claims.length, 1, "the ledger was asked (the intercept fired)");
        assert.equal(first.status, expect.status, first.text);
        if (expect.text) {
          assert.ok(String(problem(first).detail).includes(NOTHING_RAN), first.text);
          assert.equal(first.headers.get("retry-after"), "1");
        }
        assert.equal(r.st.runs, runs, "the verb did not run");
        const c = rec.claims[0];
        assert.ok(c);
        assert.equal(rec.releases.length, 1, "the claim was released");
        assert.equal(rec.releases[0]?.scope, c.scope);
        assert.equal(rec.releases[0]?.holder, c.holder, "with the holder the core generated");
        const again = await call(r, "a:rand", { key: k });
        assert.notEqual(again.status, 409, "the claim was released, not left in flight");
        assert.equal(again.status, 200, again.text);
        assert.equal(r.st.runs, runs + 1, "the repeat ran");
      } finally {
        wake();
        deadline.restore();
        await r.close();
      }
    };

    it("the claim commits and then throws: 503 nothing ran, released, the repeat runs", () =>
      landed(
        () => async (c, inner) => {
          await inner.claim(c);
          throw new Error("connection reset after commit");
        },
        { status: 503, text: true },
      ));
    it("the claim commits and then rejects: 503 nothing ran, released, the repeat runs", () =>
      landed(
        () => async (c, inner) => {
          await inner.claim(c);
          return Promise.reject(new Error("connection reset after commit"));
        },
        { status: 503, text: true },
      ));
    it("the claim commits but answers after the request deadline: 504, released, the repeat runs", () =>
      landed(
        (late) => async (c, inner) => {
          const a = await inner.claim(c);
          await late;
          return a;
        },
        { status: 504 },
        { expires: true },
      ));
    it("the claim commits and the answer is unknown: 503 nothing ran, released, the repeat runs", () =>
      landed(
        () => async (c, inner) => {
          await inner.claim(c);
          return { state: "committed-maybe" } as never;
        },
        { status: 503, text: true },
      ));

    // The claim can commit after the core already gave up on it (deadline) and released; a release that found nothing
    // yet would leave the key in flight for the whole lease. The claim lands only after the release call is seen.
    it("the claim commits only after the core's release call: 504, released with the core's holder, the repeat runs", async () => {
      let calls = 0;
      let rec!: ReturnType<typeof recordingLedger>;
      rec = recordingLedger({
        claim: async (c, inner) => {
          if (++calls !== 1) return inner.claim(c);
          // Timer backstop so a core that never releases fails the test instead of hanging it.
          await rec.until(() => rec.releases.length > 0, 4000, "release").catch(() => undefined);
          return inner.claim(c);
        },
      });
      const deadline = handDeadline();
      const r = await rig(a, "runner", { ledger: rec.ledger, requestTimeoutMs: DEADLINE_MS });
      try {
        await r.deploy("a:rand", Q, SRC.rand);
        const runs = r.st.runs;
        const k = key();
        const answered = call(r, "a:rand", { key: k });
        await rec.until(() => rec.claims.length === 1, 10_000, "claim");
        deadline.expire();
        const first = await answered;
        assert.equal(rec.claims.length, 1, "the ledger was asked (the intercept fired)");
        assert.equal(first.status, 504, first.text);
        assert.equal(problem(first).restact_verb, ":rand");
        // The first release arrives before the claim lands and frees nothing; the core waits for the claim, then releases again.
        assert.equal(rec.releases.length, 2, "released before and after the claim landed");
        for (const rel of rec.releases) {
          assert.equal(rel?.holder, rec.claims[0]?.holder, "with the core's holder");
          assert.equal(rel?.scope, rec.claims[0]?.scope, "and scope");
        }
        const again = await call(r, "a:rand", { key: k });
        assert.notEqual(again.status, 409, "the late claim did not leave the key in flight");
        assert.equal(again.status, 200, again.text);
        assert.equal(r.st.runs, runs + 1, "the repeat ran");
      } finally {
        deadline.restore();
        await r.close();
      }
    });

    // The core waits for a claim that may still land, then releases again; a store that never answers must not hold the
    // response past the request deadline plus the 5 s settle bound. The timer backstop fails the test instead of hanging it.
    const NEVER = new Promise<never>(() => {});
    const BOUND_MS = 5000 + 4000;
    const bounded504 = async (
      rec: ReturnType<typeof recordingLedger>,
      ledger: RequestLedger,
      why: string,
    ) => {
      const deadline = handDeadline();
      const r = await rig(a, "runner", { ledger, requestTimeoutMs: DEADLINE_MS });
      let backstop: ReturnType<typeof setTimeout> | undefined;
      try {
        await r.deploy("a:rand", Q, SRC.rand);
        const answered = call(r, "a:rand", { key: key() });
        await rec.until(() => rec.claims.length === 1, 10_000, "claim");
        deadline.expire();
        const t0 = Date.now();
        const first = await Promise.race([
          answered,
          new Promise<never>((_, rej) => {
            backstop = setTimeout(
              () => rej(new Error(`no response within ${BOUND_MS} ms: ${why}`)),
              BOUND_MS,
            );
          }),
        ]);
        assert.equal(first.status, 504, first.text);
        assert.equal(problem(first).restact_verb, ":rand");
        assert.ok(Date.now() - t0 < BOUND_MS, "answered within the deadline plus the settle bound");
        // The host is still responsive: an unkeyed request does not touch the ledger.
        const plain = await call(r, "a:rand");
        assert.equal(plain.status, 200, plain.text);
      } finally {
        clearTimeout(backstop);
        deadline.restore();
        // A core that holds the request forever must fail on the assertion above, not hang the close.
        await Promise.race([r.close(), sleep(3000)]);
      }
    };

    it("a claim that never settles: 504 within the deadline plus the settle bound, the host still answers", async () => {
      const rec = recordingLedger({ claim: () => NEVER });
      await bounded504(rec, rec.ledger, "claim never settles");
      assert.equal(rec.claims.length, 1, "the ledger was asked (the intercept fired)");
      assert.ok(rec.releases.length >= 1, "the core released the claim it could not see");
    });

    it("a release that never settles: 504 within the deadline plus the settle bound, the host still answers", async () => {
      const rec = recordingLedger({
        claim: async (c, inner) => {
          await inner.claim(c);
          return NEVER;
        },
      });
      const ledger: RequestLedger = {
        ...rec.ledger,
        release: (...x) => {
          rec.ledger.release(...x); // record the call, then never answer
          return NEVER;
        },
      };
      await bounded504(rec, ledger, "release never settles");
      assert.equal(rec.claims.length, 1, "the ledger was asked (the intercept fired)");
      assert.ok(rec.releases.length >= 1, "the hanging release was reached");
    });
  });

  describe(`Idempotency-Key over ${a.name}: the claim, and options`, () => {
    it("claims with the subject, the lease and the retention the ADR names, and hides the key from the store", async () => {
      const rec = recordingLedger();
      const r = await rig(a, "runner", {
        ledger: rec.ledger,
        requestTimeoutMs: 60_000,
        idem: { retentionMs: 3_600_000, maxResultBytes: 4096 },
      });
      try {
        await r.deploy("a:rand", Q, SRC.rand);
        const k = key();
        const before = Date.now();
        await call(r, "a:rand", { key: k });
        const after = Date.now();
        assert.equal(rec.claims.length, 1);
        const c = rec.claims[0];
        assert.ok(c);
        assert.equal(c.kind, "idempotency");
        assert.equal(c.owner, "alice");
        assert.ok(c.now >= before - 1000 && c.now <= after + 1000, "now is the core's wall clock");
        assert.equal(c.retainUntil, c.now + 3_600_000);
        assert.equal(c.leaseUntil, c.now + 60_000 + MAX_WALL_MS + 60_000);
        assert.equal(c.reserveBytes, 4096);
        assert.match(c.scope, /^[0-9a-f]{64}$/);
        assert.ok(!c.scope.includes("alice") && !c.scope.includes(k));
        assert.equal(typeof c.fingerprint, "string");
        assert.ok(c.holder.length >= 16, "a holder of 128 random bits");
        await call(r, "a:rand", { key: key() });
        assert.notEqual(rec.claims[1]?.holder, c.holder, "a holder per request");
        assert.notEqual(rec.claims[1]?.scope, c.scope);
        assert.equal(rec.accepts.length >= 1, true, "a committed success is accepted");
      } finally {
        await r.close();
      }
    });

    it("the defaults: 24 hours, 1 MiB reserved, and the caps of section 5", async () => {
      const rec = recordingLedger();
      const r = await rig(a, "runner", { ledger: rec.ledger });
      try {
        await r.deploy("a:rand", Q, SRC.rand);
        await call(r, "a:rand", { key: key() });
        const c = rec.claims[0];
        assert.ok(c, "claimed");
        assert.equal(c.retainUntil - c.now, 86_400_000);
        assert.equal(c.reserveBytes, 1_048_576);
        const caps = {
          ownerCount: 1024,
          ownerBytes: 16 * 1024 * 1024,
          totalCount: 65_536,
          totalBytes: 256 * 1024 * 1024,
        };
        assert.deepEqual(c.caps, caps);
        await rec.until(() => rec.accepts.length >= 1, 5000, "the accept");
        assert.deepEqual(rec.accepts[0]?.caps, caps, "the accept is judged by the same caps");
      } finally {
        await r.close();
      }
    });
  });

  describe(`Idempotency-Key over ${a.name}: ledger.sweep (#368)`, () => {
    const setup = async (
      sweep?: (now: number, limit: number, opts?: { signal?: AbortSignal }) => unknown,
    ) => {
      const rec = recordingLedger({ sweep: sweep as never });
      const r = await rig(a, "runner", { ledger: rec.ledger });
      await r.deploy("a:rand", Q, SRC.rand);
      return { rec, r };
    };

    it("a keyed request sweeps, a burst sweeps no more than once, and 60 s later it sweeps again", async () => {
      const { rec, r } = await setup();
      mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
      try {
        assert.equal((await call(r, "a:rand", { key: key() })).status, 200);
        await rec.until(() => rec.sweeps.length >= 1, 5000, "sweep");
        for (let i = 0; i < 5; i++) await call(r, "a:rand", { key: key() });
        await new Promise((res) => setTimeout(res, 100));
        assert.equal(rec.sweeps.length, 1, "at most once per 60 s");
        assert.ok((rec.sweeps[0]?.limit ?? 0) > 0, "a positive limit");
        mock.timers.tick(61_000);
        assert.equal((await call(r, "a:rand", { key: key() })).status, 200);
        await rec.until(() => rec.sweeps.length >= 2, 5000, "the second sweep");
        assert.equal(rec.sweeps.length, 2);
      } finally {
        mock.timers.reset();
        await r.close();
      }
    });

    it("the response does not wait on a sweep that never finishes", async () => {
      let release!: () => void;
      const stuck = new Promise<number>((res) => {
        release = () => res(0);
      });
      let sweepSignal: AbortSignal | undefined;
      const { rec, r } = await setup((_n, _l, opts) => {
        sweepSignal = opts?.signal;
        return stuck;
      });
      try {
        // Under the core's own 5 s settle bound, so a core that awaits the sweep (even bounded) loses this race.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const g = await Promise.race([
          call(r, "a:rand", { key: key() }),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error("the response waited on sweep")), 3500);
          }),
        ]).finally(() => clearTimeout(timer));
        assert.equal(g.status, 200, g.text);
        assert.equal(rec.sweeps.length, 1, "sweep was called (the intercept fired)");
        assert.ok(sweepSignal, "sweep is handed a signal");
        assert.equal(sweepSignal.aborted, false, "the response did not wait out the sweep's bound");
      } finally {
        release();
        await r.close();
      }
    });

    for (const [name, sweep] of [
      [
        "throws",
        () => {
          throw new Error("sweep-broke");
        },
      ],
      ["rejects", () => Promise.reject(new Error("sweep-broke"))],
    ] as const) {
      it(`a sweep that ${name} changes no response`, async () => {
        const { rec, r } = await setup(sweep);
        try {
          const k = key();
          const first = await call(r, "a:rand", { key: k });
          assert.equal(first.status, 200, first.text);
          assert.ok(!first.text.includes("sweep-broke"));
          assert.equal(rec.sweeps.length, 1, "sweep was called (the intercept fired)");
          const again = await call(r, "a:rand", { key: k });
          assert.equal(again.text, first.text, "the replay still works");
        } finally {
          await r.close();
        }
      });
    }
  });
}

// createCore validation (ADR 0029 section 9). Framework-free, so it runs once and not per adapter.
export function idempotencyOptionTests() {
  describe("createCore({ idempotency }) validation", () => {
    const base = () => {
      const m = memoryStore();
      return {
        basePath: BASE,
        runner: {
          preempts: true,
          invoke: () => Promise.resolve({ ok: true as const, value: new Uint8Array() }),
        },
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: provider,
      };
    };
    const make = (idem: unknown) => createCore(withIdem(base(), idem));
    const refuses = (idem: unknown, member: string) =>
      assert.throws(
        () => make(idem),
        (e: unknown) => e instanceof TypeError && e.message.includes(member),
        `${member}: ${JSON.stringify(idem, (_k, v) => (typeof v === "function" ? "fn" : v))}`,
      );

    for (const m of ["claim", "accept", "release", "charge"] as const) {
      it(`a ledger without ${m} is a TypeError naming it`, () => {
        const ledger = { ...memoryLedger() } as Record<string, unknown>;
        delete ledger[m];
        refuses({ ledger }, m);
      });
    }
    it("a missing ledger is a TypeError naming it", () => refuses({}, "ledger"));
    it("a ledger without sweep is accepted", () => {
      const ledger = { ...memoryLedger() } as Record<string, unknown>;
      delete ledger.sweep;
      assert.doesNotThrow(() => make({ ledger }));
    });
    for (const v of [999, 604_800_001, 1.5, Number.NaN, "1000"]) {
      it(`retentionMs ${String(v)} is a TypeError naming it`, () =>
        refuses({ ledger: memoryLedger(), retentionMs: v }, "retentionMs"));
    }
    for (const v of [MAX_INPUT + 1, 0, -1, 1.5]) {
      it(`maxResultBytes ${v} is a TypeError naming it`, () =>
        refuses({ ledger: memoryLedger(), maxResultBytes: v }, "maxResultBytes"));
    }
    // A ledger that names the largest result it can store bounds the option, the default included (#369).
    const holding = (n: unknown) => ({ ...memoryLedger(), maxResultBytes: n });
    it("maxResultBytes above the ledger's own maxResultBytes is a TypeError naming it", () =>
      refuses({ ledger: holding(100), maxResultBytes: 101 }, "maxResultBytes"));
    it("the default maxResultBytes above the ledger's is a TypeError naming it", () =>
      refuses({ ledger: holding(1_048_575) }, "maxResultBytes"));
    it("maxResultBytes equal to the ledger's is accepted, the default included", () => {
      assert.doesNotThrow(() => make({ ledger: holding(100), maxResultBytes: 100 }));
      assert.doesNotThrow(() => make({ ledger: holding(1_048_576) }));
    });
    for (const v of [0, -1, 1.5, Number.NaN, "100", null]) {
      it(`a ledger maxResultBytes of ${String(v)} is a TypeError naming it`, () =>
        refuses({ ledger: holding(v), maxResultBytes: 1 }, "ledger.maxResultBytes"));
    }
    // A mistyped member would otherwise fall back to a default silently, and a host believing it capped the store would not be.
    for (const v of [5, "x", [], [1]]) {
      it(`caps ${JSON.stringify(v)} is not a plain object: a TypeError naming caps`, () =>
        refuses({ ledger: memoryLedger(), caps: v }, "caps"));
    }
    for (const m of ["ownercount", "owner_count", "totalbytes", "extra"]) {
      it(`an unknown caps member ${m} is a TypeError naming it`, () =>
        refuses({ ledger: memoryLedger(), caps: { [m]: 1 } }, m));
    }
    // Inherited names and a JSON-parsed own "__proto__" must not pass for caps members.
    const protoCaps = JSON.parse('{"__proto__": 1}') as Record<string, unknown>;
    for (const [label, caps, m] of [
      ["toString", { toString: 1 }, "toString"],
      ["constructor", { constructor: 5 }, "constructor"],
      ["hasOwnProperty", { hasOwnProperty: 2 }, "hasOwnProperty"],
      ["a JSON-parsed __proto__", protoCaps, "__proto__"],
    ] as const) {
      it(`an inherited or reserved caps name (${label}) is a TypeError naming it`, () =>
        refuses({ ledger: memoryLedger(), caps }, m));
    }
    it("the caps members the contract names, and an empty caps, are accepted", () => {
      assert.doesNotThrow(() =>
        make({
          ledger: memoryLedger(),
          caps: { ownerCount: 1, ownerBytes: 1, totalCount: 1, totalBytes: 1 },
        }),
      );
      assert.doesNotThrow(() => make({ ledger: memoryLedger(), caps: {} }));
    });
    it("the ends of both ranges are accepted", () => {
      assert.doesNotThrow(() =>
        make({ ledger: memoryLedger(), retentionMs: 1000, maxResultBytes: 1 }),
      );
      assert.doesNotThrow(() =>
        make({ ledger: memoryLedger(), retentionMs: 604_800_000, maxResultBytes: MAX_INPUT }),
      );
    });
    it("a non-durable ledger is accepted", () => {
      assert.equal(memoryLedger().durable, false);
      assert.doesNotThrow(() => make({ ledger: memoryLedger() }));
    });
    // The control for the throws above: the option has to be read at all, or each of them is a wrong-reason pass.
    it("an option the core reads is observable: a bad retentionMs does not build a core", () => {
      assert.throws(() => make({ ledger: memoryLedger(), retentionMs: 0 }), TypeError);
    });
  });
}
