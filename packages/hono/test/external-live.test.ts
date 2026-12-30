// ADR 0042 slice X6i: the app of external.test.ts in workerd, in front of an executor server on a bubblewrap pool, with no
// front opting in to an uncontained server. Every row that starts a server is gated, since each runs the startup proof,
// which grows memory. One server at a time, each closed in a finally.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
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
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FAILED, MAY_HAVE_WRITTEN, OPERATOR, withClause } from "../../core/src/texts.ts";
import { SERVER_CHANGED_FIX } from "../../runner/src/external/texts.ts";
import {
  type CannedServer,
  socketParent,
  startCanned,
} from "../../runner/test/external-e2e-helpers.ts";
import { type Server, startServer } from "../../runner/test/external-process-helpers.ts";
import { until, within } from "../../runner/test/external-server-helpers.ts";
import { guideBlock } from "../../runner/test/guide-blocks.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import {
  bundle,
  client,
  deployAndCall,
  guideKeys,
  guideProject,
  startWorkerd,
  writeConfig,
  writeSources,
} from "./external-guide-helpers.ts";
import {
  depthEight,
  externalApp,
  is,
  jsLoop,
  jsWasmAndWrite,
  neverAnswers,
  shares,
} from "./external-rows.ts";

const SKIP =
  process.platform !== "linux"
    ? "the process executor runs on Linux only"
    : process.env.RESTACT_PROOF_LIVE !== "1"
      ? "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof"
      : process.env.RESTACT_BWRAP !== "1"
        ? "set RESTACT_BWRAP=1 as well"
        : false;

