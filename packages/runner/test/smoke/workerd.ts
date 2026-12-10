// node test/smoke/workerd.ts : runs the smoke inside the pinned `workerd` binary (bare, no wrangler).
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withWorkerd } from "./workerd-serve.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modules: [string, "esModule" | "wasm" | "data" | "json"][] = [
  ["test/smoke/worker.js", "esModule"],
];
for (const f of readdirSync(join(pkg, "src")))
  if (f.endsWith(".ts")) modules.push([`src/${f}`, "esModule"]);
// The in-process runner checks a call's tree with the parser the workerd front owns.
modules.push(["src/workerd/slots.ts", "esModule"]);
modules.push(["test/smoke/checks.ts", "esModule"], ["test/smoke/expect.ts", "esModule"]);
// Recursive: the wasm verbs' compiler and runner live in gen/wasm_compiler/ and gen/wasm_runner/.
for (const f of readdirSync(join(pkg, "gen"), { recursive: true }) as string[]) {
  if (f.endsWith(".js")) modules.push([`gen/${f}`, "esModule"]);
  if (f.endsWith(".wasm")) modules.push([`gen/${f}`, "wasm"]);
}
// Bytes, not a WebAssembly.Module: the probe is the input to a compile.
modules.push(
  ["test/fixtures/wasm/probe.wasm", "data"],
  ["test/fixtures/wasm/http-handler.wasm", "data"],
  ["test/fixtures/wasm/artifacts.json", "json"],
);

const code = await withWorkerd(pkg, modules, async (port, signal) => {
  const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
  const body = await res.text();
  console.log(body);
  // maxSuspended 1 and two requests at once: the second waits for a place that the first request's call frees.
  const [qa, qb] = await Promise.all(
    ["a", "b"].map(async (id) => {
      const r = await fetch(`http://127.0.0.1:${port}/queue?id=${id}`, { signal });
      return r.ok ? r.text() : `status ${r.status}`;
    }),
  );
  console.log(`queue: ${qa} ${qb}`);
  return (
    qa === "done:a:1" &&
    qb === "done:b:1" &&
    res.ok &&
    !body.includes("FAIL") &&
    body.includes("ok asyncImports is true") &&
    body.includes("ok object imports that return promises") &&
    body.includes("ok wasm loop is cpu-budget") &&
    body.includes("ok wasm http frame sees the request method")
  );
});
process.exit(code);
