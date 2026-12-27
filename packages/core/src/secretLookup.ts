// How a webhook comes by its key (ADR 0030, amendment of 2026-12-27): a name, a principal and a use in, a value or a refusal out. The
// two forms of the `secrets` option answer the same call, so no caller knows which one it has.

import type { Deadline } from "./deadline.ts";
import { frozenCopy } from "./native.ts";
import { decide, FAIL, guard } from "./objects.ts";
import { isSecretName } from "./path.ts";
import { KEY_ROOT, type Secrets } from "./secrets.ts";
import type { Json, MaybePromise, ObjectStore, SecretLookup, SecretResolver } from "./types.ts";

export type Found = {
  // How many routes the stored record lists. 1 for a host's answer, which says nothing of other routes.
  listed: number;
  // Names this value for a cache. Absent for a host's answer, which is never kept: the next use asks again.
  version?: string;
  // May throw, and the text may quote the key, so the caller drops it. The built-in form reads the backend each time.
  value(dl: Deadline): MaybePromise<unknown>;
};
export type Refused = "denied" | "not-bound" | "no-version" | "failed";
export type Looked = Found | { refused: Refused };
export type Lookup = {
  find(q: SecretLookup, dl: Deadline): Promise<Looked>;
  // Whether a deploy may name this secret at all, decided from the request alone.
  names(name: string): boolean;
};

// The name inside a stored or sent reference: one leading slash means nothing.
export const nameOf = (reference: string) => reference.replace(/^\//, "");

// The built-in form: `read` in the secret's own policy, then its `verifiers` list, then the value of the version the
// record names. A record that names none never resolves, whatever the backend holds.
export const storedLookup = (
  store: ObjectStore,
  secrets: Secrets,
  maxPathBytes: number,
): Lookup => ({
  names: (name) => isSecretName(name, maxPathBytes),
  async find({ name, principal, use }, dl) {
    // A record another server wrote can hold a name no deploy here accepts.
    if (!isSecretName(name, maxPathBytes)) return { refused: "not-bound" };
    const got = await guard(() => dl.gate((o) => store.getObject(`${KEY_ROOT}${name}`, o)));
    if (got === FAIL) return { refused: "failed" };
    // An absent secret and an unreadable one answer alike.
    if (!got) return { refused: "denied" };
    const d = decide(got, principal);
    if (!d) return { refused: "failed" };
    if (!d.canRead) return { refused: "denied" };
    const listed = verifiersOf(got.members.verifiers, use.route, use.owner);
    if (listed === undefined) return { refused: "not-bound" };
    const version = got.members.version;
    // The value of a secret whose DELETE has begun is not used, whether or not it is still there.
    if (typeof version !== "string" || got.members.deleting === true) {
      return { refused: "no-version" };
    }
    return {
      listed,
      version,
      value: (by) => by.gate((o) => secrets.backend.resolve({ path: `/${name}`, version }, o)),
    };
  },
});

// The host's form. Its answer is read once, inside the catch: a getter that throws is a failure like any other.
export const hostLookup = (resolve: SecretResolver, maxPathBytes: number): Lookup => {
  const names = (name: string) => isSecretName(name, maxPathBytes);
  return {
    names,
    async find({ name, principal, use }, dl) {
      // A record another server wrote can hold a name no deploy here accepts.
      if (!names(name)) return { refused: "not-bound" };
      try {
        const q = { name, principal: frozenCopy(principal), use: { ...use } };
        const { refuse, value } = await dl.gate((o) => resolve(q, o));
        // Any other refusal gives no reason this server knows, so it reads as "denied".
        if (refuse !== undefined) return { refused: refuse === "not-bound" ? refuse : "denied" };
        if (typeof value !== "string") return { refused: "failed" };
        return { listed: 1, value: () => value };
      } catch {
        // The host's text is dropped: it may quote the key.
        return { refused: "failed" };
      }
    },
  };
};

// The routes a `verifiers` member lists for this owner, or undefined when it does not list this route.
function verifiersOf(member: Json | undefined, route: string, owner: string): number | undefined {
  if (!Array.isArray(member)) return undefined;
  const mine = (member as unknown[]).filter((e): e is { route: string; owner: string } => {
    const o = e as Record<string, unknown> | null;
    return (
      typeof o === "object" &&
      o !== null &&
      typeof o.route === "string" &&
      typeof o.owner === "string"
    );
  });
  return mine.some((e) => e.route === route && e.owner === owner)
    ? new Set(mine.map((e) => e.route)).size
    : undefined;
}
