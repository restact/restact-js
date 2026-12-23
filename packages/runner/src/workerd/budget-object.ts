// The BUDGET Durable Object: a durable count of the child time granted today. It runs no child code, reads no env and
// sets no alarm; only the front's script holds its binding. No node: or cloudflare: import: the base class is injected.
import { isObj, own } from "../own.ts";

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

// Callers are other scripts' code: only own data properties are read, so an inherited value or a getter never runs. What
// is not an object has no fields.
const record = (v: unknown): object => (isObj(v) ? v : {});

const int = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
// A real UTC calendar day, as utcDay writes it: the string order is then the date order.
const isDay = (x: unknown): x is string =>
  typeof x === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(x) &&
  Number.isFinite(Date.parse(x)) &&
  utcDay(Date.parse(x)) === x;

export function defineBudget(o: DefineBudgetOptions): new (ctx: Ctx, env: unknown) => object {
  const { DurableObject } = o ?? ({} as Partial<DefineBudgetOptions>);
  if (typeof DurableObject !== "function")
    throw new TypeError("defineBudget: pass DurableObject from cloudflare:workers");
  const Base = DurableObject as unknown as new (ctx: Ctx, env: unknown) => object;
  return class Budget extends Base {
    #storage: Storage;
    #day = "";
    #grantedMs = 0;
    // A stored record that does not read is never loaded as 0 and never overwritten: the object refuses instead.
    #unreadable = false;

    constructor(ctx: Ctx, env: unknown) {
      super(ctx, env);
      this.#storage = ctx.storage;
      void ctx.blockConcurrencyWhile(async () => {
        const stored = await this.#storage.get(KEY);
        if (stored === undefined) return;
        const saved = record(stored);
        const day = own(saved, "day");
        const granted = own(saved, "grantedMs");
        if (own(saved, "v") === 1 && isDay(day) && int(granted) && granted >= 0) {
          this.#day = day;
          this.#grantedMs = granted;
        } else this.#unreadable = true;
      });
    }

    #save() {
      return this.#storage.put(KEY, { v: 1, day: this.#day, grantedMs: this.#grantedMs });
    }

    async lease(request: unknown) {
      const req = record(request);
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
      if (this.#unreadable) return { status: "unavailable", reason: "bad-store" };
      const now = Date.now();
      // The count rolls forward only: a stored day later than this clock keeps its count and its day.
      let day = utcDay(now);
      if (day > this.#day) {
        this.#day = day;
        this.#grantedMs = 0;
      } else day = this.#day;
      const endsAt = Date.parse(day) + DAY_MS;
      const left = figureMs - this.#grantedMs;
      if (left < needMs) return { status: "spent", leftMs: Math.max(0, left), day, endsAt };
      const grantedMs = Math.min(wantMs, left);
      // Counted before the write and answered after it: concurrent leases cannot pass the figure, and a failed write
      // leaves the grant counted, which errs closed.
      this.#grantedMs += grantedMs;
      await this.#save();
      return { status: "granted", grantedMs, day, endsAt };
    }

    async give(request: unknown) {
      const req = record(request);
      const ms = own(req, "ms");
      if (this.#unreadable) return {};
      if (own(req, "v") !== 1 || own(req, "day") !== this.#day || !int(ms) || ms < 1) return {};
      this.#grantedMs = Math.max(0, this.#grantedMs - ms);
      await this.#save();
      return {};
    }
  };
}
