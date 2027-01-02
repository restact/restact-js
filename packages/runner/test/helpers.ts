import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installedJco } from "../scripts/fresh.ts";
import { buildPristine } from "../scripts/pristine.ts";

// A native Windows drive path is not an ESM specifier. Encode spaces and URL delimiters too.
export const fileUrl = (...parts: string[]) => pathToFileURL(join(...parts)).href;

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
// Graph assertions compare module names with slash-separated package paths.
export const packagePath = (file: string) => relative(PKG, file).split(sep).join("/");
export const GEN = join(PKG, "gen");
export const jcoCli = () => installedJco(PKG).cli;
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

// One transpile of the unchanged vendor/. The ensure-gen tests start each fixture from a copy of its gen/ and the jspi-build
// tests read it in place, so no test may write to it (scripts/run-tests.ts checks that after the run). run-tests.ts builds
// it once and passes its root in RESTACT_PRISTINE_ROOT; a file run alone builds its own and removes it at its end.
let pristine: { gen: string } | { error: unknown } | undefined;
let ownRoot: string | undefined;
export function pristineGen(): { gen: string } {
  if (!pristine) {
    try {
      const shared = process.env.RESTACT_PRISTINE_ROOT;
      ownRoot = shared ? undefined : buildPristine();
      pristine = { gen: join(shared ?? (ownRoot as string), "gen") };
    } catch (error) {
      pristine = { error }; // later cases fail fast with this error, not by rebuilding
    }
  }
  if ("error" in pristine) throw pristine.error;
  return pristine;
}
// No node:test import here: fixture children import this file and would inherit the runner's reporter mode.
process.on("exit", () => {
  if (ownRoot) rmSync(ownRoot, { recursive: true, force: true });
});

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

// cpuMs of CPU at this process's present share, capped at 10 minutes: an in-process call blocks the event loop, so
// only this deadline can end a cap that never fires.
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

// The modules a file loads at run time: every import and re-export that is not type-only, and every dynamic import with
// a string literal. Relative specifiers are followed; each specifier seen, bare ones included, is returned as written so a
// test can say that no node: or cloudflare: import is reachable. Paths in `files` are relative to the package. A missing
// entry throws, so a test that names a file not yet written fails for that reason.
export function importClosure(entry: string): { files: string[]; specifiers: string[] } {
  const start = resolve(PKG, entry);
  if (!existsSync(start)) throw new Error(entry + " does not exist");
  const files = new Set<string>();
  const specifiers = new Set<string>();
  const todo = [start];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (files.has(f)) continue;
    files.add(f);
    if (!existsSync(f) || !/\.(?:ts|js|mjs)$/.test(f)) continue;
    const text = readFileSync(f, "utf8");
    const found: string[] = [];
    const stmt = /^[ \t]*(?:import|export)\b([^;'"]*?)(?:\bfrom\s*)?["']([^"']+)["']/gm;
    for (const m of text.matchAll(stmt)) {
      const head = m[1] ?? "";
      if (/^\s*type\b/.test(head) && !/^\s*type\s+from\b/.test(head)) continue;
      if (m[2]) found.push(m[2]);
    }
    for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g))
      if (m[1]) found.push(m[1]);
    for (const s of found) {
      specifiers.add(s);
      if (s.startsWith(".")) todo.push(resolve(dirname(f), s));
    }
  }
  return {
    files: [...files].map(packagePath).sort(),
    specifiers: [...specifiers].sort(),
  };
}

// jco declares a function whose WIT name is a JavaScript reserved word as `_delete` and exports it under its own name.
// Reads such a pair as the plain export it stands for.
export const plainExports = (typings: string): string =>
  [...typings.matchAll(/^export \{ (\w+) as (\w+) \};$/gm)].reduce(
    (t, [, local, name]) => t.replace(`declare function ${local}(`, `export function ${name}(`),
    typings,
  );
