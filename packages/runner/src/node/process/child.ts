// The process executor's child entry (ADR 0024 sections 2, 3 and 8, slice 6a). The limit shell starts it through
// env -i under Node's permission flags. In this slice it is a canary only: it answers the host's probes and executes no
// guest code. Its import closure is pinned by test 6a.C16, so it never loads the refusal text, the options or the proof.
import { pbkdf2 } from "node:crypto";
import { closeSync, fstatSync, readFileSync, readSync, writeSync } from "node:fs";
import * as gen from "../../../gen/integrity.js";
import { createChildChannel, type FromHost } from "../../process/channel.ts";
import {
  CANARY_FINAL_BYTES,
  CANARY_STEP_BYTES,
  encodeHello,
  encodeReport,
  encodeStartError,
  PROTOCOL_VERSION,
  type Probe,
  type Report,
} from "../../process/frames.ts";
import { parseChildArgs } from "../../process/shell.ts";
import { integrityDigestOf } from "../../workerd/digest.ts";

function fail(code: number, line: string): never {
  try {
    writeSync(2, "restact-child/1 " + line + "\n");
  } catch {
    // stderr is gone: the exit status is all the host gets.
  }
  process.exit(code);
}

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const pause = new Int32Array(new SharedArrayBuffer(4));

// Writes the whole frame: a short write or a full pipe is retried, any other error ends the child.
function writeAll(bytes: Uint8Array): void {
  let at = 0;
  while (at < bytes.length) {
    try {
      at += writeSync(1, bytes, at, bytes.length - at);
    } catch (e) {
      if (errno(e) === "EAGAIN") Atomics.wait(pause, 0, 0, 5);
      else if (errno(e) !== "EINTR") fail(1, "write-failed");
    }
  }
}

// One read of descriptor 0 into a fresh array, which the channel may keep. 0 is the end of the input.
function readChunk(): Uint8Array {
  const buf = new Uint8Array(65_536);
  for (;;) {
    try {
      return buf.slice(0, readSync(0, buf));
    } catch (e) {
      if (errno(e) === "EAGAIN") Atomics.wait(pause, 0, 0, 5);
      else if (errno(e) !== "EINTR") return fail(1, "read-failed");
    }
  }
}

function send(r: Report): void {
  const e = encodeReport(r);
  if (!e.ok) fail(1, "report-too-large");
  else writeAll(e.bytes);
}

// A descriptor is open when fstat finds it; EBADF is closed.
function isOpen(fd: number): boolean {
  try {
    fstatSync(fd);
    return true;
  } catch (e) {
    return errno(e) !== "EBADF";
  }
}

// Four hashes at once start libuv's four threads, so a task limit that Node cannot live under shows here.
function hashOnce(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    pbkdf2("canary", "restact", 1000, 16, "sha256", (err) => (err ? reject(err) : resolve()));
  });
}
function spinPool(): Promise<unknown> {
  return Promise.all([hashOnce(), hashOnce(), hashOnce(), hashOnce()]);
}

// Memory the grow probe holds, referenced until the child exits so that the host's /proc read sees it and a pong can
// report it. Buffers are off the JavaScript heap: the data limit, not V8's heap limit, is what refuses them.
const held: Buffer[] = [];
let heldBytes = 0;
// A stop above any limit the host can configure is not a stop the host sends.
const MAX_STOP_BYTES = 4 * 1024 * 1_048_576;

// Allocates in steps of CANARY_STEP_BYTES, every page written, until stopBytes are held, then makes one request of
// CANARY_FINAL_BYTES. A refused request ends the call with refused true at the bytes held; a granted final request is
// filled and held. At most ceil(stopBytes / CANARY_STEP_BYTES) + 1 requests are made, none retried, and nothing is
// freed, so nothing the allocator keeps mapped changes what the kernel refuses.
function grow(stopBytes: number): { reachedBytes: number; refused: boolean } {
  if (!Number.isSafeInteger(stopBytes) || stopBytes < 1 || stopBytes > MAX_STOP_BYTES) {
    return fail(1, "bad-stop");
  }
  const request = (size: number): boolean => {
    let buf: Buffer;
    try {
      buf = Buffer.allocUnsafeSlow(size);
    } catch (e) {
      // The kernel refused the mapping: the data limit holds. Any other failure is not an answer.
      if (
        e instanceof RangeError ||
        (e as NodeJS.ErrnoException).code === "ERR_MEMORY_ALLOCATION_FAILED"
      ) {
        return false;
      }
      return fail(1, "grow-failed");
    }
    buf.fill(0xa5);
    held.push(buf);
    heldBytes += size;
    return true;
  };
  const passes = Math.ceil(stopBytes / CANARY_STEP_BYTES);
  for (let n = 0; n < passes && heldBytes < stopBytes; n++) {
    if (!request(Math.min(CANARY_STEP_BYTES, stopBytes - heldBytes))) {
      return { reachedBytes: heldBytes, refused: true };
    }
  }
  if (!request(CANARY_FINAL_BYTES)) return { reachedBytes: heldBytes, refused: true };
  return { reachedBytes: heldBytes, refused: false };
}

async function answer(p: Probe): Promise<void> {
  switch (p.k) {
    case "ping":
      send({ k: "pong", heldBytes });
      return;
    case "loop":
      // Nothing is read or written again: the host ends this child by a group kill, and RLIMIT_CPU is the backstop.
      for (;;) {
        // spin
      }
    case "report": {
      await spinPool();
      send({
        k: "state",
        env: Object.keys(process.env),
        fds: p.fds.map((fd) => ({ fd, open: isOpen(fd) })),
        limits: readFileSync("/proc/self/limits", "utf8"),
      });
      return;
    }
    case "grow": {
      // After a refusal the child may be unable to answer; it then exits and the host reports the canary as lost.
      send({ k: "grown", ...grow(p.stopBytes) });
      return;
    }
    default:
      return fail(1, "unsupported-probe");
  }
}

async function main(): Promise<void> {
  const args = parseChildArgs(process.argv);
  if (args === undefined) fail(2, "usage");
  // The listed descriptors are the ones the host held open for this child; they close before a byte is read.
  for (const fd of args.fds) {
    try {
      closeSync(fd);
    } catch (e) {
      if (errno(e) !== "EBADF") fail(1, "close-failed");
    }
  }
  // The recorded digest must be the digest of the exports as loaded: a gen/ edited after the generator ran is refused
  // before the host sees a hello.
  // A malformed gen/ makes the serializer throw; that is the same refusal.
  let current: string | undefined;
  try {
    current = await integrityDigestOf(gen);
  } catch {
    current = undefined;
  }
  if (current === undefined || current !== gen.integrityDigest) {
    writeAll(encodeStartError("integrity"));
    process.exit(1);
  }
  writeAll(
    encodeHello({
      version: PROTOCOL_VERSION,
      pid: process.pid,
      pin: gen.pin,
      integrity: gen.integrityDigest,
    }),
  );

  const channel = createChildChannel();
  let expect: { k: "first" } | { k: "probe" } = { k: "first" };
  for (;;) {
    const chunk = readChunk();
    if (chunk.length === 0) process.exit(0);
    channel.push(chunk);
    for (;;) {
      const r: FromHost = channel.next(expect);
      if (r.k === "more") break;
      // A job is slice 7's: this child runs no guest code, so it ends with nothing written.
      if (r.k !== "probe") process.exit(1);
      expect = { k: "probe" };
      await answer(r.probe);
    }
  }
}

main().catch(() => process.exit(1));
