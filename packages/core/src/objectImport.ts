import { isFullAuthority } from "./binding.ts";
import { requestTimeout, signalOpts, TIMEOUT_DETAIL } from "./deadline.ts";
import type { EffectiveGrants } from "./grants.ts";
import { jcs, parseJson } from "./json.ts";
import {
  drive,
  type Env,
  parseQuery,
  QUERY_PREFIX_REFUSAL,
  QUERY_REFUSAL,
  queryPage,
  type Wire,
} from "./objectQuery.ts";
import {
  ATTEMPTS,
  after,
  anchoredVerbs,
  CLAIM_DETAIL,
  decide,
  deleteRight,
  FAIL,
  fixedGrowth,
  foreignCheck,
  type Growth,
  guard,
  isThenable,
  membersAt,
  nativeAnchored,
  type ObjectsCtx,
  objectsOver,
  objectUsage,
  overCaps,
  readAccess,
  refuseAnon,
  represent,
  type Usage,
} from "./objects.ts";
import {
  bestHead,
  checkedHeaders,
  NEW_PATH_DETAIL,
  overBytes,
  storable,
  validNewPath,
} from "./path.ts";
import { problem } from "./problem.ts";
import { admitsAll, type Rule } from "./props.ts";
import { type Dim, quotaBody, quotaProblem } from "./quota.ts";
import type { Settled } from "./settle.ts";
import { offeredTo } from "./trustedAuthor.ts";
import type {
  Access,
  Json,
  MaybePromise,
  ObjectStore,
  Principal,
  Stored,
  VerbHeader,
  VerbRecord,
} from "./types.ts";
import { jsonBytes } from "./utf8.ts";
import type { VerbsCtx } from "./verbs.ts";
import { inScope, SCOPE_DETAIL } from "./writeScope.ts";

// A name beginning with `$` or `@` is never a member (O l.509); the rest are own properties, so `__proto__` is plain.
const readable = (n: unknown): n is string => typeof n === "string" && !/^[$@]/.test(n);

