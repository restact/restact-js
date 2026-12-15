// Tests for the build step and the three configs of the one-time hosted run (#318, part of #314). Nothing here installs or
// packs anything: both steps are injected.
//
// MODULE API (test/hosted/build.ts; importing it runs nothing, the CLI part runs only as the entry):
//
//   export const WRANGLER_VERSION = "4.172.1";
//   export const NPM_FLAGS: readonly string[];   // ["--ignore-scripts", "--no-audit", "--no-fund", "--before=2026-12-10T00:00:00Z"]
//   export function untilFor(runDate: string): string;   // "YYYY-MM-DD" -> ISO 8601 of 00:00 UTC two days later; throws on a bad date
//   export function withMigrations(config: Config): Config;   // the fallback: no "exports", migrations [{ tag: "v1",
//     // new_sqlite_classes: [<the exports' keys>] }], every other key unchanged
//   export type Steps = {
//     pack(pkgDir: string, destDir: string): Promise<string>;   // path of the tarball it wrote into destDir
//     list(tarball: string): Promise<string[]>;                // the tarball's entry names (tar -tzf)
//     install(args: string[], cwd: string): Promise<void>;      // args are npm's: ["install", ...NPM_FLAGS]
//   };
//   export async function buildScratch(o: { out: string; runDate: string; repoRoot: string; steps: Steps }): Promise<Record>;
//     // Order: pack runner, pack core (from <repoRoot>/packages/runner and /core, into a directory under out), list both
//     // tarballs (each must hold files under package/dist/, else an error before anything is installed), write
//     // <out>/package.json, install in out, then write the three configs. It returns, and writes as <out>/build-record.json,
//     // { wrangler, tarballs: { runner: { sha256, distEntries }, core: { sha256, distEntries } }, lockfileSha256,
//     //   component: { source, sha256 } }. A missing package-lock.json after install is an error.
//
//   Scratch contents. <out>/wrangler.executor.jsonc, wrangler.probe.jsonc and wrangler.front.jsonc: the repo's three files with
//   "main" pointing at a file that exists in <out> (copy or generate it), and the front's vars filled with W8_RUN (a string
//   holding the run date) and W8_UNTIL (untilFor(runDate)). The component bytes: a copy of
//   packages/runner/test/fixtures/wasm/probe.wasm (a fixture the repo has; no binary is added) at record.component.path under
//   out, and the front's main source names that file, so the bundle the front is built from carries the bytes M2 and M9 compile.
//   The executor's and the probe's mains do not.
//
//   test/hosted/executor-main.ts is the README's executor script (README lines 719 to 729) and is the main of
//   wrangler.executor.jsonc. The configs are test/hosted/wrangler.{executor,probe,front}.jsonc (JSONC).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

type Json = Record<string, unknown>;
const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const KIT = join(import.meta.dirname, "hosted");
const FIXTURE = join(ROOT, "packages", "runner", "test", "fixtures", "wasm", "probe.wasm");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const load = () => import("./hosted/build.ts");

// JSONC: comments and trailing commas, outside strings.
function jsonc(text: string): Json {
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
const cfgPath = (n: string) => join(KIT, "wrangler." + n + ".jsonc");
const cfg = (n: string) => jsonc(readFileSync(cfgPath(n), "utf8"));
const NAMES = ["executor", "probe", "front"] as const;
const readmeDate = /"compatibility_date":\s*"([^"]+)"/.exec(
  readFileSync(join(ROOT, "packages", "runner", "README.md"), "utf8"),
)?.[1];

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "w8-build-"));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// ---- the three configs ----

test("the README's compatibility_date is readable, so the configs have something to match", () => {
  assert.match(readmeDate ?? "", /^\d{4}-\d{2}-\d{2}$/);
});

