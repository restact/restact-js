// The Node pool reads its worker entry and wasm beside its own module. A bundler that inlines the package leaves those
// files behind (and in a CJS bundle import.meta.url is undefined), so createPool, createRunner, createProcessPool and
// startExecutorServer check them up front and name the cause instead of letting every call answer unavailable.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The module's own URL; undefined when a bundler has replaced import.meta.
export const here = (): string | undefined => import.meta.url as string | undefined;

// src/ under type stripping, dist/ when built. A query or hash on the URL does not count.
export const codeExt = (base: string | undefined = here()): string =>
  base?.replace(/[?#].*$/, "").endsWith(".ts") ? ".ts" : ".js";

const WASM = "js_runner.core.wasm";

export type Want = { worker: boolean; wasm: boolean; process?: boolean };

// The absolute paths the check looks at, resolved from base. A base that is not a file: URL has no package files to
// find, so it gets the same named refusal as a bundled module.
export function packageFiles(want: Want, base: string): string[] {
  const root = fileUrl(base);
  const files: string[] = [];
  if (want.worker) files.push(fileURLToPath(new URL(`./worker${codeExt(root.pathname)}`, root)));
  // What the process pool starts its children and helper from.
  if (want.process) {
    const ext = codeExt(root.pathname);
    for (const f of [`child${ext}`, `helper${ext}`, "limit.sh"])
      files.push(fileURLToPath(new URL(`./process/${f}`, root)));
  }
  if (want.wasm) files.push(fileURLToPath(new URL(`../../gen/${WASM}`, root)));
  return files;
}

function fileUrl(base: string): URL {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw bundlerError(`the runner's own location is not a URL: ${base}`);
  }
  if (u.protocol !== "file:")
    throw bundlerError(`the runner's own location is not a file: URL: ${base}`);
  return u;
}

// One text for every refusal: the cause and the fix for each bundler.
export function bundlerError(what: string): Error {
  return new Error(
    `the runner package's files were not found: ${what}. A bundler probably inlined @restact/runner, which reads files of its own beside its modules. Keep the package external: esbuild and tsup \`external: ["@restact/runner"]\`, Vite \`ssr.external: ["@restact/runner"]\`, Next.js \`serverExternalPackages: ["@restact/runner"]\`.`,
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
  const own = fileUrl(url);
  if (!OWN.test(own.pathname))
    throw bundlerError(`this module was bundled into ${fileURLToPath(own)}`);
  const missing = packageFiles(want, url).filter((f) => !existsSync(f));
  if (missing.length > 0) throw bundlerError(missing.join(", "));
}
