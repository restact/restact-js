// Shared pieces for the objectDelete* suites (#703): the calls, the routes and the store wrappers.
import type { ObjectStore, Stored } from "../src/index.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { asyncStore, type Obj, refusal } from "./object.helpers.ts";

export const DELETED = "the object was deleted earlier in this call";
export const OPEN = { read: ["public"], write: ["public"], delete: ["public"] };
// The object hidden from everyone but its owner.
export const HIDDEN = { read: ["owner"], write: ["owner"], delete: ["owner"] };
// Readable by all, deleted by its owner alone.
export const SHOWN = { read: ["public"], write: ["public"], delete: ["owner"] };

export const STORES = [
  ["a sync store", (i: ObjectStore) => i],
  ["an async store", asyncStore],
] as const;

export const del = async (o: Obj) => (await refusal(() => o.delete?.())).code;
export const delAt = async (o: Obj, path: unknown) =>
  (await refusal(() => o.deleteAt?.(path))).code;
export const code = (v: unknown) => (v as { code: string }).code;

export const exists = async (r: { inner: ObjectStore }, path: string) =>
  (await r.inner.getObject(path)) !== undefined;
export const members = async (r: { inner: ObjectStore }, path: string) =>
  (await r.inner.getObject(path))?.members;
export const count = (r: Pick<Rig, "spy">, op: string) =>
  r.spy.calls.filter((c) => c === op).length;

// Everything a caller can see of a response.
export const seen = async (res: Response) => ({
  status: res.status,
  headers: [...res.headers].sort(),
  body: await res.text(),
});

// The object as stored, rewritten at its current version; synchronous, for a store wrapper's hook.
export function replace(i: ObjectStore, path: string, over: Partial<Omit<Stored, "version">>) {
  const { version, ...rest } = i.getObject(path) as Stored;
  i.putObject?.(path, { ...rest, ...over }, version);
}
export function drop(i: ObjectStore, path: string) {
  i.deleteObject?.(path, (i.getObject(path) as Stored).version);
}

// The store loses its first `n` conditional deletes and runs `onLose` at each, so a test can change the stored state
// under the call being decided.
export const losingDelete =
  (n: number, onLose?: (inner: ObjectStore) => void) =>
  (i: ObjectStore): ObjectStore => {
    let left = n;
    return {
      ...i,
      deleteObject: (p, v) => {
        if (left > 0) {
          left--;
          onLose?.(i);
          return false;
        }
        return i.deleteObject?.(p, v) ?? false;
      },
    };
  };
