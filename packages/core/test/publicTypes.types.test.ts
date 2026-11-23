// Compile-time only (pnpm typecheck): the core's public type names and the surface it no longer has (#111, #51).
// node --test finds no tests here and passes; the pins are the tsc errors.
import type { Runner, WasmVerbs } from "../../runner/src/index.ts";
import type { Core, ObjectStore, VerbRunner, WasmVerbDriver } from "../src/index.ts";

// #51: the core's driver types and the runner package's own Runner and WasmVerbs import side by side, no aliasing.
// The package values must satisfy the core's structural types (httpReal.test.ts casts with `as never`, so it
// pins nothing here).
export function sideBySide(r: Runner, w: WasmVerbs): [VerbRunner, WasmVerbDriver] {
  return [r, w];
}
export function runnerCarriesItsDriver(r: Runner): WasmVerbDriver {
  return r.wasmVerbs;
}

// #111: the old core names are gone; the runner package keeps its own, which is why the core must not reuse them.
// @ts-expect-error the core no longer exports Runner
export type NoRunner = import("../src/index.ts").Runner;
// @ts-expect-error the core no longer exports WasmVerbs
export type NoWasmVerbs = import("../src/index.ts").WasmVerbs;
// @ts-expect-error the unused Query shape is removed
export type NoQuery = import("../src/index.ts").Query;
// @ts-expect-error the unused QueryPage shape is removed
export type NoQueryPage = import("../src/index.ts").QueryPage;

// ObjectStore has no query member: the key check is tighter than an excess-property literal, which a spread skips.
export const noQueryKey: "query" extends keyof ObjectStore ? never : true = true;
export function noQueryLiteral(): ObjectStore {
  return {
    consistency: "eventual",
    atomicConditional: false,
    getObject: () => undefined,
    // @ts-expect-error excess property: ObjectStore.query is removed
    query: () => ({}),
  };
}

// target stays required and positional (null is a valid value, omission is not).
export function targetRequired(core: Core<unknown>, req: Request): void {
  // @ts-expect-error a two-argument call is refused
  void core.fetch(req, {});
  void core.fetch(req, {}, null);
}
