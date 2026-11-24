// A VerbStore wrapper that logs every read with its arguments, so a test can assert which reads a call made and which
// it never made. `over` replaces a method but the call is still logged first.
import type { VerbStore } from "../src/index.ts";

export type StoreCall = [method: "list" | "get" | "candidates", ...args: unknown[]];

export function logVerbs(
  inner: VerbStore,
  over: Partial<Pick<VerbStore, "list" | "get" | "candidates">> = {},
) {
  const log: StoreCall[] = [];
  // Resolved at call time, so a store that lacks `candidates` fails when it is called, not when it is wrapped.
  const m =
    (name: StoreCall[0]) =>
    (...a: unknown[]) => {
      log.push([name, ...a]);
      const f = (over[name] ?? inner[name]) as (...x: unknown[]) => unknown;
      return f.apply(inner, a);
    };
  const store = {
    atomicConditional: inner.atomicConditional,
    ...(inner.sync ? { sync: true as const } : {}),
    list: m("list"),
    get: m("get"),
    candidates: m("candidates"),
    ...(inner.put ? { put: inner.put.bind(inner) } : {}),
    ...(inner.delete ? { delete: inner.delete.bind(inner) } : {}),
  } as VerbStore;
  return Object.assign(store, { log });
}

// The arguments of every call to one method.
export const argsOf = (log: readonly StoreCall[], method: StoreCall[0]) =>
  log.filter((c) => c[0] === method).map((c) => c.slice(1));
