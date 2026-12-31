// The ./process/server entry: the external executor's server, for Node on Linux (ADR 0042). startServer and its
// injected dependencies stay internal.
import { checkProcessPackage } from "../package-check.ts";
import { checkNodeRuntime } from "../runtime-check.ts";
import type { ServerOptions } from "./options.ts";
import { type ExecutorServer, startServer } from "./server.ts";

export type { ExecutorEvent } from "../../events.ts";
export type { Containment } from "../../external/wire.ts";
export { ProcessPoolRefusedError } from "../../process/refusals.ts";
export type { ServerOptions } from "./options.ts";
export { ExecutorServerRefusedError, type ServerCode, type ServerRefusal } from "./refusals.ts";
export type { ExecutorServer } from "./server.ts";

export async function startExecutorServer(options: ServerOptions): Promise<ExecutorServer> {
  // Both before ws is loaded, the host is read and the options reach the pool. No await comes first.
  checkNodeRuntime();
  checkProcessPackage();
  return startServer(options);
}
