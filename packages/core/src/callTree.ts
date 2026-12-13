// The caller tree a driver call carries (ADR 0023 amendment 2026-12-04), so a runner can share its places between callers.
// The tenant is a hash of the caller key admission charges, so no subject text reaches a runner; the token is the root
// frame's own correlation id, minted by the core, never a value a request sent.
import { callerKey } from "./admission.ts";
import { framed, sha256Hex } from "./json.ts";

// What a driver accepts. The tenant is absent on a host with no principal provider: a pool reads that as keyless (no
// per-key share), the workerd front as the anonymous caller.
export type DriverTree = { token: string; tenant?: string; nested?: boolean };

// Tenants by caller key, so a repeat caller costs no digest while its call holds an admission slot. Bounded; the oldest
// entry goes first.
const MEMO_MAX = 1024;
const memo = new Map<string, string>();

// Absent on a host with no principal provider (ADR 0036 R2): there are no callers to tell apart.
export async function tenantOf(
  keyed: boolean | undefined,
  sub: string | null,
): Promise<string | undefined> {
  if (!keyed) return undefined;
  // The "anon" tenant is the anonymous bucket alone; a verified subject of that name hashes like any other.
  if (sub === null) return "anon";
  // The domain-separated hash keeps the tenant from equalling the bare hash of the caller key anything else may derive.
  const key = callerKey({ sub }, true);
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const tenant = (
    await sha256Hex(framed(["restact-js/tree-tenant/v1", key], new Uint8Array()))
  ).slice(0, 32);
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value as string);
  memo.set(key, tenant);
  return tenant;
}

export const treeOf = (token: string, tenant: string | undefined): DriverTree =>
  tenant === undefined ? { token } : { token, tenant };

export async function rootTree(
  keyed: boolean | undefined,
  sub: string | null,
  token: string,
): Promise<DriverTree> {
  return treeOf(token, await tenantOf(keyed, sub));
}

// The option a frame passes. `nested` is the place's mark: an uploaded frame sits above, so its driver already counts the
// tree. It is not derived from the depth, since a native frame holds no slot (ADR 0040 section 7).
export const optionOf = (tree: DriverTree | undefined, nested: boolean) =>
  tree === undefined ? {} : { tree: nested ? { ...tree, nested: true } : tree };
