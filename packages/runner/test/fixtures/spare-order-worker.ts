// The real pool worker, reporting each WebAssembly.instantiate on the port its `done` uses, so their order is the
// worker's own. With `failRefill`, the first instantiate after `ready` rejects.
import { parentPort, workerData } from "node:worker_threads";

const port = parentPort as NonNullable<typeof parentPort>;
const W = WebAssembly as unknown as { instantiate: (...a: unknown[]) => Promise<unknown> };
const instantiate = W.instantiate;
let ready = false;
let fail = (workerData as { failRefill?: boolean }).failRefill === true;
const post = port.postMessage.bind(port);
port.postMessage = (m: unknown) => {
  if ((m as { t?: unknown }).t === "ready") ready = true;
  post(m);
};
W.instantiate = (...a) => {
  post({ t: "instantiate" });
  if (ready && fail) {
    fail = false;
    post({ t: "refill-failed" });
    return Promise.reject(new Error("transient instantiate failure"));
  }
  return instantiate.apply(WebAssembly, a);
};
// Not a top-level await, as in worker.ts. The listener below it attaches keeps messages sent meanwhile.
void import("../../src/node/worker.ts");
