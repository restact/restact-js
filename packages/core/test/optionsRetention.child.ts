// Run by optionsRetention.test.ts under --expose-gc: whether the Request of an answered verb call can still be reached
// when the runner or driver kept that call's options, or a finished deadline's async context when its `done` was kept. argv[2] names the case.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as turn } from "node:timers/promises";
import { startDeadline } from "../src/deadline.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { BASE, type StubCall, stubRunner } from "./helpers.ts";
import { deployWasm, fakeWasm, wasmRig } from "./wasm.helpers.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");

const ROUNDS = 20;

type Kept = { imports?: unknown; pin?: Request };
const kept: Kept[] = [];
const keep = (o: object) => {
  const opts = o as Kept;
  // The imports are how a call reaches its own request; a holder that drops them holds nothing of it.
  delete opts.imports;
  kept.push(opts);
};

// Plain functions, not the stubs' recording ones: nothing but `kept` may hold what the core handed over.
async function script(): Promise<Rig> {
  const runner = Object.assign(stubRunner(), { preempts: true });
  const r = rig({ runner });
  assert.equal((await deploy(r, "k:v", { as: "alice" })).status, 201);
  runner.invoke = (_source: string, _input: Uint8Array, opts: StubCall["opts"]) => {
    keep(opts);
    return Promise.resolve({ ok: true as const, value: new Uint8Array() });
  };
  return r;
}

async function component(): Promise<Rig> {
  const wasm = fakeWasm();
  wasm.invoke = (_artifact, _input, opts) => {
    keep(opts);
    return Promise.resolve({ ok: true as const, value: new Uint8Array() });
  };
  const r = wasmRig({ wasm });
  assert.equal((await deployWasm(r, "k:v")).status, 201);
  return r;
}

const context = new AsyncLocalStorage<object>();

// The request lives only in this frame, so after it returns only what the core handed out can reach it.
async function call(r: Rig, pinned: boolean) {
  const req = new Request(`http://localhost${BASE}/act/k:v`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-as": "alice" },
    body: "{}",
  });
  // A host that keeps the request in its async context: whatever the core starts, a timer included, captures it.
  const res = await context.run(req, () => r.core.fetch(req, {}, `${BASE}/act/k:v`));
  assert.equal(res.status, 200, await res.text());
  assert.equal(kept.length, 1, "the call kept its options");
  // The control: the same holder, made to reach the request, so a collected request above means something.
  if (pinned) (kept[0] as Kept).pin = req;
  return new WeakRef(req);
}

// What a site check's kept result reaches of a deadline once judging is over.
const dones: (() => void)[] = [];
function finished() {
  const held = {};
  const { done } = context.run(held, () => startDeadline(60_000));
  done();
  dones.push(done);
  return new WeakRef<object>(held);
}

const which = process.argv[2];
const ref =
  which === "done"
    ? finished()
    : await call(
        await (which?.startsWith("wasm") ? component() : script()),
        which?.endsWith("pinned") === true,
      );
let alive = true;
for (let i = 0; i < ROUNDS && alive; i++) {
  await turn();
  gc();
  // A WeakRef holds its target until the job that last looked at it ends.
  await turn();
  alive = ref.deref() !== undefined;
}
process.stdout.write(JSON.stringify({ alive, kept: kept.length + dones.length }));
