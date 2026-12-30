// The process pool over HTTP with a second tenant (ADR 0024 slice 9, task 5), shared by the Hono and Express mounts.
// 9d.01 to 9d.04: real children and no wrapper, with the startup proof canned (test code only).
// The canned rows' bounds: one pool at a time at 896 MiB per child, at most 4 children at once. A verb echoes, writes one field, or
// loops until the test kills its child (at most its 20 s wall). Every request and every wait has a timeout.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { after, describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPool, type Pool } from "../../runner/src/node/index.ts";
import { createProcessPool, type ProcessPool } from "../../runner/src/node/process/index.ts";
import { NOT_CONTAINED } from "../../runner/src/process/report.ts";
import { buildBigComponent } from "../../runner/test/bench/big-component.ts";
import {
  type Config,
  cannedDeps,
  cannedProof,
  MIN_MEMORY,
  newRec,
  type Rec,
  startWith,
  until,
} from "../../runner/test/process-contract-helpers.ts";
import { buildGrowComponent } from "../../runner/test/process-grow-component.ts";
import { reapAll } from "../../runner/test/process-proof-helpers.ts";
import type { Core, PrincipalProvider } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { ensureAnchor } from "./helpers.ts";
import { fixture } from "./wasm.helpers.ts";

const BASE = "/restact";
const SENTINEL = "sentinel-9d04";
const SKIP = process.platform === "linux" ? false : "the process executor runs on Linux only";

export type PoolMount = {
  name: string;
  serve(core: Core): Promise<{ origin: string; close(): Promise<void> }>;
};

type User = "alice" | "bob";
type Answer = { status: number; headers: Headers; body: string };

// The whole document, so a member nobody expects (a pid, a path, a report) fails the comparison.
const CHILD_ENDED = {
  type: "about:blank",
  title: "Internal error",
  status: 500,
  restact_code: "internal",
  detail:
    "the verb runner failed during the call; the verb may have written, so check state before retrying",
};
const NOT_RUN = {
  type: "about:blank",
  title: "Service unavailable",
  status: 503,
  restact_code: "unavailable",
  detail: "the verb runner is unavailable; nothing ran, so the request can be retried",
};

// A call of alice:note refused before its verb ran.
const NOT_RUN_NOTE = { ...NOT_RUN, restact_verb: ":note" };

// What a test does to real children. Each count is asserted, so a renamed seam fails loudly.
type Tap = {
  failStarts: boolean; // kill every child started now before it says hello
  failed: number;
  victim?: () => boolean; // kills the child that runs the job marked CRASH
  victimImported: boolean; // that job has made an import call
  held: (() => void)[]; // jobs marked HOLD: on a child, not yet given to it
};
const CRASH = "/*9d-crash*/";
const HOLD = "/*9d-hold*/";

const killVictim = (tap: Tap) => tap.victim?.();

function tappedDeps(rec: Rec, tap: Tap) {
  const canned = cannedDeps(rec);
  const real = canned.createProcessFactory as NonNullable<typeof canned.createProcessFactory>;
  return {
    ...canned,
    // A preset in the proof makes the report hold what a bubblewrap host's would.
    prove: async () => ({
      ...cannedProof(),
      preset: { name: "bubblewrap" as const, version: SENTINEL },
    }),
    createProcessFactory: (input: Parameters<typeof real>[0]) => {
      const factory = real(input);
      return {
        ...factory,
        start(slot: number) {
          const before = rec.spawned.length;
          const executor = factory.start(slot);
          const child = rec.spawned[before];
          assert.ok(child, "start spawned a child that the tap saw");
          if (tap.failStarts) {
            tap.failed += 1;
            child.killGroup();
          }
          let crashes = false;
          let tapped = false;
          return {
            ...executor,
            send(job: Parameters<typeof executor.send>[0]) {
              if (job.kind === "run" && job.source.includes(CRASH)) {
                crashes = true;
                tap.victim = () => child.killGroup();
              }
              if (job.kind === "run" && job.source.includes(HOLD)) {
                tap.held.push(() => executor.send(job));
              } else executor.send(job);
            },
            onMessage(cb: Parameters<typeof executor.onMessage>[0]) {
              executor.onMessage(cb);
              if (tapped) return;
              tapped = true;
              executor.onMessage((m: unknown) => {
                if (crashes && (m as { t?: string }).t === "bridge") tap.victimImported = true;
              });
            },
          };
        },
      };
    },
  };
}

