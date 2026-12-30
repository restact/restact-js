import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { coreCopies } from "./core-copies.mts";
// A namespace too, so a judge that is not exported yet fails its own tests and not the load of the whole file.
import * as smokePack from "./smoke-pack.mts";
import {
  type App,
  cooldown,
  packAll,
  SmokeError,
  type Stage,
  smoke,
  type Tarballs,
} from "./smoke-pack.mts";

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

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
// Resolves false when the child outlives `ms`.
const endsWithin = async (exited: Promise<void>, ms: number) => {
  let late: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((ok) => {
      late = setTimeout(() => ok(false), ms);
    }),
  ]);
  clearTimeout(late);
  return r;
};

before(async () => {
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
  tarballs = await packAll(join(scratch, "packed"));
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
  for (const port of [8787, 8788, 8789]) assert.ok(await portFree(port), `port ${port} still held`);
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
  await rejectsAt(smoke("hono", bad), "import");
});

// The pair loads lazily, for wasm verbs only, so no verb call would notice it gone. One half per run, so a
// check that covers only one of the two maps is caught. The two JSPI builds load only where the engine has JSPI, so again
// only their hashes show a file gone. Their directories hold their conditional-host-import modules, hence the wider
// pattern; the core modules they share go with the sync builds' files.
for (const half of ["wasm_compiler", "wasm_runner", "js_runner_jspi", "wasm_runner_jspi"]) {
  test(`a missing ${half} module fails`, slow, async () => {
    const bad = rewrite("@restact/runner", (p) => {
      const dir = join(p, "gen", half);
      const gone = readdirSync(dir).filter((f) => f.endsWith(".wasm"));
      assert.ok(gone.length > 0, `fixture: the runner tarball has gen/${half} .wasm`);
      for (const f of gone) rmSync(join(dir, f));
    });
    await rejectsAt(
      smoke("hono", bad),
      "import",
      new RegExp(`gen/${half}/${half}\\..*\\.wasm is missing`),
    );
  });
}

for (const [core, copy] of [
  ["js_runner.core.wasm", "js_runner_jspi/js_runner_jspi.core.wasm"],
  ["wasm_runner/wasm_runner.core2.wasm", "wasm_runner_jspi/wasm_runner_jspi.core2.wasm"],
] as const) {
  test(`a second copy of ${core} fails`, slow, async () => {
    const bad = rewrite("@restact/runner", (p) =>
      copyFileSync(join(p, "gen", core), join(p, "gen", copy)),
    );
    await rejectsAt(smoke("hono", bad), "import", /\.wasm is a second copy of \S+\.wasm/);
  });
}

test("coreCopies passes the small modules two JSPI builds repeat, and names a copy whatever it is called", () => {
  const dir = mkdtempSync(join(scratch, "copies-"));
  mkdirSync(join(dir, "gen/a_jspi"), { recursive: true });
  mkdirSync(join(dir, "gen/b_jspi"));
  writeFileSync(join(dir, "gen/a.core.wasm"), "core");
  writeFileSync(join(dir, "gen/a_jspi/a_jspi.conditional-host-import-0.wasm"), "small");
  writeFileSync(join(dir, "gen/b_jspi/b_jspi.conditional-host-import-3.wasm"), "small");
  assert.deepEqual(coreCopies(dir), []);
  writeFileSync(join(dir, "gen/b_jspi/other.wasm"), "core");
  assert.deepEqual(coreCopies(dir), ["gen/b_jspi/other.wasm is a second copy of gen/a.core.wasm"]);
});

// A glue .js is checked by hash only: it is not in the per-file maps, and a changed byte still imports.
for (const glue of ["gen/wasm_runner_jspi/wasm_runner_jspi.js", "gen/js_runner.js"]) {
  test(`a changed byte in ${glue} fails`, slow, async () => {
    const bad = rewrite("@restact/runner", (p) => {
      const file = join(p, glue);
      assert.ok(existsSync(file), `fixture: the runner tarball has ${glue}`);
      writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
    });
    await rejectsAt(smoke("hono", bad), "import", /does not match its hash/);
  });
}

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
    const call = "const res = await core.fetch(c.req.raw, c, target);";
    assert.ok(src.includes(call), "fixture: hono's handler still awaits core.fetch");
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
  const gone = new Promise<void>((ok) => child.once("exit", () => ok()));
  try {
    const until = Date.now() + 60_000;
    while (!(await portOpen(8787))) {
      assert.ok(Date.now() < until, `8787 never listened in 60 s\n${out}`);
      assert.ok(child.exitCode === null, `smoke exited before serving\n${out}`);
      await sleep(200);
    }
    child.kill("SIGINT");
    assert.ok(await endsWithin(gone, 5_000), "the smoke process outlived SIGINT by 5 s");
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

// The root pnpm-workspace.yaml's cooldown is copied into the consumer project by hand, without a YAML parser.
const entries = (text: string) =>
  cooldown(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));

