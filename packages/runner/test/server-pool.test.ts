// ADR 0042 slice X4b: the executor server on a real process pool, over loopback, with the shipped external front.
// X4b6.01 to X4b6.06 are B2: real children through the real limit shell, only the containment proof canned, at most
// maxProcesses (3) at once. X4b6.L01 to X4b6.L03 are B3 and run only where their two variables are set, one pool at a time,
// each closed in a finally.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { createHash, randomFillSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createExternalDriver, type ExternalDriver } from "../src/external/driver.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  startServer,
  startServerWith,
} from "../src/node/external/server.ts";
import { type ProcessPool, startPool } from "../src/node/process/pool.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { ExecutorFactory, WorkerJob } from "../src/scheduler.ts";
import { frontModules, socketParent, startCanned } from "./external-e2e-helpers.ts";
import {
  frontBinding,
  jobFrame,
  maskedFrame,
  type RawClient,
  rawClient,
  until,
  upgradeText,
  withFetch,
  within,
} from "./external-server-helpers.ts";
import { bytes, text, verb } from "./invoke-helpers.ts";
import { cannedDeps, MIN_MEMORY, newRec } from "./process-contract-helpers.ts";
import { plain } from "./process-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";
import { withWorkerd } from "./smoke/workerd-serve.ts";
import { fixture } from "./wasm-contract.ts";

const LINUX = process.platform === "linux" ? false : "the process executor runs on Linux only";
const LIVE =
  process.env.RESTACT_PROOF_LIVE === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof";
const BWRAP_LIVE =
  LIVE !== false ? LIVE : process.env.RESTACT_BWRAP === "1" ? false : "set RESTACT_BWRAP=1 as well";

const LIMIT = { timeout: 60_000 };
const MIB = 1_048_576;
const KEY = "k".repeat(32);
const LOG_TYPE = 0x04;
const LISTEN = { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true };
const LOOP = verb("for (;;) {}");

type Seen = { kind: string; classification: string };
type Result = { ok: boolean; value?: Uint8Array; error?: { code: string } };

const inProc = (pid: number): boolean => {
  try {
    readFileSync(`/proc/${pid}/stat`);
    return true;
  } catch {
    return false;
  }
};
const value = (o: unknown): Uint8Array => {
  const r = plain(o) as Result;
  assert.equal(r.ok, true, `the call is ok: ${JSON.stringify(r.error)}`);
  return r.value as Uint8Array;
};
const codeOf = (o: unknown): string => (plain(o) as Result).error?.code ?? "ok";

// The front's fetch, noting the type byte of every frame the server sends it. The server sends each short frame as
// one message, so the type is the fifth byte.
function taps(server: ExecutorServer) {
  const types: number[] = [];
  const real = frontBinding(server.address);
  type Socket = {
    addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void;
  };
  const fetch: typeof real.fetch = async (url, init) => {
    const res = (await real.fetch(url, init)) as { webSocket: Socket | null };
    const socket = res.webSocket;
    if (socket !== null) {
      socket.addEventListener("message", (ev) => {
        const b = new Uint8Array(ev.data as ArrayBuffer);
        if (b.length >= 9) types.push(b[4] as number);
      });
    }
    return res;
  };
  return { binding: { fetch, destroy: real.destroy }, types };
}

// A front reaches a loopback server by url only; its binding form sends a Host the server refuses.
const urlOf = (server: ExecutorServer): string =>
  "http://127.0.0.1:" + (server.address as { port: number }).port;

async function front(server: ExecutorServer, binding = taps(server).binding) {
  return withFetch(binding.fetch, () =>
    createExternalDriver({
      url: urlOf(server),
      waitUntil: () => {},
      tenantKey: KEY,
      uncontained: true,
      trustedLocalUsers: true,
      onEvent: () => {},
    }),
  );
}

