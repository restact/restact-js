// Packs each workspace package and checks the tarball holds what a consumer needs: LICENSE, README, package.json
// and every built file `main`, `types` and `exports` name. Needs `pnpm build` first: the runner's and core's `prepack`
// scripts rebuild their dist, so a pass for those two does not prove the build was complete. pnpm adds the workspace root's
// LICENSE to a package that has none, so the check relies on that rather than keeping a copy per package. It also refuses a
// tarball that holds a wasm core module twice, and a runner tarball without the licence texts of the code compiled into it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreCopies } from "./core-copies.mts";

// The string leaves of an `exports` value, through subpaths and conditions.
const targets = (x: unknown): string[] =>
  typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(targets) : [];

// Files that scripts/copy-assets.ts copies into dist, with their sources.
const copied = [
  { dir: "runner", packed: "dist/node/process/limit.sh", source: "src/node/process/limit.sh" },
];

// The licence texts belong to one runners archive. Their record holds that archive's hash, because its name is edited on
// every re-pin whether or not the texts were replaced.
function licences(cwd: string, tarball: string): string[] {
  const read = (file: string) => JSON.parse(readFileSync(join(cwd, "vendor", file), "utf8"));
  const { asset, assetSha256, licenses } = read("wasm-runner.pin.json");
  if (!licenses) return ["vendor/wasm-runner.pin.json records no licence texts"];
  const wrong = [];
  if (licenses.assetSha256 !== assetSha256)
    wrong.push("the licence texts are recorded for another archive than the pinned one");
  if (read("js_runner.json").asset !== asset)
    wrong.push("js_runner.json and wasm-runner.pin.json name different archives");
  const packed = spawnSync("tar", ["-xzOf", tarball, `package/vendor/${licenses.file}`], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (packed.status !== 0) wrong.push(`tarball lacks vendor/${licenses.file}`);
  else if (createHash("sha256").update(packed.stdout).digest("hex") !== licenses.sha256)
    wrong.push(`vendor/${licenses.file} does not match its pinned sha256`);
  return wrong;
}

const root = join(import.meta.dirname, "..");
const out = mkdtempSync(join(tmpdir(), "restact-pack-"));
const failures: string[] = [];

try {
  const dirs = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const dir of dirs) {
    const cwd = join(root, "packages", dir);
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
      name: string;
      main?: string;
      types?: string;
      exports?: unknown;
    };
    const dest = join(out, dir);
    const pack = spawnSync("pnpm", ["pack", "--pack-destination", dest], { cwd, encoding: "utf8" });
    if (pack.error || pack.status !== 0) {
      const why = pack.error ? pack.error.message : `${pack.stdout}${pack.stderr}`;
      failures.push(`${pkg.name}: pnpm pack failed: ${why}`);
      continue;
    }
    const tarball = join(dest, readdirSync(dest)[0] ?? "");
    const list = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
    if (list.error || list.status !== 0) {
      failures.push(`${pkg.name}: tar failed: ${list.error ? list.error.message : list.stderr}`);
      continue;
    }
    const files = new Set(list.stdout.split("\n").filter(Boolean));
    const missing: string[] = [];
    if (!files.has("package/LICENSE") && !files.has("package/LICENSE.md"))
      missing.push("package/LICENSE");
    const need = new Set(["package/package.json", "package/README.md"]);
    for (const f of [pkg.main, pkg.types, ...targets(pkg.exports)])
      if (f) need.add(`package/${f.replace(/^\.\//, "")}`);
    for (const f of need) if (!files.has(f)) missing.push(f);
    for (const f of missing) failures.push(`${pkg.name}: tarball lacks ${f}`);
    // A file the build copies beside tsc's output has to arrive unchanged.
    for (const a of copied.filter((c) => c.dir === dir)) {
      const packed = spawnSync("tar", ["-xzOf", tarball, `package/${a.packed}`], {
        encoding: "buffer",
      });
      const source = readFileSync(join(cwd, a.source));
      if (packed.status !== 0 || !packed.stdout.equals(source))
        failures.push(
          `${pkg.name}: ${a.packed} is missing from the tarball or differs from ${a.source}`,
        );
    }
    if (dir === "runner")
      for (const w of licences(cwd, tarball)) failures.push(`${pkg.name}: ${w}`);
    if ([...files].some((f) => f.endsWith(".wasm"))) {
      const unpacked = join(out, `${dir}-unpacked`);
      mkdirSync(unpacked);
      const x = spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" });
      if (x.error || x.status !== 0)
        failures.push(`${pkg.name}: tar failed: ${x.error ? x.error.message : x.stderr}`);
      else
        for (const c of coreCopies(join(unpacked, "package"))) failures.push(`${pkg.name}: ${c}`);
    }
    console.log(`${pkg.name}: ${files.size} files${missing.length > 0 ? ", incomplete" : ""}`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
