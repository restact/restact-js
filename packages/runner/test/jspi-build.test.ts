// #314 (ADR 0026 components, ADR 0002): a second generated build of the pinned js_runner.wasm, made with
// jco's JSPI async mode, in gen/js_runner_jspi/ with its own entries in gen/integrity.js:
//   jspiRunner      { "js_runner_jspi/<core>.wasm": sha256 }, keyed gen-relative like the pair's maps
//   jspiRunnerGlue  sha256 of gen/js_runner_jspi/js_runner_jspi.js
// The layout mirrors the wasm-runner pair (own subdirectory, own map, own glue hash). The sync build stays as it is.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { compileModules, RunnerIntegrityError, type RunnerSource } from "../src/load.ts";
import { ensureGen, PKG, TRANSPILE } from "./helpers.ts";

const DIR = "js_runner_jspi";
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

function transpile(vendor: string, out: string) {
  return spawnSync(process.execPath, [TRANSPILE, "--vendor", vendor, "--out", out], {
    cwd: PKG,
    encoding: "utf8",
  });
}
function tmp(t: TestContext, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const files = (d: string): string[] =>
  readdirSync(d, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? files(join(d, e.name)).map((f) => join(e.name, f)) : [e.name],
    )
    .sort();
const cores = (out: string) =>
  existsSync(join(out, DIR))
    ? readdirSync(join(out, DIR))
        .filter((f) => f.endsWith(".wasm"))
        .sort()
    : [];
async function integrityOf(out: string) {
  const src = readFileSync(join(out, "integrity.js"), "utf8");
  return (await import(`data:text/javascript,${encodeURIComponent(src)}`)) as Record<
    string,
    unknown
  >;
}

test("the transpile emits a JSPI build under gen/js_runner_jspi/, beside the unchanged sync build", (t) => {
  const out = tmp(t, "gen-");
  const r = transpile(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(out, DIR, "js_runner_jspi.js")), "no JSPI glue");
  assert.ok(cores(out).length > 0, "jco emitted no JSPI core modules");
  assert.ok(existsSync(join(out, "js_runner.js")), "the sync build must stay");
  // A copy of the sync glue would pass every check above; the behaviour tests (jspi-run, jspi-workerd) show it is
  // the JSPI one, but jspi-run skips where JSPI is absent, so the bytes must differ here too.
  assert.notEqual(sha(join(out, DIR, "js_runner_jspi.js")), sha(join(out, "js_runner.js")));
});

test("gen/integrity.js has the JSPI build's own map and glue hash, apart from every other build's", async (t) => {
  const out = tmp(t, "gen-");
  assert.equal(transpile(join(PKG, "vendor"), out).status, 0);
  const m = await integrityOf(out);
  const map = m.jspiRunner as Record<string, string> | undefined;
  const names = cores(out);
  assert.ok(names.length > 0, "jco emitted no JSPI core modules");
  assert.deepEqual(
    Object.keys(map ?? {}).sort(),
    names.map((n) => `${DIR}/${n}`),
  );
  for (const n of names) assert.equal(map?.[`${DIR}/${n}`], sha(join(out, DIR, n)), n);
  assert.equal(m.jspiRunnerGlue, sha(join(out, DIR, "js_runner_jspi.js")));
  // The default map stays js_runner's alone, so the sync build's check never passes JSPI modules.
  assert.ok(Object.keys(m.default as object).every((k) => k.startsWith("js_runner.")));
  // Every core module jco emitted, in every directory, is in exactly one map.
  const emitted = files(out)
    .filter((f) => f.endsWith(".wasm"))
    .sort();
  const mapped = ["default", "wasmCompiler", "wasmRunner", "jspiRunner"].flatMap((k) =>
    Object.keys((m[k] as object | undefined) ?? {}),
  );
  assert.deepEqual(mapped.sort(), emitted);
});

test("each JSPI core module is byte-identical to the matching pinned sync core", async (t) => {
  const out = tmp(t, "gen-");
  assert.equal(transpile(join(PKG, "vendor"), out).status, 0);
  const m = await integrityOf(out);
  const jspi = (m.jspiRunner ?? {}) as Record<string, string>;
  const sync = m.default as Record<string, string>;
  let compared = 0;
  for (const [k, h] of Object.entries(jspi)) {
    const twin = k.replace(`${DIR}/${DIR}.`, "js_runner.");
    if (!(twin in sync)) continue; // the conditional-import modules have no sync twin
    assert.equal(h, sync[twin], `${k} differs from ${twin}: the runner must not be rewritten`);
    compared++;
  }
  assert.equal(compared, 3, "expected the three core modules to pair up");
});

test("regenerating from the pinned bytes gives identical files, integrity.js included", (t) => {
  const a = tmp(t, "gen-a-");
  const b = tmp(t, "gen-b-");
  assert.equal(transpile(join(PKG, "vendor"), a).status, 0);
  assert.equal(transpile(join(PKG, "vendor"), b).status, 0);
  assert.ok(cores(a).length > 0, "the build under test has no JSPI modules");
  const fa = files(a);
  assert.deepEqual(files(b), fa);
  for (const f of fa) assert.equal(sha(join(b, f)), sha(join(a, f)), `${f} differs between runs`);
});

