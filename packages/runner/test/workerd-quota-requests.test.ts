// One local workerd isolate and real Budget objects. The executor refuses admission once, so the
// first HTTP request ends during a lease. No child is loaded and no service outside the test is used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { ensureGen, PKG } from "./helpers.ts";
import { closure, loadScan, stripped } from "./workerd-ship-helpers.ts";

const worker = `
import { DurableObject, RpcTarget, waitUntil } from "cloudflare:workers";
import { createWorkerdDriver, defineBudget } from "./src/workerd/index.ts";

export class Budget extends defineBudget({DurableObject}) {
  async lease(req) {
    if (req.figureMs === 6000) await new Promise(resolve => setTimeout(resolve, 250));
    return super.lease(req);
  }
}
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

test("a lease outlives its first request and a new lease uses the next request's stub", {
  timeout: 30_000,
}, async () => {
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
    const call = async (letter: string) =>
      (await mf.dispatchFetch(`http://localhost/${letter.repeat(16)}`)).text();
    assert.equal(await call("a"), "1 unavailable");
    assert.equal(await call("a"), "2 ok");
    assert.equal(await call("a"), "3 quota");
    assert.equal(await call("b"), "4 ok");
  } finally {
    await mf.dispose();
  }
});
