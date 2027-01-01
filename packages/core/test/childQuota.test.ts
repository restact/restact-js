// The driver's daily child-time refusal is the server's word. No runner text goes on the wire.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MARK,
  MAY_HAVE_WRITTEN,
  minted,
  NOTHING_RAN,
  SURFACES,
  viaHttp,
} from "./clientTexts.helpers.ts";
import { act, composeRig, post, prog, put as putChild } from "./compose.helpers.ts";
import { flush, gate, until } from "./deadline.helpers.ts";
import { deploy, ROUTE, rig, SRC, stored } from "./deploy.helpers.ts";
import { assertProblem, stubRunner } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { deployWasm, envelope, steerStore, wasmRig } from "./wasm.helpers.ts";

const quota = () => minted("quota", MARK, { retryAfterMs: 60_000 });
const cause = "the caller's daily child-time quota cannot cover this call";
const detail = `${cause}; ${NOTHING_RAN}`;

async function refused(res: Response) {
  const b = await assertProblem(res, 429, "quota");
  assert.equal(b.detail, detail);
  assert.equal(res.headers.get("retry-after"), "30");
  assert.ok(!JSON.stringify(b).includes(MARK));
}

for (const [name, ask] of SURFACES) {
  test(`${name} maps a driver quota, and only a minted one, to 429`, async () => {
    const r = rig({ mcp: true });
    await put(r, "a:v");
    r.stub.handler = quota;
    const a = await ask(r, "a:v");
    assert.equal(a.status, 429);
    assert.equal(a.code, "quota");
    assert.equal(a.detail, detail);
    assert.equal(a.retryAfter, ask === viaHttp ? "30" : null);
    assert.ok(!a.raw.includes(MARK));
    r.stub.handler = () => ({
      ok: false,
      error: { code: "quota", message: "guest", minted: false },
    });
    const b = await ask(r, "a:v");
    assert.equal(b.status, 422);
    assert.equal(b.code, "invalid-input");
    assert.equal(b.retryAfter, null);
  });
}

test("a parent passing on a child's 429 cannot claim nothing ran", async () => {
  const r = composeRig();
  await putChild(r, "c:v", { src: prog(["err", "quota", MARK, true]) });
  await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
  const res = await post(r, "p:v");
  const b = await assertProblem(res, 429, "quota");
  assert.equal(b.detail, `${cause}; ${MAY_HAVE_WRITTEN}`);
  assert.equal(res.headers.get("retry-after"), null);
});

test("JS validation and Wasm compilation refuse a deploy without writing", async () => {
  const r = rig({
    runner: Object.assign(stubRunner(), { preempts: true, validate: async () => quota() }),
  });
  await refused(await deploy(r, ROUTE, { as: "alice", src: SRC }));
  assert.deepEqual(await stored(r), []);
  const w = wasmRig();
  w.wasm.next = quota;
  await refused(await deployWasm(w, ROUTE));
  assert.deepEqual(await stored(w), []);
});

test("a Wasm run and a cold build both report the quota", async () => {
  const store = steerStore();
  const r = wasmRig({ artifacts: store.wrap });
  assert.equal((await deployWasm(r, ROUTE)).status, 201);
  const call = () => r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
  r.wasm.run = quota;
  await refused(await call());
  store.mode = "miss";
  r.wasm.next = quota;
  await refused(await call());
  assert.equal(r.wasm.invokes.length, 1);
});

test("a shared build refused for one tenant lets a different tenant build under its own quota", async () => {
  const store = steerStore();
  const r = wasmRig({ artifacts: store.wrap });
  assert.equal((await deployWasm(r, ROUTE, { query: "exec=public" })).status, 201);
  store.mode = "miss";
  const hold = gate();
  r.wasm.next = async () => {
    await hold.p;
    return quota();
  };
  const call = (as: string) => r.call("POST", `/${ROUTE}`, { as, body: "x" });
  const first = call("alice");
  await until(() => r.wasm.compiles.length === 2, "the cold build started");
  const second = call("bob");
  await until(() => store.gets.length >= 2, "the second caller checked the cache");
  await flush();
  assert.equal(r.wasm.compiles.length, 2);
  r.wasm.next = () => envelope();
  hold.open();
  await refused(await first);
  assert.equal((await second).status, 200);
  const tenants = r.wasm.compileTrees.map((t) => (t as { tenant: string }).tenant);
  assert.equal(tenants.length, 3);
  assert.notEqual(tenants[1], tenants[2]);
  assert.equal(r.wasm.invokes.length, 1);
});
