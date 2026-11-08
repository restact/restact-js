import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
export const GEN = join(PKG, "gen");
export const TRANSPILE = join(PKG, "scripts", "transpile.ts");

// Tests need the jco output; the build step makes it. Run it on demand so a bare
// `pnpm test` works, and fail loudly (not skip) when the build step is missing or broken.
export function ensureGen(): string {
  if (!existsSync(join(GEN, "integrity.json"))) {
    const r = spawnSync(process.execPath, [TRANSPILE], { cwd: PKG, encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(`scripts/transpile.ts failed (exit ${r.status}): ${r.stderr}`);
    }
  }
  return GEN;
}

// jco's ComponentError carries {code, message} on .payload; accept a plain {code} too.
export function codeOf(e: unknown): { code: string; message: string } {
  const p = (e as { payload?: { code: string; message: string } }).payload ?? (e as never);
  return { code: (p as { code: string }).code, message: (p as { message: string }).message };
}

export interface Stream {
  blockingWriteAndFlush(b: Uint8Array): unknown;
  checkWrite(): bigint;
  write(b: Uint8Array): unknown;
  flush?(): unknown;
}
// The union of the WASI functions the stub tests call; a function a stub lacks is a TypeError at the
// call, which is the right red.
export interface Wasi {
  getEnvironment(): unknown;
  getArguments(): unknown;
  initialCwd(): unknown;
  getDirectories(): unknown;
  getStdout(): Stream;
  getStderr(): Stream;
  insecureSeed(): [bigint, bigint];
  getRandomBytes(n: bigint): Uint8Array;
  getRandomU64(): bigint;
  now(): unknown;
  resolution(): bigint;
}

// Find an import by interface name regardless of the @0.2.x suffix jco bakes in.
export function iface(stubs: Record<string, unknown>, name: string): Wasi {
  const key = Object.keys(stubs).find((k) => k === name || k.startsWith(`${name}@`));
  if (!key) throw new Error(`stubs provide no ${name}@*; have ${Object.keys(stubs).join(", ")}`);
  return stubs[key] as Wasi;
}

export const enc = (s: string) => new TextEncoder().encode(s);
