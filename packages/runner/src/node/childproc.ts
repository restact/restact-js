// The child-process executor (ADR 0023 section 7): one slot is one process of the host's own runtime, speaking the line
// protocol of childwire.ts. The scheduler ends it with SIGKILL at the deadline, which is what stops a verb that no
// interrupt can reach, and replaces it. A slot is a whole process, so the pool's default size there is smaller than a
// thread pool's.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Executor, ExecutorExit, ExecutorFactory, WorkerJob } from "../scheduler.ts";
import { childEnv } from "./childEnv.ts";
import { decode, encode, MAX_LINE_BYTES } from "./childwire.ts";
import { bundlerError, codeExt, here } from "./located.ts";

// Resolved on use, not at load, so a bundled host reaches checkChildSupport's named refusal instead of failing on import.
// An unknown own location (a CJS bundle) gives an empty path, which checkChildSupport refuses first.
const entry = (): string => {
  const base = here();
  return base === undefined ? "" : fileURLToPath(new URL(`./childslot${codeExt(base)}`, base));
};
const root = (): string => fileURLToPath(new URL("../..", here())); // the runner package: its files are all a child reads

export type ChildConfig = { memoryCeiling: number; maxTicks: number | undefined };

const isDeno = (): boolean => (globalThis as { Deno?: unknown }).Deno !== undefined;

// The command that starts a slot. Deno gets the least it needs: the package's files, and no environment,
// network, write, run or ffi. --no-config keeps a deno.json above the package (import map, lock, unstable flags) from
// reaching the child, which looks upward from the package's directory. Bun has no permission flags.
export function childCommand(cfg: ChildConfig, script: string = entry()): [string, string[]] {
  const arg = JSON.stringify({ ...cfg, ppid: process.pid });
  return isDeno()
    ? [
        process.execPath,
        [
          "run",
          "--no-prompt",
          "--no-config",
          "--no-lock",
          "--no-remote",
          `--allow-read=${root()}`,
          script,
          arg,
        ],
      ]
    : [process.execPath, [script, arg]];
}

// In a `deno compile` or `bun build --compile` executable process.execPath is the application, not a runtime, and the
// package's files are not on disk, so a slot would start a second copy of the host with the slot's arguments. A compiled
// application can still see the files when they sit outside its compile root, so the executable's name is checked too.
export function checkChildSupport(file?: string, execPath: string = process.execPath): void {
  const runtime = /^(deno|bun|node)(\.exe)?$/i.test(basename(execPath.replaceAll("\\", "/")));
  // Under a real runtime a missing entry or an unknown own location is a bundler's doing; under an application's own name
  // it is a compiled executable.
  if (runtime && file === undefined && here() === undefined)
    throw bundlerError("the runner's own location is unknown");
  const entryFile = file ?? entry();
  if (runtime && !existsSync(entryFile)) throw bundlerError(entryFile);
  if (!runtime)
    throw new Error(
      `createPool starts its slots from the runner package's files and the host's own runtime (${execPath}); a compiled executable (deno compile, bun build --compile) is not supported`,
    );
}

// What the executor needs of a process, so Deno's own spawn and node:child_process sit behind one shape.
export type Proc = {
  write(line: string): void;
  kill(): void; // SIGKILL, and the end of the pipes
  onData(cb: (chunk: Uint8Array) => void): void;
  onExit(cb: () => void): void;
  onError(cb: (message: string) => void): void;
};

type DenoProcess = {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  status: Promise<unknown>;
  kill(signal: "SIGKILL"): void;
};
type DenoNamespace = {
  Command: new (
    file: string,
    o: {
      args: string[];
      cwd: string;
      env: Record<string, string>;
      clearEnv: boolean;
      stdin: "piped";
      stdout: "piped";
      stderr: "piped";
    },
  ) => { spawn(): DenoProcess };
};

const utf8 = new TextEncoder();
const noop = () => {};

