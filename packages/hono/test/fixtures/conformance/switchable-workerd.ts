// workerd-serve.ts with a binary that a test can change, so that it can make workerd end at once.
import * as real from "../../../../runner/test/smoke/workerd-serve.ts";

export const withWorkerd = real.withWorkerd;
// CANNED_WORKERD: the binary of a whole main.ts process, set by the rows that run the leg.
export let bin: string = process.env.CANNED_WORKERD ?? real.bin;
export function useBin(path: string = real.bin): void {
  bin = path;
}
