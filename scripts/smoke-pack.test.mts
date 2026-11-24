import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { type App, packAll, SmokeError, type Stage, smoke, type Tarballs } from "./smoke-pack.mts";

// Fresh-project smoke: the packed tarballs, installed outside the workspace, must serve a verb over HTTP.
// Each negative test breaks one thing in a copy of a tarball and pins the stage that has to catch it.
const slow = { timeout: 300_000 };
const smokeDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("restact-smoke-"));

let scratch = "";
let tarballs: Tarballs;
let tmpBefore: string[] = [];
const squatters: ReturnType<typeof createServer>[] = [];
// The module's own cleanup runs before this exit handler; a throw here would only skip the later handlers.
const clean = () => {
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {}
};

// Resolves true when nothing holds the port.
const portFree = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = createServer();
    s.once("error", () => ok(false));
    s.listen(port, "127.0.0.1", () => s.close(() => ok(true)));
  });
const portOpen = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      ok(true);
    });
    s.once("error", () => ok(false));
  });

before(() => {
  // Not restact-smoke-*: that prefix is the smoke's own, and the leak check below watches it.
  scratch = mkdtempSync(join(tmpdir(), "restact-smoketest-"));
  // The smoke's temp projects (here and in the signal test's child) land under scratch, so the leak checks
  // see only this run and nothing outside scratch is ever deleted.
  mkdirSync(join(scratch, "tmp"));
  process.env.TMPDIR = join(scratch, "tmp");
  // A signal to this process must not leave the scratch tarballs behind.
  process.on("exit", clean);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => process.exit(1));
  tarballs = packAll(join(scratch, "packed"));
}, slow);

after(clean);
beforeEach(() => {
  tmpBefore = smokeDirs();
});
afterEach(async () => {
  // Close what a test opened first, so a leak is blamed on the smoke and not on the test.
  await Promise.all(squatters.splice(0).map((s) => new Promise((ok) => s.close(ok))));
  // A failed smoke must still remove its temp project and stop its server, or CI hosts fill up.
  assert.deepEqual(
    smokeDirs().filter((d) => !tmpBefore.includes(d)),
    [],
    "smoke left a restact-smoke-* directory behind",
  );
  for (const port of [8787, 8788]) assert.ok(await portFree(port), `port ${port} still held`);
});

let n = 0;
// Unpacks one tarball, lets `change` edit its package/ tree, repacks it, and returns a copy of the map that
// points at the new file. The originals are never touched.
function rewrite(name: string, change: (pkgDir: string) => void): Tarballs {
  const orig = tarballs.get(name);
  assert.ok(orig, `no tarball for ${name}`);
  const dir = join(scratch, `mut-${n++}`);
  mkdirSync(dir);
  execFileSync("tar", ["-xzf", orig, "-C", dir]);
  change(join(dir, "package"));
  const out = join(dir, "out.tgz");
  execFileSync("tar", ["-czf", out, "-C", dir, "package"]);
  return new Map([...tarballs, [name, out]]);
}

function editManifest(pkgDir: string, change: (m: Record<string, Record<string, string>>) => void) {
  const file = join(pkgDir, "package.json");
  const m = JSON.parse(readFileSync(file, "utf8"));
  change(m);
  writeFileSync(file, JSON.stringify(m, null, 2));
}

// The stage is the point: a bare rejection could be any incidental failure.
async function rejectsAt(p: Promise<void>, stage: Stage, message?: RegExp) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof SmokeError, `expected SmokeError, got ${String(e)}`);
    assert.ok(e.stage === stage, `stage ${e.stage}, wanted ${stage}: ${e.message}`);
    if (message) assert.match(e.message, message);
    return true;
  });
}

for (const app of ["hono", "express"] as App[]) {
  test(`${app}: the packed packages serve a verb`, slow, async () => {
    await smoke(app, tarballs);
  });
}

test("a missing runner wasm fails", slow, async () => {
  const bad = rewrite("@restact/runner", (p) => {
    const gen = join(p, "gen");
    const gone = readdirSync(gen).filter((f) => /^js_runner.*\.wasm$/.test(f));
    assert.ok(gone.length > 0, "fixture: the runner tarball has gen/js_runner*.wasm");
    for (const f of gone) rmSync(join(gen, f));
  });
  await rejectsAt(smoke("hono", bad), "deploy");
});

// The pair loads lazily, for wasm verbs only, so no verb call would notice it gone.
test("a missing wasm pair fails", slow, async () => {
  const bad = rewrite("@restact/runner", (p) => {
    let gone = 0;
    for (const half of ["wasm_compiler", "wasm_runner"]) {
      const dir = join(p, "gen", half);
      for (const f of readdirSync(dir).filter((f) => f.endsWith(".wasm"))) {
        rmSync(join(dir, f));
        gone++;
      }
    }
    assert.ok(
      gone > 0,
      "fixture: the runner tarball has gen/wasm_compiler and gen/wasm_runner .wasm",
    );
  });
  await rejectsAt(smoke("hono", bad), "import");
});

test("a missing dist file fails", slow, async () => {
  const bad = rewrite("@restact/core", (p) => rmSync(join(p, "dist/bearer.js")));
  await rejectsAt(smoke("hono", bad), "import");
});

