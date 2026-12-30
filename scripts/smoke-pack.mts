// Packs the workspace packages and serves a verb from them in a fresh project outside the workspace, so a
// missing file, an undeclared dependency or a workspace: range shows up as it would for a consumer.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreCopies } from "./core-copies.mts";

export type App = "hono" | "express" | "process-pool";
export type Stage = "pack" | "manifest" | "install" | "import" | "start" | "deploy" | "invoke";
export type Tarballs = ReadonlyMap<string, string>;

export class SmokeError extends Error {
  readonly stage: Stage;
  constructor(stage: Stage, message: string) {
    super(message);
    this.name = "SmokeError";
    this.stage = stage;
  }
}

const root = join(import.meta.dirname, "..");
const PORTS: Record<App, number> = { hono: 8787, express: 8788, "process-pool": 8789 };
const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];
const PNPM_MS = 180_000;
const IMPORT_MS = 30_000;
const START_MS = 30_000;
// The process pool's startup proof runs before the server listens.
const PROOF_START_MS = 120_000;
const HTTP_MS = 10_000;

type Manifest = { name: string; exports?: Record<string, unknown> } & Record<string, unknown>;

// What the process holds live. A signal or a normal exit kills the groups and removes the dirs synchronously,
// so a cancelled run leaves no server on the port and no temp project.
const children = new Set<Child>();
const dirs = new Set<string>();
let hooked = false;
// Retries the whole removal, because a pnpm still writing can add a file after rmSync listed the tree. A dir that
// still fails stays in `dirs` for the exit handler. One failing dir must not skip the others or the kills, and
// an exit handler must not throw.
function remove(dir: string): void {
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      dirs.delete(dir);
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
function cleanup(): void {
  for (const c of children) c.killGroup();
  for (const d of dirs) remove(d);
}
// Registered on first use, so importing this module has no side effect. The exit handler alone does not run on
// a signal, hence process.exit.
function hook(): void {
  if (hooked) return;
  hooked = true;
  // First, so a handler that deletes the tree under a live pnpm cannot run before the kills.
  process.prependListener("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => process.exit(1));
  // A failed write to a closed stdout or stderr must run the exit handlers. Unhandled under node --test, an EPIPE
  // from the reporter ends the process without them, and one from a test leaves the process running with its
  // children.
  for (const s of [process.stdout, process.stderr]) s.on("error", () => process.exit(1));
}

const killTree = (pid: number | undefined): void => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {} // ESRCH: the group is already gone
};

// One pnpm store per process, so installs share downloads and the user's store is never written.
let store: string | undefined;
function storeDir(): string {
  if (!store) {
    store = mkdtempSync(join(tmpdir(), "restact-store-"));
    dirs.add(store);
  }
  return store;
}

export async function packAll(dest: string): Promise<Tarballs> {
  hook();
  const out = new Map<string, string>();
  const packageDirs = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const dir of packageDirs) {
    const cwd = join(root, "packages", dir);
    const name = (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Manifest).name;
    const to = join(dest, dir);
    try {
      await run("pack", "pnpm", ["pack", "--pack-destination", to], cwd, PNPM_MS);
    } catch (e) {
      if (e instanceof SmokeError) throw new SmokeError("pack", `${name}: ${e.message}`);
      throw e;
    }
    out.set(name, join(to, readdirSync(to)[0] ?? ""));
  }
  return out;
}

// A child in its own process group, so a kill takes pnpm's helpers with it.
class Child {
  readonly proc: ChildProcess;
  readonly exited: Promise<void>;
  private text = "";
  done = false;
  failed = false;
  constructor(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
    this.proc = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    children.add(this);
    for (const s of [this.proc.stdout, this.proc.stderr]) s?.on("data", (d) => (this.text += d));
    this.exited = new Promise((ok) => {
      this.proc.once("error", (e) => {
        this.text += String(e);
        this.failed = true;
        this.done = true;
        ok();
      });
      this.proc.once("close", () => {
        this.done = true;
        children.delete(this);
        ok();
      });
    });
  }
  get output(): string {
    return this.text;
  }
  // How the child ended, for an error message.
  get ended(): string {
    if (this.failed) return "could not start";
    return this.proc.signalCode ? `was killed by ${this.proc.signalCode}` : `exited ${this.code}`;
  }
  get code(): number | null {
    return this.proc.exitCode;
  }
  killGroup(): void {
    if (!this.done) killTree(this.proc.pid);
  }
  async kill(): Promise<void> {
    this.killGroup();
    // A descendant that outlives the kill can hold the pipes open and stall "close".
    this.proc.stdout?.destroy();
    this.proc.stderr?.destroy();
    await this.exited;
  }
}