describe("X4b6 the executor server on a real pool (B2)", { skip: LINUX }, () => {
  const rec = newRec();
  // The child each job was sent to, so a test can follow the one that runs its verb.
  const jobs: Spawned[] = [];
  const events: Seen[] = [];
  const drivers: ExternalDriver[] = [];
  const clients: RawClient[] = [];
  let server: ExecutorServer;
  let pool: ProcessPool;

  before(async () => {
    const canned = cannedDeps(rec);
    const inner = canned.createProcessFactory as NonNullable<typeof canned.createProcessFactory>;
    const deps: typeof canned = {
      ...canned,
      createProcessFactory: (input) => {
        const f: ExecutorFactory = inner(input);
        return {
          ...f,
          start(slot: number) {
            const n = rec.spawned.length;
            const e = f.start(slot);
            const child = rec.spawned[n] as Spawned;
            return {
              ...e,
              send(job: WorkerJob) {
                jobs.push(child);
                e.send(job);
              },
            };
          },
        };
      },
    };
    server = await startServerWith(
      {
        ...LISTEN,
        onEvent: (e: Seen) => void events.push(e),
        pool: {
          uncontained: true,
          memoryLimitBytes: MIN_MEMORY,
          size: 2,
          maxProcesses: 3,
        },
      },
      {
        ...defaultServerDeps,
        startPool: async (options, internal) => {
          const p = await startPool(options, internal, deps, "forwarding");
          pool = p as unknown as ProcessPool;
          return p;
        },
      },
    );
  });

  after(async () => {
    for (const c of clients) c.destroy();
    for (const d of drivers) await d.close();
    try {
      if (server) await within("the server to close", server.close(), 12_000);
    } finally {
      await reapAll(rec.spawned);
    }
  });

  const driver = async (binding?: Parameters<typeof front>[1]) => {
    const d = await front(server, binding);
    drivers.push(d);
    return d;
  };
  // A loop's deadline must be spent running, not waiting for a child to start.
  const warm = () => until("two spare children", () => pool.executors.spare >= 2, 20_000);
  const sentTo = async (n: number): Promise<Spawned> => {
    await until(`job ${n} to reach a child`, () => jobs.length > n, 5_000);
    return jobs[n] as Spawned;
  };
  const gone = (child: Spawned) =>
    until(`child ${child.pid} to be gone`, () => !inProc(child.pid), 1_000);
  const rawJob = (ms: number) => {
    const at = server.address as { host: string; port: number };
    const c = rawClient(at);
    clients.push(c);
    c.write(upgradeText({ Host: `${at.host}:${at.port}` }));
    c.write(maskedFrame(2, jobFrame({ k: "invoke", source: LOOP, input: bytes(""), ms })));
    return c;
  };

  test("X4b6.01 a JS invoke, an import from the front and log lines", LIMIT, async () => {
    const d = await driver();
    const o = await d.invoke(verb("return input"), bytes("abc"), { deadlineMs: 20_000 });
    assert.deepEqual(value(o), bytes("abc"));

    const asked: string[] = [];
    const got = await d.invoke(verb('return String(obj.get("k"))'), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        object: {
          get: (key: string) => {
            asked.push(key);
            return { tag: "text", val: "front-value" };
          },
        },
      },
    });
    assert.deepEqual(asked, ["k"]);
    assert.ok(text(value(got)).includes("front-value"), text(value(got)));

    const logging = verb("console.log('l1'); console.log('l2'); console.log('l3'); return 'done'");
    const heard = taps(server);
    const entries: unknown[] = [];
    const loud = await driver(heard.binding);
    const withSink = await loud.invoke(logging, bytes(""), {
      deadlineMs: 20_000,
      onLog: (e) => void entries.push(e),
    });
    assert.equal(text(value(withSink)), "done");
    assert.equal(entries.length, 3, JSON.stringify(entries));
    for (const [i, line] of ["l1", "l2", "l3"].entries()) {
      assert.ok(JSON.stringify(entries[i]).includes(line), JSON.stringify(entries));
    }
    assert.equal(heard.types.filter((t) => t === LOG_TYPE).length, 3, "the tap sees log frames");

    const quiet = taps(server);
    const silent = await driver(quiet.binding);
    const without = await silent.invoke(logging, bytes(""), { deadlineMs: 20_000 });
    assert.equal(text(value(without)), "done");
    assert.ok(quiet.types.length >= 2, `the tap saw the hello and done: ${quiet.types}`);
    assert.ok(!quiet.types.includes(LOG_TYPE), `a log frame without onLog: ${quiet.types}`);
  });

  test("X4b6.02 a loop ends at its deadline while another call runs", LIMIT, async () => {
    const d = await driver();
    const other = await driver();
    await warm();
    const n = jobs.length;
    const from = performance.now();
    let settled = false;
    const looping = d.invoke(LOOP, bytes(""), { deadlineMs: 1_000 }).finally(() => {
      settled = true;
    });
    const child = await sentTo(n);
    const o = await other.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
    assert.deepEqual(value(o), bytes("x"));
    assert.equal(settled, false, "the other call completed while the loop ran");
    assert.equal(codeOf(await within("the loop", looping, 2_000)), "timeout");
    const took = performance.now() - from;
    assert.ok(took < 2_000, `timeout within 2,000 ms: ${took}`);
    await gone(child);
  });

  test("X4b6.03 a caller that leaves ends the child that runs its loop", LIMIT, async () => {
    const d = await driver();
    await until("no open connection", () => server.connections.open === 0, 1_000);

    await warm();
    let n = jobs.length;
    const abort = new AbortController();
    const looping = d.invoke(LOOP, bytes(""), { deadlineMs: 2_000, signal: abort.signal });
    const aborted = await sentTo(n);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(inProc(aborted.pid), "the loop still runs when the caller aborts");
    abort.abort();
    await gone(aborted);
    assert.equal(codeOf(await within("the front", looping, 1_000)), "timeout");
    await until("no open connection", () => server.connections.open === 0, 1_000);

    await warm();
    n = jobs.length;
    const c = rawJob(2_000);
    const dropped = await sentTo(n);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(server.connections.open, 1);
    assert.ok(inProc(dropped.pid), "the loop still runs when the socket is destroyed");
    c.destroy();
    await gone(dropped);
    await until("no open connection", () => server.connections.open === 0, 1_000);
  });

  test(
    "X4b6.04 compile and invoke a component, with identity served by the front",
    LIMIT,
    async () => {
      const d = await driver();
      const compiled = plain(
        await d.wasmVerbs.compile(fixture("identity"), { recompile: false }),
      ) as { ok: boolean; value: { artifact: Uint8Array; artifactSha256: string } };
      assert.equal(compiled.ok, true, JSON.stringify(compiled));
      let asked = 0;
      const o = await d.wasmVerbs.invoke(compiled.value.artifact, bytes("y"), {
        expectedSha256: compiled.value.artifactSha256,
        fuel: 1_000_000,
        memoryBytes: 16 * MIB,
        deadlineMs: 20_000,
        imports: {
          identity: {
            subject: () => {
              asked++;
              return "bob";
            },
          },
        },
      });
      assert.equal(text(value(o)), "bob");
      assert.equal(asked, 1);
    },
  );

  test("X4b6.05 a client's garbage ends that client and no child", LIMIT, async () => {
    const d = await driver();
    await warm();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    const n = jobs.length;
    const running = d.invoke(verb('return String(obj.get("k"))'), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        object: {
          get: async () => {
            held = true;
            await gate;
            return { tag: "text", val: "kept" };
          },
        },
      },
    });
    try {
      await sentTo(n);
      await until("the import", () => held, 5_000);
      await warm();
      const alive = rec.spawned.filter((s) => inProc(s.pid));
      assert.ok(alive.length >= 2, "the running child and a spare are up");
      const seen = events.length;

      const at = server.address as { host: string; port: number };
      const c = rawClient(at);
      clients.push(c);
      c.write(upgradeText({ Host: `${at.host}:${at.port}` }));
      await c.frame(0);
      const junk = randomFillSync(new Uint8Array(64));
      junk.fill(0xff, 0, 9); // a length no frame may have, so the reader cannot wait for more
      c.write(maskedFrame(2, junk));
      await c.gone(2_000);
      await until("the breach event", () => events.length > seen, 1_000);
      assert.equal(events[seen]?.kind, "protocol-breach");
      // A kill would show within this.
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(
        alive.filter((s) => !inProc(s.pid)).map((s) => s.pid),
        [],
        "a child ended because of another client's bytes",
      );
    } finally {
      release();
    }
    assert.ok(text(value(await running)).includes("kept"));
  });

  test(
    "X6c.07 a verb that reads 65,537 roles ends host-error and the next call is ok",
    LIMIT,
    async () => {
      const d = await driver();
      await warm();
      const n = jobs.length;
      const seen = events.length;
      let asked = 0;
      const o = await d.invoke(verb("return String(caller.roles().length)"), bytes(""), {
        deadlineMs: 20_000,
        imports: {
          identity: {
            roles: () => {
              asked++;
              return new Array<string>(65_537).fill("r");
            },
          },
        },
      });
      assert.equal(asked, 1, "the import ran");
      assert.equal(codeOf(o), "host-error");
      await gone(await sentTo(n));
      const next = await d.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
      assert.deepEqual(value(next), bytes("x"));
      // The server must see a front that left, not one that broke the protocol.
      assert.deepEqual(
        events.slice(seen).filter((e) => e.kind === "protocol-breach"),
        [],
      );
    },
  );

  // Last: it closes the shared server.
  test("X4b6.06 close lets a running loop reach its limit and leaves no child", LIMIT, async () => {
    const d = await driver();
    await warm();
    const n = jobs.length;
    const looping = d.invoke(LOOP, bytes(""), { deadlineMs: 1_500 });
    const child = await sentTo(n);
    assert.ok(inProc(child.pid));
    const from = performance.now();
    const closing = server.close();
    assert.equal(codeOf(await within("the loop", looping, 4_000)), "timeout");
    await within("close()", closing, 4_000);
    const took = performance.now() - from;
    assert.ok(took < 4_000, `close() resolves within 4 s: ${took}`);
    await until(
      "every recorded child to leave /proc",
      () => rec.spawned.every((s) => !inProc(s.pid)),
      1_000,
    );
  });
});

