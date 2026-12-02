// The glue's getCoreModule for a Dynamic Workers child. No node: imports.

const bare = (key: string) => key.slice(key.lastIndexOf("/") + 1);

// Never falls back to inline bytes: a name that is not both supplied and listed in the integrity map throws. The map
// is the child's own, so a module the child was handed that its map does not list is never used.
export function coreGetter(
  map: Readonly<Record<string, string>>,
  modules: Readonly<Record<string, WebAssembly.Module>>,
): (name: string) => WebAssembly.Module {
  const known = new Set(Object.keys(map).map(bare));
  return (name) => {
    const m = Object.hasOwn(modules, name) && known.has(name) ? modules[name] : undefined;
    if (!(m instanceof WebAssembly.Module)) throw new Error("core module not available");
    return m;
  };
}
