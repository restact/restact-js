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
import { fileURLToPath } from "node:url";
import { createPool } from "../../runner/src/node/index.ts";
import { COMPOSITION_ONLY } from "./conformance/expected.ts";
import { parseOutput } from "./conformance/harness.ts";
import { fillPool, warmChain } from "./conformance/warm.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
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
  // A pool whose workers take `startMs` each, one after the other. A chain of eight has 2 s for the starts it needs, and a
  // timeout ends every worker; a fill has no such limit.
  const model = (startMs: number) => {
    const steps: string[] = [];
    let up = 0;
    const call = async () => {
      const ok = (8 - up) * startMs <= 2000;
      up = ok ? 8 : 0;
      steps.push(ok ? "200" : "504");
      return ok ? 200 : 504;
    };
    const fill = async () => {
      steps.push("fill");
      up = 8;
    };
    return { call, fill, steps };
  };

  test("a pool that starts fast answers the cold chain and is not filled", async () => {
    const m = model(140);
    assert.equal(await warmChain(m.call, m.fill, 4), true);
    assert.deepEqual(m.steps, ["200"]);
  });

  test("a pool too slow for eight starts inside one wall is filled once", async () => {
    for (const startMs of [300, 1000, 3000]) {
      const m = model(startMs);
      assert.equal(await warmChain(m.call, m.fill, 4), true, `${startMs} ms a start`);
      assert.deepEqual(m.steps, ["504", "fill", "200"]);
    }
  });

  // Takes its answers in turn, and records each call and each fill.
  const scripted = (...answers: number[]) => {
    const steps: string[] = [];
    const call = async () => {
      const status = answers.shift() ?? 504;
      steps.push(String(status));
      return status;
    };
    const fill = async () => void steps.push("fill");
    return { call, fill, steps };
  };

  test("a timeout after a fill, which ends the workers again, fills again", async () => {
    const s = scripted(504, 504, 200);
    assert.equal(await warmChain(s.call, s.fill, 4), true);
    assert.deepEqual(s.steps, ["504", "fill", "504", "fill", "200"]);
  });

  test("a chain that times out with its workers ready is given up after the last try", async () => {
    const s = scripted();
    assert.equal(await warmChain(s.call, s.fill, 3), false);
    assert.deepEqual(s.steps, ["504", "fill", "504", "fill", "504"]);
  });

  test("an answer that is neither 200 nor 504 ends it at once", async () => {
    for (const [answers, steps] of [
      [[500], ["500"]],
      [
        [504, 503],
        ["504", "fill", "503"],
      ],
    ] as const) {
      const s = scripted(...answers);
      assert.equal(await warmChain(s.call, s.fill, 4), false);
      assert.deepEqual(s.steps, steps);
    }
  });
});

describe("fillPool", () => {
  test("the default pool has eight ready workers afterwards", async () => {
    const pool = createPool();
    try {
      await fillPool(pool, 8);
      assert.deepEqual({ ...pool.executors }, { live: 8, spare: 8, lost: 0, backingOff: 0 });
    } finally {
      await pool.close();
    }
  });

  test("a pool that refuses the calls rejects with the reason", async () => {
    const pool = createPool();
    await pool.close();
    await assert.rejects(
      fillPool(pool, 8),
      /did not start 8 workers: unavailable: the pool is closed/,
    );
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
        // Above three warm-ups that give up, 46 s each, so that a failure prints its own message.
        timeout: 180_000,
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