// node:child_process on Deno reads NODE_V8_COVERAGE from the host's environment on every spawn, which the least
// permissions refuse, so Deno spawns through its own API with a cleared environment.
function spawnDeno(file: string, args: string[]): Proc {
  const deno = (globalThis as unknown as { Deno: DenoNamespace }).Deno;
  const p = new deno.Command(file, {
    args,
    cwd: root(),
    env: childEnv() as Record<string, string>,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = p.stdin.getWriter();
  const drain = async (s: ReadableStream<Uint8Array>, cb: (c: Uint8Array) => void) => {
    const r = s.getReader();
    try {
      for (;;) {
        const { done, value } = await r.read();
        if (done) return;
        cb(value);
      }
    } catch {
      // the pipe closed under a kill
    }
  };
  let onData: (c: Uint8Array) => void = noop;
  let onExit: () => void = noop;
  const out = drain(p.stdout, (c) => onData(c));
  void drain(p.stderr, noop); // never read: an unread pipe would block the child
  // The exit is reported once what the child wrote before it has been read.
  void p.status.then(
    () => out.then(() => onExit()),
    () => onExit(),
  );
  return {
    write: (line) => void writer.write(utf8.encode(line)).catch(noop),
    kill: () => {
      try {
        p.kill("SIGKILL");
      } catch {
        // already gone
      }
      void writer.close().catch(noop);
    },
    onData: (cb) => {
      onData = cb;
    },
    onExit: (cb) => {
      onExit = cb;
    },
    onError: noop,
  };
}

function spawnNode(file: string, args: string[]): Proc {
  // The undefined key stops Node's spawn from copying NODE_V8_COVERAGE in; the host's environment is not inherited.
  const p = spawn(file, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv({ NODE_V8_COVERAGE: undefined }),
    cwd: root(),
    shell: false,
  });
  const { stdin, stdout, stderr } = p;
  if (!stdin || !stdout || !stderr) throw new Error("the child process did not start");
  for (const s of [stdin, stdout, stderr]) s.on("error", noop);
  stderr.on("data", noop); // never read: an unread pipe would block the child
  return {
    write: (line) => void stdin.write(line),
    kill: () => {
      try {
        p.kill("SIGKILL");
      } catch {
        // already gone
      }
      stdin.destroy();
    },
    onData: (cb) => stdout.on("data", cb),
    onExit: (cb) => p.on("exit", cb),
    onError: (cb) => p.on("error", (e: Error) => cb(e.message)),
  };
}

export function createChildFactory(cfg: ChildConfig): ExecutorFactory {
  return {
    start(): Executor {
      const [file, args] = childCommand(cfg);
      // The host's own environment (secrets among it) is not inherited, and cwd is the package, not the host's directory.
      // Deno's config lookup is switched off by flag, since it searches upward from the package.
      return child(isDeno() ? spawnDeno(file, args) : spawnNode(file, args));
    },
  };
}

// Exported for the framing tests, which drive it with a fake process.
export function child(proc: Proc): Executor {
  let onMsg: ((m: unknown) => void) | undefined;
  let onExit: ((e: ExecutorExit) => void) | undefined;
  let up!: () => void;
  let gone!: () => void;
  const ready = new Promise<void>((r) => {
    up = r;
  });
  const ended = new Promise<void>((r) => {
    gone = r;
  });
  let first = true;
  let ending = false; // the scheduler asked for the end: the exit that follows is not a loss
  let reported = false;
  const report = (e: ExecutorExit) => {
    if (ending || reported) return;
    reported = true;
    onExit?.(e);
  };

  const deliver = (m: unknown) => {
    if (ending) return;
    // Ready is only a first message that is a ready; any other first message leaves it unresolved, so the scheduler
    // still counts the process as started but a later breach is a failed start.
    if (first && typeof m === "object" && m !== null && (m as { t?: unknown }).t === "ready") up();
    first = false;
    onMsg?.(m);
  };

  // Lines are split on bytes, so a multi-byte character cut by a chunk is never decoded early.
  let parts: Uint8Array[] = [];
  let size = 0;
  let overflowed = false;
  proc.onData((raw) => {
    if (overflowed) return;
    const chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    let from = 0;
    for (;;) {
      const nl = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, nl < 0 ? chunk.length : nl);
      size += piece.length;
      if (size > MAX_LINE_BYTES) {
        // A hostile or broken child: the message is not an object, so the scheduler breaches and replaces it.
        overflowed = true;
        parts = [];
        deliver("line too long");
        return;
      }
      parts.push(piece);
      if (nl < 0) return;
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      let m: unknown;
      try {
        m = decode(line);
      } catch {
        m = "unreadable";
      }
      deliver(m);
      from = nl + 1;
    }
  });
  proc.onError((message) => {
    report({ cause: "error", message });
    gone(); // no process exists to wait for
  });
  proc.onExit(() => {
    report({ cause: "exit" });
    gone();
  });

  return {
    reusable: true,
    ready,
    ended,
    send: (job: WorkerJob) => {
      const { wasm, ...rest } = job;
      // The compiled modules stay in the host: a process compiles its own.
      const wasmBody = wasm && (({ mods: _, ...w }) => w)(wasm);
      proc.write(`${encode({ t: "job", ...rest, wasm: wasmBody })}\n`);
    },
    onMessage: (cb) => {
      onMsg = cb;
    },
    onExit: (cb) => {
      onExit = cb;
    },
    reply: (id, r) => {
      if (ending) return;
      proc.write(`${encode({ t: "reply", id, r })}\n`);
    },
    end: () => {
      ending = true;
      proc.kill();
    },
  };
}
