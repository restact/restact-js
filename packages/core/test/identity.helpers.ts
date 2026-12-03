// Shared fixtures for the caller-identity tests (ADR 0028): the draft's key and test values, an independent
// derivation to compare against, and a runner that reports what the `identity` import hands a frame.
import { createHmac } from "node:crypto";
import type { Principal } from "../src/index.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { outOk, type StubCall, stubRunner } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

// The appendix key: the 32 octets 00 to 1f.
export const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);

// stackumi/restact, appendix-pairwise. `owner: null` is the anonymous identity; the last owner is U+00E9.
export const VECTORS: { owner: string | null; caller: string; input: string; result: string }[] = [
  {
    owner: "alice",
    caller: "bob",
    input: "0100000005616c696365626f62",
    result: "mN5gVFaiHAz05FHnLW0oCRxgV1d1tFrTibRU-qTTVSo",
  },
  {
    owner: null,
    caller: "bob",
    input: "0000000000626f62",
    result: "wDoOvxNbfo7EtGppVy8m3acZp33uwI7AowxkEgcEwAI",
  },
  {
    owner: "alic",
    caller: "ebob",
    input: "0100000004616c696365626f62",
    result: "pTiGXPodnrjVEPH8hzB_7DNWIMS58_L9CGCR4vl0bDY",
  },
  {
    owner: "é",
    caller: "bob",
    input: "0100000002c3a9626f62",
    result: "stg_dLgmRKdFb9ALJOAynB8y5YKlpLChAfmCPXXvTV8",
  },
];

// The draft's construction written out with node:crypto, so a test needs no value from the code under test.
export function expectedPairwise(owner: string | null, sub: string, key: Uint8Array = KEY): string {
  const o = owner === null ? Buffer.alloc(0) : Buffer.from(owner, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(o.length);
  const msg = Buffer.concat([
    Buffer.from([owner === null ? 0 : 1]),
    len,
    o,
    Buffer.from(sub, "utf8"),
  ]);
  return createHmac("sha256", key).update(msg).digest("base64url");
}

export const PAIRWISE_RE = /^[A-Za-z0-9_-]{1,64}$/;

// What one frame's `identity` import answered.
export type Seen = {
  absent?: true;
  subject: string | null;
  kind: string | null;
  anonymous: boolean;
  roles: string[];
  scopes: string[];
  groups: string[];
  claims: Record<string, string | null>;
  // Every answer was a plain value: the in-process runner cannot await.
  sync: boolean;
  // roles() hands out an array the verb may change without changing the next call's answer.
  fresh: boolean;
  // The two separately tokened methods are not supplied (ADR 0028 section 4).
  noInvokerNoActor: boolean;
  // A frame of a composed tree carries its child's report under `child`.
  child?: Seen;
};

const CLAIM_NAMES = [
  "tenant",
  "email",
  "sub",
  "act",
  "department",
  "__proto__",
  "constructor",
  "toString",
];
type Idn = Record<string, ((...a: unknown[]) => unknown) | undefined>;
const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);

export function readView(c: StubCall): Seen {
  const id = (c.opts.imports as { identity?: Idn } | undefined)?.identity;
  if (!id) return { absent: true } as Seen;
  const answers: unknown[] = [];
  const take = (n: string, ...a: unknown[]) => {
    const f = id[n] as (...x: unknown[]) => unknown;
    const v = f.apply(id, a);
    answers.push(v);
    return v;
  };
  const r1 = take("roles") as string[];
  r1.push("tampered");
  const r2 = take("roles") as string[];
  const claims: Record<string, string | null> = {};
  // defineProperty, since assigning claims["__proto__"] would set the prototype and drop the entry from the JSON.
  for (const n of CLAIM_NAMES) {
    const value = (take("claim", n) as string | undefined) ?? null;
    Object.defineProperty(claims, n, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  claims["<non-string>"] = (take("claim", 5) as string | undefined) ?? null;
  const subject = (take("subject") as string | undefined) ?? null;
  return {
    subject,
    kind: (take("subjectKind") as string | undefined) ?? null,
    anonymous: take("isAnonymous") as boolean,
    roles: r2,
    scopes: take("scopes") as string[],
    groups: take("groups") as string[],
    claims,
    sync: answers.every((a) => typeof (a as { then?: unknown } | null)?.then !== "function"),
    fresh: r1 !== r2 && !r2.includes("tampered"),
    noInvokerNoActor: !("invoker" in id) && !("actor" in id),
  };
}

// A runner whose frames report their identity view as JSON. A frame whose source is "root" also composes
// "bob/c:v" and nests that report; one whose source is "mid" composes "alice/d:v", so a tree can return to the
// first owner.
export function identityRunner() {
  const s = stubRunner(async (c) => {
    const view = readView(c);
    const compose = (
      c.opts.imports as { compose?: { invoke?: (...a: unknown[]) => unknown } } | undefined
    )?.compose;
    const next = c.source === "root" ? "bob/c:v" : c.source === "mid" ? "alice/d:v" : null;
    if (next !== null && compose?.invoke) {
      const out = await compose.invoke.call(compose, next, new Uint8Array(), { remainingMs: 5000 });
      view.child = JSON.parse(dec(out)) as Seen;
    }
    return outOk(JSON.stringify(view));
  });
  return Object.assign(s, { preempts: true, heapCap: true, asyncImports: true });
}

export const identityRig = (identity: unknown, over: Parameters<typeof rig>[0] = {}) => {
  const runner = identityRunner();
  return Object.assign(rig({ runner, identity, ...over }), { runner });
};
export type IdRig = ReturnType<typeof identityRig>;

export const principal = (
  sub: string | null,
  extra: Partial<Omit<Principal, "sub">> = {},
): Principal => ({ sub, roles: [], groups: [], scopes: [], claims: new Map(), ...extra });

// A stored verb with the owner the test names, executable by anyone; the owner is the verb record's, so a test
// need not deploy as that owner.
export const store = (r: Rig, route: string, owner: string | null, src = "x") =>
  putRaw(r, route, { owner, policy: { execute: ["public"] }, src });

type As = NonNullable<Parameters<Rig["call"]>[2]>["as"];
// One frame's report over HTTP, as the named caller (null: anonymous). A frame that was handed no identity import
// fails here with a plain message, unless the test is about exactly that.
const reported = (s: Seen, absentOk: boolean): Seen => {
  if (s.absent && !absentOk) throw new Error("the frame was handed no identity import");
  return s;
};
export async function viaHttp(r: Rig, route: string, as: As, absentOk = false): Promise<Seen> {
  const res = await r.call("POST", `/${route}`, { as, body: "x" });
  const t = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${t}`);
  return reported(JSON.parse(t) as Seen, absentOk);
}
// The same frame through core.invoke, with the principal the host chose.
export async function viaInvoke(
  r: Rig,
  route: string,
  p: Principal,
  absentOk = false,
): Promise<Seen> {
  const out = await r.core.invoke(route, new TextEncoder().encode("x"), { principal: p });
  if (!out.ok) throw new Error(`invoke: ${JSON.stringify(out)}`);
  return reported(JSON.parse(dec(out.output)) as Seen, absentOk);
}
