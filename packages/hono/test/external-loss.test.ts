// ADR 0042 slice X6g: an executor server that is lost, comes back, or comes back changed, seen through an app of
// createCore and the Hono adapter in the pinned workerd. The server is a process of its own with a canned containment
// proof. At most 6 children at once per server (maxProcesses; the blocked levels of a composition do not count against
// size 4), and no verb loops: a running one waits in an import.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, test } from "node:test";
import {
  FAILED,
  MAY_HAVE_WRITTEN,
  NOTHING_RAN,
  OPERATOR,
  UNAVAILABLE,
  withClause,
} from "../../core/src/texts.ts";
import { SERVER_CHANGED_FIX } from "../../runner/src/external/texts.ts";
import type { Spawned } from "../../runner/src/node/process/spawn.ts";
import { socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { until, within } from "../../runner/test/external-server-helpers.ts";
import { reapAll } from "../../runner/test/process-proof-helpers.ts";
import { defer, type Gate, startGate, withApp } from "./external-helpers.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;
const PROGRAM = join(import.meta.dirname, "../../runner/test/fixtures/external/server-process.ts");

type Report = "contained" | "uncontained";
type Answer = { status: number; body: string; headers: Headers };
type FrontEvent = { kind: string; classification: string; fix?: string };

// A process id can be given to another process, so a process is named by its id and its start time.
const startTime = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
};

// The server program, in a process group of its own.
async function startServer(socketPath: string, report: Report) {
  const env = { ...process.env };
  delete env.RESTACT_PROOF_LIVE;
  delete env.RESTACT_BWRAP;
  delete env.RESTACT_UID;
  const proc: ChildProcess = spawn(process.execPath, [PROGRAM, socketPath, "4", "6", report], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const children = new Map<number, string | undefined>();
  const jobs: number[] = [];
  const listening = defer();
  const closing = defer();
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    stderr += d;
  });
  createInterface({ input: proc.stdout as NodeJS.ReadableStream }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.child !== undefined) children.set(m.child, startTime(m.child));
    if (m.job !== undefined) jobs.push(m.job);
    if (m.listening) listening.resolve();
    if (m.closing) closing.resolve();
  });
  let running = true;
  const exited = new Promise<number | string | null>((resolve) => {
    proc.on("close", (code, signal) => {
      running = false;
      resolve(signal ?? code);
    });
  });
  const alive = (pid: number) => {
    const at = children.get(pid);
    return at !== undefined && startTime(pid) === at;
  };
  const server = {
    proc,
    children,
    jobs,
    closing: closing.promise,
    exited,
    running: () => running,
    alive,
    // Every child it reported is gone, its spares too.
    childrenGone: () =>
      until("the server's children to be gone", () => ![...children.keys()].some(alive), 10_000),
    async end(): Promise<void> {
      if (running) {
        try {
          process.kill(-(proc.pid as number), "SIGKILL");
        } catch {
          // already gone
        }
      }
      await within("the server process to close", exited, 5_000);
      await reapAll(
        [...children.keys()].map(
          (pid) =>
            ({
              // A child can be reaped between the check and the signal, and a throw here would hide the row's result.
              killGroup: () => {
                try {
                  if (alive(pid)) process.kill(-pid, "SIGKILL");
                } catch {
                  // already gone
                }
              },
              exited: until(`child ${pid} to be gone`, () => !alive(pid), 5_000),
            }) as unknown as Spawned,
        ),
      );
    },
  };
  try {
    await within(
      "the server process to listen",
      Promise.race([
        listening.promise,
        exited.then((e) => assert.fail(`the server process ended (${e}): ${stderr}`)),
      ]),
      20_000,
    );
  } catch (e) {
    await server.end();
    throw e;
  }
  return server;
}
type Server = Awaited<ReturnType<typeof startServer>>;

