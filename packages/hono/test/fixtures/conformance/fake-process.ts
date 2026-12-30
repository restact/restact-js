// Stands in for createProcessPool: a thread pool that reports what a scenario says it reports, and logs what the leg
// did with it. A real process pool needs a live proof, which no development machine runs.
import { appendFileSync, readFileSync } from "node:fs";
import { createPool } from "../../../../runner/src/node/index.ts";

type Scenario = {
  log: string;
  containment?: unknown; // the whole report
  startMs?: number; // how long a used spare takes to come back
  shortPool?: number; // the 1-based pool that never gets past 7 spares
  composes?: boolean;
};

const CONTAINED = { preset: "bubblewrap", presetVersion: "0.11.1", reach: "test" };
let pools = 0;

export const createProcessPool = async (options?: unknown) => {
  const s = JSON.parse(readFileSync(process.env.FAKE_PROCESS_SCENARIO ?? "", "utf8")) as Scenario;
  const nr = ++pools;
  const note = (event: string, more = {}) =>
    appendFileSync(s.log, `${JSON.stringify({ event, pool: nr, ...more })}\n`);
  note("create", { options });
  const real = createPool();
  let back = 0;
  const fake = Object.create(null) as Record<string, unknown>;
  Object.assign(fake, real, {
    containment: s.containment ?? CONTAINED,
    ...(s.composes === undefined ? {} : { composes: s.composes }),
    invoke: async (...a: Parameters<typeof real.invoke>) => {
      back = Number.POSITIVE_INFINITY;
      try {
        return await real.invoke(...a);
      } finally {
        back = Date.now() + (s.startMs ?? 0);
      }
    },
    close: async () => {
      note("close");
      await real.close();
    },
  });
  Object.defineProperty(fake, "executors", {
    enumerable: true,
    get: () => {
      const spare = s.shortPool === nr || Date.now() < back ? 7 : 8;
      return { live: 8, spare, lost: 0, backingOff: 0 };
    },
  });
  return fake;
};
