// #334: gen/ holds one copy of each core module. A JSPI build's .core modules are the sync build's files, under the sync
// build's names, and only its conditional-host-import modules are its own. The generator stops when the two builds'
// cores differ, a gen/ in the old layout is rebuilt, and on the JSPI path a changed or missing module is still refused.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import integrity, {
  jspiRunner,
  wasmCompiler,
  wasmRunner,
  wasmRunnerJspi,
} from "../gen/integrity.js";
import { type JspiBuild, jspiCoreFile } from "../src/coreNames.ts";
import { compileModules, RunnerIntegrityError } from "../src/load.ts";
import { coreGetter } from "../src/workerd/cores.ts";
import { ensureGen, PKG, pristineGen, TRANSPILE } from "./helpers.ts";
import { D, enc, err, makeJ, okV, skipNoJspi, verb } from "./inprocess-jspi-helpers.ts";
import { fixture as component } from "./wasm-contract.ts";

const skip = skipNoJspi;
const BUILDS: { build: JspiBuild; map: Record<string, string>; sync: Record<string, string> }[] = [
  { build: "js_runner_jspi", map: jspiRunner, sync: integrity },
  { build: "wasm_runner_jspi", map: wasmRunnerJspi, sync: wasmRunner },
];
const read = (n: string) => new Uint8Array(readFileSync(join(ensureGen(), n)));
const bare = (k: string) => k.slice(k.lastIndexOf("/") + 1);
const askedBy = (build: JspiBuild) => [
  ...new Set(
    [
      ...readFileSync(join(ensureGen(), build, `${build}.js`), "utf8").matchAll(
        /getCoreModule\("([^"]+)"\)/g,
      ),
    ].map((m) => m[1] as string),
  ),
];

for (const { build, map, sync } of BUILDS) {
  const own = Object.keys(map).find((n) => n.startsWith(`${build}/`)) as string;
  const shared = Object.keys(sync)[0] as string;

  test(`${build}: every module its glue asks for is in its integrity map, and the map lists no other`, () => {
    const asked = askedBy(build);
    assert.ok(asked.includes(`${build}.core.wasm`), "the glue names no core module");
    assert.deepEqual(asked.map((n) => jspiCoreFile(build, n)).sort(), Object.keys(map).sort());
  });

  // The glue takes its inline bytes when getCoreModule returns nothing, so the getter must throw.
  test(`${build}: the Dynamic Workers child throws for a shared or an own module it was not given`, async () => {
    const all = Object.fromEntries(
      Object.keys(map).map((n) => [bare(n), new WebAssembly.Module(read(n))]),
    );
    const full = coreGetter(map, all, build);
    for (const n of askedBy(build)) assert.ok(full(n) instanceof WebAssembly.Module, n);
    for (const n of askedBy(build)) {
      const { [bare(jspiCoreFile(build, n))]: gone, ...rest } = all;
      assert.ok(gone, n);
      // The module under the glue's own name does not stand in for the shared file.
      const held = n === bare(jspiCoreFile(build, n)) ? rest : { ...rest, [n]: gone };
      assert.throws(() => coreGetter(map, held, build)(n), /core module not available/, n);
    }
  });

  test(`${build}: a changed shared core is refused by name before any module compiles`, async () => {
    const real = WebAssembly.compile;
    let compiled = 0;
    WebAssembly.compile = (...a: Parameters<typeof real>) => {
      compiled++;
      return real(...a);
    };
    try {
      const bytes = async (n: string) => {
        const b = read(n);
        if (n === shared) b[b.length >> 1] = (b[b.length >> 1] as number) ^ 1;
        return b;
      };
      await assert.rejects(compileModules({ bytes }, map), (e) => {
        assert.ok(e instanceof RunnerIntegrityError);
        assert.ok(e.message.includes(shared), e.message);
        return true;
      });
      assert.equal(compiled, 0);
    } finally {
      WebAssembly.compile = real;
    }
  });

  test(`${build}: {modules} without a shared core, without an own module, or with the copy's name is refused`, async () => {
    const all = await compileModules({ bytes: async (n) => read(n) }, map);
    assert.deepEqual(Object.keys(await compileModules({ modules: all }, map)), Object.keys(all));
    for (const gone of [shared, own]) {
      const { [gone]: _, ...rest } = all;
      await assert.rejects(compileModules({ modules: rest }, map), RunnerIntegrityError, gone);
    }
    const copy = `${build}/${build}.core.wasm`;
    const extra = { ...all, [copy]: all[shared] as WebAssembly.Module };
    await assert.rejects(compileModules({ modules: extra }, map), RunnerIntegrityError);
  });
}

