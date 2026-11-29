// Object binding (ADR 0027): the root-scope rule, the anchor of a pattern and the binding decision. The HTTP verb
// paths and the cascading delete share these, so one answer holds everywhere.
//
//   isRootScope(pattern)               "" or a first segment of {id}
//   anchorOf(pattern)                  "/a/b" for a/b, a/b/{id}/x ...; undefined for "" and {id}-first
//   isOperator(ctx, principal)         root-scope authority; called at most once per principal object
//   bindingDecision(ctx, p, pattern)   { ok, anchor? } to carry into putBound, or { ok: false, response }
import { decide, FAIL, type ObjectsCtx, PRIVATE, readAccess, unavailable } from "./objects.ts";
import { problem } from "./problem.ts";
import type { Principal, VerbStore } from "./types.ts";

// What the core resolves once and every request handler reads.
export type BindingConfig = {
  readonly mode: "implicit" | "strict";
  readonly operator: ((principal: Principal) => boolean) | undefined;
  // The ancestor-creation guard applies: strict, with authentication.
  readonly guard: boolean;
  readonly verbs: VerbStore;
};

export const isRootScope = (pattern: string): boolean =>
  pattern === "" || pattern === "{id}" || pattern.startsWith("{id}/");

export function anchorOf(pattern: string): string | undefined {
  const lit: string[] = [];
  for (const seg of pattern === "" ? [] : pattern.split("/")) {
    if (seg === "{id}") break;
    lit.push(seg);
  }
  return lit.length === 0 ? undefined : `/${lit.join("/")}`;
}

// Today every credential the core accepts carries its principal's full authority: bearerProvider refuses delegated
// tokens and no attenuated principal exists. A change that accepts a reduced credential (delegated, path-scoped) must
// make this return false for it, since `operator` sees the subject alone and cannot tell (ADR 0027 section 2).
const fullAuthority = (_principal: Principal): boolean => true;

const decided = new WeakMap<Principal, boolean>();

export function isOperator(
  ctx: Pick<ObjectsCtx, "provider" | "binding">,
  principal: Principal,
): boolean {
  const seen = decided.get(principal);
  if (seen !== undefined) return seen;
  let yes = false;
  const { operator } = ctx.binding;
  if (ctx.provider.configured && principal.sub !== null && operator && fullAuthority(principal)) {
    try {
      // A frozen subject-only copy: the host cannot admit by role or claim, and cannot edit the real principal.
      const copy: Principal = Object.freeze({
        sub: principal.sub,
        roles: Object.freeze([]),
        groups: Object.freeze([]),
        scopes: Object.freeze([]),
        claims: new Map<string, string>(),
      });
      yes = operator(copy) === true;
    } catch {}
  }
  decided.set(principal, yes);
  return yes;
}

export type Binding =
  | { ok: true; anchor?: { path: string; version: string } }
  | { ok: false; response: Response };

// One body for an absent anchor and for one the caller may not read, so the two cannot be told apart.
const unbound = (ctx: ObjectsCtx, anchor: string) =>
  problem(409, "object-binding", PRIVATE(ctx), {
    detail: `no object exists at ${anchor}; create it first`,
  });

// Under strict, for a define, replace, policy write or code delete. An unanchored pattern ("") passes with no
// anchor. The anchor read goes through the request deadline; a failed or malformed read is 503, never a pass and never
// the non-reader answer.
export async function bindingDecision(
  ctx: ObjectsCtx,
  principal: Principal,
  pattern: string,
): Promise<Binding> {
  if (ctx.binding.mode !== "strict" || pattern === "") return { ok: true };
  const path = anchorOf(pattern);
  if (path === undefined) {
    return {
      ok: false,
      response: problem(409, "object-binding", PRIVATE(ctx), {
        detail: "a pattern that begins with {id} has no object to bind to",
      }),
    };
  }
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return { ok: false, response: unavailable(ctx.dl) };
  if (acc === undefined) return { ok: false, response: unbound(ctx, path) };
  const malformed =
    typeof acc !== "object" ||
    acc === null ||
    typeof acc.version !== "string" ||
    (acc.owner !== null && typeof acc.owner !== "string");
  const d = malformed ? undefined : decide(acc, principal);
  if (!d) return { ok: false, response: unavailable(ctx.dl) };
  // A null owner matches no authenticated caller; the object's own write decision must also admit the caller.
  if (principal.sub === acc.owner && d.canWrite)
    return { ok: true, anchor: { path, version: acc.version } };
  if (d.canRead) return { ok: false, response: problem(403, "forbidden", PRIVATE(ctx)) };
  return { ok: false, response: unbound(ctx, path) };
}
