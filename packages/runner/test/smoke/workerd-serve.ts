// Runs a worker inside the pinned `workerd` binary (bare, no wrangler); shared by the runner and core smokes.
// workerd runs no TypeScript, so each `.ts` module is stripped of types and served under its own path.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// The package's bin is a node shim that hides the real pid; run the platform binary it wraps.
// Resolved from this file, so a caller in another package needs no workerd dependency of its own.
// shortcut: the package name below covers linux and darwin; Windows (workerd-windows-64, .exe) is not handled.
const req = createRequire(createRequire(import.meta.url).resolve("workerd/package.json"));
export const bin = req.resolve(
  `@cloudflare/workerd-${process.platform}-${process.arch === "x64" ? "64" : process.arch}/bin/workerd`,
);

export type WorkerdOptions = {
  /** Passes --experimental, which the workerLoader binding needs. */
  experimental?: boolean;
  /** Capnp text for the worker's `bindings = [...]` list, for example `(name = "LOADER", workerLoader = (id = "x"))`. */
  bindings?: string;
  /** One bound for startup and the checks; default 120 s. */
  timeoutMs?: number;
  /** Capnp text of further services, comma-separated, each (name = "x", worker = (...)); they may embed any file under root. */
  services?: string;
  /** Name of a service from `services` that becomes the main worker's globalOutbound, so its fetch can reach loopback. */
  globalOutbound?: string;
  /** Paths under root to copy beside the main modules, for the further services to embed. */
  files?: string[];
};

// `modules` are paths under `root`; the first is the worker entry (workerd treats every export of it as a handler).
// Returns the exit code: 0 when `use(port)` resolves true.
export async function withWorkerd(
  root: string,
  modules: [string, "esModule" | "wasm" | "data" | "json"][],
  use: (port: number, signal: AbortSignal) => Promise<boolean>,
  options: WorkerdOptions = {},
): Promise<number> {
  const tmp = mkdtempSync(join(tmpdir(), "restact-workerd-"));
  try {
    for (const rel of [...modules.map(([m]) => m), ...(options.files ?? [])]) {
      const to = join(tmp, rel);
      mkdirSync(dirname(to), { recursive: true });
      if (rel.endsWith(".ts"))
        writeFileSync(to, stripTypeScriptTypes(readFileSync(join(root, rel), "utf8")));
      else cpSync(join(root, rel), to);
    }
    // Port 0: workerd picks a free port and reports it on the control fd, so no port is guessed here.
    writeFileSync(
      join(tmp, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    compatibilityDate = "2026-10-01",
    modules = [${modules.map(([n, t]) => `(name = "${n}", ${t} = embed "${n}")`).join(", ")}],
    bindings = [${options.bindings ?? ""}],${
      options.globalOutbound
        ? `
    globalOutbound = "${options.globalOutbound}",`
        : ""
    }
  ))${options.services ? `, ${options.services}` : ""}],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`,
    );

    const signal = AbortSignal.timeout(options.timeoutMs ?? 120_000); // one bound for startup and the checks
    const child = spawn(
      bin,
      [
        "serve",
        ...(options.experimental ? ["--experimental"] : []),
        "--control-fd=3",
        join(tmp, "config.capnp"),
      ],
      {
        stdio: ["ignore", "inherit", "inherit", "pipe"],
        signal,
      },
    );
    const failed = new Promise<never>((_, rej) => {
      child.once("error", rej);
      child.once("exit", (c, s) => rej(new Error(`workerd exited early (code ${c}, signal ${s})`)));
    });
    failed.catch(() => {}); // surfaced through the race below; this stops an unhandled rejection after kill
    try {
      const port = await Promise.race([
        failed,
        (async () => {
          for await (const line of createInterface({
            input: child.stdio[3] as NodeJS.ReadableStream,
          })) {
            const m = JSON.parse(line) as { event: string; port?: number };
            if (m.event === "listen") return m.port as number;
          }
          throw new Error("workerd closed its control fd without listening");
        })(),
      ]);
      return (await Promise.race([failed, use(port, signal)])) ? 0 : 1;
    } finally {
      child.kill();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
