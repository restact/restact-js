// The compile (VALIDATE) contract of a driver's `wasmVerbs` member (ADR 0015 sections 2, 3, 5), shared by the
// in-process driver and the pool the way contract.ts is: each driver's test file calls defineCompileContract
// with its own maker. The member is reached through a cast, so a missing one fails each test with a clear
// message and does not break `pnpm typecheck`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Outcome } from "./contract.ts";

export type Envelope = { artifactSha256: string; imports: string[]; artifact: Uint8Array };
export type WasmVerbs = {
  readonly pin: string;
  readonly maxComponentBytes: number;
  readonly maxMemoryBytes: number;
  compile(component: Uint8Array, opts: { recompile: boolean }): Promise<Outcome<Envelope>>;
};
export type WasmRunner = { wasmVerbs?: WasmVerbs; close(): Promise<void> };

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "wasm");
export const fixture = (name: string) => new Uint8Array(readFileSync(join(dir, `${name}.wasm`)));
// Fixture name -> the artifact sha256 a real compile gave. Written by the implementer from the compiler
// itself (see the T4 seam brief); T6 and T7 check their drivers against it too.
export const recorded = (): Record<string, string> =>
  JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));

// Declaration order, as `jco wit probe.wasm` prints it.
export const PROBE_IMPORTS = [
  "rest-act:plugin/types@0.1.0",
  "rest-act:plugin/host@0.1.0",
  "rest-act:plugin/compose@0.1.0",
  "wasi:random/random@0.2.12",
];

export function wasmVerbsOf(r: WasmRunner): WasmVerbs {
  assert.ok(r.wasmVerbs, "the driver must expose wasmVerbs");
  return r.wasmVerbs;
}

export function defineCompileContract(label: string, make: () => Promise<WasmRunner>) {
  let shared: Promise<WasmRunner> | undefined;
  const runner = () => {
    shared ??= make();
    return shared;
  };
  const compile = async (name: string) =>
    wasmVerbsOf(await runner()).compile(fixture(name), { recompile: false });
  const must = (o: Outcome<Envelope>) => {
    assert.ok(o.ok, `expected an envelope, got ${JSON.stringify(!o.ok && o.error)}`);
    return o.value;
  };

  test(`${label}: a compile gives the hash, the imports in declaration order and an artifact`, async () => {
    const e = must(await compile("probe"));
    assert.match(e.artifactSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(e.imports, PROBE_IMPORTS);
    assert.ok(e.artifact.length > 0);
  });

  test(`${label}: each accepted fixture hashes as artifacts.json records, and a second compile agrees`, async () => {
    // Compile first so a missing wasmVerbs, not a missing record, is the failure while the driver is absent.
    const got: Record<string, string> = {};
    for (const name of ["identity", "objects", "probe"]) {
      got[name] = must(await compile(name)).artifactSha256;
    }
    assert.equal(must(await compile("probe")).artifactSha256, got.probe);
    assert.deepEqual(recorded(), got);
  });

  test(`${label}: sockets and http are disallowed-import, naming the interface`, async () => {
    for (const [name, iface] of [
      ["sockets", "wasi:sockets/tcp"],
      ["http", "rest-act:plugin/request"],
    ] as const) {
      const o = await compile(name);
      assert.ok(!o.ok, `${name} must be refused`);
      assert.equal(o.error.code, "disallowed-import");
      assert.ok(o.error.message.includes(iface), o.error.message);
    }
  });

  test(`${label}: a core module is invalid-component`, async () => {
    const o = await compile("not-a-component");
    assert.ok(!o.ok);
    assert.equal(o.error.code, "invalid-component");
  });

  test(`${label}: a component one byte over the cap is payload-too-large`, async () => {
    const v = wasmVerbsOf(await runner());
    const o = await v.compile(new Uint8Array(v.maxComponentBytes + 1), { recompile: false });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "payload-too-large");
  });

  test(`${label}: close`, async () => {
    await (await runner()).close();
  });
}
