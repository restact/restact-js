// Tests for the hosted test front of the one-time run (#318, part of #314).
//
// MODULE API. Dependencies are injected; front-app.ts and plan.ts import no cloudflare: and no node:.
//
//   test/hosted/plan.ts
//     export const COMPOSE_NAMES = ["depth8", "two", "parent-lost", "depth8-busy"] as const;
//     export const CORE_NAMES = ["depth8"] as const;
//     export function suiteSteps(checkIds: readonly string[]): { method: "POST"; path: string }[];
//       // one step per id as "/w8/check/<id>" in the given order, then "/w8/compose/<name>" for each COMPOSE_NAMES,
//       // then "/w8/core/<name>" for each CORE_NAMES. No query: the runner adds ?attempt=1|2.
//
//   test/hosted/front-app.ts
//     export function createFrontApp(deps: {
//       createDriver(o: Record<string, unknown>): Driver;          // createWorkerdDriver
//       RpcTarget: new () => object;
//       contractChecks: readonly { id: string; run(make, opts: { concurrency?: number; makeGated?: (gate: Promise<void>) => ... }): Promise<{ id; status; message; ms }> }[];
//       core: { createCore(o: Record<string, unknown>): unknown; memoryStore(): unknown };   // @restact/core, for /w8/core/*
//       now(): number;                                             // epoch ms, compared with W8_UNTIL
//       timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;   // crypto.subtle.timingSafeEqual on Cloudflare
//     }): { fetch(req: Request, env: FrontEnv, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> };
//     FrontEnv = { W8_GATE?, W8_TENANT_ROOT?, W8_RUN?, W8_UNTIL? (ISO 8601): string; EXECUTOR; BUDGET; ...other bindings }
//
//   Gate. Every request first needs: POST; the path is one of /w8/check/<id> (id in deps.contractChecks),
//   /w8/compose/<COMPOSE_NAMES> or /w8/core/<CORE_NAMES>; W8_GATE, W8_TENANT_ROOT, W8_RUN and a parseable W8_UNTIL are
//   set (a missing one fails closed); deps.now() < Date.parse(W8_UNTIL); "Authorization: Bearer <W8_GATE>", compared as
//   SHA-256 digests through deps.timingSafeEqual (two 32-byte views, so a token of any length compares); ?attempt= is
//   absent (meaning 1), "1" or "2". Anything else answers an empty 404 before createDriver is called or any binding in
//   env is read.
//   Key. The tenantKey given to createDriver is the lowercase hex of HMAC-SHA-256(utf8(W8_TENANT_ROOT),
//   utf8("w8/<W8_RUN>/<route>/<attempt>")) with "/gated" appended to the message for the makeGated driver. route is
//   "check/<id>", "compose/<name>" or "core/<name>".
//   Driver. createDriver gets externallyContained: true, that tenantKey, slots with anonymous: 2 on check routes,
//   budget { childSecondsPerDay: 3600, namespace: env.BUDGET }, RpcTarget, an executor namespace and an onEvent. The
//   object a check receives reports preempts true when the driver does or when its preemptsReason is exactly the closed
//   gate's text; any other reason answers status "clock-advanced" and nothing runs.
//   Answer. 200 with JSON { id, status, message, ms, reason, events, calls }: status is the check's, or "clock-advanced"; reason
//   is the driver's preemptsReason in that case and null otherwise; events is [{ kind, classification }] and nothing else
//   of an event; calls is the driver diagnostics: fixed words and numbers, one record per call. No route calls ctx.waitUntil. No body or header carries W8_GATE, W8_TENANT_ROOT or an account id.
import assert from "node:assert/strict";
import { createHash, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { after, mock, test } from "node:test";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { contractChecks } from "../src/contract/index.ts";
import { skipNoJspi } from "./workerd-child-helpers.ts";
import { executorNamespace, ran } from "./workerd-front-fakes.ts";
import {
  BUSY,
  type FakeBudget,
  FakeRpcTarget,
  fakeBudgetNamespace,
  fakeNamespace,
  loadFront,
} from "./workerd-front-helpers.ts";

type Json = Record<string, unknown>;
type Ctx = { waitUntil(p: Promise<unknown>): void };
type App = { fetch(req: Request, env: unknown, ctx: Ctx): Promise<Response> };
type CheckLike = { id: string; run(make: () => unknown, opts: Json): Promise<Json> };

const GATE_TEXT = "the hosted contract job has not passed yet (ADR 0026 section 11)";
const ADVANCED_TEXT =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop";
// Two checks need the executor's cpuMs, which an in-process loader lacks (see workerd-front-contract.test.ts).
const EXCLUDED = new Set(["p1-invoke-builtin", "p1-wasm-invoke-loop"]);
const COMPOSE = ["depth8", "two", "parent-lost", "depth8-busy"];

const GATE = "w8-gate-" + "0123456789abcdef".repeat(3);
const ROOT = "w8-root-" + "fedcba9876543210".repeat(3);
const ACCOUNT = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const RUN = "run1";
const UNTIL = "2026-12-16T00:00:00.000Z";
const NOW = Date.parse(UNTIL) - 3_600_000;

const sha256 = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());
async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const keyOf = (route: string, attempt: 1 | 2, gated = false) =>
  hmacHex(ROOT, `w8/${RUN}/${route}/${attempt}${gated ? "/gated" : ""}`);

// ---- loading the modules under test ----
// Variable specifiers: a missing module fails each test on its own assertion and typecheck does not need the files yet.
const FRONT_APP = "./hosted/front-app.ts";
const PLAN = "./hosted/plan.ts";
async function loadApp(): Promise<(d: Json) => App> {
  const ns = (await import(FRONT_APP).catch(() => undefined)) as
    | { createFrontApp?: (d: Json) => App }
    | undefined;
  assert.equal(
    typeof ns?.createFrontApp,
    "function",
    "test/hosted/front-app.ts must export createFrontApp",
  );
  return (ns as { createFrontApp: (d: Json) => App }).createFrontApp;
}
async function loadPlan() {
  const ns = (await import(PLAN).catch(() => undefined)) as
    | {
        COMPOSE_NAMES?: readonly string[];
        CORE_NAMES?: readonly string[];
        suiteSteps?: (ids: readonly string[]) => { method: string; path: string }[];
      }
    | undefined;
  assert.equal(typeof ns?.suiteSteps, "function", "test/hosted/plan.ts must export suiteSteps");
  return ns as Required<NonNullable<typeof ns>>;
}

// ---- stubs ----
function stubDriver(o: { preempts?: boolean; preemptsReason?: string } = {}) {
  const calls = { invoke: [] as unknown[][], validate: 0, compile: 0, wasmInvoke: 0, close: 0 };
  const driver = {
    preempts: o.preempts ?? true,
    preemptsReason: o.preemptsReason,
    asyncImports: true,
    validate: async () => {
      calls.validate++;
      return { ok: true, value: undefined };
    },
    invoke: async (...a: unknown[]) => {
      calls.invoke.push(a);
      return { ok: true, value: new Uint8Array() };
    },
    wasmVerbs: {
      maxMemoryBytes: 1 << 20,
      compile: async () => {
        calls.compile++;
        return { ok: false };
      },
      invoke: async () => {
        calls.wasmInvoke++;
        return { ok: false };
      },
    },
    close: async () => {
      calls.close++;
    },
  };
  return { driver, calls };
}

