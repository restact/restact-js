import assert from "node:assert/strict";
import { it } from "node:test";
import { createPool, createRunner } from "../../runner/src/node/index.ts";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { calls, composeStub, prog } from "./compose.helpers.ts";
import { type CallInit, type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, discovery, putPolicy } from "./deploy.helpers.ts";
import { put, putFn, putFnPublic } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { fn, gate, nrig } from "./native.helpers.ts";
import { backendOf } from "./secrets.helpers.ts";
import { at } from "./siteChecks.helpers.ts";
import { deployWasm, fixture } from "./wasm.helpers.ts";
import { dep, durableLedger, KEY, PATH, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const FIELD = "Restact-Compute-Units";
const TOKEN = "invocation-compute-units";
const headers = { Prefer: "restact-compute-units" };
const agent = { sub: "alice", claims: { act: "service" } };
const get = (r: Rig, as: CallInit["as"] = "alice", path = "/a:v") =>
  r.call("GET", path, { as, headers });
function check(res: Response, units: number | null, status = 200) {
  assert.equal(res.status, status);
  assert.equal(res.headers.get(FIELD), units === null ? null : String(units));
  if (units !== null) assert.equal(res.headers.get("cache-control"), "no-store");
}

function meter(units: (src: string) => unknown = () => 7) {
  const stub = composeStub();
  return {
    ...stub,
    computeUnits: true,
    httpFrames: true,
    async invoke(...args: Parameters<typeof stub.invoke>) {
      const out = await stub.invoke(...args);
      return { ...out, computeUnits: units(args[0]) as number };
    },
  };
}

it("discovery and CORS require a measuring driver and an authenticated host", async () => {
  for (const [r, want] of [
    [rig(), false],
    [rig({ runner: meter(), configured: false }), false],
    [rig({ runner: meter() }), true],
  ] as const) {
    const doc = await (await discovery(r, "alice")).json();
    assert.equal(doc.service.features.includes(TOKEN), want);
    assert.equal(r.core.cors.exposeHeaders.includes(FIELD), want);
    assert.ok(r.core.cors.allowHeaders.includes("Prefer"));
  }
});

it("only a preference token opts in, and GET, HEAD and 304 keep the validator", async () => {
  const r = rig({ runner: meter() });
  await putFnPublic(r, "a:v", { src: prog(["out", "answer"]) });
  check(await r.call("GET", "/a:v", { as: "alice" }), null);
  for (const prefer of [
    "",
    "restact-compute-units=no",
    "x-restact-compute-units",
    'other="a, restact-compute-units, b"',
    "other; restact-compute-units",
  ]) {
    const res = await r.call("GET", "/a:v", { as: "alice", headers: { prefer } });
    check(res, null);
    assert.equal(res.headers.get("cache-control"), "private, no-cache");
  }
  const res = await r.call("GET", "/a:v", {
    as: "alice",
    headers: { prefer: 'other="x,y", RESTACT-COMPUTE-UNITS' },
  });
  check(res, 7);
  assert.equal(await res.text(), "answer");
  const tag = res.headers.get("etag");
  assert.ok(tag);
  const head = await r.call("HEAD", "/a:v", { as: "alice", headers });
  check(head, 7);
  assert.equal(head.headers.get("etag"), tag);
  assert.equal(await head.text(), "");
  check(
    await r.call("GET", "/a:v", { as: "alice", headers: { ...headers, "if-none-match": tag } }),
    7,
    304,
  );
  check(
    await r.call("GET", "/a:v", { as: "alice", headers: { ...headers, "if-match": tag } }),
    null,
    412,
  );
  check(await get(r, "bob"), null);
  check(await get(r, null), null);
});

it("sums repeated children once each and withholds the whole number on a missing or unsafe count", async () => {
  const child = prog(["out", "leaf"]);
  let n: unknown = 11;
  const r = rig({ runner: meter((src) => (src === child ? n : 5)) });
  await putFn(r, "b:v", { src: child });
  await putFn(r, "a:v", { src: prog(["call", "b:v", { times: 2 }]), query: calls("b:v") });
  check(await get(r), 27);
  for (n of [undefined, NaN, -1, 0.1, "4", Number.MAX_SAFE_INTEGER]) check(await get(r), null);
  n = 0;
  check(await get(r), 5);
});

it("checks the original caller against every definition and only a direct operator can see a mixed tree", async () => {
  const r = rig({ runner: meter(), operator: (p) => p.sub === "carol", objectBinding: "implicit" });
  const res = await deploy(r, "b:v", {
    as: "bob",
    kind: "function",
    query: "exec=public",
    src: prog(["out", "ok"]),
  });
  assert.equal(res.status, 201);
  await putFnPublic(r, "a:v", { src: prog(["call", "b:v"]), query: calls("b:v") });
  check(await get(r), null);
  check(await get(r, "bob"), null);
  check(await get(r, "carol"), 14);
  check(await get(r, { ...agent, sub: "carol" }), null);
});

it("a delegated owner must be able to replace the code and may not borrow authority", async () => {
  const r = rig({ runner: meter(), runsAsOwner: true, objectBinding: "implicit" });
  await putFnPublic(r, "a:v", { src: prog() });
  check(await get(r, agent), 7);
  assert.equal((await putPolicy(r, "/a:v", { write: ["sub:bob"] })).status, 200);
  check(await get(r, agent), null);
  check(await get(r, "bob"), null);
  await putFnPublic(r, "b:v", { src: prog(), query: "runs_as=owner" });
  check(await get(r, agent, "/b:v"), null);
  check(await get(r, "alice", "/b:v"), 7);
  check(await get(r, "bob", "/b:v"), null);
});

it("a caught child failure withholds a successful parent's report", async () => {
  const runner = meter();
  const r = rig({ runner });
  await putFn(r, "b:v", { src: prog(["err", "trap", "secret", true]) });
  await putFn(r, "a:v", { src: prog(["call", "b:v", { mode: "catch" }]), query: calls("b:v") });
  check(await get(r), null);
  assert.equal(runner.calls.length, 2);
});

it("checks a delegated owner's write authority on children too", async () => {
  const r = rig({ runner: meter() });
  await putFn(r, "b:v", { src: prog() });
  await putFn(r, "a:v", { src: prog(["call", "b:v"]), query: calls("b:v") });
  check(await get(r, agent), 14);
  assert.equal((await putPolicy(r, "/b:v", { write: ["sub:bob"] })).status, 200);
  check(await get(r, agent), null);
  check(await get(r), 14);
});

it("slow delegated checks wait until the parent has finished and run once per definition", async () => {
  const started = gate();
  const release = gate();
  const parent = prog(["call", "b:v", { times: 2 }]);
  let finished = false;
  let armed = false;
  let reads = 0;
  const r = rig({
    runner: meter((src) => {
      if (src === parent) finished = true;
      return 7;
    }),
    objectBinding: "strict",
    objects: (inner) => ({
      ...inner,
      async getAccess(path, opts) {
        if (armed) {
          reads++;
          started.open();
          await release.p;
        }
        return (inner.getAccess ?? inner.getObject).call(inner, path, opts);
      },
    }),
  });
  await putFn(r, "b:v", { src: prog(["out", "leaf"]) });
  await putFn(r, "a:v", { src: parent, query: calls("b:v") });
  armed = true;
  const plain = await r.call("GET", "/a:v", { as: agent });
  check(plain, null);
  assert.equal(reads, 0);
  finished = false;
  const reported = get(r, agent);
  await Promise.race([started.p, reported]);
  const finishedAtFirstRead = finished;
  release.open();
  const res = await reported;
  check(res, 21);
  assert.equal(await res.text(), await plain.text());
  assert.equal(finishedAtFirstRead, true);
  assert.equal(reads, 2);
});

it("a native child leaves the tree unmeasured even with a common owner", async () => {
  const r = nrig([fn("b:v", () => new Uint8Array(), { owner: "alice" })], { runner: meter() });
  await putFn(r, "a:v", { src: prog(["call", "b:v"]), query: calls("b:v") });
  check(await get(r), null);
});

it("keeps the report out of the idempotency ledger", async () => {
  const runner = meter();
  const { ledger, accepts } = recordingLedger();
  const r = rig({ runner, idempotency: { ledger } });
  await put(r, "a:v", { src: prog(["out", "ok"]) });
  const send = () =>
    r.call("POST", "/a:v", {
      as: "alice",
      body: "x",
      headers: { ...headers, "idempotency-key": "k" },
    });
  check(await send(), 7);
  const stored = accepts[0]?.result;
  assert.ok(stored);
  assert.equal(new Headers(stored.headers).get(FIELD), null);
  check(await send(), null);
  assert.equal(runner.calls.length, 1);
});

it("a site replacement in a child suppresses the total, a check alone does not", async () => {
  for (const replace of [true, false]) {
    const r = rig({
      runner: meter(),
      siteChecks: [at("b:v", () => ({ accept: () => true, ...(replace ? { input: [1] } : {}) }))],
    });
    await putFn(r, "b:v", { src: prog(["out", "[]"]) });
    await putFn(r, "a:v", { src: prog(["call", "b:v"]), query: calls("b:v") });
    check(await get(r), replace ? null : 14);
  }
});

it("the real pool sums exclusive ticks across calls, including repeated invocations", async (t) => {
  const pool = createPool({ size: 2 });
  const runner = createRunner({ asyncImports: false });
  t.after(() => pool.close());
  t.after(() => runner.close());
  const work = "for(let i=0;i<200000;i++) {}";
  const child = verb(`${work}return 'x'`);
  const parent = verb(`${work}compose('b:v','');return compose('b:v','')`);
  const count = async (src: string) => {
    const o = await runner.invoke(src, new Uint8Array(), {
      deadlineMs: 20000,
      imports: { compose: { invoke: () => new TextEncoder().encode("x") } },
    });
    assert.ok(o.ok && o.computeUnits);
    return o.computeUnits;
  };
  const r = rig({ runner: pool });
  await putFn(r, "b:v", { src: child });
  await putFn(r, "a:v", { src: parent, query: `${calls("b:v")}&wall_ms=30000` });
  check(await get(r), (await count(parent)) + 2 * (await count(child)));
});

it("HTTP accessors replace cache directives, redirects retain Location and errors disclose nothing", async () => {
  const r = rig({ runner: meter(), httpVerbs: {}, accessors: true });
  await putFn(r, "resource:get", {
    query: "http=true",
    src: prog(["res", "field", "Cache-Control", "must-revalidate"], ["out", "ok"]),
  });
  check(await get(r, "alice", "/resource"), 7);
  await put(r, "a:v", {
    query: "http=true&redirects=same-origin",
    src: prog(["res", "status", 303], ["res", "field", "Location", "/dest"]),
  });
  const redirect = await r.call("POST", "/a:v", { as: "alice", headers });
  check(redirect, 7, 303);
  assert.equal(redirect.headers.get("location"), "/dest");
  await putFn(r, "b:v", { query: "http=true", src: prog(["res", "status", 404]) });
  check(await get(r, "alice", "/b:v"), null, 404);
  await putFn(r, "c:v", { query: "http=true", src: prog(["res", "field", FIELD, "99"]) });
  check(await get(r, "alice", "/c:v"), null, 500);
});

it("a verified delivery with an owner credential never gets a report", async () => {
  const runner = meter();
  const r = rig({
    runner,
    httpVerbs: {},
    secrets: { backend: backendOf() },
    webhooks: { ledger: durableLedger() },
  });
  await putRef(r);
  assert.equal((await dep(r)).status, 201);
  const body = "test";
  const sig = signed("github", KEY, new TextEncoder().encode(body));
  check(await r.call("POST", PATH, { as: "alice", body, headers: { ...headers, ...sig } }), null);
  assert.equal(runner.calls.length, 1);
});

it("a component in a script tree has no tick count, even on a measuring pool", async (t) => {
  const pool = createPool({ size: 2 });
  t.after(() => pool.close());
  const r = rig({ runner: pool });
  const res = await deployWasm(r, "w:v", { src: fixture("probe"), kind: "function" });
  assert.equal(res.status, 201, await res.clone().text());
  await put(r, "a:v", {
    src: verb("return compose('w:v', '\\u0000hi')"),
    query: `${calls("w:v")}&wall_ms=30000`,
  });
  const out = await r.call("POST", "/a:v", { as: "alice", headers });
  check(out, null);
  assert.equal(await out.text(), "hi");
});
