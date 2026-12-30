// The arithmetic of M3's wasm tests (ADR 0024 section 5). Pure: loading it starts nothing.
const PAGE_BYTES = 65_536;
const PROBE_PAGES = 2; // probe.wat: the memory it starts with,
const PROBE_HEAP_BYTES = 64; // where its allocator puts the input,
const PROBE_FIRST_GROW_PAGES = 7; // and byte 9's first step
const CLAMP_FACTOR = 4; // the clamp is (limit - base) / 4

// Every buffer the runner allocates while byte 9 grows to M: its backing Vec takes max(2 x capacity, size), and an
// outgrown buffer is counted too, since linear memory is not given back.
export function modelledBuffersBytes(memoryBytes: number, inputBytes: number): number {
  const max = memoryBytes / PAGE_BYTES;
  let size = PROBE_PAGES;
  let capacity = size;
  let total = size;
  const grow = (pages: number): boolean => {
    if (size + pages > max) return false;
    size += pages;
    if (size > capacity) {
      capacity = Math.max(2 * capacity, size);
      total += capacity;
    }
    return true;
  };
  const short = PROBE_HEAP_BYTES + inputBytes - size * PAGE_BYTES;
  if (short > 0) grow(Math.floor(short / PAGE_BYTES) + 1);
  if (PROBE_FIRST_GROW_PAGES > size) grow(PROBE_FIRST_GROW_PAGES - size);
  while (grow(size + 1));
  while (grow(1));
  return total * PAGE_BYTES;
}

// The highest limit at which reaching M shows the clamp holds for every growth: the probe's growth holds less than
// the 4 M the clamp reserves, so the difference has to be left under the clamp's own limit for M.
export function clampHoldsUpToBytes(
  memoryBytes: number,
  inputBytes: number,
  baseBytes: number,
  stepBytes: number,
): number {
  const reserved = CLAMP_FACTOR * memoryBytes;
  const unused = reserved - modelledBuffersBytes(memoryBytes, inputBytes);
  return Math.floor((baseBytes + reserved - unused) / stepBytes) * stepBytes;
}

// The runs of one limit: the least memory any of them reached, and how many reached M.
export function runsAtLimit(
  reachedBytes: readonly number[],
  memoryBytes: number,
): { leastBytes: number | null; passed: number } {
  return {
    leastBytes: reachedBytes.length === 0 ? null : Math.min(...reachedBytes),
    passed: reachedBytes.filter((b) => b === memoryBytes).length,
  };
}
