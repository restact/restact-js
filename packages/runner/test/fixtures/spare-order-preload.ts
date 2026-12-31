// For --import in a child process: reports each WebAssembly.instantiate, on the frame stream (stdout) for childslot.ts,
// whose lines keep their order, and on stderr for the process child.
import { writeSync } from "node:fs";
import process from "node:process";
import { isMainThread } from "node:worker_threads";

const W = WebAssembly as unknown as { instantiate: (...a: unknown[]) => unknown };
const instantiate = W.instantiate;
const lines = process.argv[1]?.endsWith("childslot.ts") === true;
W.instantiate = (...a) => {
  if (isMainThread) {
    if (lines) process.stdout.write('{"t":"instantiate"}\n');
    else writeSync(2, "instantiate\n");
  }
  return instantiate.apply(WebAssembly, a);
};
