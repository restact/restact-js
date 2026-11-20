import { isHttpVerb, listedTo, objectWithheld } from "./frame.ts";
import { jcs, parseJson } from "./json.ts";
import {
  ATTEMPTS,
  after,
  decide,
  FAIL,
  guard,
  isThenable,
  membersAt,
  readAccess,
  refuseAnon,
  represent,
} from "./objects.ts";
import { bestHead, overBytes } from "./path.ts";
import { admits } from "./policy.ts";
import { problem } from "./problem.ts";
import type { Settled } from "./settle.ts";
import type { Json, MaybePromise, Principal, Stored, VerbHeader, VerbRecord } from "./types.ts";
import { allHeaders } from "./verbList.ts";
import type { VerbsCtx } from "./verbs.ts";

// A name beginning with `$` or `@` is never a member (O l.509); the rest are own properties, so `__proto__` is plain.
const readable = (n: unknown): n is string => typeof n === "string" && !/^[$@]/.test(n);

// The object half of a route (ADR 0013 section 4): one leading `/` dropped, never percent-decoded.
function pathOf(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/^\//, "");
  if (overBytes(s, max)) return undefined;
  return s.split("/").every((g) => g !== "" && g !== "." && g !== ".." && !/^@|[:{}]/.test(g))
    ? s
    : undefined;
}

// Stored form (ADR 0013 section 8): a string byte for byte, anything else by its `jcs` form, a string never a
// non-string, none (undefined) only an unset property. NEVER equals nothing stored.
const NEVER = Symbol("never") as unknown as Json;
// A removal in the buffer or in `add`: it wins over an earlier set and is dropped when the members are built.
const REMOVED: unique symbol = Symbol("removed");
type Held = Json | typeof REMOVED;
const hasSets = (b: Map<string, Held>) => [...b.values()].some((v) => v !== REMOVED);
type Opts = {
  hold?: boolean;
  big?: boolean;
  cas?: { name: string; expected: Json | undefined };
  remove?: boolean;
};
const same = (a: Json | undefined, b: Json | undefined) =>
  a === undefined ||
  b === undefined ||
  b === NEVER ||
  typeof a === "string" ||
  typeof b === "string"
    ? a === b
    : jcs(a) === jcs(b);

type Shape = { properties: string[]; children: string[]; verbs: string[] };

// One sentence per code, never naming the path or the property, so a non-reader's answers equal the free path's.
const SAY = {
  forbidden: [403, "the object call is not permitted"],
  "forbidden-side-effect": [403, "a function may not write"],
  "unsupported-feature": [501, "object writes are not available here"],
  unauthorized: [401, "authentication is required to write"],
  "not-found": [404, "no such object"],
  "invalid-input": [422, "the value is malformed"],
  "precondition-failed": [412, "the precondition failed"],
  "object-too-large": [413, "the object would be too large"],
  conflict: [409, "the object changed during the write"],
  "property-final": [409, "a final property is already set"],
  unavailable: [503, "the object store is unavailable"],
} as const;
type Code = keyof typeof SAY;

