// The process executor's child entry (ADR 0024 sections 2, 3 and 8). The limit shell starts it through env -i under
// Node's permission flags. After its hello it answers the host's probes (a canary) or runs one job: the runner is built
// from this package's own gen/, checked against gen/integrity.js, and its imports are served by the host over the
// channel. Its import closure is pinned by test 6a.C16, so it never loads the refusal text, the options or the proof.
import { pbkdf2 } from "node:crypto";
import { closeSync, fstatSync, readFileSync, readSync, writeSync } from "node:fs";
import * as gen from "../../../gen/integrity.js";
import { MAX_INPUT_BYTES } from "../../frame.ts";
import { compileModules, pluginFunctions, RunnerIntegrityError } from "../../load.ts";
import { createChildChannel, type FromHost } from "../../process/channel.ts";
import {
  CANARY_FINAL_BYTES,
  CANARY_STEP_BYTES,
  encodeCall,
  encodeDone,
  encodeHello,
  encodeLog,
  encodeReport,
  encodeStartError,
  PROTOCOL_VERSION,
  type Probe,
  type Report,
  type WireJob,
} from "../../process/frames.ts";
import { type Precompile, parseChildArgs } from "../../process/shell.ts";
import {
  createRunner,
  failed,
  type Imports,
  type Outcome,
  poolCap,
  type Runner,
  type RunnerOptions,
  warmUp,
} from "../../runner.ts";
import type { LogEntry } from "../../stubs.ts";
import { integrityDigestSync } from "./integrity.ts";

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

// The runner's bytes come from this package's gen/, and load.ts hashes each one against gen/integrity.js before it
// compiles it, so the child compiles the bytes it hashed.
const GEN_DIR = new URL("../../../gen/", import.meta.url);
const fromGen: NonNullable<RunnerOptions["wasm"]> = {
  bytes: async (name: string) => new Uint8Array(readFileSync(new URL(name, GEN_DIR))),
};

type RunnerWithWarm = Runner & { [warmUp]: () => Promise<void> };

// poolCap is a symbol key, so it is outside createRunner's public option type; rawLog sends each log line to the host as
// raw text, which the host escapes once. The synchronous build is used because an import blocks this thread on stdin.
function makeRunner(o: {
  wasm?: RunnerOptions["wasm"];
  maxTicks?: number;
  component?: number;
  memory?: number;
}): RunnerWithWarm {
  return createRunner({
    wasm: o.wasm ?? fromGen,
    maxTicks: o.maxTicks,
    asyncImports: false,
    [poolCap]: { rawLog: true, component: o.component, memory: o.memory },
  } as never) as RunnerWithWarm;
}

// What the child compiled before its hello: the JS runner (warm), or one wasm build's modules.
type Warm = {
  runner?: RunnerWithWarm;
  run?: Record<string, WebAssembly.Module>;
  compile?: Record<string, WebAssembly.Module>;
};

async function precompileFor(p: Precompile): Promise<Warm> {
  switch (p) {
    case "js": {
      const runner = makeRunner({});
      await runner[warmUp]();
      return { runner };
    }
    case "wasm-run":
      return { run: await compileModules(fromGen, gen.wasmRunner) };
    case "compile":
      return { compile: await compileModules(fromGen, gen.wasmCompiler) };
    default:
      return {};
  }
}

// One job's bridge. Call ids count up for the child's life; a reply that is not the one awaited means the host and the
// child are out of step, and a later job would be handed another call's reply, so the child ends (exit 8) with nothing
// more written.
let seq = 0;
const desynced = (): never => process.exit(8);

function awaitResult(
  channel: ReturnType<typeof createChildChannel>,
  id: number,
  iface: string,
  fn: string,
): FromHost {
  for (;;) {
    const r = channel.next({ k: "result", id, iface, fn });
    if (r.k !== "more") return r;
    const chunk = readChunk();
    // The host closed the channel mid-call: there is no one to answer.
    if (chunk.length === 0) process.exit(0);
    channel.push(chunk);
  }
}

