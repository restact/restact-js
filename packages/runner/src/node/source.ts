import { readFile } from "node:fs/promises";
import type { RunnerSource } from "../load.ts";

// Node's fetch refuses file: URLs, so the default for Node callers reads gen/ over fs.
export const nodeSource: RunnerSource = {
  bytes: async (name) =>
    new Uint8Array(await readFile(new URL(`../../gen/${name}`, import.meta.url))),
};
