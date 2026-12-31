import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";

// A host that bundles its server code. The runner finds its worker and wasm beside its own module, so a bundle that
// inlines the package must be refused by name at createPool, and a bundle that keeps it external must run a verb.
// Needs `pnpm build` first: the consumer resolves the built package through a symlink, as an installed one would.
const repo = join(import.meta.dirname, "..");
const slow = { timeout: 120_000 };

// The README pool example with a deadline that covers the cold compile of the runner. A construction error is printed, so a refusal and a failed call read differently.
const consumer = `import { createPool } from "@restact/runner/node";
async function main() {
  let pool;
  try {
    pool = createPool({ size: 2 });
  } catch (e) {
    console.log("CREATE_ERROR " + (e instanceof Error ? e.message : String(e)));
    return;
  }
  try {
    const r = await pool.invoke(
      "function invoke() { return caller.subject(); }",
      new Uint8Array(),
      { deadlineMs: 30000, imports: { identity: { subject: async () => "alice" } } },
    );
    console.log(r.ok ? "RESULT " + new TextDecoder().decode(r.value) : "FAILED " + JSON.stringify(r.error));
  } finally {
    await pool.close();
  }
}
main();
`;

// The README in-process example. Bundled with the package inlined, createRunner must refuse at construction too.
const runnerConsumer = `import { createRunner } from "@restact/runner/node";
async function main() {
  let runner;
  try {
    runner = createRunner();
  } catch (e) {
    console.log("CREATE_ERROR " + (e instanceof Error ? e.message : String(e)));
    return;
  }
  try {
    const r = await runner.invoke(
      "function invoke(input) { return input.toUpperCase(); }",
      new TextEncoder().encode("hi"),
      { deadlineMs: 30000 },
    );
    console.log(r.ok ? "RESULT " + new TextDecoder().decode(r.value) : "FAILED " + JSON.stringify(r.error));
  } finally {
    await runner.close();
  }
}
main();
`;

// The caller supplies its own wasm, so createRunner reads nothing from the package's gen/ directory at construction.
// GEN_DIR is replaced with the absolute path of the real gen/ directory before bundling.
const ownWasmConsumer = `import { readFile } from "node:fs/promises";
import { createRunner } from "@restact/runner/node";
async function main() {
  let runner;
  try {
    runner = createRunner({
      wasm: { bytes: async (name) => new Uint8Array(await readFile(GEN_DIR + "/" + name)) },
    });
  } catch (e) {
    console.log("CREATE_ERROR " + (e instanceof Error ? e.message : String(e)));
    return;
  }
  try {
    const r = await runner.invoke(
      "function invoke(input) { return input.toUpperCase(); }",
      new TextEncoder().encode("hi"),
      { deadlineMs: 30000 },
    );
    console.log(r.ok ? "RESULT " + new TextDecoder().decode(r.value) : "FAILED " + JSON.stringify(r.error));
  } finally {
    await runner.close();
  }
}
main();
`;

// The process pool starts sandboxes, so its bundles run under this preload: it records and refuses every start through
// node:child_process, and the process code starts its processes with spawn alone. It does not stop process.binding or a
// worker with execArgv: []. It also covers the red run, where no file check stands before the pool.
const recorder = `const cp = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const calls = [];
const record = (name) => function (...a) {
  calls.push(name + " " + String(a[0]));
  throw new Error("the recorder starts nothing");
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
  cp[name] = record(name);
cp.ChildProcess.prototype.spawn = record("ChildProcess.spawn");
syncBuiltinESMExports();
process.on("exit", () => console.log("SPAWNS " + JSON.stringify(calls)));
`;

const poolConsumer = `import { createProcessPool } from "@restact/runner/process";
async function main() {
  try {
    const pool = await createProcessPool();
    console.log("CREATED");
    await pool.close();
  } catch (e) {
    console.log("CREATE_ERROR " + e.name + ": " + e.message);
  }
}
main();
`;

// A bad option: the TypeError shows that the package's own check passed first, and nothing is started either way.
const badOptionConsumer = `import { createProcessPool } from "@restact/runner/process";
async function main() {
  try {
    await createProcessPool({ size: "x" });
    console.log("CREATED");
  } catch (e) {
    console.log("CREATE_ERROR " + e.name + ": " + e.message);
  }
}
main();
`;

