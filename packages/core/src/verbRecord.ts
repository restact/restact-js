import { essence } from "./objects.ts";
import type { Json, VerbRecord } from "./types.ts";

// Shared by the deploy path and the invoke path, so invoke.ts needs only a type from verbs.ts.
export type Rec = Omit<VerbRecord, "version">;

export const WASM = "application/wasm";
// What a deploy accepts of a verb's description and of the media type only a function may send; a native verb's
// registration is held to the same.
export const MAX_DESCRIPTION = 4096;
export const UI_TYPE = "application/vnd.restact.ui+json";
const OCTETS = "application/octet-stream";
// Native verbs' declarations, frozen by the registry: their author states the type, so no default is shown.
const nativeDeclarations = new WeakSet<object>();
export const markNative = (declarations: object) => void nativeDeclarations.add(declarations);

// ADR 0046: the type a verb shows, the declared one, else the default of a script. Worked out from the current code at
// each read and never stored, so it follows a code replacement. A component is a record whose `imports` is an array, as
// in ADR 0025 section 3; a list header carries no `lang`.
export const producesOf = (d: Record<string, unknown>, component = isComponent(d)) =>
  typeof d.produces === "string"
    ? d.produces
    : component || nativeDeclarations.has(d)
      ? undefined
      : "application/json";
function isComponent(d: Record<string, unknown>): boolean {
  try {
    return Array.isArray(d.imports);
  } catch {
    // Unreadable, so judged as a component, as its grants are.
    return true;
  }
}
// The type a verb answers: the shown one, else octet-stream.
export const servedType = (d: Record<string, unknown>, component?: boolean) =>
  producesOf(d, component) ?? OCTETS;

// `first` types, then each of `more` whose essence is not listed yet.
export function typeList(first: readonly string[], more: readonly string[]): string[] {
  const types = [...first];
  for (const t of more) {
    if (!types.some((x) => essence(x) === essence(t))) types.push(t);
  }
  return types;
}

// The runner's QuickJS heap (ADR 0009 section 4), and the least a per-call heap cap may lower it to.
export const HEAP = 24 * 1024 * 1024;
export const MIN_HEAP = 1024 * 1024;
// ADR 0015 section 5: the header's fuel ceiling and its memory range, which a stored limit is clamped to.
export const MAX_FUEL = 1e11;
export const MIN_MEMORY = 64 * 1024;
export const MAX_MEMORY = 512 * 1024 * 1024;
// restactd's wall-limit ceiling (ADR 0009 section 4). It also bounds how long a caller waits on a build and how old a
// build flight may be and still be joined.
export const MAX_WALL_MS = 30000;

// Declarations that are not an object (a record this core did not write) are replaced by a plain action's, so the
// rewrite by an authorised owner leaves a well-formed record.
export const withoutImports = (d: Rec["declarations"]) =>
  typeof d !== "object" || d === null || Array.isArray(d)
    ? { kind: "action" }
    : Object.fromEntries(Object.entries(d).filter(([k]) => k !== "imports"));

// Script code over a component: its imports go, and a memory limit it held is clamped to the heap.
function asScript(d: Rec["declarations"]): Rec["declarations"] {
  const base = withoutImports(d);
  const c = base.capabilities;
  if (!c || typeof c !== "object" || Array.isArray(c)) return base;
  const { maxMemoryBytes, ...rest } = c as Record<string, Json>;
  return {
    ...base,
    capabilities: {
      ...rest,
      ...(maxMemoryBytes === undefined
        ? {}
        : {
            maxMemoryBytes:
              typeof maxMemoryBytes === "number" ? Math.min(maxMemoryBytes, HEAP) : HEAP,
          }),
    },
  };
}

// Equal by value whatever the key order, for declarations that came back from a store.
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => sameJson(x, b[i]))
    );
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

// The record a replacement writes: the existing owner, policy and declarations, unless overridden.
export const replaced = (cur: VerbRecord, over: Partial<Rec>): Rec => ({
  pattern: cur.pattern,
  name: cur.name,
  // The imports belong to the code they were checked for, as the artifact does.
  declarations: over.code === undefined ? cur.declarations : asScript(cur.declarations),
  owner: cur.owner,
  ...(cur.policy ? { policy: cur.policy } : {}),
  // Carried so a policy write or a repin keeps the writers. A code write drops codeBy: the caller sets it, and a
  // write by a caller the server did not record must not leave the previous author standing (restact#242).
  ...(over.code === undefined && cur.codeBy !== undefined ? { codeBy: cur.codeBy } : {}),
  // The mark belongs to the code, so a code write sets it afresh and any other write keeps it.
  ...(over.code === undefined && cur.codeFullAuthority === true
    ? { codeFullAuthority: true as const }
    : {}),
  // The pins belong to the code that declared the edges, as the mark does: only a code write re-records them.
  ...(over.code === undefined && cur.callOwners !== undefined
    ? { callOwners: cur.callOwners }
    : {}),
  ...(cur.declBy === undefined ? {} : { declBy: cur.declBy }),
  lang: cur.lang,
  code: cur.code,
  // The artifact belongs to the code it was built from, so it survives only when the code does.
  ...(over.code === undefined && cur.artifactHashes !== undefined
    ? { artifactHashes: cur.artifactHashes }
    : {}),
  ...over,
});