async function startFront(socketPath: string, gatePath: string, uncontained: boolean) {
  const up = defer();
  const done = defer();
  let url = "";
  const session = withApp({ socketPath, gatePath, uncontained }, async (u) => {
    url = u;
    up.resolve();
    await done.promise;
  });
  await Promise.race([up.promise, session]);

  async function send(
    method: string,
    path: string,
    body?: string,
    type = "application/json",
  ): Promise<Answer> {
    const res = await fetch(url + path, {
      method,
      headers: {
        "x-test-user": "alice",
        ...(body === undefined ? {} : { "content-type": type }),
      },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
  const call = (name: string, input = "") =>
    send("POST", `/act/alice:${name}`, input, "application/octet-stream");
  return {
    send,
    call,
    events: async () => JSON.parse((await send("GET", "/__test/events")).body) as FrontEvent[],
    async deploy(name: string, code: string, calls?: string): Promise<void> {
      const query = [
        `verb=${encodeURIComponent(`alice:${name}`)}`,
        "kind=action",
        `produces=${encodeURIComponent("text/plain")}`,
        "wall_ms=30000",
        ...(calls === undefined ? [] : [`calls=${encodeURIComponent(calls)}`]),
      ].join("&");
      const r = await send(
        "POST",
        `/act/modules?${query}`,
        `function invoke(input) { ${code} }`,
        "text/javascript",
      );
      assert.equal(r.status, 201, `deploying ${name}: ${r.body}`);
    },
    // The verbs hang on their owner's object.
    async owner(): Promise<void> {
      const r = await send("PUT", "/act/alice", "{}");
      assert.ok(r.status < 300, `PUT /act/alice: ${r.status} ${r.body}`);
    },
    async stop(): Promise<void> {
      done.resolve();
      await session;
    },
  };
}
type Front = Awaited<ReturnType<typeof startFront>>;

const PARK = "obj.getAt('/park/' + input, 'x'); return input";
const detail = (r: Answer) => JSON.parse(r.body).detail as string;
const LOST = withClause(FAILED, MAY_HAVE_WRITTEN);
const REFUSED = withClause(UNAVAILABLE, NOTHING_RAN);

describe("X6g a lost, a restarted and a changed executor server", { skip: SKIP }, () => {
  const servers: Server[] = [];
  let dir: string;
  let socketPath: string;
  let gate: Gate;
  let front: Front;

  const server = async (path = socketPath, report: Report = "uncontained") => {
    const s = await startServer(path, report);
    servers.push(s);
    return s;
  };
  // The one still running, or a new one: a failed row leaves the next one a server.
  const current = async () => servers.findLast((s) => s.running()) ?? (await server());

  before(
    async () => {
      const parent = socketParent() as { dir: string };
      dir = mkdtempSync(join(parent.dir, "restact-x6g-"));
      chmodSync(dir, 0o700);
      socketPath = join(dir, "x.sock");
      gate = await startGate(dir);
      await server();
      front = await startFront(socketPath, gate.path, true);
      await front.owner();
      await front.deploy("park", PARK);
      await front.deploy("c3", PARK);
      await front.deploy("c2", "return compose('alice:c3', input)", "alice:c3");
      await front.deploy("c1", "return compose('alice:c2', input)", "alice:c2");
    },
    { timeout: 60_000 },
  );
  after(async () => {
    try {
      await front?.stop();
    } finally {
      try {
        for (const s of servers) await s.end();
      } finally {
        await gate?.end();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // A call that is parked in its import, so its verb is running.
  async function parked(name: string, key: string): Promise<{ answer: Promise<Answer> }> {
    const answer = front.call(name, key);
    answer.catch(() => {});
    await within(
      `${name} to be parked`,
      Promise.race([
        gate.waiting(key),
        answer.then((r) => assert.fail(`answered before it parked: ${r.status} ${r.body}`)),
      ]),
      10_000,
    );
    return { answer };
  }
  const lost = (events: FrontEvent[]) => events.filter((e) => e.kind === "executor-lost");

  test("X6g.01 a server killed under a parked call: 500, the verb may have written, and no child left", {
    timeout: 60_000,
  }, async () => {
    const s = await current();
    const mark = (await front.events()).length;
    try {
      const { answer } = await parked("park", "g01");
      assert.ok(s.children.size > 0, "the server reported its children");
      s.proc.kill("SIGKILL");
      const r = await within("the answer", answer, 10_000);
      assert.equal(r.status, 500, r.body);
      assert.equal(detail(r), LOST);
      await s.childrenGone();
      const read = async () => lost((await front.events()).slice(mark));
      let seen = await read();
      for (
        const by = Date.now() + 10_000;
        seen.length === 0 && Date.now() < by;
        seen = await read()
      )
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(
        seen.map((e) => e.classification),
        ["import-served"],
      );
    } finally {
      gate.release("g01");
    }
  });

  test("X6g.02 a server killed under a composition of depth 3: one 500 and three children gone", {
    timeout: 60_000,
  }, async () => {
    const s = await current();
    try {
      const before = s.jobs.length;
      const { answer } = await parked("c1", "g02");
      // The job lines come over a pipe, so one can follow the park.
      await until("three jobs to be reported", () => s.jobs.length >= before + 3);
      const pids = s.jobs.slice(before);
      assert.equal(new Set(pids).size, 3, `one child per level: ${pids}`);
      assert.ok(pids.every(s.alive), "all three are alive");
      s.proc.kill("SIGKILL");
      const r = await within("the answer", answer, 10_000);
      assert.equal(r.status, 500, r.body);
      assert.equal(detail(r), LOST);
      await s.childrenGone();
    } finally {
      gate.release("g02");
    }
  });

  test("X6g.03 (time) with the killed server's socket file in place: 503, nothing ran", {
    timeout: 60_000,
  }, async (t) => {
    const s = await current();
    s.proc.kill("SIGKILL");
    await within("the server to end", s.exited);
    assert.ok(statSync(socketPath).isSocket(), "the socket file is still there");
    const took: number[] = [];
    for (let i = 0; i < 3; i++) {
      const at = performance.now();
      const r = await front.call("park", `g03-${i}`);
      took.push(Math.round(performance.now() - at));
      assert.equal(r.status, 503, r.body);
      assert.equal(detail(r), REFUSED);
      const retry = Number(r.headers.get("retry-after"));
      assert.ok(retry >= 1 && retry <= 5, `Retry-After: ${r.headers.get("retry-after")}`);
      await new Promise((resolve) => setTimeout(resolve, retry * 1_000 + 100));
    }
    t.diagnostic(`X6g.03 tries in ms: ${took}`);
    assert.ok(Math.max(...took) <= 10_000, `a try passed 10 s: ${took}`);
    assert.ok(Math.min(...took) <= 1_000, `no try within 1 s: ${took}`);
  });

  test("X6g.04 a new server on the same path starts, and the same front uses it", {
    timeout: 60_000,
  }, async () => {
    // The row makes its own lost server, so it also runs alone: a dead server's file, one refused call, and the
    // front's backoff waited out.
    for (const s of servers) if (s.running()) await s.end();
    const refused = await front.call("park", "g04-refused");
    assert.equal(refused.status, 503, refused.body);
    await new Promise((resolve) =>
      setTimeout(resolve, Number(refused.headers.get("retry-after")) * 1_000 + 100),
    );
    const kept = (await front.events()).length;
    assert.ok(kept > 0, "the front has an event of the lost server");
    await server();
    gate.release("g04");
    const r = await front.call("park", "g04");
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, "g04");
    // Module state of the Worker: a restarted one would have none of the earlier events.
    assert.ok((await front.events()).length >= kept, "the same Worker");
  });

  test("X6g.05 a server that comes back uncontained gets no job: 503 for the operator", {
    timeout: 60_000,
  }, async () => {
    const path = join(dir, "y.sock");
    const first = await server(path, "contained");
    const own = await startFront(path, gate.path, false);
    try {
      await own.owner();
      await own.deploy("hello", "return 'hello ' + input");
      const ok = await own.call("hello", "there");
      assert.equal(ok.status, 200, ok.body);
      await first.end();
      const second = await server(path, "uncontained");

      const r = await own.call("hello", "there");
      assert.equal(r.status, 503, r.body);
      assert.equal(detail(r), OPERATOR);
      assert.equal(r.headers.get("retry-after"), null);

      // The verb is an action, so the MCP tool is call_action.
      const act = await own.send(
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

      assert.deepEqual(second.jobs, [], "the new server got no job");
      // The job lines come over a pipe; end() waits for its close, so for every line.
      await second.end();
      assert.deepEqual(second.jobs, [], "the new server got no job");
      const changed = (await own.events()).filter((e) => e.classification === "server-changed");
      assert.equal(changed[0]?.kind, "start-failed", JSON.stringify(changed));
      const fix = changed[0]?.fix ?? "";
      assert.match(fix, /^differing fields: [^;]*\bcontainment\.uncontained\b/);
      assert.ok(fix.endsWith(`; ${SERVER_CHANGED_FIX}`), fix);
    } finally {
      try {
        await own.stop();
      } finally {
        for (const s of servers) if (s.proc.spawnargs.includes(path)) await s.end();
      }
    }
  });

  test("X6g.06 SIGTERM under a parked call: it finishes, a new call is 503, exit 0, no socket file", {
    timeout: 60_000,
  }, async () => {
    const s = await current();
    try {
      const { answer } = await parked("park", "g06");
      s.proc.kill("SIGTERM");
      await within("the server to start closing", s.closing);
      const meanwhile = await front.call("park", "g06-late");
      assert.equal(meanwhile.status, 503, meanwhile.body);
      assert.equal(detail(meanwhile), REFUSED);
      assert.ok(s.running(), "the server waits for the parked call");
      gate.release("g06");
      const r = await within("the parked call's answer", answer, 10_000);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.body, "g06");
      assert.equal(await within("the server process to exit", s.exited, 15_000), 0);
      assert.ok(!existsSync(socketPath), "the socket file is gone");
      await s.childrenGone();
    } finally {
      gate.release("g06");
      gate.release("g06-late");
    }
  });
});
