// The child of 9h.04: it says hello, reads exactly its job and nothing after it, then asks for objects and reads no
// answer. It asks at most 64 times, one every 100 ms, so a host with no bound holds 64 replies at the very most.
import { readSync, writeSync } from "node:fs";
import { integrityDigest, pin } from "../../../gen/integrity.js";
import { encodeCall, encodeHello, PROTOCOL_VERSION } from "../../../src/process/frames.ts";

const pause = new Int32Array(new SharedArrayBuffer(4));

// Exactly n bytes of the job, so that no byte of a reply is taken. The wait for them is at most 10 s.
function take(n) {
  const buf = new Uint8Array(n);
  const stop = Date.now() + 10_000;
  for (let at = 0; at < n; ) {
    if (Date.now() > stop) process.exit(4);
    try {
      const got = readSync(0, buf, at, n - at, null);
      if (got === 0) process.exit(0);
      at += got;
    } catch (e) {
      if (e.code !== "EAGAIN" && e.code !== "EINTR") process.exit(4);
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  return buf;
}

writeSync(
  1,
  encodeHello({ version: PROTOCOL_VERSION, pid: process.pid, pin, integrity: integrityDigest }),
);
take(new DataView(take(4).buffer).getUint32(0, true));
for (let id = 1; id <= 64; id++) {
  const call = encodeCall(id, "object", "getBytes", []);
  if (!call.ok) process.exit(4);
  writeSync(1, call.bytes);
  Atomics.wait(pause, 0, 0, 100);
}
process.exit(3);