function installError(fn: () => unknown) {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof SmokeError, `expected SmokeError, got ${String(e)}`);
    assert.equal(e.stage, "install");
    return true;
  });
}

test("cooldown copies a minimumReleaseAge that has a number, with or without a comment", () => {
  assert.match(cooldown("minimumReleaseAge: 4320\n"), /^minimumReleaseAge: 4320$/m);
  assert.match(cooldown("minimumReleaseAge: 4320 # three days\n"), /^minimumReleaseAge: 4320/m);
  // A checkout with CRLF line ends must not be rejected.
  assert.match(cooldown("minimumReleaseAge: 4320\r\n"), /^minimumReleaseAge: 4320/m);
  assert.match(cooldown("minimumReleaseAge: 4320 # d\r\n"), /^minimumReleaseAge: 4320/m);
});

// A key with no value copies as null, which pnpm 12.15.0 treats as unset, so its own shorter default window
// applies; an absent key has the same result. The copy does not parse YAML, so any other form than a plain
// integer on the key's line is rejected too.
const noCooldown: [string, string][] = [
  ["nothing after it", "minimumReleaseAge:\n"],
  ["a blank line, then an indented value", "minimumReleaseAge:\n\n  4320\n"],
  ["a comment, then an indented value", "minimumReleaseAge:\n# days\n  4320\n"],
  ["only a comment on its line", "minimumReleaseAge: # days\n"],
  ["a non-number", "minimumReleaseAge: soon\n"],
  ["a comment glued to the number", "minimumReleaseAge: 4320#x\n"],
  ["letters after the number", "minimumReleaseAge: 4320abc\n"],
  ["no space after the colon", "minimumReleaseAge:4320\n"],
  ["no such key", "packages:\n  - a\n"],
];
for (const [name, text] of noCooldown) {
  test(`cooldown rejects a minimumReleaseAge with ${name}`, () => {
    installError(() => cooldown(text));
  });
}

test("cooldown keeps every exclude entry across a blank line or a column-0 comment", () => {
  for (const bullet of ["  - ", "- "]) {
    const text = [
      "minimumReleaseAge: 4320",
      "minimumReleaseAgeExclude:",
      "",
      `${bullet}first`,
      "",
      "# a note at column 0",
      `${bullet}second`,
      "# another note",
      "",
      `${bullet}third`,
      "",
    ].join("\n");
    assert.deepEqual(entries(text), ["- first", "- second", "- third"], `bullet "${bullet}"`);
  }
});

