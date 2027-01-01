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
  firstStartMs?: number; // the first use of each pool alone takes this long to come back
  respawnAfterDeployMs?: number; // a deploy on the contained server uses a spare for this long
  driftAfterDeploy?: boolean; // the contained server's discovery loses an interface once it has verbs
  driftWallAfterDeploy?: boolean; // the contained server's discovery shows one verb another wall once it has verbs
  driftWallVerb?: string; // which verb that is; conf:slow by default
  verbCount?: number; // the number of verbs both servers list after deployment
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
  let used = false;
  const fake = Object.create(null) as Record<string, unknown>;
  Object.assign(fake, real, {
    computeUnits: false, // The process wire carries no script count.
    containment: s.containment ?? CONTAINED,
    ...(s.composes === undefined ? {} : { composes: s.composes }),
    invoke: async (...a: Parameters<typeof real.invoke>) => {
      const first = !used;
      used = true;
      if (first && s.firstStartMs !== undefined) note("slow-first");
      back = Number.POSITIVE_INFINITY;
      try {
        return await real.invoke(...a);
      } finally {
        back = Date.now() + ((first ? s.firstStartMs : undefined) ?? s.startMs ?? 0);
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
      const deployed = (globalThis as { fakeDeployedAt?: number }).fakeDeployedAt;
      const respawning =
        deployed !== undefined && Date.now() < deployed + (s.respawnAfterDeployMs ?? 0);
      const spare = s.shortPool === nr || respawning || Date.now() < back ? 7 : 8;
      return { live: 8, spare, lost: 0, backingOff: 0 };
    },
  });
  return fake;
};
