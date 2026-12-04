// Shared by the in-process JSPI tests (ADR 0003 and 0013, amendments of 2026-11-29). The runner is built through a
// cast: the options and the `asyncImports` field are typed for the synchronous build, and imports here may return promises.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Outcome, RunnerError } from "./contract.ts";
import { ensureGen } from "./helpers.ts";

const W = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown };
export const hasJspi = typeof W.Suspending === "function" && typeof W.promising === "function";
export const skipNoJspi: false | string = hasJspi
  ? false
  : `WebAssembly.Suspending is absent on Node ${process.version}; JSPI needs Node 24 or newer`;

export type JImports = Record<string, Record<string, unknown> | undefined>;
export type JCall = {
  deadlineMs: number;
  imports?: JImports;
  signal?: AbortSignal;
  onLog?: (e: unknown) => void;
  http?: boolean;
};
export type WasmCall = JCall & { expectedSha256: string; fuel: number; memoryBytes: number };
export type JRunner = {
  validate(source: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, o: JCall): Promise<Outcome<Uint8Array>>;
  invokeSync(source: string, input: Uint8Array, o: JCall): Outcome<Uint8Array>;
  readonly asyncImports: boolean;
  readonly preempts: boolean;
  wasmVerbs: {
    compile(
      c: Uint8Array,
      o: { recompile: boolean },
    ): Promise<Outcome<{ artifact: Uint8Array; artifactSha256: string }>>;
    invoke(a: Uint8Array, i: Uint8Array, o: WasmCall): Promise<Outcome<Uint8Array>>;
  };
  close(): Promise<void>;
};

// `fetched` lists every module the runner asked the source for, so a test can tell a cold runner from a loaded one.
export function source() {
  const gen = ensureGen();
  const fetched: string[] = [];
  return {
    fetched,
    wasm: {
      bytes: async (n: string) => {
        fetched.push(n);
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  };
}

export async function makeJ(opts: Record<string, unknown> = {}): Promise<JRunner> {
  const ns = (await import("../src/index.ts")) as unknown as {
    createRunner(o: unknown): JRunner;
  };
  return ns.createRunner({ wasm: source().wasm, ...opts });
}

export const D = 30_000;
export const verb = (body: string) => `function invoke(input) { ${body} }`;
export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export function okV(o: Outcome<Uint8Array>): string {
  assert.ok(o.ok, `expected ok, got ${JSON.stringify(!o.ok && o.error)}`);
  return dec(o.value);
}
export function err(o: Outcome<unknown>): RunnerError {
  assert.ok(!o.ok, "expected an error outcome");
  return o.error;
}

// A hold: an import awaits `wait` until the test opens it (or fails it).
export function gate<T>() {
  let open!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const wait = new Promise<T>((res, rej) => {
    open = res;
    fail = rej;
  });
  return { wait, open, fail };
}

export const PENDING = Symbol("pending");
export async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  let h: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof PENDING>((r) => {
        h = setTimeout(() => r(PENDING), ms);
      }),
    ]);
  } finally {
    clearTimeout(h);
  }
}

export async function until(cond: () => boolean, what: string, ms = 5_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
export const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