const provider: PrincipalProvider = {
  configured: true,
  identityFields: ["authorization"],
  challenge: "Bearer",
  authenticate: (req: Request) => {
    const sub = /^Bearer (alice|bob)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (sub === undefined) return Promise.resolve({ refuse: "unauthorized" as const });
    return Promise.resolve({
      principal: { sub, roles: [], groups: [], scopes: [], claims: new Map() },
    });
  },
};

// Which answers and statuses a client saw, for the search for what a caller must never read.
type Seen = { received: string[]; statuses: Set<number> };

// The repository root holds the package's path and every other path of this checkout.
const ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

function holdsNone(received: readonly string[], secrets: readonly string[]): void {
  const text = received.join("\n");
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `an answer holds ${JSON.stringify(secret)}`);
  }
}

function client(origin: string, seen: Seen, timeoutMs = 30_000) {
  async function send(
    user: User,
    method: string,
    path: string,
    body?: string | Uint8Array,
    type = "application/json",
    extra: Record<string, string> = {},
  ): Promise<Answer> {
    const res = await fetch(origin + BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${user}`,
        accept: "application/json, text/event-stream",
        ...(body === undefined ? {} : { "content-type": type }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: body as BodyInit }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    seen.received.push(JSON.stringify([...res.headers]), text);
    seen.statuses.add(res.status);
    return { status: res.status, headers: res.headers, body: text };
  }
  const call = (user: User, route: string, input: string) =>
    send(user, "POST", `/act/${route}`, input, "application/octet-stream");

  const mcp = (user: User, method: string, params: unknown, headers?: Record<string, string>) =>
    send(
      user,
      "POST",
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      "application/json",
      headers,
    );
  // Both ways a client opens /mcp: the older handshake and the discovery of revision 2026-07-28. Each must answer with
  // a result, so what is searched for leaks is the server's own answer and not a refusal.
  const greet = async (user: User) => {
    const clientInfo = { name: "t", version: "0" };
    const older = await mcp(user, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo,
    });
    const revision = "2026-07-28";
    const newer = await mcp(
      user,
      "server/discover",
      {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": revision,
          "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
      { "mcp-protocol-version": revision, "mcp-method": "server/discover" },
    );
    for (const r of [older, newer]) {
      assert.equal(r.status, 200, r.body);
      assert.ok((JSON.parse(r.body) as { result?: unknown }).result, r.body);
    }
  };
  const toolCall = (user: User, route: string, input: string) =>
    mcp(user, "tools/call", { name: "call_action", arguments: { route, input: { v: input } } });

  const field = async (user: User, name: string): Promise<unknown> => {
    const r = await send(user, "GET", `/act/${user}`);
    assert.equal(r.status, 200, r.body);
    return (JSON.parse(r.body) as Record<string, unknown>)[name];
  };

  return { send, call, mcp, greet, toolCall, field };
}
type Client = ReturnType<typeof client>;

// Each user's verbs hang on that user's own object.
function anchor(c: Client, user: User, name: string): Promise<void> {
  return ensureAnchor(
    (path, init) =>
      c
        .send(user, init?.method ?? "GET", path, init?.body as string | undefined)
        .then((r) => new Response(r.body, { status: r.status })),
    `${user}:${name}`,
  );
}

async function deployScript(
  c: Client,
  user: User,
  name: string,
  code: string,
  query: string,
  ready?: () => Promise<void>,
): Promise<void> {
  await anchor(c, user, name);
  await ready?.();
  const r = await c.send(
    user,
    "POST",
    `/act/modules?verb=${user}:${name}&kind=action&produces=text%2Fplain${query}`,
    `function invoke(input) { ${code} }`,
    "text/javascript",
  );
  assert.equal(r.status, 201, r.body);
}

function isProblem(r: Answer, want: { status: number; [member: string]: unknown }): void {
  assert.equal(r.status, want.status, r.body);
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json(;|$)/);
  assert.deepEqual(JSON.parse(r.body), want);
}

// A tools/call carries the problem document as a tool error.
function isToolProblem(r: Answer, want: unknown): void {
  assert.equal(r.status, 200, r.body);
  const out = JSON.parse(r.body) as {
    result?: { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
  };
  assert.equal(out.result?.isError, true, r.body);
  assert.deepEqual(JSON.parse(out.result?.content[0]?.text ?? "null"), want);
}

export function processPoolSuite(mount: PoolMount): void {
  describe(`the process pool over HTTP (${mount.name})`, { skip: SKIP }, () => {
    // Every header and body any test of this mount received, for 9d.04.
    const received: string[] = [];
    const statuses = new Set<number>();
    after(() => {
      received.length = 0;
    });

    async function serve(t: TestContext, options: Config = {}) {
      const rec = newRec();
      const tap: Tap = { failStarts: false, failed: 0, victimImported: false, held: [] };
      const events: string[] = [];
      const pool = await startWith(
        {
          uncontained: true,
          memoryLimitBytes: MIN_MEMORY,
          maxProcesses: 4,
          onEvent: (e: { kind: string }) => events.push(e.kind),
          ...options,
        },
        tappedDeps(rec, tap),
      );
      const m = memoryStore();
      const core = createCore({
        basePath: BASE,
        runner: pool,
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: provider,
        mcp: true,
      });
      const served = await mount.serve(core);
      t.after(async () => {
        for (const release of tap.held.splice(0)) release();
        await reapAll(rec.spawned);
        await pool.close();
        await served.close();
      });

      const c = client(served.origin, { received, statuses });

      const spare = () =>
        until(() => pool.executors.spare >= 1, 15_000).then((up) =>
          assert.ok(up, "no child came up"),
        );

      const deploy = (user: User, name: string, code: string) =>
        deployScript(c, user, name, code, "&wall_ms=20000", spare);

      return { pool, rec, tap, events, ...c, deploy, spare };
    }

    test("9d.01 a child that ends inside alice's action is her 500, and bob's call is served", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t);
      await s.deploy("alice", "crash", `${CRASH} obj.set('written', input); while (true) {}`);
      await s.deploy("bob", "echo", `${HOLD} return 'bob ' + input`);

      for (const [n, over] of (["http", "mcp"] as const).entries()) {
        s.tap.victim = undefined;
        s.tap.victimImported = false;
        let aliceDone = false;
        const alice = (over === "http" ? s.call : s.toolCall)("alice", "alice:crash", over).finally(
          () => {
            aliceDone = true;
          },
        );
        // Its import shows that the verb's code is running.
        const early = alice.then((r) => `${r.status} ${r.body}`);
        const imported = await until(() => s.tap.victimImported, 15_000);
        assert.ok(imported, imported ? "" : `alice's verb made no import: ${await early}`);
        let bobDone = false;
        const bob = s.call("bob", "bob:echo", over).finally(() => {
          bobDone = true;
        });
        assert.ok(await until(() => s.tap.held.length === 1, 15_000), "bob's job is on no child");
        assert.equal(aliceDone, false, "both calls are in flight");
        // Read through the object: the assignment above would narrow the member to undefined.
        assert.equal(killVictim(s.tap), true, "alice's child was killed");

        const a = await alice;
        if (over === "http") {
          isProblem(a, { ...CHILD_ENDED, restact_verb: ":crash" });
          assert.equal(a.headers.get("retry-after"), null, "a write is not offered for a retry");
        } else isToolProblem(a, { ...CHILD_ENDED, restact_verb: ":crash" });
        assert.equal(bobDone, false, "bob's call outlived alice's child");
        s.tap.held.shift()?.();
        const b = await bob;
        assert.equal(b.status, 200, b.body);
        assert.equal(b.body, `bob ${over}`, `round ${n}`);
      }
    });

    test("9d.02 during a failed-start backoff a call is a 503 that says when to retry", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t, { size: 1 });
      await s.deploy("alice", "note", "obj.set('ran', input); return input");
      await s.spare();
      s.tap.failStarts = true;
      // Takes the spare; its replacement is the first failed start.
      const first = await s.call("alice", "alice:note", "before");
      assert.equal(first.status, 200, first.body);
      const seen = (kind: string) => s.events.filter((k) => k === kind).length;
      assert.ok(await until(() => seen("backoff-entered") === 1, 15_000), "no backoff");
      assert.ok(await until(() => seen("backoff-left") === 1, 15_000), "the backoff did not end");

      // Each of these calls fails its own start, and each backoff is twice the last. The 4 s one leaves a loaded machine
      // time for the refused calls below.
      for (const [ended, seconds] of [
        [2, "2"],
        [3, "4"],
      ] as const) {
        const started = await s.call("alice", "alice:note", "during");
        isProblem(started, NOT_RUN_NOTE);
        assert.equal(started.headers.get("retry-after"), seconds);
        if (ended === 2) {
          assert.ok(await until(() => seen("backoff-left") === ended, 15_000), "still in backoff");
        }
      }
      const failed = s.tap.failed;
      assert.ok(failed >= 3, `failed starts: ${failed}`);

      const refused = await s.call("alice", "alice:note", "during");
      isProblem(refused, NOT_RUN_NOTE);
      assert.match(refused.headers.get("retry-after") ?? "", /^[1-4]$/);
      isToolProblem(await s.toolCall("alice", "alice:note", "during"), NOT_RUN_NOTE);
      assert.equal(s.tap.failed, failed, "a call refused for the backoff starts nothing");
      assert.equal(await s.field("alice", "ran"), "before");
    });

    test("9d.03 with every place taken at maxQueue 0, and after close(), a call is a 503", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t, { size: 1, maxProcesses: 1, maxQueue: 0 });
      await s.deploy("alice", "note", "obj.set('ran', input); return input");
      await s.deploy("bob", "echo", `${HOLD} return input`);
      await s.spare();
      const bob = s.call("bob", "bob:echo", "held");
      assert.ok(await until(() => s.tap.held.length === 1, 15_000), "bob's job is on no child");

      const full = await s.call("alice", "alice:note", "full");
      isProblem(full, NOT_RUN_NOTE);
      assert.equal(full.headers.get("retry-after"), "1");
      isToolProblem(await s.toolCall("alice", "alice:note", "full"), NOT_RUN_NOTE);
      s.tap.held.shift()?.();
      assert.equal((await bob).status, 200);

      // The same call runs once a place is free, so it was the full pool that refused it.
      await s.spare();
      const free = await s.call("alice", "alice:note", "free");
      assert.equal(free.status, 200, free.body);

      await s.pool.close();
      const closed = await s.call("alice", "alice:note", "closed");
      isProblem(closed, NOT_RUN_NOTE);
      assert.equal(closed.headers.get("retry-after"), "1");
      isToolProblem(await s.toolCall("alice", "alice:note", "closed"), NOT_RUN_NOTE);
      assert.equal(await s.field("alice", "ran"), "free");
    });

    test("9d.04 no header or body holds the containment report or a host path", {
      timeout: 90_000,
    }, async (t) => {
      const s = await serve(t);
      const report = s.pool.containment;
      assert.equal(report.presetVersion, SENTINEL, "the canned preset reached the report");
      assert.equal(report.preset, "bubblewrap");
      const lines = report.notContained;
      assert.ok(NOT_CONTAINED.bubblewrap.every((l) => lines.includes(l)));

      await s.deploy("alice", "echo", "return input");
      assert.equal((await s.call("alice", "alice:echo", "x")).status, 200);
      const bad = await s.send(
        "alice",
        "POST",
        "/act/modules?verb=alice:bad&kind=action",
        "function invoke( {",
        "text/javascript",
      );
      assert.equal(bad.status, 422, bad.body);
      for (const path of ["/.well-known/restact", "/act/alice"]) {
        const r = await s.send("alice", "GET", path);
        assert.equal(r.status, 200, `${path}: ${r.body}`);
      }
      // The core serves no /openapi.json; whatever it answers there is searched with the rest.
      await s.send("alice", "GET", "/openapi.json");
      await s.greet("alice");
      assert.equal((await s.mcp("alice", "tools/list", {})).status, 200);
      await s.send("alice", "GET", "/mcp");
      // The rows above ran first in this mount, so their error answers are in the search.
      assert.ok(statuses.has(500) && statuses.has(503), "run 9d.01 to 9d.04 together");

      holdsNone(received, [SENTINEL, ...lines, ROOT, process.execPath]);
    });
  });
}

