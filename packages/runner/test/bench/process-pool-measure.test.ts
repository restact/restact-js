// Slice 7, task 12 (7m2): the measurements of the process pool (ADR 0024 Consequences and slice 9's sizing note). A probe,
// not a gate: it lives under test/bench, which the package's test entry never runs. One test() per measurement, named
// "P<n> ...", so a line can select one (P1 is one test per start: "P1 start <k>"):
//   pnpm build   (once: the children run the dist entry production spawns, never the src one)
//   RESTACT_PROOF_LIVE=1 node --test --test-name-pattern '^P2 ' test/bench/process-pool-measure.test.ts
// Every pool here starts with the real startup proof, which grows memory to its limit, so the file refuses to load without
// RESTACT_PROOF_LIVE=1. Only the maintainer's lines run this file; CI sets the variable and never runs test/bench.
// The leg comes from RESTACT_MEASURE_PRESET (none, bubblewrap or uid; none when unset). bubblewrap needs RESTACT_BWRAP=1 and
// uid needs RESTACT_UID=1 in the line, and uid runs only in the container line. RESTACT_MEASURE_SMOKE=1 cuts P2 and P3 to
// SMOKE_SAMPLES. Each test prints one JSON line through t.diagnostic: { id, node, arch, preset, observed }.
//
// Bounds, by construction:
//  - At most one pool open at a time; each is closed in finally, and every child the factory spawned is group-killed there
//    (the public createProcessPool gives no handle, so P1, P2 and P4 rely on close()).
//  - Every loop has a fixed bound, every call a deadline, every wait a limit. A test's own timeout is under a host line's
//    300 s; a line that selects several tests is bounded by its own timeout.
//  - No file is created. P1 resets the memory.peak reading of its own cgroup, for its own descriptor.
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { type TestContext, test } from "node:test";
import type * as Executors from "../../src/node/process/executor.ts";
import type * as Pools from "../../src/node/process/pool.ts";
import type * as NodeProof from "../../src/node/process/proof.ts";
import type * as Spawn from "../../src/node/process/spawn.ts";
import type * as Proof from "../../src/process/proof.ts";
import type { Executor, ExecutorFactory, WorkerJob } from "../../src/scheduler.ts";

const MiB = 1024 * 1024;

// ---- the knobs: every limit, count and timeout --------------------------------------------------------------------------

const SMOKE = process.env.RESTACT_MEASURE_SMOKE === "1";
const SMOKE_SAMPLES = 3; // P2's and P3's samples under SMOKE
const MEMORY_LIMIT_BYTES = 896 * MiB; // every pool's memoryLimitBytes, the smallest allowed
const SIZE = 2; // P1, P2, P3 and P5: the pool's size
const MAX_PROCESSES = 3; // and its maxProcesses
const P1_STARTS = 5; // pool starts in P1, one test each
const P2_INVOKES = SMOKE ? SMOKE_SAMPLES : 50; // P2's invokes in a row
const P3_SAMPLES = SMOKE ? SMOKE_SAMPLES : 20; // P3's jobs
const P5_STARTS = 20; // the executor starts P5 times
const P5_MAX_INVOKES = 30; // the most invokes P5 makes to get them
const DEPTH = 8; // P4's composition depth below the root call
const TREE_SIZE = 8; // P4's size
const TREE_MAX_PROCESSES = 9; // P4's maxProcesses: one child per level
const P4_RUNS = 5; // P4's trees
const CALL_MS = 10_000; // a single invoke's deadline
const TREE_MS = 20_000; // a tree's deadline
const SPARES_MS = 20_000; // the wait for the pool's spares to be ready again
const ENDED_MS = 10_000; // P3's wait for a job's executor to end
const POLL_MS = 10; // how often a wait looks again
const REAP_MS = 2_000; // the wait for a killed child's exit
const TEST_MS = 270_000; // one test's timeout, under a host line's 300 s
const UID_BASE = Number(process.env.RESTACT_UID_BASE ?? "100000"); // the uid preset's range start

const ECHO = "function invoke(input) { return input; }";
const NEST = "function invoke(input) { return compose('v', ''); }";
const LEAF = "function invoke(input) { return 'leaf'; }";
const OPTS = { timeout: TEST_MS };

// ---- the leg --------------------------------------------------------------------------------------------------------------

