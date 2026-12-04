// The process executor's child entry (ADR 0024 sections 2, 3 and 8, slice 6a). The limit shell starts it through
// env -i under Node's permission flags. In this slice it is a canary only: it answers the host's probes and executes no
// guest code. Its import closure is pinned by test 6a.C16, so it never loads the refusal text, the options or the proof.
import { createHash, pbkdf2 } from "node:crypto";
import { closeSync, fstatSync, readFileSync, readSync, writeSync } from "node:fs";
import { pin } from "../../../gen/integrity.js";
import { createChildChannel, type FromHost } from "../../process/channel.ts";
import {
  encodeHello,
  encodeReport,
  PROTOCOL_VERSION,
  type Probe,
  type Report,
} from "../../process/frames.ts";
import { parseChildArgs } from "../../process/shell.ts";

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

async function answer(p: Probe): Promise<void> {
  switch (p.k) {
    case "ping":
      send({ k: "pong", heldBytes: 0 });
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
    default:
      // grow is slice 6a.7's: it allocates, and no code path here does. The child ends with no answer.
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
  const integrity = createHash("sha256")
    .update(readFileSync(new URL("../../../gen/integrity.js", import.meta.url)))
    .digest("hex");
  writeAll(encodeHello({ version: PROTOCOL_VERSION, pid: process.pid, pin, integrity }));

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
