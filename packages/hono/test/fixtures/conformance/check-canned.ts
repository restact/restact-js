// Preloaded after use-canned-external.ts: ends the process before main.ts runs unless the canned server is the one the
// leg will get, since the real one starts a memory proof.
const seam = await import("../../conformance/executor-server.ts");
const stand = await import("./canned-executor.ts");
if ((seam.startExecutor as unknown) !== stand.startExecutor) {
  console.error("check-canned: executor-server.ts was not replaced");
  process.exit(70);
}

export {};
