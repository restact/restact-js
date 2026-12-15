// The Node pool reads its worker entry and wasm beside its own module. A bundler that inlines the package leaves those
// files behind (and in a CJS bundle import.meta.url is undefined), so createPool checks them up front and names the cause
// instead of letting every call answer unavailable.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The module's own URL; undefined when a bundler has replaced import.meta.
export const here = (): string | undefined => import.meta.url as string | undefined;

// src/ under type stripping, dist/ when built.
export const codeExt = (): string => (here()?.endsWith(".ts") ? ".ts" : ".js");

const WASM = "js_runner.core.wasm";

function packageFiles(withWasm: boolean): string[] {
  const base = here();
  if (base === undefined) return [];
  const files = [fileURLToPath(new URL(`./worker${codeExt()}`, base))];
  if (withWasm) files.push(fileURLToPath(new URL(`../../gen/${WASM}`, base)));
  return files;
}

// With no argument: the files the Node pool reads beside this module.
// A caller that supplies its own wasm source still needs the worker entry, so withWasm is false for it.
export function checkPackageFiles(files?: readonly string[], withWasm = true): void {
  const base = here();
  const missing =
    files === undefined && base === undefined
      ? ["(the runner's own location is unknown)"]
      : (files ?? packageFiles(withWasm)).filter((f) => !existsSync(f));
  if (missing.length === 0) return;
  throw new Error(
    `the runner package's files were not found: ${missing.join(", ")}. A bundler probably inlined @restact/runner, which reads its worker and wasm beside its own module. Keep the package external: esbuild and tsup \`external: ["@restact/runner"]\`, Vite \`ssr.external: ["@restact/runner"]\`, Next.js \`serverExternalPackages: ["@restact/runner"]\`.`,
  );
}
