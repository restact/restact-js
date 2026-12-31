// Shared rig for the object-import tests (ADR 0013). A stub runner whose handler is plain JS calling
// `opts.imports.object.*`, as the real runner's bridge does, over a real core and `memoryStore()`.
import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { ensureGen } from "../../runner/test/helpers.ts";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool, type PoolOpts } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore, Principal, Stored, VerbStore } from "../src/index.ts";
import { type Flags, IN_PROCESS } from "./compose.helpers.ts";
import { aliceOperator, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { outErr, outOk, type StubCall, stubRunner } from "./helpers.ts";

export { IN_PROCESS, seed };

// A rig for suites that assert paths with no object: implicit binding (ADR 0027) and no anchors created for deploys.
export const implicitRig: typeof rig = (o = {}) =>
  rig({ objectBinding: "implicit", noAnchors: true, ...o });
export const NONE = "<none>"; // how an undefined result is written into a verb's output

// Every function of the `object` interface the guest sees as `obj.*`; absent ones are undefined.
export type Obj = Record<string, ((...a: unknown[]) => unknown) | undefined> & {
  path?: () => string | undefined;
  get?: (name: string) => unknown;
  getAt?: (path: string, name: string) => unknown;
};
// A verb result that is an empty output (a 204 answers with no body), which JSON never writes.
export const EMPTY = Symbol("empty output");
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
    operator?: (p: Principal) => boolean; // ADR 0027: who may deploy at root scope
    mayCreate?: unknown; // ADR 0050, passed through to rig
    objectBinding?: "implicit" | "strict"; // ADR 0027; these suites assert paths with no object, so they default to implicit
    ownerQuota?: unknown; // ADR 0033, passed through to rig
    http?: true; // the runner reports HTTP frames and the core opts in, so `http=true` deploys
    // Passed through to rig, for the webhook suites.
    secrets?: unknown;
    webhooks?: unknown;
    idempotency?: unknown;
    mcp?: true;
    admission?: unknown;
    requestTimeoutMs?: number;
    siteCheckTimeMs?: number; // ADR 0049
    // ADR 0040: native verbs, passed through to rig.
    nativeVerbs?: unknown;
    runsAsOwner?: unknown; // ADR 0038, passed through to rig
    grants?: unknown; // the host's grant ceiling, passed through to rig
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
        if (v === EMPTY) return outOk("");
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
  // The suites here assert what happens on a path with no object, which a strict deploy would have created.
  // alice is the operator, since the suites here deploy root verbs (ADR 0027 section 2)
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    operator: aliceOperator,
    ...rest,
    runner: stub,
    ...(http ? { httpVerbs: {} } : {}),
  });
  return Object.assign(r, {
    use(f: Fn) {
      fn = f;
    },
    imports: () => seen,
  });
}

// A store with its write methods left out, so a host serves the read tier over it.
export const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};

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
  const f = i.foreignBelow?.bind(i);
  if (f) o.foreignBelow = (p, w, l) => Promise.resolve(f(p, w, l));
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

// The core turns any runner failure it does not mint a status for into `500 internal "the verb failed"` and drops the
// runner's own code and message, so a flaky 500 shows nothing of why (#217). The runner is host-supplied, so the real
// drivers are wrapped here to note each failed or thrown call, each worker's error and exit, each load error and the
// guest's log and stderr lines (a pool-level onLog turns log forwarding on in the workers); the notes are printed
// only when the test fails.
const trail: string[] = [];
const note = (s: string) => trail.push(`+${Math.round(performance.now())}ms ${s}`);

