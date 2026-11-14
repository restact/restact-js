// node test/smoke/workerd.ts : runs the smoke inside the pinned `workerd` binary (bare, no wrangler).
// workerd runs no TypeScript, so each src/ file is stripped of types and served under its own path.
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The package's bin is a node shim that hides the real pid; run the platform binary it wraps.
// shortcut: the package name below covers linux and darwin; Windows (workerd-windows-64, .exe) is not handled.
const req = createRequire(createRequire(import.meta.url).resolve("workerd/package.json"));
const bin = req.resolve(
  `@cloudflare/workerd-${process.platform}-${process.arch === "x64" ? "64" : process.arch}/bin/workerd`,
);
const root = mkdtempSync(join(tmpdir(), "restact-workerd-"));
let code = 1;
try {
  const modules: [string, string][] = []; // [module name, capnp type]
  const addTs = (rel: string) => {
    const to = join(root, rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, stripTypeScriptTypes(readFileSync(join(pkg, rel), "utf8")));
    modules.push([rel, "esModule"]);
  };
  const addFile = (rel: string, type: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(pkg, rel), join(root, rel));
    modules.push([rel, type]);
  };
  // The first module is the worker entry: workerd treats every export of it as a handler.
  addFile("test/smoke/worker.js", "esModule");
  for (const f of readdirSync(join(pkg, "src"))) if (f.endsWith(".ts")) addTs(`src/${f}`);
  addTs("test/smoke/checks.ts");
  for (const f of readdirSync(join(pkg, "gen"))) {
    if (f.endsWith(".js")) addFile(`gen/${f}`, "esModule");
    if (f.endsWith(".wasm")) addFile(`gen/${f}`, "wasm");
  }
  // Port 0: workerd picks a free port and reports it on the control fd, so no port is guessed here.
  writeFileSync(
    join(root, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    compatibilityDate = "2026-10-01",
    modules = [${modules.map(([n, t]) => `(name = "${n}", ${t} = embed "${n}")`).join(", ")}],
  ))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`,
  );

  const signal = AbortSignal.timeout(120_000); // one bound for startup and the request
  const child = spawn(bin, ["serve", "--control-fd=3", join(root, "config.capnp")], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
    signal,
  });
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
    const res = await Promise.race([failed, fetch(`http://127.0.0.1:${port}/`, { signal })]);
    const body = await res.text();
    console.log(body);
    code =
      res.ok && !body.includes("FAIL") && body.includes("ok call after overflow works") ? 0 : 1;
  } finally {
    child.kill();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(code);
