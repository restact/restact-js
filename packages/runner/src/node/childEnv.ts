// The environment of a process this package starts, from its own members only. No prototype: Node copies inherited names
// into a child's environment too.
export function childEnv(
  ...vars: readonly Readonly<Record<string, string | undefined>>[]
): NodeJS.ProcessEnv {
  return Object.assign(Object.create(null) as NodeJS.ProcessEnv, ...vars);
}