// The public runner on the JSPI build, over a script and over a component.
type Source = { bytes(n: string): Promise<Uint8Array> } | { modules: Record<string, unknown> };
async function script(wasm: Source, o: Record<string, unknown> = { asyncImports: true }) {
  const r = await makeJ({ ...o, wasm });
  try {
    return await r.invoke(verb("return 'ran'"), enc(""), { deadlineMs: D });
  } finally {
    await r.close();
  }
}
let artifact: Promise<{ artifact: Uint8Array; artifactSha256: string }> | undefined;
async function componentCall(wasm: Source, o: Record<string, unknown> = { asyncImports: true }) {
  artifact ??= (async () => {
    const c = await makeJ({ asyncImports: false });
    const out = await c.wasmVerbs.compile(component("objects"), { recompile: false });
    await c.close();
    assert.ok(out.ok);
    return out.value;
  })();
  const a = await artifact;
  const r = await makeJ({ ...o, wasm });
  try {
    return await r.wasmVerbs.invoke(a.artifact, enc("k"), {
      expectedSha256: a.artifactSha256,
      fuel: 100_000_000,
      memoryBytes: 32 * 1024 * 1024,
      deadlineMs: D,
      imports: { object: { get: () => ({ tag: "text", val: "ran" }) } },
    });
  } finally {
    await r.close();
  }
}
const PATHS = [
  { name: "a script", call: script, map: jspiRunner, sync: integrity, build: "js_runner_jspi" },
  {
    name: "a component",
    call: componentCall,
    map: wasmRunnerJspi,
    sync: wasmRunner,
    build: "wasm_runner_jspi",
  },
];
const modulesOf = async (...maps: Record<string, string>[]) =>
  Object.fromEntries(
    await Promise.all(
      maps
        .flatMap((m) => Object.keys(m))
        .map(async (n) => [n, await WebAssembly.compile(read(n))] as const),
    ),
  );

for (const { name, call, map, sync, build } of PATHS) {
  const shared = Object.keys(sync)[0] as string;
  const own = Object.keys(map).find((n) => n.startsWith(`${build}/`)) as string;

  test(`JSPI: ${name} runs from the shared files, and a changed one fails the integrity check`, {
    skip,
  }, async () => {
    const asked: string[] = [];
    const good = async (n: string) => {
      asked.push(n);
      return read(n);
    };
    assert.equal(okV(await call({ bytes: good })), "ran");
    assert.deepEqual([...asked].sort(), Object.keys(map).sort());
    for (const victim of [shared, own]) {
      const bytes = async (n: string) => {
        const b = read(n);
        if (n === victim) b[b.length >> 1] = (b[b.length >> 1] as number) ^ 1;
        return b;
      };
      const e = err(await call({ bytes }));
      assert.equal(e.code, "host-error", victim);
      assert.match(e.message, /integrity check/, victim);
    }
  });

  test(`JSPI: ${name} is refused when a shared core or a conditional-host-import module is missing`, {
    skip,
  }, async () => {
    const all = await modulesOf(map);
    assert.equal(okV(await call({ modules: all })), "ran");
    for (const gone of [shared, own]) {
      const { [gone]: _, ...rest } = all;
      const e = err(await call({ modules: rest }));
      assert.equal(e.code, "host-error", gone);
      assert.match(e.message, /integrity check/, gone);
      const bytes = async (n: string) => {
        if (n === gone) throw new Error("404");
        return read(n);
      };
      assert.equal(err(await call({ bytes })).code, "unavailable", gone);
    }
  });

  // The key is there, so the name check passes, and the lookup gives nothing: the runner must not use the glue's inline bytes.
  test(`JSPI: ${name} fails when a listed module reads as undefined, and never runs on the glue's inline bytes`, {
    skip,
  }, async () => {
    const all = await modulesOf(map);
    for (const hole of [shared, own]) {
      let hit = 0;
      const modules = new Proxy(all, {
        get(t, k) {
          if (k !== hole) return Reflect.get(t, k);
          hit++;
          return undefined;
        },
      });
      const o = await call({ modules });
      assert.ok(hit > 0, `${hole} was never looked up`);
      assert.ok(!o.ok, `${name} ran without ${hole}`);
    }
  });

  test(`one map with both builds and one entry per shared file runs ${name} on either build`, async (t) => {
    const modules = await modulesOf(
      integrity,
      wasmCompiler,
      wasmRunner,
      jspiRunner,
      wasmRunnerJspi,
    );
    assert.equal(okV(await call({ modules }, { asyncImports: false })), "ran");
    if (skip) t.diagnostic(`the JSPI half did not run: ${skip}`);
    else assert.equal(okV(await call({ modules })), "ran");
  });
}