// A dist older than the source or the generated integrity file would measure code nobody ships, so it is refused.
function assertDistFresh(): void {
  const pkg = new URL("../../", import.meta.url);
  const entry = new URL("dist/node/process/child.js", pkg);
  assert.ok(existsSync(entry), "dist/node/process/child.js is missing: run pnpm build");
  let newest = statSync(new URL("gen/integrity.js", pkg)).mtimeMs;
  for (const name of readdirSync(new URL("src/", pkg), { recursive: true })) {
    const st = statSync(new URL("src/" + name, pkg));
    if (st.isFile()) newest = Math.max(newest, st.mtimeMs);
  }
  assert.ok(
    statSync(entry).mtimeMs >= newest,
    "dist is older than src or gen/integrity.js: run pnpm build",
  );
}
assertDistFresh();
async function dist<T>(rel: string): Promise<T> {
  return (await import(new URL("../../dist/" + rel, import.meta.url).href)) as T;
}
const pools = await dist<typeof Pools>("node/process/pool.js");
const executors = await dist<typeof Executors>("node/process/executor.js");
const spawnMod = await dist<typeof Spawn>("node/process/spawn.js");
const nodeProof = await dist<typeof NodeProof>("node/process/proof.js");
const proofMod = await dist<typeof Proof>("process/proof.js");

type PresetName = "none" | "bubblewrap" | "uid";
const PRESET: PresetName = ((): PresetName => {
  const v = process.env.RESTACT_MEASURE_PRESET ?? "none";
  assert.ok(
    v === "none" || v === "bubblewrap" || v === "uid",
    "RESTACT_MEASURE_PRESET is none, bubblewrap or uid",
  );
  // The legs that start a sandbox or another uid are opted into by the line, as the package's own tests are.
  if (v === "bubblewrap")
    assert.equal(process.env.RESTACT_BWRAP, "1", "the bubblewrap leg needs RESTACT_BWRAP=1");
  if (v === "uid") assert.equal(process.env.RESTACT_UID, "1", "the uid leg needs RESTACT_UID=1");
  assert.equal(
    process.env.RESTACT_PROOF_LIVE,
    "1",
    "every pool here runs the growing startup proof: set RESTACT_PROOF_LIVE=1",
  );
  return v;
})();

function poolOptions(size: number, maxProcesses: number): Record<string, unknown> {
  const leg =
    PRESET === "none"
      ? { uncontained: true }
      : PRESET === "bubblewrap"
        ? { launcher: "bubblewrap" }
        : { launcher: "uid", uidBase: UID_BASE };
  return { ...leg, memoryLimitBytes: MEMORY_LIMIT_BYTES, size, maxProcesses };
}

// ---- helpers ----------------------------------------------------------------------------------------------------------------

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const round = (n: number): number => Math.round(n * 100) / 100;

function stats(values: number[]): Record<string, number> | null {
  if (values.length === 0) return null;
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number): number => round(v[Math.max(0, Math.ceil(q * v.length) - 1)] as number);
  return { n: v.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

function emit(t: TestContext, id: string, observed: unknown): void {
  t.diagnostic(
    JSON.stringify({ id, node: process.version, arch: process.arch, preset: PRESET, observed }),
  );
}

async function until(
  cond: () => boolean,
  ms: number,
  signal: AbortSignal,
  what: string,
): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    signal.throwIfAborted();
    assert.ok(performance.now() < end, what + " did not happen in " + String(ms) + " ms");
    await new Promise<void>((r) => setTimeout(r, POLL_MS));
  }
}

const sparesReady = (p: Pools.ProcessPool, n: number, signal: AbortSignal): Promise<void> =>
  until(() => p.executors.spare >= n, SPARES_MS, signal, String(n) + " ready spares");

async function invokeOk(
  p: Pools.ProcessPool,
  source: string,
  input: Uint8Array,
): Promise<Uint8Array> {
  const o = await p.invoke(source, input, { deadlineMs: CALL_MS });
  assert.ok(o.ok, "the invoke failed: " + JSON.stringify(o));
  return o.value;
}

// ---- P1: start ------------------------------------------------------------------------------------------------------------

// The cgroup's memory.peak: the whole scope or container, the test runner's Node processes and page cache included. A write
// to an open memory.peak resets the peak that descriptor reads (Linux 6.12 and later); where it is refused, the reading is
// the running maximum since the cgroup began.
function openPeak(): { read(): Record<string, unknown>; close(): void } {
  const line = readFileSync("/proc/self/cgroup", "utf8")
    .split("\n")
    .find((l) => l.startsWith("0::"));
  const dir = "/sys/fs/cgroup" + (line?.slice(3) ?? "");
  const file = dir.replace(/\/$/, "") + "/memory.peak";
  let fd: number | undefined;
  let reset = false;
  try {
    fd = openSync(file, "r+");
    writeSync(fd, "reset\n");
    reset = true;
  } catch {
    // read-only cgroupfs or an older kernel
  }
  const readMiB = (): number | null => {
    try {
      if (fd === undefined || !reset) return round(Number(readFileSync(file, "utf8")) / MiB);
      const buf = Buffer.alloc(64);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return round(Number(buf.toString("utf8", 0, n)) / MiB);
    } catch {
      return null;
    }
  };
  return {
    read: () => ({
      peakMiB: readMiB(),
      peakIs: reset ? "since reset before this start" : "running maximum of the cgroup",
    }),
    close() {
      if (fd !== undefined) closeSync(fd);
    },
  };
}

