// The one place the external leg starts the real executor server (ADR 0042), so that a test can swap this module.
import type { ExecutorCounts, ExecutorEvent } from "../../../runner/src/events.ts";
import type { ForwardingPool } from "../../../runner/src/external/pool.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  startServerWith,
} from "../../../runner/src/node/external/server.ts";

// The pool has the count, its type does not name it, and the server does not publish the pool.
type Counted = ForwardingPool & { readonly executors?: ExecutorCounts };

export async function startExecutor(o: {
  socketPath: string;
  onEvent: (e: ExecutorEvent) => void;
}): Promise<{ server: ExecutorServer; pool: { readonly executors: ExecutorCounts } }> {
  let pool: Counted | undefined;
  const server = await startServerWith(
    { socketPath: o.socketPath, onEvent: o.onEvent, pool: { size: 8 } },
    {
      ...defaultServerDeps,
      startPool: async (options, internal) => {
        pool = await defaultServerDeps.startPool(options, internal);
        return pool;
      },
    },
  );
  if (!pool?.executors) {
    await server.close();
    throw new Error("conformance: the executor server's pool gives no count of its executors");
  }
  return { server, pool: pool as ForwardingPool & { readonly executors: ExecutorCounts } };
}