for (const n of NAMES) {
  test(n + " config: name, date, observability, preview URLs and CPU limit", () => {
    const c = cfg(n);
    assert.equal(c.name, "restact-w8-" + n);
    assert.equal(c.compatibility_date, readmeDate);
    assert.deepEqual(c.observability, { enabled: false });
    assert.equal(c.preview_urls, false);
    assert.deepEqual(c.limits, { cpu_ms: 30000 });
    assert.equal(c.workers_dev, n === "front");
  });

  // Negative: an account's other resources and any URL stay out of scripts that must hold only what the plan lists.
  test(n + " config declares no account id, route, secret or binding beyond the plan", () => {
    const c = cfg(n);
    assert.ok(!readFileSync(cfgPath(n), "utf8").includes("account_id"));
    const allowed =
      n === "front"
        ? [
            "name",
            "main",
            "compatibility_date",
            "workers_dev",
            "preview_urls",
            "durable_objects",
            "exports",
            "vars",
            "observability",
            "limits",
            "$schema",
          ]
        : [
            "name",
            "main",
            "compatibility_date",
            "workers_dev",
            "preview_urls",
            "worker_loaders",
            "exports",
            "observability",
            "limits",
            "$schema",
          ];
    assert.deepEqual(
      Object.keys(c).filter((k) => !allowed.includes(k)),
      [],
    );
  });

  test(n + " config: main exists" + (n === "front" ? " as a TypeScript file" : ""), () => {
    const main = cfg(n).main;
    assert.equal(typeof main, "string");
    if (n === "front") assert.match(main as string, /\.ts$/);
    else assert.ok(existsSync(resolve(KIT, main as string)), "missing " + String(main));
  });
}

test("executor and probe: LOADER, a SQLite Durable Object export, no self-binding, no vars", () => {
  for (const [n, cls] of [
    ["executor", "Executor"],
    ["probe", "W8Probe"],
  ] as const) {
    const c = cfg(n);
    assert.deepEqual(c.worker_loaders, [{ binding: "LOADER" }]);
    assert.deepEqual(c.exports, { [cls]: { type: "durable-object", storage: "sqlite" } });
    assert.ok(!("durable_objects" in c), n + " must not bind itself");
    assert.ok(
      !("vars" in c) && !("routes" in c) && !("route" in c),
      n + " carries a var or a route",
    );
  }
});

test("front: bindings to the executor, the probe and its own Budget; Budget export; vars; workers.dev", () => {
  const c = cfg("front");
  assert.deepEqual((c.durable_objects as Json).bindings, [
    { name: "EXECUTOR", class_name: "Executor", script_name: "restact-w8-executor" },
    { name: "W8PROBE", class_name: "W8Probe", script_name: "restact-w8-probe" },
    { name: "BUDGET", class_name: "Budget" },
  ]);
  assert.deepEqual(c.exports, { Budget: { type: "durable-object", storage: "sqlite" } });
  assert.deepEqual(Object.keys(c.vars as Json).sort(), ["W8_RUN", "W8_UNTIL"]);
  assert.equal(c.workers_dev, true);
});

// Negative: a deploy of the committed file as it stands must answer 404, never open a window.
test("front: the committed W8_UNTIL is already past, so an unfilled config fails closed", () => {
  const until = Date.parse(String((cfg("front").vars as Json).W8_UNTIL));
  assert.ok(Number.isFinite(until), "W8_UNTIL must parse");
  assert.ok(until < Date.parse("2026-12-13T00:00:00Z"), "the placeholder expiry is in the future");
});

test("the executor main is the README's executor script", () => {
  const src = readFileSync(join(KIT, "executor-main.ts"), "utf8");
  for (const s of [
    "defineExecutor",
    "@restact/runner/workerd/executor",
    "workerd/js-child",
    "workerd/wr-child",
    "workerd/cc-child",
    "export const Executor",
  ]) {
    assert.ok(src.includes(s), "executor-main.ts lacks " + s);
  }
  assert.match(src, /404/, "the default fetch must answer 404");
});

// ---- the migrations fallback ----

for (const n of NAMES) {
  test(
    "withMigrations(" + n + ") differs from the config only in the class declaration",
    async () => {
      const { withMigrations } = await load();
      const base = cfg(n);
      const fb = withMigrations(structuredClone(base)) as Json;
      const classes = Object.keys(base.exports as Json);
      assert.ok(!("exports" in fb));
      assert.deepEqual(fb.migrations, [{ tag: "v1", new_sqlite_classes: classes }]);
      const strip = (o: Json) => {
        const { exports: _e, migrations: _m, ...rest } = o;
        return rest;
      };
      assert.deepEqual(strip(fb), strip(base));
    },
  );
}

