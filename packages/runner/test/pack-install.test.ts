import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";

// Catches "works from src, not from the package": installs the packed tarball into a fresh project
// and drives it by package name. Slow (prepack runs the full build).
test("the packed tarball installs and runs validate + invoke by package name", {
  timeout: 300_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "runner-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out");
  const proj = join(root, "proj");
  mkdirSync(out);
  mkdirSync(proj);

  execFileSync("pnpm", ["pack", "--pack-destination", out], { cwd: PKG, stdio: "pipe" });
  const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz")) ?? "missing.tgz");

  const listing = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.ok(
    !listing.includes("package/vendor/js_runner.wasm"),
    "tarball ships the component twice",
  );
  for (const want of ["vendor/js_runner.json", "gen/js_runner.js", "gen/integrity.js"]) {
    assert.ok(listing.includes(`package/${want}`), `tarball lacks ${want}`);
  }
  for (const want of ["dist/contract/index.js", "dist/contract/index.d.ts"]) {
    assert.ok(listing.includes(`package/${want}`), `tarball lacks ${want}`);
  }
  assert.ok(
    listing.some((f) => f.startsWith("package/dist/")),
    "tarball lacks dist/",
  );
  assert.ok(
    listing.some((f) => f.startsWith("package/gen/") && f.endsWith(".wasm")),
    "tarball lacks gen/*.wasm",
  );
  assert.deepEqual(
    listing.filter((f) => f.startsWith("package/test/") || f.includes(".claude/")),
    [],
    "tarball must not ship test/ or .claude/",
  );

  writeFileSync(join(proj, "package.json"), '{"name":"smoke","private":true,"type":"module"}');
  execFileSync(
    "npm",
    ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(root, "npm-cache"), tgz],
    {
      cwd: proj,
      stdio: "pipe",
    },
  );

  // Node's fetch refuses file: URLs, so the bytes come from fs, as in the other runner tests.
  writeFileSync(
    join(proj, "run.mjs"),
    `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRunner } from "@restact/runner";
import { createPool } from "@restact/runner/node";
import { contractChecks } from "@restact/runner/contract";
const gen = join(import.meta.dirname, "node_modules/@restact/runner/gen");
const r = createRunner({ wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) } });
const src = "function invoke(input) { return input.toUpperCase() }";
const v = await r.validate(src);
const o = await r.invoke(src, new TextEncoder().encode("hi"), { deadlineMs: 10000 });
await r.close();
const pool = createPool({ wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) } });
const po = await pool.invoke(src, new TextEncoder().encode("hi"), { deadlineMs: 20000 });
await pool.close();
const compile = contractChecks.find((c) => c.id === "p1-compile-settles");
const cr = await compile.run(() => createPool({ size: 2, maxWorkers: 4, wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) } }));
console.log(JSON.stringify({ contract: { checks: contractChecks.length, compile: cr.status }, v, text: o.ok ? new TextDecoder().decode(o.value) : o, pool: po.ok ? new TextDecoder().decode(po.value) : po }));
`,
  );
  const res = execFileSync(process.execPath, ["run.mjs"], { cwd: proj, encoding: "utf8" });
  assert.deepEqual(JSON.parse(res.trim().split("\n").pop() ?? ""), {
    v: { ok: true },
    text: "HI",
    pool: "HI",
    contract: { checks: 14, compile: "pass" },
  });
});