// The executor server runs the same check of the package as the pool (#991). Empty options: the check comes first, and a
// bundle that passes it is refused for the options, so nothing can start.
const serverConsumer = `import { startExecutorServer } from "@restact/runner/process/server";
async function main() {
  try {
    await startExecutorServer({});
    console.log("CREATED");
  } catch (e) {
    console.log("CREATE_ERROR " + e.name + ": " + e.message);
  }
}
main();
`;

const spawnConsumer = `import { spawn } from "node:child_process";
try {
  spawn("/bin/true");
} catch (e) {
  console.log(e.message);
}
`;

let dir = "";
const clean = () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
};

before(() => {
  dir = mkdtempSync(join(tmpdir(), "restact-bundle-"));
  mkdirSync(join(dir, "node_modules", "@restact"), { recursive: true });
  symlinkSync(
    join(repo, "packages", "runner"),
    join(dir, "node_modules", "@restact", "runner"),
    "junction",
  );
  writeFileSync(join(dir, "main.mjs"), consumer);
  writeFileSync(join(dir, "runner.mjs"), runnerConsumer);
  writeFileSync(join(dir, "pool.mjs"), poolConsumer);
  writeFileSync(join(dir, "spawns.mjs"), spawnConsumer);
  writeFileSync(join(dir, "badoption.mjs"), badOptionConsumer);
  writeFileSync(join(dir, "server.mjs"), serverConsumer);
  writeFileSync(join(dir, "recorder.cjs"), recorder);
  // The worst case: a bundler that copies the limit shell beside the bundle.
  copyFileSync(
    join(repo, "packages", "runner", "src", "node", "process", "limit.sh"),
    join(dir, "limit.sh"),
  );
  const gen = join(repo, "packages", "runner", "gen");
  writeFileSync(
    join(dir, "ownwasm.mjs"),
    ownWasmConsumer.replace("GEN_DIR", () => JSON.stringify(gen)),
  );
  // A signal must not leave the directory behind.
  process.on("exit", clean);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => process.exit(1));
});
after(clean);

