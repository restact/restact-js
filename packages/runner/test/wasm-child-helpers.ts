// Shared by the wr and cc child tests (#314 W3c, ADR 0026 sections 1, 6 and 7; W3b decisions section 3 and section 6 "W3c").
// Not a test file: the test glob is *.test.ts.
//
// Each module under test is loaded by a variable specifier, so the type check does not depend on a file the implementation
// adds and each test fails on its own assertion. Contracts the tests pin (internals may be named freely, these may not):
//
//   src/workerd/wasm-child.ts     createWasmChild({ instantiate, modules }) -> { run(frame, fwd, opts) }
//     instantiate  gen/wasm_runner_jspi/wasm_runner_jspi.js's instantiate(getCoreModule, imports) -> Promise<{ invoke(frame) }>
//     modules      compiled cores keyed by file name, the last part of each wasmRunnerJspi key ("wasm_runner.core.wasm")
//     frame        a RUN (0x01) or HTTP (0x03) frame as encodeRun builds it; the header carries hash, fuel and memory
//     fwd          { call(iface, fn, args) -> Promise<Reply>, log(line) }; no poll: the wasm runner reads no clock (ADR 0026
//                  section 6). Replies are as in workerd-child-helpers.ts; log lines arrive raw, cut just past 4 KiB.
//     opts         { kind: "wr" }
//     outcome      Outcome<Uint8Array>, equal to createRunner().wasmVerbs.invoke's for the same artifact and imports
//   src/workerd/compile-child.ts  createCompileChild({ instantiate, modules }) -> { run(frame, fwd, opts) }
//     instantiate  gen/wasm_compiler/wasm_compiler.js's instantiate (the sync build; no JSPI)
//     modules      keyed by bare name ("wasm_compiler.core.wasm")
//     frame        a VALIDATE (0x02) frame as encodeValidate builds it
//     opts         { kind: "cc", recompile?: boolean }, recompile false when omitted
//     outcome      { ok: true, value: <envelope bytes> } that decodeEnvelope reads, or the refusal wasmVerbs.compile gives
//   gen/integrity.js              gains wasmRunnerJspi (a map like jspiRunner), wasmRunnerJspiGlue, wrChild and ccChild
//   gen/workerd/wr-child.js, cc-child.js   the bundles, in the shape of js-child.js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileModules } from "../src/load.ts";
import { encodeRun, encodeValidate } from "../src/wasmFrame.ts";
import { ensureGen, fileUrl, PKG } from "./helpers.ts";
import { fixture, recorded, type WasmVerbs, wasmVerbsOf } from "./wasm-contract.ts";
import { asReply, type Fwd, type Instantiate, type Outcome } from "./workerd-child-helpers.ts";

export type { Instantiate, Outcome };
export { fixture, recorded };
export type WrFwd = Pick<Fwd, "call" | "log">;
export type WrChild = { run(frame: Uint8Array, fwd: WrFwd, opts: unknown): Promise<Outcome> };
export type Deps = { instantiate: Instantiate; modules: Record<string, WebAssembly.Module> };
// In-process style imports: functions keyed by interface name, as CallOptions.imports takes them.
export type Imports = Record<string, Record<string, (...a: never[]) => unknown>>;

export const MiB = 1024 * 1024;
// The in-process driver clamps a verb's memory to 16 MiB, so equal outcomes need a header at or under it.
export const MEM = 16 * MiB;
export const b = (...xs: number[]) => new Uint8Array(xs);
export const cat = (...xs: Uint8Array[]) => Uint8Array.from(xs.flatMap((x) => [...x]));
export const utf8 = (s: string) => new TextEncoder().encode(s);
export const u16 = (n: number) => b(n & 0xff, n >> 8);
const bare = (key: string) => key.slice(key.lastIndexOf("/") + 1);

export const WR_NAMES = { dir: "wasm_runner_jspi", map: "wasmRunnerJspi" } as const;

