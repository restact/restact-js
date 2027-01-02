// #314 W3c (W3b decisions 1.1 and 1.5, section 6 "W3c"): ensure-gen.ts regenerates all three child bundles on every run and
// calls `transpile.ts --child` when any differs, so an edit to one kind's source rewrites that kind's bundle and the
// digests, and never runs jco. Temp copies of the package, as workerd-ship-ensure-gen.test.ts: both scripts locate gen/ from
// their own path.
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
import { type TestContext, test } from "node:test";
import { PKG, pristineGen } from "./helpers.ts";

const FILES = { js: "js-child.js", wr: "wr-child.js", cc: "cc-child.js" } as const;
const DIGEST = { js: "jsChild", wr: "wrChild", cc: "ccChild" } as const;
type Kind = keyof typeof FILES;
const path = (k: Kind) => join("workerd", FILES[k]);

function fixture(t: TestContext) {
  const template = pristineGen();
  for (const k of Object.keys(FILES) as Kind[])
    assert.ok(existsSync(join(template.gen, path(k))), `transpile.ts did not emit gen/${path(k)}`);
  const pkg = mkdtempSync(join(tmpdir(), "kinds-ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"), "junction");
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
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
const read = (gen: string, k: Kind) => readFileSync(join(gen, path(k)), "utf8");
async function integrityOf(gen: string): Promise<Record<string, unknown>> {
  const text = readFileSync(join(gen, "integrity.js"), "utf8");
  return (await import(
    `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  )) as Record<string, unknown>;
}
const jcoOnly = (i: Record<string, unknown>) => {
  // integrityDigest covers the child digests, so it moves with them (ADR 0042 R10).
  const { jsChild: _a, wrChild: _b, ccChild: _c, childBuild: _d, integrityDigest: _e, ...rest } = i;
  return rest;
};

test("control: a fresh gen/ is left alone, all three bundles included, and no jco runs", (t) => {
  const { gen, ensure } = fixture(t);
  const before = snapshot(gen);
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "fresh gen/ must not be rebuilt");
  assert.deepEqual(snapshot(gen), before, "a fresh gen/ was rewritten");
});

test("a comment added to src/frame.ts rewrites every bundle that ships it, all child digests and childBuild, and leaves the jco output alone", async (t) => {
  const { pkg, gen, ensure } = fixture(t);
  const before = snapshot(gen);
  const i0 = await integrityOf(gen);
  appendFileSync(join(pkg, "src", "frame.ts"), "\n// W3C-TEST-COMMENT\n");
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    existsSync(join(gen, "sentinel.txt")),
    "an edit to a shipped src file ran the full jco rebuild",
  );
  const i1 = await integrityOf(gen);
  for (const k of ["js", "wr", "cc"] as Kind[]) {
    assert.ok(
      read(gen, k).includes("W3C-TEST-COMMENT"),
      `${k}: the bundle does not carry the edited source`,
    );
    assert.notEqual(i1[DIGEST[k]], i0[DIGEST[k]], DIGEST[k]);
  }
  assert.notEqual(i1.childBuild, i0.childBuild);
  assert.notEqual(i1.integrityDigest, i0.integrityDigest);
  assert.deepEqual(
    jcoOnly(i1),
    jcoOnly(i0),
    "a child edit changed an integrity value that is not a child's",
  );
  const after = snapshot(gen);
  for (const dir of [
    "js_runner_jspi/",
    "wasm_runner_jspi/",
    "wasm_compiler/",
    "wasm_runner/",
    "js_runner.",
  ])
    assert.deepEqual(under(after, dir), under(before, dir), `${dir} was touched`);
  const settled = snapshot(gen);
  assert.equal(ensure().status, 0);
  assert.deepEqual(snapshot(gen), settled, "the next run found the bundles not current");
});

// A change to one kind's own file moves that kind's digest and childBuild and leaves the other bundles as they were.
for (const [file, kind] of [
  ["wasm-child.ts", "wr"],
  ["compile-child.ts", "cc"],
] as const) {
  test(`a comment added to src/workerd/${file} rewrites the ${kind} bundle and childBuild only`, async (t) => {
    const { pkg, gen, ensure } = fixture(t);
    const before = snapshot(gen);
    const i0 = await integrityOf(gen);
    appendFileSync(join(pkg, "src", "workerd", file), "\n// W3C-KIND-COMMENT\n");
    const r = ensure();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(gen, "sentinel.txt")), "the edit ran the full jco rebuild");
    assert.ok(read(gen, kind).includes("W3C-KIND-COMMENT"));
    const i1 = await integrityOf(gen);
    assert.notEqual(i1[DIGEST[kind]], i0[DIGEST[kind]]);
    assert.notEqual(i1.childBuild, i0.childBuild);
    assert.notEqual(i1.integrityDigest, i0.integrityDigest);
    for (const other of (["js", "wr", "cc"] as Kind[]).filter((k) => k !== kind)) {
      assert.equal(i1[DIGEST[other]], i0[DIGEST[other]], `${DIGEST[other]} moved`);
      assert.deepEqual(
        under(snapshot(gen), `workerd/${FILES[other]}`),
        under(before, `workerd/${FILES[other]}`),
        `${FILES[other]} was rewritten`,
      );
    }
    assert.deepEqual(jcoOnly(i1), jcoOnly(i0));
  });
}

for (const kind of ["wr", "cc"] as const) {
  test(`a hand-edited ${kind} bundle is rewritten to what the sources give`, (t) => {
    const { gen, ensure } = fixture(t);
    const want = read(gen, kind);
    writeFileSync(join(gen, path(kind)), `${want}\n// edited\n`);
    const r = ensure();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(gen, kind), want);
    assert.ok(
      existsSync(join(gen, "sentinel.txt")),
      "restoring the bundle ran the full jco rebuild",
    );
  });

  test(`a deleted ${kind} bundle is rewritten`, (t) => {
    const { gen, ensure } = fixture(t);
    const want = read(gen, kind);
    rmSync(join(gen, path(kind)));
    const r = ensure();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(gen, kind), want);
    assert.ok(existsSync(join(gen, "sentinel.txt")));
  });

  test(`a ${DIGEST[kind]} that does not match its bundle is rewritten to the digest`, async (t) => {
    const { gen, ensure } = fixture(t);
    const i0 = await integrityOf(gen);
    const f = join(gen, "integrity.js");
    writeFileSync(f, readFileSync(f, "utf8").replace(String(i0[DIGEST[kind]]), "0".repeat(64)));
    assert.equal(
      (await integrityOf(gen))[DIGEST[kind]],
      "0".repeat(64),
      "the fixture edit did not land",
    );
    assert.equal(ensure().status, 0);
    const i1 = await integrityOf(gen);
    assert.equal(i1[DIGEST[kind]], i0[DIGEST[kind]]);
    assert.equal(i1.childBuild, i0.childBuild);
  });
}

