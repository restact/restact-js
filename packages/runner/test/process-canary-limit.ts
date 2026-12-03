// The memory limit a B2 test gives its canary. V8 12.5 and later (Node 24) reserves a larger code range at start and
// cannot start under 384 MiB of data limit (issue #424); earlier V8 starts under it. Both values are inside ADR 0024's
// range of 384 to 2176 MiB. No canary grows: it idles at about 60 MiB whatever the limit.
const MIB = 1024 * 1024;

export function v8AtLeast(major: number, minor: number): boolean {
  const [ma = 0, mi = 0] = process.versions.v8.split(".").map(Number);
  return ma > major || (ma === major && mi >= minor);
}

export const CANARY_DATA_MIB = v8AtLeast(12, 5) ? 1024 : 384;
export const CANARY_DATA = CANARY_DATA_MIB * MIB;
// The limit at which a canary does not start on V8 12.5 and later.
export const REFUSED_DATA = 384 * MIB;
