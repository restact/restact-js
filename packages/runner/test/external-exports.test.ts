// What the two public entries of the external executor hold (ADR 0042 X6, Task 10): ./process/server and
// ./workerd/external. The server's own-package check (#991) is in server-export.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Containment as WireContainment } from "../src/external/wire.ts";
import type {
  Containment,
  ExecutorEvent,
  ExecutorServer,
  ServerOptions,
} from "../src/node/external/index.ts";
import { ExecutorServerRefusedError } from "../src/node/external/refusals.ts";
import type {
  ContainmentReport,
  ExecutorEvent as PoolExecutorEvent,
} from "../src/node/process/index.ts";
import type { AppHandler, ExternalDriver, ExternalDriverOptions } from "../src/workerd/external.ts";
import { createExternalHandler } from "../src/workerd/external.ts";
import { PKG } from "./helpers.ts";

const SERVER = "src/node/external/index.ts";
const FRONT = "src/workerd/external.ts";
// A variable specifier, so a missing entry fails the test that needs it and not the whole file.
const load = async (file: string): Promise<Record<string, unknown>> => {
  assert.ok(existsSync(join(PKG, file)), `${file} exists`);
  return import(pathToFileURL(join(PKG, file)).href);
};

test("X6k.01 the server's entry has three values, the same classes as elsewhere", async () => {
  const entry = await load(SERVER);
  assert.deepEqual(Object.keys(entry).sort(), [
    "ExecutorServerRefusedError",
    "ProcessPoolRefusedError",
    "startExecutorServer",
  ]);
  // One class each, so that instanceof holds across both entries.
  const pool = await load("src/node/process/index.ts");
  assert.equal(entry.ProcessPoolRefusedError, pool.ProcessPoolRefusedError);
  assert.equal(entry.ExecutorServerRefusedError, ExecutorServerRefusedError);
});

test("X6k.01 the front's entry has three values", async () => {
  assert.deepEqual(Object.keys(await load(FRONT)).sort(), [
    "ExternalExecutorRefusedError",
    "createExternalDriver",
    "createExternalHandler",
  ]);
});

// Every name an entry's source exports, types included. A star export would hide names from this reading.
function exportedNames(file: string): string[] {
  assert.ok(existsSync(join(PKG, file)), `${file} exists`);
  const text = readFileSync(join(PKG, file), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
  assert.doesNotMatch(text, /export\s*(type\s*)?\*/, file);
  const listed = [...text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)].flatMap((m) =>
    (m[1] as string)
      .split(",")
      .map(
        (n) =>
          n
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)
            .pop() as string,
      )
      .filter(Boolean),
  );
  const declared = [
    ...text.matchAll(
      /export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|class|type|interface)\s+(\w+)/g,
    ),
  ].map((m) => m[1] as string);
  return [...listed, ...declared].sort();
}
const INTERNAL = ["ServerDeps", "PoolDeps", "startServerWith", "extraReachTargets"];

test("X6k.02 the server's entry exports the public names and no seam", () => {
  assert.deepEqual(exportedNames(SERVER), [
    "Containment",
    "ExecutorEvent",
    "ExecutorServer",
    "ExecutorServerRefusedError",
    "ProcessPoolRefusedError",
    "ServerCode",
    "ServerOptions",
    "ServerRefusal",
    "startExecutorServer",
  ]);
});

test("X6k.02 the front's entry exports no seam", () => {
  const names = exportedNames(FRONT);
  assert.ok(names.includes("createExternalHandler"), names.join(" "));
  assert.deepEqual(
    names.filter((n) => INTERNAL.includes(n)),
    [],
  );
});

// Loaded in a process of its own: a clean module load, with every way to start a process or a timer counted and every
// start refused, so no proof can run here whatever the entry does.
const RECORDER = `const cp = require("node:child_process");
const { createHook } = require("node:async_hooks");
const { syncBuiltinESMExports } = require("node:module");
const seen = { spawns: [], timers: 0 };
const record = (name) => function (...a) {
  seen.spawns.push(name + " " + String(a[0]));
  throw new Error("the recorder starts nothing");
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
  cp[name] = record(name);
cp.ChildProcess.prototype.spawn = record("ChildProcess.spawn");
syncBuiltinESMExports();
createHook({ init(_, type) {
  if (type === "Timeout" || type === "PROCESSWRAP" || type === "WORKER") seen.timers++;
} }).enable();
globalThis.seen = seen;
`;
const MAIN = `import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const [entry, socketPath] = process.argv.slice(2);
const seen = globalThis.seen;
const out = {};
clearTimeout(setTimeout(() => {}, 1000));
try { spawn("/bin/true"); } catch {}
out.control = { spawns: seen.spawns.length, timers: seen.timers };
seen.spawns.length = 0;
seen.timers = 0;
let found = true;
try { createRequire(entry).resolve("ws"); } catch { found = false; }
out.ws = found;
// With a ws to be found the start below could get further than this test wants.
if (!found) {
  const server = await import(entry);
  out.load = { spawns: [...seen.spawns], timers: seen.timers };
  try {
    await server.startExecutorServer({ socketPath });
    out.started = true;
  } catch (e) {
    out.name = e.name;
    out.codes = (e.refusals ?? []).map((r) => r.code);
  }
  out.after = seen.spawns;
}
console.log("OUT " + JSON.stringify(out));
`;

