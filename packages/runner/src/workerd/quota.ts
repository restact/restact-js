// A quota and the deployment breaker both pre-pay the same frame. The durable counts are authoritative:
// losing an isolate or a cache entry cannot give a tenant a fresh allowance.
import type { Hold, HoldResult, Ledger } from "./budget.ts";

const MAX_LEDGERS = 1024;

// The cache owns only idle time and backoff state. A live hold keeps its ledger until it settles, even
// after eviction. Its replacement must lease its own time from the same object.
export function quotaCache(make: (tenant: string) => Ledger) {
  const ledgers = new Map<string, Ledger>();
  return {
    check(tenant: string, need: number) {
      return ledgers.get(tenant)?.check(need);
    },
    get(tenant: string): Ledger {
      let ledger = ledgers.get(tenant);
      if (ledger) ledgers.delete(tenant);
      else {
        if (ledgers.size >= MAX_LEDGERS) {
          const oldest = ledgers.keys().next().value as string;
          const evicted = ledgers.get(oldest);
          ledgers.delete(oldest);
          evicted?.retire();
        }
        ledger = make(tenant);
      }
      ledgers.set(tenant, ledger);
      return ledger;
    },
  };
}

// Reserve the caller's allowance first. A caller already out of time must not tie up the deployment's
// remaining balance, even transiently. The admission and the frame's deadline run beside both leases.
export function reserveBoth(
  quota: Ledger,
  deployment: Ledger,
  need: number,
  gone: Promise<void>,
  now: () => number,
): Hold {
  const local = quota.reserve(need, gone);
  let shared: Hold | undefined;
  let released = false;
  const ready = local.ready.then(async (first): Promise<HoldResult> => {
    if (!first.ok) return first;
    if (released) return { ok: false, reason: "gone" };
    shared = deployment.reserve(need, gone);
    const second = await shared.ready;
    if (!second.ok) local.release();
    return second;
  });
  return {
    ready,
    shrink(ms) {
      const at = now();
      local.shrink(ms, at);
      shared?.shrink(ms, at);
    },
    settle(outcome) {
      const at = now();
      local.settle(outcome, at);
      shared?.settle(outcome, at);
    },
    release() {
      released = true;
      local.release();
      shared?.release();
    },
  };
}
