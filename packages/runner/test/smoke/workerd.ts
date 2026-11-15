// node test/smoke/workerd.ts : runs the smoke inside the pinned `workerd` binary (bare, no wrangler).
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withWorkerd } from "./workerd-serve.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modules: [string, "esModule" | "wasm"][] = [["test/smoke/worker.js", "esModule"]];
for (const f of readdirSync(join(pkg, "src")))
  if (f.endsWith(".ts")) modules.push([`src/${f}`, "esModule"]);
modules.push(["test/smoke/checks.ts", "esModule"]);
for (const f of readdirSync(join(pkg, "gen"))) {
  if (f.endsWith(".js")) modules.push([`gen/${f}`, "esModule"]);
  if (f.endsWith(".wasm")) modules.push([`gen/${f}`, "wasm"]);
}

const code = await withWorkerd(pkg, modules, async (port, signal) => {
  const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
  const body = await res.text();
  console.log(body);
  return res.ok && !body.includes("FAIL") && body.includes("ok call after overflow works");
});
process.exit(code);
