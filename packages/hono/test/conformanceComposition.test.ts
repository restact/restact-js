// The composition leg of the conformance harness (#614): main.ts --composition --runtime <rt> runs only the cells that
// compose, each expected as the Node run's pinned table has it. These tests drive main.ts under Node against a stand-in
// binary and the real pool on 127.0.0.1:0; they need neither the restactd binary nor Deno or Bun.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { COMPOSITION_ONLY } from "./conformance/expected.ts";
import { parseOutput, warmChain } from "./conformance/harness.ts";

const here = new URL(".", import.meta.url).pathname;
const read = (f: string) => readFileSync(`${here}conformance/${f}`, "utf8");
const PASSES = [
  { file: "pinned-run.txt", only: COMPOSITION_ONLY.core },
  { file: "pinned-run-http-verbs.txt", only: COMPOSITION_ONLY.httpVerbs },
  { file: "pinned-run-accessors.txt", only: COMPOSITION_ONLY.accessors },
];
const FIXTURES = [
  "bytes_sdk.wasm",
  "counter.js",
  "demo.wasm",
  "http_probe.wasm",
  "http_probe_query.wasm",
  "netizen.wasm",
  "obj_probe_wscope_sdk.wasm",
  "word_count.wasm",
];

// A table as the binary prints it for one pass's selection: the pinned lines whose id starts with a selected prefix.
const table = (file: string, only: readonly string[], edit = (l: string) => l) => {
  const lines = parseOutput(read(file))
    .results.filter((r) => only.some((p) => r.id.startsWith(p)))
    .map((r) => edit(`  ${r.outcome} ${r.id} core §x ${r.reason} [1 ms]`));
  const n = (o: string) => lines.filter((l) => l.startsWith(`  ${o} `)).length;
  return `${lines.join("\n")}\n\n${n("PASS")} passed, ${n("FAIL")} failed, ${n("WARN")} warned, ${n("SKIP")} skipped\n`;
};

describe("warmChain", () => {
  // A pool whose workers take `startMs` each, one after the other, under a 2 s wall that ends them all.
  const pool = (startMs: number) => {
    const depths: number[] = [];
    let up = 0;
    const call = async (depth: number) => {
      depths.push(depth);
      const ok = Math.max(0, depth - up) * startMs <= 2000;
      up = ok ? Math.max(up, depth) : 0;
      return ok ? 200 : 504;
    };
    return { call, depths };
  };

  test("a pool that starts fast answers the whole chain at once", async () => {
    const p = pool(140);
    assert.equal(await warmChain(p.call, 8, 10), true);
    assert.deepEqual(p.depths, [8]);
  });

  test("a pool too slow to start eight workers inside one wall is warmed level by level", async () => {
    for (const startMs of [300, 600, 1000]) {
      const p = pool(startMs);
      assert.equal(await warmChain(p.call, 8, 10), true, `${startMs} ms a start`);
      assert.deepEqual(p.depths, [8, 2, 3, 4, 5, 6, 7, 8]);
    }
  });

  test("a pool that never answers is given up after the last try", async () => {
    const p = pool(5000);
    assert.equal(await warmChain(p.call, 8, 10), false);
    assert.equal(p.depths.length, 10);
  });

  test("an answer that is neither 200 nor 504 ends it at once", async () => {
    for (const answers of [[500], [504, 200, 503]]) {
      const depths: number[] = [];
      const left = [...answers];
      const call = async (depth: number) => {
        depths.push(depth);
        return left.shift() ?? 200;
      };
      assert.equal(await warmChain(call, 8, 10), false);
      assert.equal(depths.length, answers.length);
    }
  });

  test("a timeout on the way starts the growth again", async () => {
    const answers = [504, 200, 504, 200, 200, 200];
    const depths: number[] = [];
    const call = async (depth: number) => {
      depths.push(depth);
      return answers.shift() ?? 500;
    };
    assert.equal(await warmChain(call, 4, 6), true);
    assert.deepEqual(depths, [4, 2, 3, 2, 3, 4]);
  });
});

