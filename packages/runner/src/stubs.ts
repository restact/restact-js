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

export function createWasiStubs(opts: { onLog?: (e: LogEntry) => void } = {}) {
  let lines = 0;
  let pending = "";
  const decoder = new TextDecoder();
  const emit = (text: string) => {
    if (lines++ >= MAX_LINES) return;
    opts.onLog?.({ stream: "stderr", ...escapeAndCut(text) });
  };
  const stderr = new OutputStream((bytes) => {
    pending += decoder.decode(bytes, { stream: true });
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    for (const p of parts) emit(p);
  });
  // A trailing unterminated line is only logged on flush.
  const flush = stderr.flush.bind(stderr);
  stderr.flush = stderr.blockingFlush = () => {
    if (pending) emit(pending);
    pending = "";
    flush();
  };
  const stdout = new OutputStream(() => {});
  const stdin = new InputStream();
  const unsupported = (what: string) => () => {
    throw new Error(`${what} is not available to a verb`);
  };

  return {
    "wasi:cli/environment": {
      getEnvironment: () => [],
      getArguments: () => [],
      initialCwd: () => undefined,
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
      now: () => BigInt(Math.round(performance.now() * 1e6)),
      resolution: () => 1000n,
      // Always ready: a verb cannot sleep; the deadline, not a timer, bounds its time.
      subscribeDuration: () => new Pollable(),
    },
    "wasi:clocks/wall-clock": {
      now: () => {
        const ms = Date.now();
        return { seconds: BigInt(Math.floor(ms / 1000)), nanoseconds: (ms % 1000) * 1e6 };
      },
    },
    "wasi:filesystem/preopens": { getDirectories: () => [] },
    "wasi:filesystem/types": { Descriptor },
    "wasi:io/error": { Error: WasiError },
    "wasi:io/poll": { Pollable, poll: (list: unknown[]) => Uint32Array.from(list.keys()) },
    "wasi:io/streams": { InputStream, OutputStream },
    "wasi:random/insecure-seed": {
      // A constant seed would make QuickJS hash seeds predictable and let a verb flood object-key hashes.
      insecureSeed: () => [...crypto.getRandomValues(new BigUint64Array(2))] as [bigint, bigint],
    },
    "wasi:random/random": {
      getRandomBytes: (n: bigint) => crypto.getRandomValues(new Uint8Array(Number(n))),
      getRandomU64: () => crypto.getRandomValues(new BigUint64Array(1))[0],
    },
  } satisfies Record<string, Record<string, unknown>>;
}
