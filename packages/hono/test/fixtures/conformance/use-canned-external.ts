// Preloaded with --import, or imported before the leg's modules are: the leg gets the canned executor server wherever it
// asks for the real one, a workerd whose binary a test can change, and a list of passes that a scenario can narrow.
import { registerHooks } from "node:module";

const canned = new URL("./canned-executor.ts", import.meta.url).href;
const workerd = new URL("./switchable-workerd.ts", import.meta.url).href;
const passes = new URL("./canned-passes.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    if (found.url.endsWith("/test/conformance/executor-server.ts")) {
      return { url: canned, shortCircuit: true };
    }
    if (found.url.endsWith("/test/conformance/passes.ts") && context.parentURL !== passes) {
      return { url: passes, shortCircuit: true };
    }
    if (
      found.url.endsWith("/runner/test/smoke/workerd-serve.ts") &&
      context.parentURL !== workerd
    ) {
      return { url: workerd, shortCircuit: true };
    }
    // The leg reaching the server's entry by another way would start a real memory proof on this machine.
    if (
      /\/runner\/(src|dist)\/node\/external\/(server|index)\.(ts|js)$/.test(found.url) &&
      context.parentURL?.includes("/hono/test/conformance/")
    ) {
      throw new Error(
        `only executor-server.ts may start the executor server, not ${context.parentURL}`,
      );
    }
    return found;
  },
});
