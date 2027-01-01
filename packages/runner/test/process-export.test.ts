// The ./process entry (ADR 0024 slice 9, tasks 1 and 2; tests 9a.01 to 9a.07 and 9a.15). The recorder below stands in the place of every
// way the package starts a process, so that no test here can start a sandbox, also not against a wrong entry. 9a.12 is
// here too. 9a.13 is in scripts/smoke-bundle.test.mts and 9a.14 in pack-install.test.ts: both need the build. 9a.03 and
// 9a.04 have a compile-time half that `pnpm typecheck` judges.
// X6m.01 is 9a.07 for the ./process/server entry.
import assert from "node:assert/strict";
import cp, { ChildProcess, spawn } from "node:child_process";
import fs, { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CoreOptions } from "@restact/core";
import type { ContractDriver } from "../src/contract/index.ts";
import type { ProcessPool, ProcessPoolOptions } from "../src/node/process/index.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { ProcessPoolRefusedError } from "../src/process/refusals.ts";
import { importClosure } from "./helpers.ts";

const PKG = join(fileURLToPath(import.meta.url), "../..");
const ENTRY = "../src/node/process/index.ts";
const POOL = "../src/node/process/pool.ts";

const spawned: string[] = [];
const record =
  (name: string) =>
  (...a: unknown[]): never => {
    spawned.push(`${name} ${String(a[0])}`);
    throw new Error("9a: no process may start in this file");
  };
const methods = cp as unknown as Record<string, unknown>;
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
  methods[name] = record(name);
// spawn, fork, exec and execFile all end here, however they were imported.
(ChildProcess.prototype as unknown as Record<string, unknown>).spawn = record("ChildProcess.spawn");
// The host facts a pool reads before a spawn: /proc, /sys and where Node is. The calls are recorded and go through.
const hostReads: string[] = [];
const files = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
for (const name of [
  "openSync",
  "readFileSync",
  "readlinkSync",
  "realpathSync",
  "readdirSync",
  "lstatSync",
  "statSync",
]) {
  const real = files[name] as (...a: unknown[]) => unknown;
  files[name] = Object.assign((...a: unknown[]) => {
    const path = String(a[0]);
    if (/^\/(proc|sys)\//.test(path) || path === process.execPath)
      hostReads.push(`${name} ${path}`);
    return real(...a);
  }, real);
}
syncBuiltinESMExports();

test("9a the recorder stops a named import of spawn and a bare ChildProcess", () => {
  assert.throws(() => spawn("/bin/true"), /no process may start/);
  const bare = new (ChildProcess as unknown as new () => { spawn(o: object): void })();
  assert.throws(() => bare.spawn({ file: "/bin/true" }), /no process may start/);
  assert.equal(spawned.splice(0).length, 2);
});

test("9a.01 the entry exports pool creation, preflight and the refusal error", async () => {
  const entry: Record<string, unknown> = await import(ENTRY);
  assert.deepEqual(Object.keys(entry).sort(), [
    "ProcessPoolRefusedError",
    "createProcessPool",
    "preflightProcessPool",
  ]);
  assert.equal(typeof entry.createProcessPool, "function");
  assert.equal(typeof entry.preflightProcessPool, "function");
  // The same class as the pool throws, or a host's instanceof check never matches.
  assert.equal(entry.ProcessPoolRefusedError, ProcessPoolRefusedError);
});

test("9a.02 package.json has ./process after ./node, and only that entry reaches the process code", () => {
  const { exports } = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  const keys = Object.keys(exports);
  assert.equal(keys[keys.indexOf("./node") + 1], "./process", keys.join(" "));
  assert.deepEqual(exports["./process"], {
    types: "./dist/node/process/index.d.ts",
    default: "./dist/node/process/index.js",
  });
  const reaches = (e: string) =>
    importClosure(join(PKG, e)).files.filter((f) => f.startsWith("src/node/process/"));
  for (const e of [
    "src/index.ts",
    "src/node/index.ts",
    "src/contract/index.ts",
    "src/workerd/index.ts",
    "src/workerd/executor-script.ts",
  ])
    assert.deepEqual(reaches(e), [], e);
  assert.ok(reaches("src/node/process/index.ts").includes("src/node/process/pool.ts"));
});

// Compile-time: the type has the names below, no more and no fewer.
const OPTIONS = [
  "launcher",
  "trustedLauncher",
  "uncontained",
  "taskLimit",
  "uidBase",
  "memoryLimitBytes",
  "size",
  "maxProcesses",
  "maxQueue",
  "maxQueuedBytes",
  "maxRunningPerKey",
  "maxTicks",
  "wasmMaxMemoryBytes",
  "precompile",
  "onLog",
  "onEvent",
] as const;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const sameKeys: Same<keyof ProcessPoolOptions, (typeof OPTIONS)[number]> = true;

test("9a.03 ProcessPoolOptions names exactly the options the check reads", async () => {
  await import(ENTRY);
  // Object.hasOwn asks a proxy through this trap, so it sees every option the check looks for.
  const asked = new Set<string>();
  checkProcessOptions(
    new Proxy(
      {},
      {
        getOwnPropertyDescriptor(_, key) {
          asked.add(String(key));
          return undefined;
        },
      },
    ),
  );
  assert.deepEqual([...asked].sort(), [...OPTIONS].sort());
});

// Compile-time: no cast at either use.
export function hostTakesThePool(pool: ProcessPool): [CoreOptions["runner"], ContractDriver] {
  return [pool, pool];
}

test("9a.04 the pool type is exported by the entry for a host to use (judged by typecheck)", async () => {
  await import(ENTRY);
});

type Create = (options?: unknown) => Promise<unknown>;
const creator = async (path: string): Promise<Create> =>
  ((await import(path)) as { createProcessPool: Create }).createProcessPool;
const rejection = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => assert.fail("expected a rejection"),
    (e: Error) => e,
  );

