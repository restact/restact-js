// 6c.N19: the uid helper runs under --permission with --allow-fs-read for the files it was given, so a module the helper
// imports that is not on that list is denied at load and every start dies at hello ("node:fs"). Only a K test, run in a
// container, noticed; this pins the helper's static import closure against the real argv builder, outside one.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHelper } from "../src/node/process/uid.ts";

const PKG = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

// The files a module loads at run time: relative imports and re-exports that are not type-only (the type strip erases
// those), and relative dynamic imports. Same reading as 6a.C16's.
function runtimeImports(file: string): string[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const stmt = /^[ \t]*(?:import|export)\b([^;'"]*?)(?:\bfrom\s*)?["']([^"']+)["']/gm;
  for (const m of text.matchAll(stmt)) {
    const head = m[1] ?? "";
    if (/^\s*type\b/.test(head) && !/^\s*type\s+from\b/.test(head)) continue;
    if (m[2]?.startsWith(".")) out.push(resolve(dirname(file), m[2]));
  }
  for (const m of text.matchAll(/^[^/\n]*\bimport\(\s*["'](\.[^"']+)["']\s*\)/gm)) {
    if (m[1]) out.push(resolve(dirname(file), m[1]));
  }
  return out;
}

function closure(entry: string): string[] {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...runtimeImports(f));
  }
  return [...seen].sort();
}

test("6c.N19 pure: the helper's import closure is exactly the files its argv lets it read", async () => {
  const argvs: (readonly string[])[] = [];
  const io = {
    spawn(argv: readonly string[]) {
      argvs.push(argv);
      throw new Error("restact-test: stop after the argv is built");
    },
    status: () => undefined,
    startTime: () => undefined,
  };
  const r = await startHelper(
    {
      node: "/usr/bin/node",
      root: PKG,
      range: { uidBase: 2000, slots: 2 },
      id: "n19",
      setpriv: "/usr/bin/setpriv",
    },
    io as never,
  );
  assert.equal(argvs.length, 1, "the intercept fired: the real builder's argv was captured");
  assert.ok("code" in r, "the fake spawn made the start refuse, so nothing ran");
  const argv = argvs[0] as readonly string[];
  const prefix = "--allow-fs-read=";
  const allowed = argv
    .filter((a) => a.startsWith(prefix))
    .map((a) => a.slice(prefix.length))
    .sort();
  const entry = argv[argv.indexOf("--max-old-space-size=32") + 1] as string;
  assert.ok(entry?.endsWith("helper.ts"), "the entry follows the node flags: " + String(entry));
  assert.deepEqual(
    closure(entry),
    allowed,
    "every module the helper loads must be allowed, and every allowed file must be loaded",
  );
});