test("unpinned wasm bytes are refused before any build, the JSPI one included", (t) => {
  const vendor = tmp(t, "vendor-");
  cpSync(join(PKG, "vendor"), vendor, { recursive: true }); // a copy: the real pin is never touched
  // Control: the same vendor tree builds the JSPI directory, so the refusal below is about the bytes.
  const good = tmp(t, "gen-");
  assert.equal(transpile(vendor, good).status, 0);
  assert.ok(
    existsSync(join(good, DIR)),
    "control: the pinned bytes must build gen/js_runner_jspi/",
  );
  const wasm = join(vendor, "js_runner.wasm");
  const bytes = readFileSync(wasm);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  writeFileSync(wasm, bytes);
  const out = tmp(t, "gen-");
  writeFileSync(join(out, "sentinel.txt"), "keep");
  const r = transpile(vendor, out);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sha256/i);
  assert.deepEqual(readdirSync(out), ["sentinel.txt"], "a refusal emits nothing, clears nothing");
});

// The JSPI map is checked by the same compileModules as the other builds' maps.
type Compile = (
  source: RunnerSource,
  integrity?: Record<string, string>,
) => Promise<Record<string, WebAssembly.Module>>;
const compile = compileModules as Compile;
async function jspiMap() {
  const gen = ensureGen();
  const mod = (await import(join(gen, "integrity.js"))) as Record<string, Record<string, string>>;
  const map = mod.jspiRunner;
  assert.ok(map && Object.keys(map).length > 0, "gen/integrity.js exports no jspiRunner map");
  return { gen, map, names: Object.keys(map).sort() };
}
const countCompiles = async <T>(fn: () => Promise<T>) => {
  const real = WebAssembly.compile;
  let calls = 0;
  WebAssembly.compile = (...a: Parameters<typeof real>) => {
    calls++;
    return real(...a);
  };
  try {
    return { calls, result: await Promise.allSettled([fn()]).then(([r]) => r) };
  } finally {
    WebAssembly.compile = real;
  }
};

test("the JSPI core modules load by bytes and by {modules}", async () => {
  const { gen, map, names } = await jspiMap();
  const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
  const mods = await compile({ bytes }, map);
  assert.deepEqual(Object.keys(mods).sort(), names);
  assert.deepEqual(Object.keys(await compile({ modules: mods }, map)).sort(), names);
});

// One changed byte in any module: refused by name, and the compiler never sees it.
test("one changed byte in any JSPI core module is refused with RunnerIntegrityError before compiling", async () => {
  const { gen, map, names } = await jspiMap();
  for (const victim of names) {
    const requested: string[] = [];
    const bytes = async (n: string) => {
      requested.push(n);
      const b = new Uint8Array(readFileSync(join(gen, n)));
      if (n === victim) b[b.length >> 1] = (b[b.length >> 1] ?? 0) ^ 0x01;
      return b;
    };
    const { calls, result } = await countCompiles(() => compile({ bytes }, map));
    assert.equal(result.status, "rejected", victim);
    const e = (result as PromiseRejectedResult).reason;
    assert.ok(e instanceof RunnerIntegrityError, victim);
    assert.ok(e.message.includes(victim), `the message names ${victim}`);
    assert.ok(requested.includes(victim), "the tampered fetch must have been exercised");
    assert.equal(calls, 0, "refused bytes must not reach WebAssembly.compile");
  }
});

test("the sync build's modules are refused against the JSPI map, and the reverse", async () => {
  const { gen, names } = await jspiMap();
  const sync = readdirSync(gen).filter((f) => f.startsWith("js_runner") && f.endsWith(".wasm"));
  assert.ok(sync.length > 0);
  const { map } = await jspiMap();
  const bytes = async () => new Uint8Array(readFileSync(join(gen, sync[0] as string)));
  await assert.rejects(compile({ bytes }, map), RunnerIntegrityError);
  const jbytes = async () => new Uint8Array(readFileSync(join(gen, names[0] as string)));
  await assert.rejects(compile({ bytes: jbytes }), RunnerIntegrityError); // default map: the sync build's
});

// workerd takes one {modules} map for every build (see test/smoke/worker.js), so the name check must know the
// JSPI names, and still refuse a set that is wrong for the build asked for.
test("{modules} holding every build's modules is accepted for the JSPI and the sync map; a wrong set is not", async () => {
  const { gen, map, names } = await jspiMap();
  const all = readdirSync(gen).filter((f) => f.startsWith("js_runner") && f.endsWith(".wasm"));
  const entries = await Promise.all(
    [...all, ...names].map(
      async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const,
    ),
  );
  const modules = Object.fromEntries(entries);
  assert.deepEqual(Object.keys(await compile({ modules }, map)).sort(), names);
  assert.deepEqual(Object.keys(await compile({ modules })).sort(), [...all].sort());
  const missing = Object.fromEntries(entries.filter(([n]) => n !== names[0]));
  await assert.rejects(compile({ modules: missing }, map), RunnerIntegrityError);
  const extra = { ...modules, "extra.core.wasm": entries[0]?.[1] as WebAssembly.Module };
  await assert.rejects(compile({ modules: extra }, map), RunnerIntegrityError);
});