test("673 preflight checks the runtime and options before reading the host", async () => {
  const { preflightProcessPool } = await import("../src/node/process/index.ts");
  hostReads.length = 0;
  Object.defineProperty(globalThis, "Bun", { value: {}, configurable: true });
  try {
    await assert.rejects(
      preflightProcessPool({ size: 0 }),
      (e) => e instanceof ProcessPoolRefusedError && e.code === "not-node",
    );
  } finally {
    Reflect.deleteProperty(globalThis, "Bun");
  }
  const options = { size: 0 };
  const checked = preflightProcessPool(options);
  options.size = 1;
  await assert.rejects(checked, RangeError);
  assert.deepEqual(hostReads, []);
  assert.deepEqual(spawned, []);
});

test("9a.05 the options reach the pool as the caller gave them", async () => {
  const entry = await creator(ENTRY);
  const pool = await creator(POOL);
  // Each case is bad in one option, so both calls reject before anything is read from the host.
  let reads = 0;
  let inherited = 0;
  const proto = {
    get uncontained() {
      inherited++;
      return true;
    },
  };
  const cases: [string, () => unknown][] = [
    [
      "a getter",
      () => Object.defineProperty({}, "size", { enumerable: true, get: () => `x${++reads}` }),
    ],
    // A spread or Object.assign drops this member, and the pool would then start.
    ["a member that is not enumerable", () => Object.defineProperty({}, "size", { value: "x" })],
    ["an inherited opt-out", () => Object.assign(Object.create(proto), { size: "x" })],
    ["null", () => null],
    ["a number", () => 5],
    ["an array", () => []],
  ];
  for (const [name, make] of cases) {
    reads = 0;
    const want = await rejection(pool(make()));
    const wantReads = reads;
    reads = 0;
    const got = await rejection(entry(make()));
    assert.deepEqual([got.name, got.message], [want.name, want.message], name);
    assert.equal(got.name, "TypeError", name);
    assert.equal(reads, wantReads, name);
  }
  reads = 0;
  await rejection(entry(cases[0]?.[1]()));
  assert.equal(reads, 1, "the getter is read once");
  assert.equal(inherited, 0, "an inherited opt-out is not read");
  assert.deepEqual(spawned, []);
});

