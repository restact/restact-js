// Shared by process-contract.test.ts and process-contract-uid.test.ts (ADR 0024 slice 7, task 10): the process pool under
// the contract suite. Nothing here is production code; each wrapper only delays or damages what the real executor does, so
// a pass comes from the real factory and real children.
import { createProcessFactory } from "../src/node/process/executor.ts";
import { type PoolDeps, type ProcessPool, startPool } from "../src/node/process/pool.ts";
import { type Spawned, spawnChild } from "../src/node/process/spawn.ts";
import type { ContainmentProof } from "../src/process/proof.ts";
import type { Executor, ExecutorFactory, WorkerJob } from "../src/scheduler.ts";

export const MIN_MEMORY = 939_524_096; // 896 MiB, the smallest memoryLimitBytes
export type FactoryInput = Parameters<typeof createProcessFactory>[0];
export type Fault =
  | { kind: "exit-in-run" }
  | { kind: "exit-in-import" }
  | { kind: "fail-starts"; count: number }
  | { kind: "late-end"; ms: number }
  | { kind: "breach" };

// The proof a B2 run hands the pool: the real growing proof is the live tests' business.
export const cannedProof = (): ContainmentProof => ({
  dataLimitBytes: 1_073_741_824,
  control: { reachedBytes: 1 },
  growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }],
  ended: { count: 3, slowestMs: 5 },
  host: { pid: process.pid, pidNamespace: "pid:[4026531836]", oomGroup: false },
  reach: "skipped",
});

// What the wrappers did, so a test can assert that its intercept fired.
export type Rec = {
  spawned: Spawned[];
  starts: number;
  gatedSends: number; // jobs sent to a gated pool whose gate was still closed a macrotask later
  readied: number; // real executors that came up, before any gate
  fired: number; // times the fault was made
};
export const newRec = (): Rec => ({ spawned: [], starts: 0, gatedSends: 0, readied: 0, fired: 0 });

// Polls until the condition holds or the bound passes; the loop is bounded.
export async function until(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (cond()) return true;
    await new Promise<void>((r) => setTimeout(r, 25));
  }
  return cond();
}

// A frame of an unknown type, as a child that breaks the protocol would write: length 5, type 0x7f, id 0.
const BREACH_FRAME = new Uint8Array([5, 0, 0, 0, 0x7f, 0, 0, 0, 0]);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Opts = { gate?: Promise<void>; fault?: Fault };

