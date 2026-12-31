// The entry of the `@restact/runner/workerd/executor` subpath: the host's executor script calls defineExecutor with the
// platform base classes and the child bundles it imported. The wrapper builds childCode itself, so the integrity
// check and the build id are never the host's choice. No node: or cloudflare: imports; the bases are injected.
import { type ChildBundle, childCode } from "./code.ts";
import { defineExecutor as defineExecutorObject } from "./durable.ts";

export type { ChildBundle };

/** The child bundles a host ships, by kind: the module namespaces of `@restact/runner/workerd/<kind>-child`. */
export type ExecutorBundles = { js?: ChildBundle; wr?: ChildBundle; cc?: ChildBundle };

export type DefineExecutorOptions = {
  /** `DurableObject` from cloudflare:workers. */
  DurableObject: new (
    ctx: unknown,
    env: unknown,
  ) => object;
  /** `RpcTarget` from cloudflare:workers. */
  RpcTarget: new () => object;
  bundles: ExecutorBundles;
};

const BASES = "defineExecutor: pass DurableObject and RpcTarget from cloudflare:workers";
const BUNDLES =
  "defineExecutor: bundles maps js, wr or cc to the module @restact/runner/workerd/<kind>-child; import each kind you run";
const KINDS = ["js", "wr", "cc"];

// Texts are fixed: a host's key or value never reaches a message.
export function defineExecutor(
  o: DefineExecutorOptions,
): new (
  ctx: unknown,
  env: unknown,
) => object {
  const { DurableObject, RpcTarget, bundles } = o ?? ({} as Partial<DefineExecutorOptions>);
  if (typeof DurableObject !== "function" || typeof RpcTarget !== "function")
    throw new TypeError(BASES);
  if (typeof bundles !== "object" || bundles === null) throw new TypeError(BUNDLES);
  const keys = Object.keys(bundles);
  if (keys.length === 0) throw new TypeError(BUNDLES);
  // A shallow snapshot: the set of kinds is fixed here, whatever the host does to the map later.
  const snapshot: Record<string, ChildBundle> = {};
  for (const k of keys) {
    const v = (bundles as Record<string, unknown>)[k];
    if (!KINDS.includes(k) || typeof v !== "object" || v === null) throw new TypeError(BUNDLES);
    snapshot[k] = v as ChildBundle;
  }
  const code = childCode(snapshot);
  return defineExecutorObject(DurableObject, RpcTarget, {
    build: code.build,
    code: (kind) => code.code(kind),
    verify: (kind) => code.verify(kind),
  });
}