// Exercise the recorder on a real host read without assuming that /proc exists.
function checkRecorder(host: { hostPaths(): unknown; readHostFacts(): unknown }) {
  hostReads.length = 0;
  if (process.platform === "linux") {
    host.readHostFacts();
    assert.ok(hostReads.includes("readFileSync /proc/self/uid_map"), hostReads.join(", "));
  } else {
    host.hostPaths();
    assert.ok(hostReads.includes("realpathSync " + process.execPath), hostReads.join(", "));
  }
}

test("9a.06 a package with a file missing is refused by name, and nothing starts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "restact-9a-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = (name: string, without?: string): string => {
    const root = join(dir, name);
    for (const part of ["src", "gen", "package.json"])
      cpSync(join(PKG, part), join(root, part), { recursive: true });
    if (without) rmSync(join(root, without));
    return root;
  };
  const load = (root: string) =>
    creator(pathToFileURL(join(root, "src/node/process/index.ts")).href);

  // Control: the whole copy passes the file check and reaches the option check.
  const wholeRoot = copy("whole");
  const whole = await load(wholeRoot);
  assert.equal((await rejection(whole({ size: "x" }))).name, "TypeError");

  // Control: the read recorder sees the pool's own reading of the host, so an empty record below means no reading.
  checkRecorder(await import(pathToFileURL(join(wholeRoot, "src/node/process/host.ts")).href));

  const missing = [
    "src/node/process/limit.sh",
    "src/node/process/child.ts",
    "src/node/process/helper.ts",
    "gen/js_runner.core.wasm",
  ];
  for (const [i, file] of missing.entries()) {
    const root = copy(`missing-${i}`, file);
    const create = await load(root);
    hostReads.length = 0;
    // A rejection, never a synchronous throw.
    const p = create({});
    const e = await rejection(p);
    assert.equal(e.name, "Error", `${file}: ${e.message}`);
    assert.match(e.message, /the runner package's files were not found/, file);
    assert.ok(e.message.includes(join(root, file)), `${file}: ${e.message}`);
    const { preflightProcessPool } = await import(
      pathToFileURL(join(root, "src/node/process/index.ts")).href
    );
    assert.equal((await rejection(preflightProcessPool({ size: 0 }))).message, e.message);
    assert.deepEqual(spawned, [], file);
    assert.deepEqual(hostReads, [], file);
  }
});

// The proof was never run on Deno or Bun, so the entry refuses them by name. A forged global only makes it refuse.
test("9a.07 with a Bun or Deno global or version the entry rejects with not-node, and reads no host file", async () => {
  const create = await creator(ENTRY);
  // Control: the read recorder sees the pool's own reading of the host.
  checkRecorder(await import("../src/node/process/host.ts"));

  const parent = Object.getPrototypeOf(globalThis) as object;
  assert.notEqual(parent, Object.prototype, "the two inherited cases differ");
  // Each place a host can leave the name: a deleted or emptied global must not pass where the runtime is still there.
  const places: [string, (name: string) => [object, string, unknown]][] = [
    ["an own global", (name) => [globalThis, name, {}]],
    ["a global set to undefined", (name) => [globalThis, name, undefined]],
    ["on a prototype of globalThis", (name) => [parent, name, {}]],
    ["on Object.prototype", (name) => [Object.prototype, name, {}]],
    ["process.versions alone", (name) => [process.versions, name.toLowerCase(), "1.0.0"]],
  ];
  for (const runtime of ["Bun", "Deno"]) {
    for (const [place, at] of places) {
      for (const options of [undefined, { uncontained: true }]) {
        const name = `${runtime}, ${place}, ${JSON.stringify(options)}`;
        const [target, key, value] = at(runtime);
        assert.equal(key in target, false, `${name}: the test runs on Node`);
        hostReads.length = 0;
        let e: Error;
        let started: string[] = [];
        Object.defineProperty(target, key, { value, configurable: true });
        try {
          assert.ok(key in target, name);
          e = await rejection(create(options));
        } finally {
          Reflect.deleteProperty(target, key);
          // Taken here, so a failure below leaves nothing for the next test.
          started = spawned.splice(0);
        }
        assert.ok(e instanceof ProcessPoolRefusedError, `${name}: ${e.message}`);
        assert.equal(e.code, "not-node", `${name}: ${e.message}`);
        assert.equal(e.refusals.length, 1, name);
        assert.match(JSON.stringify(e.refusals[0]?.values), new RegExp(runtime, "i"), name);
        assert.ok(e.message.includes("Opt-out: none clears this."), e.message);
        assert.deepEqual(hostReads, [], name);
        assert.deepEqual(started, [], name);
      }
    }
  }
});