// Runs a child to completion under a deadline; a non-zero exit or a timeout is the stage's failure.
async function run(
  stage: Stage,
  cmd: string,
  args: string[],
  cwd: string,
  ms: number,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const c = new Child(cmd, args, cwd, env);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void c.kill();
  }, ms);
  await c.exited;
  clearTimeout(timer);
  // A zero exit past the deadline still fails: a descendant held the pipes open until the kill.
  if (timedOut || c.code !== 0) {
    const how = timedOut ? `timed out after ${ms} ms` : c.ended;
    throw new SmokeError(stage, `${cmd} ${args.join(" ")} ${how}\n${c.output}`);
  }
}

const tarFile = (tgz: string, file: string) =>
  spawnSync("tar", ["-xzOf", tgz, file], { encoding: "utf8" }).stdout;

// A workspace: range in a packed manifest is unresolvable outside the workspace.
function manifest(tarballs: Tarballs): void {
  for (const [name, tgz] of tarballs) {
    const m = JSON.parse(tarFile(tgz, "package/package.json")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const f of DEPENDENCY_FIELDS)
      for (const [dep, range] of Object.entries(m[f] ?? {}))
        if (range.startsWith("workspace:"))
          throw new SmokeError("manifest", `${name}: ${f}.${dep} is ${range}`);
  }
}

// The root's minimumReleaseAge* settings, copied line by line (a key, its indented lines and "- " list items) so
// the consumer follows the same cooldown and its exceptions without a YAML parser. Blank and comment lines
// neither end a key nor are copied.
export function cooldown(text: string): string {
  const out: string[] = [];
  let inKey = false;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^minimumReleaseAge\w*:/.test(line)) inKey = true;
    else if (!/^(\s+\S|- )/.test(line)) inKey = false;
    if (inKey) out.push(line);
  }
  if (!out.some((l) => /^minimumReleaseAge: +\d+( +#.*)?\s*$/.test(l)))
    throw new SmokeError("install", "pnpm-workspace.yaml sets no numeric minimumReleaseAge");
  return `${out.join("\n")}\n`;
}

// hoist: false and a virtual store outside the project keep a package from importing what the app installed.
// The @restact registry points at a closed port, so an unsatisfied @restact dependency fails instead of resolving
// on npm.
async function install(app: App, tarballs: Tarballs, dir: string): Promise<void> {
  const example = join(root, "examples", `${app}-node`);
  const ex = JSON.parse(readFileSync(join(example, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const dependencies: Record<string, string> = {};
  for (const [dep, v] of Object.entries(ex.dependencies))
    if (!dep.startsWith("@restact/")) dependencies[dep] = v;
  for (const [name, tgz] of tarballs) dependencies[name] = `file:${tgz}`;
  mkdirSync(join(dir, "src"), { recursive: true });
  copyFileSync(join(example, "src/server.ts"), join(dir, "src/server.ts"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "smoke", private: true, type: "module", dependencies }),
  );
  writeFileSync(join(dir, ".npmrc"), "@restact:registry=http://127.0.0.1:9/\n");
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    `${cooldown(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"))}hoist: false\nvirtualStoreDir: ../vstore\nfetchRetries: 2\nfetchRetryMintimeout: 100\nfetchRetryMaxtimeout: 1000\nstoreDir: ${storeDir()}\n`,
  );
  await run("install", "pnpm", ["install", "--ignore-scripts"], dir, PNPM_MS);
}

// No ambient environment for the code under test; node needs nothing but its own path.
const bareEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "" });

// Imports every exports key of every package by name, from the project, in one child.
async function importAll(tarballs: Tarballs, dir: string): Promise<void> {
  // gen/integrity.js is not an exports entry, so it is read by path. The wasm pairs and the JSPI builds load
  // lazily (the JSPI builds only in workerd's child isolate), so only their hashes show a file missing from the tarball.
  const script = `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const gen = "node_modules/@restact/runner/gen/";
const integrity = await import(pathToFileURL(gen + "integrity.js").href);
for (const label of ["default", "wasmCompiler", "wasmRunner", "jspiRunner", "wasmRunnerJspi"]) {
  const files = Object.entries(integrity[label] ?? {});
  if (files.length === 0) throw new Error("gen/integrity.js: the " + label + " map is missing or empty");
  for (const [file, sha] of files) {
    let bytes;
    try { bytes = readFileSync(gen + file); } catch { throw new Error("gen/" + file + " is missing"); }
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("gen/" + file + " does not match its hash");
  }
}
const glues = {
  glue: "js_runner.js",
  wasmCompilerGlue: "wasm_compiler/wasm_compiler.js",
  wasmRunnerGlue: "wasm_runner/wasm_runner.js",
  jspiRunnerGlue: "js_runner_jspi/js_runner_jspi.js",
  wasmRunnerJspiGlue: "wasm_runner_jspi/wasm_runner_jspi.js",
};
for (const [label, file] of Object.entries(glues)) {
  let bytes;
  try { bytes = readFileSync(gen + file); } catch { throw new Error("gen/" + file + " is missing"); }
  if (createHash("sha256").update(bytes).digest("hex") !== integrity[label]) throw new Error("gen/" + file + " does not match its hash");
}
for (const name of ${JSON.stringify([...tarballs.keys()])}) {
  const m = JSON.parse(readFileSync("node_modules/" + name + "/package.json", "utf8"));
  for (const key of Object.keys(m.exports)) await import(key === "." ? name : name + key.slice(1));
}`;
  writeFileSync(join(dir, "import-all.mjs"), script);
  await run("import", process.execPath, ["import-all.mjs"], dir, IMPORT_MS, bareEnv());
  // The maps say which modules must be there; this says that none of the cores is there twice.
  const copies = coreCopies(join(dir, "node_modules/@restact/runner"));
  if (copies.length > 0) throw new SmokeError("import", copies.join("\n"));
}

const free = (port: number) =>
  new Promise<void>((ok, fail) => {
    const s = createServer();
    s.once("error", (e) => fail(new SmokeError("start", `port ${port} is not free: ${e.message}`)));
    s.listen(port, "127.0.0.1", () => s.close(() => ok()));
  });

const listening = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      ok(true);
    });
    s.once("error", () => ok(false));
  });