test("an unresolvable workspace dependency fails", slow, async () => {
  const bad = rewrite("@restact/hono", (p) =>
    editManifest(p, (m) => {
      m.dependencies = { ...m.dependencies, "@restact/missing": "0.0.0" };
    }),
  );
  // The dead registry is what keeps the unowned @restact scope off the real npm.
  await rejectsAt(smoke("hono", bad), "install", /127\.0\.0\.1:9\/@restact/);
});

test("a workspace: range fails", slow, async () => {
  const bad = rewrite("@restact/hono", (p) =>
    editManifest(p, (m) => {
      assert.ok(m.peerDependencies?.["@restact/core"], "fixture: hono peers on @restact/core");
      m.peerDependencies["@restact/core"] = "workspace:^";
    }),
  );
  await rejectsAt(smoke("hono", bad), "manifest");
});

test("an undeclared import fails", slow, async () => {
  const bad = rewrite("@restact/core", (p) =>
    editManifest(p, (m) => {
      assert.ok(m.dependencies?.jose, "fixture: core depends on jose");
      delete m.dependencies.jose;
    }),
  );
  // The app installs jose itself; only a non-hoisted consumer layout stops core borrowing it.
  await rejectsAt(smoke("hono", bad), "import");
});

test("a taken port fails", slow, async () => {
  const squatter = createServer((_req, res) => res.writeHead(200).end("squatter"));
  squatters.push(squatter);
  await new Promise<void>((ok, fail) => {
    squatter.once("error", fail);
    squatter.listen(8787, "127.0.0.1", ok);
  });
  await rejectsAt(smoke("hono", tarballs), "start", /port 8787 is not free/);
});

// Replaces what the mounted Hono handler returns, in a copy of the hono tarball.
function withHandler(body: string): Tarballs {
  return rewrite("@restact/hono", (p) => {
    const file = join(p, "dist/index.js");
    const src = readFileSync(file, "utf8");
    const call = "return core.fetch(c.req.raw, c, target);";
    assert.ok(src.includes(call), "fixture: hono's handler still ends in core.fetch");
    writeFileSync(file, src.replace(call, body));
  });
}

test("a crashing verb handler keeps its stage and output", slow, async () => {
  const marker = "SMOKE-CRASH-MARKER";
  const bad = withHandler(`console.error("${marker}"); process.exit(1);`);
  await rejectsAt(smoke("hono", bad), "deploy", new RegExp(marker));
});

// Ctrl-C or a CI cancel must stop the server and remove the project, not leave 8787 held.
test("a signal to the smoke process stops its server and removes its files", slow, async () => {
  const pairs = join(scratch, "tarballs.json");
  // A handler that never answers keeps the smoke running, so the signal cannot arrive after a normal finish.
  writeFileSync(pairs, JSON.stringify([...withHandler("return new Promise(() => {});")]));
  const script = join(scratch, "sig-child.mts");
  const mod = pathToFileURL(join(import.meta.dirname, "smoke-pack.mts")).href;
  writeFileSync(
    script,
    `import cp from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
// Report every pid the smoke spawns, so the parent can kill exactly those groups.
const spawn = cp.spawn;
cp.spawn = (...a) => {
  const c = spawn(...a);
  console.log("SPAWNED=" + c.pid);
  return c;
};
syncBuiltinESMExports();
const { smoke } = await import(${JSON.stringify(mod)});
await smoke("hono", new Map(JSON.parse(readFileSync(${JSON.stringify(pairs)}, "utf8"))));
`,
  );
  // Never kill or clean up a server this test did not start.
  assert.ok(await portFree(8787), "8787 is already in use; stop that server and rerun");
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
  const gone = new Promise<boolean>((ok) => child.once("exit", () => ok(true)));
  const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  try {
    const until = Date.now() + 60_000;
    while (!(await portOpen(8787))) {
      assert.ok(Date.now() < until, `8787 never listened in 60 s\n${out}`);
      assert.ok(child.exitCode === null, `smoke exited before serving\n${out}`);
      await sleep(200);
    }
    child.kill("SIGINT");
    let late: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      gone,
      new Promise<boolean>((ok) => {
        late = setTimeout(() => ok(false), 5_000);
      }),
    ]);
    clearTimeout(late);
    assert.ok(exited, "the smoke process outlived SIGINT by 5 s");
    assert.equal(child.exitCode, 1, `exit code after SIGINT\n${out}`);
    // The server group is killed synchronously in the exit handler; allow the OS a moment to free the port.
    for (let i = 0; i < 20 && !(await portFree(8787)); i++) await sleep(100);
    assert.ok(await portFree(8787), "the server still holds 8787 after SIGINT");
    assert.deepEqual(
      smokeDirs().filter((d) => !tmpBefore.includes(d)),
      [],
      "SIGINT left a restact-smoke-* directory behind",
    );
  } finally {
    child.kill("SIGKILL");
    // A red run orphans the server; kill only the process groups the child reported.
    for (const m of out.matchAll(/SPAWNED=(\d+)/g)) {
      try {
        process.kill(-Number(m[1]), "SIGKILL");
      } catch {} // ESRCH: already gone
    }
    await sleep(500);
  }
});
