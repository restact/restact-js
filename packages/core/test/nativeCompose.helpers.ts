// Fixtures for the native-composition tests (ADR 0040 section 7). Native verbs are registered through the rigs the other
// suites use, so the uploaded half of a tree is a stub program and the native half is a real handler.
import { composeRig } from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { outErr, type StubCall, type StubOutcome, stubRunner } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { NOTHING_RAN } from "./native.helpers.ts";
import { EMPTY, type Fn, type Obj, type ORig } from "./object.helpers.ts";

export { NOTHING_RAN };
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

// A rig whose driver advertises composition (as the Node pool does) with the native verbs registered.
export const crig = (entries: unknown, over: Parameters<typeof composeRig>[0] = {}) =>
  composeRig({ nativeVerbs: entries, ...over });

type Imports = {
  compose?: { invoke?: (route: string, input: Uint8Array, o?: { remainingMs: number }) => unknown };
  identity?: { claim?: (n: string) => unknown };
};
// A guest's compose call from inside a stub handler, with the budget the core gave this frame.
export function composeFrom(
  c: StubCall,
  route: string,
  input = "",
  remainingMs = c.opts.deadlineMs,
) {
  const imp = (c.opts.imports as Imports | undefined)?.compose;
  if (typeof imp?.invoke !== "function") throw new Error("the core supplied no compose import");
  return Promise.resolve(
    imp.invoke.call(imp, route, new TextEncoder().encode(input), { remainingMs }),
  ) as Promise<Uint8Array>;
}

// A one-line program for a stub that owns the object import (objectRig): JSON steps, a refusal from a call is passed up
// as the verb's own error unless the step says "catch", as a guest that returns it does.
export type Plan =
  | ["call", string, ("catch" | "pass")?]
  | ["setAt", string, string, string]
  | ["setAtIf", string, string, string]
  | ["claim", string]
  | ["out", string]
  | ["fail", string, string, boolean];
export const plan = (...s: Plan[]) => JSON.stringify(s);
export function planner(r: ORig) {
  const run: Fn = async (o: Obj, c) => {
    let last: unknown = EMPTY;
    for (const s of JSON.parse(c.source) as Plan[]) {
      if (s[0] === "out") last = s[1];
      else if (s[0] === "fail") return { fail: { code: s[1], message: s[2], minted: s[3] } };
      else if (s[0] === "claim") {
        const id = (c.opts.imports as Imports).identity;
        last = id?.claim?.(s[1]) ?? "<none>";
      } else if (s[0] === "setAt") await o.setAt?.(s[1], s[2], { tag: "text", val: s[3] });
      else if (s[0] === "setAtIf") {
        try {
          await o.setAtIf?.(s[1], s[2], { tag: "text", val: s[3] }, undefined);
        } catch {
          // a refused setAtIf is the case under test; the verb goes on
        }
      } else {
        try {
          last = dec(await composeFrom(c, s[1], ""));
        } catch (e) {
          if (s[2] === "catch") last = "caught";
          else throw e;
        }
      }
    }
    return last;
  };
  r.use(run);
  return r;
}
// An uploaded verb with its recorded edges, executable by anyone, written to the store as a deploy would.
export const stored = (
  r: Rig,
  route: string,
  kind: "action" | "function",
  src: string,
  edges: [string, "action" | "function"][] = [],
  owner = "alice",
) =>
  putRaw(r, route, {
    owner,
    policy: { execute: ["public"] },
    src,
    declarations: { kind, callGraph: edges.map(([verb, k]) => ({ verb, kind: k })) },
  });

// A driver that records the tree of every call and, when asked, applies the workerd front's rule (front.ts:421-427): a
// nested call whose token names no live tree is answered unavailable with nothing run, a root never takes a live token,
// and no token may open two trees.
export type TreeRec = {
  source: string;
  tree?: { token: string; tenant?: string; nested?: boolean };
  id?: string;
  input: string;
};
export function treeStub(
  behave: (c: StubCall, rec: TreeRec) => StubOutcome | Promise<StubOutcome>,
  o: { front?: boolean; composes?: false } = {},
) {
  const recs: TreeRec[] = [];
  const live = new Map<string, string | undefined>();
  const opened = new Set<string>();
  const reopened: string[] = [];
  const refused: string[] = [];
  const s = stubRunner(async (c) => {
    const opts = c.opts as StubCall["opts"] & { tree?: TreeRec["tree"]; correlationId?: string };
    const rec: TreeRec = {
      source: c.source,
      input: dec(c.input),
      ...(opts.tree ? { tree: opts.tree } : {}),
      ...(opts.correlationId ? { id: opts.correlationId } : {}),
    };
    recs.push(rec);
    const t = opts.tree;
    let owns = false;
    if (o.front && t) {
      if (t.nested === true) {
        if (!live.has(t.token)) {
          refused.push(c.source);
          return outErr("unavailable", NOTHING_RAN, true);
        }
      } else {
        if (opened.has(t.token)) reopened.push(t.token);
        opened.add(t.token);
        live.set(t.token, t.tenant);
        owns = true;
      }
    }
    try {
      return await behave(c, rec);
    } finally {
      if (owns && t) live.delete(t.token);
    }
  });
  return Object.assign(
    s,
    { asyncImports: true, preempts: true, composes: o.composes },
    {
      recs,
      reopened,
      refused,
    },
  );
}
