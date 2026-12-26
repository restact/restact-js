// The privilege floor under an operator's launcher with `uncontained` (ADR 0024 sections 4 and 6, ruling 16): a child
// holds nothing the host lacks. Pure: no node: import.
import type { IdRange, Status } from "./procfs.ts";
import type { Refusal } from "./refusals.ts";

// Every field as the host reads it from its own /proc, so uids are those of the host's user namespace.
export type Privileges = Readonly<{
  uids: readonly number[];
  capPrm: bigint;
  noNewPrivs: 0 | 1;
  uidMap: readonly IdRange[] | undefined; // undefined: a map that does not parse
}>;

// Every member is always an own one, so no read of it reaches Object.prototype.
export const privilegesOf = (s: Status, uidMap: readonly IdRange[] | undefined): Privileges => ({
  uids: s.uid,
  capPrm: s.capPrm,
  noNewPrivs: s.noNewPrivs,
  uidMap,
});

const sameMap = (a: readonly IdRange[], b: readonly IdRange[]): boolean =>
  a.length === b.length &&
  a.every(
    (r, n) => r.inside === b[n]?.inside && r.outside === b[n]?.outside && r.count === b[n]?.count,
  );

// The capability bits carry no namespace, so the child's uid_map decides. They count where it equals the host's, where
// it maps the host's uid 0, and where either does not parse. A map cannot show a namespace above the host's:
// judgeFloorChild asks the kernel.
function capsCount(child: Privileges["uidMap"], host: Privileges["uidMap"]): boolean {
  if (child === undefined) return true;
  if (host !== undefined && sameMap(child, host)) return true;
  return child.some((r) => r.outside === 0);
}

const hex = (caps: bigint): string => caps.toString(16).padStart(16, "0");

export function judgeFloor(child: Privileges, host: Privileges): Refusal | undefined {
  const refused = (check: string, got: string, has: string): Refusal => ({
    code: "launcher-floor",
    values: { check, got, host: has },
  });
  if (child.uids.includes(0) && !host.uids.includes(0)) {
    return refused("uid", child.uids.join(","), host.uids.join(","));
  }
  if (child.noNewPrivs === 0 && host.noNewPrivs === 1) return refused("no-new-privs", "0", "1");
  if ((child.capPrm & ~host.capPrm) !== 0n && capsCount(child.uidMap, host.uidMap)) {
    return refused("cap-prm", hex(child.capPrm), hex(host.capPrm));
  }
  return undefined;
}