for (let k = 1; k <= P1_STARTS; k++) {
  test(
    "P1 start " + String(k) + ": createProcessPool to resolved, and the cgroup's memory.peak",
    OPTS,
    async (t) => {
      const peak = openPeak();
      let pool: Pools.ProcessPool | undefined;
      try {
        const t0 = performance.now();
        pool = await pools.createProcessPool(poolOptions(SIZE, MAX_PROCESSES));
        const startMs = performance.now() - t0;
        const atResolve = peak.read();
        await sparesReady(pool, SIZE, t.signal);
        const warmMs = performance.now() - t0;
        emit(t, "P1", {
          start: k,
          startMs: round(startMs),
          sparesReadyMs: round(warmMs),
          atResolve,
          atSparesReady: peak.read(),
        });
      } finally {
        try {
          await pool?.close();
        } finally {
          peak.close();
        }
      }
    },
  );
}

// ---- P2: frames -----------------------------------------------------------------------------------------------------------

test("P2 frames: JS echo invokes in a row on a started pool, spares warm", OPTS, async (t) => {
  const pool = await pools.createProcessPool(poolOptions(SIZE, MAX_PROCESSES));
  try {
    const walls: number[] = [];
    const refills: number[] = [];
    const input = enc("abc");
    for (let i = 0; i < P2_INVOKES; i++) {
      // A replacement child starts when a job is sent, so its start overlaps that job's wall. This wait is the rest of that
      // start; the first sample follows the pool's own start.
      const w0 = performance.now();
      await sparesReady(pool, SIZE, t.signal);
      refills.push(performance.now() - w0);
      const t0 = performance.now();
      const out = await invokeOk(pool, ECHO, input);
      walls.push(performance.now() - t0);
      assert.equal(out.length, input.length);
    }
    emit(t, "P2", { inputBytes: input.length, wallMs: stats(walls), refillWaitMs: stats(refills) });
  } finally {
    await pool.close();
  }
});

// ---- P3 and P5: a pool through startPool, its factory wrapped --------------------------------------------------------------

type FactoryInput = Parameters<typeof Executors.createProcessFactory>[0];
type Probe = {
  endMs: number[]; // from a job's done to its executor's ended
  identifyMs: number[];
  afterHelloMs: number[];
  hasAfterHello: boolean;
  spawned: Spawn.Spawned[];
};

// Times what the real factory does and changes none of it. identify is the executor's own default (identifyByProc), which
// is not exported: the same two calls.
function wrapFactory(probe: Probe): (i: FactoryInput) => ExecutorFactory {
  return (input) => {
    const after = Object.hasOwn(input.preset, "afterHello") ? input.preset.afterHello : undefined;
    probe.hasAfterHello = after !== undefined;
    const preset =
      after === undefined
        ? input.preset
        : {
            ...input.preset,
            afterHello: async (c: Executors.RunningChild) => {
              const t0 = performance.now();
              const r = await after.call(input.preset, c);
              probe.afterHelloMs.push(performance.now() - t0);
              return r;
            },
          };
    const real = executors.createProcessFactory({
      ...input,
      preset,
      spawn: (spec) => {
        const s = spawnMod.spawnChild(spec);
        probe.spawned.push(s);
        return s;
      },
      identify: async (sp, helloPid) => {
        const t0 = performance.now();
        const f = proofMod.findChild(nodeProof.readProcEntries([helloPid]), sp.argv, helloPid);
        probe.identifyMs.push(performance.now() - t0);
        return f.k === "one" ? { pid: f.pid, startTime: f.startTime } : undefined;
      },
    });
    return {
      ...(real.blocked === undefined ? {} : { blocked: () => real.blocked?.() }),
      start(slot: number): Executor {
        const e = real.start(slot);
        let doneAt: number | undefined;
        void e.ended.then(() => {
          if (doneAt !== undefined) probe.endMs.push(performance.now() - doneAt);
        });
        return {
          ready: e.ready,
          send: (job: WorkerJob) => e.send(job),
          // Stamped before the scheduler sees the message, so its own handling of done is inside the figure.
          onMessage: (cb) =>
            e.onMessage((m) => {
              if ((m as { t?: unknown } | null)?.t === "done") doneAt = performance.now();
              cb(m);
            }),
          reply: (id, r) => e.reply(id, r),
          end: () => e.end(),
          ended: e.ended,
          onExit: (cb) => e.onExit(cb),
          reusable: e.reusable,
          ...(e.lost === undefined ? {} : { lost: e.lost }),
        };
      },
    };
  };
}