for (const n of NAMES) {
  test("withMigrations(" + n + ") applied twice gives what it gives once", async () => {
    const { withMigrations } = await load();
    const once = withMigrations(structuredClone(cfg(n)));
    assert.deepEqual(withMigrations(structuredClone(once)), once);
    assert.deepEqual(
      (withMigrations(once) as Json).migrations,
      [{ tag: "v1", new_sqlite_classes: Object.keys(cfg(n).exports as Json) }],
      "a second rewrite emptied the class list",
    );
  });
}

test("withMigrations leaves a config that has neither exports nor migrations as it is", async () => {
  const { withMigrations } = await load();
  const plain = { name: "x", vars: { A: "b" } };
  assert.deepEqual(withMigrations(structuredClone(plain)), plain);
});

// The run date is the day the run starts, not the day the scratch was built: the burst, a day later, must stay inside W8_UNTIL.
test("stampRun sets W8_RUN and W8_UNTIL in the front config and the build record, and touches nothing else", async () => {
  const { stampRun, untilFor } = await load();
  const b = await build();
  const before = Object.fromEntries(
    NAMES.map((n) => [n, readFileSync(join(b.out, "wrangler." + n + ".jsonc"), "utf8")]),
  );
  const frontBefore = JSON.parse(before.front as string) as Json;
  const s = stampRun(b.out, "2026-12-20");
  assert.equal(s.until, untilFor("2026-12-20"));
  const front = JSON.parse(readFileSync(join(b.out, "wrangler.front.jsonc"), "utf8")) as Json;
  assert.deepEqual(front.vars, { W8_RUN: "run of 2026-12-20", W8_UNTIL: untilFor("2026-12-20") });
  const { vars: _v, ...restNow } = front;
  const { vars: _w, ...restBefore } = frontBefore;
  assert.deepEqual(restNow, restBefore);
  for (const n of ["executor", "probe"])
    assert.equal(readFileSync(join(b.out, "wrangler." + n + ".jsonc"), "utf8"), before[n]);
  const rec = JSON.parse(readFileSync(join(b.out, "build-record.json"), "utf8")) as Json;
  assert.equal(rec.runDate, "2026-12-20");
  assert.equal(rec.until, untilFor("2026-12-20"));
  assert.throws(() => stampRun(b.out, "tomorrow"));
});

test("untilFor is 00:00 UTC two days after the run date and refuses a bad date", async () => {
  const { untilFor } = await load();
  assert.equal(Date.parse(untilFor("2026-12-13")), Date.UTC(2026, 11, 15));
  assert.equal(Date.parse(untilFor("2026-12-31")), Date.UTC(2027, 0, 2));
  for (const bad of ["tomorrow", "2026-13-01", "2026-12-32", "", "2026-12-13T10:00:00Z"])
    assert.throws(() => untilFor(bad), bad);
});

// ---- the build, with its two steps faked ----

const RUNNER_TGZ = Buffer.from("runner tarball bytes");
const CORE_TGZ = Buffer.from("core tarball bytes");
const LOCK = '{"name":"scratch","lockfileVersion":3}';

async function build(
  o: { lock?: boolean; entries?: (tarball: string) => string[]; log?: string[] } = {},
) {
  const { buildScratch, NPM_FLAGS } = await load();
  const out = tmp();
  const log: string[] = o.log ?? [];
  const packs: { pkgDir: string; dest: string }[] = [];
  const installs: { args: string[]; cwd: string; hadPackageJson: boolean }[] = [];
  const steps = {
    pack: async (pkgDir: string, dest: string) => {
      log.push("pack");
      packs.push({ pkgDir, dest });
      mkdirSync(dest, { recursive: true });
      const p = join(
        dest,
        pkgDir.endsWith("core") ? "restact-core-0.0.0.tgz" : "restact-runner-0.0.0.tgz",
      );
      writeFileSync(p, pkgDir.endsWith("core") ? CORE_TGZ : RUNNER_TGZ);
      return p;
    },
    list: async (tarball: string) => {
      log.push("list");
      return (
        o.entries?.(tarball) ?? ["package/package.json", "package/dist/", "package/dist/index.js"]
      );
    },
    install: async (args: string[], cwd: string) => {
      log.push("install");
      installs.push({ args, cwd, hadPackageJson: existsSync(join(cwd, "package.json")) });
      if (o.lock !== false) writeFileSync(join(cwd, "package-lock.json"), LOCK);
    },
  };
  const result = await buildScratch({ out, runDate: "2026-12-13", repoRoot: ROOT, steps });
  return { out, log, packs, installs, result: result as Json, NPM_FLAGS };
}
const pkgJson = (out: string) =>
  JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as Json;

