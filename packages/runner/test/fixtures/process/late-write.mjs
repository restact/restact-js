// The child of 9h.11: it asks with calls of 65,536 bytes and reads each reply whole before it asks again, as an honest
// child does. A call that size takes the host one read, so it can arrive before Node has reported the last reply written.
import { readSync, writeSync } from "node:fs";
import { integrityDigest, pin } from "../../../gen/integrity.js";
import {
  encodeCall,
  encodeDone,
  encodeHello,
  PROTOCOL_VERSION,
} from "../../../src/process/frames.ts";

const CALLS = 300;
const FRAME = 65_536;
const pause = new Int32Array(new SharedArrayBuffer(4));

// Exactly n bytes. The wait for them is at most 60 s, for a slow host.
function take(n) {
  const buf = new Uint8Array(n);
  const stop = Date.now() + 60_000;
  for (let at = 0; at < n; ) {
    if (Date.now() > stop) process.exit(4);
    try {
      const got = readSync(0, buf, at, n - at, null);
      if (got === 0) process.exit(0);
      at += got;
    } catch (e) {
      if (e.code !== "EAGAIN" && e.code !== "EINTR") process.exit(4);
      Atomics.wait(pause, 0, 0, 1);
    }
  }
  return buf;
}
const frame = () => take(new DataView(take(4).buffer).getUint32(0, true));

function send(bytes) {
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(1, bytes, at, bytes.length - at);
    } catch (e) {
      if (e.code !== "EAGAIN" && e.code !== "EINTR") process.exit(4);
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}

function call(id, size) {
  const e = encodeCall(id, "compose", "invoke", ["k", new Uint8Array(size)]);
  if (!e.ok) process.exit(4);
  return e.bytes;
}
const pad = FRAME - call(1, 0).length;

send(encodeHello({ version: PROTOCOL_VERSION, pid: process.pid, pin, integrity: integrityDigest }));
frame(); // the job
for (let id = 1; id <= CALLS; id++) {
  const bytes = call(id, pad);
  if (bytes.length !== FRAME) process.exit(5);
  send(bytes);
  if (frame().length <= 230_000) process.exit(6);
}
const done = encodeDone({ ok: true, value: new Uint8Array([1, 2, 3]) }, "bytes");
if (!done.ok) process.exit(4);
send(done.bytes);
// The host ends this child.
setTimeout(() => {}, 60_000);