// Holding the sync build does not count as holding the JSPI one, though they share files.
test("JSPI: a map with only the sync builds fails a script with host-error and a component with unavailable", {
  skip,
}, async () => {
  const modules = await modulesOf(integrity, wasmCompiler, wasmRunner);
  assert.equal(err(await script({ modules })).code, "host-error");
  const e = err(await componentCall({ modules }));
  assert.equal(e.code, "unavailable");
  assert.equal(e.message, "this host has no wasm runner");
});

// A stand-in for jco that runs the real one once for each build, gives that output every time it is asked, and then alters
// the build named in HURT: the pinned bytes never give two different cores, so only a stand-in can show that the generator
// looks. gen/ would not do as its source, since the glue there is already rewritten.
function fakeJco(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fake-jco-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jco = join(dir, "jco.mjs");
  writeFileSync(
    jco,
    `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const a = process.argv.slice(2);
const at = a.indexOf("-o") + 1;
const dir = a[at];
const name = a[a.indexOf("--name") + 1];
const real = join(${JSON.stringify(dir)}, "real", name);
if (!existsSync(real)) {
  const r = spawnSync(${JSON.stringify(join(PKG, "node_modules", ".bin", "jco"))}, a.with(at, real), { stdio: "inherit" });
  if (r.status !== 0) process.exit(1);
}
cpSync(real, dir, { recursive: true });
if (name === process.env.HURT && process.env.HOW === "glue") {
  const f = join(dir, name + ".js");
  writeFileSync(f, readFileSync(f, "utf8") + "// one more line\\n");
} else if (name === process.env.HURT) {
  const f = join(dir, name + ".core2.wasm");
  if (process.env.HOW === "change") {
    const b = readFileSync(f);
    b[b.length >> 1] ^= 1;
    writeFileSync(f, b);
  } else if (process.env.HOW === "drop") rmSync(f);
  else cpSync(f, join(dir, name + ".core4.wasm"));
}
`,
  );
  chmodSync(jco, 0o755);
  const out = join(dir, "gen");
  const run = (HURT = "", HOW = "") =>
    spawnSync(process.execPath, [TRANSPILE, "--out", out, "--jco", jco], {
      cwd: PKG,
      encoding: "utf8",
      env: { ...process.env, HURT, HOW },
    });
  return { out, run };
}