// The server starts the same pool, so it refuses the same runtimes with the pool's own refusal, and it may not look at
// its options first: they throw on every use here, so no option can clear the refusal either.
test("X6m.01 with a Bun or Deno global or version startExecutorServer rejects as ./process does, and touches nothing", async () => {
  const create = await creator(ENTRY);
  const { startExecutorServer } = (await import("../src/node/external/index.ts")) as unknown as {
    startExecutorServer: (options?: unknown) => Promise<unknown>;
  };
  const touched: string[] = [];
  const traps = new Proxy(
    {},
    {
      get: (_, trap) => () => {
        touched.push(String(trap));
        throw new Error("X6m: the options were looked at");
      },
    },
  ) as ProxyHandler<object>;
  const hostile = new Proxy({}, traps);
  // Control: on plain Node the entry does look at these options, so an empty record below means something.
  await rejection(startExecutorServer(hostile));
  assert.ok(touched.length > 0, "the options proxy did not fire");

  const parent = Object.getPrototypeOf(globalThis) as object;
  const places: [string, (name: string) => [object, string, unknown]][] = [
    ["an own global", (name) => [globalThis, name, {}]],
    ["a global set to undefined", (name) => [globalThis, name, undefined]],
    ["on a prototype of globalThis", (name) => [parent, name, {}]],
    ["on Object.prototype", (name) => [Object.prototype, name, {}]],
    ["process.versions alone", (name) => [process.versions, name.toLowerCase(), "1.0.0"]],
  ];
  for (const runtime of ["Bun", "Deno"]) {
    for (const [place, at] of places) {
      for (const options of [undefined, { uncontained: true }, hostile]) {
        const which = options === hostile ? "options that throw" : JSON.stringify(options);
        const name = `${runtime}, ${place}, ${which}`;
        const [target, key, value] = at(runtime);
        assert.equal(key in target, false, `${name}: the test runs on Node`);
        hostReads.length = 0;
        touched.length = 0;
        let e: Error;
        let pool: Error;
        let started: string[] = [];
        Object.defineProperty(target, key, { value, configurable: true });
        try {
          assert.ok(key in target, name);
          e = await rejection(startExecutorServer(options));
          pool = await rejection(create());
        } finally {
          Reflect.deleteProperty(target, key);
          started = spawned.splice(0);
        }
        assert.ok(e instanceof ProcessPoolRefusedError, `${name}: ${e.message}`);
        assert.equal(e.code, "not-node", `${name}: ${e.message}`);
        assert.deepEqual([e.name, e.message], [pool.name, pool.message], name);
        assert.deepEqual(e.refusals, (pool as ProcessPoolRefusedError).refusals, name);
        assert.deepEqual(touched, [], name);
        assert.deepEqual(hostReads, [], name);
        assert.deepEqual(started, [], name);
      }
    }
  }
});

