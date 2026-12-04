// The two-thread driver for sqliteRace.test.ts: a worker, its message inbox, and a failure signal.
import { MessageChannel, Worker } from "node:worker_threads";

export const N = 200;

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
  // The deadline settles a wait on a live but blocked worker so the test's finally can terminate the workers; node:test's
  // own timeout reports a timeout but never runs that finally, and the process never exits. The flags snapshot shows
  // whether a racer is parked at a start flag or at the barrier.
  const next = (k: keyof Msg, deadlineMs = 30_000): Promise<Msg> =>
    new Promise<Msg>((res, rej) => {
      const m = seen.get(k);
      if (m) return res(m);
      if (exitCode !== undefined) return rej(stopped(k));
      const w = {
        k,
        res: (v: Msg) => {
          clearTimeout(timer);
          res(v);
        },
        rej: (e: Error) => {
          clearTimeout(timer);
          rej(e);
        },
      };
      const timer = setTimeout(() => {
        pending.delete(w);
        const f = Array.from(flags, (_, i) => Atomics.load(flags, i));
        const e = new Error(
          `worker ${id}: no "${k}" after ${deadlineMs} ms; flags start=[${f[0]},${f[1]}] barrier arrivals=${f[2]} generation=${f[3]}`,
        );
        console.error(e.message); // survives a terminate() that hangs on a thread stuck in native code
        rej(e);
      }, deadlineMs);
      pending.add(w);
    });
  return { next, port: ch.port1, done: () => worker.terminate() };
}