// The object half of a route (ADR 0013 section 4): one leading `/` dropped, never percent-decoded. A brace is part of
// the name, as on the data plane: an object path is no pattern.
function pathOf(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string" || !storable(raw)) return undefined;
  const s = raw.replace(/^\//, "");
  if (overBytes(s, max)) return undefined;
  return s.split("/").every((g) => g !== "" && g !== "." && g !== ".." && !/^@|:/.test(g))
    ? s
    : undefined;
}

// Stored form (ADR 0013 section 8): a string byte for byte, anything else by its `jcs` form, a string never a
// non-string, none (undefined) only an unset property. NEVER equals nothing stored.
const NEVER = Symbol("never") as unknown as Json;
// A removal in the buffer or in `add`: it wins over an earlier set and is dropped when the members are built.
const REMOVED: unique symbol = Symbol("removed");
type Held = Json | typeof REMOVED;
// Bytes each held entry counts beyond its name and value, so a million tiny names cost what they cost the heap.
const ENTRY_OVERHEAD = 32;
// Other paths one HTTP frame may hold writes for.
const MAX_HELD_PATHS = 64;
// Runs on every held write, so it stops at the first set rather than copy the buffer.
const hasSets = (b: ReadonlyMap<string, Held>) => {
  for (const v of b.values()) if (v !== REMOVED) return true;
  return false;
};
// A held path's object at one stored version (undefined at a free path), so a later write is sized by what it changes.
type Sized = {
  version: string | undefined;
  // The stored members as text the core owns, since a store may change its own object in place; parsed at first use.
  members: string | Record<string, Json>;
  // How many names were stored: the text leaves out one that JSON does not write.
  names: number;
  stored: number;
  // With the frame's buffer applied.
  size: number;
};
type Opts = {
  hold?: boolean;
  big?: boolean;
  cas?: { name: string; expected: Json | undefined };
  remove?: boolean;
  // A setSubject by the anonymous principal: refused at the point the write would succeed (ADR 0028 section 8).
  anon?: boolean;
};
const same = (a: Json | undefined, b: Json | undefined) =>
  a === undefined ||
  b === undefined ||
  b === NEVER ||
  typeof a === "string" ||
  typeof b === "string"
    ? a === b
    : jcs(a) === jcs(b);

// What may change a usage figure in each invocation tree, direct writes and deletes and composed native actions:
// how many have started, and how many have not settled.
const DIRECT = new WeakMap<object, { begun: number; live: number }>();
function directOf(tree: object) {
  const existing = DIRECT.get(tree);
  if (existing) return existing;
  const d = { begun: 0, live: 0 };
  DIRECT.set(tree, d);
  return d;
}
// Counts one as started in `tree`; the returned call says it has settled.
export function startDirect(tree: object): () => void {
  const d = directOf(tree);
  d.begun++;
  d.live++;
  return () => {
    d.live--;
  };
}

// `owner` in a shared acl matches no principal (ADR 0018 Q5): a value no `p.sub` can equal, never null, which the
// anonymous principal's sub would match.
const NOBODY = Symbol("no owner") as unknown as string; // typed as the matcher's owner; only compared with ===
// The one record holding every shared declaration of a pattern (section 8).
const sharedKey = (g: Rule) => (g.pattern === "" ? "/@shared" : `/@shared/${g.pattern}`);
const wire = (v: Json) =>
  typeof v === "string" ? { tag: "text", val: v } : { tag: "json", val: jcs(v) };
// The members of `o` with a buffer's sets and removals applied.
function view(o: Stored | undefined, b?: ReadonlyMap<string, Held>) {
  const m = new Map(Object.entries(o?.members ?? {}));
  for (const [k, v] of b ?? []) {
    if (v === REMOVED) m.delete(k);
    else m.set(k, v);
  }
  return m;
}

type Shape = { properties: string[]; children: string[]; verbs: string[] };

// One sentence per code, never naming the path or the property, so a non-reader's answers equal the free path's.
const SAY = {
  forbidden: [403, "the object call is not permitted"],
  "forbidden-side-effect": [403, "a function may not write"],
  "unsupported-feature": [501, "object writes are not available here"],
  "unsupported-consistency": [501, "conditional writes are not available here"],
  unauthorized: [401, "authentication is required to write"],
  "not-found": [404, "no such object"],
  "invalid-input": [422, "the value is malformed"],
  "precondition-failed": [412, "the precondition failed"],
  "object-too-large": [413, "the object would be too large"],
  conflict: [409, "the object changed during the write"],
  // The detail is the crossed dimensions' (ADR 0033 section 6); this is the code's place in the table.
  quota: [429, "the owner's quota is full"],
  "property-final": [409, "a final property is already set"],
  "ancestor-claim": [409, CLAIM_DETAIL],
  "object-binding": [409, "the object has verbs and cannot be deleted"],
  unavailable: [503, "the object store is unavailable"],
  timeout: [504, "the invocation ran out of time"],
} as const;
type Code = keyof typeof SAY;
const DELETED = "the object was deleted earlier in this call";
const DELETES_SPENT = "the call has deleted as many objects as it may";
const HELD_FULL = "the call holds writes to as many objects as it may";

// What `objectImport` answers for a frame that gets no function of the interface: with nothing to call, nothing is ever
// held, written or refused.
const unsupplied = () => ({
  imports: {},
  commit: async (): Promise<Response | undefined> => undefined,
  mayHaveLanded: () => false,
  lostAnswer: (): Response | undefined => undefined,
  stop: () => {},
  pending: () => false,
});

// The `object` import of one frame (ADR 0013), and the commit of its shared records and held writes. One
// implementation: it awaits only a promise, so a `sync` store gives a synchronous import. A refusal is recorded like
// compose's, so the frame answers it when the verb lets it out.
export function objectImport(
  ctx: VerbsCtx,
  rec: VerbRecord,
  eff: EffectiveGrants,
  record: Map<string, Settled>,
  bound: string,
  p: Principal,
  // The frame's end, read at each commit step: a component's is set once its build is done.
  until: () => number,
  // Every verb from the root to this frame is owned by the caller (ADR 0028 section 8).
  ownChain: boolean,
  // The invocation tree's write count (ADR 0040 section 6), kept beside this frame's own.
  tree?: { n: number },
) {
  if (eff.object === "none") return unsupplied();
  const refuse = (code: Code, detail?: string) => {
    const [status, message0] = SAY[code];
    // The request deadline's timeout carries its own detail; SAY.timeout is the verb's wall timeout.
    const message = detail ?? (code === "timeout" && ctx.dl.expired() ? TIMEOUT_DETAIL : message0);
    record.set(JSON.stringify([code, message]), { status, code, detail: message });
    return { code, message };
  };
  // The owner's quota, which carries its crossed dimensions: the verb sees the first sentence as the message, and a
  // refusal it lets out reaches the caller as the whole body.
  const refuseQuota = (dims: readonly Dim[]) => {
    const { detail, errors } = quotaBody(dims);
    record.set(JSON.stringify(["quota", detail]), { status: 429, code: "quota", detail, errors });
    return { code: "quota" as const, message: detail, dims };
  };
  // A store call that failed: a timeout once the request deadline has passed (#240), else unavailable.
  const down = () => refuse(ctx.dl.expired() ? "timeout" : "unavailable");
  // A failed read (get, getAt, shape) is the frame's answer even if the verb catches the refusal: a verb must never
  // act on a value it could not read.
  let readLost = false;
  const lost = () => {
    readLost = true;
    return down();
  };
  // A refusal by a property acl or by `final` ends the frame (ADR 0018 section 9): the buffer is dropped and every
  // later write or composed call gets the same code, even if the verb caught the refusal.
  let ended: { code: Code; message: string } | undefined;
  const end = (code: Code, detail?: string) => {
    ended ??= { code, message: detail ?? SAY[code][1] };
    buffer.clear();
    held.clear();
    sizes.clear();
    for (const [at, d] of deletes) if (d.held) deletes.delete(at);
    heldBytes = 0;
    boundBytes = 0;
    sbuf.clear();
    return refuse(code, detail);
  };
  // No write and no composed call follows a read that failed, since the verb may be acting on what it could not
  // read, nor an acl or `final` refusal, which ends the frame (ADR 0018 section 9).
  const stop = () => {
    if (readLost) throw down();
    if (ended) throw refuse(ended.code, ended.message);
  };
  const denied = eff.withheld.object;
  const path = () => (denied || bound === "" ? undefined : bound);
  // The frame's writes to its own object wait here until the verb returns (section 7).
  const buffer = new Map<string, Held>();
  // An HTTP frame's writes to other paths wait the same way, one buffer per path, in call order (H§http-commit).
  const held = new Map<string, Map<string, Held>>();
  const NONE: ReadonlyMap<string, Held> = new Map();
  // What the commit of each held path adds to the caller's own figure; no entry where it adds nothing to it.
  const growth = new Map<string, Growth>();
  // The paths this frame deleted, at the call or `held` for the commit; `stored` where an object was decided on, not
  // only buffered sets. A held path keeps its place in the other paths' map, for the commit order and their bound.
  const deletes = new Map<string, { held: boolean; stored: boolean }>();
  // What a frame may hold: the names and values of every held write to other paths, and of the bound path's, each
  // within `maxBytes`, and at most MAX_HELD_PATHS other paths, so a verb cannot pile data in the host's heap (removals
  // count by their names).
  let heldBytes = 0;
  let boundBytes = 0;
  // Paths deleted at the call stay closed for the frame, so they have a budget of `maxBytes` too.
  let closedBytes = 0;
  const enc = new TextEncoder();
  const entryBytes = (k: string, v: Held) =>
    ENTRY_OVERHEAD +
    enc.encode(k).length +
    (v === REMOVED ? 0 : enc.encode(typeof v === "string" ? v : JSON.stringify(v)).length);
  const bufOf = (at: string): ReadonlyMap<string, Held> =>
    at === bound ? buffer : (held.get(at) ?? NONE);
  // What one member adds to an object's JSON: its name, value, colon, and a comma or the closing brace.
  const memberBytes = (k: string, v: Held | undefined) => {
    if (v === undefined || v === REMOVED) return 0;
    const t: string | undefined = JSON.stringify(v);
    return t === undefined ? 0 : enc.encode(JSON.stringify(k)).length + enc.encode(t).length + 2;
  };
  // `size`, the bytes of `stored` with `buf` applied, once `add` is applied too.
  const sizeAfter = (
    size: number,
    stored: Record<string, Json>,
    buf: ReadonlyMap<string, Held>,
    add: ReadonlyMap<string, Held>,
  ) => {
    // `{}` is 2 bytes; otherwise the opening brace and the members.
    let sum = size === 2 ? 0 : size - 1;
    for (const [k, v] of add) {
      const was = buf.has(k) ? buf.get(k) : Object.hasOwn(stored, k) ? stored[k] : undefined;
      sum += memberBytes(k, v) - memberBytes(k, was);
    }
    return sum === 0 ? 2 : 1 + sum;
  };
  // Only paths the frame holds, each entered when its write is buffered.
  const sizes = new Map<string, Sized>();
  // The frame's own copy of the members of `at` at `version`; none where the text lost a name, which `final` must see.
  const owned = (at: string, version: string | undefined) => {
    const r = sizes.get(at);
    if (!r || r.version !== version) return undefined;
    if (typeof r.members === "string") {
      r.members = JSON.parse(r.members) as Record<string, Json>;
      if (Object.keys(r.members).length !== r.names) {
        sizes.delete(at);
        return undefined;
      }
    }
    return r.members;
  };
  // Whether `buf`, held for the free path `at`, has a set. The record of the same buffer answers without a walk of its
  // removals; a caller may hold the empty buffer from before the first write.
  const waits = (at: string, buf: ReadonlyMap<string, Held>) => {
    const r = buf === bufOf(at) ? sizes.get(at) : undefined;
    return r && r.version === undefined ? r.size > 2 : hasSets(buf);
  };
  // The record of `at` at `version`, else measured from `stored`. A caller looks it up in the turn it decides in, since
  // an overlapping call may have buffered since.
  const measure = (
    at: string,
    version: string | undefined,
    stored: Record<string, Json>,
    // The store's own answer, whose names count even where a copy leaves one out.
    answer: Record<string, Json> = stored,
  ): Sized => {
    const r = sizes.get(at);
    if (r && r.version === version) return r;
    const text = JSON.stringify(stored);
    const bytes = enc.encode(text).length;
    const names = Object.getOwnPropertyNames(answer).length;
    const size = sizeAfter(bytes, stored, NONE, bufOf(at));
    return { version, members: text, names, stored: bytes, size };
  };
  // The kept objects stay within `maxBytes` of JSON, the newest always kept; a dropped one is only measured again.
  const remember = (at: string, r: Sized) => {
    sizes.delete(at);
    let total = r.stored;
    for (const x of sizes.values()) total += x.stored;
    if (total > ctx.maxBytes) sizes.clear();
    sizes.set(at, r);
  };
  // Shared records: the first sight of each (a read or a write) and the writes waiting per record (section 8). The
  // commit holds each to the version first seen, so a moved record is a conflict and no update is lost (Q8).
  const firstSeen = new Map<string, Stored | undefined>();
  const sbuf = new Map<string, Map<string, Held>>();
  const sight = (key: string): MaybePromise<Stored | undefined | typeof FAIL> =>
    firstSeen.has(key)
      ? firstSeen.get(key)
      : after(
          guard(() => ctx.dl.gate((o) => ctx.store.getObject(key, o))),
          (o) => {
            if (o !== FAIL) firstSeen.set(key, o);
            return o;
          },
        );
  // The one value of a shared name, with the frame's buffered writes when `own`: the record is read even for a caller
  // the acl refuses, since any sight of it pins the version the commit holds. FAIL is a failed read.
  const sharedValue = (g: Rule, own: boolean): MaybePromise<Json | undefined | typeof FAIL> => {
    const sk = sharedKey(g);
    return after(sight(sk), (s) => {
      if (s === FAIL) return FAIL;
      if (!admitsAll(g.read, p, NOBODY)) return undefined;
      const m = view(s, own ? sbuf.get(sk) : undefined);
      return m.has(g.name) ? (m.get(g.name) as Json) : undefined;
    });
  };
  // The shared names in effect that the caller may read, set or not.
  const sharedIn = (gov: ReadonlyMap<string, Rule>) =>
    [...gov.values()].filter((g) => g.scope === "shared" && admitsAll(g.read, p, NOBODY));
  // The gate of a read of a named object: the authority decision, then the object as this frame sees it, with its
  // buffer applied (a buffered set on a free path makes it exist). none: nothing here is readable. FAIL: an
  // unparseable policy, which is never allow and never none.
  const visible = (at: string, o: Stored | undefined) => {
    const d = decide(o, p);
    if (!d) return FAIL;
    if (o && !d.canRead) return undefined;
    const held1 = bufOf(at);
    const seen =
      held1.size > 0 && (o || hasSets(held1))
        ? { owner: d.owner, version: "", ...o, members: Object.fromEntries(view(o, held1)) }
        : held1.size > 0
          ? undefined
          : o;
    return { d, seen };
  };
  const read = (at: string | undefined, name: unknown) => {
    // A deleted object reads as a path holding none, shared names included.
    if (denied || at === undefined || !readable(name) || deletes.has(at)) return undefined;
    const key = `/${at}`;
    return after(
      guard(() => ctx.dl.gate((o) => ctx.store.getObject(key, o))),
      (o) => {
        if (o === FAIL) throw lost();
        const v = visible(at, o);
        if (v === FAIL) throw lost();
        if (!v) return undefined;
        const gov = ctx.props.at(key);
        const g = gov.get(name);
        if (g?.scope === "shared") {
          // No stored object, no shared read: a free path answers as an unreadable one (ADR 0018 section 8).
          if (!o) return undefined;
          return after(sharedValue(g, true), (x) => {
            if (x === FAIL) throw lost();
            return x === undefined ? undefined : wire(x);
          });
        }
        if (!v.seen) return undefined;
        return after(represent(ctx, key, v.seen, p, v.d.owner, name, gov), (rep) => {
          if (rep === FAIL) throw lost();
          if (!Object.hasOwn(rep.members, name)) return undefined;
          return wire(rep.members[name] as Json);
        });
      },
    );
  };

  // The readable properties of the stored object at `at` (ADR 0031 section 4): the names shape-at lists, under the
  // authority decision get-at makes, from committed state only, so none of the frame's buffered writes show. `rctx`
  // reads the ancestors. none: no row.
  const rowProps = (
    at: string,
    o: Stored,
    rctx: ObjectsCtx,
  ): MaybePromise<Map<string, Json> | undefined | typeof FAIL> => {
    const key = `/${at}`;
    const d = decide(o, p);
    if (!d) return FAIL;
    if (!d.canRead) return undefined;
    const gov = ctx.props.at(key);
    return after(represent(rctx, key, o, p, d.owner, undefined, gov), (rep) => {
      if (rep === FAIL) return FAIL;
      const out = new Map<string, Json>();
      for (const [k, x] of Object.entries(rep.members)) if (readable(k)) out.set(k, x);
      const sh = sharedIn(gov);
      const add = (i: number): MaybePromise<Map<string, Json> | undefined | typeof FAIL> => {
        const g = sh[i];
        if (!g) return out.size > 0 ? out : undefined;
        return after(sharedValue(g, false), (x) => {
          if (x === FAIL) return FAIL;
          if (x !== undefined) out.set(g.name, x);
          return add(i + 1);
        });
      };
      return add(0);
    });
  };

  // Bytes a held write adds to its target's budget, and that target.
  const holdDelta = (at: string, add: ReadonlyMap<string, Held>) => {
    const target = at === bound ? buffer : held.get(at);
    let delta = 0;
    for (const [k, v] of add) {
      // The bound path's sets are already bounded by the size of the object they build; only its removals,
      // which build nothing, are counted.
      const counted = (x: Held) => at !== bound || x === REMOVED;
      const old = target?.get(k);
      delta +=
        (counted(v) ? entryBytes(k, v) : 0) -
        (old !== undefined && counted(old) ? entryBytes(k, old) : 0);
    }
    return { target, delta };
  };

  // The count of the whole invocation tree, this frame's writes and deletes among them.
  const owner = tree ?? {};
  const direct = directOf(owner);
  // Counts a direct store call until the store settles it, whether or not the frame still waits.
  const inFlight = <T>(call: () => T): T => {
    const done = startDirect(owner);
    let r: T;
    try {
      r = call();
    } catch (e) {
      done();
      throw e;
    }
    if (!isThenable(r)) {
      done();
      return r;
    }
    // A lazy thenable runs its statement at each `then`, so one promise takes its place.
    const once = Promise.resolve(r);
    once.then(done, done);
    return once as T;
  };

  // A usage reading that may admit later early checks while nothing in the count has run since it began.
  let kept: { u: Usage; begun: number } | undefined;

  // The checks at the call of a held write that would create an object: the host's `mayCreate`, the ancestor-creation
  // guard, then the owner quota. A hidden object goes through here as a free path does, so both make the same reads.
  // `own` repeats the frame's checks on its state as it then is and gives this path's growth; `then` runs in the same
  // turn as the last decision, so no other call changes the frame in between.
  const heldCreate = <T>(
    at: string,
    own: () => Growth,
    then: (refused: "forbidden" | "ancestor-claim" | readonly Dim[] | undefined) => T,
  ): MaybePromise<T> =>
    after(foreignCheck(ctx, p, `/${at}`), (c): MaybePromise<T> => {
      if (c === "lost") throw down();
      if (c === "refused") return then("forbidden");
      if (c === "claimed") return then("ancestor-claim");
      const over = (u?: Usage) => {
        stop();
        const self = own();
        if (!u) return [];
        // The commit's order: the bound path, then the others as first written.
        const steps = [...new Set([bound, ...held.keys(), at])].flatMap((x) =>
          x === at ? self : (growth.get(x) ?? []),
        );
        return overCaps(ctx, u, steps);
      };
      const judge = (u?: Usage) => {
        const dims = over(u);
        return then(dims.length > 0 ? dims : undefined);
      };
      if (ctx.quota.objects === undefined && ctx.quota.objectBytes === undefined) return judge();
      // A kept reading only admits.
      if (kept && kept.begun === direct.begun && over(kept.u).length === 0) return then(undefined);
      const begun = direct.begun;
      const overlaps = direct.live > 0;
      return after(objectUsage(ctx, p.sub), (u) => {
        if (u === FAIL) throw down();
        if (!overlaps) kept = { u, begun };
        return judge(u);
      });
    });

  const checkNewPath = (at: string) => {
    if (!validNewPath(at)) throw refuse("invalid-input", NEW_PATH_DETAIL);
  };

  // What the same call answers at a path holding no object (core non-reader): the answer a caller who may neither read
  // nor write must get, so it reveals nothing. Computed from the call's arguments, the frame's buffer and the
  // guard and quota reads a free path makes, in the free path's order. "catchable" is a forbidden that does not end the
  // frame: the anonymous principal's and the host's `mayCreate`. A property acl's forbidden ends it.
  const freePathCode = (
    at: string,
    add: ReadonlyMap<string, Held>,
    { big, cas, remove, hold, anon }: Opts,
    aclRefuses: boolean,
  ): MaybePromise<Code | "catchable" | readonly Dim[]> => {
    // A removal never creates. At commit only the buffer says whether the write includes a set.
    if (remove || (add.size === 0 && !hasSets(bufOf(at)))) return "not-found";
    // The property's write acl with the caller as owner, as at a free path (ADR 0018 section 7 step 9).
    if (aclRefuses) return "forbidden";
    if (cas && cas.expected !== undefined) return "precondition-failed";
    checkNewPath(at);
    if (big) return "object-too-large";
    if (anon && hold) return "catchable";
    // This path's growth, after the size cap and, for a held write, the frame's budgets.
    const own = (): Growth => {
      // A held write is sized as a free path's own held writes are, so a hidden object does the same work.
      const size = hold
        ? sizeAfter(measure(at, undefined, {}).size, {}, bufOf(at), add)
        : jsonBytes(Object.fromEntries(!cas ? [...bufOf(at), ...add] : [...add]));
      if (!anon && size > ctx.maxBytes) throw refuse("object-too-large");
      if (hold) {
        const { target, delta } = holdDelta(at, add);
        if ((at === bound ? boundBytes : heldBytes) + delta > ctx.maxBytes) {
          throw refuse("object-too-large");
        }
        if (!target && held.size >= MAX_HELD_PATHS) throw refuse("object-too-large");
      }
      return { n: 1, bytes: () => size };
    };
    const self = own();
    // A held write meets the guard and the quota as a held create at a free path does.
    if (hold) {
      return heldCreate(at, own, (refused) =>
        refused === "forbidden" ? "catchable" : (refused ?? "not-found"),
      );
    }
    // A direct create at a free path runs the guard, then the anonymous refusal, then the quota: so does this.
    return after(foreignCheck(ctx, p, `/${at}`), (c) => {
      if (c === "lost") throw down();
      if (c === "refused") return "catchable";
      if (c === "claimed") return "ancestor-claim";
      if (anon) return "catchable";
      return after(objectsOver(ctx, p.sub, [self]), (dims) => {
        if (dims === FAIL) throw down();
        return dims.length > 0 ? dims : "not-found";
      });
    });
  };

  // Steps 7 to 14 of section 6 for the object at `at`: its stored members, the frame's buffer for `at`, and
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
    let buf = bufOf(at);
    // The path may be deleted while this write waits on the store. It must neither be held nor create the object again.
    const closed = () => {
      if (!deletes.has(at)) return;
      throw remove ? refuse("not-found") : refuse("conflict", DELETED);
    };
    const again = () => {
      if (tries + 1 >= ATTEMPTS) throw refuse("conflict");
      return go(at, add, o, tries + 1);
    };
    return after(readAccess(ctx, key), (acc) => {
      if (acc === FAIL) throw down();
      closed();
      // Judged on stored state with the buffer applied, before authority: a free path with buffered sets holds an
      // object. A removal finding none is not-found; the commit, with only removals left, writes nothing.
      if (!acc && !waits(at, buf)) {
        if (remove) throw refuse("not-found");
        if (add.size === 0) return;
      }
      const d = decide(acc, p);
      if (!d) throw down();
      // The names this call writes; a commit (no `add`) writes the whole buffer, each decided again.
      const gov = ctx.props.at(key);
      const names = [...add.keys(), ...(add.size === 0 ? buf.keys() : [])];
      const aclRefuses = (who: string | null) =>
        names.some((n) => {
          const g = gov.get(n);
          return !!g && !admitsAll(g.write, p, who);
        });
      // The free path's answer, judged with the caller as owner; its `forbidden` is the property acl's, which ends
      // the frame.
      const asFree = (): MaybePromise<never> =>
        after(freePathCode(at, add, o, aclRefuses(p.sub)), (c): never => {
          if (typeof c !== "string") throw refuseQuota(c);
          if (c === "catchable") throw refuse("forbidden");
          throw c === "forbidden" ? end(c) : refuse(c);
        });
      // Authority comes before any read of stored state; a non-reader gets the answer a free path would give.
      // The object's own policy refusal stays catchable; a property acl refusal does not.
      if (acc && !d.canWrite) {
        if (d.canRead) throw refuse("forbidden");
        return asFree();
      }
      if (aclRefuses(d.owner)) {
        if (!acc || d.canRead) throw end("forbidden");
        return asFree();
      }
      // A non-reader's `expected` is never compared, so a mismatch cannot reveal the stored value. Decided on this
      // access read, before the members are read at its version.
      // The member's own read acl is the same rule (ADR 0018 section 7 step 10); an inherited value is never compared.
      const decl = cas && gov.get(cas.name);
      if (cas && acc && (!d.canRead || (decl && !admitsAll(decl.read, p, d.owner)))) {
        throw refuse("precondition-failed");
      }
      // At the version a held write of this path already measured, the frame's own copy stands for a second read, at the
      // same deadline check. An asynchronous store is read all the same: skipping it would let this call pass one that
      // overlaps it.
      const carried = (acc as Partial<Stored> | undefined)?.members;
      const known = hold && acc && !carried && ctx.store.sync ? owned(at, acc.version) : undefined;
      const members = known
        ? guard(() => ctx.dl.gate(() => known))
        : (carried ?? (acc ? membersAt(ctx, key, acc) : {}));
      return after(members, (stored) => {
        if (stored === FAIL) throw down();
        closed();
        if (stored === null) return again();
        if (cas) {
          const cur = Object.hasOwn(stored, cas.name) ? stored[cas.name] : undefined;
          if (!same(cur, cas.expected)) throw refuse("precondition-failed");
        }
        // Also runs at commit and on retry: a legacy object may have disappeared since the call.
        if (!acc && !remove) checkNewPath(at);
        // What a write applied now stores; a held one builds nothing until the commit.
        const merged = () => {
          const next: Record<string, Json> = { ...stored };
          for (const [k, v] of !cas ? [...buf, ...add] : add) {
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
          return next;
        };
        // The write as the frame stands: every refusal up to the frame's budgets, then what it would store.
        const decideNow = () => {
          closed();
          // Read again: an overlapping call of the verb may have made the path's first held write since.
          buf = bufOf(at);
          // Judged on the stored members, plus the frame's buffer for `at`; a commit's own buffer is
          // not "already set".
          const isSet = (n: string) => {
            if (Object.hasOwn(stored, n)) return true;
            const b = add.size > 0 ? buf.get(n) : undefined;
            return b !== undefined && b !== REMOVED;
          };
          if (names.some((n) => gov.get(n)?.final && isSet(n))) throw end("property-final");
          if (big) throw refuse("object-too-large");
          // Measured and replaced below, so each value is taken from the store's object once, after `final`.
          const own = hold ? (owned(at, acc?.version) ?? { ...stored }) : stored;
          // A removal only shrinks the object; a held one is checked again at the commit, with its sets.
          // No value exists for the anonymous principal, so the size cap does not run; its refusal comes after the
          // ancestor-creation guard below, or here when the write would be held.
          if (o.anon && hold) throw refuse("forbidden");
          const next = hold ? {} : merged();
          let sized: Sized | undefined;
          // Nothing asks for the size of a first removal without a byte quota, so it is left unmeasured.
          if (hold && (!remove || buf.size > 0 || ctx.quota.objectBytes !== undefined)) {
            const r = measure(at, acc?.version, own, stored);
            sized = { ...r, size: sizeAfter(r.size, own, buf, add) };
          }
          const grows = !o.anon && !remove && (cas || hasSets(add) || hasSets(buf));
          // Measured once at most for this decision, which runs again after any other call may have changed the frame.
          let bytes = sized?.size;
          const nextBytes = () => {
            bytes ??= jsonBytes(next);
            return bytes;
          };
          if (grows && nextBytes() > ctx.maxBytes) throw refuse("object-too-large");
          // Charged to the stored owner, or to the caller at a free path (ADR 0033 section 7).
          const grown: Growth = {
            n: acc ? 0 : 1,
            bytes: () => (acc ? nextBytes() - (sized?.stored ?? jsonBytes(stored)) : nextBytes()),
          };
          if (!hold) return { next, grown, delta: 0 };
          const { delta } = holdDelta(at, add);
          if ((at === bound ? boundBytes : heldBytes) + delta > ctx.maxBytes) {
            throw refuse("object-too-large");
          }
          if (!held.has(at) && at !== bound && held.size >= MAX_HELD_PATHS) {
            throw refuse("object-too-large");
          }
          return { next, grown, delta, sized };
        };
        let now = decideNow();
        if (hold) {
          const buffered = () => {
            const { grown, delta, sized } = now;
            let target = at === bound ? buffer : held.get(at);
            if (!target) {
              target = new Map();
              held.set(at, target);
            }
            for (const [k, v] of add) target.set(k, v);
            if (sized) remember(at, sized);
            // Removals alone commit nothing where no object is stored.
            if (acc ? d.owner === p.sub : waits(at, target)) {
              const bytes = ctx.quota.objectBytes === undefined ? 0 : grown.bytes();
              growth.set(at, fixedGrowth(grown.n, bytes));
            } else growth.delete(at);
            if (at === bound) boundBytes += delta;
            else heldBytes += delta;
          };
          if (acc || remove) return buffered();
          const own = () => {
            now = decideNow();
            return now.grown;
          };
          return heldCreate(at, own, (refused) => {
            if (typeof refused === "string") throw refuse(refused);
            if (refused) throw refuseQuota(refused);
            buffered();
          });
        }
        const { next, grown } = now;
        const body = {
          owner: d.owner,
          members: next,
          ...(acc?.policy ? { policy: acc.policy } : {}),
        };
        // A create is checked against the objects below it right before it is written (ADR 0027 section 8).
        return after(acc ? "clear" : foreignCheck(ctx, p, key), (c) => {
          if (c === "lost") throw down();
          if (c === "refused") throw refuse("forbidden");
          if (c === "claimed") throw refuse("ancestor-claim");
          if (o.anon) throw refuse("forbidden");
          return after(objectsOver(ctx, d.owner, [grown]), (dims) => {
            if (dims === FAIL) throw down();
            if (dims.length > 0) throw refuseQuota(dims);
            return after(
              guard(() => ctx.dl.gate((o) => put(key, body, acc ? acc.version : null, o)) ?? false),
              (v) => {
                if (v === FAIL) throw down();
                if (v === false) return again();
              },
            );
          });
        });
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

  // Steps 1 to 4, shared by every write and delete: nothing here reaches a store.
  const caller = (at: string | undefined, conditional: boolean, deleting = false) => {
    if (denied) throw refuse("forbidden");
    if (rec.declarations.kind === "function") throw refuse("forbidden-side-effect");
    // An HTTP verb's writes are held until its status is known (H§http-commit); no setAtIf there.
    if (eff.httpVerb) {
      if (conditional) throw refuse("unsupported-consistency");
      // An invalid path, and any path of an unbound verb's own, is no object to write.
      // A delete of such a path is forbidden in every frame (Objects draft).
      if (at === undefined && !deleting) throw refuse("unsupported-feature");
    }
    // A verified delivery of a verb that does not run as its owner is anonymous and may not write here.
    if (refuseAnon(ctx, p)) throw refuse("unauthorized");
  };

  // Steps 1 to 5 of a write.
  const gate = (at: string | undefined, name: unknown, conditional = false) => {
    caller(at, conditional);
    if (at === undefined || !readable(name)) throw refuse("forbidden");
    return { at, name };
  };

  // Steps 7 to 15 for a shared name: the declaration's acl alone gates it (the bound object's policy is not
  // consulted), and `owner` in it matches no one. The write waits in the shared buffer for the commit.
  const sharedWrite = (
    g: Rule,
    name: string,
    v: Held,
    big: boolean,
    anon = false,
  ): MaybePromise<void> => {
    stop();
    if (!admitsAll(g.write, p, NOBODY)) throw end("forbidden");
    const sk = sharedKey(g);
    return after(sight(sk), (s) => {
      if (s === FAIL) throw down();
      const m = view(s, sbuf.get(sk));
      if (g.final && m.has(name)) throw end("property-final");
      if (anon) throw refuse("forbidden");
      if (big) throw refuse("object-too-large");
      if (v !== REMOVED) {
        m.set(name, v);
        if (jsonBytes(Object.fromEntries(m)) > ctx.maxBytes) {
          throw refuse("object-too-large");
        }
      }
      sbuf.set(sk, (sbuf.get(sk) ?? new Map()).set(name, v));
    });
  };

  // Step 5 for a shared name, from configuration alone: only the bound path reaches it, and never by setAtIf.
  const sharedAt = (at: string, name: string, cas: boolean) => {
    const g = ctx.props.at(`/${at}`).get(name);
    if (g?.scope !== "shared") return undefined;
    if (cas || at !== bound) throw refuse("forbidden");
    return g;
  };

  // Between steps 5 and 6, before any store read: the write must fall inside the request's write scope, which no
  // nested call can widen. A shared name is judged on the pattern it is declared on, so a root pattern is outside every
  // scope: no member names the root, and a member holding a brace is refused, so none covers `{id}` or `{id}/x`. It is the same answer for any stored state, so it is no oracle.
  const scoped = (at: string, g: Rule | undefined) => {
    if (!inScope(ctx.writeScope, g ? `/${g.pattern}` : `/${at}`)) {
      throw refuse("forbidden", SCOPE_DETAIL.outside);
    }
  };

  // Steps 1 to 6: nothing here reaches a store. `cond` is a setAtIf's `expected`, absent for the other writes.
  const write = (
    at0: string | undefined,
    name0: unknown,
    value: unknown,
    cond?: { expected: unknown },
    anon = false,
  ): MaybePromise<void> => {
    const { at, name } = gate(at0, name0, cond !== undefined);
    const g = sharedAt(at, name, !!cond);
    scoped(at, g);
    // A deleted path takes no more of its own writes; a shared name is not the object's own.
    if (!g && deletes.has(at)) {
      stop();
      throw refuse("conflict", DELETED);
    }
    // A UTF-16 length never exceeds the UTF-8 byte count, so text this long cannot fit: answer object-too-large at
    // step 13, after authority.
    const { parsed, long } = parse(value);
    const big = long || name.length > ctx.maxBytes;
    if (parsed === undefined) throw refuse("invalid-input");
    if (g) return sharedWrite(g, name, parsed, big, anon);
    let cas: { name: string; expected: Json | undefined } | undefined;
    if (cond) {
      // none arrives as undefined (jco lifts none as undefined); == null also takes null
      const e = cond.expected == null ? undefined : parse(cond.expected);
      // Over the cap it is never parsed and never matches.
      if (e && e.parsed === undefined) throw refuse("invalid-input");
      cas = { name, expected: e ? (e.long ? NEVER : (e.parsed as Json)) : undefined };
    }
    return go(at, new Map([[name, parsed]]), {
      hold: !cas && (at === bound || eff.httpVerb !== undefined),
      big,
      cas,
      anon,
    });
  };

  // A removal has no value: only the path and the name are checked, and it is held like a set in an HTTP frame and on the bound path.
  const unset = (at0: string | undefined, name0: unknown): MaybePromise<void> => {
    const { at, name } = gate(at0, name0);
    const g = sharedAt(at, name, false);
    scoped(at, g);
    if (g) return sharedWrite(g, name, REMOVED, false);
    if (deletes.has(at)) {
      stop();
      throw refuse("not-found");
    }
    return go(at, new Map([[name, REMOVED]]), {
      hold: at === bound || eff.httpVerb !== undefined,
      remove: true,
    });
  };

  // The caller's real subject written as text (ADR 0028 section 8), checked in the order of that section: withheld
  // grant, function verb, then consent, with nothing read before it. Consent is needed only for a pairwise
  // identifier, since only then does the write reveal what the verb could not read; the scope counts only on a
  // principal the core marked full-authority, so a delegated credential never gives it.
  const subjectWrite = (at0: string | undefined, name0: unknown): MaybePromise<void> => {
    if (denied) throw refuse("forbidden");
    if (rec.declarations.kind === "function") throw refuse("forbidden-side-effect");
    if (
      !ctx.identity?.disclose &&
      p.sub !== null &&
      !ownChain &&
      !(p.scopes.includes("identity:disclose") && isFullAuthority(p))
    ) {
      throw refuse("forbidden");
    }
    const anon = p.sub === null;
    return write(at0, name0, { tag: "text", val: p.sub ?? "" }, undefined, anon);
  };

  // Store writes issued and not answered with a version conflict. A write counts once its call starts, so one whose
  // answer was lost still counts; a conflict and a refusal decided before the first call do not (ADR 0032 Q4 (b)).
  let writes = 0;
  const put = (
    key: string,
    body: Parameters<NonNullable<ObjectStore["putObject"]>>[1],
    version: string | null,
    signal: Parameters<NonNullable<ObjectStore["putObject"]>>[3],
  ): MaybePromise<string | false> | undefined => {
    writes++;
    if (tree) tree.n++;
    const r = inFlight(() => ctx.store.putObject?.(key, body, version, signal));
    return r === undefined
      ? r
      : after(r, (v) => {
          if (v === false) {
            writes--;
            if (tree) tree.n--;
          }
          return v;
        });
  };

  // The DELETE decision on a fresh read: the object's delete rule, then under strict binding its anchored verbs.
  // none: nothing is stored there; at the commit also an object the caller may neither read nor delete, so the two
  // cannot be told apart.
  const deletable = (key: string, atCommit = false): MaybePromise<Access | Stored | undefined> =>
    after(readAccess(ctx, key), (acc) => {
      if (acc === FAIL) throw down();
      if (!acc) return undefined;
      const right = deleteRight(acc, p);
      if (!right) throw down();
      // A non-reader gets the answer a free path gives.
      if (!right.canDelete) {
        if (right.canRead) throw refuse("forbidden");
        if (atCommit) return undefined;
        throw refuse("not-found");
      }
      if (ctx.binding.mode !== "strict") return acc;
      if (nativeAnchored(ctx, key)) throw refuse("object-binding");
      return after(anchoredVerbs(ctx, key, true), (heads) => {
        if (!heads) throw down();
        if (heads.length > 0) throw refuse("object-binding");
        return acc;
      });
    });

  // The conditional delete of the object as decided, never one that could remove a verb. false: it moved since.
  const erase = (key: string, acc: Access | Stored): MaybePromise<boolean> => {
    // Counted as `put` counts a write.
    const send = (signal: Parameters<NonNullable<ObjectStore["deleteObject"]>>[2]) => {
      writes++;
      if (tree) tree.n++;
      const uncount = (v: boolean) => {
        if (!v) {
          writes--;
          if (tree) tree.n--;
        }
        return v;
      };
      const r = inFlight(() => ctx.store.deleteObject?.(key, acc.version, signal));
      return r === undefined ? uncount(false) : after(r, uncount);
    };
    return after(
      guard(() => ctx.dl.gate(send)),
      (v) => {
        if (v === FAIL) throw down();
        return v;
      },
    );
  };

  // Decides and deletes the object at `at`, deciding again after a lost race. `gone` answers a path holding none.
  // `claim` runs once the delete is authorized and before anything is removed.
  const destroy = (
    at: string,
    gone: () => void,
    claim?: () => void,
    atCommit = false,
    tries = 0,
  ): MaybePromise<void> => {
    const key = `/${at}`;
    return after(deletable(key, atCommit), (acc) => {
      if (!acc) return gone();
      claim?.();
      return after(erase(key, acc), (done) => {
        if (done) return;
        if (tries + 1 >= ATTEMPTS) throw refuse("conflict");
        return destroy(at, gone, claim, atCommit, tries + 1);
      });
    });
  };

  // Holds a decided delete for the commit, dropping what the frame had buffered for the object. `freed` is what the
  // delete gives back to the caller's own figure.
  const holdDelete = (at: string, stored: boolean, freed?: Growth) => {
    if (at === bound) {
      buffer.clear();
    } else {
      const sets = held.get(at);
      if (!sets && held.size >= MAX_HELD_PATHS) throw refuse("object-too-large", HELD_FULL);
      for (const [k, v] of sets ?? []) heldBytes -= entryBytes(k, v);
      held.set(at, new Map());
    }
    sizes.delete(at);
    if (freed) growth.set(at, freed);
    else growth.delete(at);
    deletes.set(at, { held: true, stored });
  };

  // Decides a held delete, and sizes the room it frees at the version decided on. `none` answers a path holding no
  // object.
  const decideHeld = (at: string, none: () => void, tries = 0): MaybePromise<void> => {
    const key = `/${at}`;
    return after(deletable(key), (acc) => {
      if (!acc) {
        none();
        return holdDelete(at, false);
      }
      // Another owner's object gives the caller no room.
      if (acc.owner !== p.sub) return holdDelete(at, true);
      if (ctx.quota.objectBytes === undefined) return holdDelete(at, true, fixedGrowth(-1, 0));
      return after(membersAt(ctx, key, acc), (m) => {
        if (m === FAIL) throw down();
        if (m === null) {
          if (tries + 1 >= ATTEMPTS) throw refuse("conflict");
          return decideHeld(at, none, tries + 1);
        }
        holdDelete(at, true, fixedGrowth(-1, -jsonBytes(m)));
      });
    });
  };

  // delete and delete-at: the steps of a write up to authority, then the object's `delete` rule.
  const del = (at: string | undefined): MaybePromise<void> => {
    caller(at, false, true);
    if (at === undefined) throw refuse("forbidden");
    scoped(at, undefined);
    stop();
    if (deletes.has(at)) throw refuse("not-found");
    const hold = at === bound || eff.httpVerb !== undefined;
    // A buffered set makes a free path hold an object, which the delete only drops.
    const none = () => {
      if (!hasSets(bufOf(at))) throw refuse("not-found");
    };
    if (hold) return decideHeld(at, none);
    // Reserved before the removal, so calls in flight together cannot pass the budget.
    let claimed = false;
    const claim = () => {
      if (claimed) return;
      const size = ENTRY_OVERHEAD + enc.encode(at).length;
      if (closedBytes + size > ctx.maxBytes) throw refuse("object-too-large", DELETES_SPENT);
      closedBytes += size;
      claimed = true;
    };
    return after(destroy(at, none, claim), () => {
      deletes.set(at, { held: false, stored: true });
    });
  };

  // A held delete of a stored object, decided again: one the DELETE would now answer not-found is a conflict. One that
  // only dropped buffered sets removes nothing.
  const commitDelete = (at: string) =>
    deletes.get(at)?.stored
      ? destroy(
          at,
          () => {
            throw refuse("conflict");
          },
          undefined,
          true,
        )
      : undefined;

  // The shared records at their first-seen versions, then the bound path's buffer and the other held paths, each decided
  // again on a fresh read; a refusal is the frame's answer.
  const commit = async (): Promise<Response | undefined> => {
    try {
      // Shared records first: a conflict leaves the bound writes uncommitted (section 8).
      for (const [key, b] of sbuf) {
        const o = firstSeen.get(key);
        const next = Object.fromEntries(view(o, b));
        if (!o && Object.keys(next).length === 0) continue;
        const v = await guard(
          () =>
            ctx.dl.gate((s) => put(key, { owner: null, members: next }, o ? o.version : null, s)) ??
            false,
        );
        if (v === FAIL) throw down();
        if (v === false) throw refuse("conflict");
      }
      if (deletes.get(bound)?.held) await commitDelete(bound);
      else if (buffer.size > 0) await go(bound, new Map(), {});
      // The other paths, each decided again on a fresh read, in the order the verb first wrote them. One that is
      // refused leaves the earlier commits in the store: no write spans two objects.
      // Past the frame's deadline the rest is not attempted.
      for (const at of held.keys()) {
        if (performance.now() >= until()) throw refuse("timeout");
        if (deletes.has(at)) await commitDelete(at);
        else await go(at, new Map(), {});
      }
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      const c: Code =
        typeof code === "string" && Object.hasOwn(SAY, code) ? (code as Code) : "unavailable";
      if (c === "quota") return quotaProblem((e as { dims: readonly Dim[] }).dims);
      // The only invalid input at commit is a held write that would now create a restricted path.
      if (c === "invalid-input") return problem(422, c, {}, { detail: NEW_PATH_DETAIL });
      // The request deadline's 504 has the one detail; a verb's own wall timeout keeps SAY's.
      if (c === "timeout" && ctx.dl.expired()) return requestTimeout();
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
        guard(() => ctx.dl.gate((o) => ctx.store.getObject(key, o))),
        (o) => {
          if (o === FAIL) throw lost();
          const d = decide(o, p);
          if (!d) throw lost(); // an unparseable policy is never readable
          if (!o || !d.canRead) return [];
          const gov = ctx.props.at(key);
          return after(represent(ctx, key, o, p, d.owner, undefined, gov), (rep) => {
            if (rep === FAIL) throw lost();
            const names = Object.keys(rep.members).filter(readable);
            const sh = sharedIn(gov);
            const add = (i: number): MaybePromise<string[]> => {
              const g = sh[i];
              if (!g) return names;
              return after(sight(sharedKey(g)), (s) => {
                if (s === FAIL) throw lost();
                if (s && Object.hasOwn(s.members, g.name)) names.push(g.name);
                return add(i + 1);
              });
            };
            return add(0);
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
          guard(() =>
            ctx.dl.gate((o) =>
              (ctx.store.children as NonNullable<typeof ctx.store.children>)(key, cursor, o),
            ),
          ),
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
        guard(() => ctx.dl.gate((o) => ctx.verbs.candidates(at, undefined, o))),
        (answer: unknown) => {
          if (answer === FAIL) throw lost();
          // Any throw below is the lost-store answer, so no host error text reaches the verb. A malformed entry may
          // hide the definition that wins, which is why it is not skipped.
          try {
            const all = checkedHeaders(answer);
            // Grouped once: bestHead over every header per name would cost names times headers.
            const byName = new Map<string, VerbHeader[]>();
            for (const h of all) {
              const g = byName.get(h.name);
              if (g) g.push(h);
              else byName.set(h.name, [h]);
            }
            const out: string[] = [];
            for (const [n, g] of byName) {
              const h = bestHead(g, at, n);
              if (h !== undefined && offeredTo(ctx, h, p)) out.push(n);
            }
            return out.sort();
          } catch {
            throw lost();
          }
        },
      );
    return after(properties(), (pr) =>
      after(children(), (ch) =>
        after(verbs(), (vs) => ({ properties: pr, children: ch, verbs: vs })),
      ),
    );
  };

  // Under `full` the functions of ADR 0013, 0014 and 0031 and the two deletes act. Under `read` all twenty-four of the
  // interface are supplied, so no call reaches the runner's stand-in: reads answer as under `full`, every other function
  // answers the same for every argument and reaches no store (ADR 0025 section 3). Under `none` nothing is supplied.
  const reads = {
    path,
    get: (name: unknown) => read(path(), name),
    getAt: (at: unknown, name: unknown) => read(pathOf(at, ctx.maxPathBytes), name),
  };
  const forbidden = () => {
    throw refuse("forbidden");
  };
  const noShape = () => ({ properties: [], children: [], verbs: [] });
  const noBytes = () => undefined;
  const noPage = () => ({ objects: [] });
  // The ancestor reads of one query call: each distinct record is read once and counts once toward the examined bound,
  // found or not (ADR 0031 section 6).
  const ancestry = (st: { n: number }): ObjectsCtx => {
    const cache = new Map<string, MaybePromise<Stored | undefined>>();
    const store = Object.create(ctx.store, {
      getObject: {
        value: (k: string, o?: { signal?: AbortSignal }) => {
          if (cache.has(k)) return cache.get(k);
          st.n++;
          const v = ctx.store.getObject(k, o);
          cache.set(k, v);
          return v;
        },
      },
    }) as ObjectStore;
    return { ...ctx, store };
  };
  // ADR 0031 sections 3 to 6. A failed scan or read is a page with no rows and the frame's 503. A refused prefix and a
  // call past the examined bound have no page to give, so they end the frame like an acl refusal (ADR 0018 section 9).
  // A withheld grant answers the empty page before any argument is judged.
  const query = (
    prefix: unknown,
    orderBy: unknown,
    descending: unknown,
    predicate: unknown,
    limit: unknown,
    cursor: unknown,
  ) => {
    const q = denied
      ? undefined
      : parseQuery([prefix, orderBy, descending, predicate, limit, cursor], ctx.maxPathBytes);
    if (q === "bad-prefix") throw end("invalid-input", QUERY_PREFIX_REFUSAL);
    if (!q) return noPage();
    const st = { n: 0 };
    const rctx = ancestry(st);
    const scan = ctx.store.scan as NonNullable<typeof ctx.store.scan>;
    const env: Env = {
      st,
      limit: ctx.queryExaminedLimit,
      maxPathBytes: ctx.maxPathBytes,
      scanDescending: ctx.store.scanDescending === true,
      scan: (from, n, descending) =>
        guard(() =>
          ctx.dl.gate((o) =>
            scan.call(
              ctx.store,
              q.prefix,
              from,
              n,
              descending ? signalOpts(ctx.dl, { descending }) : o,
            ),
          ),
        ),
      row: (key, o) => rowProps(key.slice(1), o, rctx),
      wire: (v) => wire(v) as Wire,
    };
    return after(drive(queryPage(env, q)), (out) => {
      if (out.kind === "bound") throw end("unsupported-feature", QUERY_REFUSAL);
      if (out.kind === "fail") {
        readLost = true;
        down();
        return noPage();
      }
      return out.page;
    });
  };
  const imports =
    eff.object === "full"
      ? {
          ...reads,
          set: (name: unknown, value: unknown) => write(path(), name, value),
          setAt: (at: unknown, name: unknown, value: unknown) =>
            write(pathOf(at, ctx.maxPathBytes), name, value),
          setAtIf: (at: unknown, name: unknown, value: unknown, expected: unknown) =>
            write(pathOf(at, ctx.maxPathBytes), name, value, { expected }),
          remove: (name: unknown) => unset(path(), name),
          removeAt: (at: unknown, name: unknown) => unset(pathOf(at, ctx.maxPathBytes), name),
          delete: () => del(path()),
          deleteAt: (at: unknown) => del(pathOf(at, ctx.maxPathBytes)),
          shape: () => shapeOf(path()),
          shapeAt: (at: unknown) => shapeOf(denied ? undefined : pathOf(at, ctx.maxPathBytes)),
          // Supplied only while identity is configured; otherwise the runner's stand-in answers unsupported-feature.
          ...(ctx.identity
            ? {
                setSubject: (name: unknown) => subjectWrite(path(), name),
                setSubjectAt: (at: unknown, name: unknown) =>
                  subjectWrite(pathOf(at, ctx.maxPathBytes), name),
              }
            : {}),
          // Binary values are not served (ADR 0031 section 1), so the answer is none whatever the call or grant.
          getBytes: noBytes,
          getBytesAt: noBytes,
          ...(ctx.grants.query ? { query } : {}),
        }
      : {
          ...reads,
          set: forbidden,
          setAt: forbidden,
          setAtIf: forbidden,
          updateAt: forbidden,
          updateAtIf: forbidden,
          setSubject: forbidden,
          setSubjectAt: forbidden,
          remove: forbidden,
          removeAt: forbidden,
          setBytes: forbidden,
          setBytesAt: forbidden,
          removeBytes: forbidden,
          removeBytesAt: forbidden,
          delete: forbidden,
          deleteAt: forbidden,
          shape: noShape,
          shapeAt: noShape,
          getBytes: noBytes,
          getBytesAt: noBytes,
          query: ctx.grants.query ? query : noPage,
          // Not offered under either tier; it has no result to carry a refusal, so it answers no rows.
          querySelect: noPage,
        };
  // The frame's answer once a read failed or a refusal ended the frame, whatever the verb did after (checked before
  // any other outcome).
  const lostAnswer = () =>
    readLost
      ? ctx.dl.expired()
        ? requestTimeout()
        : problem(503, "unavailable", {}, { detail: SAY.unavailable[1] })
      : ended
        ? problem(SAY[ended.code][0], ended.code, {}, { detail: ended.message })
        : undefined;
  return {
    imports,
    commit,
    // Whether a write this frame issued may have landed: true once one was started and not answered as a conflict.
    mayHaveLanded: () => writes > 0,
    lostAnswer,
    stop,
    pending: () =>
      buffer.size > 0 || held.size > 0 || sbuf.size > 0 || deletes.get(bound)?.held === true,
  };
}
