// Builds the scratch project of the one-time hosted run: the packed runner and core, an exact wrangler pin, the three configs
// and the mains they name. Packing, listing a tarball and installing are injected so a test can run the whole step without any.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

type Json = Record<string, unknown>;
export type Config = Json;
export type Steps = {
  pack(pkgDir: string, destDir: string): Promise<string>;
  /** The entry names of a tarball. */
  list(tarball: string): Promise<string[]>;
  install(args: string[], cwd: string): Promise<void>;
};

export const WRANGLER_VERSION = "4.172.1";
// The cutoff is the workspace's 3-day cooldown applied to the whole tree, wrangler's dependencies included.
export const NPM_FLAGS: readonly string[] = [
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
  "--before=2026-12-10T00:00:00Z",
];

const KIT = import.meta.dirname;
const NAMES = ["executor", "probe", "front"] as const;
const MAINS = { executor: "executor-main.ts", probe: "probe-main.ts", front: "front-main.ts" };
const COMPONENT = "component.bin";
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// 00:00 UTC two days after the run date: a forgotten teardown then fails closed on its own.
export function untilFor(runDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(runDate);
  if (m === null) throw new Error("run date must be YYYY-MM-DD");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d)
    throw new Error("run date is not a calendar date");
  return new Date(Date.UTC(y, mo - 1, d + 2)).toISOString().replace(".000Z", "Z");
}

// The fallback for a wrangler that refuses "exports": the same classes declared by migration. A config that no longer has
// exports is left as it is, so a second rewrite cannot empty the class list.
export function withMigrations(config: Config): Config {
  if (!("exports" in config)) return config;
  const { exports, ...rest } = config;
  const classes = Object.keys((exports ?? {}) as Json);
  return { ...rest, migrations: [{ tag: "v1", new_sqlite_classes: classes }] };
}

const frontVars = (runDate: string) => ({
  W8_RUN: "run of " + runDate,
  W8_UNTIL: untilFor(runDate),
});

// JSONC: comments and trailing commas, outside strings.
function parseJsonc(text: string): Json {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Json;
}

// The kit's own files are imported from the repo by absolute path: they hold no package import, and the packed packages
// resolve from the scratch's node_modules because the main itself sits there.
function mainFor(name: (typeof NAMES)[number]): string {
  return readFileSync(join(KIT, MAINS[name]), "utf8").replace(
    /(from\s+)"(\.\/[^"]+\.ts)"/g,
    (_m, from: string, rel: string) => from + JSON.stringify(join(KIT, rel)),
  );
}

// Counts the files a tarball holds under package/dist/ and refuses one with none.
async function distCount(name: string, tarball: string, steps: Steps): Promise<number> {
  const n = (await steps.list(tarball)).filter(
    (e) => e.startsWith("package/dist/") && !e.endsWith("/"),
  ).length;
  if (n === 0)
    throw new Error(name + " was packed without dist/ (" + tarball + "): its build did not run");
  return n;
}