test("transpile.ts --child rewrites all three bundles and every child digest, and keeps every other value", async (t) => {
  const { pkg, gen, transpile } = fixture(t);
  const want = { js: read(gen, "js"), wr: read(gen, "wr"), cc: read(gen, "cc") };
  const i0 = await integrityOf(gen);
  const before = snapshot(gen);
  for (const k of ["js", "wr", "cc"] as Kind[]) rmSync(join(gen, path(k)));
  appendFileSync(join(pkg, "src", "stubs.ts"), "\n// W3C-CHILD-FLAG\n");
  const r = transpile("--child");
  assert.equal(r.status, 0, r.stderr);
  const i1 = await integrityOf(gen);
  for (const k of ["js", "wr", "cc"] as Kind[]) {
    assert.ok(existsSync(join(gen, path(k))), `--child did not write ${FILES[k]}`);
    assert.notEqual(read(gen, k), want[k], `${k} did not pick up the edit`);
    assert.notEqual(i1[DIGEST[k]], i0[DIGEST[k]], DIGEST[k]);
  }
  assert.deepEqual(jcoOnly(i1), jcoOnly(i0));
  assert.ok(existsSync(join(gen, "sentinel.txt")), "--child cleared gen/");
  for (const dir of ["js_runner_jspi/", "wasm_runner_jspi/", "wasm_compiler/", "wasm_runner/"])
    assert.deepEqual(under(snapshot(gen), dir), under(before, dir), `${dir} was touched`);
});

test("transpile.ts --child without the wasm runner's JSPI build exits non-zero and writes nothing", (t) => {
  const { gen, transpile } = fixture(t);
  rmSync(join(gen, "wasm_runner_jspi"), { recursive: true });
  for (const k of ["js", "wr", "cc"] as Kind[]) rmSync(join(gen, path(k))); // a write would show as a new file
  const before = snapshot(gen);
  const r = transpile("--child");
  assert.notEqual(r.status, 0, "--child succeeded without the wr build");
  assert.doesNotMatch(r.stderr, /unknown option|ERR_PARSE_ARGS/i);
  assert.match(r.stderr, /\S/, "no reason on stderr");
  assert.deepEqual(snapshot(gen), before, "--child wrote into gen/");
});