// Resolves the bearer token once the server prints it and the port accepts; fails if the child dies first.
async function start(server: Child, port: number, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (server.done) throw new SmokeError("start", `server ${server.ended}\n${server.output}`);
    const token = /TOKEN=(\S+)/.exec(server.output)?.[1];
    if (token && (await listening(port))) return token;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new SmokeError("start", `no TOKEN and open port within ${ms} ms\n${server.output}`);
}

// A process pool that started is not enough: its report has to say that it is contained and that the reach was tested.
export function judgeStart(output: string): void {
  let report: { preset?: unknown; reach?: unknown; uncontained?: unknown } | undefined;
  const lines = [...output.matchAll(/^CONTAINMENT=(.*)$/gm)];
  try {
    if (lines.length === 1) report = JSON.parse(lines[0]?.[1] ?? "") ?? undefined;
  } catch {} // not JSON
  if (report?.preset !== "bubblewrap" || report.reach !== "test" || report.uncontained !== false)
    throw new SmokeError("start", `not a tested bubblewrap pool\n${output}`);
}

const call = (url: string, init: RequestInit & { token?: string } = {}) =>
  fetch(url, {
    ...init,
    headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...init.headers },
    signal: AbortSignal.timeout(HTTP_MS),
  });

async function deploy(base: string, token: string): Promise<void> {
  const url = `${base}/modules?verb=demo:greet&kind=function`;
  const init = {
    method: "POST",
    body: 'function invoke(input) { return "hello, " + input; }',
    headers: { "content-type": "text/javascript" },
  };
  const anon = await call(url, init);
  if (anon.status !== 401)
    throw new SmokeError("deploy", `unauthenticated deploy answered ${anon.status}, wanted 401`);
  // The verb's anchor object comes first (ADR 0027 strict binding), made by the same caller.
  const anchor = await call(`${base}/demo`, {
    method: "PUT",
    body: "{}",
    headers: { "content-type": "application/json" },
    token,
  });
  if (!anchor.ok)
    throw new SmokeError("deploy", `anchor PUT answered ${anchor.status}: ${await anchor.text()}`);
  const res = await call(url, { ...init, token });
  if (!res.ok) throw new SmokeError("deploy", `deploy answered ${res.status}: ${await res.text()}`);
}

async function invoke(base: string, token: string): Promise<void> {
  const res = await call(`${base}/demo:greet?input=smoke`, { token });
  const body = await res.text();
  if (res.status !== 200 || body !== "hello, smoke")
    throw new SmokeError(
      "invoke",
      `answered ${res.status} ${JSON.stringify(body)}, wanted 200 "hello, smoke"`,
    );
}

export async function smoke(app: App, tarballs: Tarballs): Promise<void> {
  hook();
  const tmp = mkdtempSync(join(tmpdir(), "restact-smoke-"));
  dirs.add(tmp);
  const dir = join(tmp, "app");
  const port = PORTS[app];
  const base = `http://127.0.0.1:${port}/restact/act`;
  let stage: Stage = "manifest";
  let server: Child | undefined;
  try {
    manifest(tarballs);
    stage = "install";
    await install(app, tarballs, dir);
    stage = "import";
    await importAll(tarballs, dir);
    stage = "start";
    await free(port);
    server = new Child(process.execPath, ["src/server.ts"], dir, bareEnv());
    const token = await start(server, port, app === "process-pool" ? PROOF_START_MS : START_MS);
    if (app === "process-pool") judgeStart(server.output);
    stage = "deploy";
    await deploy(base, token);
    stage = "invoke";
    await invoke(base, token);
  } catch (e) {
    const err = e instanceof SmokeError ? e : new SmokeError(stage, describe(e));
    // The server's own output usually says why a request failed or never answered.
    if (server && (stage === "deploy" || stage === "invoke")) err.message += `\n${server.output}`;
    throw err;
  } finally {
    await server?.kill();
    remove(tmp);
  }
}

const describe = (e: unknown): string =>
  e instanceof Error ? `${e.message}${e.cause ? `: ${String(e.cause)}` : ""}` : String(e);
