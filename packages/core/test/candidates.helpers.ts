// A VerbStore wrapper that logs every read with its arguments, so a test can assert which reads a call made and which
// it never made. `over` replaces a method but the call is still logged first.
import assert from "node:assert/strict";
import type { VerbStore } from "../src/index.ts";
import { keepStrict } from "./helpers.ts";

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
  return Object.assign(keepStrict(store, inner), { log });
}

// The arguments of every call to one method.
// The request deadline's trailing `{ signal }`, and the `undefined` the core passes for a parameter it skips, are not
// one of the call's own arguments (#240).
const ownArgs = (a: unknown[]) => {
  const last = a[a.length - 1] as { signal?: unknown } | undefined;
  const own =
    last && typeof last === "object" && last.signal instanceof AbortSignal ? a.slice(0, -1) : a;
  while (own.length > 0 && own[own.length - 1] === undefined) own.pop();
  return own;
};
export const argsOf = (log: readonly StoreCall[], method: StoreCall[0]) =>
  log.filter((c) => c[0] === method).map((c) => ownArgs(c.slice(1)));

type Sync<T> = Exclude<T, Promise<unknown>>;
export type SyncVerbs = Omit<VerbStore, "list" | "candidates"> & {
  list(...a: Parameters<VerbStore["list"]>): Sync<ReturnType<VerbStore["list"]>>;
  candidates(...a: Parameters<VerbStore["candidates"]>): Sync<ReturnType<VerbStore["candidates"]>>;
};

// A sync store answers with values. This view types them that way and fails at runtime if one is a promise.
export function syncVerbs(v: VerbStore): SyncVerbs {
  const val = (x: unknown) => {
    assert.ok(!(x instanceof Promise), "a sync store answers with a value, not a promise");
    return x;
  };
  return Object.assign(Object.create(v) as VerbStore, {
    list: (...a: Parameters<VerbStore["list"]>) => val(v.list(...a)),
    candidates: (...a: Parameters<VerbStore["candidates"]>) => val(v.candidates(...a)),
  }) as SyncVerbs;
}
