// Packs each workspace package and checks the tarball holds what a consumer needs: LICENSE, README, package.json
// and the built files `main` and `types` name. Needs `pnpm build` first. pnpm adds the workspace root's LICENSE
// to a package that has none, so the check relies on that rather than keeping a copy per package.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = mkdtempSync(join(tmpdir(), "restact-pack-"));
const failures: string[] = [];

try {
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const cwd = join(root, "packages", dir);
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
      name: string;
      main?: string;
      types?: string;
    };
    const dest = join(out, dir);
    const pack = spawnSync("pnpm", ["pack", "--pack-destination", dest], { cwd, encoding: "utf8" });
    if (pack.status !== 0) {
      failures.push(`${pkg.name}: pnpm pack failed\n${pack.stdout}${pack.stderr}`);
      continue;
    }
    const tarball = join(dest, readdirSync(dest)[0] ?? "");
    const list = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
    if (list.status !== 0) {
      failures.push(`${pkg.name}: tar failed\n${list.stderr}`);
      continue;
    }
    const files = new Set(list.stdout.split("\n").filter(Boolean));
    const missing: string[] = [];
    if (!files.has("package/LICENSE") && !files.has("package/LICENSE.md"))
      missing.push("package/LICENSE");
    const need = ["package/package.json", "package/README.md"];
    for (const f of [pkg.main, pkg.types]) if (f) need.push(`package/${f.replace(/^\.\//, "")}`);
    for (const f of need) if (!files.has(f)) missing.push(f);
    for (const f of missing) failures.push(`${pkg.name}: tarball lacks ${f}`);
    console.log(`${pkg.name}: ${files.size} files${missing.length > 0 ? ", incomplete" : ""}`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
