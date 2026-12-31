import { readFile } from "node:fs/promises";
import type { RunnerSource } from "../load.ts";
import { here } from "./located.ts";

// Node's fetch refuses file: URLs, so the default for Node callers reads gen/ over fs.
export const nodeSource: RunnerSource = {
  bytes: async (name) => new Uint8Array(await readFile(new URL(`../../gen/${name}`, here()))),
};
