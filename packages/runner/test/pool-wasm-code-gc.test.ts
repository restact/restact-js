// Node's V8 13.6 can end the process while wasm code is freed (nodejs/node#66366), so createPool turns wasm code GC off
// there, before its first worker. These watch the real createPool with v8.setFlagsFromString replaced.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import v8 from "node:v8";
import workerThreads, { type Worker, type WorkerOptions } from "node:worker_threads";
import { jspiAvailable } from "../src/suspend.ts";
import { bytes, ok, text, verb } from "./invoke-helpers.ts";
import { pollutedAsync } from "./pollute.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const FLAG = "--no-wasm-code-gc";
const AFFECTED = "13.6.233.17-node.66";

type Opts = Parameters<typeof makePool>[0] & {
  keepV8Flags?: unknown;
  maxRunningPerKey?: number;
  __childSlots?: boolean;
};
const make = (opts: Opts) => makePool(opts as Parameters<typeof makePool>[0]);

// Runs `use` on a host that reports this V8 version, with the flag calls recorded and not applied.
async function watched(version: string, use: (seen: string[]) => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const versions = Object.getOwnPropertyDescriptor(process, "versions") as PropertyDescriptor;
  const { setFlagsFromString } = v8;
  const RealWorker = workerThreads.Worker;
  Object.defineProperty(process, "versions", {
    ...versions,
    value: { ...process.versions, v8: version },
  });
  v8.setFlagsFromString = (flags: string) => void seen.push(flags);
  workerThreads.Worker = class extends RealWorker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      seen.push("worker");
      super(filename, options);
    }
  } as typeof Worker;
  syncBuiltinESMExports();
  try {
    await use(seen);
    return seen;
  } finally {
    Object.defineProperty(process, "versions", versions);
    v8.setFlagsFromString = setFlagsFromString;
    workerThreads.Worker = RealWorker;
    syncBuiltinESMExports();
  }
}

// The flag calls a createPool makes, with no call run on it.
const flagsOf = (version: string, opts: Opts = {}) =>
  watched(version, async () => {
    const pool = await make(opts);
    await pool.close();
  });

test("on V8 13.6 the flag is set once, before the first worker is constructed", async () => {
  const seen = await watched(AFFECTED, async (seen) => {
    const pool = await make({ size: 1 });
    try {
      assert.deepEqual(seen, [FLAG], "set at construction");
      const out = await pool.invoke(verb("return 'ran'"), bytes(""), { deadlineMs: D });
      assert.equal(text(ok(out)), "ran");
    } finally {
      await pool.close();
    }
  });
  assert.equal(seen[0], FLAG);
  assert.ok(seen.includes("worker"), "no worker was observed");
  assert.equal(seen.filter((s) => s === FLAG).length, 1);
});

for (const version of ["12.4.254.21-node.57", "14.6.202.34-node.58", "13.60.1"])
  test(`on V8 ${version} no flag is set`, async () => {
    assert.deepEqual(await flagsOf(version), []);
  });

test("keepV8Flags true leaves the flags alone", async () => {
  assert.deepEqual(await flagsOf(AFFECTED, { keepV8Flags: true }), []);
});

for (const keepV8Flags of [false, undefined])
  test(`keepV8Flags ${keepV8Flags} sets the flag`, async () => {
    assert.deepEqual(await flagsOf(AFFECTED, { keepV8Flags }), [FLAG]);
  });

for (const keepV8Flags of ["yes", 1, null])
  test(`keepV8Flags ${JSON.stringify(keepV8Flags)} is a TypeError and sets nothing`, async () => {
    const seen = await watched(AFFECTED, async () => {
      await assert.rejects(make({ keepV8Flags }), {
        name: "TypeError",
        message: "keepV8Flags must be a boolean",
      });
    });
    assert.deepEqual(seen, []);
  });

test("a createPool refused for another option sets nothing", async () => {
  const seen = await watched(AFFECTED, async () => {
    await assert.rejects(make({ size: 1, maxRunningPerKey: 2 }), RangeError);
    await assert.rejects(make({ maxQueuedBytes: 1 }), RangeError);
    await assert.rejects(make({ maxWorkers: Number.POSITIVE_INFINITY }), RangeError);
  });
  assert.deepEqual(seen, []);
});

test("an inherited keepV8Flags is not read, as with the other options", async () => {
  const seen = await pollutedAsync("keepV8Flags", true, () => flagsOf(AFFECTED));
  assert.deepEqual(seen, [FLAG]);
});

test("child-process slots set no flag in the host", {
  skip: !jspiAvailable() && "child slots need JSPI",
}, async () => {
  assert.deepEqual(await flagsOf(AFFECTED, { __childSlots: true }), []);
});

// V8 flags cannot be read back, so a child traces the collections V8 starts while a pool runs a verb.
const collections = (keepV8Flags: boolean) => {
  const src = new URL("../src/node/index.ts", import.meta.url).href;
  const r = spawnSync(
    process.execPath,
    [
      "--trace-wasm-code-gc",
      "--stress-wasm-code-gc",
      "-e",
      `const { createPool } = await import(${JSON.stringify(src)});
const pool = createPool({ size: 1, keepV8Flags: ${keepV8Flags} });
console.log("pool made");
for (let i = 0; i < 3; i++) {
  const out = await pool.invoke("function invoke() { return 'ran'; }", new Uint8Array(), { deadlineMs: ${D} });
  if (!out.ok) throw new Error(out.error.message);
}
await pool.close();
console.log("pool closed");`,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  const [, after = ""] = r.stdout.split("pool made");
  assert.match(after, /pool closed/);
  return after.match(/Triggering GC/g)?.length ?? 0;
};
test("on a real V8 13.6 no wasm code is collected once a pool is made", {
  skip: !process.versions.v8.startsWith("13.6.") && "needs V8 13.6",
}, () => {
  assert.equal(collections(false), 0);
  assert.ok(collections(true) > 0, "the control saw no collection");
});
