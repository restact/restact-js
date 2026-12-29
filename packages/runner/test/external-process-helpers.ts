// The server program (fixtures/external/server-process.ts) started and ended by a test (ADR 0042 X6): the loss rows of
// the Hono app and of miniflare.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Spawned } from "../src/node/process/spawn.ts";
import { liveGates } from "./external-e2e-helpers.ts";
import { until, within } from "./external-server-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";

// Promise.withResolvers is not in the type check's lib.
export function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const PROGRAM = join(import.meta.dirname, "fixtures/external/server-process.ts");

// A process id can be given to another process, so a process is named by its id and its start time.
const startTime = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
};

// The server program, in a process group of its own.
export async function startServer(
  socketPath: string,
  report: "contained" | "uncontained" | "live",
) {
  // The program gets no setting of the test run. A live start alone gets the two gates, and only where both are set.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("RESTACT_")),
  );
  if (report === "live") Object.assign(env, liveGates());
  const proc: ChildProcess = spawn(process.execPath, [PROGRAM, socketPath, "4", "6", report], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const children = new Map<number, string | undefined>();
  const jobs: number[] = [];
  const listening = deferred();
  const closing = deferred();
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    stderr += d;
  });
  createInterface({ input: proc.stdout as NodeJS.ReadableStream }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.child !== undefined) children.set(m.child, startTime(m.child));
    if (m.job !== undefined) jobs.push(m.job);
    if (m.listening) listening.resolve();
    if (m.closing) closing.resolve();
  });
  let running = true;
  const exited = new Promise<number | string | null>((resolve) => {
    proc.on("close", (code, signal) => {
      running = false;
      resolve(signal ?? code);
    });
  });
  const alive = (pid: number) => {
    const at = children.get(pid);
    return at !== undefined && startTime(pid) === at;
  };
  const server = {
    proc,
    children,
    jobs,
    closing: closing.promise,
    exited,
    running: () => running,
    alive,
    // Every child it reported is gone, its spares too.
    childrenGone: () =>
      until("the server's children to be gone", () => ![...children.keys()].some(alive), 10_000),
    async end(): Promise<void> {
      if (running) {
        try {
          process.kill(-(proc.pid as number), "SIGKILL");
        } catch {
          // already gone
        }
      }
      await within("the server process to close", exited, 5_000);
      await reapAll(
        [...children.keys()].map(
          (pid) =>
            ({
              // A child can be reaped between the check and the signal, and a throw here would hide the row's result.
              killGroup: () => {
                try {
                  if (alive(pid)) process.kill(-pid, "SIGKILL");
                } catch {
                  // already gone
                }
              },
              exited: until(`child ${pid} to be gone`, () => !alive(pid), 5_000),
            }) as unknown as Spawned,
        ),
      );
    },
  };
  try {
    await within(
      "the server process to listen",
      Promise.race([
        listening.promise,
        exited.then((e) => assert.fail(`the server process ended (${e}): ${stderr}`)),
      ]),
      // A live start runs the growing proof first.
      report === "live" ? 60_000 : 20_000,
    );
  } catch (e) {
    await server.end();
    throw e;
  }
  return server;
}
export type Server = Awaited<ReturnType<typeof startServer>>;