const thrown = (e: unknown) => (e instanceof Error ? (e.stack ?? e.message) : JSON.stringify(e));
// The core's imports as the runner sees them. Both drivers reduce a non-refusal throw from one to a bare
// `host-error` and drop the error, so the throw is noted here, where it is still whole.
function watched(imports: unknown) {
  if (!imports || typeof imports !== "object") return imports;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [iface, fns] of Object.entries(imports as Record<string, Record<string, unknown>>)) {
    if (!fns || typeof fns !== "object") {
      out[iface] = fns;
      continue;
    }
    out[iface] = {};
    for (const [fn, f] of Object.entries(fns)) {
      out[iface][fn] =
        typeof f !== "function"
          ? f
          : (...a: unknown[]) => {
              try {
                const v = f.apply(fns, a);
                if (typeof (v as PromiseLike<unknown>)?.then === "function") {
                  return (v as Promise<unknown>).then(undefined, (e: unknown) => {
                    note(`import ${iface}.${fn} rejected: ${thrown(e)}`);
                    throw e;
                  });
                }
                return v;
              } catch (e) {
                note(`import ${iface}.${fn} threw: ${thrown(e)}`);
                throw e;
              }
            };
    }
  }
  return out;
}

function traced<T extends object>(driver: T, label: string): T {
  const call = driver as unknown as Record<
    "invoke" | "validate",
    (...a: unknown[]) => Promise<unknown>
  >;
  return new Proxy(driver, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (key !== "invoke" && key !== "validate")
        return typeof v === "function" ? v.bind(target) : v;
      return async (...a: unknown[]) => {
        const o = a[2] as { imports?: unknown } | undefined;
        if (key === "invoke" && o?.imports) a = [a[0], a[1], { ...o, imports: watched(o.imports) }];
        const t0 = performance.now();
        try {
          const out = (await call[key](...a)) as { ok?: boolean; error?: unknown };
          if (out?.ok === false) {
            note(
              `${label} ${key} failed after ${Math.round(performance.now() - t0)}ms: ${JSON.stringify(out.error)}`,
            );
          }
          return out;
        } catch (e) {
          note(
            `${label} ${key} threw after ${Math.round(performance.now() - t0)}ms: ${(e as Error)?.stack ?? e}`,
          );
          throw e;
        }
      };
    },
  });
}
const onLog = (e: unknown) => note(`worker log: ${JSON.stringify(e)}`);

// A main-thread load error is reduced to "the runner could not be built (Error)"; note its message first.
const wasm = {
  bytes: async (n: string) => {
    try {
      return new Uint8Array(readFileSync(join(ensureGen(), n)));
    } catch (e) {
      note(`wasm.bytes(${n}) threw: ${thrown(e)}`);
      throw e;
    }
  },
};

// A worker's own error and exit code never reach the pool's caller; the diagnostics channel announces each worker.
subscribe("worker_threads", (m) => {
  const w = (m as { worker: import("node:worker_threads").Worker }).worker;
  // threadId reads -1 once the worker has exited, so keep the one it started with.
  const id = w.threadId;
  note(`worker ${id} started`);
  w.on("error", (e) => note(`worker ${id} error: ${thrown(e)}`));
  w.on("exit", (code) => note(`worker ${id} exit ${code}`));
});

export const tracedPool = async (opts: PoolOpts = {}) =>
  traced(await makePool({ wasm, onLog, ...opts }), "pool");
// `asyncImports: false` forces the synchronous build, the one a runtime without JSPI gets.
export const tracedRunner = async (extra: { asyncImports?: boolean } = {}) =>
  traced(
    await makeRunner({ wasm, onLog, ...extra } as Parameters<typeof makeRunner>[0]),
    "in-process runner",
  );

// Call once at the top of a test file that uses the traced drivers; a passing test prints nothing.
export function keepEvidence() {
  beforeEach(() => {
    trail.length = 0;
  });
  afterEach((t) => {
    // `passed` is set on a hook's context at run time but missing from @types/node's SuiteContext | TestContext.
    if ((t as { passed?: boolean }).passed === false) {
      console.error(
        `runner evidence for "${t.name}":\n  ${trail.join("\n  ") || "(nothing recorded)"}`,
      );
    }
  });
}
