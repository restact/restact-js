// A copy with the given object's own members and no prototype, for a reader that asks for members left out.
export const ownMembers = <T extends object>(o: T): T => Object.assign(Object.create(null) as T, o);

// The environment of a process this package starts, from its own members only. No prototype: Node copies inherited names
// into a child's environment too.
export function childEnv(
  ...vars: readonly Readonly<Record<string, string | undefined>>[]
): NodeJS.ProcessEnv {
  return Object.assign(Object.create(null) as NodeJS.ProcessEnv, ...vars);
}
