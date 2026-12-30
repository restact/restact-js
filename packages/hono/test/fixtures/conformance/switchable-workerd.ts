// workerd-serve.ts with a binary that a test can change, so that it can make workerd end at once.
import * as real from "../../../../runner/test/smoke/workerd-serve.ts";

export const withWorkerd = real.withWorkerd;
export let bin: string = real.bin;
export function useBin(path: string = real.bin): void {
  bin = path;
}