async function withProbedPool(
  fn: (pool: Pools.ProcessPool, probe: Probe) => Promise<void>,
): Promise<void> {
  const probe: Probe = {
    endMs: [],
    identifyMs: [],
    afterHelloMs: [],
    hasAfterHello: false,
    spawned: [],
  };
  let pool: Pools.ProcessPool | undefined;
  try {
    pool = await pools.startPool(
      poolOptions(SIZE, MAX_PROCESSES),
      { extraReachTargets: [] },
      { createProcessFactory: wrapFactory(probe) },
      "plain",
    );
    await fn(pool, probe);
  } finally {
    try {
      await pool?.close();
    } finally {
      for (const s of probe.spawned) s.killGroup();
      await Promise.all(
        probe.spawned.map((s) =>
          Promise.race([
            s.exited.catch(() => undefined),
            new Promise((r) => setTimeout(r, REAP_MS).unref()),
          ]),
        ),
      );
    }
  }
}

test("P3 ends: from a job's done to its executor's ended", OPTS, async (t) => {
  await withProbedPool(async (pool, probe) => {
    for (let i = 0; i < P3_SAMPLES; i++) {
      await sparesReady(pool, 1, t.signal);
      await invokeOk(pool, ECHO, enc("abc"));
      await until(() => probe.endMs.length > i, ENDED_MS, t.signal, "the executor's end");
    }
    emit(t, "P3", { doneToEndedMs: stats(probe.endMs) });
  });
});

test("P5 starts: the identity read and afterHello per executor start", OPTS, async (t) => {
  await withProbedPool(async (pool, probe) => {
    for (let i = 0; i < P5_MAX_INVOKES && probe.identifyMs.length < P5_STARTS; i++) {
      await sparesReady(pool, SIZE, t.signal);
      await invokeOk(pool, ECHO, enc("abc"));
    }
    await sparesReady(pool, SIZE, t.signal);
    assert.ok(
      probe.identifyMs.length >= P5_STARTS,
      "too few starts: " + String(probe.identifyMs.length),
    );
    emit(t, "P5", {
      // The identity read scans /proc, so its time grows with the host's processes.
      procEntries: readdirSync("/proc").filter((e) => /^\d+$/.test(e)).length,
      identifyMs: stats(probe.identifyMs.slice(0, P5_STARTS)),
      // null: this preset has no afterHello.
      afterHelloMs: probe.hasAfterHello ? stats(probe.afterHelloMs.slice(0, P5_STARTS)) : null,
    });
  });
});

// ---- P4: a composition tree -------------------------------------------------------------------------------------------------

test("P4 tree: a depth-8 composition tree at size 8, maxProcesses 9", OPTS, async (t) => {
  const pool = await pools.createProcessPool(poolOptions(TREE_SIZE, TREE_MAX_PROCESSES));
  try {
    let composed = 0;
    const level = (n: number): { compose: { invoke: unknown } } => ({
      compose: {
        invoke: async (_v: string, _i: Uint8Array, call: { remainingMs: number }) => {
          composed++;
          const o = await pool.invoke(n < DEPTH ? NEST : LEAF, enc(""), {
            deadlineMs: call.remainingMs,
            imports: level(n + 1),
          });
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    });
    const walls: number[] = [];
    const refills: number[] = [];
    for (let i = 0; i < P4_RUNS; i++) {
      const w0 = performance.now();
      await sparesReady(pool, TREE_SIZE, t.signal);
      refills.push(performance.now() - w0);
      composed = 0;
      const t0 = performance.now();
      const o = await pool.invoke(NEST, enc(""), { deadlineMs: TREE_MS, imports: level(1) });
      walls.push(performance.now() - t0);
      assert.ok(o.ok, "the tree failed: " + JSON.stringify(o));
      assert.equal(new TextDecoder().decode(o.value), "leaf");
      assert.equal(composed, DEPTH);
    }
    emit(t, "P4", {
      depth: DEPTH,
      treeWallMs: walls.map(round),
      // Not in the wall: the wait for the 8 spares before each tree (the first one follows the start).
      refillWaitMs: refills.map(round),
    });
  } finally {
    await pool.close();
  }
});
