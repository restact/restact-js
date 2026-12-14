// The fixed request plan of the hosted run (decisions section 3): one request per check, then the composition routes, then the
// core route. Nothing here comes from a request. No cloudflare: and no node: import.

export const COMPOSE_NAMES = ["depth8", "two", "parent-lost", "depth8-busy"] as const;
export const CORE_NAMES = ["depth8"] as const;
export const PROBE_NAMES = ["g5", "m3", "m4", "burst"] as const;

export function suiteSteps(checkIds: readonly string[]): { method: "POST"; path: string }[] {
  const post = (path: string) => ({ method: "POST" as const, path });
  return [
    ...checkIds.map((id) => post("/w8/check/" + id)),
    ...COMPOSE_NAMES.map((n) => post("/w8/compose/" + n)),
    ...CORE_NAMES.map((n) => post("/w8/core/" + n)),
  ];
}
