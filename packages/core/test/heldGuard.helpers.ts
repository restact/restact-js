// A frame run twice over, on two cores that differ only in the object stored at /hid/x, for the held-write guard suites.
import assert from "node:assert/strict";
import type { ObjectStore } from "../src/index.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { type Obj, objectRig, seed } from "./object.helpers.ts";

export const OPEN = { read: ["public"], write: ["public"], delete: ["public"] };
export const HIDDEN = { read: ["owner"], write: ["owner"], delete: ["owner"] };
export const HTTP = {
  kind: "action",
  httpVerb: { requestHeaders: [], produces: [], redirects: "none" },
};
export type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
export type Rig = ReturnType<typeof objectRig>;

export const status = (c: { opts: { imports?: unknown } }, n: number) =>
  (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(n);

// Records the paths the ancestor guard read.
export const counting =
  (reads: string[]) =>
  (i: ObjectStore): ObjectStore => ({
    ...i,
    foreignBelow: (p, ...rest) => {
      reads.push(p);
      return (i.foreignBelow as NonNullable<ObjectStore["foreignBelow"]>)(p, ...rest);
    },
  });

export type World = {
  http: boolean;
  hidden?: boolean;
  opts?: Opts;
  plant?: (r: Rig) => unknown;
  // The paths whose stored state is read back.
  paths?: readonly string[];
  steps: (o: Obj) => unknown;
};

// bob runs alice's verb a:v at /a/b under strict binding.
export async function world(w: World) {
  const r = objectRig({
    objectBinding: "strict",
    ...(w.http ? { http: true as const } : {}),
    ...w.opts,
  });
  await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
  if (w.hidden) await seed(r.inner, "/hid/x", { owner: "alice", policy: HIDDEN });
  await w.plant?.(r);
  await putRaw(r, "a:v", {
    policy: { execute: ["public"] },
    ...(w.http ? { declarations: HTTP } : {}),
  });
  r.use(async (o, c) => {
    const out = await w.steps(o);
    if (w.http) status(c, 200);
    return out ?? "done";
  });
  const before = w.hidden ? await r.inner.getObject("/hid/x") : undefined;
  const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
  assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  if (w.hidden) {
    assert.deepEqual(await r.inner.getObject("/hid/x"), before, "the hidden object is untouched");
  }
  const stored: Record<string, unknown> = {};
  for (const p of w.paths ?? []) stored[p] = (await r.inner.getObject(p))?.members;
  return { answer: await snapshot(res), stored, r };
}
