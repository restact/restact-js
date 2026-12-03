// The clock probe of ADR 0026 section 11 (ruling 28). On Cloudflare's hosted platform the clock stands still during
// synchronous work, so nothing in the isolate can end a loop; elsewhere (self-hosted workerd, wrangler dev, Node) it
// advances. Both clocks are read at call time through the globals, with no seam, so a test freezes them itself and a
// host cannot weaken the check.

// About 5 ms of xorshift32 on a current V8; the count was set by measuring on Node 24.
const STEPS = 1_500_000;

let memo: boolean | undefined;
// Keeps the loop's result alive so an optimiser cannot drop the work.
let kept = 2463534242;

/** True when neither clock moved during the work. Runs once per isolate. */
export function clockFrozen(): boolean {
  if (memo !== undefined) return memo;
  const p0 = performance.now();
  const d0 = Date.now();
  let x = kept;
  for (let i = 0; i < STEPS; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  kept = x;
  memo = performance.now() === p0 && Date.now() === d0;
  return memo;
}
