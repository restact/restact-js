// 9a.08 and X6m.03: on Deno and Bun the ./process and ./process/server entries refuse by name. The second call of each
// shows that no opt-out clears it. Shared by both smokes.
export async function processEntrySmoke(): Promise<string[]> {
  const log: string[] = [];
  for (const options of [undefined, { uncontained: true }]) {
    const call = `createProcessPool(${options === undefined ? "" : "{ uncontained: true }"})`;
    let code: unknown;
    let detail = "the pool started";
    try {
      // Inside the try: an entry this runtime cannot load is a failed check, not a crashed smoke.
      const { createProcessPool } = await import("../../src/node/process/index.ts");
      await (await createProcessPool(options)).close();
    } catch (e) {
      code = (e as { code?: unknown }).code;
      detail = String((e as Error).message ?? e).slice(0, 300);
    }
    log.push(
      code === "not-node"
        ? `ok ${call} is not-node`
        : `FAIL ${call} is not-node ${JSON.stringify(detail)}`,
    );
  }
  for (const options of [{}, { uncontained: true }]) {
    const call = `startExecutorServer(${options.uncontained ? "{ uncontained: true }" : "{}"})`;
    let code: unknown;
    let detail = "the server started";
    try {
      const { startExecutorServer } = await import("../../src/node/external/index.ts");
      // No socketPath, so an entry that does not refuse the runtime still cannot start anything.
      await (await startExecutorServer(options as never)).close();
    } catch (e) {
      code = (e as { code?: unknown }).code;
      detail = String((e as Error).message ?? e).slice(0, 300);
    }
    log.push(
      code === "not-node"
        ? `ok ${call} is not-node`
        : `FAIL ${call} is not-node ${JSON.stringify(detail)}`,
    );
  }
  return log;
}
