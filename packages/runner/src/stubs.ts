// Deny-by-default WASI 0.2 imports for the runner: empty environment, no preopens, no cwd, no stdin,
// stdout dropped, stderr to onLog. A verb gets no ambient authority from here; only clocks and randomness.
import { VALIDATE_TRAP } from "./wasmFrame.ts";

export type LogEntry = {
  stream: "log" | "stderr";
  level?: string;
  line: string;
  truncated: boolean;
};

const MAX_LINE_BYTES = 4096;
const MAX_LINES = 64;
const utf8 = new TextEncoder();

// JSON.stringify per code point so the cut can never land inside an escape (`\"`, `\u009b`), then stop
// before MAX_LINE_BYTES (one byte kept for the closing quote). DEL, the C1 controls (U+009B is the 8-bit
// CSI) and U+2028/U+2029, which JSON.stringify leaves raw, are \u-escaped
// too, so none reaches a terminal or a line-splitting log reader raw.
const RAW_CONTROL = /[\u007f-\u009f\u2028\u2029]/;
function escapeAndCut(text: string): { line: string; truncated: boolean } {
  let line = '"';
  let bytes = 2;
  for (const ch of text) {
    const esc = RAW_CONTROL.test(ch)
      ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
      : JSON.stringify(ch).slice(1, -1);
    const n = utf8.encode(esc).length;
    if (bytes + n > MAX_LINE_BYTES) return { line: `${line}"`, truncated: true };
    line += esc;
    bytes += n;
  }
  return { line: `${line}"`, truncated: false };
}

class Pollable {
  block() {}
  ready() {
    return true;
  }
}
class WasiError {
  toDebugString() {
    return "error";
  }
}
class InputStream {}
class OutputStream {
  #sink: (bytes: Uint8Array) => void;
  constructor(sink: (bytes: Uint8Array) => void) {
    this.#sink = sink;
  }
  checkWrite() {
    return 65536n;
  }
  write(bytes: Uint8Array) {
    this.#sink(bytes);
  }
  blockingWriteAndFlush(bytes: Uint8Array) {
    this.#sink(bytes);
    this.flush();
  }
  flush() {}
  blockingFlush() {}
  subscribe() {
    return new Pollable();
  }
}
// Never constructed: there are no preopens, so no descriptor can exist.
class Descriptor {}
class TerminalInput {}
class TerminalOutput {}

const MAX_RANDOM_BYTES = 65536n;