test("the scratch package.json pins wrangler exactly and takes both tarballs as file: dependencies, nothing else", async () => {
  const b = await build();
  assert.deepEqual(
    b.log,
    ["pack", "pack", "list", "list", "install"],
    "the pack and install steps never ran as expected",
  );
  const p = pkgJson(b.out);
  const deps = p.dependencies as Record<string, string>;
  assert.deepEqual(Object.keys(deps).sort(), ["@restact/core", "@restact/runner", "wrangler"]);
  assert.equal(deps.wrangler, "4.172.1");
  for (const [name, bytes] of [
    ["@restact/runner", RUNNER_TGZ],
    ["@restact/core", CORE_TGZ],
  ] as const) {
    assert.match(deps[name] as string, /^file:/);
    const path = resolve(b.out, (deps[name] as string).slice(5));
    assert.deepEqual(readFileSync(path), bytes, name + " does not point at its tarball");
  }
  for (const k of [
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "overrides",
    "resolutions",
    "scripts",
  ]) {
    assert.ok(!(k in p), "package.json has " + k);
  }
});

test("both packages are packed from the repo's own package directories", async () => {
  const b = await build();
  assert.deepEqual(b.packs.map((p) => p.pkgDir).sort(), [
    join(ROOT, "packages", "core"),
    join(ROOT, "packages", "runner"),
  ]);
  for (const p of b.packs)
    assert.ok(
      resolve(p.dest).startsWith(resolve(b.out)),
      "a tarball would be written outside the scratch",
    );
});

