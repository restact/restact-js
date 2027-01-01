// Only preloaded for tests with a JavaScript stand-in. Windows does not run a
// script by its shebang. Supply the interpreter for main.ts's binary launch
// while preserving the script path, arguments, environment and child lifetime.
import { spawn as launch, type SpawnOptions } from "node:child_process";
import { registerHooks } from "node:module";

const main = new URL("../../conformance/main.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return context.parentURL === main && specifier === "node:child_process"
      ? { url: import.meta.url, shortCircuit: true }
      : next(specifier, context);
  },
});

export function spawn(file: string, args: readonly string[], options: SpawnOptions) {
  return launch(process.execPath, [file, ...args], options);
}
