import type { ArtifactStore, Core, CoreOptions, ObjectStore, VerbStore } from "./types.ts";

export type * from "./types.ts";

// Stub so tests import and fail on behaviour. Replace with the real core.
export function createCore<H>(_opts: CoreOptions<H>): Core<H> {
  return { fetch: async () => new Response("not implemented", { status: 501 }) };
}

// Stub: every seam, empty and refusing every write.
export function memoryStore(): {
  objects: ObjectStore;
  verbs: VerbStore;
  artifacts: ArtifactStore;
} {
  return {
    objects: {
      consistency: "eventual",
      atomicConditional: false,
      getObject: () => undefined,
    },
    verbs: { atomicConditional: false, list: () => [], get: () => undefined },
    artifacts: { get: () => undefined, put: () => {} },
  };
}
