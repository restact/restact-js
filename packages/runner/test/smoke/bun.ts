// bun test/smoke/bun.ts
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";

const r = createRunner();
const log = await smoke(r);
r.close();
console.log(log.join("\n"));
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);