function bridgeFor(channel: ReturnType<typeof createChildChannel>, iface: string, fn: string) {
  return (...args: unknown[]) => {
    const id = ++seq;
    // The in-process driver appends the tree's time left to compose.invoke; the host's own clock supplies it. A compose
    // input over the input cap is cut to one byte past it, so the host refuses it and nothing larger is framed.
    let sent = args;
    if (iface === "compose") {
      sent = args.slice(0, 2);
      const input = sent[1];
      if (input instanceof Uint8Array && input.length > MAX_INPUT_BYTES) {
        sent[1] = input.subarray(0, MAX_INPUT_BYTES + 1);
      }
    }
    const e = encodeCall(id, iface, fn, sent);
    // A call that does not fit a frame is never written, so the host sees nothing of it.
    if (!e.ok) throw new Error("bridge failed");
    writeAll(e.bytes);
    const r = awaitResult(channel, id, iface, fn);
    if (r.k !== "result") return desynced();
    const reply = r.reply;
    // A plain object is a refusal the driver hands to the guest; an Error is a host failure.
    if (reply.k === "ok") return reply.v;
    if (reply.k === "refuse") throw { code: reply.code, message: reply.message };
    if (reply.k === "unsupported") {
      throw { code: "unsupported-feature", message: `${iface}.${fn} is not supplied` };
    }
    throw new Error("bridge failed");
  };
}

const sink = (e: LogEntry): void => {
  const f = encodeLog({ stream: e.stream, level: e.level, line: e.line });
  if (f.ok) writeAll(f.bytes);
};

// Runs the job and returns its outcome with the shape the done frame encodes.
async function execute(
  job: WireJob,
  warm: Warm,
  imports: Imports,
): Promise<{ outcome: Outcome<unknown>; expect: "none" | "bytes" | "envelope" }> {
  const onLog = job.log ? sink : undefined;
  const w = job.wasm;
  try {
    if (w) {
      // A build compiled before the hello is handed over as modules; the others load from gen/ on first use.
      const modules = w.op === "compile" ? warm.compile : warm.run;
      const v = makeRunner({
        wasm: modules ? { modules } : fromGen,
        component: w.cap,
        memory: w.memoryCeiling,
      }).wasmVerbs;
      if (w.op === "compile") {
        return {
          outcome: await v.compile(w.bytes, { recompile: w.recompile === true }),
          expect: "envelope",
        };
      }
      const call = w.call as NonNullable<typeof w.call>;
      return {
        outcome: await v.invoke(w.bytes, job.input as Uint8Array, {
          ...call,
          deadlineMs: job.ms,
          imports,
          onLog,
          http: job.http === true,
        }),
        expect: "bytes",
      };
    }
    // The warm runner has no tick cap, so a job that sets one gets its own.
    const runner =
      warm.runner !== undefined && job.maxTicks === undefined
        ? warm.runner
        : makeRunner({ maxTicks: job.maxTicks });
    if (job.kind === "run") {
      return {
        outcome: await runner.invoke(job.source, job.input as Uint8Array, {
          deadlineMs: job.ms,
          imports,
          onLog,
          http: job.http,
          heapBytes: job.heapBytes,
        }),
        expect: "bytes",
      };
    }
    return { outcome: await runner.validate(job.source), expect: "none" };
  } catch {
    return { outcome: failed("host-error", "the child failed"), expect: "none" };
  }
}

// Runs the one job, writes its done frame, then holds until the host closes the channel. Any byte after the job is a
// second request or a desync: the child ends with nothing written.
async function runJob(
  channel: ReturnType<typeof createChildChannel>,
  job: WireJob,
  warm: Warm,
): Promise<never> {
  const imports = Object.fromEntries(
    Object.entries(pluginFunctions).map(([iface, fns]) => [
      iface,
      Object.fromEntries(fns.map((fn) => [fn, bridgeFor(channel, iface, fn)])),
    ]),
  ) as Imports;
  const { outcome, expect } = await execute(job, warm, imports);
  // Bytes the host sent beyond what the run read are not this job's.
  if (channel.buffered > 0) return desynced();
  let done = encodeDone(outcome, expect);
  if (!done.ok) {
    done = encodeDone(failed("host-error", "the result could not be sent"), "none");
  }
  if (!done.ok) return fail(1, "done-failed");
  writeAll(done.bytes);
  for (;;) {
    const chunk = readChunk();
    if (chunk.length === 0) process.exit(0);
    desynced();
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
    current = integrityDigestSync(gen);
  } catch {
    current = undefined;
  }
  if (current === undefined || current !== gen.integrityDigest) {
    writeAll(encodeStartError("integrity"));
    process.exit(1);
  }
  // A compile that fails before the hello is a start error: a runner that failed its hash never says hello.
  let warm: Warm;
  try {
    warm = await precompileFor(args.precompile ?? "none");
  } catch (e) {
    writeAll(encodeStartError(e instanceof RunnerIntegrityError ? "integrity" : "setup"));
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
      if (r.k === "job") return runJob(channel, r.job, warm);
      if (r.k !== "probe") process.exit(1);
      expect = { k: "probe" };
      await answer(r.probe);
    }
  }
}

main().catch(() => process.exit(1));
