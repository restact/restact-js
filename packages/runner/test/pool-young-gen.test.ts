// A pool worker's young generation limit is 16 MB when the host memory is over 1 GiB, and V8's default up to that
// (#820). Host memory is process.constrainedMemory() when it is above 0 and below os.totalmem(), else os.totalmem().
// These pin both numbers and read the limits back from the workers a pool really starts.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { after, before, test } from "node:test";
import workerThreads, {
  type ResourceLimits,
  Worker,
  type WorkerOptions,
} from "node:worker_threads";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const GiB = 1024 ** 3;
const RealWorker = Worker;

// Read at "online": the limits are filled in by the running thread, and are gone once it has exited.
const limitsOf = (w: Worker) =>
  new Promise<ResourceLimits>((resolve, reject) => {
    w.once("online", () => resolve({ ...w.resourceLimits }));
    w.once("error", reject);
    w.once("exit", () => reject(new Error("the worker exited before it was online")));
  });

type Pool = Awaited<ReturnType<typeof makePool>>;

// Runs `use` on a pool that sees this much memory, and returns the limits of every worker the pool started.
async function observed(
  { constrained, total }: { constrained: number; total: number },
  opts: Parameters<typeof makePool>[0],
  use: (pool: Pool) => Promise<void>,
): Promise<ResourceLimits[]> {
  const started: Promise<ResourceLimits>[] = [];
  const { constrainedMemory } = process;
  const { totalmem } = os;
  process.constrainedMemory = () => constrained;
  os.totalmem = () => total;
  workerThreads.Worker = class extends RealWorker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      super(filename, options);
      const limits = limitsOf(this);
      limits.catch(() => {}); // reported by the await below, unless `use` has already failed
      started.push(limits);
    }
  };
  syncBuiltinESMExports();
  try {
    const pool = await makePool(opts);
    try {
      await use(pool);
      return await Promise.all(started);
    } finally {
      await pool.close();
    }
  } finally {
    process.constrainedMemory = constrainedMemory;
    os.totalmem = totalmem;
    workerThreads.Worker = RealWorker;
    syncBuiltinESMExports();
  }
}

let limits: ResourceLimits[] = [];
let answer = "";

before(async () => {
  // One warm worker that exits on its first call, so the pool also starts a replacement.
  const opts = { size: 1, __crashFirstWorker: true };
  limits = await observed({ constrained: 0, total: 8 * GiB }, opts, async (pool) => {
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
    const early = held.then((o) =>
      assert.fail(`the held call ended before its import: ${JSON.stringify(o)}`),
    );
    await Promise.race([inImport, early]);
    answer = text(ok(await pool.invoke(verb("return 'above size'"), bytes(""), { deadlineMs: D })));
    release(bytes("released"));
    assert.equal(text(ok(await held)), "released");
  });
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

// `constrained` is 0, or a huge number, where nothing limits the process.
const memory = [
  { host: "a 512 MiB limit", constrained: GiB / 2, total: 8 * GiB, capped: false },
  { host: "a 1 GiB limit", constrained: GiB, total: 8 * GiB, capped: false },
  { host: "1 GiB and no limit", constrained: 0, total: GiB, capped: false },
  { host: "1 GiB and a limit of 2 ** 64", constrained: 2 ** 64, total: GiB, capped: false },
  { host: "a limit 1 byte over 1 GiB", constrained: GiB + 1, total: 8 * GiB, capped: true },
  { host: "8 GiB and no limit", constrained: 0, total: 8 * GiB, capped: true },
  { host: "8 GiB and a limit of 2 ** 64", constrained: 2 ** 64, total: 8 * GiB, capped: true },
];

for (const { host, capped, ...seen } of memory) {
  const title = capped ? "caps at 16 MB" : "keeps V8's limits";
  test(`a pool worker on ${host} ${title}`, async () => {
    const workers = await observed(seen, { size: 1 }, async (pool) => {
      ok(await pool.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    });
    const expected = capped ? { ...plainLimits, maxYoungGenerationSizeMb: 16 } : plainLimits;
    assert.deepEqual(workers, [expected]);
  });
}
