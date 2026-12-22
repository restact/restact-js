// Imports a host has wrapped in a Proxy. The pool, the workerd and the external drivers judge a member by the target's
// property descriptor and use what the `get` trap returns, so each shape here is one way a guard must hold.
// `trail` records what ran; `self` is the `this` of the last call of a guarded function.

export type Level = "interface object" | "imports";
export const LEVELS: Level[] = ["interface object", "imports"];

type Fn = (...args: unknown[]) => unknown;
type Trap = (key: string) => unknown;

// A Proxy over `target` whose `get` answers `key` through `trap`.
const trapping = (target: object, key: string, trap: Trap): object =>
  new Proxy(target, {
    get: (t, k, r) => (k === key ? trap(key) : Reflect.get(t, k, r)),
  });

export function proxied(level: Level, iface: string, fn: string) {
  const trail: string[] = [];
  const seen: { self?: unknown; object?: unknown } = {};
  const raw: Fn = () => {
    trail.push("raw");
    return "v";
  };
  const guard = function (this: unknown, ...args: unknown[]) {
    trail.push("guard");
    seen.self = this;
    return raw(...args);
  };
  const key = level === "imports" ? iface : fn;
  const read = (answer: () => unknown) => () => {
    trail.push(`read ${key}`);
    return answer();
  };
  // The Proxy stands at `level`; `member` is what its trap hands out in place of the target's own.
  const wrap = (target: object, trap: Trap) => {
    const p = trapping(target, key, trap);
    if (level === "imports") return p;
    seen.object = p;
    return { [iface]: p };
  };
  const owning = () =>
    level === "imports" ? { [iface]: { [fn]: raw } } : ({ [fn]: raw } as object);
  const handed = () => {
    if (level !== "imports") return guard;
    seen.object = { [fn]: guard };
    return seen.object;
  };
  return {
    trail,
    seen,
    // The target owns the raw function and the trap hands out a guarded one.
    guarding: () => wrap(owning(), read(handed)),
    // Nothing on the target: the member exists only in the trap.
    trapOnly: () =>
      wrap(
        {},
        read(() => (level === "imports" ? { [fn]: raw } : raw)),
      ),
    // The guard refuses by handing out nothing.
    denying: () =>
      wrap(
        owning(),
        read(() => undefined),
      ),
    throwing: () =>
      wrap(
        owning(),
        read(() => {
          throw new Error("guard says no");
        }),
      ),
    // The guarded run: one read of the member, then the raw function only through the guard.
    guarded: [`read ${key}`, "guard", "raw"],
    read: [`read ${key}`],
  };
}