async function bundle(
  format: "esm" | "cjs",
  external: string[],
  entry = "main.mjs",
): Promise<string> {
  const outfile = join(
    dir,
    `out-${entry}-${format}-${external.length}.${format === "esm" ? "mjs" : "cjs"}`,
  );
  await build({
    entryPoints: [join(dir, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format,
    external,
    logLevel: "silent",
  });
  return outfile;
}

// No ambient environment for the code under test, and a kill when it hangs.
function run(file: string, flags: string[] = []) {
  const r = spawnSync(process.execPath, [...flags, file], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.equal(r.error, undefined, `the bundle did not finish: ${String(r.error)}`);
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("a bundle that keeps the runner external serves a verb", slow, async () => {
  const r = run(await bundle("esm", ["@restact/runner"]));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT alice/);
});

test("an ESM bundle that inlines the runner is refused by name at createPool", slow, async () => {
  const r = run(await bundle("esm", []));
  assert.match(r.out, /CREATE_ERROR/, r.out);
  assert.match(r.out, /bundl/i);
  assert.ok(r.out.includes("external"), r.out);
  assert.ok(!r.out.includes("unavailable"), `a call answered unavailable: ${r.out}`);
});

test(
  "a CJS bundle that inlines the runner gets the same named error, not a TypeError",
  slow,
  async () => {
    const r = run(await bundle("cjs", []));
    assert.ok(!r.out.includes("TypeError"), r.out);
    assert.match(r.out, /CREATE_ERROR/, r.out);
    assert.match(r.out, /bundl/i);
    assert.ok(r.out.includes("external"), r.out);
  },
);

test("createRunner from a bundle that keeps the runner external serves a verb", slow, async () => {
  const r = run(await bundle("esm", ["@restact/runner"], "runner.mjs"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT HI/);
});

test(
  "createRunner from an ESM bundle that inlines the runner is refused by name",
  slow,
  async () => {
    const r = run(await bundle("esm", [], "runner.mjs"));
    assert.match(r.out, /CREATE_ERROR/, r.out);
    assert.match(r.out, /bundl/i);
    assert.ok(r.out.includes("external"), r.out);
    assert.ok(!r.out.includes("unavailable"), `a call answered unavailable: ${r.out}`);
  },
);

test(
  "createRunner from a CJS bundle that inlines the runner is refused by name, not a TypeError",
  slow,
  async () => {
    const r = run(await bundle("cjs", [], "runner.mjs"));
    assert.ok(!r.out.includes("TypeError"), r.out);
    assert.match(r.out, /CREATE_ERROR/, r.out);
    assert.match(r.out, /bundl/i);
    assert.ok(r.out.includes("external"), r.out);
    assert.ok(!r.out.includes("unavailable"), `a call answered unavailable: ${r.out}`);
  },
);

test(
  "createRunner from an ESM bundle that inlines the runner serves a verb when the caller supplies the wasm",
  slow,
  async () => {
    const r = run(await bundle("esm", [], "ownwasm.mjs"));
    assert.ok(!r.out.includes("CREATE_ERROR"), r.out);
    assert.match(r.out, /RESULT HI/);
  },
);

const recorded = () => ["--require", join(dir, "recorder.cjs")];

for (const format of ["esm", "cjs"] as const) {
  test(`the recorder stops a start from a ${format} bundle`, slow, async () => {
    const r = run(await bundle(format, [], "spawns.mjs"), recorded());
    assert.match(r.out, /the recorder starts nothing/, r.out);
    assert.match(r.out, /SPAWNS \["spawn \/bin\/true"\]/, r.out);
  });
}

for (const [id, format] of [
  ["9a.B1", "esm"],
  ["9a.B2", "cjs"],
] as const) {
  test(
    `${id} a ${format} bundle that inlines the runner is refused by name at createProcessPool`,
    slow,
    async () => {
      const r = run(await bundle(format, [], "pool.mjs"), recorded());
      assert.ok(!r.out.includes("TypeError"), r.out);
      assert.match(r.out, /CREATE_ERROR Error: the runner package's files were not found/, r.out);
      assert.match(r.out, /bundl/i);
      assert.ok(r.out.includes("external"), r.out);
      assert.match(r.out, /SPAWNS \[\]/, r.out);
    },
  );
}

// The built files have other names than the sources (child.js, not child.ts), so only this shows that the check passes
// on a right install.
for (const format of ["esm", "cjs"] as const) {
  test(
    `9a.13 createProcessPool from a ${format} bundle that keeps the runner external passes the package check`,
    slow,
    async () => {
      const r = run(await bundle(format, ["@restact/runner"], "badoption.mjs"), recorded());
      assert.match(r.out, /CREATE_ERROR TypeError: .*size/, r.out);
      assert.match(r.out, /SPAWNS \[\]/, r.out);
    },
  );
}

for (const format of ["esm", "cjs"] as const) {
  test(
    `X6k.05 a ${format} bundle that inlines the runner is refused at startExecutorServer as at createProcessPool`,
    slow,
    async () => {
      const line = (out: string) => out.split("\n").find((l) => l.startsWith("CREATE_ERROR"));
      const pool = run(await bundle(format, [], "pool.mjs"), recorded());
      const server = run(await bundle(format, [], "server.mjs"), recorded());
      assert.match(server.out, /CREATE_ERROR Error: the runner package's files were not found/);
      // Each bundle has its own file name, which the text holds.
      const unnamed = (l?: string) => l?.replace(/out-(pool|server)\.mjs/g, "out-X.mjs");
      assert.equal(unnamed(line(server.out)), unnamed(line(pool.out)), server.out);
      assert.match(server.out, /SPAWNS \[\]/, server.out);
    },
  );

  test(
    `X6k.05 startExecutorServer from a ${format} bundle that keeps the runner external passes the package check`,
    slow,
    async () => {
      const r = run(await bundle(format, ["@restact/runner"], "server.mjs"), recorded());
      assert.match(r.out, /CREATE_ERROR TypeError: .*socketPath/, r.out);
      assert.match(r.out, /SPAWNS \[\]/, r.out);
    },
  );
}
