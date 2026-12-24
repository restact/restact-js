// Where gen/ holds the core modules of a JSPI build. Its .core modules are the sync build's, byte for byte, so the package
// has one copy, under the sync build's name; scripts/transpile.ts compares the two before it drops the second. The
// conditional-host-import modules belong to the JSPI build alone. No node: imports.

// Each JSPI build, with the path under gen/ that its sync build's module names start with.
const SYNC = { js_runner_jspi: "js_runner", wasm_runner_jspi: "wasm_runner/wasm_runner" } as const;
export type JspiBuild = keyof typeof SYNC;

/** The path under gen/, which is the integrity map's key, of the module the build's glue asks for as `name`. */
export const jspiCoreFile = (build: JspiBuild, name: string): string =>
  name.startsWith(`${build}.core`)
    ? `${SYNC[build]}${name.slice(build.length)}`
    : `${build}/${name}`;
