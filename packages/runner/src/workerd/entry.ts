// The class the shipped main module exports as Runner (ADR 0026 sections 2 and 7). The base class and the abort are
// injected, so this module imports nothing from cloudflare: and loads on Node for tests; only the generated main
// module touches cloudflare:workers.
import { failed } from "../call.ts";
import type { Outcome } from "../runner.ts";
import type { ChildFwd } from "./child.ts";

type Child = { run(frame: Uint8Array, fwd: ChildFwd, opts: unknown): Promise<Outcome<Uint8Array>> };

// biome-ignore lint/suspicious/noExplicitAny: a mixin base must be a constructor of any shape, as TypeScript requires
type Ctor = new (...args: any[]) => object;

export function defineRunner<B extends Ctor>(Base: B, child: Child, getAbort: () => unknown) {
  return class Runner extends Base {
    // Never rejects: whatever the child throws, the front gets the same fixed outcome, never the thrown text.
    async run(frame: Uint8Array, fwd: ChildFwd, opts: unknown): Promise<Outcome<Uint8Array>> {
      try {
        return await child.run(frame, fwd, opts);
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    }

    // Replies first and aborts on a later turn: an abort inside the call would cut its own reply. A caller that
    // sees the abort message knows the isolate ended; any other rejection leaves the id to be quarantined.
    async retire(): Promise<void> {
      const abort = getAbort();
      if (typeof abort !== "function") throw new Error("the isolate cannot be retired");
      setTimeout(() => abort(), 0);
    }
  };
}
