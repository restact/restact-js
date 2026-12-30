import { carriesRunsAs, listedTo } from "./frame.ts";
import {
  COMPOSE,
  type EffectiveGrants,
  effectiveGrants,
  type HostGrants,
  OBJECT,
  verifyGated,
} from "./grants.ts";
import type { NativeRegistry } from "./native.ts";
import { isThenable } from "./objects.ts";
import {
  DELEGATED_SAVE,
  NO_OWNER_TO_TRUST,
  OTHERS_REFUSED,
  OWNER_DID_NOT_SAVE,
  RUNS_AS_TOKEN,
} from "./texts.ts";
import type { Principal, VerbHeader } from "./types.ts";

// The authors whose verbs may run with somebody else's authority (ADR 0052). `null` asks about a verb nobody is
// recorded for.
export type TrustedAuthor = (sub: string | null) => boolean;

type Ctx = { trustedAuthor?: TrustedAuthor; grants: HostGrants };
// A record on its way to the store has no version yet.
type Unsaved = Omit<VerbHeader, "version">;

// Only `true` trusts: a throw, a promise and any other value do not.
function trusts(ask: TrustedAuthor, sub: string | null): boolean {
  try {
    const v: unknown = ask(sub);
    // A rejection must not end the process.
    if (isThenable(v)) Promise.resolve(v).catch(() => {});
    return v === true;
  } catch {
    return false;
  }
}

// Whether `h` may run with `p`'s authority. The call and every listing ask this one function, so they agree. `native` is
// the registry's answer, never a stored field. A call passes what it already `read`, so the check judges what then runs.
// Throws when the record cannot be read.
export function mayBorrow(
  ctx: Ctx,
  h: VerbHeader,
  p: Principal,
  native: boolean,
  read?: { borrowsNothing: boolean; grants: EffectiveGrants },
): boolean {
  return native || p.sub === null || lends(ctx, h, p.sub, read);
}

// `sub` is who the verb would run as; `undefined` is a signed-in person who is not its owner.
function lends(
  ctx: Ctx,
  h: Unsaved,
  sub: string | undefined,
  read?: { borrowsNothing: boolean; grants: EffectiveGrants },
): boolean {
  const ask = ctx.trustedAuthor;
  if (!ask) return true;
  // A verb that runs as its owner borrows nothing, and a delivery to a verify-gated one runs as nobody.
  if (read ? read.borrowsNothing : carriesRunsAs(h) || verifyGated(h)) return true;
  // Read once: a record from another host may answer differently a second time.
  const { owner, codeBy } = h;
  if (owner === null) {
    if (codeBy === undefined && trusts(ask, null)) return true;
  } else if (typeof owner === "string" && codeBy === owner) {
    if (owner === sub) return true;
    if (h.codeFullAuthority === true && trusts(ask, owner)) return true;
  }
  // Last, since it reads the whole declaration: without either import it can neither read, write nor call as `p`.
  const { interfaces } = read?.grants ?? effectiveGrants(h, ctx.grants);
  return !interfaces.includes(OBJECT) && !interfaces.includes(COMPOSE);
}

// The `warnings` entry for a verb being stored that a call would refuse to signed-in people other than its owner.
export function untrustedAuthorWarning(
  ctx: Ctx & { features: readonly string[] },
  h: Unsaved,
): string | undefined {
  if (lends(ctx, h, undefined)) return undefined;
  if (h.owner === null) return NO_OWNER_TO_TRUST;
  if (h.codeBy !== h.owner) return OWNER_DID_NOT_SAVE;
  if (h.codeFullAuthority !== true) return DELEGATED_SAVE;
  return ctx.features.includes(RUNS_AS_TOKEN)
    ? `${OTHERS_REFUSED}, or with runs_as=owner`
    : OTHERS_REFUSED;
}

// What discovery, the MCP list and `shape` show `p`: a listed verb, less one a call would refuse here. The owner still
// sees it, since saving it again is what ends the refusal.
export const offeredTo = (
  ctx: Ctx & { features: readonly string[]; native?: NativeRegistry },
  h: VerbHeader,
  p: Principal,
) =>
  listedTo(h, p, ctx.features) &&
  (h.owner === p.sub || mayBorrow(ctx, h, p, ctx.native?.has(h.pattern, h.name) === true));
