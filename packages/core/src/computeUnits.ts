import { isFullAuthority, isOperator } from "./binding.ts";
import type { Principal, VerbRecord } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

export const COMPUTE_TOKEN = "invocation-compute-units";
export const COMPUTE_HEADER = "Restact-Compute-Units";

// Only the bare preference opts in. A comma inside a quoted value does not start a preference.
function requested(prefer: string | null): boolean {
  if (!prefer) return false;
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= prefer.length; i++) {
    const c = prefer[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "," || i === prefer.length)) {
      if (/^[ \t]*restact-compute-units[ \t]*$/i.test(prefer.slice(start, i))) return true;
      start = i + 1;
    }
  }
  return false;
}

// A frame opens before resolution. Only a successful, measured script closes it. A caught
// trap, a missing reading or a child still running at return therefore withholds the whole sum.
export function computeReport(ctx: VerbsCtx, caller: Principal, req: Request) {
  if (
    caller.sub === null ||
    !ctx.features.includes(COMPUTE_TOKEN) ||
    !requested(req.headers.get("prefer"))
  )
    return undefined;
  let pending = 0;
  let total = 0;
  let measured = false;
  // Keep only the authority fields of each version that ran, never the code or input.
  const delegated = isFullAuthority(caller)
    ? undefined
    : new Map<string, Pick<VerbRecord, "pattern" | "name" | "owner" | "policy" | "declarations">>();
  return {
    enter() {
      pending++;
    },
    record(rec: VerbRecord, lent: boolean, outcome: object) {
      try {
        // The original caller must own every actual definition, even across a runs-as switch.
        if (rec.owner !== caller.sub && !isOperator(ctx, caller)) return;
        if (delegated) {
          if (lent) return;
          const { pattern, name, version, owner, policy, declarations } = rec;
          if (typeof version !== "string") return;
          delegated.set(JSON.stringify([pattern, name, version]), {
            pattern,
            name,
            owner,
            declarations,
            ...(policy === undefined ? {} : { policy }),
          });
        }
        const reading = Object.getOwnPropertyDescriptor(outcome, "computeUnits");
        if (!reading || !Object.hasOwn(reading, "value")) return;
        const n: unknown = reading.value;
        if (
          typeof n !== "number" ||
          n < 0 ||
          !Number.isSafeInteger(n) ||
          !Number.isSafeInteger(total + n)
        )
          return;
        total += n;
        measured = true;
        pending--;
      } catch {
        // A failed authorization check or unreadable count cannot change the verb's answer.
      }
    },
    async apply(res: Response) {
      if (!measured || pending !== 0 || res.status >= 400) return;
      // Strict binding can read the store. Wait until no parent is spending its wall limit
      // on a composed call, and keep the settled answer even if a read fails or times out.
      if (delegated) {
        try {
          for (const verb of delegated.values()) {
            if (!(await ctx.mayReplaceCode(ctx, caller, verb)) || ctx.dl.expired()) return;
          }
        } catch {
          return;
        }
      }
      res.headers.set(COMPUTE_HEADER, String(total));
      res.headers.set("Cache-Control", "no-store");
    },
  };
}
