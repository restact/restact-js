// The frame the held-write sizing suites run, and its small helpers.
import assert from "node:assert/strict";
import type { Json, ObjectStore } from "../src/index.ts";
import { HTTP, status } from "./heldGuard.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { asyncStore, type Obj, objectRig, refusal, run, seed, text } from "./object.helpers.ts";

export type Members = Record<string, Json>;
export type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
export type Rig = ReturnType<typeof objectRig>;

export const bytes = (m: Members) => Buffer.byteLength(JSON.stringify(m));
export const noAccess = (i: ObjectStore): ObjectStore => ({ ...i, getAccess: undefined });
export const STORES: [string, Opts["objects"]][] = [
  ["the default store", undefined],
  ["an asynchronous store", asyncStore],
  ["a store without getAccess", noAccess],
];

// Runs `steps` as the verb at /a/b:v, called by its owner, over the objects in `stored`.
export async function frame(
  o: { opts?: Opts; http?: boolean; stored?: Record<string, Members> },
  steps: (obj: Obj, r: Rig) => unknown,
) {
  const r = objectRig({ ...(o.http ? { http: true as const } : {}), ...o.opts });
  for (const [path, members] of Object.entries(o.stored ?? {})) {
    await seed(r.inner, path, { members });
  }
  await putRaw(r, "a:v", {
    policy: { execute: ["public"] },
    ...(o.http ? { declarations: HTTP } : {}),
  });
  r.use(async (obj, c) => {
    await steps(obj, r);
    if (o.http) status(c, 200);
    return "done";
  });
  const res = await run(r, "a/b:v");
  assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  const members = async (path = "/a/b") => (await r.inner.getObject(path))?.members;
  return { r, res, members };
}
export const ok = (res: { status: number; out: unknown }) =>
  assert.equal(res.status, 200, JSON.stringify(res.out));
export const set = async (o: Obj, name: string, v: string) =>
  (await refusal(() => o.set?.(name, text(v)))).code;
export const setAt = async (o: Obj, path: string, name: string, v: string) =>
  (await refusal(() => o.setAt?.(path, name, text(v)))).code;

export const names = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`);