test("npm install runs once in the scratch with scripts off, no audit, no funding and the 2026-12-10 cutoff", async () => {
  const b = await build();
  assert.equal(b.installs.length, 1);
  const i = b.installs[0] as (typeof b.installs)[number];
  assert.equal(resolve(i.cwd), resolve(b.out));
  assert.equal(i.args[0], "install");
  assert.deepEqual(i.args.slice(1).sort(), [
    "--before=2026-12-10T00:00:00Z",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  assert.deepEqual([...b.NPM_FLAGS].sort(), i.args.slice(1).sort());
  assert.equal(i.hadPackageJson, true, "install ran before package.json was written");
});

test("the record holds the digests of both tarballs and of the lockfile, and is also written to disk", async () => {
  const b = await build();
  const r = b.result as {
    wrangler: string;
    tarballs: Record<string, { sha256: string }>;
    lockfileSha256: string;
  };
  assert.equal(r.wrangler, "4.172.1");
  assert.equal(r.tarballs.runner?.sha256, sha(RUNNER_TGZ));
  assert.equal(r.tarballs.core?.sha256, sha(CORE_TGZ));
  assert.equal(r.lockfileSha256, sha(LOCK));
  assert.deepEqual(JSON.parse(readFileSync(join(b.out, "build-record.json"), "utf8")), b.result);
});

test("an install that leaves no lockfile is an error, since its digest could not be recorded", async () => {
  await assert.rejects(() => build({ lock: false }));
});

test("the record counts the dist/ files of both tarballs", async () => {
  const b = await build({
    entries: (t) =>
      ["package/dist/a.js", "package/dist/b.js", "package/dist/", "package/x"].concat(
        t.includes("core") ? ["package/dist/c.js"] : [],
      ),
  });
  const r = b.result as { tarballs: Record<string, { distEntries: number }> };
  assert.equal(r.tarballs.runner?.distEntries, 2);
  assert.equal(r.tarballs.core?.distEntries, 3);
  assert.deepEqual(JSON.parse(readFileSync(join(b.out, "build-record.json"), "utf8")), b.result);
});

for (const [label, pkg] of [
  ["core", "core"],
  ["runner", "runner"],
] as const) {
  test("a " + label + " tarball without dist/ stops the build before the install", async () => {
    const empty = (t: string) =>
      t.includes(pkg)
        ? ["package/package.json", "package/dist/", "package/src/index.ts"]
        : undefined;
    const log: string[] = [];
    await assert.rejects(
      () => build({ log, entries: (t) => empty(t) ?? ["package/dist/index.js"] }),
      (e: Error) => e.message.includes("@restact/" + pkg) && e.message.includes("without dist/"),
    );
    assert.ok(!log.includes("install"), "npm install ran after a tarball without dist/");
  });
}

test('w8.sh is committed executable, so the README\'s `bash "$w8" <phase>` runs', (t) => {
  let entry: string;
  try {
    entry = execFileSync(
      "git",
      ["-C", ROOT, "ls-files", "-s", "packages/runner/test/hosted/w8.sh"],
      {
        encoding: "utf8",
      },
    );
  } catch {
    t.skip("not a git checkout");
    return;
  }
  if (entry === "") return t.skip("w8.sh is not tracked");
  assert.match(entry, /^100755 /);
});

test("the scratch configs: the repo's three, with a main that exists and the front's two vars filled", async () => {
  const b = await build();
  for (const n of NAMES) {
    const c = jsonc(readFileSync(join(b.out, "wrangler." + n + ".jsonc"), "utf8"));
    assert.ok(existsSync(resolve(b.out, c.main as string)), n + " main is missing in the scratch");
    const { main: _m, vars: _v, ...rest } = c;
    const { main: _bm, vars: _bv, ...base } = cfg(n);
    assert.deepEqual(rest, base, n + " differs from the repo's config beyond main and vars");
    if (n !== "front") assert.ok(!("vars" in c));
    else {
      const v = c.vars as Record<string, string>;
      assert.ok(v.W8_RUN?.includes("2026-12-13"), "W8_RUN does not name the run date");
      assert.equal(Date.parse(v.W8_UNTIL as string), Date.UTC(2026, 11, 15));
    }
  }
});

test("M2 and M9 get their wasm component: the front's bundle names a copy of the repo's probe fixture", async () => {
  assert.ok(existsSync(FIXTURE), "the fixture the build relies on moved");
  const b = await build();
  const comp = b.result.component as { source: string; sha256: string; path: string };
  assert.equal(resolve(comp.source), FIXTURE);
  assert.equal(comp.sha256, sha(readFileSync(FIXTURE)));
  const copy = resolve(b.out, comp.path);
  assert.ok(copy.startsWith(resolve(b.out)));
  assert.deepEqual(readFileSync(copy), readFileSync(FIXTURE));
  const mainOf = (n: string) =>
    readFileSync(
      resolve(
        b.out,
        jsonc(readFileSync(join(b.out, "wrangler." + n + ".jsonc"), "utf8")).main as string,
      ),
      "utf8",
    );
  const base = comp.path.split("/").at(-1) as string;
  assert.ok(mainOf("front").includes(base), "the front's main does not reference " + base);
  assert.ok(
    !mainOf("executor").includes(base) && !mainOf("probe").includes(base),
    "the component leaked into a script that must not hold it",
  );
});

// Negative: the scratch holds a Workers Admin token's tree; nothing in it may be the token or the gate.
test("the scratch carries no credential names", async () => {
  const b = await build();
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) =>
      statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
    );
  for (const f of walk(b.out)) {
    if (f.endsWith(".wasm") || f.endsWith(".tgz")) continue;
    const t = readFileSync(f, "utf8");
    for (const s of ["CLOUDFLARE_API_TOKEN", "W8_GATE", "W8_TENANT_ROOT"])
      assert.ok(!t.includes(s), s + " appears in " + dirname(f) + "/" + f.split("/").at(-1));
  }
});
