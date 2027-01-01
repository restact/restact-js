// A thread worker is sent a wasm build's compiled modules once, keeps one wasm verbs object for its life, and
// still runs every call on a fresh guest.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { wasmRunner } from "../gen/integrity.js";
import { compileModules } from "../src/load.ts";
import type { Pool } from "../src/node/pool.ts";
import { createThreadFactory } from "../src/node/thread.ts";
import type { WorkerJob } from "../src/scheduler.ts";
import { encodeRun } from "../src/wasmFrame.ts";
import { ensureGen } from "./helpers.ts";
import { within } from "./inprocess-jspi-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const b = (...xs: number[]) => new Uint8Array(xs);

type Sent = { worker: Worker; op: string; mods: boolean };
// Sees every wasm job posted to a thread. `failNext` makes the next one throw instead of leaving.
async function spying(fn: (sent: Sent[], failNext: () => void) => Promise<void>) {
  const real = Worker.prototype.postMessage;
  const sent: Sent[] = [];
  let fail = false;
  Worker.prototype.postMessage = function (this: Worker, ...a: Parameters<typeof real>) {
    const wasm = (a[0] as { wasm?: { op: string; mods?: object } }).wasm;
    if (wasm && fail) {
      fail = false;
      throw new Error("test: the post fails");
    }
    if (wasm) sent.push({ worker: this, op: wasm.op, mods: wasm.mods !== undefined });
    return real.apply(this, a);
  };
  try {
    await fn(sent, () => {
      fail = true;
    });
  } finally {
    Worker.prototype.postMessage = real;
  }
}
const shape = (sent: Sent[]) => sent.map((s) => `${s.op}${s.mods ? "+mods" : ""}`);

async function probeOn(p: Pool) {
  const c = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok, JSON.stringify(!c.ok && c.error));
  return (input: Uint8Array, fuel = 100_000_000, deadlineMs = 20_000) =>
    p.wasmVerbs.invoke(c.value.artifact, input, {
      expectedSha256: c.value.artifactSha256,
      fuel,
      memoryBytes: 32 * MiB,
      deadlineMs,
    });
}
const pool1 = async () => (await makePool({ size: 1 })) as unknown as Pool;

test("a worker is sent each build's modules once, across compiles and runs", async () => {
  await spying(async (sent) => {
    const p = await pool1();
    try {
      const run = await probeOn(p);
      assert.ok((await p.wasmVerbs.compile(fixture("identity"), { recompile: false })).ok);
      for (let i = 0; i < 3; i++) assert.ok((await run(b(0))).ok);
      assert.deepEqual(shape(sent), ["compile+mods", "compile", "run+mods", "run", "run"]);
      assert.equal(new Set(sent.map((s) => s.worker)).size, 1);
    } finally {
      await p.close();
    }
  });
});

test("a replacement worker is sent the modules again", async () => {
  await spying(async (sent) => {
    const p = await pool1();
    try {
      const run = await probeOn(p);
      assert.ok((await run(b(0))).ok);
      const hung = await run(b(1), 100_000_000_000, 1_500);
      assert.equal(!hung.ok && hung.error.code, "timeout");
      assert.ok((await run(b(0))).ok, "the pool must stay responsive");
      assert.deepEqual(shape(sent), ["compile+mods", "run+mods", "run", "run+mods"]);
      assert.equal(sent[1]?.worker, sent[2]?.worker);
      assert.notEqual(sent[3]?.worker, sent[2]?.worker);
    } finally {
      await p.close();
    }
  });
});

