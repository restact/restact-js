// Prints the thread count of this process before and after the child's start-path digest check, as JSON.
import { readdirSync } from "node:fs";
import * as gen from "../../gen/integrity.js";

const { integrityDigestSync } = await import("../../src/node/process/integrity.ts");
const tasks = () => readdirSync("/proc/self/task").length;
const before = tasks();
const digest = integrityDigestSync(gen);
console.log(JSON.stringify({ before, after: tasks(), matches: digest === gen.integrityDigest }));
