// node test/smoke/workerd.ts : runs the smoke inside the pinned `workerd` binary (bare, no wrangler).
// workerd runs no TypeScript, so each src/ file is stripped of types and served under its own path.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The package's bin is a node shim that hides the real pid; run the platform binary it wraps.
// shortcut: linux and darwin on x64 and arm64 only (the platforms workerd ships), no musl variant.
const req = createRequire(createRequire(import.meta.url).resolve("workerd/package.json"));
const bin = req.resolve(
  `@cloudflare/workerd-${process.platform}-${process.arch === "x64" ? "64" : process.arch}/bin/workerd`,
);
const root = mkdtempSync(join(tmpdir(), "restact-workerd-"));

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

const port = await new Promise<number>((res) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => res(p));
  });
});
writeFileSync(
  join(root, "config.capnp"),
  `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    compatibilityDate = "2026-10-01",
    modules = [${modules.map(([n, t]) => `(name = "${n}", ${t} = embed "${n}")`).join(", ")}],
  ))],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
`,
);

// An observation for #44, not a check: ps may be absent or denied.
const rss = (p: ChildProcess) => {
  try {
    return execFileSync("ps", ["-o", "rss=", "-p", String(p.pid)])
      .toString()
      .trim();
  } catch {
    return "unavailable";
  }
};
const child = spawn(bin, ["serve", join(root, "config.capnp")], {
  stdio: ["ignore", "inherit", "inherit"],
});
let code = 1;
try {
  let res: Response | undefined;
  for (let i = 0; i < 100 && !res; i++) {
    try {
      res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(60_000) });
    } catch {
      if (child.exitCode !== null) throw new Error(`workerd exited ${child.exitCode}`);
      await new Promise((r) => setTimeout(r, 100)); // not listening yet
    }
  }
  if (!res) throw new Error("workerd never answered");
  const body = await res.text();
  console.log(body);
  console.log(`workerd rss after smoke (KiB): ${rss(child)}`);
  code = res.ok && !body.includes("FAIL") && body.includes("ok call after overflow works") ? 0 : 1;
} finally {
  child.kill();
  rmSync(root, { recursive: true, force: true });
}
process.exit(code);
