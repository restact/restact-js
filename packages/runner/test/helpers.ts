import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
export const GEN = join(PKG, "gen");
export const TRANSPILE = join(PKG, "scripts", "transpile.ts");

// Builds gen/ when it is absent so one test file can run alone; the test script owns keeping it fresh.
let built = false;
export function ensureGen(): string {
  if (!built && !existsSync(join(GEN, "js_runner.js"))) {
    const r = spawnSync(process.execPath, [TRANSPILE], { cwd: PKG, encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(`scripts/transpile.ts failed (exit ${r.status}): ${r.stderr}`);
    }
  }
  built = true;
  return GEN;
}

// jco's ComponentError carries {code, message} on .payload; accept a plain {code} too.
export function codeOf(e: unknown): { code: string; message: string } {
  const p = (e as { payload?: { code: string; message: string } }).payload ?? (e as never);
  return { code: (p as { code: string }).code, message: (p as { message: string }).message };
}

export interface Pollable {
  block(): unknown;
}
export interface Stream {
  blockingWriteAndFlush(b: Uint8Array): unknown;
  checkWrite(): bigint;
  write(b: Uint8Array): unknown;
  flush(): unknown;
  blockingFlush(): unknown;
  subscribe(): Pollable;
}
// The WASI functions the stub tests call; one that a stub lacks is a TypeError at the call.
export interface Wasi {
  getEnvironment(): unknown;
  getDirectories(): unknown;
  getStdout(): Stream;
  getStderr(): Stream;
  insecureSeed(): [bigint, bigint];
  now(): unknown;
  subscribeDuration(ns: bigint): Pollable;
}

// Find an import by interface name regardless of the @0.2.x suffix jco bakes in.
export function iface(stubs: Record<string, unknown>, name: string): Wasi {
  const key = Object.keys(stubs).find((k) => k === name || k.startsWith(`${name}@`));
  if (!key) throw new Error(`stubs provide no ${name}@*; have ${Object.keys(stubs).join(", ")}`);
  return stubs[key] as Wasi;
}

export const enc = (s: string) => new TextEncoder().encode(s);

// A deadline for a call that only a CPU-bound cap may end: cpuMs of CPU at this process's present share, capped at 10
// minutes. An in-process call blocks the event loop, so no test timeout can end a cap that never fires; this deadline
// does, within cpuMs when the machine is idle and still past the cap when it is loaded.
export function deadlineFor(cpuMs: number): number {
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  while (performance.now() - t0 < 200);
  const u = process.cpuUsage(c0);
  const share = (u.user + u.system) / 1000 / (performance.now() - t0);
  return Math.min(600_000, Math.ceil(cpuMs / Math.min(1, Math.max(0.01, share))));
}

// CPU milliseconds this process (pool worker threads included) spends in fn.
export async function cpuMsOf<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const c0 = process.cpuUsage();
  const v = await fn();
  const u = process.cpuUsage(c0);
  return [v, (u.user + u.system) / 1000];
}
