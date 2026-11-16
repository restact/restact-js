// A fake wasm driver the deploy tests steer, and a rig that carries it (#27).
import { createHash } from "node:crypto";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";

type Deploy = NonNullable<Parameters<typeof deploy>[2]>;

export const WASM = "application/wasm";
export const MiB = 1024 * 1024;
// Not a real component: the fake driver never parses it; the real-pool tests use the fixtures.
export const COMPONENT = new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 1, 2, 3, 4]);
export const COMPONENT2 = new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 9, 9, 9, 9]);
// Differs from the component's own hash, so a core that hashed the component itself is caught.
export const ENV_SHA = "ab".repeat(32);
export const ENV_SHA2 = "cd".repeat(32);
export const PIN = "pin-fake-1";
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// The store key of ADR 0015 section 3: the component's hash and the pin.
export const artifactKey = (component: Uint8Array, pin: string) => `${sha256(component)}-${pin}`;
// Unsorted and versioned, as the compiler lists them.
export const IMPORTS = [
  "rest-act:plugin/object@0.1.0",
  "wasi:random/random@0.2.12",
  "rest-act:plugin/host@0.1.0",
  "rest-act:plugin/types@0.1.0",
];
export const STORED_IMPORTS = ["rest-act:plugin/host", "rest-act:plugin/object"];

export type Envelope = { artifactSha256: string; imports: string[]; artifact: Uint8Array };
export type CompileOutcome =
  | { ok: true; value: Envelope }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
export const envelope = (over: Partial<Envelope> = {}): CompileOutcome => ({
  ok: true,
  value: {
    artifactSha256: ENV_SHA,
    imports: IMPORTS,
    artifact: new Uint8Array([7, 7, 7]),
    ...over,
  },
});
export const refuse = (code: string, message = `fake ${code}`): CompileOutcome => ({
  ok: false,
  error: { code, message, minted: true },
});

// Records every compile; `next` decides the outcome. `pin` is mutable so a test can move it between deploys.
export function fakeWasm(
  next: (c: Uint8Array) => CompileOutcome | Promise<CompileOutcome> = () => envelope(),
) {
  const w = {
    pin: PIN,
    maxComponentBytes: 64,
    maxMemoryBytes: 32 * MiB, // below the 512 MiB header ceiling, so a clamp to the driver's would show
    next,
    compiles: [] as { component: Uint8Array; recompile: boolean }[],
    compile(component: Uint8Array, opts: { recompile: boolean }) {
      w.compiles.push({ component: new Uint8Array(component), recompile: opts.recompile });
      return Promise.resolve(w.next(component));
    },
    invoke: () => Promise.reject(new Error("deploy tests never run a component")),
  };
  return w;
}
export type FakeWasm = ReturnType<typeof fakeWasm>;

type WasmRigOpts = Omit<NonNullable<Parameters<typeof rig>[0]>, "runner"> & {
  wasm?: FakeWasm | null; // null: a runner without wasmVerbs
  composes?: boolean; // a runner that advertises composition
};
export function wasmRig(o: WasmRigOpts = {}) {
  const { wasm, composes, ...rest } = o;
  const w = wasm === null ? undefined : (wasm ?? fakeWasm());
  const runner = Object.assign(stubRunner(), {
    preempts: true,
    httpFrames: true,
    ...(composes ? { asyncImports: true } : {}),
    ...(w ? { wasmVerbs: w } : {}),
  });
  return { ...rig({ httpVerbs: {}, ...rest, runner }), wasm: w as FakeWasm };
}

export const deployWasm = (r: Rig, route: string, o: Deploy = {}) =>
  deploy(r, route, { as: "alice", ...o, ct: WASM, src: o.src ?? COMPONENT });
export const putWasm = (r: Rig, path: string, o: Deploy = {}) =>
  putCode(r, path, { as: "alice", ...o, ct: WASM, src: o.src ?? COMPONENT });