// Wraps the real factory. gate: an executor's ready and its job wait for the gate, so a call is held on a child that is
// up but has not been given its job (the cold stage). fault: the real child is damaged as ADR 0023 section 2 names.
export function wrapFactory(rec: Rec, o: Opts): (i: FactoryInput) => ExecutorFactory {
  return (input) => {
    const fault = o.fault;
    let cur: Spawned | undefined;
    const feeds = new WeakMap<Spawned, (chunk: Uint8Array) => void>();
    const spawn = (spec: Parameters<NonNullable<FactoryInput["spawn"]>>[0]): Spawned => {
      const s = spawnChild(spec);
      rec.spawned.push(s);
      const seen: Spawned = {
        ...s,
        onStdout(fn) {
          feeds.set(s, fn);
          s.onStdout(fn);
        },
      };
      cur = s;
      return seen;
    };
    // Every child is recorded, with or without a fault, so reapAll ends one a pool's close left behind.
    const real = createProcessFactory({ ...input, spawn });
    let opened = false;
    void o.gate?.then(() => {
      opened = true;
    });
    let sends = 0;
    let importSeen = false;
    let lateEndDone = false;
    return {
      ...(real.blocked === undefined ? {} : { blocked: () => real.blocked?.() }),
      start(slot: number): Executor {
        cur = undefined;
        rec.starts += 1;
        const startNo = rec.starts;
        const e = real.start(slot);
        void e.ready.then(
          () => {
            rec.readied += 1;
          },
          () => undefined,
        );
        const sp = cur as Spawned | undefined;
        if (fault?.kind === "fail-starts" && startNo <= fault.count && sp !== undefined) {
          rec.fired += 1;
          sp.killGroup(); // the child exits before it says hello: a failed start
        }
        let victim = false;
        let ended = false;
        const afterMessage = (m: unknown): void => {
          const t = (m as { t?: string } | null)?.t;
          if (t !== "bridge" || sp === undefined) return;
          if (fault?.kind === "exit-in-import" && !importSeen) {
            importSeen = true;
            rec.fired += 1;
            sp.killGroup();
          } else if (fault?.kind === "exit-in-run" && victim) {
            victim = false;
            rec.fired += 1;
            sp.killGroup();
          } else if (fault?.kind === "breach" && !importSeen) {
            importSeen = true;
            rec.fired += 1;
            const feed = feeds.get(sp);
            if (feed !== undefined) feed(BREACH_FRAME);
          }
        };
        let tapped = false;
        const wrapped: Executor = {
          ready: o.gate === undefined ? e.ready : e.ready.then(() => o.gate),
          send(job: WorkerJob): void {
            sends += 1;
            if (fault?.kind === "exit-in-run" && sends === 2) victim = true;
            if (o.gate === undefined) {
              e.send(job);
              return;
            }
            // Counted a macrotask later: a cold check opens the gate and sends its follow-up in one turn, before the
            // gate's callback has run, and that job is not held.
            setImmediate(() => {
              if (!opened) rec.gatedSends += 1;
            });
            void o.gate.then(() => {
              if (ended) return;
              try {
                e.send(job);
              } catch {
                // A refused send is swallowed here, so its call waits for its own deadline; send cannot throw to the
                // scheduler after it has returned.
              }
            });
          },
          onMessage(cb) {
            e.onMessage(cb);
            // The tap comes after the scheduler's callback, so the scheduler sees the import before the child is killed.
            if (!tapped) {
              tapped = true;
              e.onMessage(afterMessage);
            }
          },
          reply: (id, r) => e.reply(id, r),
          end(): void {
            ended = true;
            e.end();
          },
          ended:
            fault?.kind === "late-end"
              ? e.ended.then(async () => {
                  if (lateEndDone) return;
                  lateEndDone = true;
                  rec.fired += 1;
                  await sleep(fault.ms);
                })
              : e.ended,
          onExit: (cb) => e.onExit(cb),
          reusable: e.reusable,
          ...(e.lost === undefined ? {} : { lost: e.lost }),
        };
        return wrapped;
      },
    };
  };
}

// The suite's queued checks hold every executor with SUITE_CONCURRENCY busy loops and then expect the subject call to wait,
// so the pool's size must equal the suite's concurrency. Each process executor runs one job, so the suite's warm-up
// consumes that many spares, and a pool whose child start takes longer than a check's timeout leaves the timed call waiting
// on a refill. Every suite run passes SUITE_CONCURRENCY to runContract, so a change to the suite's default cannot move the
// pool out from under it.
export const SUITE_CONCURRENCY = 4;

// A pool ends a validate or compile that never gets an executor 45 s after the call (ADR 0023).
export const SUITE_QUEUED_LIMIT_MS = 45_000;

// Each cold check sends one job while its gate is closed. A follow-up counted too would hide a check that held nothing.
export const COLD_CHECKS = 4;
export const SUITE_POOL_SIZE = SUITE_CONCURRENCY;
export const SUITE_MAX_PROCESSES = SUITE_POOL_SIZE;

// One uid pool's range is maxProcesses slots plus the helper's spare id: maxProcesses + 1 ids from uidBase. A second pool
// open at the same time needs the next free id, since one range serves one pool.
export const gatedUidBase = (uidBase: number, maxProcesses: number): number =>
  uidBase + maxProcesses + 1;

export type Config = Record<string, unknown>;
export const NONE: Config = { uncontained: true, memoryLimitBytes: MIN_MEMORY };

export const startWith = (options: Config, deps: PoolDeps): Promise<ProcessPool> =>
  startPool(options, { extraReachTargets: [] }, deps, "plain");

// A B2 pool: real children, the proof canned.
export const cannedDeps = (rec: Rec, o: Opts = {}): PoolDeps => ({
  prove: async () => cannedProof(),
  createProcessFactory: wrapFactory(rec, o),
});
