// Object binding (ADR 0027): the root-scope rule, the anchor of a pattern and the binding decision. The HTTP verb
// paths and the cascading delete share these, so one answer holds everywhere.
//
//   isRootScope(pattern)               "" or a first segment of {id}
//   anchorOf(pattern)                  "/a/b" for a/b, a/b/{id}/x ...; undefined for "" and {id}-first
//   isOperator(ctx, principal)         root-scope authority; asked once per principal object and core
//   bindingDecision(ctx, p, pattern, op?, verbOwner?)
//                                      { ok, anchor? } to carry into putBound, or { ok: false, response }
//   refuseRootScope / refuseUnanchorable   a refusal Response or null; call before reading the body
//   anchoredForm(path)                 "/a/b" to "a/b"
//
// One path form per call: the object store (getAccess, putObject) and putBound's `anchor.path` take the object path
// with a leading slash ("/a/b", what anchorOf returns); `anchored` takes the pattern form with none ("a/b", what
// anchoredForm returns). A store's `anchored` throws on a leading slash.
import { decide, FAIL, type ObjectsCtx, PRIVATE, readAccess, unavailable } from "./objects.ts";
import { problem } from "./problem.ts";
import type { Principal, VerbStore } from "./types.ts";

// What the core resolves once and every request handler reads.
export type BindingConfig = {
  readonly mode: "implicit" | "strict";
  readonly operator: ((principal: Principal) => boolean) | undefined;
  // Who may create an object (ADR 0050); undefined: any caller the other rules admit.
  readonly mayCreate: ((principal: Principal, path: string) => boolean) | undefined;
  // The ancestor-creation guard applies: strict, with authentication.
  readonly guard: boolean;
  readonly verbs: VerbStore;
};

export const isRootScope = (pattern: string): boolean =>
  pattern === "" || pattern === "{id}" || pattern.startsWith("{id}/");

// A pattern never begins with "/": a caller that passes one has a bug, and a silent mismatch here would skip a check.
const refuseSlash = (pattern: string): void => {
  if (pattern.startsWith("/")) throw new TypeError("a verb pattern has no leading slash");
};

export function anchorOf(pattern: string): string | undefined {
  refuseSlash(pattern);
  const lit: string[] = [];
  for (const seg of pattern === "" ? [] : pattern.split("/")) {
    if (seg === "{id}") break;
    lit.push(seg);
  }
  return lit.length === 0 ? undefined : `/${lit.join("/")}`;
}

export const anchoredForm = (path: string): string => (path.startsWith("/") ? path.slice(1) : path);

// Principals the core built for a request whose provider output carried no `act` claim: full authority. `operator`
// sees the subject alone and cannot tell a reduced credential, so only a marked object is ever asked. A copy, spread
// or hand-built principal is unmarked and fails closed. Module-private set; binding.ts is not a package entry point.
const fullAuthority = new WeakSet<Principal>();
export const markFullAuthority = (principal: Principal): void => {
  fullAuthority.add(principal);
};
export const isFullAuthority = (principal: Principal): boolean => fullAuthority.has(principal);

// Keyed by core as well as principal: one principal object can meet two cores with different predicates.
const decided = new WeakMap<object, WeakMap<Principal, boolean>>();

