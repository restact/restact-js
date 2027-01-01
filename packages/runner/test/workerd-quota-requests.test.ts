// One local workerd isolate and real Budget objects. The executor refuses admission once, so the
// first HTTP request ends during a lease. No child is loaded and no service outside the test is used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { ensureGen, PKG } from "./helpers.ts";
import { closure, loadScan, stripped } from "./workerd-ship-helpers.ts";

const bindings = `
import { DurableObject, RpcTarget, waitUntil } from "cloudflare:workers";
import { createWorkerdDriver, defineBudget } from "./src/workerd/index.ts";

export class Budget extends defineBudget({DurableObject}) {
  async granted() {
    return (await this.ctx.storage.get("budget")).grantedMs;
  }
  async lease(req) {
    if (req.figureMs === 6000) await new Promise(resolve => setTimeout(resolve, 250));
    return super.lease(req);
  }
}
`;
const front =
  bindings +
  `
let driver;
let calls = 0;
const executor = {
  idFromName: name => name,
  get: () => ({
    async tryAdmit() {
      if (calls === 1) {
        await new Promise(resolve => setTimeout(resolve, 40));
        return { status: "unavailable" };
      }
      return { status: "admitted", session: {
        run: () => ({kind: "result", value: {ok:true, value:new Uint8Array()}}),
        release() {}, cancel() {},
      }};
    }
  })
};
export default {
  async fetch(req, env) {
    driver ??= createWorkerdDriver({
      executor, RpcTarget, waitUntil, uncontained: true, tenantKey: "x".repeat(32), onEvent() {},
      budget: {namespace: env.BUDGET, childSecondsPerDay: 100, childSecondsPerTenantPerDay: 6},
    });
    const tenant = new URL(req.url).pathname.slice(1);
    const tree = {token: "t" + ++calls, tenant};
    const out = await driver.invoke("source", new Uint8Array(), {deadlineMs: 3000, tree});
    return new Response(calls + " " + (out.ok ? "ok" : out.error.code));
  }
};
`;

async function withWorker(worker: string, check: (mf: Miniflare) => Promise<void>) {
  ensureGen();
  const { files } = closure(await loadScan(), ["src/workerd/index.ts"]);
  const module = (path: string, contents: string) => ({
    type: "ESModule" as const,
    path: `/quota/${path}`,
    contents,
  });
  const mf = new Miniflare({
    modulesRoot: "/quota",
    modules: [
      module("worker.js", worker),
      ...Array.from(files.keys(), (path) => {
        const file = join(PKG, path);
        return module(path, path.endsWith(".ts") ? stripped(file) : readFileSync(file, "utf8"));
      }),
    ],
    compatibilityDate: "2026-07-01",
    cf: false,
    telemetry: { enabled: false },
    durableObjects: { BUDGET: { className: "Budget", useSQLite: true } },
  });
  try {
    await check(mf);
  } finally {
    await mf.dispose();
  }
}

test(
  "a lease outlives its first request and a new lease uses the next request's stub",
  {
    timeout: 30_000,
  },
  () =>
    withWorker(front, async (mf) => {
      const call = async (letter: string) =>
        (await mf.dispatchFetch(`http://localhost/${letter.repeat(16)}`)).text();
      assert.equal(await call("a"), "1 unavailable");
      assert.equal(await call("a"), "2 ok");
      assert.equal(await call("a"), "3 quota");
      assert.equal(await call("b"), "4 ok");
    }),
);

// Delay the outbound refunds until after the burst response. With no waitUntil workerd cancels the
// timers and the next request reads at least four reservations (132 s) from each durable counter.
const burst =
  bindings +
  `
const tenant = "a".repeat(16);
const names = new Set();
let returned = 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/counts") {
      for (let i=0; i<100 && returned<2; i++) await wait(20);
      const counts = [];
      for (const name of names)
        counts.push(await env.BUDGET.get(env.BUDGET.idFromName(name)).granted());
      return Response.json(counts);
    }
    const namespace = {
      idFromName(name) { names.add(name); return env.BUDGET.idFromName(name); },
      get(id) {
        const stub = env.BUDGET.get(id);
        return {
          lease: req => stub.lease(req),
          async give(req) {
            await wait(150);
            await stub.give(req);
            returned++;
          }
        };
      }
    };
    let started = 0;
    let resume;
    const all = new Promise(resolve => { resume = resolve; });
    const executor = {
      idFromName: name => name,
      get: () => ({ tryAdmit: () => ({ status: "admitted", session: {
        async run() {
          if (++started === 4) resume();
          await all;
          return {kind:"result",value:{ok:true,value:new Uint8Array()}};
        },
        release() {}, cancel() {},
      }})})
    };
    const driver = createWorkerdDriver({
      executor, RpcTarget, waitUntil, uncontained:true, onEvent() {},
      budget: {namespace, childSecondsPerDay:10000, childSecondsPerTenantPerDay:3600}
    });
    const results = await Promise.all(Array.from({length:4}, (_, i) =>
      driver.invoke("source", new Uint8Array(), {deadlineMs:30000,tree:{token:"t"+i,tenant}})));
    return new Response(results.every(r => r.ok) ? "ok" : "failed");
  }
};
`;

test("a burst credits both durable counters after the request ends", { timeout: 45_000 }, () =>
  withWorker(burst, async (mf) => {
    const url = await mf.ready;
    assert.equal(await (await fetch(url)).text(), "ok");
    const counts = (await (await fetch(new URL("counts", url))).json()) as number[];
    assert.equal(counts.length, 2);
    for (const ms of counts) {
      // The ledger keeps one reservation plus a unit (43 s). The four short runs are charged too.
      assert.ok(ms >= 43_004 && ms < 100_000, JSON.stringify(counts));
    }
  }),
);
