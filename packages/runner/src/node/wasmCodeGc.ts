// Node 24's V8 (13.6) can end the process while wasm code is freed (nodejs/node#66366), so collection is turned off
// before a pool's first worker thread, for the whole process. restact-js#899 removes this.
import v8 from "node:v8";

export function turnWasmCodeGcOff(): void {
  if (process.versions.v8.startsWith("13.6.")) v8.setFlagsFromString("--no-wasm-code-gc");
}
