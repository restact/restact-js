// #314 W3b (W3b decisions 1.1 and 1.5): ensure-gen.ts regenerates the child bundle on every run and calls
// `transpile.ts --child` when it differs, so an edit to a src file the child ships costs a bundle rewrite and not five jco
// transpiles. A change to the generator itself rebuilds everything. Temp copies of the package (scripts and src copied,
// vendor and node_modules linked), because both scripts locate gen/ from their own path. Red until --child and the bundle exist.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext, test } from "node:test";
import { PKG } from "./helpers.ts";

const BUNDLE = join("workerd", "js-child.js");
let pristine: { gen: string } | { error: unknown } | undefined;
let templateRoot: string | undefined;
function pristineGen() {
  if (!pristine) {
    try {
      const root = mkdtempSync(join(tmpdir(), "ship-template-"));
      templateRoot = root; // removed by the after hook even when the build below fails
      cpSync(join(PKG, "scripts"), join(root, "scripts"), { recursive: true });
      cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
      symlinkSync(join(PKG, "vendor"), join(root, "vendor"));
      symlinkSync(join(PKG, "node_modules"), join(root, "node_modules"));
      const built = spawnSync(process.execPath, [join(root, "scripts", "transpile.ts")], {
        encoding: "utf8",
      });
      assert.equal(built.status, 0, built.stderr);
      assert.ok(
        existsSync(join(root, "gen", BUNDLE)),
        "transpile.ts did not emit gen/workerd/js-child.js",
      );
      pristine = { gen: join(root, "gen") };
    } catch (error) {
      pristine = { error }; // later cases fail fast with this error, not by rebuilding
    }
  }
  if ("error" in pristine) throw pristine.error;
  return pristine;
}
after(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

function fixture(t: TestContext) {
  const template = pristineGen();
  const pkg = mkdtempSync(join(tmpdir(), "ship-ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"));
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"));
  const gen = join(pkg, "gen");
  cpSync(template.gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a full rebuild clears gen/, so this marks one
  const sh = (...args: string[]) =>
    spawnSync(process.execPath, [join(pkg, "scripts", args[0] as string), ...args.slice(1)], {
      encoding: "utf8",
    });
  return {
    pkg,
    gen,
    ensure: () => sh("ensure-gen.ts"),
    transpile: (...a: string[]) => sh("transpile.ts", ...a),
  };
}

// Content and mtime of every file under a directory: a rewrite with the same bytes still shows.
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, prefix: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, `${prefix}${e.name}/`);
      else
        out[`${prefix}${e.name}`] =
          `${createHash("sha256").update(readFileSync(p)).digest("hex")}@${statSync(p).mtimeMs}`;
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}
const under = (snap: Record<string, string>, prefix: string) =>
  Object.fromEntries(Object.entries(snap).filter(([k]) => k.startsWith(prefix)));
const read = (gen: string, rel = BUNDLE) => readFileSync(join(gen, rel), "utf8");

async function integrityOf(gen: string): Promise<Record<string, unknown>> {
  const text = readFileSync(join(gen, "integrity.js"), "utf8");
  return (await import(
    `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  )) as Record<string, unknown>;
}
const withoutChild = (i: Record<string, unknown>) => {
  const { jsChild: _a, childBuild: _b, ...rest } = i;
  return rest;
};

test("control: a fresh gen/ is left alone, bundle included, and no jco runs", async (t) => {
  const { gen, ensure } = fixture(t);
  const before = snapshot(gen);
  assert.ok(existsSync(join(gen, BUNDLE)), "the fixture has no bundle to leave alone");
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "fresh gen/ must not be rebuilt");
  assert.deepEqual(snapshot(gen), before, "a fresh gen/ was rewritten");
});

test("a comment added to src/frame.ts rewrites the bundle, jsChild and childBuild, and leaves the jco output alone", async (t) => {
  const { pkg, gen, ensure } = fixture(t);
  const before = snapshot(gen);
  const i0 = await integrityOf(gen);
  appendFileSync(join(pkg, "src", "frame.ts"), "\n// W3B-TEST-COMMENT\n");
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    existsSync(join(gen, "sentinel.txt")),
    "an edit to a shipped src file ran the full jco rebuild",
  );
  assert.ok(read(gen).includes("W3B-TEST-COMMENT"), "the bundle does not carry the edited source");
  const i1 = await integrityOf(gen);
  assert.notEqual(i1.jsChild, i0.jsChild);
  assert.notEqual(i1.childBuild, i0.childBuild);
  assert.match(String(i1.childBuild), /^[0-9a-f]{16}$/);
  assert.deepEqual(
    withoutChild(i1),
    withoutChild(i0),
    "a child edit changed an integrity value that is not the child's",
  );
  const after = snapshot(gen);
  for (const dir of ["js_runner_jspi/", "wasm_compiler/", "wasm_runner/", "js_runner."])
    assert.deepEqual(under(after, dir), under(before, dir), `${dir} was touched`);
  // Idempotent: the next run finds the bundle current.
  const settled = snapshot(gen);
  assert.equal(ensure().status, 0);
  assert.deepEqual(snapshot(gen), settled);
});

test("a hand-edited bundle is rewritten to what the sources give", async (t) => {
  const { gen, ensure } = fixture(t);
  const want = read(gen);
  const before = snapshot(gen);
  writeFileSync(join(gen, BUNDLE), `${want}\n// edited\n`);
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(gen), want);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "restoring the bundle ran the full jco rebuild");
  assert.deepEqual(under(snapshot(gen), "js_runner_jspi/"), under(before, "js_runner_jspi/"));
});

