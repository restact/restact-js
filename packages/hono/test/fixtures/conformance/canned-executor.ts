// Stands in for test/conformance/executor-server.ts: the shipped server and pool with real children, the memory proof
// and the sandbox alone canned, so no ungated test starts a real proof.
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecutorEvent } from "../../../../runner/src/events.ts";
import type { ForwardingPool } from "../../../../runner/src/external/pool.ts";
import type { Containment } from "../../../../runner/src/external/wire.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  startServerWith,
} from "../../../../runner/src/node/external/server.ts";
import { startPool } from "../../../../runner/src/node/process/pool.ts";
import { within } from "../../../../runner/test/external-server-helpers.ts";
import {
  cannedDeps,
  MIN_MEMORY,
  newRec,
  type Rec,
} from "../../../../runner/test/process-contract-helpers.ts";
import { reapAll } from "../../../../runner/test/process-proof-helpers.ts";

export const CONTAINED: Containment = {
  preset: "bubblewrap",
  presetVersion: "canned",
  reach: "test",
  uncontained: false,
  notContained: [],
};

export type Started = {
  server: ExecutorServer;
  pool: ForwardingPool;
  rec: Rec;
  socketPath: string;
  // The socket's directory as the leg handed it over.
  dir: { path: string; mode: number; entries: string[] };
};

// What a test sets before a start, and what it reads after one.
export const canned = {
  // true: the server reports what its pool really is, which is uncontained.
  uncontained: false,
  started: [] as Started[],
  async end(): Promise<void> {
    for (const s of canned.started.splice(0)) {
      try {
        // Rejects or does nothing when the leg closed it already.
        await within("the server to close", s.server.close(), 12_000).catch(() => {});
      } finally {
        await reapAll(s.rec.spawned);
      }
    }
  },
};

export async function startExecutor(o: {
  socketPath: string;
  onEvent: (e: ExecutorEvent) => void;
}) {
  const rec = newRec();
  const path = dirname(o.socketPath);
  const dir = { path, mode: statSync(path).mode & 0o777, entries: readdirSync(path) };
  let pool: ForwardingPool | undefined;
  const server = await startServerWith(
    {
      socketPath: o.socketPath,
      onEvent: o.onEvent,
      // The size and the process limit are the leg's, so that it can wait for all of its spare children.
      pool: { uncontained: true, memoryLimitBytes: MIN_MEMORY, size: 8, maxProcesses: 9 },
    },
    {
      ...defaultServerDeps,
      startPool: async (options, internal) => {
        const real = await startPool(options, internal, cannedDeps(rec), "forwarding");
        pool = canned.uncontained
          ? real
          : (Object.create(real, { containment: { value: CONTAINED } }) as ForwardingPool);
        return pool;
      },
    },
  );
  assert.ok(pool, "the server started no pool");
  canned.started.push({ server, pool, rec, socketPath: o.socketPath, dir });
  return { server, pool };
}