export function isOperator(
  ctx: Pick<ObjectsCtx, "provider" | "binding">,
  principal: Principal,
): boolean {
  let byPrincipal = decided.get(ctx.binding);
  if (!byPrincipal) {
    byPrincipal = new WeakMap();
    decided.set(ctx.binding, byPrincipal);
  }
  const seen = byPrincipal.get(principal);
  if (seen !== undefined) return seen;
  let yes = false;
  const { operator } = ctx.binding;
  if (
    ctx.provider.configured &&
    principal.sub !== null &&
    operator &&
    fullAuthority.has(principal)
  ) {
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
  byPrincipal.set(principal, yes);
  return yes;
}

// On a configured provider, a define or replace at root scope by anyone but an operator (ADR 0027 section 2).
export function refuseRootScope(
  ctx: Pick<ObjectsCtx, "provider" | "binding" | "vary">,
  principal: Principal,
  pattern: string,
): Response | null {
  refuseSlash(pattern);
  if (!ctx.provider.configured || !isRootScope(pattern) || isOperator(ctx, principal)) return null;
  return problem(403, "forbidden", PRIVATE(ctx), {
    detail:
      "a verb at root scope reaches every object, so only an operator may define or replace one; deploy it under an object path, or set the operator option of createCore to accept this caller",
  });
}

// Under strict, a pattern that begins with {id} has no object to bind to.
export function refuseUnanchorable(
  ctx: Pick<ObjectsCtx, "binding" | "vary">,
  pattern: string,
): Response | null {
  if (ctx.binding.mode !== "strict" || pattern === "" || anchorOf(pattern) !== undefined)
    return null;
  return problem(409, "object-binding", PRIVATE(ctx), {
    detail: "a pattern that begins with {id} has no object to bind to",
  });
}

export type Binding =
  | { ok: true; anchor?: { path: string; version: string } }
  | { ok: false; response: Response };

// One body for an absent anchor and for one the caller may not read, so the two cannot be told apart.
const unbound = (ctx: ObjectsCtx, anchor: string) =>
  problem(409, "object-binding", PRIVATE(ctx), {
    detail: `no object exists at ${anchor}; create it first with PUT ${ctx.publicBase}/act${anchor}`,
  });

// Under strict, for a define, replace, policy write ("bind") or code delete ("remove"). An unanchored pattern ("")
// passes with no anchor; so does a {id}-first one on removal, which the verb's owner check then decides. Removal needs
// the anchor's write rule to admit the caller, not ownership of the anchor, and the caller must own the verb. A caller
// who may not read the anchor gets the absent-anchor answer whatever else it lacks, so the answer reveals nothing. A
// reader with write who is not the verb's owner passes here and is refused by the verb's own owner check. The anchor
// read goes through the request deadline; a failed or malformed read is 503, never a pass and never the non-reader
// answer.
export async function bindingDecision(
  ctx: ObjectsCtx,
  principal: Principal,
  pattern: string,
  op: "bind" | "remove" = "bind",
  verbOwner: string | null = null,
): Promise<Binding> {
  if (ctx.binding.mode !== "strict" || pattern === "") return { ok: true };
  if (op === "remove" && anchorOf(pattern) === undefined) return { ok: true };
  const refused = refuseUnanchorable(ctx, pattern);
  if (refused) return { ok: false, response: refused };
  const path = anchorOf(pattern) as string;
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return { ok: false, response: unavailable(ctx.dl) };
  if (acc === undefined) return { ok: false, response: unbound(ctx, path) };
  // Each member is read once, inside try: a getter that throws or answers differently later cannot split the checks.
  let owner: string | null;
  let version: string;
  let d: ReturnType<typeof decide>;
  try {
    if (typeof acc !== "object" || acc === null) throw new TypeError("access");
    const copy = { owner: acc.owner, policy: acc.policy, version: acc.version };
    if (typeof copy.version !== "string" || (copy.owner !== null && typeof copy.owner !== "string"))
      throw new TypeError("access");
    ({ owner, version } = copy);
    d = decide(copy, principal);
  } catch {
    return { ok: false, response: unavailable(ctx.dl) };
  }
  if (!d) return { ok: false, response: unavailable(ctx.dl) };
  // A null owner matches no authenticated caller, and with a provider an anonymous caller owns nothing; the object's
  // own write decision must also admit the caller.
  const named = principal.sub !== null || !ctx.provider.configured;
  if (
    op === "remove"
      ? d.canWrite && (d.canRead || (named && principal.sub === verbOwner))
      : named && principal.sub === owner && d.canWrite
  )
    return { ok: true, anchor: { path, version } };
  if (d.canRead) {
    // This caller may read the object, so naming it tells them nothing new.
    return {
      ok: false,
      response: problem(403, "forbidden", PRIVATE(ctx), {
        detail:
          op === "remove"
            ? `removing a verb on ${path} needs write access to it`
            : `only the owner of ${path}, with write access to it, may bind or change a verb there`,
      }),
    };
  }
  return { ok: false, response: unbound(ctx, path) };
}