// A host may reuse or change its options object after the call, so the pool must have read them by then. Both options
// below are bad, so the call ends at the option check and reads nothing from the host.
test("9a.15 the options are read before createProcessPool returns", async () => {
  const create = await creator(ENTRY);
  hostReads.length = 0;

  let reads = 0;
  const counted = rejection(
    create(Object.defineProperty({}, "size", { get: () => `x${++reads}` })),
  );
  const atReturn = reads;
  assert.equal((await counted).name, "TypeError");
  assert.equal(reads, 1, "the getter fired");
  assert.equal(atReturn, 1, "the getter is read during the call");

  const options: Record<string, unknown> = { size: "x" };
  const changed = rejection(create(options));
  options.size = 1;
  options.maxQueue = "written after the call";
  const e = await changed;
  assert.equal(e.name, "TypeError", e.message);
  assert.match(e.message, /size: /);
  assert.doesNotMatch(e.message, /maxQueue/);

  assert.deepEqual(hostReads, []);
  assert.deepEqual(spawned, []);
});

// 9a.15 for the ./process/server entry.
test("X6m.07 the top-level options are read before startExecutorServer returns", async () => {
  const { startExecutorServer } = (await import("../src/node/external/index.ts")) as unknown as {
    startExecutorServer: (options: unknown) => Promise<unknown>;
  };
  hostReads.length = 0;
  const options: Record<string, unknown> = { socketPath: "/run/x6m.sock", maxConnections: "x" };
  const changed = rejection(startExecutorServer(options));
  delete options.maxConnections;
  options.maxBufferedBytes = "written after the call";
  const e = await changed;
  assert.equal(e.name, "TypeError", e.message);
  assert.match(e.message, /maxConnections/);
  assert.doesNotMatch(e.message, /maxBufferedBytes/);

  assert.deepEqual(hostReads, []);
  assert.deepEqual(spawned, []);
});

// A bundle or a copied tree can put every file the check looks for under an application's directory. The pool would
// then treat that directory, with its secrets, as the package a child may read.
test("9a.12 a root that is not this package is refused by name, before any host read or spawn", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "restact-9a-app-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const part of ["src", "gen", "package.json"])
    cpSync(join(PKG, part), join(root, part), { recursive: true });
  writeFileSync(join(root, ".env"), "SECRET=not-for-a-child\n");
  const create = await creator(pathToFileURL(join(root, "src/node/process/index.ts")).href);

  // Control: under its own package.json the same tree reaches the option check.
  assert.equal((await rejection(create({ size: "x" }))).name, "TypeError");

  // Written after the import, because Node itself reads package.json to load the copy.
  const manifest = join(root, "package.json");
  const json = (v: object) => JSON.stringify({ type: "module", ...v });
  const cases: [string, string | undefined][] = [
    ["the application's own name", json({ name: "my-app" })],
    ["a name that only starts the same", json({ name: "@restact/runner-app" })],
    ["a name that is not a string", json({ name: ["@restact/runner"] })],
    ["no name", json({})],
    ["not JSON", '{"name":"@restact/runner",'],
    ["over the size cap", json({ name: "@restact/runner", pad: "x".repeat(4 * 1_048_576) })],
    ["no package.json", undefined],
  ];
  for (const [name, text] of cases) {
    if (text === undefined) rmSync(manifest);
    else writeFileSync(manifest, text);
    hostReads.length = 0;
    const e = await rejection(create({}));
    assert.deepEqual(hostReads, [], `${name}: ${e.message}`);
    assert.deepEqual(spawned.splice(0), [], `${name}: ${e.message}`);
    assert.equal(e.name, "Error", `${name}: ${e.message}`);
    assert.match(e.message, /the runner package's files were not found/, name);
    assert.ok(e.message.includes(manifest), `${name}: ${e.message}`);
  }
});
