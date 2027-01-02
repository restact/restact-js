// ADR 0042 slice X5c: the executor server's socket directory must lie outside what bubblewrap binds into a child.
// Pure but for X5c.05, which reads the host, and X5c.09, which makes one link in a temporary directory.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkSandbox,
  readSandboxSources,
  resolveSource,
  type SandboxSource,
} from "../src/node/external/sandbox.ts";

const src = (path: string, real = path): SandboxSource => ({ path, real });
const lies = (dir: string, source: string) => ({
  code: "socket-in-sandbox",
  values: { dir, source },
});

const SOURCES: readonly SandboxSource[] = [
  src("/usr/lib"),
  // A source whose own path is a link: what is compared is where it leads.
  src("/usr/lib64", "/srv/lib64-real"),
  src("/opt/pkg"),
];

describe("X5c.04 checkSandbox", () => {
  for (const [name, dir, source] of [
    ["the directory is a source", "/usr/lib", "/usr/lib"],
    ["below a source", "/usr/lib/restact/run", "/usr/lib"],
    ["below the resolved path of a linked source", "/srv/lib64-real/s", "/srv/lib64-real"],
  ] as const) {
    test("X5c.04 refuses: " + name, () => {
      assert.deepEqual(checkSandbox(dir, SOURCES), [lies(dir, source)]);
    });
  }
  test("X5c.04 passes a name that only starts alike, a parent of a source and an unrelated path", () => {
    for (const dir of ["/usr/libexec/x", "/usr", "/opt", "/opt/pkg-2", "/run/restact"]) {
      assert.deepEqual(checkSandbox(dir, SOURCES), [], dir);
    }
  });
  test("X5c.04 names the first source that holds the directory, once", () => {
    const nested = [src("/srv"), src("/srv/app")];
    assert.deepEqual(checkSandbox("/srv/app/s", nested), [lies("/srv/app/s", "/srv")]);
  });
  test("X5c.04 a source that cannot be resolved refuses whatever the directory is", () => {
    const unread = (path: string, errno: string): SandboxSource => ({ path, errno });
    const refused = (dir: string, source: string, errno: string) => ({
      code: "socket-in-sandbox",
      values: { dir, source, errno },
    });
    const gone = [unread("/gone", "ENOENT"), unread("/shut", "EACCES")];
    for (const dir of ["/run/restact", "/gone", "/"]) {
      assert.deepEqual(
        checkSandbox(dir, gone),
        [refused(dir, "/gone", "ENOENT"), refused(dir, "/shut", "EACCES")],
        dir,
      );
    }
    // Beside a source that holds the directory, both are reported.
    const both = checkSandbox("/usr/lib/s", [unread("/gone", "ENOENT"), src("/usr/lib")]);
    assert.deepEqual(
      [...both].sort((a, b) => String(a.values.source).localeCompare(String(b.values.source))),
      [refused("/usr/lib/s", "/gone", "ENOENT"), lies("/usr/lib/s", "/usr/lib")],
    );
  });
});

describe("X5c.05 readSandboxSources", () => {
  const skip = process.platform === "linux" ? false : "the sources are read on Linux";
  test("X5c.05 holds the package root and Node, resolved, once each", { skip }, () => {
    const sources = readSandboxSources();
    const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
    const reals = sources.map((s) => {
      assert.ok("real" in s, "unresolved: " + JSON.stringify(s));
      return s.real;
    });
    for (const p of [root, realpathSync(process.execPath)]) {
      assert.equal(reals.filter((r) => r === p).length, 1, p + " in " + reals.join(", "));
    }
    const paths = sources.map((s) => s.path);
    assert.equal(new Set(paths).size, paths.length, "each once: " + paths.join(", "));
    // The system directories that bubblewrap binds are there too.
    for (const p of ["/usr/bin", "/usr/lib"]) assert.ok(paths.includes(p), p);
  });
  test("X5c.05 gives no source on another platform", () => {
    assert.deepEqual(readSandboxSources("darwin"), []);
  });
});

describe("X5c.09 resolveSource", () => {
  const fresh = (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "restact-x5c-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  test("X5c.09 a path through a link gives the real one", (t) => {
    const dir = fresh(t);
    const real = join(dir, "real");
    if (process.platform === "win32") mkdirSync(real);
    else writeFileSync(real, "");
    const link = join(dir, "link");
    symlinkSync(real, link, "junction");
    assert.deepEqual(resolveSource(link), { path: link, real: realpathSync(real) });
  });
  test("X5c.09 a missing path gives its errno and no resolved path", (t) => {
    const gone = join(fresh(t), "gone");
    assert.deepEqual(resolveSource(gone), { path: gone, errno: "ENOENT" });
  });
});
