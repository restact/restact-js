// The external front's entry (ADR 0042). Not in package.json's exports yet.
export { createExternalDriver, type ExternalDriver } from "../external/driver.ts";
export type { ExternalDriverOptions } from "../external/options.ts";
export { ExternalExecutorRefusedError } from "../external/refusals.ts";
