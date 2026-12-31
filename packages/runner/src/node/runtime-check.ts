// The check both process entries run first, before the options or the host are read.
import { refuse } from "../process/refusals.ts";

// The global or the version: a host can delete the global where the runtime is still there, and replace `process`.
function otherRuntime(): string | undefined {
  const { process: host } = globalThis as { process?: { versions?: Record<string, unknown> } };
  return ["Bun", "Deno"].find(
    (name) => name in globalThis || host?.versions?.[name.toLowerCase()] !== undefined,
  );
}

// The containment proof was never run on Bun or Deno, so no option clears this.
export function checkNodeRuntime(): void {
  const runtime = otherRuntime();
  if (runtime !== undefined) throw refuse([{ code: "not-node", values: { runtime } }]);
}
