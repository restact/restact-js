import { jcs } from "./json.ts";
import { decide } from "./objects.ts";
import type { Settled } from "./settle.ts";
import type { Json, Principal, VerbRecord } from "./types.ts";
import type { VerbsCtx } from "./verbs.ts";

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";

// A name beginning with `$` or `@` is never a member (O l.509); the rest are own properties, so `__proto__` is plain.
const readable = (n: unknown): n is string => typeof n === "string" && !/^[$@]/.test(n);

// The object half of a route (ADR 0013 section 4): one leading `/` dropped, never percent-decoded.
function pathOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/^\//, "");
  return s.split("/").every((g) => g !== "" && g !== "." && g !== ".." && !/^@|[:{}]/.test(g))
    ? s
    : undefined;
}

// The `object` import of one frame, reads only (ADR 0013 D1). One implementation: it awaits only a promise, so a
// `sync` store gives a synchronous import. A store failure ends the invocation 503, recorded like compose's refusals.
export function objectImport(
  ctx: VerbsCtx,
  rec: VerbRecord,
  record: Map<string, Settled>,
  bound: string,
  p: Principal,
) {
  const down = () => {
    const message = "the object store is unavailable";
    record.set(JSON.stringify(["unavailable", message]), {
      status: 503,
      code: "unavailable",
      detail: message,
    });
    return { code: "unavailable", message };
  };
  const denied =
    (rec.declarations.grants as { object?: unknown } | undefined)?.object !== undefined;
  const path = () => (denied || bound === "" ? undefined : bound);
  const read = (at: string | undefined, name: unknown) => {
    if (denied || at === undefined || !readable(name)) return undefined;
    const done = (o: Awaited<ReturnType<typeof ctx.store.getObject>>) => {
      const d = decide(o, p);
      if (!d) throw down(); // an unparseable policy is never allow and never none
      if (!o || !d.canRead || !Object.hasOwn(o.members, name)) return undefined;
      const v = o.members[name] as Json;
      return typeof v === "string" ? { tag: "text", val: v } : { tag: "json", val: jcs(v) };
    };
    let o: ReturnType<typeof ctx.store.getObject>;
    try {
      o = ctx.store.getObject(`/${at}`);
    } catch {
      throw down();
    }
    return isThenable(o)
      ? o.then(done, () => {
          throw down();
        })
      : done(o);
  };
  // On the pool the other functions run on the main thread and may await; in process only a sync store answers.
  return ctx.runner.asyncImports === true || ctx.store.sync === true
    ? {
        path,
        get: (name: unknown) => read(path(), name),
        getAt: (at: unknown, name: unknown) => read(pathOf(at), name),
      }
    : { path };
}
