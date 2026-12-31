// Type-checks the TypeScript blocks of docs/external-executor.md as written there, so that no copy can drift from the
// guide. The package names resolve to the sources.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const at = (path: string) => join(ROOT, path);

// Named by their first lines: a block that is added, dropped or renamed fails here and is not passed over.
const BLOCKS: Record<string, string> = {
  "// executor.ts": "executor.ts",
  "// app.ts": "app.ts",
  "// worker.ts": "worker.ts",
  "// dev.ts, development only": "dev.ts",
  "// executor.ts, development only": "executor-dev.ts",
  "// worker.ts, development only": "worker-dev.ts",
};

// Returns what the compiler printed: empty when every block type-checks.
export function typeCheckGuide(): string {
  const guide = readFileSync(at("docs/external-executor.md"), "utf8");
  const blocks = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string);
  const firstLines = blocks.map((b) => b.slice(0, b.indexOf("\n")));
  assert.deepEqual(firstLines, Object.keys(BLOCKS), "the guide's TypeScript blocks");

  const dir = mkdtempSync(join(tmpdir(), "restact-guide-"));
  try {
    for (const [i, block] of blocks.entries())
      writeFileSync(join(dir, BLOCKS[firstLines[i] as string] as string), block);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    const paths = {
      "@restact/core": [at("packages/core/src/index.ts")],
      "@restact/core/bearer": [at("packages/core/src/bearer.ts")],
      "@restact/hono": [at("packages/hono/src/index.ts")],
      "@restact/runner": [at("packages/runner/src/index.ts")],
      "@restact/runner/process/server": [at("packages/runner/src/node/external/index.ts")],
      "@restact/runner/workerd/external": [at("packages/runner/src/workerd/external.ts")],
      miniflare: [at("packages/runner/node_modules/miniflare/dist/src/index.d.ts")],
      // As in packages/hono/test/harness.ts: the Hono under test.
      hono: [
        at(
          process.env.RESTACT_TEST_HONO === "hono-5"
            ? "packages/hono/node_modules/hono-5/dist/index.d.ts"
            : "packages/hono/node_modules/hono/dist/types/index.d.ts",
        ),
      ],
    };
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: at("tsconfig.base.json"),
        compilerOptions: { noEmit: true, typeRoots: [at("node_modules/@types")], paths },
        include: ["*.ts", at("packages/hono/test/fixtures/external/workers.d.ts")],
      }),
    );
    const r = spawnSync(
      process.execPath,
      [at("node_modules/typescript/bin/tsc"), "-p", dir, "--pretty", "false"],
      { cwd: dir, encoding: "utf8", timeout: 60_000 },
    );
    const output = r.stdout + r.stderr;
    // A compiler that did not run to its end must not read as a clean check.
    assert.ok(
      r.status === 0 || output.includes("error TS"),
      `tsc: ${r.status} ${r.signal} ${output}`,
    );
    return r.status === 0 ? "" : output;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
