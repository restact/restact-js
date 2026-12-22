// A worker starts with V8's default young generation limit, which lets per-call garbage grow its heap by hundreds of
// MB (#820). These read the limits back from the workers a pool really starts.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { after, before, test } from "node:test";
import workerThreads, {
  type ResourceLimits,
  Worker,
  type WorkerOptions,
} from "node:worker_threads";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const RealWorker = Worker;

// Read at "online": the limits are filled in by the running thread, and are gone once it has exited.
const limitsOf = (w: Worker) =>
  new Promise<ResourceLimits>((resolve, reject) => {
    w.once("online", () => resolve({ ...w.resourceLimits }));
    w.once("error", reject);
    w.once("exit", () => reject(new Error("the worker exited before it was online")));
  });

const started: Promise<ResourceLimits>[] = [];
let limits: ResourceLimits[] = [];
let answer = "";

before(async () => {
  workerThreads.Worker = class extends RealWorker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      super(filename, options);
      started.push(limitsOf(this));
    }
  };
  syncBuiltinESMExports();
  try {
    // One warm worker that exits on its first call, so the pool also starts a replacement.
    const pool = await makePool({ size: 1, __crashFirstWorker: true });
    try {
      const lost = await pool.invoke(verb("return 'never'"), bytes(""), { deadlineMs: D });
      assert.equal(fail(lost).code, "host-error");
      // A worker blocked in an import does not count against `size`, so the second call starts one above it.
      let release!: (b: Uint8Array) => void;
      let blocked!: () => void;
      const inImport = new Promise<void>((r) => {
        blocked = r;
      });
      const held = pool.invoke(verb("return compose('v', '')"), bytes(""), {
        deadlineMs: D,
        imports: {
          compose: {
            invoke: () =>
              new Promise<Uint8Array>((r) => {
                release = r;
                blocked();
              }),
          },
        },
      });
      await inImport;
      answer = text(
        ok(await pool.invoke(verb("return 'above size'"), bytes(""), { deadlineMs: D })),
      );
      release(bytes("released"));
      assert.equal(text(ok(await held)), "released");
      limits = await Promise.all(started);
    } finally {
      await pool.close();
    }
  } finally {
    workerThreads.Worker = RealWorker;
    syncBuiltinESMExports();
  }
});

let plain: Worker;
let plainLimits: ResourceLimits;
before(async () => {
  plain = new RealWorker("setInterval(() => {}, 1000)", { eval: true });
  plainLimits = await limitsOf(plain);
});
after(async () => {
  await plain.terminate();
});

// The first worker, its replacement and one above `size`.
const assertIntercepted = () =>
  assert.ok(limits.length >= 3, `the pool started ${limits.length} observed workers, expected 3`);

test("every worker a pool starts caps its young generation at 16 MB", () => {
  assertIntercepted();
  assert.deepEqual(
    limits.map((l) => l.maxYoungGenerationSizeMb),
    limits.map(() => 16),
  );
});

test("the cap leaves a pool worker's other resource limits at Node's defaults", () => {
  assertIntercepted();
  const others = (l: ResourceLimits) => ({
    maxOldGenerationSizeMb: l.maxOldGenerationSizeMb,
    stackSizeMb: l.stackSizeMb,
    codeRangeSizeMb: l.codeRangeSizeMb,
  });
  for (const l of limits) assert.deepEqual(others(l), others(plainLimits));
});

test("a call on the capped pool succeeds", () => {
  assert.equal(answer, "above size");
});
