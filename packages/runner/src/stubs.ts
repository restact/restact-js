// Deny-by-default WASI 0.2 imports for the runner: empty environment, no preopens, no cwd, no stdin,
// stdout dropped, stderr to onLog. A verb gets no ambient authority from here; only clocks and randomness.
export type LogEntry = {
  stream: "log" | "stderr";
  level?: string;
  line: string;
  truncated: boolean;
};

const MAX_LINE_BYTES = 4096;
const MAX_LINES = 64;
const utf8 = new TextEncoder();

// JSON.stringify per code point so the cut can never land inside an escape (`\"`, `ሴ`), then stop
// before MAX_LINE_BYTES (one byte kept for the closing quote).
function escapeAndCut(text: string): { line: string; truncated: boolean } {
  let line = '"';
  let bytes = 2;
  for (const ch of text) {
    const esc = JSON.stringify(ch).slice(1, -1);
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

// `deadline` throws when the invocation's time is spent; it runs in the clock stubs because a verb that only
// reads the clock costs host time the runner's tick cap does not count.
export function createWasiStubs(
  opts: { onLog?: (e: LogEntry) => void; deadline?: () => void; wanted?: () => boolean } = {},
) {
  const tick = () => opts.deadline?.();
  let lines = 0;
  let pending = "";
  let pendingBytes = 0;
  let discarding = false;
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
          emit(pending, true);
          pending = "";
          pendingBytes = 0;
          discarding = true;
        }
        return;
      } else {
        emit(pending + text.slice(0, nl));
        pending = "";
        pendingBytes = 0;
      }
      text = text.slice(nl + 1);
    }
  };
  // No sink wants the output: spend the same line budget as feed would (same line ends, same over-long cut)
  // from the raw bytes, with no decode, split or encode.
  const count = (bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; ) {
      const nl = bytes.indexOf(10, i);
      if (discarding) {
        if (nl < 0) return;
        discarding = false;
      } else if (nl < 0) {
        pendingBytes += bytes.length - i;
        if (pendingBytes > MAX_LINE_BYTES) {
          lines++;
          pendingBytes = 0;
          discarding = true;
        }
        return;
      } else {
        lines++;
        pendingBytes = 0;
      }
      i = nl + 1;
    }
  };
  // One deadline check per write: a `for(;;) write()` loop spends host time the tick cap does not count.
  const stderr = new OutputStream((bytes) => {
    tick();
    if (lines >= MAX_LINES) return;
    if (opts.wanted?.() === false) count(bytes);
    else feed(decoder.decode(bytes, { stream: true }));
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
    if (pending && !discarding) emit(pending);
    pending = "";
    pendingBytes = 0;
    discarding = false;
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
    "wasi:random/insecure-seed": {
      // A constant seed would make QuickJS hash seeds predictable and let a verb flood object-key hashes.
      insecureSeed: () => [...crypto.getRandomValues(new BigUint64Array(2))] as [bigint, bigint],
    },
  } satisfies Record<string, Record<string, unknown>>;
  return { ...imports, end };
}