// The executor is driven directly: through the pool a failed post may also cost the worker, which hides a
// record taken before the post succeeded.
test("a post that throws records nothing, and a build never received is unavailable", async () => {
  const gen = ensureGen();
  const source = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
  const runner = await compileModules(source);
  const mods = await compileModules(source, wasmRunner);
  const p = await pool1();
  const c = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
  await p.close();
  assert.ok(c.ok, JSON.stringify(!c.ok && c.error));
  const { artifact, artifactSha256: expectedSha256 } = c.value;
  const call = { expectedSha256, fuel: 100_000_000, memoryBytes: 32 * MiB };
  // The same header check the pool makes before a job exists.
  encodeRun({
    hash: expectedSha256,
    fuel: call.fuel,
    memory: call.memoryBytes,
    artifact,
    input: b(0),
  });
  const job = (op: "run" | "compile", withMods: boolean): WorkerJob => ({
    kind: "run",
    source: "",
    input: b(0, 7),
    log: false,
    ms: 20_000,
    wasm: { op, cap: 2 * MiB, bytes: artifact, call, ...(withMods && { mods }) },
  });

  await spying(async (sent, failNext) => {
    const seams = {
      crashNext: false,
      lateNext: false,
      extraNext: false,
      exitInImportNext: false,
      breachNext: false,
      crashSecondJob: false,
      jobsSent: 0,
      failStarts: 0,
      lateEndMs: 0,
    };
    const ex = createThreadFactory({
      modules: () => runner,
      memoryCeiling: 512 * MiB,
      maxTicks: undefined,
      seams,
    }).start(0);
    let done: (o: unknown) => void = () => {};
    ex.onMessage((m) => {
      const r = m as { t: string; outcome?: unknown };
      if (r.t === "done") done(r.outcome);
    });
    const outcomeOf = async (j: WorkerJob) => {
      const got = new Promise<unknown>((r) => {
        done = r;
      });
      ex.send(j);
      return (await within(got, 25_000)) as {
        ok: boolean;
        value?: Uint8Array;
        error?: { code: string };
      };
    };
    try {
      await ex.ready;
      failNext();
      assert.throws(() => ex.send(job("run", true)), /the post fails/);
      for (let i = 0; i < 2; i++) assert.deepEqual((await outcomeOf(job("run", true))).value, b(7));
      assert.deepEqual(shape(sent), ["run+mods", "run"]);
      assert.equal((await outcomeOf(job("compile", false))).error?.code, "unavailable");
    } finally {
      ex.end();
      await within(ex.ended, 5_000);
    }
  });
});

// One worker serves all of these, so anything kept with its wasm verbs would show in a later call.
test("successive runs in one worker share no memory, fuel or minted codes", async () => {
  await spying(async (sent) => {
    const p = await pool1();
    try {
      const run = await probeOn(p);
      const value = async (o: ReturnType<typeof run>) => {
        const r = await o;
        assert.ok(r.ok, JSON.stringify(!r.ok && r.error));
        return r.value;
      };
      // Byte 9 grows the memory to the cap and returns its size.
      const pages = await value(run(b(9)));
      assert.deepEqual(await value(run(b(9))), pages);
      assert.deepEqual(await value(run(b(8))), b(1, 0, 0, 0));
      const spent = await run(b(1), 1_000_000);
      assert.equal(!spent.ok && spent.error.code, "cpu-budget");
      assert.equal(!spent.ok && spent.error.minted, true);
      // Byte 4 forges the code the run before it was given.
      const forged = await run(b(4));
      assert.equal(!forged.ok && forged.error.code, "invalid-input");
      assert.equal(!forged.ok && forged.error.minted, false);
      assert.deepEqual(await value(run(b(8))), b(1, 0, 0, 0));
      assert.equal(new Set(sent.map((s) => s.worker)).size, 1);
    } finally {
      await p.close();
    }
  });
});

// A worker has its own globals, so what a test plants there comes from a preload that the workers of a child inherit.
async function planted(plant: string) {
  ensureGen();
  const preload = `import { getEnvironmentData, isMainThread } from "node:worker_threads";
if (!isMainThread) { ${plant} }`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL("fixtures/pool-one-worker.ts", import.meta.url)),
    ],
    { timeout: 90_000 },
  );
  return JSON.parse(stdout) as { codes: string[]; counts: number[] };
}

test("a job without modules takes none from the worker's Object.prototype", async () => {
  const { codes } = await planted(
    `Object.defineProperty(Object.prototype, "mods", { get() { throw new Error("inherited"); } });`,
  );
  assert.deepEqual(codes, ["ok", "ok", "ok", "ok"]);
});

// A runner lists its source's module names when it loads a build and never again, so a worker that made a runner for
// each job would list them for each job.
test("a worker loads each build once and serves later jobs from it", async () => {
  const { codes, counts } = await planted(`const keys = Object.keys;
Object.keys = (o) => {
  const names = keys(o);
  if (names.some((n) => n.startsWith("wasm_") && o[n] instanceof WebAssembly.Module))
    Atomics.add(getEnvironmentData("count"), 0, 1);
  return names;
};`);
  assert.deepEqual(codes, ["ok", "ok", "ok", "ok"]);
  const [compile1 = 0, compile2, run1 = 0, run2] = counts;
  assert.ok(compile1 > 0 && run1 > compile1, `the loads are not seen: ${counts}`);
  assert.deepEqual([compile2, run2], [compile1, run1]);
});
