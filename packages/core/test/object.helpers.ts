// Shared rig for the object-import tests (ADR 0013). A stub runner whose handler is plain JS calling
// `opts.imports.object.*`, as the real runner's bridge does, over a real core and `memoryStore()`.
import type { ObjectStore } from "../src/index.ts";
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

export type ORig = Rig & { use(fn: Fn): void; imports: () => Record<string, unknown>[] };

export function objectRig(
  o: { flags?: Flags; objects?: (inner: ObjectStore) => ObjectStore; maxObjectBytes?: number } = {},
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
  const r = rig({ ...o, runner: stub });
  return Object.assign(r, {
    use(f: Fn) {
      fn = f;
    },
    imports: () => seen,
  });
}

// The object store as an async backend sees it: no `sync` marker, every answer a promise.
export const asyncStore = (i: ObjectStore): ObjectStore => ({
  consistency: i.consistency,
  atomicConditional: i.atomicConditional,
  getObject: (p) => Promise.resolve(i.getObject(p)),
  ...(i.getAccess ? { getAccess: (p: string) => Promise.resolve(i.getAccess?.(p)) } : {}),
  ...(i.putObject
    ? {
        putObject: (p: string, n: never, v: string | null) =>
          Promise.resolve(i.putObject?.(p, n, v)),
      }
    : {}),
});

export const text = (val: string) => ({ tag: "text", val });
export const json = (val: string) => ({ tag: "json", val });

// POST (or GET for a function) the route as `as`, returning the status and the parsed output.
export async function run(r: Rig, route: string, as: string | null = "alice", method = "POST") {
  const res = await r.call(method, `/${route}`, {
    ...(as === null ? {} : { as }),
    ...(method === "POST" ? { body: "x" } : {}),
  });
  const body = await res.text();
  let out: unknown;
  try {
    out = JSON.parse(body);
  } catch {
    out = body;
  }
  return { status: res.status, out, res };
}
