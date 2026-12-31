// Run by readBytes.test.ts under --expose-gc: the heap held while `readBytes` has a whole body in hand but not its
// end, for equal byte counts delivered as a few large chunks and as one-byte chunks (#828).
import { setImmediate as turn } from "node:timers/promises";
import { startDeadline } from "../src/deadline.ts";
import { readBytes } from "../src/objects.ts";
import { source } from "./readBytes.helpers.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");

const TOTAL = 256 * 1024;

async function held(size: number) {
  const { dl, done } = startDeadline(600_000);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await turn();
      gc?.();
    }
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const count = TOTAL / size;
  let during: number | undefined;
  const { req } = source((i) => (i < count ? new Uint8Array(size).fill(1) : undefined), {
    atEnd: async (c) => {
      during = await settle();
      c.close();
    },
  });
  const before = await settle();
  // A cap far above the body, so room reserved for the cap would show.
  const out = await readBytes(req, 64 * TOTAL, dl);
  done();
  if (!(out instanceof Uint8Array) || out.length !== TOTAL)
    throw new Error("the body was not read");
  if (during === undefined) throw new Error("the heap was never sampled");
  return during - before;
}

// Warm-up, so compiled code and stream internals are not counted against the first figure.
await held(TOTAL / 4);
await held(64);
process.stdout.write(
  JSON.stringify({ total: TOTAL, large: await held(TOTAL / 4), tiny: await held(1) }),
);