async function integrity(): Promise<Record<string, unknown>> {
  return (await import(fileUrl(ensureGen(), "integrity.js"))) as Record<string, unknown>;
}

/** The names the wr glue may ask for, from the integrity map the child must hold itself to. */
export async function wrNames(): Promise<string[]> {
  const map = (await integrity()).wasmRunnerJspi as Record<string, string> | undefined;
  assert.ok(
    map,
    "gen/integrity.js has no wasmRunnerJspi: transpile.ts must build the wasm runner with JSPI",
  );
  return Object.keys(map).map(bare);
}

let wrLoaded: Promise<Deps> | undefined;
/** The real wr glue and its integrity-checked, compiled cores; built once per test file. */
export function loadWr(): Promise<Deps> {
  wrLoaded ??= (async () => {
    const gen = ensureGen();
    const map = (await integrity()).wasmRunnerJspi as Record<string, string> | undefined;
    assert.ok(
      map,
      "gen/integrity.js has no wasmRunnerJspi: transpile.ts must build the wasm runner with JSPI",
    );
    const glue = join(gen, "wasm_runner_jspi", "wasm_runner_jspi.js");
    const ns = (await import(glue).catch(() => undefined)) as
      | { instantiate?: Instantiate }
      | undefined;
    assert.ok(
      ns?.instantiate,
      "gen/wasm_runner_jspi/wasm_runner_jspi.js is missing or has no instantiate",
    );
    const compiled = await compileModules(
      { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
      map,
    );
    return {
      instantiate: ns.instantiate,
      modules: Object.fromEntries(Object.entries(compiled).map(([k, m]) => [bare(k), m])),
    };
  })();
  return wrLoaded;
}

let ccLoaded: Promise<Deps> | undefined;
/** The pinned compiler's sync glue and cores: the cc kind runs on the build the in-process driver uses. */
export function loadCc(): Promise<Deps> {
  ccLoaded ??= (async () => {
    const gen = ensureGen();
    const map = (await integrity()).wasmCompiler as Record<string, string>;
    const ns = (await import(fileUrl(gen, "wasm_compiler", "wasm_compiler.js"))) as {
      instantiate: Instantiate;
    };
    const compiled = await compileModules(
      { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
      map,
    );
    return {
      instantiate: ns.instantiate,
      modules: Object.fromEntries(Object.entries(compiled).map(([k, m]) => [bare(k), m])),
    };
  })();
  return ccLoaded;
}

export async function loadWasmChild(deps: Deps): Promise<WrChild> {
  const ns = (await import(fileUrl(PKG, "src", "workerd", "wasm-child.ts")).catch(
    () => undefined,
  )) as { createWasmChild?: (d: Deps) => WrChild } | undefined;
  assert.equal(
    typeof ns?.createWasmChild,
    "function",
    "src/workerd/wasm-child.ts must export createWasmChild",
  );
  return (ns as { createWasmChild: (d: Deps) => WrChild }).createWasmChild(deps);
}
export async function loadCompileChild(deps: Deps): Promise<WrChild> {
  const ns = (await import(fileUrl(PKG, "src", "workerd", "compile-child.ts")).catch(
    () => undefined,
  )) as { createCompileChild?: (d: Deps) => WrChild } | undefined;
  assert.equal(
    typeof ns?.createCompileChild,
    "function",
    "src/workerd/compile-child.ts must export createCompileChild",
  );
  return (ns as { createCompileChild: (d: Deps) => WrChild }).createCompileChild(deps);
}

/** An empty but valid wasm module, for the cases that never run it. */
export const emptyModule = () =>
  new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

/**
 * The executor's side as the wr child sees it: it answers each import from `imports`, the way the front serves a call with
 * the caller's authority, and records everything the child sent. It has no poll, so a child that polls fails the call.
 */
export function wrFwd(
  imports: Imports = {},
  remainingMs = 20_000,
  // The whole reply, for the cases that pin each Reply form or send something that is not one.
  replyOf?: (iface: string, fn: string, args: unknown) => unknown,
) {
  const calls: { iface: string; fn: string; args: unknown[] }[] = [];
  const logs: unknown[] = [];
  const events: string[] = [];
  const fwd: WrFwd = {
    async call(iface, fn, args) {
      const list = args as unknown[];
      events.push(`call:${iface}.${fn}`);
      calls.push({ iface, fn, args: list });
      if (replyOf) return structuredClone(await replyOf(iface, fn, structuredClone(list)));
      const f = imports[iface]?.[fn] as ((...a: unknown[]) => unknown) | undefined;
      // The front's own answer for an import it does not supply.
      if (typeof f !== "function") return { k: "unsupported" };
      const a = structuredClone(list);
      return structuredClone(
        await asReply(() =>
          f.call(imports[iface], ...(iface === "compose" ? [...a, { remainingMs }] : a)),
        ),
      );
    },
    log(line) {
      events.push("log");
      logs.push(structuredClone(line));
    },
  };
  return { fwd, calls, logs, events };
}

/** The compiled fixtures: the in-process driver's own envelope for each, from one runner per test file. */
let compiled:
  | Promise<{ verbs: WasmVerbs; env: Record<string, { hash: string; artifact: Uint8Array }> }>
  | undefined;
export function compiledFixtures() {
  compiled ??= (async () => {
    const gen = ensureGen();
    const { createRunner } = await import("../src/index.ts");
    const runner = createRunner({
      wasm: { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) } as never,
    });
    const verbs = wasmVerbsOf(runner as never);
    const env: Record<string, { hash: string; artifact: Uint8Array }> = {};
    for (const name of [...Object.keys(recorded()), "api-root"]) {
      const o = await verbs.compile(fixture(name), { recompile: false });
      assert.ok(o.ok, `${name} must compile in process`);
      env[name] = { hash: o.value.artifactSha256, artifact: o.value.artifact };
    }
    return { verbs, env };
  })();
  return compiled;
}

export type Case = {
  name: string;
  fx: string;
  input: Uint8Array;
  imports?: Imports;
  http?: boolean;
  fuel?: number;
  memory?: number;
  /** a header hash other than the artifact's */
  hash?: string;
  /** flips one artifact byte after the compile, in the frame and in the reference alike */
  flip?: boolean;
};
export const FUEL = 100_000_000;

/** Runs one case on the reference driver and on the child, same artifact and same imports; returns both sides. */
export async function runCase(child: WrChild, c: Case) {
  const { verbs, env } = await compiledFixtures();
  const fx = env[c.fx] as { hash: string; artifact: Uint8Array };
  const artifact = fx.artifact.slice();
  if (c.flip) artifact[artifact.length >> 1] = (artifact[artifact.length >> 1] as number) ^ 1;
  const hash = c.hash ?? fx.hash;
  const fuel = c.fuel ?? FUEL;
  const memory = c.memory ?? MEM;
  const refLogs: unknown[] = [];
  const ref = await verbs.invoke(artifact.slice(), c.input, {
    expectedSha256: hash,
    fuel,
    memoryBytes: memory,
    deadlineMs: 20_000,
    imports: c.imports as never,
    http: c.http === true,
    onLog: (e: unknown) => refLogs.push(e),
  } as never);
  const side = wrFwd(c.imports);
  const frame = encodeRun({ hash, fuel, memory, artifact, input: c.input, http: c.http === true });
  const got = await child.run(frame, side.fwd, { kind: "wr" });
  return { ref, got, refLogs, ...side };
}

export const errorOf = (o: Outcome) => {
  assert.ok(!o.ok, `expected an error outcome, got ${JSON.stringify(o)}`);
  return o.error;
};
export const okValue = (o: Outcome) => {
  assert.ok(o.ok, `expected ok, got ${JSON.stringify(!o.ok && o.error)}`);
  return o.value;
};

export const validateFrame = (name: string, cap = 10 * MiB) => encodeValidate(fixture(name), cap);
