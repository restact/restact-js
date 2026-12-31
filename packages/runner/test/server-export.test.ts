// The ./process/server entry checks the package's own files and name as ./process does (#991), before it loads ws, reads
// the host or starts a process. No process can start here, and every socket path is in a directory the server refuses,
// so no case reaches a pool.
import assert from "node:assert/strict";
import cp, { ChildProcess } from "node:child_process";
import fs, {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG = join(fileURLToPath(import.meta.url), "../..");
const XDG = process.env.XDG_RUNTIME_DIR;
const SKIP =
  process.platform !== "linux" || !XDG
    ? "needs Linux and XDG_RUNTIME_DIR; sockets never go under /tmp"
    : false;

const spawned: string[] = [];
const methods = cp as unknown as Record<string, unknown>;
const record =
  (name: string) =>
  (...a: unknown[]): never => {
    spawned.push(`${name} ${String(a[0])}`);
    throw new Error("X6k: no process may start in this file");
  };
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
  methods[name] = record(name);
(ChildProcess.prototype as unknown as Record<string, unknown>).spawn = record("ChildProcess.spawn");

// Reads of the host: the pool's (/proc, /sys, where Node is) and the server's walk over the socket's directory.
const hostReads: string[] = [];
let socketDir = "";
const watch = (module: object, names: string[]) => {
  const m = module as Record<string, (...a: unknown[]) => unknown>;
  for (const name of names) {
    const real = m[name] as (...a: unknown[]) => unknown;
    m[name] = Object.assign((...a: unknown[]) => {
      const path = String(a[0]);
      if (
        /^\/(proc|sys)\//.test(path) ||
        path === process.execPath ||
        (socketDir !== "" && path.startsWith(socketDir))
      )
        hostReads.push(`${name} ${path}`);
      return real(...a);
    }, real);
  }
};
watch(fs, ["openSync", "readFileSync", "readlinkSync", "realpathSync", "lstatSync", "statSync"]);
watch(fsp, ["lstat", "readlink", "unlink", "chmod", "readFile"]);
syncBuiltinESMExports();

const wsLoaded = () => (globalThis as { x6kWs?: true }).x6kWs === true;

let dir = "";
let sockets = "";
let stale = "";
before(async () => {
  if (SKIP) return;
  dir = mkdtempSync(join(tmpdir(), "restact-x6k-pkg-"));
  // A ws that says when it is loaded, found by every copy below.
  const ws = join(dir, "node_modules", "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "package.json"), '{"name":"ws","version":"8.23.4","main":"index.js"}');
  writeFileSync(
    join(ws, "index.js"),
    "globalThis.x6kWs = true; exports.WebSocketServer = class {};",
  );
  sockets = mkdtempSync(join(XDG as string, "restact-x6k-"));
  const open = join(sockets, "open");
  mkdirSync(open);
  stale = join(open, "x.sock");
  // A socket file with no server behind it: close() removes the name it listened on, so it is moved aside first.
  const server = createServer();
  await new Promise<void>((res) => server.listen(stale, res));
  renameSync(stale, stale + ".kept");
  await new Promise((res) => server.close(res));
  renameSync(stale + ".kept", stale);
  // The server refuses this directory, whatever else is right.
  chmodSync(open, 0o777);
  socketDir = open;
});
after(() => {
  for (const d of [dir, sockets]) if (d) rmSync(d, { recursive: true, force: true });
});

const copy = (name: string, without?: string): string => {
  const root = join(dir, name);
  for (const part of ["src", "gen", "package.json"])
    cpSync(join(PKG, part), join(root, part), { recursive: true });
  if (without) rmSync(join(root, without));
  return root;
};
type Entry = (options?: unknown) => Promise<unknown>;
const entries = async (root: string): Promise<{ pool: Entry; server: Entry }> => {
  const load = (file: string) => import(pathToFileURL(join(root, file)).href);
  const pool = await load("src/node/process/index.ts");
  const server = await load("src/node/external/index.ts");
  return { pool: pool.createProcessPool, server: server.startExecutorServer };
};
const rejection = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => assert.fail("expected a rejection"),
    (e: Error) => e,
  );

// The server's error is the pool's, and nothing was touched on the way to it.
async function refusesAsThePool(e: { pool: Entry; server: Entry }, name: string): Promise<void> {
  const want = await rejection(e.pool({}));
  assert.match(want.message, /the runner package's files were not found/, name);
  const listed = readdirSync(socketDir);
  const inode = lstatSync(stale).ino;
  // Good options and bad ones: the package check comes before the options.
  for (const options of [{ socketPath: stale }, { socketPath: stale + ".new" }, {}]) {
    hostReads.length = 0;
    const got = await rejection(e.server(options));
    assert.deepEqual([got.name, got.message], [want.name, want.message], name);
    assert.deepEqual(hostReads, [], name);
  }
  assert.equal(wsLoaded(), false, `${name}: ws was loaded`);
  assert.deepEqual(spawned, [], name);
  assert.deepEqual(readdirSync(socketDir), listed, name);
  assert.equal(lstatSync(stale).ino, inode, name);
}

test("X6k.05 a package with a file missing is refused as ./process refuses it", {
  skip: SKIP,
}, async () => {
  const missing = [
    "src/node/process/limit.sh",
    "src/node/process/child.ts",
    "src/node/process/helper.ts",
    "gen/js_runner.core.wasm",
  ];
  for (const [i, file] of missing.entries())
    await refusesAsThePool(await entries(copy(`missing-${i}`, file)), file);
});

test("X6k.05 a package.json of another name is refused as ./process refuses it", {
  skip: SKIP,
}, async () => {
  const root = copy("renamed");
  const e = await entries(root);
  // Written after the import, because Node itself reads package.json to load the copy.
  const manifest = join(root, "package.json");
  const json = (v: object) => JSON.stringify({ type: "module", ...v });
  const cases: [string, string | undefined][] = [
    ["the application's own name", json({ name: "my-app" })],
    ["no name", json({})],
    ["not JSON", '{"name":"@restact/runner",'],
    ["no package.json", undefined],
  ];
  for (const [name, text] of cases) {
    if (text === undefined) rmSync(manifest);
    else writeFileSync(manifest, text);
    await refusesAsThePool(e, name);
  }
});

// The runtime comes before the package check: a broken copy and a whole one are both refused as not-node, and ws is
// not loaded. It runs before the control below, which loads ws.
test("X6m.02 on Bun or Deno the server refuses before the package check and before ws", {
  skip: SKIP,
}, async () => {
  const roots = [copy("x6m-missing", "src/node/process/limit.sh"), copy("x6m-whole")];
  for (const root of roots) {
    const e = await entries(root);
    for (const runtime of ["Bun", "Deno"]) {
      const name = `${runtime}, ${root}`;
      const listed = readdirSync(socketDir);
      const inode = lstatSync(stale).ino;
      assert.equal(runtime in globalThis, false, "the test runs on Node");
      hostReads.length = 0;
      let got: Error;
      Object.defineProperty(globalThis, runtime, { value: {}, configurable: true });
      try {
        got = await rejection(e.server({ socketPath: stale }));
      } finally {
        Reflect.deleteProperty(globalThis, runtime);
      }
      assert.equal((got as { code?: unknown }).code, "not-node", `${name}: ${got.message}`);
      assert.equal(got.name, "ProcessPoolRefusedError", name);
      assert.deepEqual(hostReads, [], name);
      assert.equal(wsLoaded(), false, `${name}: ws was loaded`);
      assert.deepEqual(spawned, [], name);
      assert.deepEqual(readdirSync(socketDir), listed, name);
      assert.equal(lstatSync(stale).ino, inode, name);
    }
  }
});

// The control for the tests above, run after them because a module loads once: on a whole copy the server does
// load ws and read the socket's directory, so the empty records above mean something.
test("X6k.05 a whole copy passes the check and reaches the server's own refusals", {
  skip: SKIP,
}, async () => {
  const e = await entries(copy("whole"));
  hostReads.length = 0;
  const got = await rejection(e.server({ socketPath: stale }));
  assert.equal(got.name, "ExecutorServerRefusedError", got.message);
  assert.equal(wsLoaded(), true);
  assert.ok(
    hostReads.some((r) => r.includes(socketDir)),
    hostReads.join(", "),
  );
  assert.deepEqual(spawned, []);
});
