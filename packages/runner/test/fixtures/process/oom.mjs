// The child of 7e.L03 (a B3 test, run by the orchestrator under the scope line, never by an agent). The limit shell starts
// it in place of the child entry, under --max-old-space-size=128 and the shell's RLIMIT_DATA, so it is a Node process
// that says hello as the real child does and then fills V8's old space until V8 aborts with its out-of-memory line.
// It reads no job. Every wait and loop is bounded: a short wait for the host to finish its identity read, then at most
// 20 s or five million arrays, then a plain exit that the test rejects as "not out of memory".
import { writeSync } from "node:fs";
import { integrityDigest, pin } from "../../../gen/integrity.js";
import { encodeHello, PROTOCOL_VERSION } from "../../../src/process/frames.ts";

writeSync(
  1,
  encodeHello({ version: PROTOCOL_VERSION, pid: process.pid, pin, integrity: integrityDigest }),
);
await new Promise((resolve) => setTimeout(resolve, 1500));

const hold = [];
const stop = Date.now() + 20_000;
for (let i = 0; i < 5_000_000 && Date.now() < stop; i++) hold.push(new Array(10_000).fill(i));
process.exit(3);