test("a deleted bundle is rewritten", async (t) => {
  const { gen, ensure } = fixture(t);
  const want = read(gen);
  rmSync(join(gen, BUNDLE));
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(gen), want);
  assert.ok(existsSync(join(gen, "sentinel.txt")));
});

test("a jsChild that does not match the bundle is rewritten to the digest", async (t) => {
  const { gen, ensure } = fixture(t);
  const i0 = await integrityOf(gen);
  const f = join(gen, "integrity.js");
  writeFileSync(f, readFileSync(f, "utf8").replace(String(i0.jsChild), "0".repeat(64)));
  assert.equal((await integrityOf(gen)).jsChild, "0".repeat(64), "the fixture edit did not land");
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  const i1 = await integrityOf(gen);
  assert.equal(i1.jsChild, i0.jsChild);
  assert.equal(i1.childBuild, i0.childBuild);
});

for (const script of ["transpile.ts", "pair.ts"]) {
  test(`a byte added to scripts/${script} rebuilds gen/ in full`, async (t) => {
    const { pkg, gen, ensure } = fixture(t);
    const i0 = await integrityOf(gen);
    appendFileSync(join(pkg, "scripts", script), "\n");
    const r = ensure();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(
      !existsSync(join(gen, "sentinel.txt")),
      "a changed generator must rebuild everything",
    );
    const i1 = await integrityOf(gen);
    assert.notEqual(i1.generator, i0.generator);
    // Once rebuilt, the new generator is the fresh one.
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(
      existsSync(join(gen, "sentinel.txt")),
      "the rebuild did not record the new generator",
    );
  });
}

test("transpile.ts --child rewrites the bundle and its digests and keeps every other value", async (t) => {
  const { pkg, gen, transpile } = fixture(t);
  const want = read(gen);
  const i0 = await integrityOf(gen);
  const before = snapshot(gen);
  rmSync(join(gen, BUNDLE));
  appendFileSync(join(pkg, "src", "stubs.ts"), "\n// W3B-CHILD-FLAG\n");
  const r = transpile("--child");
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /unknown option|ERR_PARSE_ARGS/i);
  const got = read(gen);
  assert.notEqual(got, want);
  assert.ok(got.includes("W3B-CHILD-FLAG"));
  const i1 = await integrityOf(gen);
  assert.notEqual(i1.jsChild, i0.jsChild);
  assert.deepEqual(withoutChild(i1), withoutChild(i0));
  assert.ok(existsSync(join(gen, "sentinel.txt")), "--child cleared gen/");
  const after = snapshot(gen);
  for (const dir of ["js_runner_jspi/", "wasm_compiler/", "wasm_runner/"])
    assert.deepEqual(under(after, dir), under(before, dir), `${dir} was touched`);
});

test("transpile.ts --child on a gen/ without its jco part exits non-zero and writes nothing", async (t) => {
  // The positive case above is the control: --child is accepted and works on a whole gen/.
  const cases: [string, (gen: string) => void][] = [
    [
      "a missing js_runner_jspi/",
      (gen) => rmSync(join(gen, "js_runner_jspi"), { recursive: true }),
    ],
    ["a missing js_runner.js", (gen) => rmSync(join(gen, "js_runner.js"))],
    [
      "a stale jco version",
      (gen) => {
        const f = join(gen, "integrity.js");
        writeFileSync(
          f,
          readFileSync(f, "utf8").replace(
            /^export const jco = .*$/m,
            'export const jco = "0.0.0";',
          ),
        );
      },
    ],
  ];
  for (const [what, damage] of cases) {
    const { gen, transpile } = fixture(t);
    damage(gen);
    rmSync(join(gen, BUNDLE)); // so a write of the bundle would show as a new file
    const before = snapshot(gen);
    const r = transpile("--child");
    assert.notEqual(r.status, 0, `${what}: --child succeeded`);
    assert.doesNotMatch(
      r.stderr,
      /unknown option|ERR_PARSE_ARGS/i,
      `${what}: --child is not an accepted option`,
    );
    assert.match(r.stderr, /\S/, `${what}: no reason on stderr`);
    assert.deepEqual(snapshot(gen), before, `${what}: --child wrote into gen/`);
  }
});

test("transpile.ts --child with no gen/ at all exits non-zero and creates none", (t) => {
  const { pkg, gen, transpile } = fixture(t);
  rmSync(gen, { recursive: true });
  const r = transpile("--child");
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /unknown option|ERR_PARSE_ARGS/i);
  assert.ok(!existsSync(join(pkg, "gen")), "--child created gen/");
});
