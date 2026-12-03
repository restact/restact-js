// Shared fixtures for the setSubject and setSubjectAt tests (ADR 0028 section 8). A stub runner whose verbs are JSON
// programs over the `object` import, on a real core with identity configured, as object.helpers.ts sets up for ADR 0013.
import type { Principal } from "../src/index.ts";
import { KEY } from "./identity.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { type Fn, type Obj, type ORig, objectRig, refusal, run } from "./object.helpers.ts";

export const PAIR = { pairwiseKey: KEY };
export const DISCLOSE = { discloseRealIdentity: true };
export const OPEN = { read: ["public"], write: ["public"] };

type Over = Parameters<typeof objectRig>[0];
// objectRig's option type predates the identity option; the rig underneath takes it.
export const sRig = (identity: unknown, o: Over = {}): ORig =>
  objectRig({ ...o, ...(identity === undefined ? {} : { identity }) } as Over);

// One step of a verb's program. A refusal is caught and recorded, so a test reads every code the verb saw.
export type Step =
  | ["setSubject", unknown]
  | ["setSubjectAt", unknown, unknown]
  | ["set", string, string]
  | ["setAt", string, string, string]
  | ["call", string]
  | ["fail", string];
export const prog = (...s: Step[]) => JSON.stringify(s);

// `reads[i]` counts the store calls step i made, so a test can say "no store was read before the refusal".
export type Trace = { codes: string[]; reads: number[]; child?: Trace };

// Runs the program in a frame's source.
export function player(r: ORig): Fn {
  return async (o: Obj, c) => {
    const steps = JSON.parse(c.source) as Step[];
    const t: Trace = { codes: [], reads: [] };
    for (const s of steps) {
      const before = r.spy.calls.length;
      if (s[0] === "call") {
        const compose = (
          c.opts.imports as { compose?: { invoke?: (...a: unknown[]) => unknown } } | undefined
        )?.compose;
        const out = (await compose?.invoke?.call(compose, s[1], new Uint8Array(), {
          remainingMs: 5000,
        })) as Uint8Array;
        t.child = JSON.parse(new TextDecoder().decode(out)) as Trace;
        continue;
      }
      if (s[0] === "fail") return { fail: { code: s[1], message: "m", minted: false } };
      const code = (
        await refusal(() => {
          if (s[0] === "setSubject") return o.setSubject?.(s[1]);
          if (s[0] === "setSubjectAt") return o.setSubjectAt?.(s[1], s[2]);
          if (s[0] === "set") return o.set?.(s[1], { tag: "text", val: s[2] });
          return o.setAt?.(s[1], s[2], { tag: "text", val: s[3] });
        })
      ).code;
      t.codes.push(code);
      t.reads.push(r.spy.calls.length - before);
    }
    return t;
  };
}

export const rigWith = (identity: unknown, o: Over = {}) => {
  const r = sRig(identity, o);
  r.use(player(r));
  return r;
};

// A stored verb of this owner, executable by anyone. `kind` and `grants` go through the record, so a test can store
// one the deploy route would not make.
export const verbOf = (
  r: ORig,
  route: string,
  owner: string | null,
  steps: Step[],
  declarations: Record<string, unknown> = { kind: "action" },
) =>
  putRaw(r, route, {
    owner,
    policy: { execute: ["public"] },
    src: prog(...steps),
    declarations: {
      ...declarations,
      // Composition needs the edge declared (ADR 0010).
      callGraph: steps.flatMap((s) => (s[0] === "call" ? [{ verb: s[1], kind: "action" }] : [])),
    },
  });

// The caller as the rig's header carries it: a sub, scopes and, for a delegated credential, an `act` claim.
export const as = (sub: string, o: { scopes?: string[]; act?: true } = {}) =>
  JSON.stringify({ sub, scopes: o.scopes ?? [], claims: o.act ? { act: "svc" } : {} });

export const callAs = async (r: ORig, route: string, who: string | null, method = "POST") =>
  run(r, route, who, method);

export const members = async (r: ORig, path = "/a/b") => (await r.inner.getObject(path))?.members;
export const puts = (r: ORig) => r.spy.calls.filter((c) => c === "putObject").length;

export const principalOf = (sub: string | null, o: Partial<Principal> = {}): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
  ...o,
});