test("X6k.03 the server's entry loads without ws, starts nothing, and the start refuses ws-missing", (t) => {
  assert.ok(existsSync(join(PKG, SERVER)), `${SERVER} exists`);
  const dir = mkdtempSync(join(tmpdir(), "restact-x6k-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A copy with no node_modules above it.
  for (const part of ["src", "gen", "package.json"])
    cpSync(join(PKG, part), join(dir, "pkg", part), { recursive: true });
  writeFileSync(join(dir, "recorder.cjs"), RECORDER);
  writeFileSync(join(dir, "main.mjs"), MAIN);
  const r = spawnSync(
    process.execPath,
    [
      "--require",
      join(dir, "recorder.cjs"),
      join(dir, "main.mjs"),
      pathToFileURL(join(dir, "pkg", SERVER)).href,
      join(dir, "x.sock"),
    ],
    { cwd: dir, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 60_000 },
  );
  const line = r.stdout.split("\n").find((l) => l.startsWith("OUT "));
  assert.ok(line, r.stdout + r.stderr);
  const out = JSON.parse(line.slice(4));
  assert.equal(out.control.spawns, 1, "the recorder sees a start");
  assert.ok(out.control.timers >= 1, "the recorder sees a timer");
  assert.equal(out.ws, false, "no ws is to be found from the copy");
  assert.deepEqual(out.load, { spawns: [], timers: 0 });
  assert.equal(out.name, "ExecutorServerRefusedError", line);
  assert.ok(out.codes.includes("ws-missing"), line);
  assert.deepEqual(out.after, []);
});

// ---- X6k.04, judged by `pnpm typecheck`: nothing below is called ------------------------------------------------------

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const sameEvent: Same<ExecutorEvent, PoolExecutorEvent> = true;
export const sameContainment: Same<Containment, WireContainment> = true;
export const serverContainment: Same<ExecutorServer["containment"], Containment> = true;
// The pool's report is the server's and more.
export const poolReportFits = (r: ContainmentReport): Containment => r;

const AT = "/run/restact/executor.sock";
export const uidPool: ServerOptions = { socketPath: AT, pool: { launcher: "uid" } };
export const uncontainedPool: ServerOptions = { socketPath: AT, pool: { uncontained: true } };
export const unknownOption: ServerOptions = {
  socketPath: AT,
  // @ts-expect-error no such pool option
  pool: { poolSize: 2 },
};
export const poolOnLog: ServerOptions = {
  socketPath: AT,
  // @ts-expect-error the server refuses it: log lines go to the front
  pool: { onLog: () => {} },
};
export const poolOnEvent: ServerOptions = {
  socketPath: AT,
  // @ts-expect-error the server refuses it: its own onEvent receives the pool's events
  pool: { onEvent: () => {} },
};

// A type only, so a missing entry does not stop the tests above from loading.
declare const startExecutorServer: typeof import("../src/node/external/index.ts").startExecutorServer;

// The two examples of docs/external-executor.md, as written there.
export async function docsServerExample() {
  const server = await startExecutorServer({
    socketPath: "/run/restact/executor.sock",
    pool: { memoryLimitBytes: 1024 * 1024 * 1024 },
  });
  console.log(server.address, server.containment);
  process.once("SIGTERM", () => void server.close());
}

declare function makeApp<Env>(runner: ExternalDriver, env: Env): AppHandler<Env>;
type Env = {
  EXECUTOR: NonNullable<ExternalDriverOptions["binding"]>;
  TENANT_KEY: string;
};

export const docsFrontExample = () =>
  createExternalHandler((env: Env) => ({
    driver: { binding: env.EXECUTOR, tenantKey: env.TENANT_KEY },
    app: (runner) => makeApp(runner, env),
  }));
