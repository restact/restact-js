// The two-thread driver for sqliteRace.test.ts: a worker, its message inbox, and a failure signal.
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, Worker } from "node:worker_threads";

export const N = 200;

// The race connection: a lock wait is the race working, and a commit can stall for seconds under writeback (#465); a
// per-commit fsync would make an atomicity race hostage to the disk, so durability is off.
export function openRaceDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { timeout: 30_000 });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=NORMAL");
  return db;
}

export type Msg = { ready?: true; created?: (string | false)[]; replaced?: (string | false)[] };

// `script` and `extra` let a test run a worker that misbehaves; the default is the real racer.
export function racer(
  file: string,
  id: number,
  kind: "objects" | "verbs",
  flags: Int32Array,
  script: URL = new URL("./raceWorker.ts", import.meta.url),
  extra: Record<string, unknown> = {},
) {
  const ch = new MessageChannel();
  const worker = new Worker(script, {
    workerData: { file, id, kind, n: N, flags, port: ch.port2, ...extra },
    transferList: [ch.port2],
  });
  const seen = new Map<keyof Msg, Msg>();
  const pending = new Set<{ k: keyof Msg; res: (m: Msg) => void; rej: (e: Error) => void }>();
  let crash: Error | undefined;
  let exitCode: number | undefined;
  const stopped = (k: keyof Msg) =>
    crash ?? new Error(`worker ${id} exited ${exitCode} before "${k}"`);
  // 'exit' rejects every wait still open: a worker that exits 0 early sends nothing more, so a wait on it never ends.
  // 'error' only records the error, which the exit then reports.
  worker.on("error", (e) => {
    crash = e;
  });
  worker.on("exit", (c) => {
    exitCode = c;
    for (const w of pending) w.rej(stopped(w.k));
    pending.clear();
  });
  worker.on("message", (m: Msg) => {
    const k = Object.keys(m)[0] as keyof Msg;
    seen.set(k, m);
    for (const w of pending) {
      if (w.k === k) {
        pending.delete(w);
        w.res(m);
      }
    }
  });
  // Fails a wait on a live but stalled worker so the finally can terminate it; the deadline restarts whenever the
  // barrier generation advances, so a slow disk that still progresses passes. The flags show where a racer is parked.
  const next = (k: keyof Msg, deadlineMs = 30_000): Promise<Msg> =>
    new Promise<Msg>((res, rej) => {
      const m = seen.get(k);
      if (m) return res(m);
      if (exitCode !== undefined) return rej(stopped(k));
      const w = {
        k,
        res: (v: Msg) => {
          clearInterval(timer);
          res(v);
        },
        rej: (e: Error) => {
          clearInterval(timer);
          rej(e);
        },
      };
      let lastGen = Atomics.load(flags, 3);
      let lastMove = performance.now();
      const timer = setInterval(
        () => {
          const gen = Atomics.load(flags, 3);
          if (gen !== lastGen) {
            lastGen = gen;
            lastMove = performance.now();
            return;
          }
          const stalled = performance.now() - lastMove;
          if (stalled < deadlineMs) return;
          clearInterval(timer);
          pending.delete(w);
          const f = Array.from(flags, (_, i) => Atomics.load(flags, i));
          const e = new Error(
            `worker ${id}: no "${String(k)}", stalled for ${Math.round(stalled)} ms (no progress); flags start=[${f[0]},${f[1]}] barrier arrivals=${f[2]} generation=${f[3]}`,
          );
          console.error(e.message); // survives a terminate() that hangs on a thread stuck in native code
          rej(e);
        },
        Math.min(1000, Math.max(10, deadlineMs / 4)),
      );
      pending.add(w);
    });
  return { next, port: ch.port1, done: () => worker.terminate() };
}