test("the generator stops when a JSPI core differs from the sync one, or the two builds' cores do not pair up", (t) => {
  const { out, run } = fakeJco(t);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    readFileSync(join(out, "integrity.js"), "utf8"),
    readFileSync(join(pristineGen().gen, "integrity.js"), "utf8"),
    "control: the stand-in gives the real output",
  );
  const cases: [string, string, RegExp][] = BUILDS.flatMap(({ build }) => [
    [build, "change", new RegExp(`${build}\\.core2\\.wasm differs from .*cannot share`)],
    [build, "drop", new RegExp(`${build} and its sync build have different core modules: .*core2`)],
    [build, "add", new RegExp(`${build} and its sync build have different core modules: .*core4`)],
  ]);
  for (const [build, how, message] of cases) {
    const r = run(build, how);
    assert.equal(r.status, 1, `${build} ${how}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.ok(!existsSync(join(out, "integrity.js")), "a stopped build must not look whole");
  }
});

// Any change counts, one that no edit of the rewrite touches included: what jco adds may need an edit that is not there.
test("the generator stops when jco's glue is not the text its rewrite was written for", (t) => {
  const { out, run } = fakeJco(t);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  for (const build of ["js_runner", "js_runner_jspi", "wasm_runner", "wasm_runner_jspi"]) {
    const r = run(build, "glue");
    assert.equal(r.status, 1, `${build}: ${r.stderr}`);
    assert.match(
      r.stderr,
      new RegExp(`^${build}: jco's output is not the one .* record [0-9a-f]{64}$`, "m"),
    );
    assert.ok(!existsSync(join(out, "integrity.js")), "a stopped build must not look whole");
  }
});

// A temp copy of the package: the scripts find gen/ from their own path.
function fixture(t: TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "shared-cores-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  for (const d of ["scripts", "src"]) cpSync(join(PKG, d), join(pkg, d), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json"));
  for (const d of ["vendor", "node_modules"]) symlinkSync(join(PKG, d), join(pkg, d));
  const gen = join(pkg, "gen");
  cpSync(pristineGen().gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  const sh = (script: string, ...a: string[]) =>
    spawnSync(process.execPath, [join(pkg, "scripts", script), ...a], { encoding: "utf8" });
  return { gen, sh };
}
// The layout with two copies, whole by its own integrity.js and with the current generator hash, so only the layout is stale.
function oldLayout(gen: string) {
  let text = readFileSync(join(gen, "integrity.js"), "utf8");
  for (const { build, sync } of BUILDS) {
    const at = text.indexOf(
      `export const ${build === "js_runner_jspi" ? "jspiRunner" : "wasmRunnerJspi"} = `,
    );
    assert.ok(at > 0);
    let tail = text.slice(at);
    for (const f of Object.keys(sync)) {
      const copy = `${build}/${build}${f.slice(f.indexOf(".core"))}`;
      copyFileSync(join(gen, f), join(gen, copy));
      tail = tail.replace(`"${f}"`, () => `"${copy}"`);
    }
    text = text.slice(0, at) + tail;
  }
  writeFileSync(join(gen, "integrity.js"), text);
}
const copies = (gen: string) =>
  BUILDS.flatMap(({ build }) => readdirSync(join(gen, build)).filter((f) => f.includes(".core")));

test("a gen/ in the layout with two copies is refused by --child and rebuilt by ensure-gen", (t) => {
  const { gen, sh } = fixture(t);
  oldLayout(gen);
  assert.equal(copies(gen).length, 6);
  const child = sh("transpile.ts", "--child");
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /--child needs a gen\//);
  assert.ok(existsSync(join(gen, "sentinel.txt")));
  const r = sh("ensure-gen.ts");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(gen, "sentinel.txt")), "the old layout was accepted");
  assert.deepEqual(copies(gen), []);
});

// gen/ ships whole, so a copy that no map lists would still reach the tarball.
test("a leftover copy of a core in a JSPI directory rebuilds gen/", (t) => {
  const { gen, sh } = fixture(t);
  copyFileSync(
    join(gen, "js_runner.core.wasm"),
    join(gen, "js_runner_jspi", "js_runner_jspi.core.wasm"),
  );
  assert.equal(sh("ensure-gen.ts").status, 0);
  assert.ok(!existsSync(join(gen, "sentinel.txt")));
  assert.deepEqual(copies(gen), []);
});
