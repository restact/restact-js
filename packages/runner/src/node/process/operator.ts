// One run of an operator's `end` command (ADR 0024 section 8), with no shell of the host's. It always settles: a command
// that cannot be killed is left, and counted by its process group until the group is empty.
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { OperatorLauncher } from "../../process/options.ts";
import { END_POLL_MS } from "../../process/proof.ts";

export type EndRun =
  | {
      k: "exited";
      code: number | null;
      signal: string | null;
      startedAtMs: number;
      atMs: number;
      stderrHead: string;
    }
  | { k: "not-started"; errno: string }
  | { k: "left"; pid: number } // the bound passed and the command's group still has a member, killed or not
  | { k: "full" }; // two commands are left already, so none was started

// The commands left behind for one slot, or for one canary, by process group.
export type EndsLeft = Set<number>;

const LEFT_MAX = 2;
const STDERR_MAX_BYTES = 4096;
const DRAIN_MS = 200;
// How long after the abort a group may take to empty before the command counts as left.
const ABORTED_WAIT_MS = 200;

const errnoOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "EIO";

// ESRCH alone means the group is gone: success and EPERM both mean a member is left.
function hasMember(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (e) {
    return errnoOf(e) !== "ESRCH";
  }
}

const killOwnGroup = (group: number): void => {
  process.kill(-group, "SIGKILL");
};

export function runEnd(
  options: {
    end: readonly string[];
    env: OperatorLauncher["env"];
    id: string;
    keepStderr: boolean;
    left: EndsLeft;
    kill?: (group: number) => void; // a seam for tests; it throws as process.kill does
  },
  signal: AbortSignal,
): Promise<EndRun> {
  // Own members only: a value on Object.prototype never becomes the kill.
  const o = Object.assign(Object.create(null) as typeof options, options);
  for (const group of o.left) if (!hasMember(group)) o.left.delete(group);
  if (o.left.size >= LEFT_MAX) return Promise.resolve({ k: "full" });
  const [file, ...args] = o.end.map((w) => w.replaceAll("{id}", o.id));
  if (file === undefined) throw new Error("restact: internal error: an empty end command");
  const startedAtMs = Date.now();
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn(file, args, {
      cwd: "/",
      // No prototype: Node copies inherited names into a child's environment. An undefined NODE_V8_COVERAGE keeps Node
      // from adding the variable itself.
      env: Object.assign(
        Object.create(null) as NodeJS.ProcessEnv,
        { NODE_V8_COVERAGE: undefined },
        o.env,
      ),
      detached: true,
      stdio: ["ignore", "ignore", o.keepStderr ? "pipe" : "ignore"],
      shell: false,
    });
  } catch (e) {
    return Promise.resolve({ k: "not-started", errno: errnoOf(e) });
  }
  return new Promise<EndRun>((resolve) => {
    const { pid, stderr } = proc;
    if (pid === undefined) {
      proc.once("error", (e) => {
        stderr?.destroy();
        resolve({ k: "not-started", errno: errnoOf(e) });
      });
      return;
    }
    proc.on("error", () => {});
    // A command still running never keeps the host alive: whoever waits for it holds a timer of its own.
    proc.unref();
    const head: Buffer[] = [];
    let kept = 0;
    stderr?.on("error", () => {});
    stderr?.on("data", (chunk: Buffer) => {
      const part = chunk.subarray(0, STDERR_MAX_BYTES - kept);
      if (part.length === 0) return;
      head.push(Buffer.from(part));
      kept += part.length;
    });
    (stderr as Socket | null)?.unref();

    let done = false;
    let aborted = false;
    let exit: { code: number | null; signal: string | null; atMs: number } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (r: EndRun): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      stderr?.destroy();
      resolve(r);
    };
    const exited = (x: NonNullable<typeof exit>): EndRun => ({
      k: "exited",
      code: x.code,
      signal: x.signal,
      startedAtMs,
      atMs: x.atMs,
      stderrHead: Buffer.concat(head).toString("utf8"),
    });
    const onAbort = (): void => {
      if (exit !== undefined || done) return;
      aborted = true;
      try {
        (o.kill ?? killOwnGroup)(pid);
      } catch {
        // Refused or gone: the group is looked at below either way.
      }
      const until = Date.now() + ABORTED_WAIT_MS;
      const look = (): void => {
        const member = hasMember(pid);
        if (!member && exit !== undefined) {
          settle(exited(exit));
        } else if (Date.now() < until) {
          timer = setTimeout(look, END_POLL_MS);
        } else if (member) {
          o.left.add(pid);
          settle({ k: "left", pid });
        } else {
          // Gone with its exit not yet reported: never an exit of 0.
          settle(exited({ code: null, signal: "SIGKILL", atMs: Date.now() }));
        }
      };
      look();
    };
    proc.once("exit", (code, sig) => {
      const x = { code, signal: sig, atMs: Date.now() };
      exit = x;
      if (aborted) return;
      if (hasMember(pid)) o.left.add(pid);
      if (!stderr) return settle(exited(x));
      // A member that holds the pipe cannot hold the answer; the immediate runs after the loop's next read of it.
      const finish = (): void => settle(exited(x));
      timer = setTimeout(() => setImmediate(finish), DRAIN_MS);
      proc.once("close", finish);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
