// The core as a user builds it on a runtime: memory stores and the real in-process runner. No node: imports, it
// runs inside workerd. The checks deploy and invoke one JavaScript verb; the runner smoke owns wasm verbs.
import { createRunner } from "../../../runner/src/index.ts";
import { createCore, memoryStore, type ObjectStore } from "../../src/index.ts";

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
    // Implicit binding: the smoke's anonymous checks deploy without anchors. The option's warning is expected here.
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
  // Target null: these runtimes give no request target, only `request.url` as their server built it (ADR 0004).
  return (req: Request) =>
    new URL(req.url).pathname === IMPORTS_PATH
      ? Promise.resolve(Response.json({ asyncImports: runner.asyncImports, asyncStore }))
      : core.fetch(req, {}, null);
}
