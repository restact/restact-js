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
//     install(args: string[], cwd: string): Promise<void>;      // args are npm's: ["install", ...NPM_FLAGS]
//   };
//   export async function buildScratch(o: { out: string; runDate: string; repoRoot: string; steps: Steps }): Promise<Record>;
//     // Order: pack runner, pack core (from <repoRoot>/packages/runner and /core, into a directory under out), write
//     // <out>/package.json, install in out, then write the three configs. It returns, and writes as <out>/build-record.json,
//     // { wrangler, tarballs: { runner: { sha256, distFiles }, core: { sha256, distFiles } }, lockfileSha256, component: { source, sha256 } }.
//     // distFiles is the number of regular files under package/dist/ in that tarball (gzip and tar read with node:zlib).
//     // distFiles(tgz) is exported. It reads the three name forms pnpm 12.15.0's pack writes or may write: the ustar prefix
//     // field (prefix + "/" + name), a GNU "././@LongLink" entry of type "L" whose NUL-terminated body is the full name of the
//     // next entry (it replaces that entry's own name field), and a pax "x" header's path. A size field that does not parse
//     // to a number of 0 or more ends the scan: it returns the count so far, and it always terminates on a corrupt tarball.
//     // A missing package-lock.json after install is an error, and so is a tarball with no file under package/dist/: the
//     // Error message names the package (runner or core) and is thrown before install runs.
//   packages/core/package.json has a prepack script that builds dist, as the runner's does, so pnpm pack never ships a
//   package without dist/. packages/runner/test/hosted/w8.sh is executable (git mode 100755 and the owner execute bit).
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
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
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
import { gzipSync } from "node:zlib";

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

// A real .tgz: one 512-byte ustar header per entry, padded content, two zero blocks, gzip. type "0" is a file, "5" a directory.
function makeTgz(entries: { name: string; body?: string; type?: "0" | "5" }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? "");
    const h = Buffer.alloc(512);
    h.write(e.name, 0, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(e.type ?? "0", 156);
    h.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const pkgFiles = (dist: string[]) => [
  { name: "package/package.json", body: "{}" },
  { name: "package/dist/", type: "5" as const },
  ...dist.map((n) => ({ name: "package/dist/" + n, body: "export {};" })),
];
// Names that look like dist but are not under package/dist/ must not count.
const DECOYS = [
  { name: "package/distant/x.js", body: "x" },
  { name: "package/dist.js", body: "x" },
  { name: "package/src/dist/y.js", body: "x" },
];
const RUNNER_TGZ = makeTgz([...pkgFiles(["index.js", "a.js", "b.js"]), ...DECOYS]);
const CORE_TGZ = makeTgz(pkgFiles(["index.js", "c.js"]));
const NO_DIST_TGZ = makeTgz([{ name: "package/package.json", body: "{}" }, ...DECOYS]);
const LOCK = '{"name":"scratch","lockfileVersion":3}';

async function build(o: { lock?: boolean; runnerTgz?: Buffer; coreTgz?: Buffer } = {}) {
  const { buildScratch, NPM_FLAGS } = await load();
  const out = tmp();
  const log: string[] = [];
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
      const core = pkgDir.endsWith("core");
      writeFileSync(p, core ? (o.coreTgz ?? CORE_TGZ) : (o.runnerTgz ?? RUNNER_TGZ));
      return p;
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
    ["pack", "pack", "install"],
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
  const dist = r.tarballs as Record<string, { distFiles?: unknown }>;
  assert.equal(dist.runner?.distFiles, 3, "runner distFiles counts files under package/dist/ only");
  assert.equal(dist.core?.distFiles, 2, "core distFiles counts files under package/dist/ only");
  assert.equal(r.lockfileSha256, sha(LOCK));
  assert.deepEqual(JSON.parse(readFileSync(join(b.out, "build-record.json"), "utf8")), b.result);
});

