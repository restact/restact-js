// The core as a user builds it on a runtime: memory stores and the real in-process runner. No node: imports, it
// runs inside workerd. The checks deploy and invoke one JavaScript verb; the runner smoke owns the wasm layer.
import { createRunner } from "../../../runner/src/index.ts";
import { createCore, memoryStore } from "../../src/index.ts";

export function handler(wasm?: { modules: Record<string, WebAssembly.Module> }) {
  const m = memoryStore();
  const core = createCore({
    basePath: "/restact",
    runner: createRunner(wasm ? { wasm } : {}),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    mcp: true,
    principal: {
      configured: false,
      identityFields: [],
      challenge: 'Bearer realm="restact"',
      authenticate: () =>
        Promise.resolve({
          principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() },
        }),
    },
  });
  // Target null: these runtimes give no request target, only `request.url` as their server built it (ADR 0004).
  return (req: Request) => core.fetch(req, {}, null);
}
