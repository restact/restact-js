// The CI lines' TAP check (tap-check.mts) on sample output of Node's tap reporter.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LINES } from "./tap-check.mts";

const script = join(import.meta.dirname, "tap-check.mts");
const run = (results: string[], fail = "# fail 0") =>
  ["TAP version 13", "a line of the step's own", ...results, "1..1", "# pass 1", fail, ""].join(
    "\n",
  );
const ok = (name: string, directive = "") => `ok 1 - ${name}${directive}`;
const H01 = "8.H01 a host that must refuse gives that code first";
const L01 = "7j.L01 the suite on the bubblewrap pool: every check passes";

function check(tap: string | undefined, line = "A1", status = "0") {
  const dir = mkdtempSync(join(tmpdir(), "tap-check-"));
  try {
    const file = join(dir, "line.tap");
    if (tap !== undefined) writeFileSync(file, tap);
    return spawnSync(process.execPath, [script, status, file, line, "# fail 0"], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fails(why: RegExp, ...args: Parameters<typeof check>): void {
  const r = check(...args);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, why);
}

test("a run with the named test and no skip passes, and the TAP is printed", () => {
  const tap = run([ok(H01)]);
  const r = check(tap);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, tap);
});

test("a failed line, a missing file, a missing test or a bad summary fails", () => {
  fails(/the line exited 3/, run([ok(H01)]), "A1", "3");
  fails(/no TAP file/, undefined);
  fails(/no passing test named "8\.H01"/, run([ok("8.H02 another")]));
  // Node reports a file whose pattern matched nothing as one passing result.
  fails(/no passing test named/, run([ok("/w/test/process-host-refusal.test.ts")]));
  fails(/no passing test named/, run([ok(H01, " # SKIP no")]));
  fails(/no passing test named/, run([ok(H01, " # TODO")]));
  fails(/expected 1 run/, run([ok(H01)], "# fail 1"));
  fails(/got: none/, ok(H01));
  fails(/expected 2 run/, run([ok(H01)]), "A7");
});

test("a not ok fails, at any depth", () => {
  fails(/not ok: x/, run([ok(H01), "not ok 2 - x"]));
  fails(/not ok: y/, run([ok(H01), "    not ok 1 - y # TODO"]));
});

// The other tests A2 must see pass, besides 7j.L01.
const A2_NAMES = [
  "6b.L14",
  "6b.L15",
  "6b.L16",
  "6b.L17",
  "7h.L03",
  "X4b6.L01",
  "X4b6.L02",
  "X4b6.L03",
];
const A2_REST = A2_NAMES.map((name) => ok(`${name} a test`));

test("only the listed skips pass, each once", () => {
  fails(/does not list: z/, run([ok(H01), "    ok 1 - z # SKIP why"]));
  const listed = ok(
    LINES.A2?.skip?.[1] ?? "",
    " # SKIP this /bin/sh does not take [ as a function name",
  );
  const r = check(run([ok(L01), ...A2_REST, listed]), "A2");
  assert.equal(r.status, 0, r.stderr);
  fails(/does not list: 6b\.L12/, run([ok(L01), listed, listed]), "A2");
});

test("a # in a test's own name is not a directive", () => {
  const r = check(run([ok(H01), ok("\\#608 layout \\# SKIP in the name")]));
  assert.equal(r.status, 0, r.stderr);
});

// A check that does nothing exits 0, so a path that is not the module's own must still run it.
test("called through a symbolic link it still checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "tap-check-"));
  try {
    const link = join(dir, "tap-check.mts");
    symlinkSync(script, link);
    const r = spawnSync(process.execPath, [link, "1", join(dir, "absent.tap"), "A1", "# fail 0"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /no TAP file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// These lines' tests skip or vanish silently when a pattern or a file is wrong, so each is required by name.
for (const [line, names] of [
  ["A2", ["7j.L01", ...A2_NAMES]],
  ["A4-24.04", ["7g.K01", "7h.K01", "7h.K02", "8.K01", "8.K02", "8.K03", "8.K04"]],
  ["A4-26.04", ["7g.K01", "7h.K01", "7h.K02", "8.K01", "8.K02", "8.K03", "8.K04", "8.H02"]],
  ["A8", ["7h.K01", "8.K02"]],
  ["A8b", ["7h.K01", "8.K02"]],
] as const) {
  test(`${line} fails without a pass of each test it is there to run`, () => {
    const results = names.map((name) => ok(`${name} a test`));
    const all = check(run(results), line);
    assert.equal(all.status, 0, all.stderr);
    for (const [at, name] of names.entries()) {
      const r = check(run(results.toSpliced(at, 1)), line);
      assert.equal(r.status, 1, `${line} passed without ${name}`);
      assert.ok(r.stderr.includes(`no passing test named "${name}"`), r.stderr);
    }
  });
}

test("X5d.10 A2 without X4b6.L02 and A4 without 7h.K02 each fail with the missing name", () => {
  const a2 = ["7j.L01", ...A2_NAMES.filter((name) => name !== "X4b6.L02")];
  fails(/no passing test named "X4b6\.L02"/, run(a2.map((name) => ok(`${name} a test`))), "A2");
  const a4 = ["7g.K01", "7h.K01", "8.K01", "8.K02", "8.K03", "8.K04", "8.H02"];
  for (const line of ["A4-24.04", "A4-26.04"]) {
    fails(/no passing test named "7h\.K02"/, run(a4.map((name) => ok(`${name} a test`))), line);
  }
});

// The operator's launcher lines and the example's line select by name and list no skip.
for (const [line, names] of [
  ["O1", ["6d.P01", "6d.P02", "6d.P03"]],
  ["O2", ["6d.P04", "6d.P05", "6d.P06", "6d.P07"]],
  ["C2", ["9f.L01"]],
] as const) {
  test(`${line} is one run that fails without a pass of each of its tests, and on any skip`, () => {
    const results = names.map((name) => ok(`${name} a test`));
    const all = check(run(results), line);
    assert.equal(all.status, 0, all.stderr);
    for (const [at, name] of names.entries()) {
      const r = check(run(results.toSpliced(at, 1)), line);
      assert.equal(r.status, 1, `${line} passed without ${name}`);
      assert.ok(r.stderr.includes(`no passing test named "${name}"`), r.stderr);
    }
    fails(/does not list: z/, run([...results, ok("z", " # SKIP why")]), line);
    fails(/expected 1 run/, run([...results, "# fail 0"]), line);
  });
}

// The destructive lines select by name, so a wrong pattern or a skip would otherwise pass.
for (const [line, names] of [
  ["D1", ["8.X01"]],
  ["D3", ["8.X02", "8.X03", "8.X04"]],
  ["D4", ["8.X05", "8.X08"]],
  ["D2", ["8.X02", "8.X06", "8.X07"]],
  ["D5", ["8.X06", "8.X07"]],
  ["D6", ["6b.C03", "6b.C04", "6b.E03", "6b.R17"]],
] as const) {
  test(`${line} fails without a pass of each test it is there to run`, () => {
    const results = names.map((name) => ok(`${name} a test`));
    const all = check(run(results), line);
    assert.equal(all.status, 0, all.stderr);
    for (const [at, name] of names.entries()) {
      for (const without of [
        results.toSpliced(at, 1),
        results.with(at, `${results[at]} # SKIP x`),
      ]) {
        const r = check(run(without), line);
        assert.equal(r.status, 1, `${line} passed without ${name}`);
        assert.ok(r.stderr.includes(`no passing test named "${name}"`), r.stderr);
      }
    }
  });
}

test("D2, D5 and D6 are one run each, and no test of them may skip", () => {
  for (const [line, names] of [
    ["D2", ["8.X02", "8.X06", "8.X07"]],
    ["D5", ["8.X06", "8.X07"]],
    ["D6", ["6b.C03", "6b.C04", "6b.E03", "6b.R17"]],
  ] as const) {
    const results = names.map((name) => ok(`${name} a test`));
    fails(/does not list: z/, run([...results, ok("z", " # SKIP why")]), line);
    fails(/expected 1 run/, run([...results, "# fail 0"]), line);
  }
});

test("A8 is one run, and no test of it may skip", () => {
  const results = [ok("7h.K01 a test"), ok("8.K02 a test")];
  const all = check(run(results), "A8");
  assert.equal(all.status, 0, all.stderr);
  fails(/does not list: z/, run([...results, ok("z", " # SKIP why")]), "A8");
  fails(/expected 1 run/, run([...results, "# fail 0"]), "A8");
});
