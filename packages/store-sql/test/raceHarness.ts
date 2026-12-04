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
  const waiters = new Map<keyof Msg, (m: Msg) => void>();
  const seen = new Map<keyof Msg, Msg>();
  const failed = new Promise<never>((_, reject) => {
    worker.on("error", reject);
    worker.on("exit", (c) => c !== 0 && reject(new Error(`worker ${id} exited ${c}`)));
  });
  failed.catch(() => {}); // surfaced through next(); never unhandled
  worker.on("message", (m: Msg) => {
    const k = Object.keys(m)[0] as keyof Msg;
    seen.set(k, m);
    waiters.get(k)?.(m);
  });
  const next = (k: keyof Msg): Promise<Msg> =>
    Promise.race([
      failed,
      new Promise<Msg>((res) => {
        const m = seen.get(k);
        if (m) res(m);
        else waiters.set(k, res);
      }),
    ]);
  return { next, port: ch.port1, done: () => worker.terminate() };
}
