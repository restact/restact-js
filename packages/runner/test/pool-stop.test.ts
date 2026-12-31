// A pool worker blocked in the import bridge leaves when the flag holds a stop, without reading a reply that is
// queued on its port (ADR 0023 section 7). The real worker.ts runs here without terminate(), as the pool's
// end() does it: the stop first, then the wake.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { compileModules } from "../src/load.ts";
import { REPLY, STOP } from "../src/node/flag.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, verb } from "./invoke-helpers.ts";

async function stopAfterBridge(stores: number[]) {
  const gen = ensureGen();
  const modules = await compileModules({
    bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))),
  });
  const ch = new MessageChannel();
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  const w = new Worker(new URL("../src/node/worker.ts", import.meta.url), {
    workerData: {
      modules,
      memoryCeiling: 64 * 1024 * 1024,
      sab,
      port: ch.port2,
      crash: false,
      late: false,
    },
    transferList: [ch.port2],
  });
  const seen: string[] = [];
  const exited = new Promise<number>((resolve) => w.on("exit", resolve));
  w.on("error", () => {});
  w.on("message", (m: { t: string; id?: number }) => {
    seen.push(m.t);
    if (m.t !== "bridge") return;
    // A reply is queued on the port, then the flag takes the stores in order, then the wake.
    ch.port1.postMessage({ k: "ok", id: m.id, v: { tag: "text", val: "x" } });
    for (const s of stores) Atomics.store(flag, 0, s);
    Atomics.notify(flag, 0);
  });
  w.postMessage({
    kind: "run",
    source: verb("return String(obj.get('a'))"),
    input: bytes(""),
    log: false,
    ms: 20_000,
  });
  const timer = setTimeout(() => void w.terminate(), 15_000);
  try {
    const code = await exited;
    return { code, seen };
  } finally {
    clearTimeout(timer);
    ch.port1.close();
  }
}

test("a stop stored after a queued reply ends the worker with exit 0 and no done", async () => {
  const { code, seen } = await stopAfterBridge([STOP]);
  assert.equal(code, 0);
  assert.ok(seen.includes("bridge"));
  assert.ok(!seen.includes("done"), seen.join());
});

test("a stop that overwrites a stored reply before the wake ends the worker", async () => {
  const { code, seen } = await stopAfterBridge([REPLY, STOP]);
  assert.equal(code, 0);
  assert.ok(!seen.includes("done"), seen.join());
});
