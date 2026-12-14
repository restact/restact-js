// The core as a user builds it on a runtime: memory stores and the real in-process runner. No node: imports, it
// runs inside workerd. The checks deploy and invoke one JavaScript verb; the runner smoke owns wasm verbs.
import { createRunner } from "../../../runner/src/index.ts";
import { type CoreOptions, createCore, memoryStore, type ObjectStore } from "../../src/index.ts";

// The object store as an async backend answers: no `sync` marker, every method a promise.
function asyncObjects(i: ObjectStore): ObjectStore {
  const o: ObjectStore = {
    consistency: i.consistency,
    atomicConditional: i.atomicConditional,
    getObject: (p) => Promise.resolve(i.getObject(p)),
  };
  if (i.getAccess) o.getAccess = (p) => Promise.resolve(i.getAccess?.(p));
  if (i.children) o.children = (p, k) => Promise.resolve(i.children?.(p, k) as never);
  if (i.putObject) o.putObject = (p, n, v) => Promise.resolve(i.putObject?.(p, n, v) as never);
  if (i.deleteObject) o.deleteObject = (p, v) => Promise.resolve(i.deleteObject?.(p, v) as never);
  if (i.foreignBelow) {
    o.foreignBelow = (p, w, l) => Promise.resolve(i.foreignBelow?.(p, w, l) as never);
  }
  return o;
}

// `GET /__smoke/imports` answers what the runner reports and whether the store it sits on is async, ahead of the core.
export const IMPORTS_PATH = "/__smoke/imports";
// ADR 0040: a second core mounted here serves two native functions beside nothing else.
export const NATIVE_BASE = "/native";

export function handler(wasm?: { modules: Record<string, WebAssembly.Module> }) {
  const m = memoryStore();
  const runner = createRunner(wasm ? { wasm } : {});
  // Where the runner awaits any store, the smoke gives it one that answers with promises.
  const asyncStore = (runner.asyncImports as boolean) === true;
  const core = createCore({
    basePath: "/restact",
    runner,
    trustedVerbs: true, // this smoke deploys its own verb; the in-process runner cannot preempt (ADR 0019)
    objects: asyncStore ? asyncObjects(m.objects) : m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    mcp: true,
    accessors: { implicitBinding: "allow" }, // ADR 0039: the smoke dispatches a bare GET to an accessor verb on each runtime
    runsAsOwner: true, // ADR 0038: the smoke calls an opted-in verb as another principal on each runtime
    // Implicit binding: the smoke's checks deploy without anchors. The option's warning is expected here.
    objectBinding: "implicit",
    // The caller is whoever `x-smoke-as` names; no header is "smoke": an owner needs a name to lend, so no caller is anonymous.
    principal: {
      configured: true,
      identityFields: ["x-smoke-as"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req: Request) =>
        Promise.resolve({
          principal: {
            sub: req.headers.get("x-smoke-as") ?? "smoke",
            roles: [],
            groups: [],
            scopes: [],
            claims: new Map(),
          },
        }),
    },
  });
  // ADR 0040 section 12: the in-process runner with trustedVerbs serves native verbs only beside a VerbStore with no write
  // methods, so no caller can upload code the runner cannot preempt.
  const n = memoryStore();
  const readOnlyVerbs = {
    atomicConditional: n.verbs.atomicConditional,
    list: n.verbs.list.bind(n.verbs),
    candidates: n.verbs.candidates.bind(n.verbs),
    get: n.verbs.get.bind(n.verbs),
  };
  const nativeCore = createCore({
    basePath: NATIVE_BASE,
    runner,
    trustedVerbs: true,
    objects: n.objects,
    verbs: readOnlyVerbs,
    mcp: false,
    principal: {
      configured: false,
      identityFields: [],
      challenge: 'Bearer realm="restact"',
      authenticate: () =>
        Promise.resolve({
          principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() },
        }),
    },
    nativeVerbs: [
      {
        route: "smoke/first:echo",
        kind: "function",
        owner: "platform",
        policy: { execute: "public" },
        produces: "text/plain",
        handler: () => new TextEncoder().encode("native-first"),
      },
      {
        // A promise that never settles: the core answers 504 at the wall, on every runtime.
        route: "smoke/second:hang",
        kind: "function",
        owner: "platform",
        policy: { execute: "public" },
        wallMs: 300,
        handler: () => new Promise<Uint8Array>(() => {}),
      },
    ],
  } as unknown as CoreOptions);
  // Target null: these runtimes give no request target, only `request.url` as their server built it (ADR 0004).
  return (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === IMPORTS_PATH) {
      return Promise.resolve(Response.json({ asyncImports: runner.asyncImports, asyncStore }));
    }
    return path.startsWith(`${NATIVE_BASE}/`)
      ? nativeCore.fetch(req, {}, null)
      : core.fetch(req, {}, null);
  };
}
