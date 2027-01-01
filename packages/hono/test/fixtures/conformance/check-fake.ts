// Preloaded after use-fake-process.ts: ends the process before main.ts runs unless the fake is the pool the leg will get,
// since the real one starts a memory proof.
const seam = await import("../../../../runner/src/node/process/index.ts");
const fake = await import("./fake-process.ts");
if ((seam.createProcessPool as unknown) !== fake.createProcessPool) {
  console.error("check-fake: the process pool was not replaced");
  process.exit(70);
}

export {};