// 9d.L01 to 9d.L08: createProcessPool as an application calls it, so the bubblewrap preset and the real startup proof.
// Only CI runs them. Bounds: one pool per file at 896 MiB per child and every other option at its default, so at most
// 9 children at once; one createPool beside it for the comparisons (2 threads at rest, at most 9). A loop ends at its
// wall_ms (8 s), a busy wait after 8 s, a script's heap at the runner's 24 MiB, a component's memory at 96 MiB even
// with no cap. No wall_ms is over 30 s, every request ends after 60 s and every other wait has its own bound.
const LIVE_SKIP =
  SKIP ||
  (process.env.RESTACT_PROOF_LIVE === "1" && process.env.RESTACT_BWRAP === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1 and RESTACT_BWRAP=1: a live row runs the growing proof under bubblewrap");

type Run = { source: string; tenant: string | undefined; done: boolean };

// A core over a runner, with what reached the runner: the server's side of "this call is under way".
async function host(
  mount: PoolMount,
  pool: ProcessPool | Pool,
  seen: Seen,
  open: { close(): Promise<void> }[],
) {
  const runs: Run[] = [];
  const compiles: string[] = [];
  const wasm = pool.wasmVerbs;
  const runner = {
    ...pool,
    invoke(...args: Parameters<typeof pool.invoke>) {
      const [source, , options] = args;
      const run: Run = { source: String(source), tenant: options?.tree?.tenant, done: false };
      runs.push(run);
      return pool.invoke(...args).finally(() => {
        run.done = true;
      });
    },
    wasmVerbs: {
      ...wasm,
      compile(...args: Parameters<typeof wasm.compile>) {
        compiles.push("started");
        return wasm.compile(...args);
      },
    },
  };
  const m = memoryStore();
  const core = createCore({
    basePath: BASE,
    runner: runner as unknown as ProcessPool,
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: provider,
    mcp: true,
    // The default body cap is 1 MiB, under the component of 9d.L06.
    maxObjectBytes: 4 * 1024 * 1024,
    // That component imports identity, which a host without this option refuses at deploy.
    identity: { pairwiseKey: new Uint8Array(32).fill(1) },
  });
  const served = await mount.serve(core);
  // Before the first deploy, so a setup that fails leaves no server listening.
  open.push(served);
  const c = client(served.origin, seen, 60_000);
  // A marked verb composes this one first, so its end shows that the caller's own code is running.
  await deployScript(c, "alice", "mark", "return 'marked'", "&wall_ms=30000");

  const deploy = (user: User, name: string, code: string, query = "&wall_ms=30000") =>
    deployScript(c, user, name, code, query);

  async function deployComponent(user: User, name: string, bytes: Uint8Array, query: string) {
    await anchor(c, user, name);
    return c.send(
      user,
      "POST",
      `/act/modules?verb=${user}:${name}&kind=action&produces=text%2Fplain${query}`,
      bytes,
      "application/wasm",
    );
  }

  // A marked verb's composed call, made since `from`, has ended.
  const running = async (from: number): Promise<void> => {
    const marked = `function invoke(input) { ${MARK_DONE} }`;
    const up = () => runs.slice(from).some((r) => r.source === marked && r.done);
    assert.ok(await until(up, 20_000), "the verb did not start to run");
  };

  return { ...c, pool, runs, compiles, deploy, deployComponent, running };
}

const MARK = "compose('alice:mark', '');";
const MARK_DONE = "return 'marked'";
const BUSY = (ms: number) => `for (const end = Date.now() + ${ms}; Date.now() < end; ) {}`;
// Paced, so the filling itself lasts for seconds: the runner's heap cap ends it long before the last round.
const SLOW_HEAP_BOMB = `const a = []; for (let i = 0; i < 2000; i++) { a.push(new Array(100000).fill(i)); ${BUSY(250)} }`;

// An answer as the two pools must both give it.
const shape = (r: Answer) => {
  const code =
    r.status < 400 ? r.body : (JSON.parse(r.body) as { restact_code: string }).restact_code;
  return { status: r.status, code };
};

const tracked = <T>(p: Promise<T>) => {
  const t = { done: false, answer: p };
  void p.then(
    () => {
      t.done = true;
    },
    () => {
      t.done = true;
    },
  );
  return t;
};

// Every process below this one, by /proc: a sandbox's processes are its children and grandchildren.
function descendants(): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(name)]);
    } catch {
      // Ended between the listing and the read.
    }
  }
  const out = [...(children.get(process.pid) ?? [])];
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i] as number) ?? []));
  return out;
}