test("an install that leaves no lockfile is an error, since its digest could not be recorded", async () => {
  await assert.rejects(() => build({ lock: false }));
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

for (const which of ["runner", "core"] as const) {
  test(
    "buildScratch throws naming " +
      which +
      " when its tarball holds no file under package/dist/, before install",
    async () => {
      const o = which === "core" ? { coreTgz: NO_DIST_TGZ } : { runnerTgz: NO_DIST_TGZ };
      const installs: string[] = [];
      const { buildScratch } = await load();
      const out = tmp();
      const steps = {
        pack: async (pkgDir: string, dest: string) => {
          mkdirSync(dest, { recursive: true });
          const isCore = pkgDir.endsWith("core");
          const p = join(dest, isCore ? "core.tgz" : "runner.tgz");
          const bad = isCore ? o.coreTgz : o.runnerTgz;
          writeFileSync(p, bad ?? (isCore ? CORE_TGZ : RUNNER_TGZ));
          return p;
        },
        install: async () => {
          installs.push("install");
        },
      };
      await assert.rejects(
        buildScratch({ out, runDate: "2026-12-13", repoRoot: ROOT, steps }),
        (e: Error) =>
          e instanceof Error && new RegExp(which).test(e.message) && /dist/.test(e.message),
      );
      assert.deepEqual(installs, [], "install ran with a tarball that has no dist/");
    },
  );
}

test("a tarball holding only a dist directory entry counts as no dist", async () => {
  const empty = makeTgz([
    { name: "package/package.json", body: "{}" },
    { name: "package/dist/", type: "5" },
  ]);
  await assert.rejects(build({ coreTgz: empty }), /core/);
});

// A raw header writer for the name forms makeTgz does not produce: a ustar prefix, a GNU LongLink entry, a bad size field.
type RawEntry = {
  name: string;
  prefix?: string;
  type?: string;
  body?: string;
  sizeField?: string;
};
function rawTgz(entries: RawEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? "");
    const h = Buffer.alloc(512);
    h.write(e.name, 0, "utf8");
    h.write("0000644\0", 100);
    h.write(e.sizeField ?? body.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(e.type ?? "0", 156);
    h.write("ustar\0" + "00", 257);
    if (e.prefix !== undefined) h.write(e.prefix, 345, "utf8");
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
// pnpm writes the full name as a body of the entry before it, with the next header holding the first 100 bytes.
const longLink = (full: string, next: Partial<RawEntry> = {}): RawEntry[] => [
  { name: "././@LongLink", type: "L", body: full + "\0" },
  { name: full.slice(0, 100), body: "x", ...next },
];
const LONG = "a".repeat(40) + "/" + "b".repeat(40) + "/" + "c".repeat(40) + ".js";
const distFiles = async (tgz: Buffer) => (await load()).distFiles(tgz);

test("distFiles counts a dist file whose directory part sits in the ustar prefix field", async () => {
  const tgz = rawTgz([
    { name: "package.json", prefix: "package", body: "{}" },
    { name: "a.js", prefix: "package/dist/deep/er", body: "x" },
    { name: "dist/b.js", prefix: "package/src", body: "x" },
  ]);
  assert.equal(await distFiles(tgz), 1);
});

test("distFiles takes the name of a GNU LongLink entry for a long dist path and does not count the LongLink entry", async () => {
  const dist = "package/dist/" + LONG;
  assert.ok(dist.length > 100);
  const tgz = rawTgz([
    { name: "package/package.json", body: "{}" },
    ...longLink(dist),
    ...longLink("package/dist/second/" + LONG),
  ]);
  assert.equal(await distFiles(tgz), 2);
});

test("distFiles counts a long path under package/src/ as no dist file", async () => {
  const tgz = rawTgz([...longLink("package/src/dist/" + LONG)]);
  assert.equal(await distFiles(tgz), 0);
});

// The next header's own name is a decoy, so only a reader that applies the LongLink body gets both right.
test("distFiles uses the LongLink body over the next entry's own name field, both ways", async () => {
  assert.equal(
    await distFiles(rawTgz(longLink("package/dist/" + LONG, { name: "package/src/cut" }))),
    1,
    "the LongLink body names a dist file",
  );
  assert.equal(
    await distFiles(rawTgz(longLink("package/src/" + LONG, { name: "package/dist/cut" }))),
    0,
    "the LongLink body names a src file",
  );
});

test("distFiles applies a LongLink name to the next entry only", async () => {
  const tgz = rawTgz([
    ...longLink("package/src/" + LONG),
    { name: "package/dist/after.js", body: "x" },
  ]);
  assert.equal(await distFiles(tgz), 1);
});

// A size the header cannot carry must end the scan. A negative size moves the cursor backwards (here onto the bad header itself), so a reader
// that trusts it loops forever; the scan runs in a child process, since a synchronous loop cannot be interrupted from inside the test.
for (const [label, sizeField] of [
  ["a negative octal size", "-0000001000\0"],
  ["a size that is not octal", "zzzzzzzzzzz\0"],
] as const) {
  test("distFiles returns the count so far on " + label, { timeout: 10_000 }, async () => {
    const tgz = rawTgz([
      { name: "package/dist/ok.js", body: "x" },
      { name: "package/src/bad.js", sizeField },
      { name: "package/dist/after.js", body: "x" },
    ]);
    const dir = tmp();
    const file = join(dir, "bad.tgz");
    writeFileSync(file, tgz);
    const script = [
      'import { readFileSync } from "node:fs";',
      `const { distFiles } = await import(${JSON.stringify(new URL("./hosted/build.ts", import.meta.url).href)});`,
      `console.log("COUNT=" + distFiles(readFileSync(${JSON.stringify(file)})));`,
    ].join("\n");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 3_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    assert.equal(r.error, undefined, "distFiles did not return within 3 s on " + label);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /COUNT=1\n/, "the scan went past the corrupt entry: " + r.stdout);
  });
}

test("packages/core has a prepack script that builds dist, as the runner does", () => {
  const scripts = (p: string) =>
    (
      JSON.parse(readFileSync(join(ROOT, "packages", p, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      }
    ).scripts ?? {};
  assert.ok(scripts("runner").prepack, "the runner's own prepack is the reference");
  const prepack = scripts("core").prepack;
  assert.equal(typeof prepack, "string", "packages/core/package.json has no prepack script");
  assert.match(prepack as string, /tsc|build/, "the core prepack does not build");
});

test("w8.sh is committed executable (mode 100755) and executable on disk", () => {
  const rel = "packages/runner/test/hosted/w8.sh";
  const entry = execFileSync("git", ["ls-files", "-s", "--", rel], { cwd: ROOT, encoding: "utf8" });
  assert.match(entry, /^100755 /, "git index mode: " + entry.trim());
  assert.doesNotThrow(() => accessSync(join(ROOT, rel), constants.X_OK), "no execute bit on disk");
});
