// Preloaded with --import: main.ts gets the fake wherever it asks for the process pool.
import { registerHooks } from "node:module";

const fake = new URL("./fake-process.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    return /\/runner\/(src|dist)\/node\/process\/index\.(ts|js)$/.test(found.url)
      ? { url: fake, shortCircuit: true }
      : found;
  },
});
