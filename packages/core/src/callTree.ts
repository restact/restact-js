// The caller tree a driver call carries (ADR 0023 amendment 2026-12-04), so a runner can share its places between callers.
// The tenant is a hash of the caller key admission charges, so no subject text reaches a runner; the token is the root
// frame's own correlation id, minted by the core, never a value a request sent.
import { callerKey } from "./admission.ts";
import { sha256Hex } from "./json.ts";

export type CallTree = { token: string; tenant: string; nested?: boolean };

// What a driver accepts: a runner reads an absent tenant as the anonymous one (the workerd front does).
export type DriverTree = { token: string; tenant?: string; nested?: boolean };

const enc = new TextEncoder();

// Absent on a host with no principal provider (ADR 0036 R2): there are no callers to tell apart.
export async function rootTree(
  keyed: boolean | undefined,
  sub: string | null,
  token: string,
): Promise<CallTree | undefined> {
  if (!keyed) return undefined;
  // The "anon" tenant is the anonymous bucket alone; a verified subject of that name hashes like any other.
  const tenant =
    sub === null ? "anon" : (await sha256Hex(enc.encode(callerKey({ sub }, true)))).slice(0, 32);
  return { token, tenant };
}

// The option a frame passes: a composed frame's tree is its root's, marked nested.
export const optionOf = (tree: CallTree | undefined, depth: number) =>
  tree === undefined ? {} : { tree: depth > 0 ? { ...tree, nested: true } : tree };