test("cooldown does not copy the next key or its entries", () => {
  for (const bullet of ["  - ", "- "]) {
    const text = [
      "minimumReleaseAge: 4320",
      "minimumReleaseAgeExclude:",
      `${bullet}kept`,
      "",
      "# workerd's script is not needed",
      "allowBuilds:",
      "  workerd: false",
      `${bullet}stray`,
      "",
    ].join("\n");
    const out = cooldown(text);
    assert.deepEqual(entries(text), ["- kept"], `bullet "${bullet}"`);
    assert.ok(!out.includes("allowBuilds"), out);
    assert.ok(!out.includes("workerd"), out);
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A fake pnpm running `script` (PIDFILE stands for the pid file). HANG starts a descendant, records both pids and
// waits on it for five minutes, so killing only pnpm's own pid leaves the descendant alive.
function fakePnpm(dir: string, script: string): { bin: string; pidFile: string } {
  const bin = join(dir, "bin");
  const pidFile = join(dir, "pnpm.pid");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/sh\n${script.replaceAll("PIDFILE", JSON.stringify(pidFile))}\n`,
    { mode: 0o755 },
  );
  return { bin, pidFile };
}

const HANG = 'sleep 300 &\necho "$$ $!" > PIDFILE\nwait';

// Resolves the recorded pids: pnpm's own, then its descendant's.
async function fakePids(pidFile: string, child: ReturnType<typeof spawn>, out: () => string) {
  const until = Date.now() + 20_000;
  // The trailing newline marks a complete write.
  while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"))) {
    assert.ok(Date.now() < until, `the fake pnpm never ran\n${out()}`);
    assert.ok(child.exitCode === null && child.signalCode === null, `child ended early\n${out()}`);
    await sleep(50);
  }
  return readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
}

// Resolves the pids still alive after a grace period.
async function stillAlive(pids: number[]) {
  for (let i = 0; i < 30 && pids.some(alive); i++) await sleep(100);
  return pids.filter(alive);
}

// Kills exactly the recorded pids, for a red run that left them.
function reap(pids: number[]) {
  for (const p of pids) {
    try {
      process.kill(p, "SIGKILL");
    } catch {} // ESRCH: already gone
  }
}

function packChild(dir: string, header: string, body: string) {
  const script = join(dir, "pack-child.mts");
  const mod = pathToFileURL(join(import.meta.dirname, "smoke-pack.mts")).href;
  writeFileSync(
    script,
    `${header}
import { packAll } from ${JSON.stringify(mod)};
${body.replace("DEST", JSON.stringify(join(dir, "packed")))}
`,
  );
  const { bin, pidFile } = fakePnpm(dir, HANG);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
  const exited = new Promise<void>((ok) => child.once("exit", () => ok()));
  return { child, pidFile, exited, out: () => out };
}

// Ctrl-C during pnpm pack must stop the pack at once and kill pnpm and its descendants, not wait for them.
test("a signal during pnpm pack ends the process at once and kills pnpm", slow, async () => {
  const dir = mkdtempSync(join(scratch, "pack-sig-"));
  const { child, pidFile, exited, out } = packChild(
    dir,
    "",
    `try { await packAll(DEST); } catch (e) { console.log("PACKERR=" + e.message); }`,
  );
  let pids: number[] = [];
  try {
    pids = await fakePids(pidFile, child, out);
    // To the child only, not its group: the pnpm must die because the smoke kills it.
    child.kill("SIGINT");
    assert.ok(await endsWithin(exited, 5_000), `the process outlived SIGINT by 5 s\n${out()}`);
    assert.equal(
      child.exitCode,
      1,
      `exit code after SIGINT (signal ${child.signalCode})\n${out()}`,
    );
    assert.deepEqual(
      await stillAlive(pids),
      [],
      "pnpm pack or its descendant outlived the smoke process",
    );
  } finally {
    child.kill("SIGKILL");
    reap(pids);
    rmSync(dir, { recursive: true, force: true });
  }
});

// A reader that closes its end of a pipe (a --test parent that exits on the group signal) makes the next write raise
// EPIPE. Under node --test the reporter's own write to a closed stdout ends the process with code 7 before any exit
// handler runs, so the child keeps the NODE_TEST_CONTEXT that node --test sets. The stderr case exists because an
// unhandled EPIPE there otherwise leaves the process running with its children alive.
for (const stream of ["stdout", "stderr"] as const) {
  test(`a closed ${stream} under node:test still runs the exit handlers`, slow, async () => {
    const dir = mkdtempSync(join(scratch, "pack-pipe-"));
    const { child, pidFile, exited, out } = packChild(
      dir,
      'import { test } from "node:test";',
      // stdout: the reporter writes on each subtest, and that write is what exits 7; a write from the test body
      // is only recorded as a failure. stderr: ticks make the write certain, without racing a signal.
      stream === "stdout"
        ? `test("holds a pack open", async (t) => {
  const pack = packAll(DEST);
  pack.catch(() => {});
  for (let i = 0; i < 200; i++) await t.test("s" + i, () => new Promise((r) => setTimeout(r, 50)));
  await pack;
});`
        : `test("holds a pack open", async () => {
  const ticks = setInterval(() => process.stderr.write("tick\\n"), 50);
  try { await packAll(DEST); } finally { clearInterval(ticks); }
});`,
    );
    let pids: number[] = [];
    try {
      pids = await fakePids(pidFile, child, out);
      child[stream].destroy();
      assert.ok(
        await endsWithin(exited, 5_000),
        `the process outlived a closed ${stream} by 5 s\n${out()}`,
      );
      assert.equal(
        child.exitCode,
        1,
        `exit code after the close (signal ${child.signalCode})\n${out()}`,
      );
      assert.deepEqual(
        await stillAlive(pids),
        [],
        `pnpm pack or its descendant outlived the process after its ${stream} closed`,
      );
    } finally {
      child.kill("SIGKILL");
      reap(pids);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a failing pnpm pack names the package, the exit code and pnpm's output", slow, async () => {
  const dir = mkdtempSync(join(scratch, "pack-fail-"));
  const { bin } = fakePnpm(dir, 'echo "PACK-FAIL-MARKER"\nexit 3');
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await assert.rejects(packAll(join(dir, "packed")), (e) => {
      assert.ok(e instanceof SmokeError, `expected SmokeError, got ${String(e)}`);
      assert.equal(e.stage, "pack");
      assert.match(e.message, /^@restact\/\S+: /, "starts with the package name");
      assert.match(e.message, /exited 3/);
      assert.match(e.message, /PACK-FAIL-MARKER/);
      return true;
    });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the process pool example (ADR 0024 slice 9, task 7) -----------------------------------------------------------

const POOL = "process-pool" as App;
const repo = join(import.meta.dirname, "..");

// The judge of what a started server printed: it returns for a contained pool and throws a start-stage SmokeError.
function judge(output: string): void {
  const f = (smokePack as Record<string, unknown>).judgeStart;
  assert.equal(typeof f, "function", "smoke-pack.mts exports no judgeStart");
  (f as (output: string) => void)(output);
}

const CONTAINED = { preset: "bubblewrap", reach: "test", uncontained: false, notContained: [] };
const printed = (report: object) =>
  `listening on http://127.0.0.1:8789/restact\nCONTAINMENT=${JSON.stringify(report)}\nTOKEN=t\n`;

function judged(output: string, message?: RegExp) {
  assert.throws(
    () => judge(output),
    (e) => {
      assert.ok(e instanceof SmokeError, `expected SmokeError, got ${String(e)}`);
      assert.equal(e.stage, "start", e.message);
      if (message) assert.match(e.message, message);
      return true;
    },
    output,
  );
}

test("9f.01 a report of a tested bubblewrap pool passes the judge", () => {
  judge(printed(CONTAINED));
});

test("9f.01 any other report, no report, a TypeError and a crash fail the judge", () => {
  judge(printed(CONTAINED)); // the control: the judge does not fail everything
  const { uncontained: _, ...unsaid } = CONTAINED;
  for (const report of [
    { ...CONTAINED, preset: "uid" },
    { ...CONTAINED, preset: "operator" },
    { ...CONTAINED, preset: "none" },
    { ...CONTAINED, reach: "floor" },
    { ...CONTAINED, reach: "skip" },
    { ...CONTAINED, uncontained: true },
    unsaid,
    {},
  ])
    judged(printed(report));
  judged("listening on http://127.0.0.1:8789/restact\nTOKEN=t\n");
  judged("CONTAINMENT=not-json\nTOKEN=t\n");
  judged("TypeError: createProcessPool is not a function\n    at file:///app/src/server.ts:9:1\n");
  judged("Segmentation fault (core dumped)\n");
  judged("");
});

test("9f.02 every refusal fails the judge, and the message has the code", () => {
  const texts = JSON.parse(
    readFileSync(join(repo, "packages/runner/test/fixtures/process/refusal-texts.json"), "utf8"),
  ) as Record<string, { text: string }>;
  const codes = Object.keys(texts);
  assert.ok(codes.includes("bwrap-absent") && codes.length > 50, codes.join(" "));
  for (const code of codes) judged(`${texts[code]?.text}\n`, new RegExp(`\\(${code}\\)`));
});

// Nothing a test below starts may reach the proof, on a red run either: every child_process call in the consumer
// throws, so no canary and no child of a pool can start. The record shows that the guard loaded and was never called.
function guarded(change: (pkgDir: string, entry: string) => void): {
  bad: Tarballs;
  record: string;
} {
  const record = join(scratch, `spawns-${n}`);
  const bad = rewrite("@restact/runner", (p) => {
    const entry = join(p, "dist/node/process/index.js");
    assert.ok(existsSync(entry), "fixture: the runner tarball has the ./process entry");
    change(p, entry);
    const guard = `import __cp from "node:child_process";
import { appendFileSync as __note } from "node:fs";
import { syncBuiltinESMExports as __sync } from "node:module";
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"])
  __cp[name] = () => {
    __note(${JSON.stringify(record)}, "spawn " + name + "\\n");
    throw new Error("a child process refused by the smoke test");
  };
__sync();
__note(${JSON.stringify(record)}, "armed\\n");
`;
    writeFileSync(entry, guard + readFileSync(entry, "utf8"));
  });
  return { bad, record };
}

function assertGuardHeld(record: string) {
  const seen = readFileSync(record, "utf8").split("\n").filter(Boolean);
  assert.ok(seen.includes("armed"), "the spawn guard never loaded");
  assert.deepEqual(
    seen.filter((l) => l !== "armed"),
    [],
    "the consumer tried to start a child",
  );
}

// A stand-in entry whose pool is the worker pool under a report that says it is not contained.
test("9f.01 the smoke judges the report of the server it started", slow, async () => {
  const report = { ...CONTAINED, reach: "skip", uncontained: true };
  const { bad, record } = guarded((_p, entry) =>
    writeFileSync(
      entry,
      `import { createPool } from "../index.js";
export class ProcessPoolRefusedError extends Error {}
export async function createProcessPool() {
  return Object.assign(createPool({ size: 1 }), { containment: ${JSON.stringify(report)} });
}
`,
    ),
  );
  await rejectsAt(smoke(POOL, bad), "start", /CONTAINMENT=\{.*"uncontained":true/);
  assertGuardHeld(record);
});

// No gate: the entry refuses a package with a file missing before it reads the host or starts anything.
test(
  "9f.03 a runner tarball without limit.sh fails at the start stage with the file's name",
  slow,
  async () => {
    const { bad, record } = guarded((p) => {
      const file = join(p, "dist/node/process/limit.sh");
      assert.ok(existsSync(file), "fixture: the runner tarball has dist/node/process/limit.sh");
      rmSync(file);
    });
    await rejectsAt(
      smoke(POOL, bad),
      "start",
      /server exited 1[\s\S]*files were not found[\s\S]*dist\/node\/process\/limit\.sh/,
    );
    assertGuardHeld(record);
  },
);

// Every file under examples/, and the fenced blocks of the READMEs and of the guides under docs/. The decision
// records and plans are not guides.
function snippets(): [string, string][] {
  const found: [string, string][] = [];
  const walk = (dir: string, skip: string[]): string[] =>
    readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((d) => {
      const path = `${dir}/${d.name}`;
      if (["node_modules", "dist", ...skip].includes(d.name)) return [];
      if (d.isDirectory()) return walk(path, skip);
      return d.isFile() ? [path] : [];
    });
  const read = (path: string) => readFileSync(join(repo, path), "utf8");
  for (const path of walk("examples", []))
    if (!path.endsWith(".md")) found.push([path, read(path)]);
  const pages = [
    "README.md",
    ...walk("docs", ["decisions", "superpowers"]),
    ...walk("examples", []),
    ...readdirSync(join(repo, "packages")).map((p) => `packages/${p}/README.md`),
  ].filter((p) => p.endsWith(".md") && existsSync(join(repo, p)));
  for (const path of pages)
    for (const block of read(path).matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm))
      found.push([path, block[1] ?? ""]);
  return found;
}

test("9f.04 no example and no code block of a README or a guide turns the sandbox off", () => {
  const all = snippets();
  const paths = new Set(all.map(([path]) => path));
  // The scan reaches the process pool's example, its README's blocks and the guide of the executor.
  for (const want of [
    "examples/process-pool-node/src/server.ts",
    "examples/process-pool-node/README.md",
    "docs/process-executor.md",
  ])
    assert.ok(paths.has(want), `not scanned: ${want}`);
  assert.deepEqual(
    all.filter(([, text]) => /\buncontained["']?\s*[:=]\s*true\b/.test(text)).map(([p]) => p),
    [],
  );
});

const live = process.env.RESTACT_PROOF_LIVE === "1" && process.env.RESTACT_BWRAP === "1";

test("9f.L01 the packed packages serve a verb from the example, on a contained pool", {
  ...slow,
  skip: live ? false : "needs RESTACT_PROOF_LIVE=1 and RESTACT_BWRAP=1",
}, async () => {
  await smoke(POOL, tarballs);
});
