// The memory limit a B2 test gives its canary: 896 MiB, the least memoryLimitBytes of ADR 0024's range (896 to
// 2688 MiB), on every Node version. No canary grows: it stays at about 95 MiB resident whatever the limit.
const MIB = 1024 * 1024;

export function v8AtLeast(major: number, minor: number): boolean {
  const [ma = 0, mi = 0] = process.versions.v8.split(".").map(Number);
  return ma > major || (ma === major && mi >= minor);
}

export const CANARY_DATA_MIB = 896;
export const CANARY_DATA = CANARY_DATA_MIB * MIB;
// Below the range on purpose: from V8 12.5 a child cannot start under a data limit this low, which makes it the
// limit for the test of a start that fails there. Nothing else passes it as a memoryLimitBytes.
export const REFUSED_DATA = 384 * MIB;
