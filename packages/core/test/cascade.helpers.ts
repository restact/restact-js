// Shared pieces for the strict-binding suites on the coupled delete, the ancestor guard and store failures
// (ADR 0027 sections 7 to 10).
import type { Access, ObjectStore, VerbHeader, VerbRecord, VerbStore } from "../src/index.ts";
import type { Rig } from "./dataPlane.helpers.ts";

// The optional store members of ADR 0027 sections 6 to 8, declared here until src/types.ts carries them.
type Opts = { signal?: AbortSignal };
type Maybe<T> = T | Promise<T>;
export type BoundVerbs = VerbStore & {
  readonly anchors?: ObjectStore;
  putBound?(
    rec: Omit<VerbRecord, "version">,
    ifVersion: string | null,
    anchor: { path: string; version: string },
    opts?: Opts,
  ): Maybe<string | false>;
  anchored?(
    path: string,
    cursor?: string,
    opts?: Opts,
  ): Maybe<{ items: VerbHeader[]; next?: string }>;
};
export type GuardObjects = ObjectStore & {
  foreignBelow?(
    path: string,
    owner: string,
    limit: number,
    opts?: Opts,
  ): Maybe<"none" | "found" | "bound">;
};

// A store with some members replaced. Each replacement gets the real store first (so it can call through), then
// the call's own arguments. `undefined` removes a member. The sync marker is hidden: a replacement may answer with
// a promise, and a store that answers with promises is not sync.
export function over<T extends object>(
  inner: T,
  members: Record<string, ((real: T, ...a: never[]) => unknown) | undefined>,
): T {
  return new Proxy(inner, {
    get(t, k, rcv) {
      if (k === "sync") return undefined;
      if (typeof k === "string" && k in members) {
        const f = members[k];
        return f === undefined
          ? undefined
          : (...a: unknown[]) => (f as (...x: unknown[]) => unknown)(t, ...a);
      }
      return Reflect.get(t, k, rcv);
    },
  });
}

// The three ways a store call can fail, and the answers it can give that no store may give.
export const FAILS = {
  throws: (): never => {
    throw new Error("store down");
  },
  rejects: () => Promise.reject(new Error("store down")),
} as const;

export const policyOpen = { read: ["public"], write: ["owner"], delete: ["public"] };
// A caller who matches the delete rule but not the read rule.
export const policyBlind = { read: ["owner"], write: ["owner"], delete: ["public"] };

export const enc = new TextEncoder();

// "pattern:name" of every stored verb, sorted, so a test compares whole sets.
export async function verbIds(r: Rig): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await r.innerVerbs.list(undefined, cursor);
    for (const h of page.items) out.push(`${h.pattern}:${h.name}`);
    cursor = page.next;
  } while (cursor);
  return out.sort();
}

export const objectExists = async (r: Rig, path: string) =>
  (await r.inner.getObject(path)) !== undefined;

// A verb landing at the store the way a concurrent deploy does: bound to the anchor at the version it has now.
export async function lateDeploy(r: Rig, anchor: string, name: string) {
  const acc = (await r.inner.getAccess?.(anchor)) as Access;
  const v = await (r.innerVerbs as BoundVerbs).putBound?.(
    {
      pattern: anchor.slice(1),
      name,
      declarations: { kind: "action" },
      owner: "alice",
      lang: "text/javascript",
      code: enc.encode("export default () => 1"),
    },
    null,
    { path: anchor, version: acc.version },
  );
  return v;
}
