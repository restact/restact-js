// Shared rig for the object-import tests (ADR 0013). A stub runner whose handler is plain JS calling
// `opts.imports.object.*`, as the real runner's bridge does, over a real core and `memoryStore()`.
import assert from "node:assert/strict";
import type { ObjectStore, Stored, VerbStore } from "../src/index.ts";
import { type Flags, IN_PROCESS } from "./compose.helpers.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";

export { IN_PROCESS, seed };
export const NONE = "<none>"; // how an undefined result is written into a verb's output

// Every function of the `object` interface the guest sees as `obj.*`; absent ones are undefined.
export type Obj = Record<string, ((...a: unknown[]) => unknown) | undefined> & {
  path?: () => string | undefined;
  get?: (name: string) => unknown;
  getAt?: (path: string, name: string) => unknown;
};
export type Fn = (o: Obj, c: StubCall) => unknown | Promise<unknown>;

// Returned by a stub verb to end the invocation with this error, as a trap or an error return does.
export type Fail = { fail: { code: string; message: string; minted: boolean } };
export const fail = (code: string, message = "m", minted = false): Fail => ({
  fail: { code, message, minted },
});

export type ORig = Rig & { use(fn: Fn): void; imports: () => Record<string, unknown>[] };

export function objectRig(
  o: {
    flags?: Flags;
    objects?: (inner: ObjectStore) => ObjectStore;
    maxObjectBytes?: number;
    maxShapeChildren?: number;
    maxPathBytes?: number;
    verbs?: (inner: VerbStore) => VerbStore;
    configured?: boolean;
    dataProperties?: unknown; // ADR 0018 declarations, passed through to rig
    http?: true; // the runner reports HTTP frames and the core opts in, so `http=true` deploys
  } = {},
): ORig {
  const flags = o.flags ?? { asyncImports: true, preempts: true };
  let fn: Fn = () => "unset";
  const seen: Record<string, unknown>[] = [];
  const stub = Object.assign(
    stubRunner(async (c) => {
      const imports = c.opts.imports as { object?: Obj } | undefined;
      seen.push((imports?.object ?? {}) as Record<string, unknown>);
      try {
        // A guest calling an unsupplied function aborts; a throw here makes a missing import fail loudly, not as none.
        const have = (imports?.object ?? {}) as Obj;
        const strict = new Proxy(have, {
          get(t, k) {
            if (!(k in t)) throw new Error(`the object import has no ${String(k)}`);
            return t[k as string];
          },
        });
        const v = await fn(strict, c);
        const f = (v as Fail | undefined)?.fail;
        if (f && typeof f === "object") return outErr(f.code, f.message, f.minted);
        return outOk(JSON.stringify(v, (_k, x) => (x === undefined ? NONE : x)));
      } catch (e) {
        const x = e as { code?: unknown; message?: unknown };
        // A refusal the core minted ends the invocation as the real runner does; anything else is a harness fault.
        if (typeof x?.code === "string" && typeof x.message === "string") {
          return outErr(x.code, x.message, true);
        }
        throw e;
      }
    }),
    flags,
  );
  if (o.http) Object.assign(stub, { httpFrames: true });
  const { http, ...rest } = o;
  const r = rig({ ...rest, runner: stub, ...(http ? { httpVerbs: {} } : {}) });
  return Object.assign(r, {
    use(f: Fn) {
      fn = f;
    },
    imports: () => seen,
  });
}

// The object store as an async backend sees it: no `sync` marker, every answer a promise.
export const asyncStore = (i: ObjectStore): ObjectStore => {
  const o: ObjectStore = {
    consistency: i.consistency,
    atomicConditional: i.atomicConditional,
    getObject: (p) => Promise.resolve(i.getObject(p)),
  };
  const a = i.getAccess?.bind(i);
  if (a) o.getAccess = (p) => Promise.resolve(a(p));
  const c = i.children?.bind(i);
  if (c) o.children = (p, k) => Promise.resolve(c(p, k));
  const w = i.putObject?.bind(i);
  if (w) o.putObject = (p, n, v) => Promise.resolve(w(p, n, v));
  const d = i.deleteObject?.bind(i);
  if (d) o.deleteObject = (p, v) => Promise.resolve(d(p, v));
  return o;
};

// Runs a call the verb may catch and returns the refusal it raised; "ok" when none.
export async function refusal(f: () => unknown): Promise<{ code: string; message: string }> {
  try {
    await f();
    return { code: "ok", message: "" };
  } catch (e) {
    const x = e as { code?: unknown; message?: unknown };
    // A plain Error is a missing import or a harness fault: keep its text so the failure says why.
    return typeof x?.code === "string"
      ? { code: x.code, message: String(x.message) }
      : { code: `harness: ${String(x?.message ?? e)}`, message: "" };
  }
}

// The store loses its first `n` conditional writes (answers false) and runs `onLose` at each, so a test can
// change the stored state under the call being decided. Synchronous, like memoryStore().
export const losing =
  (n: number, onLose?: (inner: ObjectStore) => void) =>
  (i: ObjectStore): ObjectStore => {
    let left = n;
    return {
      ...i,
      putObject: (p, next, v) => {
        if (left > 0) {
          left--;
          onLose?.(i);
          return false;
        }
        return i.putObject?.(p, next, v) ?? false;
      },
    };
  };

// Moves `path` to `policy` once, between the decision's reads and the write, then lets the write through with
// whatever version it was given. A write that sends the version its decision read is refused as a lost race and
// decided again (against the new policy); one that fetched a fresh version would overwrite it. The move happens
// at the first putObject, or earlier at a getObject beyond the one that reads the members at the access version.
export const moving =
  (path: string, policy: Record<string, unknown>) =>
  (i: ObjectStore): ObjectStore => {
    let moved = false;
    let reads = 0;
    const move = () => {
      if (moved) return;
      moved = true;
      const o = i.getObject(path) as Stored;
      const { version, ...rest } = o;
      i.putObject?.(path, { ...rest, policy }, version);
    };
    return {
      ...i,
      getAccess: (p) => {
        reads = 0;
        return (i.getAccess ?? i.getObject).call(i, p);
      },
      getObject: (p) => {
        if (p === path && ++reads > 1) move();
        return i.getObject(p);
      },
      putObject: (p, next, v) => {
        if (p === path) move();
        return i.putObject?.(p, next, v) ?? false;
      },
    };
  };

// The object as it is stored, rewritten with `over` (a policy change, growth) at its current version.
export async function rewrite(
  s: ObjectStore,
  path: string,
  over: Partial<Pick<Stored, "owner" | "policy" | "members">>,
) {
  const o = await s.getObject(path);
  assert.ok(o, `${path} must exist to be rewritten`);
  const { version, ...rest } = o;
  assert.equal(typeof (await s.putObject?.(path, { ...rest, ...over }, version)), "string");
}

export const text = (val: string) => ({ tag: "text", val });
export const json = (val: string) => ({ tag: "json", val });

// POST (or GET for a function) the route as `as`, returning the status and the parsed output.
export async function run(r: Rig, route: string, as: string | null = "alice", method = "POST") {
  const res = await r.call(method, `/${route}`, {
    ...(as === null ? {} : { as }),
    ...(method === "POST" ? { body: "x" } : {}),
  });
  // a clone, so a test can still read the returned `res`
  const body = await res.clone().text();
  let out: unknown;
  try {
    out = JSON.parse(body);
  } catch {
    out = body;
  }
  return { status: res.status, out, res };
}
