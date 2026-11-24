import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { type App, packAll, SmokeError, type Stage, smoke, type Tarballs } from "./smoke-pack.mts";

// Fresh-project smoke: the packed tarballs, installed outside the workspace, must serve a verb over HTTP.
// Each negative test breaks one thing in a copy of a tarball and pins the stage that has to catch it.
const slow = { timeout: 300_000 };
const smokeDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("restact-smoke-"));

let scratch = "";
let tarballs: Tarballs;
let tmpBefore: string[] = [];

before(() => {
  // Not restact-smoke-*: that prefix is the smoke's own, and the leak check below watches it.
  scratch = mkdtempSync(join(tmpdir(), "restact-smoketest-"));
  tarballs = packAll(join(scratch, "packed"));
}, slow);

after(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
  tmpBefore = smokeDirs();
});
afterEach(() => {
  // A failed smoke must still remove its temp project, or CI hosts fill up.
  assert.deepEqual(
    smokeDirs().filter((d) => !tmpBefore.includes(d)),
    [],
    "smoke left a restact-smoke-* directory behind",
  );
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
async function rejectsAt(p: Promise<void>, ...stages: Stage[]) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof SmokeError, `expected SmokeError, got ${String(e)}`);
    assert.ok(
      stages.includes(e.stage),
      `stage ${e.stage}, wanted ${stages.join(" or ")}: ${e.message}`,
    );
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
  await rejectsAt(smoke("hono", bad), "start", "deploy");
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
  await rejectsAt(smoke("hono", bad), "install");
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
  await new Promise<void>((ok, fail) => {
    squatter.once("error", fail);
    squatter.listen(8787, "127.0.0.1", ok);
  });
  try {
    await rejectsAt(smoke("hono", tarballs), "start");
  } finally {
    await new Promise((ok) => squatter.close(ok));
  }
});
