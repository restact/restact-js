// The warm-up of the composition legs (#614).
import type { Pool } from "../../../runner/src/node/index.ts";

// Calls the chain until it answers 200, at most `tries` times. The first call starts its workers itself, so its time
// shows the cold path. A timeout ends every worker the chain started, so `fill` starts them before the next try. Any
// other answer is a fault, not a slow start, and ends the warm-up.
export const warmChain = async (
  call: () => Promise<number>,
  fill: () => Promise<void>,
  tries: number,
): Promise<boolean> => {
  for (let i = 1; i <= tries; i++) {
    const status = await call();
    if (status === 200) return true;
    if (status !== 504) return false;
    if (i < tries) await fill();
  }
  return false;
};

const FILL_MS = 20_000;

// Starts workers until `count` are ready, and rejects if they are not within FILL_MS. A pool starts one above its
// `size` only while the others wait on a composed call, so this nests `count` calls. They go to the pool itself: a verb's
// wall would end the workers it was waiting for. The pool keeps an idle worker for 30 s.
export const fillPool = async (pool: Pick<Pool, "invoke">, count: number): Promise<void> => {
  const end = performance.now() + FILL_MS;
  const nest = (left: number): ReturnType<Pool["invoke"]> =>
    pool.invoke(
      `function invoke() { return ${left > 1 ? "compose('next', '')" : "'x'"}; }`,
      new Uint8Array(),
      {
        deadlineMs: Math.max(1, end - performance.now()),
        imports: {
          compose: {
            invoke: async () => {
              const inner = await nest(left - 1);
              if (!inner.ok) throw inner.error;
              return inner.value;
            },
          },
        },
      },
    );
  const o = await nest(count);
  if (!o.ok)
    throw new Error(`the pool did not start ${count} workers: ${o.error.code}: ${o.error.message}`);
};
