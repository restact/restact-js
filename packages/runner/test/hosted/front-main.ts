// The hosted main of the test front: the platform's classes and the packed packages' exports wired into front-app.ts. It
// imports cloudflare:workers, so Node cannot load it; the scratch project bundles it with wrangler.
import { DurableObject, RpcTarget, waitUntil } from "cloudflare:workers";
import * as core from "@restact/core";
import { contractChecks } from "@restact/runner/contract";
import { createWorkerdDriver, defineBudget } from "@restact/runner/workerd";
import component from "./component.bin";
import { createFrontApp, type FrontEnv } from "./front-app.ts";

const BudgetBase = defineBudget({ DurableObject });
type BudgetCtx = ConstructorParameters<typeof BudgetBase>[0] & { abort(reason?: string): void };

// The daily child-time counter, plus abort(), which M5 calls to force the object's isolate to restart.
export class Budget extends BudgetBase {
  readonly #ctx: BudgetCtx;
  constructor(ctx: BudgetCtx, env: unknown) {
    super(ctx, env);
    this.#ctx = ctx;
  }
  abort() {
    this.#ctx.abort("w8 teardown");
  }
}

const app = createFrontApp({
  createDriver: (o) => createWorkerdDriver(o as Parameters<typeof createWorkerdDriver>[0]),
  RpcTarget,
  waitUntil,
  // build.ts copies the repo's probe component next to this file; M2 and M9 compile it.
  component: new Uint8Array(component),
  contractChecks,
  core,
  now: () => Date.now(),
  // 'timingSafeEqual' is a Workers extension of SubtleCrypto, absent from the DOM types.
  timingSafeEqual: (a, b) =>
    (
      crypto.subtle as unknown as {
        timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
      }
    ).timingSafeEqual(a, b),
});

export default {
  fetch: (req: Request, env: FrontEnv, ctx: { waitUntil(p: Promise<unknown>): void }) =>
    app.fetch(req, env, ctx),
};