// The `object` import of one frame (ADR 0013), and the commit of its bound-path writes. One implementation: it awaits
// only a promise, so a `sync` store gives a synchronous import. A refusal is recorded like compose's, so the frame
// answers it when the verb lets it out.
export function objectImport(
  ctx: VerbsCtx,
  rec: VerbRecord,
  record: Map<string, Settled>,
  bound: string,
  p: Principal,
) {
  const refuse = (code: Code) => {
    const [status, message] = SAY[code];
    record.set(JSON.stringify([code, message]), { status, code, detail: message });
    return { code, message };
  };
  // A failed read (get, getAt, shape) is the frame's answer even if the verb catches the refusal: a verb must never
  // act on a value it could not read.
  let readLost = false;
  const lost = () => {
    readLost = true;
    return refuse("unavailable");
  };
  // A refusal by a property acl or by `final` ends the frame (ADR 0017 section 9): the buffer is dropped and every
  // later write or composed call gets the same code, even if the verb caught the refusal.
  let ended: Code | undefined;
  const end = (code: Code) => {
    ended ??= code;
    buffer.clear();
    return refuse(code);
  };
  // No write and no composed call follows a read that failed, since the verb may be acting on what it could not
  // read, nor an acl or `final` refusal, which ends the frame (ADR 0017 section 9).
  const stop = () => {
    if (readLost) throw refuse("unavailable");
    if (ended) throw refuse(ended);
  };
  const denied = objectWithheld(rec);
  const path = () => (denied || bound === "" ? undefined : bound);
  // The frame's writes to its own object wait here until the verb returns (section 7).
  const buffer = new Map<string, Held>();
  const read = (at: string | undefined, name: unknown) => {
    if (denied || at === undefined || !readable(name)) return undefined;
    const key = `/${at}`;
    return after(
      guard(() => ctx.store.getObject(key)),
      (o) => {
        if (o === FAIL) throw lost();
        const d = decide(o, p);
        if (!d) throw lost(); // an unparseable policy is never allow and never none
        if (o && !d.canRead) return undefined;
        // The bound path is read with the frame's buffer applied; a buffered set on a free path makes it exist.
        let seen: Stored | undefined = o;
        if (at === bound && buffer.size > 0) {
          const m = new Map(Object.entries(o?.members ?? {}));
          for (const [k, v] of buffer) {
            if (v === REMOVED) m.delete(k);
            else m.set(k, v);
          }
          const sets = hasSets(buffer);
          seen =
            o || sets
              ? { owner: d.owner, version: "", ...o, members: Object.fromEntries(m) }
              : undefined;
        }
        if (!seen) return undefined;
        return after(represent(ctx, key, seen, p, d.owner, name), (rep) => {
          if (rep === FAIL) throw lost();
          if (!Object.hasOwn(rep.members, name)) return undefined;
          const v = rep.members[name];
          return typeof v === "string"
            ? { tag: "text", val: v }
            : { tag: "json", val: jcs(v as Json) };
        });
      },
    );
  };

  // What the same call answers at a path holding no object (core non-reader): the answer a caller who may neither read
  // nor write must get, so it reveals nothing. Computed from the call's arguments and the frame's buffer on empty state, no stored read.
  const freePathCode = (
    at: string,
    add: ReadonlyMap<string, Held>,
    { big, cas, remove }: Opts,
    aclRefuses: boolean,
  ): Code => {
    // A removal carries no value and a free path holds nothing to remove.
    if (remove) return "not-found";
    // The property's write acl with the caller as owner, as at a free path (ADR 0017 section 7 step 9).
    if (aclRefuses) return "forbidden";
    if (cas && cas.expected !== undefined) return "precondition-failed";
    if (big) return "object-too-large";
    const all = at === bound && !cas ? [...buffer, ...add] : [...add];
    const size = new TextEncoder().encode(JSON.stringify(Object.fromEntries(all))).length;
    return size > ctx.maxBytes ? "object-too-large" : "not-found";
  };

  // Steps 7 to 14 of section 6 for the object at `at`: its stored members, the buffer if `at` is the bound path, and
  // `add`, written by one conditional putObject, or held in the buffer when `hold`. A lost race is decided again.
  // `cas` is a setAtIf: it compares committed members only, so it never merges the buffer.
  const go = (
    at: string,
    add: ReadonlyMap<string, Held>,
    o: Opts,
    tries = 0,
  ): MaybePromise<void> => {
    stop();
    const { hold, big, cas, remove } = o;
    const key = `/${at}`;
    const again = () => {
      if (tries + 1 >= ATTEMPTS) throw refuse("conflict");
      return go(at, add, o, tries + 1);
    };
    return after(readAccess(ctx, key), (acc) => {
      if (acc === FAIL) throw refuse("unavailable");
      // Judged on stored state with the buffer applied, before authority: a free path with buffered sets holds an
      // object. A removal finding none is not-found; the commit, with only removals left, writes nothing.
      if (!acc && !(at === bound && hasSets(buffer))) {
        if (remove) throw refuse("not-found");
        if (add.size === 0) return;
      }
      const d = decide(acc, p);
      if (!d) throw refuse("unavailable");
      // The names this call writes; a commit (no `add`) writes the whole buffer, each decided again.
      const gov = ctx.props.at(key);
      const names = [...add.keys(), ...(at === bound && add.size === 0 ? buffer.keys() : [])];
      const aclRefuses = (who: string | null) =>
        names.some((n) => {
          const g = gov.get(n);
          return !!g && !admits(g.write, p, who);
        });
      // The free path's answer, judged with the caller as owner; its `forbidden` is the property acl's, which ends
      // the frame.
      const asFree = () => {
        const c = freePathCode(at, add, o, aclRefuses(p.sub));
        return c === "forbidden" ? end(c) : refuse(c);
      };
      // Authority comes before any read of stored state; a non-reader gets the answer a free path would give.
      // The object's own policy refusal stays catchable; a property acl refusal does not.
      if (acc && !d.canWrite) throw d.canRead ? refuse("forbidden") : asFree();
      if (aclRefuses(d.owner)) throw !acc || d.canRead ? end("forbidden") : asFree();
      // A non-reader's `expected` is never compared, so a mismatch cannot reveal the stored value. Decided on this
      // access read, before the members are read at its version.
      // The member's own read acl is the same rule (ADR 0017 section 7 step 10); an inherited value is never compared.
      const decl = cas && ctx.props.at(key).get(cas.name);
      if (cas && acc && (!d.canRead || (decl && !admits(decl.read, p, d.owner)))) {
        throw refuse("precondition-failed");
      }
      return after(acc ? membersAt(ctx, key, acc) : {}, (stored) => {
        if (stored === FAIL) throw refuse("unavailable");
        if (stored === null) return again();
        if (cas) {
          const cur = Object.hasOwn(stored, cas.name) ? stored[cas.name] : undefined;
          if (!same(cur, cas.expected)) throw refuse("precondition-failed");
        }
        // Judged on the stored members, plus the frame's buffer for a call on the bound path; a commit's own buffer is
        // not "already set".
        const isSet = (n: string) => {
          if (Object.hasOwn(stored, n)) return true;
          const b = at === bound && add.size > 0 ? buffer.get(n) : undefined;
          return b !== undefined && b !== REMOVED;
        };
        if (names.some((n) => gov.get(n)?.final && isSet(n))) throw end("property-final");
        if (big) throw refuse("object-too-large");
        const next: Record<string, Json> = { ...stored };
        for (const [k, v] of at === bound && !cas ? [...buffer, ...add] : add) {
          if (v === REMOVED) {
            delete next[k];
            continue;
          }
          Object.defineProperty(next, k, {
            value: v,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        // A removal only shrinks the object; a bound one is checked again at the commit, with its sets.
        const grows =
          !remove && (at !== bound || cas || [...buffer, ...add].some(([, v]) => v !== REMOVED));
        if (grows && new TextEncoder().encode(JSON.stringify(next)).length > ctx.maxBytes) {
          throw refuse("object-too-large");
        }
        if (hold) {
          for (const [k, v] of add) buffer.set(k, v);
          return;
        }
        const body = {
          owner: d.owner,
          members: next,
          ...(acc?.policy ? { policy: acc.policy } : {}),
        };
        return after(
          guard(() => ctx.store.putObject?.(key, body, acc ? acc.version : null) ?? false),
          (v) => {
            if (v === FAIL) throw refuse("unavailable");
            if (v === false) return again();
          },
        );
      });
    });
  };

  // A property value from the wire: text is a string, json is parsed. Over the cap it is never parsed (it would stall
  // the shared loop); `long` tells the caller. undefined is malformed.
  const parse = (value: unknown) => {
    const v = value as { tag?: unknown; val?: unknown } | null;
    const long = typeof v?.val === "string" && v.val.length > ctx.maxBytes;
    const parsed =
      typeof v?.val !== "string"
        ? undefined
        : v.tag === "text"
          ? v.val
          : v.tag === "json"
            ? long
              ? ""
              : parseJson(v.val)
            : undefined;
    return { parsed: parsed === null ? undefined : parsed, long };
  };

  // Steps 1 to 5, shared by every write: nothing here reaches a store.
  const gate = (at: string | undefined, name: unknown) => {
    if (denied) throw refuse("forbidden");
    if (rec.declarations.kind === "function") throw refuse("forbidden-side-effect");
    if (isHttpVerb(rec) || !ctx.writable) throw refuse("unsupported-feature");
    if (refuseAnon(ctx, p)) throw refuse("unauthorized");
    if (at === undefined || !readable(name)) throw refuse("forbidden");
    return { at, name };
  };

  // Steps 1 to 6: nothing here reaches a store. `cond` is a setAtIf's `expected`, absent for the other writes.
  const write = (
    at0: string | undefined,
    name0: unknown,
    value: unknown,
    cond?: { expected: unknown },
  ): MaybePromise<void> => {
    const { at, name } = gate(at0, name0);
    // A UTF-16 length never exceeds the UTF-8 byte count, so text this long cannot fit: answer object-too-large at
    // step 13, after authority.
    const { parsed, long } = parse(value);
    const big = long || name.length > ctx.maxBytes;
    if (parsed === undefined) throw refuse("invalid-input");
    let cas: { name: string; expected: Json | undefined } | undefined;
    if (cond) {
      // none arrives as undefined (jco lifts none as undefined); == null also takes null
      const e = cond.expected == null ? undefined : parse(cond.expected);
      // Over the cap it is never parsed and never matches.
      if (e && e.parsed === undefined) throw refuse("invalid-input");
      cas = { name, expected: e ? (e.long ? NEVER : (e.parsed as Json)) : undefined };
    }
    return go(at, new Map([[name, parsed]]), { hold: !cas && at === bound, big, cas });
  };

  // A removal has no value: only the path and the name are checked, and it is held like a set for the bound path.
  const unset = (at0: string | undefined, name0: unknown): MaybePromise<void> => {
    const { at, name } = gate(at0, name0);
    return go(at, new Map([[name, REMOVED]]), { hold: at === bound, remove: true });
  };

  // The bound path's buffer, decided again on a fresh read; a refusal is the frame's answer.
  const commit = async (): Promise<Response | undefined> => {
    if (buffer.size === 0) return undefined;
    try {
      await go(bound, new Map(), {});
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      const c: Code =
        typeof code === "string" && Object.hasOwn(SAY, code) ? (code as Code) : "unavailable";
      return problem(SAY[c][0], c, {}, { detail: SAY[c][1] });
    }
    return undefined;
  };

  // The shape of the object at `at` for the caller, from committed state (ADR 0014). Each list is decided on its own:
  // a non-reader and a missing object differ only in `properties`, which both leave empty.
  const shapeOf = (at: string | undefined): MaybePromise<Shape> => {
    if (at === undefined) return { properties: [], children: [], verbs: [] };
    const key = `/${at}`;
    const properties = (): MaybePromise<string[]> =>
      after(
        guard(() => ctx.store.getObject(key)),
        (o) => {
          if (o === FAIL) throw lost();
          const d = decide(o, p);
          if (!d) throw lost(); // an unparseable policy is never readable
          if (!o || !d.canRead) return [];
          return after(represent(ctx, key, o, p, d.owner), (rep) => {
            if (rep === FAIL) throw lost();
            return Object.keys(rep.members).filter(readable);
          });
        },
      );
    // At most maxShapeChildren keys are examined across all pages, readable or not, so a caller cannot make one call
    // walk an unbounded store. A key that is no direct child still counts.
    const children = (): MaybePromise<string[]> => {
      const out: string[] = [];
      let seen = 0;
      const examine = (items: readonly string[], i: number): MaybePromise<void> => {
        for (; i < items.length && seen < ctx.maxShapeChildren; i++) {
          const k = items[i] as string;
          seen++;
          const rest = k.startsWith(`${key}/`) ? k.slice(key.length + 1) : "";
          // The whole child path is measured: a child the verb could not address by `at` is not listed.
          if (rest.includes("/") || pathOf(rest, ctx.maxPathBytes) === undefined) continue;
          if (overBytes(k.slice(1), ctx.maxPathBytes)) continue;
          const keep = (acc: Awaited<ReturnType<typeof readAccess>>) => {
            if (acc === FAIL) throw lost();
            if (!acc) return; // deleted since the listing
            const d = decide(acc, p);
            if (!d) throw lost();
            if (d.canRead) out.push(k.slice(1));
          };
          const r = readAccess(ctx, k);
          if (isThenable(r)) {
            const next = i + 1;
            return r.then((acc) => {
              keep(acc);
              return examine(items, next);
            });
          }
          keep(r);
        }
      };
      const page = (cursor?: string): MaybePromise<string[]> =>
        after(
          guard(() => (ctx.store.children as NonNullable<typeof ctx.store.children>)(key, cursor)),
          (pg) => {
            if (pg === FAIL) throw lost();
            if (pg.items.length === 0) return out;
            return after(examine(pg.items, 0), () =>
              seen >= ctx.maxShapeChildren || pg.next === undefined ? out : page(pg.next),
            );
          },
        );
      return page();
    };
    // A name is listed when the definition an invocation here would run is listed to the caller.
    const verbs = (): MaybePromise<string[]> =>
      after(
        guard(() => allHeaders(ctx.verbs)),
        (all: VerbHeader[] | typeof FAIL) => {
          if (all === FAIL) throw lost();
          // Grouped once: bestHead over every header per name would cost names times headers on a long path.
          const byName = new Map<string, VerbHeader[]>();
          for (const h of all) {
            const g = byName.get(h.name);
            if (g) g.push(h);
            else byName.set(h.name, [h]);
          }
          const out: string[] = [];
          for (const [n, g] of byName) {
            const h = bestHead(g, at, n);
            if (h !== undefined && listedTo(h, p, ctx.features)) out.push(n);
          }
          return out.sort();
        },
      );
    return after(properties(), (pr) =>
      after(children(), (ch) =>
        after(verbs(), (vs) => ({ properties: pr, children: ch, verbs: vs })),
      ),
    );
  };

  // On the pool the other functions run on the main thread and may await; in process only a sync store answers.
  const imports =
    ctx.runner.asyncImports === true || ctx.store.sync === true
      ? {
          path,
          get: (name: unknown) => read(path(), name),
          getAt: (at: unknown, name: unknown) => read(pathOf(at, ctx.maxPathBytes), name),
          set: (name: unknown, value: unknown) => write(path(), name, value),
          setAt: (at: unknown, name: unknown, value: unknown) =>
            write(pathOf(at, ctx.maxPathBytes), name, value),
          setAtIf: (at: unknown, name: unknown, value: unknown, expected: unknown) =>
            write(pathOf(at, ctx.maxPathBytes), name, value, { expected }),
          remove: (name: unknown) => unset(path(), name),
          removeAt: (at: unknown, name: unknown) => unset(pathOf(at, ctx.maxPathBytes), name),
          // Only where the tokens are advertised, which is where `children` exists and no read can return a promise
          // into a synchronous import.
          ...(ctx.features.includes("object-data-access")
            ? {
                shape: () => shapeOf(path()),
                shapeAt: (at: unknown) =>
                  shapeOf(denied ? undefined : pathOf(at, ctx.maxPathBytes)),
              }
            : {}),
        }
      : { path };
  // The frame's answer once a read failed or a refusal ended the frame, whatever the verb did after (checked before
  // any other outcome).
  const lostAnswer = () =>
    readLost
      ? problem(503, "unavailable", {}, { detail: SAY.unavailable[1] })
      : ended
        ? problem(SAY[ended][0], ended, {}, { detail: SAY[ended][1] })
        : undefined;
  return { imports, commit, lostAnswer, stop, pending: () => buffer.size > 0 };
}
