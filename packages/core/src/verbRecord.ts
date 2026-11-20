import type { Json, VerbRecord } from "./types.ts";

// Shared by the deploy path and the invoke path, which import each other's neighbours: kept here so neither imports
// the other.
export type Rec = Omit<VerbRecord, "version">;

export const WASM = "application/wasm";
// The runner's QuickJS heap, fixed (ADR 0009 section 4).
export const HEAP = 24 * 1024 * 1024;
// ADR 0015 section 5: the header's fuel ceiling and its memory range, which a stored limit is clamped to.
export const MAX_FUEL = 1e11;
export const MIN_MEMORY = 64 * 1024;
export const MAX_MEMORY = 512 * 1024 * 1024;

export const withoutImports = (d: Rec["declarations"]) =>
  Object.fromEntries(Object.entries(d).filter(([k]) => k !== "imports"));

// Script code over a component: its imports go, and a memory limit it held is the heap's.
function asScript(d: Rec["declarations"]): Rec["declarations"] {
  const base = withoutImports(d);
  const c = base.capabilities;
  if (!c || typeof c !== "object" || Array.isArray(c)) return base;
  const { maxMemoryBytes, ...rest } = c as Record<string, Json>;
  return {
    ...base,
    capabilities: { ...rest, ...(maxMemoryBytes === undefined ? {} : { maxMemoryBytes: HEAP }) },
  };
}

// The record a replacement writes: the existing owner, policy and declarations, unless overridden.
export const replaced = (cur: VerbRecord, over: Partial<Rec>): Rec => ({
  pattern: cur.pattern,
  name: cur.name,
  // The imports belong to the code they were checked for, as the artifact does.
  declarations: over.code === undefined ? cur.declarations : asScript(cur.declarations),
  owner: cur.owner,
  ...(cur.policy ? { policy: cur.policy } : {}),
  lang: cur.lang,
  code: cur.code,
  // The artifact belongs to the code it was built from, so it survives only when the code does.
  ...(over.code === undefined && cur.artifactSha256 !== undefined
    ? { artifactSha256: cur.artifactSha256 }
    : {}),
  ...(over.code === undefined && cur.runnerPin !== undefined ? { runnerPin: cur.runnerPin } : {}),
  ...over,
});