// A fresh directory for a server's socket.
function socketDir(): { path: string; remove(): void } {
  const parent = socketParent();
  assert.ok("dir" in parent, "skip" in parent ? parent.skip : "");
  const dir = mkdtempSync(join(parent.dir, "restact-x6i-"));
  chmodSync(dir, 0o700);
  return { path: join(dir, "x.sock"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

// The helpers' live mode starts the growing proof, so they refuse it without both gates. The socket path is not absolute,
// which a server refuses before its pool: a helper that did not refuse would still start no proof.
test("X6i.05 a live server is refused unless both gate variables are set", async () => {
  const gates = ["RESTACT_PROOF_LIVE", "RESTACT_BWRAP"] as const;
  const saved = gates.map((name) => [name, process.env[name]] as const);
  const refused = /a live server runs the growing proof: set RESTACT_\w+( and RESTACT_\w+)? to 1/;
  try {
    for (const set of [[], [gates[0]], [gates[1]]]) {
      for (const name of gates) delete process.env[name];
      for (const name of set) process.env[name] = "1";
      const canned = { live: "contained", socketPath: "x.sock", size: 1, maxProcesses: 1 } as const;
      await assert.rejects(startCanned(canned), refused);
      await assert.rejects(startServer("x.sock", "live"), refused);
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// The same size as the canned rows: X6f.05 holds 8 children and X6f.06 a share of 7 of 8 places.
describe("X6i.02 the X6f rows on a sandboxed executor server", { skip: SKIP }, () => {
  const h = externalApp<CannedServer>(
    () => startCanned({ live: "contained", size: 8, maxProcesses: 9 }),
    false,
  );
  before(
    async () => {
      await h.before();
      assert.equal(h.server.server.containment.preset, "bubblewrap");
      assert.equal(h.server.server.containment.uncontained, false);
      assert.notEqual(h.server.server.containment.presetVersion, "canned");
    },
    { timeout: 120_000 },
  );
  after(() => h.after(), { timeout: 60_000 });

  const LIMIT = { timeout: 90_000 };
  test("X6i.02 (X6f.01) a JS function, a wasm function and a writing action answer", LIMIT, () =>
    jsWasmAndWrite(h),
  );
  test("X6i.02 (X6f.02) (time) a JS loop answers 504 and its child is gone", LIMIT, async (t) => {
    t.diagnostic(`X6i.02 X6f.02 tries in ms: ${await jsLoop(h)}`);
  });
  test("X6i.02 (X6f.04) an import that never answers ends at the limit", LIMIT, () =>
    neverAnswers(h),
  );
  test("X6i.02 (X6f.05) a verb composed to depth 8 holds 8 connections and 8 children", LIMIT, () =>
    depthEight(h),
  );
  test(
    "X6i.02 (X6f.06) a caller's parked calls hold her share and leave another's to run",
    LIMIT,
    () => shares(h),
  );
});

test("X6i.03 a server that comes back uncontained gets no job: 503 for the operator", {
  skip: SKIP,
  timeout: 150_000,
}, async () => {
  const at = socketDir();
  const start = (live: "contained" | "uncontained") =>
    startCanned({ live, socketPath: at.path, size: 2, maxProcesses: 3 });
  const h = externalApp<CannedServer>(() => start("contained"), false);
  let second: CannedServer | undefined;
  try {
    await h.before();
    await h.deploy("alice", "hello", "return 'hello ' + input");
    const ok = await h.call("alice", "alice:hello", "there");
    assert.equal(ok.status, 200, ok.body);
    assert.ok(h.server.jobs().length > 0, "the record of jobs is wired");
    await h.server.end();
    second = await start("uncontained");
    assert.equal(second.server.containment.uncontained, true);

    const r = await h.call("alice", "alice:hello", "there");
    assert.equal(r.status, 503, r.body);
    assert.equal(JSON.parse(r.body).detail, OPERATOR);
    assert.equal(r.headers.get("retry-after"), null);

    // The verb is an action, so the MCP tool is call_action.
    const act = await h.send(
      "alice",
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "call_action", arguments: { route: "alice:hello", input: {} } },
      }),
    );
    assert.equal(act.status, 200, act.body);
    assert.ok(act.body.includes(OPERATOR), act.body);
    assert.equal(JSON.parse(act.body).result?.isError, true, act.body);
    assert.deepEqual(second.jobs(), [], "the new server got no job");

    const events = JSON.parse((await h.send("alice", "GET", "/__test/events")).body) as {
      kind: string;
      classification: string;
      fix?: string;
    }[];
    const changed = events.filter((e) => e.classification === "server-changed");
    assert.equal(changed[0]?.kind, "start-failed", JSON.stringify(events));
    const fix = changed[0]?.fix ?? "";
    assert.match(fix, /^differing fields: [^;]*\bcontainment\.uncontained\b/);
    assert.ok(fix.endsWith(`; ${SERVER_CHANGED_FIX}`), fix);
  } finally {
    try {
      try {
        await second?.end();
      } finally {
        await h.after();
      }
    } finally {
      at.remove();
    }
  }
});

// A process id can be given to another process, so a process is named by its id and its start time.
function procStat(pid: number): { parent: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { parent: Number(fields[1]), start: fields[19] as string };
  } catch {
    return undefined;
  }
}

// Every process below the given one, with its start time: the sandbox's own processes too, which the server never names.
function below(root: number): Map<number, string> {
  const all = readdirSync("/proc")
    .filter((n) => /^[1-9][0-9]*$/.test(n))
    .map((n) => [Number(n), procStat(Number(n))] as const);
  const found = new Map<number, string>();
  const walk = (parent: number): void => {
    for (const [pid, stat] of all) {
      if (stat?.parent !== parent) continue;
      found.set(pid, stat.start);
      walk(pid);
    }
  };
  walk(root);
  return found;
}

// The one row whose verb loops when its server is killed. The loop is in wasm (the probe, input byte 1): the wasm runner
// reads no clock, and the call's deadline of 2 s is held by the server, so after the kill the deadline ends nothing. What
// bounds the loop then: --die-with-parent ends the sandbox's processes with the server. The row allows 5 s for that, by
// the id and start time of each process it saw below the server; with no sandbox the child would outlive those 5 s. It
// kills what is left in its finally, and the child's CPU limit of 300 s is the last bound. It never runs ungated.
test("X6i.04 a server killed under a looping verb: 500, and the sandbox's processes are gone", {
  skip: SKIP,
  timeout: 150_000,
}, async () => {
  const at = socketDir();
  let server: Server | undefined;
  let sandbox = new Map<number, string>();
  const left = () => [...sandbox].filter(([pid, start]) => procStat(pid)?.start === start);
  const h = externalApp(async () => {
    const s = await startServer(at.path, "live");
    server = s;
    return { socketPath: at.path, end: () => s.end() };
  }, false);
  try {
    await h.before();
    const s = server as Server;
    await h.deploy("alice", "loop", fixture("probe"), { wall: 2_000 });
    // The first call builds the component, so that the next job is the loop's own run. Byte 0 returns at once.
    is(await h.call("alice", "alice:loop", "\0warm"), 200, "warm");
    const before = s.jobs.length;
    let settled = false;
    const answer = h.call("alice", "alice:loop", "\x01").finally(() => {
      settled = true;
    });
    answer.catch(() => {});
    // The job lines come over a pipe.
    await until("the job to be reported", () => s.jobs.length > before);
    // At once, so that the finally has the processes if a later assertion fails.
    sandbox = below(s.proc.pid as number);
    const child = s.jobs[before] as number;
    // Time for the child to reach the loop, well inside the deadline.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false, "the verb still loops");
    assert.equal(s.jobs.length, before + 1, "the loop is the one job since the warm call");
    assert.ok(sandbox.has(child), "the looping child is below the server");
    assert.ok(below(child).size > 0, "the sandbox has processes of its own");

    s.proc.kill("SIGKILL");
    const r = await within("the answer", answer, 10_000);
    assert.equal(r.status, 500, r.body);
    assert.equal(JSON.parse(r.body).detail, withClause(FAILED, MAY_HAVE_WRITTEN));
    await until("the sandbox's processes to be gone", () => left().length === 0, 5_000);
  } finally {
    for (const [pid] of left()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone between the reading and the signal
      }
    }
    try {
      await h.after();
      await server?.end();
    } finally {
      at.remove();
    }
  }
});

// ADR 0042 X7: the guide end to end. The packed server is its executor.ts, run as it tells an operator to run it: from
// an install, with ws beside it and an empty environment. In front of it is the guide's bundle in workerd. Packing skips
// the prepack script, which would write dist/ while other suites read it, so dist/ must be built already. The limit
// module ends the server after 175 s, a lost test run included.
const SERVER_LIMIT = "setTimeout(() => process.exit(124), 175_000).unref();\n";

test("X7d.08 the guide runs end to end: its packed executor.ts, sandboxed, behind its Worker", {
  skip: SKIP,
  timeout: 180_000,
}, async () => {
  const runner = join(import.meta.dirname, "../../runner");
  // Every wait below is bounded, and together they stay under the row's limit, so that the cleanup still runs: pack 20 s,
  // install 20, bundle 15, address 45, workerd 10, requests 30, exit 15 and the cleanups 15.
  let root: string | undefined;
  let at: ReturnType<typeof socketDir> | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "restact-x7b-"));
    at = socketDir();
    const out = join(root, "out");
    const proj = join(root, "proj");
    mkdirSync(out);
    mkdirSync(proj);
    execFileSync("pnpm", ["pack", "--config.ignore-scripts=true", "--pack-destination", out], {
      cwd: runner,
      stdio: "pipe",
      timeout: 20_000,
    });
    const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz")) ?? "missing.tgz");
    writeFileSync(join(proj, "package.json"), '{"name":"smoke","private":true,"type":"module"}');
    execFileSync(
      "npm",
      ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(root, "npm-cache"), tgz],
      { cwd: proj, stdio: "pipe", timeout: 20_000 },
    );
    cpSync(realpathSync(join(runner, "node_modules/ws")), join(proj, "node_modules/ws"), {
      recursive: true,
    });
    writeFileSync(join(proj, "executor.ts"), guideBlock("ts", "// executor.ts"));
    writeFileSync(join(proj, "limit.mjs"), SERVER_LIMIT);
    const front = join(root, "front");
    mkdirSync(front);
    guideProject(front);
    writeSources(front);
    const bundled = bundle(front);
    assert.equal(bundled.status, 0, bundled.out);
    writeConfig(front, at.path);

    const proc = spawn(
      "/usr/bin/env",
      ["-i", process.execPath, "--import", "./limit.mjs", "executor.ts", at.path],
      { cwd: proj, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    proc.stdout.on("data", (d) => {
      stdout += d;
    });
    let stderr = "";
    proc.stderr.on("data", (d) => {
      stderr += d;
    });
    const exited = new Promise<number | string | null>((resolve) => {
      proc.on("close", (code, signal) => resolve(signal ?? code));
    });
    // The sandbox's processes are noted while the server lives: after its end they are no longer below it.
    const sandbox = new Map<number, string>();
    const note = () => {
      if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
      for (const [pid, start] of below(proc.pid)) sandbox.set(pid, start);
    };
    const left = () => [...sandbox].filter(([pid, start]) => procStat(pid)?.start === start);
    let workerd: Awaited<ReturnType<typeof startWorkerd>> | undefined;
    try {
      // executor.ts prints the address and then the containment report, over several lines.
      await within(
        "the server's address",
        Promise.race([
          until("the containment report", () => /uncontained: \w+/.test(stdout), 45_000),
          exited.then((end) => assert.fail(`the server ended with ${end}: ${stderr}`)),
        ]),
        45_000,
      );
      assert.ok(stdout.startsWith(`${at.path} {`), stdout);
      assert.match(stdout, /preset: 'bubblewrap'/);
      assert.match(stdout, /uncontained: false/);
      assert.ok(existsSync(at.path), "the socket file");

      const keys = guideKeys();
      workerd = await startWorkerd(front, keys, 10_000);
      await deployAndCall(client(workerd.url, keys.RESTACT_TOKEN_KEY, AbortSignal.timeout(30_000)));
      note();
      proc.kill("SIGTERM");
      assert.equal(await within("the server's exit", exited, 15_000), 0, stderr);
      assert.ok(!existsSync(at.path), "the socket file is left");
    } finally {
      note();
      proc.kill("SIGKILL");
      try {
        await workerd?.end();
        await within("the killed server's end", exited, 5_000);
        await until("the sandbox's processes to be gone", () => left().length === 0, 5_000);
      } finally {
        for (const [pid] of left()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // gone between the reading and the signal
          }
        }
      }
    }
  } finally {
    try {
      at?.remove();
    } finally {
      if (root !== undefined) rmSync(root, { recursive: true, force: true });
    }
  }
});
