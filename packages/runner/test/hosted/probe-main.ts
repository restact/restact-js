// The hosted main of the probe: a Durable Object over probe-app.ts, bound to the front as W8PROBE. It has no URL and no
// default export, and its env holds only LOADER, as the executor's does. The child module below is the only code any probe id
// loads, so nothing the front or a request sends can become code.
import { DurableObject } from "cloudflare:workers";
import { createProbe, type Probe, type ProbeDeps } from "./probe-app.ts";

// One isolate per probe id keeps its own module state, which is what the counter shows. abortIsolate is read when retire
// runs, and the abort comes on a later turn so the reply is not cut.
const CHILD_MODULE = `import * as cw from "cloudflare:workers";
let counter = 0;
let done = 0;
export class Probe extends cw.WorkerEntrypoint {
  async ping() {
    return ++counter;
  }
  async retire() {
    const abort = cw.abortIsolate;
    if (typeof abort !== "function") throw new Error("the isolate cannot be retired");
    setTimeout(() => abort(), 0);
  }
  async spin(ms) {
    let x = 1;
    for (let i = 0; i < ms * 1e7; i++) x = (x * 31 + i) % 1000003;
    return x;
  }
  async alloc(bytes) {
    const held = [];
    for (let n = 0; n < bytes; n += 1 << 20) held.push(new Uint8Array(1 << 20).fill(1));
    return held.length;
  }
  async background(ms) {
    this.ctx.waitUntil(
      (async () => {
        for (let t = 0; t < ms; t += 10) {
          await new Promise((r) => setTimeout(r, 10));
          done++;
        }
      })(),
    );
    return "started";
  }
  async ticks() {
    return done;
  }
}
`;

const CODE = {
  compatibilityDate: "2026-10-01",
  mainModule: "probe.js",
  modules: { "probe.js": CHILD_MODULE },
  env: {},
  globalOutbound: null,
};

type Ctx = { storage: ProbeDeps["storage"] };
type Env = { LOADER: ProbeDeps["loader"] };
const NAMES = ["g5", "m3", "m4", "burst"] as const;

export class W8Probe extends DurableObject {
  readonly #probe: Probe;
  constructor(ctx: Ctx, env: Env) {
    super(ctx, env);
    this.#probe = createProbe({
      loader: env.LOADER,
      storage: ctx.storage,
      code: () => CODE,
      now: () => Date.now(),
      sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    });
  }

  run(name: string) {
    if (!(NAMES as readonly string[]).includes(name)) throw new Error("not a probe scenario");
    return this.#probe[name as (typeof NAMES)[number]]();
  }
}