export async function buildScratch(o: {
  out: string;
  runDate: string;
  repoRoot: string;
  steps: Steps;
}): Promise<Json> {
  const until = untilFor(o.runDate);
  const out = resolve(o.out);
  const tarDir = join(out, "tarballs");
  mkdirSync(tarDir, { recursive: true });
  const runner = await o.steps.pack(join(o.repoRoot, "packages", "runner"), tarDir);
  const core = await o.steps.pack(join(o.repoRoot, "packages", "core"), tarDir);
  // Each package's prepack builds it; a tarball without dist/ would install fine and fail only inside the bundle.
  const distEntries = {
    runner: await distCount("@restact/runner", runner, o.steps),
    core: await distCount("@restact/core", core, o.steps),
  };
  const dep = (p: string) => "file:" + relative(out, p);
  writeFileSync(
    join(out, "package.json"),
    JSON.stringify(
      {
        name: "restact-w8-scratch",
        private: true,
        type: "module",
        dependencies: {
          "@restact/core": dep(core),
          "@restact/runner": dep(runner),
          wrangler: WRANGLER_VERSION,
        },
      },
      null,
      2,
    ) + "\n",
  );
  await o.steps.install(["install", ...NPM_FLAGS], out);
  const lock = join(out, "package-lock.json");
  if (!existsSync(lock)) throw new Error("npm install left no package-lock.json");

  const source = join(o.repoRoot, "packages", "runner", "test", "fixtures", "wasm", "probe.wasm");
  copyFileSync(source, join(out, COMPONENT));
  for (const n of NAMES) {
    const c = parseJsonc(readFileSync(join(KIT, "wrangler." + n + ".jsonc"), "utf8"));
    if (n === "front") c.vars = frontVars(o.runDate);
    writeFileSync(join(out, "wrangler." + n + ".jsonc"), JSON.stringify(c, null, 2) + "\n");
    writeFileSync(join(out, MAINS[n]), mainFor(n));
  }

  const record = {
    wrangler: WRANGLER_VERSION,
    runDate: o.runDate,
    until,
    npmFlags: [...NPM_FLAGS],
    tarballs: {
      runner: { sha256: sha256(readFileSync(runner)), distEntries: distEntries.runner },
      core: { sha256: sha256(readFileSync(core)), distEntries: distEntries.core },
    },
    lockfileSha256: sha256(readFileSync(lock)),
    component: { source, sha256: sha256(readFileSync(source)), path: COMPONENT },
  };
  writeFileSync(join(out, "build-record.json"), JSON.stringify(record, null, 2) + "\n");
  return record;
}

// Sets the run date and expiry in an already built scratch. The expiry follows the day the run starts, so the burst a day
// later is still inside it; a scratch built the day before would otherwise expire first.
export function stampRun(out: string, runDate: string): { runDate: string; until: string } {
  const vars = frontVars(runDate);
  const frontPath = join(out, "wrangler.front.jsonc");
  const front = parseJsonc(readFileSync(frontPath, "utf8"));
  writeFileSync(frontPath, JSON.stringify({ ...front, vars }, null, 2) + "\n");
  const recordPath = join(out, "build-record.json");
  if (existsSync(recordPath)) {
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Json;
    writeFileSync(
      recordPath,
      JSON.stringify({ ...record, runDate, until: vars.W8_UNTIL }, null, 2) + "\n",
    );
  }
  return { runDate, until: vars.W8_UNTIL };
}

const run = promisify(execFile);

// Real steps. The packed directory gets exactly one new .tgz per pack.
const realSteps: Steps = {
  async pack(pkgDir, destDir) {
    const before = new Set(readdirSync(destDir));
    await run("pnpm", ["pack", "--pack-destination", destDir], { cwd: pkgDir });
    const added = readdirSync(destDir).filter((f) => f.endsWith(".tgz") && !before.has(f));
    if (added.length !== 1)
      throw new Error("pack in " + pkgDir + " wrote " + added.length + " files");
    return join(destDir, added[0] as string);
  },
  async list(tarball) {
    const { stdout } = await run("tar", ["-tzf", tarball], { maxBuffer: 64 * 1024 * 1024 });
    return stdout.split("\n").filter((l) => l !== "");
  },
  async install(args, cwd) {
    await run("npm", args, { cwd });
  },
};

// Rewrites the scratch's three configs for a wrangler that refuses "exports".
function toMigrations(out: string): void {
  for (const n of NAMES) {
    const p = join(out, "wrangler." + n + ".jsonc");
    writeFileSync(
      p,
      JSON.stringify(withMigrations(parseJsonc(readFileSync(p, "utf8"))), null, 2) + "\n",
    );
  }
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const out = flag(argv, "--out");
  if (out === undefined) {
    console.error("build: --out <scratch directory> is required");
    process.exit(2);
  }
  const runDate = flag(argv, "--run-date") ?? new Date().toISOString().slice(0, 10);
  if (argv.includes("--migrations")) {
    toMigrations(out);
    console.log("build: configs rewritten to migrations");
  } else if (argv.includes("--stamp")) {
    const s = stampRun(out, runDate);
    console.log("build: run date " + s.runDate + ", W8_UNTIL " + s.until);
  } else {
    const record = await buildScratch({
      out,
      runDate,
      repoRoot: resolve(KIT, "..", "..", "..", ".."),
      steps: realSteps,
    });
    console.log(JSON.stringify(record, null, 2));
  }
}