// `deadline` throws when the invocation's time is spent; it runs in the clock stubs because a verb that only
// reads the clock costs host time the runner's tick cap does not count.
export function createWasiStubs(
  opts: {
    onLog?: (e: LogEntry) => void;
    deadline?: () => void;
    wanted?: () => boolean;
    capture?: boolean; // keep the first VALIDATE_TRAP.captureBytes of stderr for captured() (H14)
  } = {},
) {
  const tick = () => opts.deadline?.();
  // A `for(;;) getRandomBytes(64 KiB)` loop spends host time the tick cap does not count, so each call ticks.
  const randomBytes = (len: bigint) => {
    tick();
    if (len > MAX_RANDOM_BYTES) throw new RangeError("random request over 64 KiB");
    // getRandomValues takes 64 KiB at most per call, which is the cap.
    return crypto.getRandomValues(new Uint8Array(Number(len)));
  };
  const randomU64 = () => {
    tick();
    return crypto.getRandomValues(new BigUint64Array(1))[0] as bigint;
  };
  let lines = 0;
  let pending = "";
  let pendingBytes = 0;
  let discarding = false;
  // Clears the partial line before it is emitted: a sink that throws must not see its start again at end().
  const take = (rest = "") => {
    const line = pending + rest;
    pending = "";
    pendingBytes = 0;
    return line;
  };
  const decoder = new TextDecoder();
  // host.log and stderr share one budget per instance, so a verb cannot log past it by choosing a channel.
  const emit = (text: string, cut = false, level?: string) => {
    if (lines++ >= MAX_LINES) return;
    // `wanted` is false while no sink would receive the line, so escaping it is skipped.
    if (opts.wanted?.() === false) return;
    const e = escapeAndCut(text);
    opts.onLog?.(
      level === undefined
        ? { stream: "stderr", line: e.line, truncated: e.truncated || cut }
        : { stream: "log", level, line: e.line, truncated: e.truncated },
    );
  };
  // Storage stays bounded: nothing is decoded once the line budget is spent, an over-long line is emitted
  // once and the rest of it dropped up to the next newline.
  const feed = (text: string) => {
    while (text) {
      const nl = text.indexOf("\n");
      if (discarding) {
        if (nl < 0) return;
        discarding = false;
      } else if (nl < 0) {
        pending += text;
        pendingBytes += utf8.encode(text).length;
        if (pendingBytes > MAX_LINE_BYTES) {
          discarding = true;
          emit(take(), true);
        }
        return;
      } else {
        emit(take(text.slice(0, nl)));
      }
      text = text.slice(nl + 1);
    }
  };
  // One deadline check per write: a `for(;;) write()` loop spends host time the tick cap does not count.
  let kept = new Uint8Array();
  const stderr = new OutputStream((bytes) => {
    tick();
    if (opts.capture && kept.length < VALIDATE_TRAP.captureBytes) {
      const room = bytes.subarray(0, VALIDATE_TRAP.captureBytes - kept.length);
      const next = new Uint8Array(kept.length + room.length);
      next.set(kept);
      next.set(room, kept.length);
      kept = next;
    }
    // `wanted` is fixed for a call, so with no sink the line budget is unobservable and the bytes are dropped.
    if (lines >= MAX_LINES || opts.wanted?.() === false) return;
    feed(decoder.decode(bytes, { stream: true }));
  });
  const stdout = new OutputStream(tick);
  const stdin = new InputStream();
  const unsupported = (what: string) => () => {
    throw new Error(`${what} is not available to a verb`);
  };

  // The driver's "invocation finished" signal: a flush is not a line end (Rust's eprintln flushes between
  // writes), so a trailing partial line and an incomplete multibyte tail are emitted here, once.
  const end = () => {
    if (lines < MAX_LINES) feed(decoder.decode());
    const line = take(); // empty while discarding: feed stores nothing then
    discarding = false;
    if (line) emit(line);
  };

  const imports = {
    "wasi:cli/environment": {
      getEnvironment: () => [],
    },
    "wasi:cli/exit": { exit: unsupported("exit") },
    "wasi:cli/stderr": { getStderr: () => stderr },
    "wasi:cli/stdout": { getStdout: () => stdout },
    "wasi:cli/stdin": { getStdin: () => stdin },
    "wasi:cli/terminal-input": { TerminalInput },
    "wasi:cli/terminal-output": { TerminalOutput },
    "wasi:cli/terminal-stderr": { getTerminalStderr: () => undefined },
    "wasi:cli/terminal-stdin": { getTerminalStdin: () => undefined },
    "wasi:cli/terminal-stdout": { getTerminalStdout: () => undefined },
    "wasi:clocks/monotonic-clock": {
      now: () => {
        tick();
        return BigInt(Math.round(performance.now() * 1e6));
      },
      // Always ready: a verb cannot sleep; the deadline, not a timer, bounds its time.
      subscribeDuration: () => {
        tick();
        return new Pollable();
      },
    },
    "wasi:clocks/wall-clock": {
      now: () => {
        tick();
        const ms = Date.now();
        return { seconds: BigInt(Math.floor(ms / 1000)), nanoseconds: (ms % 1000) * 1e6 };
      },
    },
    "wasi:filesystem/preopens": { getDirectories: () => [] },
    "wasi:filesystem/types": { Descriptor },
    "wasi:io/error": { Error: WasiError },
    "wasi:io/poll": { Pollable, poll: (list: unknown[]) => Uint32Array.from(list.keys()) },
    "wasi:io/streams": { InputStream, OutputStream },
    "rest-act:plugin/host": {
      log: (level: string, message: string) => {
        tick(); // a `for(;;) log()` loop spends host time the tick cap does not count
        emit(message, false, level);
      },
    },
    // The runtime build forwards a verb's entropy here; it caps a call at 64 KiB and so does this.
    "wasi:random/random": { getRandomBytes: randomBytes, getRandomU64: randomU64 },
    "wasi:random/insecure": {
      getInsecureRandomBytes: randomBytes,
      getInsecureRandomU64: randomU64,
    },
    "wasi:random/insecure-seed": {
      // A constant seed would make QuickJS hash seeds predictable and let a verb flood object-key hashes.
      insecureSeed: () => [...crypto.getRandomValues(new BigUint64Array(2))] as [bigint, bigint],
    },
  } satisfies Record<string, Record<string, unknown>>;
  return { ...imports, end, captured: () => kept };
}