// "transport" is what an adapter adds over another: L01, L02, L04 and L08.
export function processPoolLiveSuite(mount: PoolMount, rows: "all" | "transport"): void {
  describe(`the process pool over HTTP, live (${mount.name})`, () => {
    const seen: Seen = { received: [], statuses: new Set() };
    let pool: ProcessPool | undefined;
    let threads: Pool | undefined;
    const open: { close(): Promise<void> }[] = [];
    let contained: ReturnType<typeof host> | undefined;
    let compared: ReturnType<typeof host> | undefined;

    let big: Awaited<ReturnType<typeof buildBigComponent>> | undefined;

    // Made by the first row that runs, so a skipped suite starts nothing.
    async function live() {
      contained ??= (async () => {
        // Built before the pool starts: the build holds this thread for seconds, which on a loaded machine is long
        // enough to time out a starting child or to leave a closed keep-alive socket unseen.
        if (rows === "all") big = await buildBigComponent();
        pool = await createProcessPool({ memoryLimitBytes: MIN_MEMORY });
        return host(mount, pool, seen, open);
      })();
      const s = await contained;
      // Every row fails on a runner that contains nothing.
      assert.equal(pool?.containment.preset, "bubblewrap");
      return s;
    }
    async function inThreads() {
      compared ??= (async () => {
        threads = createPool();
        return host(mount, threads, { received: [], statuses: new Set() }, open);
      })();
      return compared;
    }

    after(
      async () => {
        // One close that rejects must not leave a server or a pool open, or the run does not end.
        const failed: unknown[] = [];
        for (const c of [pool, threads, ...open]) await c?.close().catch((e) => failed.push(e));
        if (failed.length > 0) throw new AggregateError(failed, "a close failed");
      },
      { timeout: 90_000 },
    );

    const row = (
      id: string,
      name: string,
      fn: (t: TestContext) => Promise<void>,
      transport = false,
    ) => {
      if (rows === "all" || transport) {
        test(`${id} ${name}`, { skip: LIVE_SKIP, timeout: 180_000 }, fn);
      }
    };

    row(
      "9d.L01",
      "the pool is contained and alice's script and component answer",
      async () => {
        const s = await live();
        const report = (s.pool as ProcessPool).containment;
        assert.equal(report.preset, "bubblewrap");
        assert.equal(report.reach, "test");
        assert.equal(report.uncontained, false);
        await s.deploy("alice", "echo", "return input");
        const script = await s.call("alice", "alice:echo", "x");
        assert.deepEqual(shape(script), { status: 200, code: "x" });
        const made = await s.deployComponent(
          "alice",
          "same",
          fixture("identity"),
          "&wall_ms=30000",
        );
        assert.equal(made.status, 201, made.body);
        const component = await s.call("alice", "alice:same", "");
        assert.equal(component.status, 200, component.body);
      },
      true,
    );

    row(
      "9d.L02",
      "alice's loop ends as on createPool, and bob is served while it runs",
      async () => {
        const s = await live();
        const other = await inThreads();
        for (const h of [s, other]) {
          await h.deploy(
            "alice",
            "loop",
            `${MARK} while (true) {}`,
            `&wall_ms=8000&${calls("alice:mark")}`,
          );
        }
        await s.deploy("alice", "after", "return input");
        await s.deploy("bob", "echo", "return input");

        const from = s.runs.length;
        const alice = tracked(s.call("alice", "alice:loop", ""));
        await s.running(from);
        const sent = performance.now();
        const bob = await s.call("bob", "bob:echo", "b");
        const ms = performance.now() - sent;
        assert.deepEqual(shape(bob), { status: 200, code: "b" });
        assert.ok(ms < 5_000, `bob waited ${Math.round(ms)} ms`);
        assert.equal(alice.done, false, "bob was answered during the loop");

        const looped = await alice.answer;
        assert.ok(looped.status >= 500, looped.body);
        assert.deepEqual(shape(looped), shape(await other.call("alice", "alice:loop", "")));
        assert.deepEqual(shape(await s.call("alice", "alice:after", "a")), {
          status: 200,
          code: "a",
        });
      },
      true,
    );

    row("9d.L03", "eight calls of alice do not make bob wait behind them", async () => {
      const s = await live();
      // Four frames and four plain calls: the eight that admission allows one caller.
      await s.deploy("alice", "deep4", `/*L03*/ /*leaf*/ ${BUSY(2500)} return input`);
      for (const [name, next] of [
        ["deep3", "deep4"],
        ["deep2", "deep3"],
        ["deep1", "deep2"],
      ] as const) {
        const code = `/*L03*/ return compose('alice:${next}', input)`;
        await s.deploy("alice", name, code, `&wall_ms=30000&${calls(`alice:${next}`)}`);
      }
      await s.deploy("alice", "plain", `/*L03*/ /*plain*/ ${BUSY(2500)} return input`);
      await s.deploy("bob", "quick", "/*bob-L03*/ return input");

      const before = s.runs.length;
      const mine = () => s.runs.slice(before).filter((r) => r.source.includes("/*L03*/"));
      const alice = ["deep1", "plain", "plain", "plain", "plain"].map((n) =>
        tracked(s.call("alice", `alice:${n}`, "a")),
      );
      // The root of the tree and the four plain calls are with the runner; composed frames come later.
      const root = () => mine().some((r) => r.source.includes("compose('alice:deep2'"));
      const plain = () => mine().filter((r) => r.source.includes("/*plain*/")).length;
      assert.ok(
        await until(() => root() && plain() === 4, 20_000),
        "alice's five calls did not reach the runner",
      );
      const bob = await s.call("bob", "bob:quick", "b");
      const answered = alice.filter((a) => a.done).length;
      assert.deepEqual(shape(bob), { status: 200, code: "b" });
      // Her calls run one tree at a time, so bob needs no place of hers. Without her key in the pool he would queue
      // behind them and three or more would have been answered first.
      assert.ok(answered <= 1, `${answered} of alice's calls were answered before bob's`);
      for (const a of alice) assert.deepEqual(shape(await a.answer), { status: 200, code: "a" });
      const tenants = new Set(mine().map((r) => r.tenant));
      assert.equal(tenants.size, 1, "one caller key");
      const his = s.runs.find((r) => r.source.includes("/*bob-L03*/"));
      assert.ok(his?.tenant && !tenants.has(his.tenant), "bob has his own key");
    });

    row(
      "9d.L04",
      "a tree of depth 8 returns its value at the default size",
      async (t) => {
        const s = await live();
        await s.deploy("alice", "t8", "return 'leaf ' + input");
        const first = performance.now();
        assert.equal((await s.call("alice", "alice:t8", "v")).body, "leaf v");
        const firstMs = performance.now() - first;
        const wall = Math.round(Math.min(30_000, Math.max(10_000, 10 * firstMs)));
        for (let depth = 7; depth >= 1; depth--) {
          const next = `alice:t${depth + 1}`;
          const code = `return compose('${next}', input)`;
          await s.deploy("alice", `t${depth}`, code, `&wall_ms=${wall}&${calls(next)}`);
        }
        const start = performance.now();
        const tree = await s.call("alice", "alice:t1", "v");
        const treeMs = performance.now() - start;
        t.diagnostic(
          `9d.L04 node ${process.version}: first call ${Math.round(firstMs)} ms, tree of depth 8 ${Math.round(treeMs)} ms`,
        );
        assert.deepEqual(shape(tree), { status: 200, code: "leaf v" });
      },
      true,
    );

    // Bob's "during" call overlaps the filling of alice's heap. It does not overlap her component's growth, which ends
    // within one call and gives no sign from inside; only bob's "after" call covers the growth.
    row(
      "9d.L05",
      "alice's heap and memory limits answer as on createPool, and bob is served",
      async () => {
        const s = await live();
        const other = await inThreads();
        const grow = await buildGrowComponent();
        for (const h of [s, other]) {
          await h.deploy(
            "alice",
            "heap",
            `${MARK} ${SLOW_HEAP_BOMB} return 'kept'`,
            `&wall_ms=30000&${calls("alice:mark")}`,
          );
          const made = await h.deployComponent("alice", "grow", grow, "&wall_ms=30000&mem_mb=64");
          assert.equal(made.status, 201, made.body);
        }
        await s.deploy("bob", "served", "return input");

        const before = s.runs.length;
        const alice = tracked(s.call("alice", "alice:heap", ""));
        await s.running(before);
        assert.deepEqual(shape(await s.call("bob", "bob:served", "during")), {
          status: 200,
          code: "during",
        });
        assert.equal(alice.done, false, "bob was answered while alice's heap was filling");

        const heap = await alice.answer;
        assert.ok(heap.status >= 400, heap.body);
        assert.deepEqual(shape(heap), shape(await other.call("alice", "alice:heap", "")));
        const grown = await s.call("alice", "alice:grow", "");
        // 32 MiB here and 64 MiB on createPool: both refuse a growth, neither reaches the component's own bound.
        assert.deepEqual(shape(grown), { status: 200, code: "refused" });
        assert.deepEqual(shape(grown), shape(await other.call("alice", "alice:grow", "")));
        assert.deepEqual(shape(await s.call("bob", "bob:served", "after")), {
          status: 200,
          code: "after",
        });
      },
    );

    row("9d.L06", "bob is served while alice's component of nearly 2 MiB compiles", async (t) => {
      const s = await live();
      assert.ok(big, "the component was not built");
      await s.deploy("bob", "meanwhile", "return input");
      const before = s.compiles.length;
      const deploy = tracked(s.deployComponent("alice", "big", big.bytes, "&wall_ms=30000"));
      assert.ok(await until(() => s.compiles.length > before, 30_000), "no compile started");
      const bob = await s.call("bob", "bob:meanwhile", "b");
      assert.deepEqual(shape(bob), { status: 200, code: "b" });
      assert.equal(deploy.done, false, "bob was answered during the compile");
      const made = await deploy.answer;
      // The compile has a 10 s limit (https://github.com/restact/restact-js/issues/868), so a slow machine refuses.
      if (made.status !== 201) {
        assert.deepEqual(shape(made), { status: 503, code: "unavailable" });
        assert.equal(
          (JSON.parse(made.body) as { detail?: string }).detail,
          "the verb runner is unavailable",
          "the refusal says that the runner is unavailable and names no cause",
        );
      }
      t.diagnostic(
        `9d.L06 ${big.size} bytes: ${made.status === 201 ? "deployed" : `refused: ${made.body}`}`,
      );
    });

    row(
      "9d.L08",
      "no header or body holds the real containment report or a host path",
      async () => {
        const s = await live();
        const report = (s.pool as ProcessPool).containment;
        assert.ok(report.notContained.length > 0);
        for (const path of ["/.well-known/restact", "/act/alice"]) {
          const r = await s.send("alice", "GET", path);
          assert.equal(r.status, 200, `${path}: ${r.body}`);
        }
        await s.send("alice", "GET", "/openapi.json");
        await s.greet("alice");
        assert.equal((await s.mcp("alice", "tools/list", {})).status, 200);
        await s.send("alice", "GET", "/mcp");
        // 9d.L02 ran first, so the search holds the errors of real children.
        assert.ok(
          [...seen.statuses].some((n) => n >= 500),
          "run the rows of a mount together",
        );
        holdsNone(seen.received, [
          "bubblewrap",
          ...report.notContained,
          "/opt/restact",
          ROOT,
          process.execPath,
        ]);
      },
      true,
    );

    // Last: it closes the file's pool.
    row("9d.L07", "close() answers a running and a queued call and leaves no child", async () => {
      const s = await live();
      await s.deploy(
        "alice",
        "busy",
        `${MARK} ${BUSY(8000)} return input`,
        `&wall_ms=30000&${calls("alice:mark")}`,
      );
      await s.deploy("alice", "waits", "/*L07-queued*/ return input");
      const before = s.runs.length;
      const running = tracked(s.call("alice", "alice:busy", "r"));
      await s.running(before);
      // Her second call waits behind her first: one tree of a caller at a time at the default size.
      const queued = tracked(s.call("alice", "alice:waits", "q"));
      assert.ok(
        await until(() => s.runs.some((r) => r.source.includes("/*L07-queued*/")), 20_000),
        "alice's second call did not reach the runner",
      );
      assert.deepEqual([running.done, queued.done], [false, false]);
      const children = descendants();
      assert.ok(children.length > 0, "the scan sees the pool's children");
      await s.pool.close();
      assert.deepEqual(shape(await running.answer), { status: 200, code: "r" });
      isProblem(await queued.answer, { ...NOT_RUN, restact_verb: ":waits" });
      const gone = () =>
        descendants().length === 0 && children.every((p) => !existsSync(`/proc/${p}`));
      assert.ok(await until(gone, 10_000), `processes left: ${descendants().join(" ")}`);
    });
  });
}