type Body = (make: () => Promise<Json>, o: Json, driverOf: () => Json | undefined) => Promise<Json>;
function stubCheck(id: string, body?: Body) {
  const rec = { entered: 0, seen: undefined as Json | undefined };
  const check: CheckLike = {
    id,
    run: async (make, o) => {
      rec.entered++;
      const d = (await (make as () => Promise<Json>)()) as Json;
      rec.seen = d;
      if (body) return body(make as () => Promise<Json>, o, () => d);
      return { id, status: "pass", message: "stub ok", ms: 3 };
    },
  };
  return { check, rec };
}

// A namespace that records what the front touches: a refusal must read nothing from any binding.
function guarded(touched: string[], name: string) {
  return new Proxy(
    {},
    {
      get(_t, k) {
        touched.push(name + "." + String(k));
        return undefined;
      },
      has(_t, k) {
        touched.push(name + "." + String(k));
        return false;
      },
    },
  );
}
function guardedEnv(over: Json = {}) {
  const touched: string[] = [];
  const env: Json = {
    W8_GATE: GATE,
    W8_TENANT_ROOT: ROOT,
    W8_RUN: RUN,
    W8_UNTIL: UNTIL,
    CF_ACCOUNT_ID: ACCOUNT,
    EXECUTOR: guarded(touched, "EXECUTOR"),
    BUDGET: guarded(touched, "BUDGET"),
    W8PROBE: guarded(touched, "W8PROBE"),
    ...over,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return { env, touched };
}
const plainNs = () => ({ idFromName: (n: string) => ({ n }), get: () => ({}) });

type Rig = Awaited<ReturnType<typeof rig>>;
async function rig(
  o: { checks?: CheckLike[]; create?: (opts: Json) => unknown; now?: number } = {},
) {
  const make = await loadApp();
  const created: Json[] = [];
  const digests: { a: Uint8Array; b: Uint8Array }[] = [];
  const waits: unknown[] = [];
  const stub = stubDriver();
  const deps = {
    createDriver: (opts: Json) => {
      created.push(opts);
      return o.create ? o.create(opts) : stub.driver;
    },
    RpcTarget: FakeRpcTarget,
    contractChecks: o.checks ?? [],
    core: { createCore, memoryStore },
    now: () => o.now ?? NOW,
    timingSafeEqual: (a: ArrayBufferView, b: ArrayBufferView) => {
      const copy = (v: ArrayBufferView) =>
        new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
      digests.push({ a: copy(a), b: copy(b) });
      return nodeTimingSafeEqual(a as Uint8Array, b as Uint8Array);
    },
  };
  const app = make(deps);
  const ctx: Ctx = { waitUntil: (p) => void waits.push(p) };
  const send = async (
    path: string,
    env: unknown,
    init: { method?: string; auth?: string | null; body?: string } = {},
  ) => {
    const headers: Record<string, string> = {};
    const auth = init.auth === undefined ? "Bearer " + GATE : init.auth;
    if (auth !== null) headers.authorization = auth;
    const res = await app.fetch(
      new Request("https://front.test" + path, {
        method: init.method ?? "POST",
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
      env,
      ctx,
    );
    const text = await res.text();
    const hdrs = JSON.stringify([...res.headers.entries()]);
    return { status: res.status, text, hdrs, json: () => JSON.parse(text) as Json };
  };
  return { app, created, digests, waits, stub, send };
}

const after404 = (r: { status: number; text: string }) => {
  assert.equal(r.status, 404);
  assert.equal(r.text, "", "a refusal answers an empty body");
};

// ---- module shape ----
test("front-app.ts and plan.ts import neither cloudflare: nor node:", () => {
  for (const f of ["front-app.ts", "plan.ts"]) {
    const p = new URL("./hosted/" + f, import.meta.url);
    assert.ok(existsSync(p), "test/hosted/" + f + " does not exist");
    const src = readFileSync(p, "utf8");
    assert.equal(
      /from\s+["'](cloudflare|node):/.test(src),
      false,
      f + " imports a platform module",
    );
    assert.equal(
      /import\(\s*["'](cloudflare|node):/.test(src),
      false,
      f + " imports a platform module",
    );
  }
});

test("front-main.ts is the thin main: the Budget class, a default fetch, ctx.abort", () => {
  // It imports cloudflare:workers, so Node cannot load it; its shape is read from the source.
  const p = new URL("./hosted/front-main.ts", import.meta.url);
  assert.ok(existsSync(p), "test/hosted/front-main.ts does not exist");
  const src = readFileSync(p, "utf8");
  assert.match(src, /from\s+["']cloudflare:workers["']/);
  assert.match(src, /export\s+class\s+Budget\b/);
  assert.match(src, /abort\s*\(/);
  assert.match(src, /ctx\.abort\s*\(/);
  assert.match(src, /export\s+default\b/);
  assert.match(src, /createFrontApp/);
  const d = new URL("./hosted/cloudflare.d.ts", import.meta.url);
  assert.ok(existsSync(d), "test/hosted/cloudflare.d.ts does not exist");
  assert.match(readFileSync(d, "utf8"), /declare\s+module\s+["']cloudflare:workers["']/);
});

test("plan: the suite's steps are the 29 checks, then G2's four routes, then G3's", async () => {
  const plan = await loadPlan();
  assert.equal(
    contractChecks.length,
    29,
    "the contract suite changed size; the plan and the gate say 29",
  );
  assert.deepEqual([...plan.COMPOSE_NAMES], COMPOSE);
  assert.deepEqual([...plan.CORE_NAMES], ["depth8"]);
  const ids = contractChecks.map((c) => c.id);
  const steps = plan.suiteSteps(ids);
  assert.deepEqual(
    steps.map((s) => s.path),
    [
      ...ids.map((i) => "/w8/check/" + i),
      ...COMPOSE.map((n) => "/w8/compose/" + n),
      "/w8/core/depth8",
    ],
  );
  assert.ok(steps.every((s) => s.method === "POST"));
  assert.ok(steps.length <= 120, "the run allows at most 120 requests");
});

// ---- the gate ----
const goodPath = "/w8/check/c1";
type Refusal = {
  name: string;
  path?: string;
  env?: Json;
  init?: { method?: string; auth?: string | null; body?: string };
  now?: number;
};
const refusals: Refusal[] = [
  { name: "no secret configured", env: { W8_GATE: undefined } },
  { name: "an empty secret and an empty bearer", env: { W8_GATE: "" }, init: { auth: "Bearer " } },
  { name: "no tenant root configured", env: { W8_TENANT_ROOT: undefined } },
  { name: "no run id configured", env: { W8_RUN: undefined } },
  { name: "no expiry configured", env: { W8_UNTIL: undefined } },
  { name: "an expiry that is not a date", env: { W8_UNTIL: "tomorrow" } },
  { name: "a missing bearer", init: { auth: null } },
  { name: "a wrong bearer", init: { auth: "Bearer " + GATE + "x" } },
  {
    name: "a bearer that is a prefix of the secret",
    init: { auth: "Bearer " + GATE.slice(0, 20) },
  },
  { name: "a bearer of another length", init: { auth: "Bearer x" } },
  { name: "the secret under another scheme", init: { auth: "Basic " + GATE } },
  { name: "the secret without a scheme", init: { auth: GATE } },
  { name: "GET with the secret", init: { method: "GET" } },
  { name: "PUT with the secret", init: { method: "PUT" } },
  { name: "DELETE with the secret", init: { method: "DELETE" } },
  { name: "HEAD with the secret", init: { method: "HEAD" } },
  { name: "an unknown check id", path: "/w8/check/not-a-check" },
  { name: "an empty check id", path: "/w8/check/" },
  { name: "an unknown compose name", path: "/w8/compose/nope" },
  { name: "an unknown core name", path: "/w8/core/other" },
  { name: "the root", path: "/" },
  { name: "the prefix alone", path: "/w8" },
  { name: "another prefix", path: "/other/check/c1" },
  { name: "a measurement route that is not in the plan", path: "/w8/measure/m1" },
  { name: "a path past the expiry", now: Date.parse(UNTIL) + 1 },
  { name: "attempt 0", path: goodPath + "?attempt=0" },
  { name: "attempt 3", path: goodPath + "?attempt=3" },
  { name: "attempt -1", path: goodPath + "?attempt=-1" },
  { name: "attempt 1.5", path: goodPath + "?attempt=1.5" },
  { name: "attempt not a number", path: goodPath + "?attempt=x" },
  { name: "an empty attempt", path: goodPath + "?attempt=" },
];
for (const c of refusals) {
  test("gate: " + c.name + " answers an empty 404 and touches nothing", async () => {
    const { check, rec } = stubCheck("c1");
    const r = await rig({ checks: [check], ...(c.now === undefined ? {} : { now: c.now }) });
    const { env, touched } = guardedEnv(c.env);
    const res = await r.send(c.path ?? goodPath, env, c.init);
    after404(res);
    assert.deepEqual(touched, [], "a binding was read");
    assert.equal(r.created.length, 0, "a driver was built");
    assert.equal(rec.entered, 0, "a check ran");
    assert.equal(r.waits.length, 0);
  });
}

test("gate: the same request with the fault removed is served, so the refusals above are the gate's", async () => {
  const { check, rec } = stubCheck("c1");
  const r = await rig({ checks: [check] });
  const { env } = guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() });
  const res = await r.send(goodPath, env);
  assert.equal(res.status, 200, res.text);
  assert.equal(rec.entered, 1);
  assert.equal(r.created.length, 1);
  // Attempt 2 and no attempt are both served.
  assert.equal((await r.send(goodPath + "?attempt=2", env)).status, 200);
  assert.equal(rec.entered, 2);
});

test("gate: the instant before the expiry serves and the instant after refuses", async () => {
  const { check } = stubCheck("c1");
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  const before = await rig({ checks: [check], now: Date.parse(UNTIL) - 1 });
  assert.equal((await before.send(goodPath, env())).status, 200);
  const past = await rig({ checks: [check], now: Date.parse(UNTIL) + 1 });
  after404(await past.send(goodPath, env()));
});

test("gate: the bearer is compared as SHA-256 digests, so a token of any length compares", async () => {
  const { check } = stubCheck("c1");
  const r = await rig({ checks: [check] });
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  const wrong = "Bearer " + "q".repeat(7);
  after404(await r.send(goodPath, env(), { auth: wrong }));
  // The intercept fired: a front that compared strings itself would never reach the injected comparison.
  assert.ok(r.digests.length > 0, "timingSafeEqual was never called");
  for (const d of r.digests) {
    assert.equal(d.a.length, 32);
    assert.equal(d.b.length, 32);
  }
  const sent = r.digests.map((d) => [d.a, d.b].map((x) => Buffer.from(x).toString("hex")));
  assert.ok(
    sent.some((p) => p.includes(Buffer.from(sha256("q".repeat(7))).toString("hex"))),
    "the presented token's digest was not compared",
  );
  assert.ok(
    sent.some((p) => p.includes(Buffer.from(sha256(GATE)).toString("hex"))),
    "the secret's digest was not compared",
  );
  const n = r.digests.length;
  assert.equal((await r.send(goodPath, env())).status, 200);
  assert.ok(r.digests.length > n);
});

// ---- keys ----
test("keys: deterministic, distinct per route, attempt and gated, and equal to the HMAC of the plan", async () => {
  const body: Body = async (_make, o) => {
    await (o.makeGated as (g: Promise<void>) => Promise<unknown>)(Promise.resolve());
    return { id: "x", status: "pass", message: "m", ms: 1 };
  };
  const a = stubCheck("a", body);
  const b = stubCheck("b", body);
  const r = await rig({ checks: [a.check, b.check] });
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  const seen: string[] = [];
  for (const id of ["a", "b"]) {
    for (const attempt of [1, 2] as const) {
      r.created.length = 0;
      const res = await r.send("/w8/check/" + id + "?attempt=" + attempt, env());
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(
        r.created.map((o) => o.tenantKey),
        [await keyOf("check/" + id, attempt), await keyOf("check/" + id, attempt, true)],
      );
      seen.push(...r.created.map((o) => o.tenantKey as string));
    }
  }
  assert.equal(new Set(seen).size, 8, "two routes, two attempts and gated or not are eight keys");
  assert.ok(
    seen.every((k) => typeof k === "string" && k.length >= 32),
    "a tenantKey is at least 32 bytes",
  );
  // Deterministic: the same request again builds the same key.
  r.created.length = 0;
  await r.send("/w8/check/a?attempt=1", env());
  assert.equal(r.created[0]?.tenantKey, await keyOf("check/a", 1));
  // No attempt means 1.
  r.created.length = 0;
  await r.send("/w8/check/a", env());
  assert.equal(r.created[0]?.tenantKey, await keyOf("check/a", 1));
  // A different root or run is a different key.
  r.created.length = 0;
  await r.send("/w8/check/a", { ...env(), W8_TENANT_ROOT: ROOT + "2" });
  await r.send("/w8/check/a", { ...env(), W8_RUN: RUN + "2" });
  // Each request also builds the gated driver (the body asks for it), so the plain keys are every other one.
  const plain = r.created.filter((_, i) => i % 2 === 0).map((o) => o.tenantKey);
  assert.equal(new Set([...plain, seen[0]]).size, 3);
});

// ---- what the route gives createDriver, and what it answers ----
test("the route builds an externally contained driver with the hosted options", async () => {
  const { check } = stubCheck("c1");
  const r = await rig({ checks: [check] });
  const executor = plainNs();
  const budget = plainNs();
  const res = await r.send(goodPath, guardedEnv({ EXECUTOR: executor, BUDGET: budget }).env);
  assert.equal(res.status, 200, res.text);
  const o = r.created[0] as Json;
  assert.ok(o, "no driver was built");
  assert.equal(o.externallyContained, true);
  assert.notEqual(o.uncontained, true);
  assert.equal(o.RpcTarget, FakeRpcTarget);
  assert.equal(typeof (o.executor as Json).get, "function");
  assert.equal((o.slots as Json).anonymous, 2);
  const bud = o.budget as Json;
  assert.equal(bud.childSecondsPerDay, 3600);
  assert.equal(bud.namespace, budget);
  assert.equal(typeof o.onEvent, "function");
  assert.equal(
    typeof o.diagnostics,
    "function",
    "the hosted front is the one caller that turns it on",
  );
});

test("calls past the cap are counted in truncated, and an answer that lost nothing has no truncated", async () => {
  const { check } = stubCheck("c1");
  const r0 = stubDriver();
  const send = async (n: number) => {
    const r = await rig({
      checks: [check],
      create: (opts) => {
        for (let i = 0; i < n; i++)
          (opts.diagnostics as (d: unknown) => void)({ cause: "answered" });
        return r0.driver;
      },
    });
    return (
      await r.send(goodPath, guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env)
    ).json();
  };
  const full = await send(150);
  assert.equal((full.calls as unknown[]).length, 150);
  assert.equal("truncated" in full, false);
  const over = await send(157);
  assert.equal((over.calls as unknown[]).length, 150);
  assert.equal(over.truncated, 7);
});

test("the route answers the driver's call records in calls and nothing else of a call", async () => {
  const { check } = stubCheck("c1");
  const r0 = stubDriver();
  const r = await rig({
    checks: [check],
    create: (opts) => {
      (opts.diagnostics as (d: unknown) => void)({
        cause: "child-ended",
        end: { category: "cpu-limit" },
      });
      (opts.diagnostics as (d: unknown) => void)("not a record");
      return r0.driver;
    },
  });
  const res = await r.send(goodPath, guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json().calls, [{ cause: "child-ended", end: { category: "cpu-limit" } }]);
});

test("the answer is { id, status, message, ms, reason, events, calls }, events as kinds and classifications only", async () => {
  const body: Body = async (_make) => {
    return { id: "c1", status: "fail", message: "stub says no", ms: 12 };
  };
  const { check } = stubCheck("c1", body);
  const r = await rig({
    checks: [check],
    create: (opts) => {
      // The check's run has not started building yet, so emit from the driver's own construction.
      (opts.onEvent as (e: unknown) => void)({
        kind: "slot-lost",
        slot: 3,
        correlationId: "CORR-ID-SECRET",
        classification: "expected",
        security: false,
        dropped: 0,
        fix: "FIX-TEXT",
        untrustedHead: "UNTRUSTED-HEAD",
      });
      return r0.driver;
    },
  });
  const r0 = stubDriver();
  const res = await r.send(goodPath, guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env);
  assert.equal(res.status, 200, res.text);
  const j = res.json();
  assert.deepEqual(Object.keys(j).sort(), [
    "calls",
    "events",
    "id",
    "message",
    "ms",
    "reason",
    "status",
  ]);
  assert.equal(j.id, "c1");
  assert.equal(j.status, "fail");
  assert.equal(j.message, "stub says no");
  assert.equal(typeof j.ms, "number");
  assert.equal(j.reason, null);
  assert.deepEqual(j.events, [{ kind: "slot-lost", classification: "expected" }]);
  for (const leak of ["CORR-ID-SECRET", "FIX-TEXT", "UNTRUSTED-HEAD"])
    assert.equal(res.text.includes(leak), false, leak + " is in the body");
  assert.match(res.hdrs, /application\/json/i);
});

// ---- the preempts wrapper ----
const wrapperCases: {
  name: string;
  driver: { preempts: boolean; preemptsReason?: string };
  runs: boolean;
}[] = [
  { name: "the driver says preempts true", driver: { preempts: true }, runs: true },
  {
    name: "the driver says true and gives a reason too",
    driver: { preempts: true, preemptsReason: "x" },
    runs: true,
  },
  {
    name: "the reason is exactly the gate text",
    driver: { preempts: false, preemptsReason: GATE_TEXT },
    runs: true,
  },
  {
    name: "the reason is the clock-advanced text",
    driver: { preempts: false, preemptsReason: ADVANCED_TEXT },
    runs: false,
  },
  { name: "there is no reason", driver: { preempts: false }, runs: false },
  {
    name: "the reason is the gate text with a suffix",
    driver: { preempts: false, preemptsReason: GATE_TEXT + "." },
    runs: false,
  },
  {
    name: "the reason is the gate text in other case",
    driver: { preempts: false, preemptsReason: GATE_TEXT.toUpperCase() },
    runs: false,
  },
];
for (const c of wrapperCases) {
  test("preempts wrapper: " + c.name, async () => {
    const stub = stubDriver(c.driver);
    const { check, rec } = stubCheck("c1", async (make) => {
      const d = (await make()) as Json;
      await (d.invoke as (...a: unknown[]) => Promise<unknown>)("src", new Uint8Array(), {});
      await (d.validate as (...a: unknown[]) => Promise<unknown>)("src");
      return { id: "c1", status: "pass", message: "ran", ms: 1 };
    });
    const r = await rig({ checks: [check], create: () => stub.driver });
    const res = await r.send(goodPath, guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env);
    assert.equal(res.status, 200, res.text);
    const j = res.json();
    if (c.runs) {
      assert.equal(rec.seen?.preempts, true, "the suite sees preempts true");
      assert.equal(j.status, "pass");
      assert.equal(j.reason, null);
      assert.equal(stub.calls.invoke.length, 1);
    } else {
      assert.equal(j.status, "clock-advanced");
      assert.equal(j.reason, c.driver.preemptsReason ?? null);
      assert.equal(typeof j.message, "string");
      assert.equal(stub.calls.invoke.length, 0, "a verb ran on a driver whose clock advances");
      assert.equal(stub.calls.validate, 0);
      assert.equal(stub.calls.compile + stub.calls.wasmInvoke, 0);
    }
  });
}

// G4: each answer records whether every driver the route built saw a frozen clock, in a header, so the run's report can
// show the gate item without the body gaining a member.
for (const c of [
  { name: "a frozen clock", driver: { preempts: true }, header: "frozen" },
  {
    name: "the gate text as the reason",
    driver: { preempts: false, preemptsReason: GATE_TEXT },
    header: "frozen",
  },
  {
    name: "an advancing clock",
    driver: { preempts: false, preemptsReason: ADVANCED_TEXT },
    header: "advanced",
  },
]) {
  test("G4: the answer's x-w8-clock header is " + c.header + " for " + c.name, async () => {
    const { check } = stubCheck("c1");
    const r = await rig({ checks: [check], create: () => stubDriver(c.driver).driver });
    const env = guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
    const res = await r.app.fetch(
      new Request("https://front.test" + goodPath, {
        method: "POST",
        headers: { authorization: "Bearer " + GATE },
      }),
      env,
      { waitUntil: () => {} },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-w8-clock"), c.header);
  });
}

// Clocks are frozen only while a driver is built: the hosted platform freezes them at global scope and in a handler
// without I/O, and the front's probe reads them once, at construction. The real driver is built under this wrapper.
function frozenWhileBuilding<T>(build: () => T): T {
  const perf = mock.method(globalThis.performance, "now", () => 1000);
  const date = mock.method(Date, "now", () => 1_700_000_000_000);
  try {
    return build();
  } finally {
    perf.mock.restore();
    date.mock.restore();
  }
}
test("harness: clocks are frozen while a driver is built and run again afterwards", () => {
  const during: number[] = [];
  const d = frozenWhileBuilding(() => {
    during.push(performance.now());
    const t = process.hrtime.bigint();
    while (process.hrtime.bigint() - t < 6_000_000n);
    during.push(performance.now(), Date.now());
    return stubDriver().driver;
  });
  assert.ok(d);
  assert.deepEqual(during, [1000, 1000, 1_700_000_000_000]);
  const a = performance.now();
  const t = process.hrtime.bigint();
  while (process.hrtime.bigint() - t < 6_000_000n);
  assert.ok(performance.now() > a, "the clock stayed frozen after the build");
  assert.notEqual(Date.now(), 1_700_000_000_000);
});

// ---- the contract checks through the routes, on the real driver and the in-process executor ----
const budgets: FakeBudget[] = [];
const realKeys: string[] = [];
async function realRig(checks: CheckLike[]) {
  const create = await loadFront();
  return rig({
    checks,
    create: (opts) => {
      realKeys.push(opts.tenantKey as string);
      return frozenWhileBuilding(() => create(opts));
    },
  });
}
function realEnv() {
  const bud = fakeBudgetNamespace();
  budgets.push(bud);
  return {
    W8_GATE: GATE,
    W8_TENANT_ROOT: ROOT,
    W8_RUN: RUN,
    W8_UNTIL: UNTIL,
    CF_ACCOUNT_ID: ACCOUNT,
    EXECUTOR: executorNamespace(),
    BUDGET: bud.ns,
  };
}

// Anything still spinning in this process after the last test would hold the file open until the harness kills it.
after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref();
});

const bodies: string[] = [];
for (const check of contractChecks) {
  if (EXCLUDED.has(check.id)) continue;
  test("check route: " + check.id + " passes through POST /w8/check/<id>", {
    skip: skipNoJspi,
    timeout: 180_000,
  }, async () => {
    const r = await realRig(contractChecks as unknown as CheckLike[]);
    const res = await r.send("/w8/check/" + check.id + "?attempt=1", realEnv());
    bodies.push(res.text);
    assert.equal(res.status, 200, res.text);
    const j = res.json();
    assert.deepEqual(Object.keys(j).sort(), [
      "calls",
      "events",
      "id",
      "message",
      "ms",
      "reason",
      "status",
    ]);
    assert.equal(j.id, check.id);
    assert.equal(j.status, "pass", String(j.message));
    assert.ok(Array.isArray(j.events));
    for (const e of j.events as Json[])
      assert.deepEqual(Object.keys(e).sort(), ["classification", "kind"]);
    assert.equal(r.waits.length, 0, "a route called waitUntil");
  });
}

test("the cold four ran through a gated driver under keys of their own", {
  skip: skipNoJspi,
}, async () => {
  // The intercept fired: the four cold checks cannot pass without makeGated, and each builds the gated key.
  const gated = new Set<string>();
  for (const c of contractChecks) {
    if (EXCLUDED.has(c.id)) continue;
    if (realKeys.includes(await keyOf("check/" + c.id, 1, true))) gated.add(c.id);
  }
  assert.equal(gated.size, 4, "the checks that built a gated driver: " + [...gated].join(", "));
  assert.ok(ran.js > 0 && ran.wr > 0 && ran.cc > 0, "a child kind never ran behind the executor");
  assert.ok(
    budgets.some((b) => b.leases.length > 0),
    "no front leased from its BUDGET",
  );
});

test("the suite left out in process is exactly the two cpuMs checks", () => {
  const ids = new Set(contractChecks.map((c) => c.id));
  for (const id of EXCLUDED) assert.ok(ids.has(id), id + " is not a contract check");
  assert.equal(EXCLUDED.size, 2);
});

// ---- G2 and G3 ----
for (const name of COMPOSE) {
  test("compose route: " + name, { skip: skipNoJspi, timeout: 180_000 }, async () => {
    const before = realKeys.length;
    const r = await realRig([]);
    const res = await r.send("/w8/compose/" + name + "?attempt=1", realEnv());
    bodies.push(res.text);
    assert.equal(res.status, 200, res.text);
    const j = res.json();
    assert.deepEqual(Object.keys(j).sort(), [
      "calls",
      "events",
      "id",
      "message",
      "ms",
      "reason",
      "status",
    ]);
    assert.equal(j.status, "pass", String(j.message));
    assert.equal(realKeys[before], await keyOf("compose/" + name, 1));
    assert.equal(r.waits.length, 0);
  });
}

test("core route: depth 8 answers 200 with the leaf at eight frames and 508 at a ninth", {
  skip: skipNoJspi,
  timeout: 180_000,
}, async () => {
  const before = realKeys.length;
  const r = await realRig([]);
  const res = await r.send("/w8/core/depth8?attempt=1", realEnv());
  bodies.push(res.text);
  assert.equal(res.status, 200, res.text);
  const j = res.json();
  assert.deepEqual(Object.keys(j).sort(), [
    "calls",
    "events",
    "id",
    "message",
    "ms",
    "reason",
    "status",
  ]);
  assert.equal(j.status, "pass", String(j.message));
  // #622: each deploy is noted and the driver's records sit between the notes.
  const calls = j.calls as Json[];
  const notes = calls.filter((c) => typeof c.note === "string").map((c) => c.note);
  assert.ok(notes.includes("deploy e0:v answered 201"), JSON.stringify(notes));
  assert.ok(notes.includes("call n0:v answered 508"), JSON.stringify(notes));
  const records = calls.filter((c) => typeof c.note !== "string");
  assert.ok(records.length > 0, "the driver made no call record");
  for (const c of records) {
    assert.equal(typeof c.cause, "string");
    assert.equal(typeof c.totalMs, "number");
  }
  assert.ok(
    records.some((c) => c.deploy === true && c.cause === "answered" && c.code === "ok"),
    "no deploy record",
  );
  assert.equal(realKeys[before], await keyOf("core/depth8", 1));
  assert.equal(r.waits.length, 0);
});

// ---- what must not get out, and what a caller must not steer ----
test("no body or header carries the gate secret, the tenant root or the account id", async () => {
  const { check } = stubCheck("c1");
  const bad = stubCheck("c2", async () => ({ id: "c2", status: "fail", message: "no", ms: 1 }));
  const other = stubCheck("c3");
  const r = await rig({
    checks: [check, bad.check, other.check],
    create: () => stubDriver().driver,
  });
  const outs: { text: string; hdrs: string }[] = [];
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  for (const p of ["/w8/check/c1", "/w8/check/c2", "/w8/check/c3", "/w8/check/zzz", "/"])
    outs.push(await r.send(p, env()));
  outs.push(await r.send("/w8/check/c1", env(), { auth: "Bearer wrong" }));
  outs.push(await r.send("/w8/check/c1", env(), { method: "GET" }));
  outs.push(await r.send("/w8/check/c1", env(), { auth: null }));
  for (const o of outs)
    for (const secret of [GATE, ROOT, ACCOUNT])
      assert.equal(
        (o.text + o.hdrs).includes(secret),
        false,
        "a response carries " + secret.slice(0, 8),
      );
  for (const text of bodies)
    for (const secret of [GATE, ROOT, ACCOUNT])
      assert.equal(text.includes(secret), false, "a real-run body carries " + secret.slice(0, 8));
  assert.equal(r.waits.length, 0);
});

test("no request field becomes source, input, a deadline, a slot or a key", async () => {
  const stub = stubDriver();
  const { check } = stubCheck("c1", async (make) => {
    const d = (await make()) as Json;
    await (d.invoke as (...a: unknown[]) => Promise<unknown>)(
      "function invoke() { return 1; }",
      new Uint8Array(),
      { deadlineMs: 1000 },
    );
    return { id: "c1", status: "pass", message: "ok", ms: 1 };
  });
  const r = await rig({ checks: [check], create: () => stub.driver });
  const env = () => guardedEnv({ EXECUTOR: plainNs(), BUDGET: plainNs() }).env;
  const plain = await r.send("/w8/check/c1?attempt=1", env());
  const hostile = await r.send(
    "/w8/check/c1?attempt=1&source=EVIL&input=EVIL&deadlineMs=1&slot=EVIL&tenantKey=EVIL&runs=99",
    env(),
    { body: JSON.stringify({ source: "EVIL", deadlineMs: 1, slot: "EVIL", tenantKey: "EVIL" }) },
  );
  assert.equal(plain.status, 200, plain.text);
  // Serving or refusing a hostile query are both safe; serving it must change nothing.
  if (hostile.status === 200) {
    assert.equal(r.created.length, 2);
    assert.equal(r.created[1]?.tenantKey, r.created[0]?.tenantKey);
    assert.deepEqual(r.created[1]?.slots, r.created[0]?.slots);
    assert.deepEqual(stub.calls.invoke[1], stub.calls.invoke[0]);
  } else after404(hostile);
  assert.equal(JSON.stringify(r.created).includes("EVIL"), false);
  assert.equal(JSON.stringify(stub.calls.invoke).includes("EVIL"), false);
  assert.equal(r.waits.length, 0, "a route called waitUntil");
});

// ---- #621, R6: the kit notes why a session's run rejected ----
// The driver's record carries no text. The kit runs only its own fixed verbs behind the gate, so the text is the
// platform's or the kit's, and the kit may say it.
type Fn = (...a: unknown[]) => unknown;
type Ns = { idFromName: Fn; get(id: unknown): { tryAdmit: Fn; admit: Fn; cancelAdmit: Fn } };
type Sess = { run: Fn; cancel: Fn; release: Fn; [Symbol.dispose]: Fn };

// A session with private state, so a method called off its object throws, as an RPC stub's would.
class FakeSession {
  #log: unknown[][] = [];
  #run: Fn;
  constructor(run: Fn) {
    this.#run = run;
  }
  get log() {
    return this.#log;
  }
  run(...a: unknown[]) {
    this.#log.push(["run", ...a]);
    return this.#run(...a);
  }
  cancel(...a: unknown[]) {
    this.#log.push(["cancel", ...a]);
    return "cancelled";
  }
  release() {
    this.#log.push(["release"]);
    return "released";
  }
  [Symbol.dispose]() {
    this.#log.push(["dispose"]);
  }
}
function fakeExecutor(session: object, answer?: (op: string, arg: unknown) => unknown) {
  const ops: unknown[][] = [];
  const reply = (op: string) => async (arg: unknown) => {
    ops.push([op, arg]);
    return answer ? answer(op, arg) : { status: "admitted", session };
  };
  return {
    ops,
    idFromName: (name: string) => ({ name }),
    get: (_id: unknown) => ({
      tryAdmit: reply("tryAdmit"),
      admit: reply("admit"),
      cancelAdmit: (t: unknown) => {
        ops.push(["cancelAdmit", t]);
        return "gone";
      },
    }),
  };
}
const stubOf = (ns: unknown) => (ns as Ns).get((ns as Ns).idFromName("s"));
const granted = async (ns: unknown, op: "tryAdmit" | "admit" = "tryAdmit") =>
  ((await stubOf(ns)[op]({ slot: "s" })) as { status: string; session: Sess }).session;
// The rejection is held in a box: returning a hostile one from an async function would look for its "then".
async function thrownBy(f: () => unknown): Promise<{ e: unknown }> {
  try {
    await f();
  } catch (e) {
    return { e };
  }
  return assert.fail("the run did not reject");
}
const notesOf = (calls: unknown) =>
  (calls as Json[]).filter((c) => typeof c.note === "string").map((c) => c.note as string);

// Runs `body` on the executor namespace the kit handed to a check's driver, inside the request, and returns the notes.
async function throughKit(
  executor: unknown,
  body: (ns: unknown) => Promise<void>,
  gate?: Promise<void>,
) {
  let failure: unknown;
  const { check } = stubCheck("c1", async (make, o) => {
    await make();
    if (gate) await (o.makeGated as (g: Promise<void>) => unknown)(gate);
    try {
      await body(r.created.at(-1)?.executor);
    } catch (e) {
      failure = e;
    }
    return { id: "c1", status: "pass", message: "ok", ms: 1 };
  });
  const r: Rig = await rig({ checks: [check] });
  const env = guardedEnv({ EXECUTOR: executor, BUDGET: plainNs() }).env;
  const res = await r.send(goodPath, env);
  if (failure) throw failure;
  assert.equal(res.status, 200, res.text);
  return notesOf(res.json().calls);
}
const rejectingSession = (e: unknown) => new FakeSession(() => Promise.reject(e));
async function noteFor(e: unknown): Promise<string[]> {
  const session = rejectingSession(e);
  return throughKit(fakeExecutor(session), async (ns) => {
    const s = await granted(ns);
    const got = await thrownBy(() => s.run(1));
    assert.ok(got.e === e, "the driver got another rejection");
    assert.equal(session.log.length, 1, "the run never reached the session");
  });
}

for (const op of ["tryAdmit", "admit"] as const)
  test(`run note: a session granted by ${op} notes its rejected run beside the call`, async () => {
    const e = new TypeError("Network connection lost.");
    const notes = await throughKit(fakeExecutor(rejectingSession(e)), async (ns) => {
      const s = await granted(ns, op);
      assert.ok((await thrownBy(() => s.run())).e === e);
    });
    assert.deepEqual(notes, ["run rejected: TypeError: Network connection lost."]);
  });

test("run note: a run that throws synchronously is noted and passed on", async () => {
  const e = new Error("boom");
  const session = new FakeSession(() => {
    throw e;
  });
  const notes = await throughKit(fakeExecutor(session), async (ns) => {
    const s = await granted(ns);
    assert.ok((await thrownBy(() => s.run())).e === e);
  });
  assert.deepEqual(notes, ["run rejected: Error: boom"]);
});

test("run note: every run of 16 or more hex digits reads [id], in either case, and 15 stay", async () => {
  const fifteen = "0123456789abcde";
  const notes = await noteFor(
    new Error(`a 0123456789abcdef b ${"AB12".repeat(16)} c ${fifteen} d`),
  );
  assert.deepEqual(notes, [`run rejected: Error: a [id] b [id] c ${fifteen} d`]);
});

// An id across the limit: cutting first would leave a piece of it too short to be replaced.
test("run note: ids are replaced first, then the note is cut to 240 characters", async () => {
  const head = "run rejected: Error: ";
  const pad = "z".repeat(230 - head.length - 1) + " ";
  const notes = await noteFor(new Error(`${pad}${"f0".repeat(16)} ${"y".repeat(100)}`));
  const want = `${head}${pad}[id] ${"y".repeat(100)}`.slice(0, 240);
  assert.deepEqual(notes, [want]);
});

const HOSTILE_ERRORS: [string, () => unknown][] = [
  [
    "throwing getters",
    () => {
      const e = new Error("x");
      for (const k of ["name", "message"])
        Object.defineProperty(e, k, {
          get: () => {
            throw new Error("getter");
          },
        });
      return e;
    },
  ],
  [
    "a revoked Proxy",
    () => {
      const p = Proxy.revocable(new Error("x"), {});
      p.revoke();
      return p.proxy;
    },
  ],
  [
    "values that cannot become text",
    () => {
      const no = {
        toString: () => {
          throw new Error("toString");
        },
      };
      return { name: no, message: no };
    },
  ],
  ["symbols", () => ({ name: Symbol("n"), message: Symbol("m") })],
  ["null", () => null],
  ["undefined", () => undefined],
  ["a string", () => "gone"],
];
for (const [what, make] of HOSTILE_ERRORS)
  test(`run note: a hostile rejection (${what}) is noted and passed on unchanged`, async () => {
    const notes = await noteFor(make());
    assert.equal(notes.length, 1, JSON.stringify(notes));
    assert.ok(notes[0]?.startsWith("run rejected:"), notes[0]);
    assert.ok((notes[0] as string).length <= 240);
  });

test("guard: run note: answers pass through unchanged and only a rejected run is noted", async () => {
  const value = { kind: "result" };
  const session = new FakeSession(async () => value);
  const notes = await throughKit(fakeExecutor(session), async (ns) => {
    const s = await granted(ns);
    assert.ok((await s.run(1, 2, 3, 4, 5)) === value);
    assert.deepEqual(session.log, [["run", 1, 2, 3, 4, 5]]);
  });
  assert.deepEqual(notes, []);
});

test("guard: run note: admit answers that grant nothing pass as they are and are not noted", async () => {
  const answers = [
    { status: "busy" },
    { status: "backoff" },
    { status: "unavailable", reason: "backoff" },
    "odd",
    null,
  ];
  let next: unknown;
  const executor = fakeExecutor({}, () => next);
  const notes = await throughKit(executor, async (ns) => {
    for (const a of answers)
      for (const op of ["tryAdmit", "admit"] as const) {
        next = a;
        assert.ok((await stubOf(ns)[op](op)) === a, `${op}: ${JSON.stringify(a)}`);
      }
    assert.equal(await stubOf(ns).cancelAdmit("ticket-1"), "gone");
  });
  assert.equal(executor.ops.length, answers.length * 2 + 1, "a call did not reach the namespace");
  assert.deepEqual(executor.ops.at(-1), ["cancelAdmit", "ticket-1"]);
  assert.deepEqual(notes, []);
});

test("guard: run note: cancel, release and disposal reach the session", async () => {
  const session = new FakeSession(async () => 1);
  await throughKit(fakeExecutor(session), async (ns) => {
    const s = await granted(ns);
    assert.equal(await s.cancel("t1"), "cancelled");
    assert.equal(await s.release(), "released");
    s[Symbol.dispose]();
  });
  assert.deepEqual(session.log, [["cancel", "t1"], ["release"], ["dispose"]]);
});

test("guard: run note: disposing a session that has no disposer does not throw", async () => {
  await throughKit(fakeExecutor({ run() {}, cancel() {}, release() {} }), async (ns) => {
    const s = await granted(ns);
    s[Symbol.dispose]?.();
  });
});

test("run note: the gated driver notes a rejected run, after its gate opens", async () => {
  const e = new Error("gated boom");
  const session = rejectingSession(e);
  let open: () => void = () => {};
  const gate = new Promise<void>((res) => {
    open = res;
  });
  const notes = await throughKit(
    fakeExecutor(session),
    async (ns) => {
      const s = await granted(ns);
      const got = thrownBy(() => s.run());
      await new Promise((res) => setTimeout(res, 10));
      assert.equal(session.log.length, 0, "the run passed a closed gate");
      open();
      assert.ok((await got).e === e);
      assert.equal(await s.cancel("t"), "cancelled");
      assert.equal(await s.release(), "released");
      s[Symbol.dispose]();
    },
    gate,
  );
  assert.deepEqual(notes, ["run rejected: Error: gated boom"]);
  assert.deepEqual(session.log, [["run"], ["cancel", "t"], ["release"], ["dispose"]]);
});

test("run note: a measurement's driver notes a rejected run", async () => {
  const e = new Error("measured boom");
  let runs = 0;
  const r = await rig({
    create: (opts) => ({
      ...stubDriver().driver,
      invoke: async () => {
        const s = await granted(opts.executor);
        runs++;
        assert.ok((await thrownBy(() => s.run())).e === e);
        return { ok: false, error: { code: "host-error" } };
      },
    }),
  });
  const env = guardedEnv({ EXECUTOR: fakeExecutor(rejectingSession(e)), BUDGET: plainNs() }).env;
  const res = await r.send("/w8/measure/m7", env);
  assert.equal(res.status, 200, res.text);
  assert.ok(runs > 0, "the measurement never ran");
  assert.deepEqual(
    notesOf(res.json().calls),
    Array(runs).fill("run rejected: Error: measured boom"),
  );
});

test("run note: with the real driver the note carries the text and the call record does not", async () => {
  const create = await loadFront();
  let runs = 0;
  const fake = fakeNamespace({
    run: () => {
      runs++;
      throw new Error("Isolate exceeded its memory limit and was reset.");
    },
  });
  let outcome: unknown;
  const { check } = stubCheck("c1", async (make) => {
    const d = await make();
    outcome = await (d.invoke as Fn)("function invoke() {}", new Uint8Array(), {
      deadlineMs: 5000,
    });
    return { id: "c1", status: "pass", message: "ok", ms: 1 };
  });
  const r = await rig({
    checks: [check],
    create: (opts) => frozenWhileBuilding(() => create(opts)),
  });
  const env = guardedEnv({ EXECUTOR: fake.ns, BUDGET: fakeBudgetNamespace().ns }).env;
  const res = await r.send(goodPath, env);
  assert.equal(res.status, 200, res.text);
  assert.equal(runs, 1, "the rejecting run was never reached");
  assert.equal((outcome as { error?: { code?: string } }).error?.code, "host-error");
  const calls = res.json().calls as Json[];
  const records = calls.filter((c) => typeof c.note !== "string");
  assert.equal(records.length, 1);
  assert.equal(records[0]?.cause, "run-rejected");
  assert.equal((records[0]?.rejection as Json | undefined)?.category, "memory-limit");
  assert.ok(!JSON.stringify(records).includes("Isolate"), "the record carries the error's text");
  assert.deepEqual(notesOf(calls), [
    "run rejected: Error: Isolate exceeded its memory limit and was reset.",
  ]);
});

// ---- #621: the kit notes why an admit call rejected ----
// The driver drops the error of a rejected tryAdmit or admit, so only the kit can say it.
const ADMITS = ["tryAdmit", "admit"] as const;
type AdmitOp = (typeof ADMITS)[number];

// The notes of one admit call that rejects with `e`, after checking that the driver's side got that same value.
async function admitNoteFor(op: AdmitOp, e: unknown): Promise<string[]> {
  const executor = fakeExecutor({}, () => {
    throw e;
  });
  return throughKit(executor, async (ns) => {
    let sentAtOnce = 0;
    const got = await thrownBy(() => {
      const p = stubOf(ns)[op]({ slot: "s" });
      sentAtOnce = executor.ops.length;
      return p;
    });
    assert.ok(got.e === e, "the driver got another rejection");
    assert.deepEqual(executor.ops, [[op, { slot: "s" }]], "the call never reached the namespace");
    // The kit must not shift the timing of the failure it is used to find.
    assert.equal(sentAtOnce, 1, "the kit delayed the call");
  });
}

for (const op of ADMITS) {
  test(`admit note: a rejected ${op} is noted and passed on`, async () => {
    const notes = await admitNoteFor(op, new TypeError("Network connection lost."));
    assert.deepEqual(notes, [`admit rejected: ${op}: TypeError: Network connection lost.`]);
  });

  test(`admit note: a ${op} that throws synchronously is noted and passed on`, async () => {
    const e = new Error("boom");
    let calls = 0;
    const fail = () => {
      calls++;
      throw e;
    };
    const executor = {
      idFromName: (name: string) => ({ name }),
      get: () => ({ tryAdmit: fail, admit: fail, cancelAdmit: () => {} }),
    };
    const notes = await throughKit(executor, async (ns) => {
      assert.ok((await thrownBy(() => stubOf(ns)[op]({}))).e === e);
    });
    assert.equal(calls, 1, "the call never reached the namespace");
    assert.deepEqual(notes, [`admit rejected: ${op}: Error: boom`]);
  });
}

test("admit note: every run of 16 or more hex digits reads [id], and 15 stay", async () => {
  const fifteen = "0123456789abcde";
  const notes = await admitNoteFor(
    "tryAdmit",
    new Error(`a 0123456789abcdef b ${"AB12".repeat(16)} c ${fifteen} d`),
  );
  assert.deepEqual(notes, [`admit rejected: tryAdmit: Error: a [id] b [id] c ${fifteen} d`]);
});

// An id across the limit, as for the run note.
test("admit note: ids are replaced first, then the note is cut to 240 characters", async () => {
  const head = "admit rejected: admit: Error: ";
  const pad = "z".repeat(230 - head.length - 1) + " ";
  const notes = await admitNoteFor(
    "admit",
    new Error(`${pad}${"f0".repeat(16)} ${"y".repeat(100)}`),
  );
  assert.deepEqual(notes, [`${head}${pad}[id] ${"y".repeat(100)}`.slice(0, 240)]);
});

for (const [what, make] of HOSTILE_ERRORS)
  test(`admit note: a hostile rejection (${what}) is noted and passed on unchanged`, async () => {
    const notes = await admitNoteFor("tryAdmit", make());
    assert.equal(notes.length, 1, JSON.stringify(notes));
    assert.ok(notes[0]?.startsWith("admit rejected: tryAdmit:"), notes[0]);
    assert.ok((notes[0] as string).length <= 240);
  });

test("admit note: the gated driver notes a rejected tryAdmit", async () => {
  const e = new Error("gated boom");
  const executor = fakeExecutor({}, () => {
    throw e;
  });
  // throughKit leaves the gated driver's namespace last.
  const notes = await throughKit(
    executor,
    async (ns) => {
      assert.ok((await thrownBy(() => stubOf(ns).tryAdmit({}))).e === e);
    },
    new Promise<void>(() => {}),
  );
  assert.equal(executor.ops.length, 1, "the call never reached the namespace");
  assert.deepEqual(notes, ["admit rejected: tryAdmit: Error: gated boom"]);
});

test("admit note: a measurement's driver notes a rejected tryAdmit", async () => {
  const e = new Error("measured boom");
  let rejected = 0;
  const r = await rig({
    create: (opts) => ({
      ...stubDriver().driver,
      invoke: async () => {
        assert.ok((await thrownBy(() => stubOf(opts.executor).tryAdmit({}))).e === e);
        rejected++;
        return { ok: false, error: { code: "host-error" } };
      },
    }),
  });
  const executor = fakeExecutor({}, () => {
    throw e;
  });
  const env = guardedEnv({ EXECUTOR: executor, BUDGET: plainNs() }).env;
  const res = await r.send("/w8/measure/m7", env);
  assert.equal(res.status, 200, res.text);
  assert.ok(rejected > 0, "the measurement never ran");
  assert.deepEqual(
    notesOf(res.json().calls),
    Array(rejected).fill("admit rejected: tryAdmit: Error: measured boom"),
  );
});

// A busy tryAdmit sends the driver to the queued admit, so both calls are reached through it.
for (const op of ADMITS)
  test(`admit note: with the real driver a rejected ${op} is noted and the record's cause stays admit-rpc-failed`, async () => {
    const create = await loadFront();
    let rejected = 0;
    const reject = () => {
      rejected++;
      throw new Error("Durable Object reset because its code was updated.");
    };
    const fake = fakeNamespace(
      op === "tryAdmit" ? { tryAdmit: reject } : { tryAdmit: () => BUSY, admit: reject },
    );
    let outcome: unknown;
    const { check } = stubCheck("c1", async (make) => {
      const d = await make();
      outcome = await (d.invoke as Fn)("function invoke() {}", new Uint8Array(), {
        deadlineMs: 5000,
      });
      return { id: "c1", status: "pass", message: "ok", ms: 1 };
    });
    const r = await rig({
      checks: [check],
      create: (opts) => frozenWhileBuilding(() => create(opts)),
    });
    const env = guardedEnv({ EXECUTOR: fake.ns, BUDGET: fakeBudgetNamespace().ns }).env;
    const res = await r.send(goodPath, env);
    assert.equal(res.status, 200, res.text);
    assert.equal(rejected, 1, "the rejecting call was never reached");
    assert.equal((outcome as { error?: { code?: string } }).error?.code, "unavailable");
    const calls = res.json().calls as Json[];
    const records = calls.filter((c) => typeof c.note !== "string");
    assert.equal(records.length, 1);
    assert.equal(records[0]?.cause, "admit-rpc-failed");
    assert.ok(!JSON.stringify(records).includes("updated"), "the record carries the error's text");
    assert.deepEqual(notesOf(calls), [
      `admit rejected: ${op}: Error: Durable Object reset because its code was updated.`,
    ]);
  });
