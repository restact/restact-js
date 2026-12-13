// The BUDGET Durable Object: a durable count of the child time granted today. It runs no child code, reads no env and
// sets no alarm; only the front's script holds its binding. No node: or cloudflare: import: the base class is injected.

/** The name the front passes to idFromName: one object per deployment. */
export const BUDGET_OBJECT_NAME = "restact-budget";

const KEY = "budget";
const DAY_MS = 86_400_000;

type Storage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
};
type Ctx = {
  storage: Storage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
};

export type DefineBudgetOptions = {
  /** `DurableObject` from cloudflare:workers. */
  DurableObject: new (
    ctx: never,
    env: never,
  ) => object;
};

// Callers are other scripts' code: read own data properties only, so an inherited value or a getter never runs.
function own(o: unknown, k: string): unknown {
  if (typeof o !== "object" || o === null) return undefined;
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d !== undefined && "value" in d ? d.value : undefined;
}

const int = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export function defineBudget(o: DefineBudgetOptions): new (ctx: Ctx, env: unknown) => object {
  const { DurableObject } = o ?? ({} as Partial<DefineBudgetOptions>);
  if (typeof DurableObject !== "function")
    throw new TypeError("defineBudget: pass DurableObject from cloudflare:workers");
  const Base = DurableObject as unknown as new (ctx: Ctx, env: unknown) => object;
  return class Budget extends Base {
    #storage: Storage;
    #day = "";
    #grantedMs = 0;

    constructor(ctx: Ctx, env: unknown) {
      super(ctx, env);
      this.#storage = ctx.storage;
      void ctx.blockConcurrencyWhile(async () => {
        const saved = await this.#storage.get(KEY);
        const day = own(saved, "day");
        const granted = own(saved, "grantedMs");
        if (own(saved, "v") === 1 && typeof day === "string" && int(granted) && granted >= 0) {
          this.#day = day;
          this.#grantedMs = granted;
        }
      });
    }

    #save() {
      return this.#storage.put(KEY, { v: 1, day: this.#day, grantedMs: this.#grantedMs });
    }

    async lease(req: unknown) {
      if (own(req, "v") !== 1) return { status: "unavailable", reason: "wire-mismatch" };
      const needMs = own(req, "needMs");
      const wantMs = own(req, "wantMs");
      const figureMs = own(req, "figureMs");
      if (
        !int(needMs) ||
        !int(wantMs) ||
        !int(figureMs) ||
        needMs < 1 ||
        wantMs < needMs ||
        figureMs < 1
      )
        return { status: "unavailable", reason: "bad-request" };
      const now = Date.now();
      const day = utcDay(now);
      const endsAt = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
      if (day !== this.#day) {
        this.#day = day;
        this.#grantedMs = 0;
      }
      const left = figureMs - this.#grantedMs;
      if (left < needMs) return { status: "spent", leftMs: Math.max(0, left), day, endsAt };
      const grantedMs = Math.min(wantMs, left);
      // Counted before the write and answered after it: concurrent leases cannot pass the figure, and a failed write
      // leaves the grant counted, which errs closed.
      this.#grantedMs += grantedMs;
      await this.#save();
      return { status: "granted", grantedMs, day, endsAt };
    }

    async give(req: unknown) {
      const ms = own(req, "ms");
      if (own(req, "v") !== 1 || own(req, "day") !== this.#day || !int(ms) || ms < 1) return {};
      this.#grantedMs = Math.max(0, this.#grantedMs - ms);
      await this.#save();
      return {};
    }
  };
}