describe("main.ts --composition", () => {
  const temps: string[] = [];
  after(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
  });
  const run = (o: { runtime: string; core?: string; marker?: boolean }) => {
    const d = mkdtempSync(join(tmpdir(), "composition-"));
    temps.push(d);
    mkdirSync(join(d, "fixtures"));
    for (const f of FIXTURES) writeFileSync(join(d, "fixtures", f), "");
    const tables = [
      o.core ?? table(PASSES[0]?.file ?? "", PASSES[0]?.only ?? []),
      table(PASSES[1]?.file ?? "", PASSES[1]?.only ?? []),
      table(PASSES[2]?.file ?? "", PASSES[2]?.only ?? []),
    ];
    for (const [i, t] of tables.entries()) writeFileSync(join(d, `t${i}`), t);
    const bin = join(d, "restact-conformance");
    // Records each run's selection, so a test can see which cells the harness asked for; the pass is told apart as in
    // the other harness tests: --profile is the first, the HTTP prefix the second.
    writeFileSync(
      bin,
      `#!/bin/sh\necho "ONLY=$RESTACT_CONFORMANCE_ONLY ARGS=$*" >> '${join(d, "runs")}'\n` +
        `if [ "$1" = "--profile" ]; then f='${join(d, "t0")}'; elif echo "$RESTACT_CONFORMANCE_ONLY" | grep -q '^OPT/HTTPV-'; then f='${join(d, "t1")}'; else f='${join(d, "t2")}'; fi\n` +
        `cat "$f"; grep -q '^  FAIL ' "$f" && exit 1; exit 0\n`,
    );
    chmodSync(bin, 0o755);
    const r = spawnSync(
      process.execPath,
      [`${here}conformance/main.ts`, "--composition", "--runtime", o.runtime],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          RESTACT_CONFORMANCE_BIN: bin,
          RESTACT_CONFORMANCE_FIXTURES: join(d, "fixtures"),
        },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const runs = existsSync(join(d, "runs")) ? readFileSync(join(d, "runs"), "utf8") : "";
    return { r, runs };
  };

  test("a leg that names deno but runs under Node exits 2 and never starts the binary", () => {
    const { r, runs } = run({ runtime: "deno" });
    assert.equal(r.status, 2, r.stdout.slice(-300) + r.stderr);
    assert.match(r.stderr, /--runtime deno but this process is node/);
    assert.equal(runs, "", "the binary ran on the wrong runtime");
  });

  test("each pass selects only its composition cells", () => {
    const { r, runs } = run({ runtime: "node" });
    assert.equal(r.status, 0, r.stdout.slice(-500) + r.stderr);
    const only = runs
      .split("\n")
      .filter(Boolean)
      .map((l) => /^ONLY=(\S*)/.exec(l)?.[1]);
    assert.deepEqual(only, [
      COMPOSITION_ONLY.core.join(","),
      COMPOSITION_ONLY.httpVerbs.join(","),
      COMPOSITION_ONLY.accessors.join(","),
    ]);
    assert.match(
      r.stdout,
      /warm-up \d+: 200 in \d+ ms at depth 8/,
      "the depth-8 chain was not warmed to 200",
    );
  });

  test("the selected cells are the ones the Node run passes, so the leg checks composition and not setup", () => {
    // Each id is looked up in its own pass: the accessor id is also a core prefix, so a flattened list would hide a
    // pass that selects nothing.
    const own: [number, string][] = [
      [0, "OPT/COMP-05"],
      [1, "OPT/HTTPV-COMPOSE"],
      [2, "OPT/WSCOPE-RUNS-AS-OTHER-COMPOSED"],
    ];
    for (const [i, id] of own) {
      const p = PASSES[i] as (typeof PASSES)[number];
      const selected = parseOutput(read(p.file)).results.filter((x) =>
        p.only.some((o) => x.id.startsWith(o)),
      );
      assert.ok(
        selected.some((x) => x.id === id && x.outcome === "PASS"),
        `${id} is not a selected PASS in ${p.file}`,
      );
    }
  });

  test("a composition cell that comes out FAIL where the Node run passes is a problem naming it", () => {
    const core = table("pinned-run.txt", COMPOSITION_ONLY.core, (l) =>
      l.replace(/PASS (OPT\/COMP-05)/, "FAIL $1"),
    );
    const { r } = run({ runtime: "node", core });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /OPT\/COMP-05 is FAIL/);
  });

  test("a composition cell that is skipped where the Node run passes is a problem", () => {
    const core = table("pinned-run.txt", COMPOSITION_ONLY.core, (l) =>
      l.replace(/PASS (OPT\/COMP-03)/, "SKIP $1"),
    );
    const { r } = run({ runtime: "node", core });
    assert.notEqual(r.status, 0);
    const cells = parseOutput(read("pinned-run.txt")).results.filter((x) =>
      COMPOSITION_ONLY.core.some((o) => x.id.startsWith(o)),
    );
    const passed = cells.filter((x) => x.outcome === "PASS").length;
    const skipped = cells.filter((x) => x.outcome === "SKIP").length;
    assert.match(r.stderr, new RegExp(`${passed - 1} checks passed, expected ${passed} `));
    assert.match(r.stderr, new RegExp(`${skipped + 1} checks skipped, expected ${skipped} `));
  });
});
