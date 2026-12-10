// node test/smoke/workerd.ts : the core in the pinned workerd, checked over its socket from Node.
// Modules are named relative to packages/. bearer.ts is left out: it imports jose, which nothing here loads.
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withWorkerd } from "../../../runner/test/smoke/workerd-serve.ts";
import { checks } from "./checks.ts";

const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const modules: [string, "esModule" | "wasm"][] = [
  ["core/test/smoke/worker.js", "esModule"],
  ["core/test/smoke/serve.ts", "esModule"],
];
for (const f of readdirSync(join(packages, "core/src")))
  if (f.endsWith(".ts") && f !== "bearer.ts") modules.push([`core/src/${f}`, "esModule"]);
for (const f of readdirSync(join(packages, "runner/src")))
  if (f.endsWith(".ts")) modules.push([`runner/src/${f}`, "esModule"]);
// The runner checks a call's tree with the parser the workerd front owns.
modules.push(["runner/src/workerd/slots.ts", "esModule"]);
// Recursive: the wasm verbs' compiler and runner live in gen/wasm_compiler/ and gen/wasm_runner/.
for (const f of readdirSync(join(packages, "runner/gen"), { recursive: true }) as string[]) {
  if (f.endsWith(".js")) modules.push([`runner/gen/${f}`, "esModule"]);
  if (f.endsWith(".wasm")) modules.push([`runner/gen/${f}`, "wasm"]);
}

const code = await withWorkerd(packages, modules, async (port) => {
  const log = await checks("workerd", port, null);
  console.log(log.join("\n"));
  return !log.some((l) => l.startsWith("FAIL"));
});
process.exit(code);
