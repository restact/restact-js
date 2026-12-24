import type { Expected } from "./expected.ts";

// The entries of expected.ts under #761 describe one release of the suite, so they go when the pin moves off it, and
// before any release of the packages (ADR 0008).
export const PIN = "v0.1.0-rc.1";

export type Pkg = { name: string; version?: string; private?: boolean };

// One problem for each reason the entries may no longer stand; empty while they may.
export const pinGuard = (
  entries: readonly Expected[],
  tag: string,
  packages: readonly Pkg[],
): string[] => {
  const ids = entries.filter((e) => e.issue === "#761").map((e) => e.id);
  if (ids.length === 0) return [];
  const why: string[] = [];
  if (tag !== PIN) why.push(`RESTACT_CONFORMANCE_TAG is ${tag}, no longer ${PIN}`);
  for (const p of packages) {
    if (p.version !== "0.0.0") why.push(`${p.name} is at ${p.version}, no longer 0.0.0`);
    if (p.private !== true) why.push(`${p.name} is not private`);
  }
  return why.map(
    (w) =>
      `${w}, and expected.ts still lists ${ids.join(", ")} under #761: move the pin (#761) and remove the entries`,
  );
};
