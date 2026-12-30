// A Worker bundled as the pinned workerd takes it, and workerd on a config in a directory.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { within } from "../../runner/test/external-server-helpers.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import { bin as WORKERD } from "../../runner/test/smoke/workerd-serve.ts";
import { HONO } from "./harness.ts";

// Neutral platform and no node: shim, so a static import of node: anywhere in the Worker's closure fails the build.
export async function bundleWorker(entry: string): Promise<string> {
  ensureGen();
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["cloudflare:*"],
    alias: {
      "@restact/core": join(import.meta.dirname, "../../core/src/index.ts"),
      hono: join(import.meta.dirname, "../node_modules", HONO),
    },
    logLevel: "silent",
  });
  return out.outputFiles[0]?.text as string;
}

// workerd on dir/config.capnp with that environment and no more. A start that fails leaves no process, and `stop` kills
// it at any point, also while it is starting.
export async function startWorkerd(
  dir: string,
  env: Record<string, string>,
  ms = 20_000,
  stop?: AbortSignal,
) {
  const proc = spawn(WORKERD, ["serve", "--control-fd=3", "config.capnp"], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    ...(stop ? { signal: stop, killSignal: "SIGKILL" as const } : {}),
  });
  let log = "";
  for (const pipe of [proc.stdout, proc.stderr]) {
    pipe?.on("data", (d) => {
      log += d;
    });
  }
  const closed = new Promise<void>((resolve) => {
    proc.on("close", () => resolve());
  });
  const end = async (): Promise<void> => {
    proc.kill("SIGKILL");
    await within("workerd to end", closed, 5_000);
  };
  try {
    const listening = new Promise<number>((resolve, reject) => {
      const control = proc.stdio[3] as NodeJS.ReadableStream;
      createInterface({ input: control }).on("line", (line) => {
        const m = JSON.parse(line) as { event: string; port: number };
        if (m.event === "listen") resolve(m.port);
      });
      proc.once("error", reject);
      closed.then(() => reject(new Error(`workerd ended before it listened: ${log}`)));
    });
    const port = await within("workerd to listen", listening, ms);
    const exit = () => ({ code: proc.exitCode, signal: proc.signalCode });
    return { url: `http://127.0.0.1:${port}`, log: () => log, exit, end };
  } catch (e) {
    await end();
    throw e;
  }
}
