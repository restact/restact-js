import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PKG } from "./helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";
import { closure, loadScan } from "./workerd-ship-helpers.ts";

// Catches "works from src, not from the package": one tarball is packed and installed into a fresh project, and every
// case below reads or drives that install by package name. Slow (prepack runs the full build), so it is built once.
// Safety: only the two local-workerd tests start workerd, each bounded to 60 s; one runs one tenant tree of plain
// verbs and the other only builds drivers; nothing
// here calls retire, a hosted service or npm publish.
const slow = { timeout: 300_000 };
const NAME = "@restact/runner";

let root = "";
let proj = "";
let tgz = "";
let listing: string[] = [];
let pkgDir = "";
type Manifest = { exports: Record<string, Record<string, string>> };

before(() => {
  root = mkdtempSync(join(tmpdir(), "runner-pack-"));
  const out = join(root, "out");
  proj = join(root, "proj");
  mkdirSync(out);
  mkdirSync(proj);
  execFileSync("pnpm", ["pack", "--pack-destination", out], { cwd: PKG, stdio: "pipe" });
  tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz")) ?? "missing.tgz");
  listing = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  writeFileSync(join(proj, "package.json"), '{"name":"smoke","private":true,"type":"module"}');
  // npm.cmd needs a shell on Windows. The Node installer ships the CLI next to node.exe.
  const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const args = [
    "install",
    "--offline",
    // npm 10's separate version check still contacts the registry in offline mode.
    "--no-update-notifier",
    "--no-audit",
    "--no-fund",
    "--cache",
    join(root, "npm-cache"),
    // Use a relative package spec even on a drive-letter path.
    `file:${relative(proj, tgz).split(sep).join("/")}`,
  ];
  const useCli = process.platform === "win32" && existsSync(cli);
  if (useCli) {
    // npm's exit handler can report just the log path for an uncaught exception,
    // without ever writing its stack to that log. Observe it in the CLI child.
    const monitor = join(root, "npm-errors.cjs");
    writeFileSync(
      monitor,
      `const report = (error) => console.error(error?.stack ?? String(error));
process.on("uncaughtExceptionMonitor", report);
process.on("unhandledRejection", (error) => {
  report(error);
  process.exitCode ||= 1;
});
`,
    );
    args.unshift("--require", monitor, cli);
  }
  const install = spawnSync(useCli ? process.execPath : "npm", args, {
    cwd: proj,
    encoding: "utf8",
  });
  if (install.error) throw install.error;
  // npm sometimes reports only the path of a log inside the temporary cache.
  // Keep the failure detail before cleanup removes it.
  if (install.status !== 0) {
    const logs = join(root, "npm-cache", "_logs");
    const log = existsSync(logs) && readdirSync(logs).sort().at(-1);
    const detail = log
      ? readFileSync(join(logs, log), "utf8")
          .split(/\r?\n/)
          .filter((line) => !/^\d+ \S+ (config|argv)\b/.test(line))
          .slice(-100)
          .join("\n")
      : "";
    assert.fail(
      `npm install exited ${install.status ?? install.signal}\n${install.stdout}\n${install.stderr}\n${detail}`,
    );
  }
  pkgDir = join(proj, "node_modules", NAME);
}, slow);
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const manifest = () => JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Manifest;
const targets = () =>
  Object.values(manifest().exports).flatMap((c) => Object.values(c).map((t) => t.slice(2)));
const integrity = async () =>
  (await import(pathToFileURL(join(pkgDir, "gen", "integrity.js")).href)) as Record<
    string,
    object | undefined
  >;
const GLUE = [
  "gen/js_runner.js",
  "gen/wasm_compiler/wasm_compiler.js",
  "gen/wasm_runner/wasm_runner.js",
  "gen/js_runner_jspi/js_runner_jspi.js",
  "gen/wasm_runner_jspi/wasm_runner_jspi.js",
];
const MAPS = ["default", "wasmCompiler", "wasmRunner", "jspiRunner", "wasmRunnerJspi"];
const SUBPATHS = [
  "workerd",
  "workerd/executor",
  "workerd/js-child",
  "workerd/wr-child",
  "workerd/cc-child",
];
// A consumer's process: PATH only, so nothing ambient reaches the code under test.
const node = (file: string) =>
  execFileSync(process.execPath, [file], {
    cwd: proj,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
    timeout: 60_000,
  });

