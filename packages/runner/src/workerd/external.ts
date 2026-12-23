// The external front's entry (ADR 0042). Not in package.json's exports yet.
export { createExternalDriver, type ExternalDriver } from "../external/driver.ts";
export {
  type AppHandler,
  createExternalHandler,
  type ExternalHandler,
  type ExternalHandlerSpec,
  type HandlerContext,
} from "../external/handler.ts";
export type { ExternalDriverOptions } from "../external/options.ts";
export { ExternalExecutorRefusedError } from "../external/refusals.ts";
