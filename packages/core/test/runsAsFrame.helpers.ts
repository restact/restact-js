// Shared rig for the runs-as-owner frame tests (ADR 0038 sections 5 to 11): an object rig with the option and identity
// on, and a verb that is a JSON program over the object, identity and compose imports, so each frame reports what it
// saw and what its writes were refused with.

import type { VerbStore } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import type { StubCall } from "./helpers.ts";
import { KEY, readView, type Seen } from "./identity.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { type Fn, type Obj, objectRig, refusal } from "./object.helpers.ts";

export { seed };
export const PAIR = { pairwiseKey: KEY };
export const CANNOT = "this verb cannot run as its owner now";
export const OWNER_WRITE = { read: ["public"], write: ["owner"] };
export const OPEN = { read: ["public"], write: ["public"] };

// One step of a verb's program. A refusal is caught and its code recorded, so a test reads what each step was told.
export type Step =
  | ["set", string, string]
  | ["setAt", string, string, string]
  | ["setSubject", string]
  | ["setSubjectAt", string, string]
  | ["id"]
  | ["get", string]
  | ["getAt", string, string]
  | ["call", string];
export type Trace = { codes: string[]; view?: Seen; child?: Trace; got?: unknown[] };

const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);
type Compose = { invoke?: (...a: unknown[]) => unknown };

export function player(): Fn {
  return async (o: Obj, c) => {
    const steps = JSON.parse(c.source) as Step[];
    const t: Trace = { codes: [] };
    for (const s of steps) {
      if (s[0] === "id") {
        t.view = readView(c);
        continue;
      }
      if (s[0] === "get" || s[0] === "getAt") {
        // What a read returned, so a test tells a refused read (none) from the value.
        let v: unknown = null;
        const res = await refusal(async () => {
          v = s[0] === "get" ? await o.get?.(s[1]) : await o.getAt?.(s[1], s[2] as string);
        });
        t.codes.push(res.code);
        t.got = [...(t.got ?? []), v ?? null];
        continue;
      }
      if (s[0] === "call") {
        const compose = (c.opts.imports as { compose?: Compose } | undefined)?.compose;
        const res = await refusal(async () => {
          const out = await compose?.invoke?.call(compose, s[1], new Uint8Array(), {
            remainingMs: 5000,
          });
          t.child = JSON.parse(dec(out)) as Trace;
        });
        t.codes.push(res.code);
        continue;
      }
      const res = await refusal(() => {
        if (s[0] === "set") return o.set?.(s[1], { tag: "text", val: s[2] });
        if (s[0] === "setAt") return o.setAt?.(s[1], s[2], { tag: "text", val: s[3] });
        if (s[0] === "setSubject") return o.setSubject?.(s[1]);
        return o.setSubjectAt?.(s[1], s[2]);
      });
      t.codes.push(res.code);
    }
    return t;
  };
}

type Over = Parameters<typeof objectRig>[0];
// runsAsOwner and identity are past objectRig's option type; the rig underneath takes them.
// `calls` is one entry per run of a verb: objectRig does not expose its runner, and the rig's own `stub` is not it.
export const fRig = (over: Record<string, unknown> = {}, o: Over = {}) => {
  const r = objectRig({
    runsAsOwner: true,
    identity: PAIR,
    ...over,
    ...o,
  } as Over);
  const calls: StubCall[] = [];
  const play = player();
  r.use((obj, c) => {
    calls.push(c);
    return play(obj, c);
  });
  return Object.assign(r, { calls });
};
export type FRig = ReturnType<typeof fRig>;

// A verb store whose `get` hands back a declarations object with a getter that throws on `member`, as a record this
// core did not write (the memory store clones on put, so the getter cannot be planted there). `hits` counts the reads.
export function throwingMember(member: string) {
  const st = { hits: 0 };
  const wrap = (v: VerbStore): VerbStore => ({
    ...v,
    get: async (p, n) => {
      const rec = await v.get(p, n);
      if (!rec) return rec;
      const d = Object.defineProperty({ ...(rec.declarations as object) }, member, {
        enumerable: true,
        get() {
          st.hits++;
          throw new Error("store read failed");
        },
      });
      return { ...rec, declarations: d };
    },
  });
  return { st, wrap };
}

export type VOpts = {
  owner?: string | null;
  // The opt-in as this core writes it: runsAs "owner" and runsAsBy the owner, and codeBy the owner (a code write this
  // core allows on an opted-in verb is the owner's, ADR 0038 section 3).
  runs?: boolean;
  // Overrides the record's codeBy; null leaves it absent, as a host without the feature leaves it.
  codeBy?: string | null;
  execute?: string[];
  // Merged last, so a test stores the record the deploy route would not make.
  decl?: Record<string, unknown>;
  // The record's codeFullAuthority. Left out, a record with a codeBy carries true, as this core writes it for a
  // full-authority writer; pass undefined to store a record with codeBy and no mark.
  fullAuthority?: unknown;
  // The record's callOwners: edge key to the owner the deploy found there. Typed unknown so a test stores a malformed one.
  pins?: unknown;
};
const hasCodeBy = (o: VOpts, owner: string | null) =>
  o.codeBy === undefined ? o.runs === true && owner !== null : o.codeBy !== null;
export const verbAt = (r: FRig, route: string, steps: Step[], o: VOpts = {}) => {
  const owner = o.owner === undefined ? "alice" : o.owner;
  return putRaw(r, route, {
    owner,
    ...(o.codeBy === undefined
      ? o.runs
        ? { codeBy: owner ?? undefined }
        : {}
      : o.codeBy === null
        ? {}
        : { codeBy: o.codeBy }),
    ...("fullAuthority" in o
      ? { codeFullAuthority: o.fullAuthority }
      : hasCodeBy(o, owner)
        ? { codeFullAuthority: true }
        : {}),
    ...("pins" in o ? { callOwners: o.pins } : {}),
    policy: { execute: o.execute ?? ["public"] },
    src: JSON.stringify(steps),
    // Descriptors are copied, not spread, so a getter a test planted in `decl` is not read here.
    declarations: Object.defineProperties(
      {},
      {
        ...Object.getOwnPropertyDescriptors({
          kind: "action",
          ...(o.runs ? { runsAs: "owner", runsAsBy: owner } : {}),
          // Composition needs the edge declared (ADR 0010).
          callGraph: steps.flatMap((s) =>
            s[0] === "call" ? [{ verb: s[1], kind: "action" }] : [],
          ),
        }),
        ...Object.getOwnPropertyDescriptors(o.decl ?? {}),
      },
    ),
  });
};

// A caller as the rig's header carries it.
export const as = (
  sub: string,
  o: {
    roles?: string[];
    scopes?: string[];
    groups?: string[];
    claims?: Record<string, string>;
  } = {},
) => JSON.stringify({ sub, ...o });

export const members = async (r: FRig, p = "/a/b") =>
  (await r.inner.getObject(p))?.members as Record<string, unknown> | undefined;
export const trace = (out: unknown) => out as Trace;
