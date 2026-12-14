// The correlation ids the core gives a driver, and what each stands for (ADR 0023 section 5, `Core.executorContext`).
// An operator's executor event carries an id; this maps it back. Nothing here holds a credential or a body.
export type ExecutorContext = {
  route: string;
  depth: number;
  owner: string | null;
  // The request's subject at every frame of the tree, whatever principal the frame runs as.
  caller: string | null;
  // "owner" for a frame that runs as its verb's owner (ADR 0038 section 10).
  runsAs?: "owner";
};

// Settled frames kept after they end; live ones are always kept.
const KEEP_SETTLED = 256;

export type Executors = {
  // The id for one driver call, to be passed to it; `end` moves it to the settled ones. Call `end` in a finally.
  begin(ctx: ExecutorContext): { id: string; end(): void };
  lookup(id: string): ExecutorContext | undefined;
  // Corrects what a call stands for once more is known; an id that is not held is a miss.
  relabel(id: string, patch: Partial<Pick<ExecutorContext, "owner">>): void;
};

export function createExecutors(): Executors {
  // A Map, so an id like "__proto__" is only ever a miss. Insertion order is age.
  const known = new Map<string, ExecutorContext>();
  const settled = new Set<string>();
  return {
    begin(ctx) {
      // Web Crypto's global, so the core loads where there is no node: module.
      const id = crypto.randomUUID();
      known.set(id, { ...ctx });
      return {
        id,
        end() {
          settled.add(id);
          if (settled.size > KEEP_SETTLED) {
            const oldest = settled.values().next().value as string;
            settled.delete(oldest);
            known.delete(oldest);
          }
        },
      };
    },
    relabel(id, patch) {
      const c = known.get(id);
      if (c) known.set(id, { ...c, ...patch });
    },
    lookup(id) {
      const c = known.get(id);
      return c && { ...c };
    },
  };
}