const SOCKETS = LINUX === false ? socketParent() : { skip: LINUX };
const UNIX_SKIP = "skip" in SOCKETS ? SOCKETS.skip : false;
const SOCKET_LINE =
  "The executor server's socket directory was not tested: an escaped verb may connect to the server and submit jobs as a client.";

// B2, a server of its own: only the proof is canned, and at most maxProcesses (2) children run at once.
test("X5c.08 the Unix form serves a front on real children and reports the untested socket directory", {
  skip: UNIX_SKIP,
  timeout: 60_000,
}, async () => {
  const rec = newRec();
  const canned = cannedDeps(rec);
  const prove = canned.prove as NonNullable<typeof canned.prove>;
  let proofs = 0;
  const reach: (readonly string[])[] = [];
  const dir = mkdtempSync(join((SOCKETS as { dir: string }).dir, "restact-x5-"));
  chmodSync(dir, 0o700);
  const path = join(dir, "x.sock");
  let server: ExecutorServer | undefined;
  let binding: ReturnType<typeof frontBinding> | undefined;
  let d: ExternalDriver | undefined;
  try {
    server = await startServerWith(
      {
        socketPath: path,
        pool: { uncontained: true, size: 1, maxProcesses: 2, memoryLimitBytes: MIN_MEMORY },
      },
      {
        ...defaultServerDeps,
        startPool: (options, internal) => {
          reach.push(internal.extraReachTargets);
          return startPool(
            options,
            internal,
            {
              ...canned,
              prove: (input) => {
                proofs++;
                return prove(input);
              },
            },
            "forwarding",
          );
        },
      },
    );
    assert.equal(proofs, 1, "the proof was the canned one");
    assert.deepEqual(reach, [[realpathSync(dir)]]);
    const front = frontBinding(path);
    binding = front;
    await assert.rejects(
      createExternalDriver({
        binding: front,
        waitUntil: () => {},
        tenantKey: KEY,
        onEvent: () => {},
      }),
      (e) => (e as { code?: string }).code === "external-uncontained",
    );
    d = await createExternalDriver({
      binding: front,
      waitUntil: () => {},
      tenantKey: KEY,
      uncontained: true,
      onEvent: () => {},
    });
    assert.ok(d.containment.notContained.includes(SOCKET_LINE), String(d.containment.notContained));

    const back = await d.invoke(verb("return input"), bytes("abc"), { deadlineMs: 20_000 });
    assert.deepEqual(value(back), bytes("abc"));
    const imported = await d.invoke(verb('return String(obj.get("k"))'), bytes(""), {
      deadlineMs: 20_000,
      imports: { object: { get: () => ({ tag: "text", val: "front-value" }) } },
    });
    assert.ok(text(value(imported)).includes("front-value"), text(value(imported)));

    await d.close();
    await within("close()", server.close(), 12_000);
    assert.ok(rec.spawned.length >= 2, "real children ran the calls");
    await until(
      "every recorded child to leave /proc",
      () => rec.spawned.every((s) => !inProc(s.pid)),
      1_000,
    );
    assert.equal(existsSync(path), false, "the socket path is gone");
  } finally {
    binding?.destroy();
    try {
      await d?.close();
      if (server) await within("the server to close", server.close(), 12_000);
    } finally {
      await reapAll(rec.spawned);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const childrenOfThisProcess = (): number[] =>
  readdirSync("/proc")
    .filter((n) => /^[1-9][0-9]*$/.test(n))
    .filter((n) => {
      try {
        const stat = readFileSync(`/proc/${n}/stat`, "latin1");
        const ppid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
        return Number(ppid) === process.pid;
      } catch {
        return false; // gone between the listing and the read
      }
    })
    .map(Number);

// A JS call, an import from the front, a component, and a loop that ends at its deadline.
async function liveServerCalls(d: ExternalDriver): Promise<void> {
  const js = await d.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
  assert.deepEqual(value(js), bytes("x"));
  const imported = await d.invoke(verb('return String(obj.get("k"))'), bytes(""), {
    deadlineMs: 20_000,
    imports: { object: { get: () => ({ tag: "text", val: "front-value" }) } },
  });
  assert.ok(text(value(imported)).includes("front-value"));
  const compiled = plain(await d.wasmVerbs.compile(fixture("identity"), { recompile: false })) as {
    ok: boolean;
    value: { artifact: Uint8Array; artifactSha256: string };
  };
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  const run = await d.wasmVerbs.invoke(compiled.value.artifact, bytes("y"), {
    expectedSha256: compiled.value.artifactSha256,
    fuel: 1_000_000,
    memoryBytes: 16 * MIB,
    deadlineMs: 20_000,
    imports: { identity: { subject: () => "bob" } },
  });
  assert.equal(text(value(run)), "bob");

  const from = performance.now();
  const looped = await within("the loop", d.invoke(LOOP, bytes(""), { deadlineMs: 2_000 }), 3_000);
  assert.equal(codeOf(looped), "timeout");
  const took = performance.now() - from;
  assert.ok(took < 3_000, `timeout within 3,000 ms: ${took}`);
}

test("X4b6.L01 the server with its default dependencies on a bubblewrap pool", {
  skip: BWRAP_LIVE,
  timeout: 90_000,
}, async () => {
  const before = childrenOfThisProcess();
  const server = await startServer({ ...LISTEN, pool: { size: 2, maxProcesses: 3 } });
  let d: ExternalDriver | undefined;
  const binding = frontBinding(server.address);
  try {
    d = await withFetch(binding.fetch, () =>
      createExternalDriver({
        url: urlOf(server),
        waitUntil: () => {},
        tenantKey: KEY,
        trustedLocalUsers: true,
      }),
    );
    assert.equal(d.containment.preset, "bubblewrap");
    assert.equal(d.containment.reach, "test");

    await liveServerCalls(d);
  } finally {
    binding.destroy();
    await d?.close();
    await within("the server to close", server.close(), 12_000);
  }
  await until(
    "no child of this process to be left",
    () => childrenOfThisProcess().every((p) => before.includes(p)),
    1_000,
  );
});

test("X4b6.L02 (X5d.06) the server with its default dependencies on a bubblewrap pool over a Unix socket", {
  skip: BWRAP_LIVE,
  timeout: 90_000,
}, async (t) => {
  const found = socketParent();
  if ("skip" in found) return t.skip(found.skip);
  const before = childrenOfThisProcess();
  const dir = mkdtempSync(join(found.dir, "restact-x5-"));
  const path = join(dir, "x.sock");
  let server: ExecutorServer | undefined;
  let binding: ReturnType<typeof frontBinding> | undefined;
  let d: ExternalDriver | undefined;
  try {
    chmodSync(dir, 0o700);
    server = await startServer({ socketPath: path, pool: { size: 2, maxProcesses: 3 } });
    assert.equal(statSync(path).mode & 0o777, 0o660, "the socket's mode");
    binding = frontBinding(path);
    d = await createExternalDriver({
      binding,
      waitUntil: () => {},
      tenantKey: KEY,
      onEvent: () => {},
    });
    assert.equal(d.containment.preset, "bubblewrap");
    assert.equal(d.containment.reach, "test");
    assert.ok(
      !d.containment.notContained.includes(SOCKET_LINE),
      String(d.containment.notContained),
    );
    await liveServerCalls(d);
    await d.close();
    await within("the server to close", server.close(), 12_000);
    assert.equal(existsSync(path), false, "the socket path is gone");
  } finally {
    binding?.destroy();
    try {
      await d?.close();
      if (server) await within("the server to close", server.close(), 12_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  await until(
    "no child of this process to be left",
    () => childrenOfThisProcess().every((p) => before.includes(p)),
    1_000,
  );
});

// The front of L03: the driver built in the Worker with no uncontained option, and the calls of liveServerCalls with a
// loop of 1 s. The body of the request is the component.
const LIVE_WORKER = `
import { waitUntil } from "cloudflare:workers";
import * as ext from "./src/workerd/external.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body) => "function invoke(input) { " + body + " }";
const code = (o) => (o.ok ? "ok" : o.error.code);

export default {
  async fetch(req, env) {
    const component = new Uint8Array(await req.arrayBuffer());
    const d = await ext.createExternalDriver({ binding: env.EXECUTOR, waitUntil, tenantKey: "k".repeat(32), onEvent: () => {} });
    const text = (o) => (o.ok ? dec.decode(o.value) : JSON.stringify(o.error));
    const js = await d.invoke(verb("return input"), enc.encode("x"), { deadlineMs: 20000 });
    const imported = await d.invoke(verb('return String(obj.get("k"))'), new Uint8Array(), {
      deadlineMs: 20000,
      imports: { object: { get: () => ({ tag: "text", val: "front-value" }) } },
    });
    const compiled = await d.wasmVerbs.compile(component, { recompile: false });
    const run = await d.wasmVerbs.invoke(compiled.value.artifact, enc.encode("y"), {
      expectedSha256: compiled.value.artifactSha256,
      fuel: 1000000,
      memoryBytes: 16 * 1048576,
      deadlineMs: 20000,
      imports: { identity: { subject: () => "bob" } },
    });
    // The loop's deadline must be spent running: the calls above used up spare children, and theirs take time to start.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    let ran = 0;
    const from = Date.now();
    const looped = await d.invoke(verb('obj.get("ran"); for (;;) {}'), new Uint8Array(), {
      deadlineMs: 1000,
      imports: { object: { get: () => (ran++, { tag: "text", val: "" }) } },
    });
    const took = Date.now() - from;
    const after = await d.invoke(verb("return input"), enc.encode("z"), { deadlineMs: 20000 });
    await d.close();
    return Response.json({
      containment: d.containment,
      js: text(js),
      imported: text(imported),
      component: text(run),
      looped: code(looped),
      ran,
      took,
      after: text(after),
    });
  },
};
`;

test("X4b6.L03 (X6i.01) a front in workerd before the server on a bubblewrap pool", {
  skip: BWRAP_LIVE,
  timeout: 120_000,
}, async (t) => {
  const found = socketParent();
  if ("skip" in found) return t.skip(found.skip);
  const before = childrenOfThisProcess();
  const dir = mkdtempSync(join(found.dir, "restact-x6i-"));
  // The Worker's modules apart from the socket's directory, which the reach test guards.
  const root = mkdtempSync(join(found.dir, "restact-x6i-root-"));
  const path = join(dir, "x.sock");
  let server: ExecutorServer | undefined;
  try {
    chmodSync(dir, 0o700);
    server = await startServer({ socketPath: path, pool: { size: 2, maxProcesses: 3 } });
    const modules = { "worker.js": LIVE_WORKER, ...frontModules() };
    for (const [name, source] of Object.entries(modules)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), source);
    }
    let got: Record<string, unknown> | undefined;
    let failure: unknown;
    const exit = await withWorkerd(
      root,
      Object.keys(modules).map((n) => [n, "esModule"]),
      async (port, signal) => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/`, {
            method: "POST",
            body: fixture("identity") as BodyInit,
            signal,
          });
          const body = await res.text();
          assert.ok(res.ok, `${res.status}: ${body.slice(0, 2000)}`);
          got = JSON.parse(body);
          return true;
        } catch (e) {
          failure = e;
          return false;
        }
      },
      {
        bindings: '(name = "EXECUTOR", service = "restact-executor")',
        services: `(name = "restact-executor", external = (address = "unix:${path}", http = ()))`,
        timeoutMs: 60_000,
      },
    );
    if (failure !== undefined) throw failure;
    assert.equal(exit, 0);

    const c = got?.containment as { preset: string; reach: string; uncontained: boolean };
    assert.deepEqual([c.preset, c.reach, c.uncontained], ["bubblewrap", "test", false]);
    assert.equal(got?.js, "x");
    assert.ok(String(got?.imported).includes("front-value"), String(got?.imported));
    assert.equal(got?.component, "bob");
    assert.deepEqual(
      [got?.looped, got?.ran],
      ["timeout", 1],
      "the loop ran and ended at its limit",
    );
    assert.ok((got?.took as number) < 10_000, `the loop took ${got?.took} ms`);
    assert.equal(got?.after, "z", "the server serves after the loop");
  } finally {
    try {
      if (server) await within("the server to close", server.close(), 12_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
  await until(
    "no child of this process to be left",
    () => childrenOfThisProcess().every((p) => before.includes(p)),
    1_000,
  );
});

const MAX_RSS = 1.5 * 1024 * MIB;
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

test("X6e.04 (time) fronts that hold their reading of 60 MiB do not delay another front's deadline", {
  skip: UNIX_SKIP,
  timeout: 180_000,
}, async (t) => {
  // The default limit, not the smallest: on Node 24 V8's code range counts against it, so a child at the smallest has
  // no room for the answer. https://github.com/restact/restact-js/issues/994
  const canned = await startCanned({ size: 2, maxProcesses: 3, memoryLimitBytes: 1024 * MIB });
  const bindings: ReturnType<typeof frontBinding>[] = [];
  const fronts: ExternalDriver[] = [];
  // Per holding front: the messages it has read, and the socket it stopped reading once it was armed.
  const held = [0, 1, 2].map(() => ({
    armed: false,
    read: 0,
    socket: undefined as { resume(): void } | undefined,
  }));
  let stopped: number | undefined; // when the first front stopped reading
  const release = (): void => {
    for (const h of held) {
      h.armed = false;
      h.socket?.resume();
    }
  };
  try {
    const front = async (on?: Parameters<typeof frontBinding>[1]) => {
      const binding = frontBinding(canned.socketPath, on, { zeroMask: true });
      bindings.push(binding);
      const d = await createExternalDriver({
        binding,
        waitUntil: () => {},
        tenantKey: KEY,
        uncontained: true,
        onEvent: () => {},
      });
      fronts.push(d);
      return d;
    };
    const holding: ExternalDriver[] = [];
    for (const h of held) {
      holding.push(
        await front((socket) => {
          if (!h.armed) return;
          h.read++;
          // The first message of a call is the hello; the second the import, the third starts the result.
          if (h.read === 3) {
            h.socket = socket;
            stopped ??= performance.now();
            socket.pause();
          }
        }),
      );
    }
    const fourth = await front();
    const compiled = plain(
      await fourth.wasmVerbs.compile(fixture("probe"), { recompile: false }),
    ) as {
      ok: boolean;
      value: { artifact: Uint8Array; artifactSha256: string };
    };
    assert.equal(compiled.ok, true, JSON.stringify(compiled));

    // Byte 5 of the probe's input calls compose.invoke and returns its result, so the outcome is what the import gave.
    const input = Uint8Array.of(5, 1, 118);
    // One answer for each front, so outcomes that change places do not pass.
    const bigs = holding.map(() => randomFillSync(new Uint8Array(60 * MIB)));
    const want = bigs.map(sha256);
    const echoes = holding.map((d, i) => {
      (held[i] as (typeof held)[number]).armed = true;
      return d.wasmVerbs.invoke(compiled.value.artifact, input, {
        expectedSha256: compiled.value.artifactSha256,
        fuel: 100_000_000_000,
        memoryBytes: 256 * MIB,
        deadlineMs: 90_000,
        imports: { compose: { invoke: () => bigs[i] as Uint8Array } },
      });
    });
    const settled: string[] = [];
    for (const e of echoes) void e.then((o) => settled.push(codeOf(o)));
    await until(
      "every front to stop reading, or an echo to end early",
      () => settled.length > 0 || held.every((h) => h.socket !== undefined),
      60_000,
    );
    // A copy, so that a failure shows what had settled then and not what the clean-up added.
    assert.deepEqual([...settled], [], "an echo ended before its front stopped reading");
    const since = (): number => performance.now() - (stopped as number);

    // The front mints a timeout from its own clock, whatever the server does. So the fourth front is also served a
    // value, and each of its loops reaches a child that the server then ends.
    const plainCall = await within(
      "the plain call",
      fourth.invoke(verb("return input"), bytes("x"), { deadlineMs: 3_000 }),
      10_000,
    );
    assert.deepEqual(value(plainCall), bytes("x"));

    // The server ends a connection 5 s after it sent its close (CLOSE_TIMEOUT_MS), which would cut a held outcome short.
    // So the loop is short, and no further try starts once the first front has been held for 2.5 s.
    const late: number[] = [];
    const gone: number[] = [];
    for (let i = 0; i < 3 && (i === 0 || since() < 2_500); i++) {
      const n = canned.jobs().length;
      const from = performance.now();
      const o = await within(
        "the loop",
        fourth.invoke(LOOP, bytes(""), { deadlineMs: 300 }),
        10_000,
      );
      late.push(performance.now() - from - 300);
      assert.ok(["timeout", "cpu-budget"].includes(codeOf(o)), `the loop ended ${codeOf(o)}`);
      assert.equal(canned.jobs().length, n + 1, "the loop reached a child");
      const pid = canned.jobs()[n]?.pid as number;
      await until("the looping child to leave /proc", () => !inProc(pid), 10_000);
      gone.push(performance.now() - from - 300);
    }
    const heldFor = Math.round(since());
    const read = held.map((h) => h.read);
    release();
    t.diagnostic(
      `X6e.04 ms past the deadline ${late.map(Math.round)}, child gone ${gone.map(Math.round)}; held ${heldFor} ms with ${read} messages read`,
    );
    // 60 parts or more make up each result, so the server still held most of it.
    assert.ok(
      read.every((n) => n < 40),
      `a front read on while it was to hold: ${read}`,
    );
    assert.ok(
      Math.min(...late) <= 1_000,
      `the best try passed its deadline by ${Math.min(...late)} ms`,
    );
    assert.ok(
      Math.min(...gone) <= 1_000,
      `the best try's child outlived the deadline by ${Math.min(...gone)} ms`,
    );

    for (const [i, o] of (await Promise.all(echoes)).entries()) {
      const v = value(o);
      assert.equal(v.length, 60 * MIB);
      assert.equal(sha256(v), want[i]);
    }
    // The peak of this process, which holds the server and the fronts.
    const peak = process.resourceUsage().maxRSS * 1024;
    t.diagnostic(`X6e.04 peak resident ${Math.round(peak / MIB)} MiB`);
    assert.ok(peak < MAX_RSS, `the process reached ${Math.round(peak / MIB)} MiB`);
  } finally {
    release();
    for (const b of bindings) b.destroy();
    try {
      for (const d of fronts) await d.close();
    } finally {
      await canned.end();
    }
  }
});
