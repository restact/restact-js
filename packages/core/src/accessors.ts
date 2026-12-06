// ADR 0039 sections 4 to 6: which accessor a bare object path runs for a method, and the Allow the path makes. Both
// read definitions only, never the object or the policy, so the answer is the same whether or not an object exists and
// for every caller (stackumi/restactd#1323).

import { resolveHead, serveInvoke } from "./invoke.ts";
import { methodNotAllowed, type ObjectsCtx } from "./objects.ts";
import { type ACCESSOR_KIND, concreteRoute } from "./path.ts";
import { problem } from "./problem.ts";
import type { Principal } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";
import { inScope, SCOPE_DETAIL } from "./writeScope.ts";

export type AccessorName = keyof typeof ACCESSOR_KIND;

// The accessors a method runs, first that resolves wins. HEAD follows GET so the two never split (RFC 9110 9.3.2).
const ROW: Readonly<Record<string, readonly AccessorName[]>> = {
  GET: ["get", "list"],
  HEAD: ["get", "list"],
  PUT: ["update"],
  PATCH: ["set", "update"],
  POST: ["create"],
  DELETE: ["delete"],
};

// One indexed read per name. A store failure is the answer, and no later name is tried.
async function resolves(
  ctx: VerbsCtx,
  pattern: string,
  name: AccessorName,
): Promise<boolean | Response> {
  const head = await resolveHead(ctx, pattern, name);
  return head instanceof Response ? head : head !== undefined;
}

// The methods the path serves: storage's, plus what a resolving accessor adds, in a fixed order. Only reads that can
// change the value are made.
async function allowOf(
  octx: ObjectsCtx,
  ctx: VerbsCtx,
  pattern: string,
): Promise<string | Response> {
  let put = octx.writable;
  let del = octx.writable;
  let patch = false;
  const update = await resolves(ctx, pattern, "update");
  if (update instanceof Response) return update;
  put ||= update;
  patch = update;
  if (!patch) {
    const set = await resolves(ctx, pattern, "set");
    if (set instanceof Response) return set;
    patch = set;
  }
  const post = await resolves(ctx, pattern, "create");
  if (post instanceof Response) return post;
  if (!del) {
    const d = await resolves(ctx, pattern, "delete");
    if (d instanceof Response) return d;
    del = d;
  }
  return [
    "GET",
    "HEAD",
    ...(put ? ["PUT"] : []),
    ...(patch ? ["PATCH"] : []),
    ...(post ? ["POST"] : []),
    ...(del ? ["DELETE"] : []),
    "OPTIONS",
  ].join(", ");
}

// Undefined means no accessor takes the request and storage answers as it does with the option off.
export async function serveAccessor(
  octx: ObjectsCtx,
  ctx: VerbsCtx,
  request: Request,
  principal: Principal,
  path: string,
): Promise<Response | undefined> {
  const pattern = path.slice(1);
  // A path that is no concrete route (a `{id}` or `:` segment, over the cap) names no accessor.
  if (!concreteRoute(`${pattern}:get`, ctx.maxPathBytes, true)) return undefined;
  const m = request.method;
  if (m === "OPTIONS") {
    const allow = await allowOf(octx, ctx, pattern);
    return allow instanceof Response
      ? allow
      : new Response(null, { status: 204, headers: { allow } });
  }
  for (const name of ROW[m] ?? []) {
    const found = await resolves(ctx, pattern, name);
    if (found instanceof Response) return found;
    if (!found) continue;
    // From the path and the field alone, before the body or the frame, so it is the same for every stored state.
    if ((m === "PUT" || m === "PATCH" || m === "DELETE") && !inScope(octx.writeScope, path)) {
      return problem(403, "forbidden", {}, { detail: SCOPE_DETAIL.outside });
    }
    return serveInvoke(ctx, request, principal, { pattern, name }, name);
  }
  const stored = m === "GET" || m === "HEAD" || ((m === "PUT" || m === "DELETE") && octx.writable);
  if (stored) return undefined;
  const allow = await allowOf(octx, ctx, pattern);
  return allow instanceof Response ? allow : methodNotAllowed(allow);
}
