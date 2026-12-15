// The Node pool reads its worker entry and wasm beside its own module. A bundler that inlines the package leaves those
// files behind (and in a CJS bundle import.meta.url is undefined), so createPool and createRunner check them up front and
// name the cause instead of letting every call answer unavailable.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The module's own URL; undefined when a bundler has replaced import.meta.
export const here = (): string | undefined => import.meta.url as string | undefined;

// src/ under type stripping, dist/ when built.
export const codeExt = (base: string | undefined = here()): string =>
  base?.endsWith(".ts") ? ".ts" : ".js";

const WASM = "js_runner.core.wasm";

export type Want = { worker: boolean; wasm: boolean };

// The absolute paths the check looks at, resolved from base (a file: URL).
export function packageFiles(want: Want, base: string = here() ?? ""): string[] {
  const files: string[] = [];
  if (want.worker) files.push(fileURLToPath(new URL(`./worker${codeExt(base)}`, base)));
  if (want.wasm) files.push(fileURLToPath(new URL(`../../gen/${WASM}`, base)));
  return files;
}

// One text for every refusal: the cause and the fix for each bundler.
export function bundlerError(what: string): Error {
  return new Error(
    `the runner package's files were not found: ${what}. A bundler probably inlined @restact/runner, which reads its worker and wasm beside its own module. Keep the package external: esbuild and tsup \`external: ["@restact/runner"]\`, Vite \`ssr.external: ["@restact/runner"]\`, Next.js \`serverExternalPackages: ["@restact/runner"]\`.`,
  );
}

const OWN = /\/located\.(ts|js)$/;

// base omitted is the module's own URL; null is an unknown location (a CJS bundle, where import.meta.url is undefined).
// In a bundle import.meta.url names the bundle file, so any other basename means the module was inlined, even when a
// worker.js happens to sit beside it.
export function checkPackageFiles(
  want: Want = { worker: true, wasm: true },
  base?: string | null,
): void {
  const url = base === undefined ? (here() ?? null) : base;
  if (url === null) throw bundlerError("the runner's own location is unknown");
  if (!OWN.test(url)) throw bundlerError(`this module was bundled into ${fileURLToPath(url)}`);
  const missing = packageFiles(want, url).filter((f) => !existsSync(f));
  if (missing.length > 0) throw bundlerError(missing.join(", "));
}