test("the packed tarball installs and runs validate + invoke by package name", slow, async () => {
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
    contract: { checks: 29, compile: "pass" },
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// These are the exact front and executor closures in the packed dist/ directory. For the source allow-list, see
// "the front closure holds the front's own files and nothing unexpected" in workerd-front-graph.test.ts.
const FRONT_SET = [
  ...[
    "index",
    "front",
    "probe",
    "slots",
    "wireVersion",
    "bridge",
    "pollk",
    "digest",
    "budget-name",
    "budget-object",
    "budget",
    "quota",
    "diagnostics",
  ].map((f) => `dist/workerd/${f}.js`),
  ...[
    "dispatch",
    "call",
    "wasmCodes",
    "wasmFrame",
    "frame",
    "frameHost",
    "own",
    "stubs",
    "wit",
    "events",
    "signal",
  ].map((f) => `dist/${f}.js`),
  "gen/integrity.js",
];
const EXECUTOR_SET = [
  ...[
    "executor-script",
    "durable",
    "executor",
    "killrate",
    "diagnostics",
    "retire",
    "code",
    "digest",
    "wireVersion",
  ].map((f) => `dist/workerd/${f}.js`),
  "dist/integrityError.js",
  "dist/own.js",
  "gen/integrity.js",
];
const CHILD_FILES = ["js", "wr", "cc"].map((k) => `gen/workerd/${k}-child.js`);

async function packedWalk(entry: string) {
  const scan = await loadScan();
  assert.ok(existsSync(join(pkgDir, entry)), `the packed package has no ${entry}`);
  return closure(scan, [entry], pkgDir);
}

test(
  "the tarball lists every export target, both closures, the child bundles, every integrity file and the glue",
  slow,
  async () => {
    const have = new Set(listing);
    const want = new Set<string>(targets());
    for (const k of ["./workerd", "./workerd/executor"])
      assert.ok(manifest().exports[k], `the packed exports lack ${k}`);
    const front = await packedWalk("dist/workerd/index.js");
    const exec = await packedWalk("dist/workerd/executor-script.js");
    for (const f of [...front.files.keys(), ...exec.files.keys()]) want.add(f);
    for (const k of ["js", "wr", "cc"])
      for (const ext of ["js", "d.ts"]) want.add(`gen/workerd/${k}-child.${ext}`);
    const ig = await integrity();
    for (const m of MAPS) {
      const files = Object.keys(ig[m] ?? {});
      assert.ok(files.length > 0, `gen/integrity.js: the ${m} map is missing or empty`);
      for (const f of files) want.add(`gen/${f}`);
    }
    for (const g of GLUE) want.add(g);
    const missing = [...want].filter((f) => !have.has(`package/${f}`));
    assert.deepEqual(missing, [], "the tarball lacks files a consumer needs");
  },
);

test("the tarball holds nothing beyond package files, dist, gen, licences and pins", slow, () => {
  const paths = listing.filter((f) => !f.endsWith("/"));
  const ok = (f: string) =>
    ["package/package.json", "package/README.md", "package/LICENSE", "package/LICENSE.md"].includes(
      f,
    ) ||
    f.startsWith("package/dist/") ||
    f.startsWith("package/gen/") ||
    f === "package/vendor/THIRD-PARTY-LICENSES.txt" ||
    f === "package/vendor/js_runner.json" ||
    f === "package/vendor/wasm-runner.pin.json";
  assert.deepEqual(
    paths.filter((f) => !ok(f)),
    [],
  );
  assert.deepEqual(
    paths.filter(
      (f) =>
        /\/(test|tests|fixtures|scripts|src)\//.test(f) ||
        f.includes(".claude/") ||
        /\.(test\.js|test\.ts|map)$/.test(f) ||
        (f.endsWith(".wasm") && !f.startsWith("package/gen/")),
    ),
    [],
  );
});

test(
  "the packed closures are the expected sets and import no node:, cloudflare: or bare package",
  slow,
  async () => {
    for (const [entry, set] of [
      ["dist/workerd/index.js", FRONT_SET],
      ["dist/workerd/executor-script.js", EXECUTOR_SET],
    ] as const) {
      const { files, unresolved } = await packedWalk(entry);
      assert.deepEqual(unresolved, [], `${entry}: a relative import does not resolve`);
      assert.deepEqual([...files.keys()].sort(), [...set].sort(), `${entry}: closure`);
      const bad: string[] = [];
      for (const [file, { specs }] of files)
        for (const s of specs)
          if (/^(node|cloudflare):/.test(s) || !s.startsWith(".")) bad.push(`${file} imports ${s}`);
      assert.deepEqual(bad, [], `${entry}: imports`);
    }
    const scan = await loadScan();
    for (const f of CHILD_FILES)
      assert.deepEqual(scan(readFileSync(join(pkgDir, f), "utf8")).specs, [], `${f} has an import`);
  },
);

test(
  "the five subpaths import by package name with only PATH set, and export the same value names",
  slow,
  () => {
    writeFileSync(
      join(proj, "subpaths.mjs"),
      `const out = {};
for (const s of ${JSON.stringify(SUBPATHS)}) out[s] = Object.keys(await import("@restact/runner/" + s)).sort();
console.log(JSON.stringify(out));
`,
    );
    const got = JSON.parse(node("subpaths.mjs").trim().split("\n").pop() ?? "");
    const bundle = ["compatibilityDate", "cores", "mainModule", "modules"];
    assert.deepEqual(got, {
      workerd: ["createWorkerdDriver", "defineBudget"],
      "workerd/executor": ["defineExecutor"],
      "workerd/js-child": bundle,
      "workerd/wr-child": bundle,
      "workerd/cc-child": bundle,
    });
  },
);

test(
  "the packed bundles verify against the packed integrity map, and an edited module is refused with the package's own error class",
  slow,
  () => {
    writeFileSync(
      join(proj, "integrity.mjs"),
      `import { childCode } from "./node_modules/@restact/runner/dist/workerd/code.js";
import { childBuild } from "./node_modules/@restact/runner/gen/integrity.js";
import { RunnerIntegrityError } from "@restact/runner";
import * as js from "@restact/runner/workerd/js-child";
import * as wr from "@restact/runner/workerd/wr-child";
import * as cc from "@restact/runner/workerd/cc-child";
const good = childCode({ js, wr, cc });
for (const kind of ["js", "wr", "cc"]) await good.verify(kind);
const edited = { mainModule: js.mainModule, compatibilityDate: js.compatibilityDate, cores: js.cores,
  modules: { ...js.modules, [js.mainModule]: js.modules[js.mainModule] + "\\n// edited" } };
const bad = await childCode({ js: edited, wr, cc }).verify("js").then(() => null, (e) => e);
console.log(JSON.stringify({
  buildMatches: good.build === childBuild,
  rejected: bad !== null,
  sameClass: bad instanceof RunnerIntegrityError,
  name: bad?.name,
}));
`,
    );
    const got = JSON.parse(node("integrity.mjs").trim().split("\n").pop() ?? "");
    assert.deepEqual(got, {
      buildMatches: true,
      rejected: true,
      sameClass: true,
      name: "RunnerIntegrityError",
    });
  },
);

const NEITHER_START =
  "createWorkerdDriver: set externallyContained: true on Cloudflare's hosted platform.";
const CLOCK_ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";

test(
  "the packed front constructs on Node with a fake namespace, reports preempts false, and refuses an uncontained setup",
  slow,
  () => {
    writeFileSync(
      join(proj, "front.mjs"),
      `import { createWorkerdDriver } from "@restact/runner/workerd";
const executor = { idFromName: () => ({}), get: () => ({}) };
class RpcTarget {}
const waitUntil = () => {};
const d = createWorkerdDriver({ executor, RpcTarget, waitUntil, uncontained: true, budget: false });
let neither = null;
try { createWorkerdDriver({ executor, RpcTarget, waitUntil, budget: false }); } catch (e) { neither = { type: e.constructor.name, message: e.message }; }
console.log(JSON.stringify({ preempts: d.preempts, reason: d.preemptsReason, neither }));
`,
    );
    const got = JSON.parse(node("front.mjs").trim().split("\n").pop() ?? "");
    assert.equal(got.preempts, false);
    assert.equal(got.reason, CLOCK_ADVANCED);
    assert.equal(got.neither?.type, "TypeError");
    assert.ok(String(got.neither?.message).startsWith(NEITHER_START), String(got.neither?.message));
  },
);

// Node's clocks are replaced before the probe runs, standing in for the hosted platform's frozen ones.
test("the packed front reports preempts true with no reason when neither clock moves", slow, () => {
  writeFileSync(
    join(proj, "frozen.mjs"),
    `import { createWorkerdDriver } from "@restact/runner/workerd";
let reads = 0;
performance.now = () => (reads++, 1000);
Date.now = () => (reads++, 1_700_000_000_000);
const executor = { idFromName: () => ({}), get: () => ({}) };
class RpcTarget {}
const waitUntil = () => {};
const d = createWorkerdDriver({ executor, RpcTarget, waitUntil, uncontained: true, budget: false });
console.log(JSON.stringify({ read: reads > 0, preempts: d.preempts, reason: d.preemptsReason ?? null }));
`,
  );
  const got = JSON.parse(node("frozen.mjs").trim().split("\n").pop() ?? "");
  assert.deepEqual(got, { read: true, preempts: true, reason: null });
});

// The executor main module a host writes, with all three bundles.
const EXECUTOR_MAIN = `
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { defineExecutor } from "./dist/workerd/executor-script.js";
import * as js from "./gen/workerd/js-child.js";
import * as wr from "./gen/workerd/wr-child.js";
import * as cc from "./gen/workerd/cc-child.js";
export const Executor = defineExecutor({ DurableObject, RpcTarget, bundles: { js, wr, cc } });
export default { fetch: () => new Response("executor") };
`;
// One tenant tree, so the slot is the tenant's L2 slot and nothing is retired: the real abortIsolate would end the
// local workerd process. driver.validate takes no tree (it runs anonymous, at L2 on this local clock), so it is not called here.
const FRONT = `
import { RpcTarget, waitUntil } from "cloudflare:workers";
import { createWorkerdDriver } from "./dist/workerd/index.js";
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
let driver;
let n = 0;
export default {
  async fetch(_req, env) {
    driver ??= createWorkerdDriver({ executor: env.EXEC, RpcTarget, waitUntil, uncontained: true, budget: false, maxTicks: 10000 });
    const src = "function invoke(i) { return 'hello ' + i }";
    const tree = () => ({ token: "tree-" + ++n, tenant: "ab12ab12ab12ab12" });
    const a = await driver.invoke(src, enc("x"), { deadlineMs: 20000, tree: tree() });
    const b = await driver.invoke(src, enc("y"), { deadlineMs: 20000, tree: tree() });
    const show = (o) => (o.ok ? { ok: true, text: dec(o.value) } : { ok: false, code: o.error.code });
    return Response.json({ preempts: driver.preempts, a: show(a), b: show(b) });
  },
};
`;

// #843: workerd's clock stands still at module scope, so a driver built there would probe a frozen clock and every later
// one in the isolate would keep that answer. The core is the workspace source; the driver is the installed one.
const SCOPE_REFUSAL =
  "createWorkerdDriver: build the driver inside a request handler, not at module scope: the clock stands still there, so the driver cannot tell whether a loop can be ended.";
const SCOPE = `
import { RpcTarget, waitUntil } from "cloudflare:workers";
import { createCore, memoryStore } from "./core/index.ts";
import { createWorkerdDriver } from "./dist/workerd/index.js";
const build = (statement) => {
  const executor = { idFromName: () => ({}), get: () => ({}) };
  try {
    return { driver: createWorkerdDriver({ executor, RpcTarget, waitUntil, budget: false, ...statement }) };
  } catch (e) {
    return { error: { type: e.constructor.name, message: e.message } };
  }
};
const report = ({ driver, error }) =>
  error ?? { preempts: driver.preempts, reason: driver.preemptsReason ?? null };
const atModule = {
  uncontained: build({ uncontained: true }),
  externallyContained: build({ externallyContained: true, tenantKey: "k".repeat(32) }),
};
export default {
  fetch() {
    const later = build({ uncontained: true });
    let core = "createCore accepted the runner";
    try {
      createCore({
        basePath: "/restact",
        runner: later.driver,
        ...memoryStore(),
        etagKey: "k".repeat(32),
        principal: {
          configured: false,
          identityFields: [],
          challenge: 'Bearer realm="restact"',
          authenticate: () => Promise.resolve({ principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() } }),
        },
      });
    } catch (e) {
      core = e.message;
    }
    return Response.json({
      uncontained: report(atModule.uncontained),
      externallyContained: report(atModule.externallyContained),
      inHandler: report(later),
      core,
    });
  },
};
`;

test("local workerd refuses a driver built at module scope, and a later build in a handler fails closed", {
  timeout: 150_000,
}, async () => {
  const front = [...(await packedWalk("dist/workerd/index.js")).files.keys()];
  const coreSrc = join(PKG, "..", "core", "src");
  const core = readdirSync(coreSrc).filter((f) => f.endsWith(".ts") && f !== "bearer.ts");
  const asm = join(root, "asm-scope");
  for (const f of front) {
    mkdirSync(dirname(join(asm, f)), { recursive: true });
    cpSync(join(pkgDir, f), join(asm, f));
  }
  cpSync(coreSrc, join(asm, "core"), { recursive: true });
  writeFileSync(join(asm, "worker.js"), SCOPE);

  let body = "";
  const code = await withWorkerd(
    asm,
    ["worker.js", ...front, ...core.map((f) => `core/${f}`)].map(
      (f) => [f, "esModule"] as [string, "esModule"],
    ),
    async (port, signal) => {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
      body = await res.text();
      return res.ok;
    },
    { timeoutMs: 60_000 },
  );
  assert.equal(code, 0, body);
  const got = JSON.parse(body) as Record<string, unknown> & { core: string };
  const refused = { type: "TypeError", message: SCOPE_REFUSAL };
  assert.deepEqual(
    { ...got, core: undefined },
    {
      uncontained: refused,
      externallyContained: refused,
      inHandler: { preempts: false, reason: CLOCK_ADVANCED },
      core: undefined,
    },
  );
  assert.ok(got.core.includes("cannot preempt"), got.core);
  assert.ok(got.core.endsWith(`The runner says: ${CLOCK_ADVANCED}.`), got.core);
});

test("local workerd runs a verb through the front and the executor built only from installed files", {
  timeout: 150_000,
}, async () => {
  // Paths come from Node's resolver in the consumer project, so the export map is what picks each file.
  writeFileSync(
    join(proj, "resolve.mjs"),
    `const out = {};
for (const s of ${JSON.stringify(SUBPATHS)}) out[s] = import.meta.resolve("@restact/runner/" + s);
console.log(JSON.stringify(out));
`,
  );
  const resolved = JSON.parse(node("resolve.mjs").trim().split("\n").pop() ?? "") as Record<
    string,
    string
  >;
  // Node resolves symlinks (including macOS /var) and percent-encodes URL paths.
  const rootPath = realpathSync(pkgDir);
  const entry = (subpath: string) => {
    const url = resolved[subpath];
    assert.ok(url, `no resolution for ${subpath}`);
    const path = relative(rootPath, fileURLToPath(url));
    assert.ok(!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep), path);
    return path.split(sep).join("/");
  };
  const front = await packedWalk(entry("workerd"));
  const exec = await packedWalk(entry("workerd/executor"));
  const frontFiles = [...front.files.keys()];
  const execFiles = [
    ...new Set([
      ...exec.files.keys(),
      ...["workerd/js-child", "workerd/wr-child", "workerd/cc-child"].map(entry),
      "gen/integrity.js",
    ]),
  ];

  // Byte for byte: the installed files are copied, never rebuilt, under their package-relative names.
  const asm = join(root, "asm");
  for (const f of new Set([...frontFiles, ...execFiles])) {
    mkdirSync(dirname(join(asm, f)), { recursive: true });
    cpSync(join(pkgDir, f), join(asm, f));
  }
  writeFileSync(join(asm, "worker.js"), FRONT);
  writeFileSync(join(asm, "executor-main.js"), EXECUTOR_MAIN);

  const embed = (m: string[]) =>
    m.map((n) => `(name = "${n}", esModule = embed "${n}")`).join(", ");
  const executor = `(name = "exec", worker = (
    compatibilityDate = "2026-10-01",
    modules = [${embed(["executor-main.js", ...execFiles])}],
    bindings = [(name = "LOADER", workerLoader = (id = "restact-w5e"))],
    durableObjectNamespaces = [(className = "Executor", uniqueKey = "restact-w5e-executor")],
    durableObjectStorage = (inMemory = void),
  ))`;

  let body = "";
  const code = await withWorkerd(
    asm,
    ["worker.js", ...frontFiles].map((f) => [f, "esModule"] as [string, "esModule"]),
    async (port, signal) => {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
      body = await res.text();
      return res.ok;
    },
    {
      experimental: true,
      bindings:
        '(name = "EXEC", durableObjectNamespace = (className = "Executor", serviceName = "exec"))',
      services: executor,
      files: ["executor-main.js", ...execFiles],
      timeoutMs: 60_000,
    },
  );
  assert.equal(code, 0, body);
  assert.deepEqual(JSON.parse(body), {
    preempts: false,
    a: { ok: true, text: "hello x" },
    b: { ok: true, text: "hello y" },
  });
});

// A consumer without @types/node: a declaration that reaches a node: module fails its type check.
test(
  "9a.14 the ./process declarations type-check without @types/node, as ./node does",
  slow,
  () => {
    const tsc = join(PKG, "../../node_modules/typescript/bin/tsc");
    const check = (file: string, source: string): string => {
      writeFileSync(join(proj, file), source);
      const config = join(proj, `${file}.json`);
      writeFileSync(
        config,
        JSON.stringify({
          // skipLibCheck stays off: it would hide the errors inside the package's declarations.
          compilerOptions: {
            strict: true,
            module: "nodenext",
            target: "es2023",
            noEmit: true,
            types: [],
          },
          files: [file],
        }),
      );
      try {
        execFileSync(process.execPath, [tsc, "-p", config], {
          cwd: proj,
          stdio: "pipe",
          timeout: 60_000,
        });
        return "";
      } catch (e) {
        return String((e as { stdout?: Buffer }).stdout || e);
      }
    };
    assert.ok(!existsSync(join(proj, "node_modules/@types/node")), "the project has @types/node");
    // The expected error shows that the types are real ones, not any.
    const use = (name: string, entry: string) => `import { ${name} } from "${NAME}/${entry}";
// @ts-expect-error options are an object
export const pool = () => ${name}(5);
`;
    assert.equal(check("node-consumer.ts", use("createPool", "node")), "", "control: ./node");
    assert.equal(check("process-consumer.ts", use("createProcessPool", "process")), "");
    assert.equal(
      check(
        "preflight-consumer.ts",
        `
import { preflightProcessPool, type ContainmentReport, type ProcessPoolOptions } from "@restact/runner/process";
export const check: (options?: ProcessPoolOptions) => Promise<ContainmentReport> = preflightProcessPool;
// @ts-expect-error options are an object
preflightProcessPool(5);
`,
      ),
      "",
    );
  },
);

// ---------------------------------------------------------------------------------------------------------------------
// The external executor's two entries (ADR 0042 X6)
const EXTERNAL = [
  ["./process/server", "dist/node/external/index"],
  ["./workerd/external", "dist/workerd/external"],
] as const;

test("X6k the tarball holds both external entries and their closures", slow, async () => {
  const have = new Set(listing);
  for (const [key, stem] of EXTERNAL) {
    assert.deepEqual(
      manifest().exports[key],
      { types: `./${stem}.d.ts`, default: `./${stem}.js` },
      key,
    );
    assert.ok(have.has(`package/${stem}.d.ts`), `tarball lacks ${stem}.d.ts`);
    const { files, unresolved } = await packedWalk(`${stem}.js`);
    assert.deepEqual(unresolved, [], `${key}: a relative import does not resolve`);
    assert.deepEqual(
      [...files.keys()].filter((f) => !have.has(`package/${f}`)),
      [],
      key,
    );
  }
});

test(
  "X6k the external front's packed closure has no node:, cloudflare: or bare import",
  slow,
  async () => {
    const { files, unresolved } = await packedWalk("dist/workerd/external.js");
    assert.deepEqual(unresolved, []);
    const bad: string[] = [];
    for (const [file, { specs }] of files)
      for (const s of specs)
        if (/^(node|cloudflare):/.test(s) || !s.startsWith(".")) bad.push(`${file} imports ${s}`);
    assert.deepEqual(bad, []);
  },
);

test("X6k.01 both external entries import by package name with only PATH set", slow, () => {
  writeFileSync(
    join(proj, "external.mjs"),
    `const out = {};
for (const s of ["process/server", "workerd/external"])
  out[s] = Object.keys(await import("@restact/runner/" + s)).sort();
console.log(JSON.stringify(out));
`,
  );
  assert.deepEqual(JSON.parse(node("external.mjs").trim().split("\n").pop() ?? ""), {
    "process/server": [
      "ExecutorServerRefusedError",
      "ProcessPoolRefusedError",
      "startExecutorServer",
    ],
    "workerd/external": [
      "ExternalExecutorRefusedError",
      "createExternalDriver",
      "createExternalHandler",
    ],
  });
});

test("X6k.02 the packed declarations of both entries name no seam", slow, () => {
  for (const [, stem] of EXTERNAL) {
    const text = readFileSync(join(pkgDir, `${stem}.d.ts`), "utf8");
    assert.doesNotMatch(text, /ServerDeps|PoolDeps|startServerWith|extraReachTargets/, stem);
  }
});

// An installed package has no docs directory, so no refusal it can print may name a relative path.
test(
  "X6m.06 every refusal of the packed front and server names the guide only by its URL",
  slow,
  () => {
    writeFileSync(
      join(proj, "docs-links.mjs"),
      `import { join } from "node:path";
import { pathToFileURL } from "node:url";
const dist = join(import.meta.dirname, "node_modules/@restact/runner/dist");
const load = (f) => import(pathToFileURL(join(dist, f)).href);
const front = await load("external/refusals.js");
const server = await load("node/external/refusals.js");
// Any value a text reads is present.
const values = new Proxy({}, {
  getOwnPropertyDescriptor: (_, k) =>
    k === "status" ? undefined : { configurable: true, value: "x" },
  get: (_, k) => (k === "status" ? undefined : "x"),
});
const texts = [
  ...front.EXTERNAL_CODES.map((code) => front.externalRefusalText({ code, values })),
  ...server.SERVER_CODES.map((code) => server.serverRefusalText({ code, values })),
];
console.log(JSON.stringify({
  codes: front.EXTERNAL_CODES.length + server.SERVER_CODES.length,
  links: texts.flatMap((t) => t.match(/[^\\s(]*external-executor\\.md[^\\s)]*/g) ?? []),
}));
`,
    );
    const got = JSON.parse(node("docs-links.mjs").trim().split("\n").pop() ?? "") as {
      codes: number;
      links: string[];
    };
    assert.ok(got.links.length >= got.codes, "each refusal has a link");
    const url = "https://github.com/restact/restact-js/blob/main/docs/external-executor.md#";
    assert.deepEqual(
      got.links.filter((l) => !l.startsWith(url)),
      [],
    );
  },
);

test("X6k in a project without ws the server refuses ws-missing with its fix", slow, () => {
  // The socket path lies under the temporary directory, which the server refuses too: nothing can start.
  writeFileSync(
    join(proj, "nows.mjs"),
    `import { createRequire } from "node:module";
import { join } from "node:path";
import { startExecutorServer } from "@restact/runner/process/server";
let ws = true;
try { createRequire(import.meta.url).resolve("ws"); } catch { ws = false; }
const out = { ws };
if (!ws) {
  try {
    await startExecutorServer({ socketPath: process.platform === "win32" ? "/absent/x.sock" : join(import.meta.dirname, "x.sock") });
    out.started = true;
  } catch (e) {
    out.name = e.name;
    out.codes = e.refusals?.map((r) => r.code);
    out.message = e.message;
  }
}
console.log(JSON.stringify(out));
`,
  );
  const got = JSON.parse(node("nows.mjs").trim().split("\n").pop() ?? "");
  assert.equal(got.ws, false, "the project has no ws");
  assert.equal(got.name, "ExecutorServerRefusedError", got.message);
  assert.ok(got.codes.includes("ws-missing"), got.message);
  assert.ok(
    got.message.includes(
      "Fix: install it beside @restact/runner: pnpm add ws@^8.23.4 (npm install ws@^8.23.4)",
    ),
    got.message,
  );
});

// ADR 0042 X7: the packed server checks which ws it finds, not only that one is there. Neither row can start a server:
// the socket's directory does not exist, and that is refused before the pool is built, wherever TMPDIR points.
function refusalWithWs(install: (to: string) => void) {
  const ws = join(proj, "node_modules", "ws");
  assert.ok(!existsSync(ws), "the project already has ws");
  try {
    install(ws);
    writeFileSync(
      join(proj, "ws-check.mjs"),
      `import { join } from "node:path";
import { startExecutorServer } from "@restact/runner/process/server";
const out = {};
try {
  await startExecutorServer({ socketPath: process.platform === "win32" ? "/absent/x.sock" : join(import.meta.dirname, "absent", "x.sock") });
  out.started = true;
} catch (e) {
  out.name = e.name;
  out.codes = e.refusals?.map((r) => r.code);
  out.message = e.message;
}
console.log(JSON.stringify(out));
`,
    );
    const got = JSON.parse(node("ws-check.mjs").trim().split("\n").pop() ?? "");
    assert.equal(got.name, "ExecutorServerRefusedError", got.message);
    return got as { codes: string[]; message: string };
  } finally {
    // The rows above need a project without ws.
    rmSync(ws, { recursive: true, force: true });
  }
}

test("X7b.01 beside an older ws the packed server refuses ws-version with its fix", slow, () => {
  const got = refusalWithWs((to) => {
    mkdirSync(to);
    writeFileSync(join(to, "package.json"), '{"name":"ws","version":"8.23.3","main":"index.js"}');
    writeFileSync(join(to, "index.js"), "");
  });
  assert.ok(got.codes.includes("ws-version"), got.message);
  assert.ok(!got.codes.includes("ws-missing"), got.message);
  assert.ok(got.message.includes("pnpm add ws@^8.23.4"), got.message);
});

test("X7b.02 beside the workspace's ws the packed server refuses nothing about ws", slow, () => {
  const got = refusalWithWs((to) =>
    cpSync(realpathSync(join(PKG, "node_modules", "ws")), to, { recursive: true }),
  );
  assert.deepEqual(
    got.codes.filter((c) => c.startsWith("ws-")),
    [],
    got.message,
  );
  assert.ok(
    got.codes.some((c) => c === "socket-ancestor" || c === "socket-dir"),
    got.message,
  );
});
