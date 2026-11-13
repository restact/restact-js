// deno run --allow-read=<package>/gen --allow-env=JCO_DEBUG test/smoke/deno.ts
// Default source: fetch of gen/ next to the module. This is the in-process path, not @restact/runner/node.
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";

const r = createRunner();
const log = await smoke(r);
r.close();
console.log(log.join("\n"));
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);
