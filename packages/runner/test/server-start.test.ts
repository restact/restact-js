// The executor server's start (ADR 0042 sections 7 and 10, plan Task 13). Live: real sockets under $XDG_RUNTIME_DIR in a
// fresh 0700 directory, never /tmp. The pool and ws are fakes; the filesystem, net and http are the defaults.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import * as gen from "../gen/integrity.js";
import { runnerVersion } from "../gen/version.js";
import { type Containment, WIRE } from "../src/external/wire.ts";
import { softOpenFiles } from "../src/node/external/open-files.ts";
import type { ServerRefusal } from "../src/node/external/refusals.ts";
// A namespace import, so an export the newer tests need does not stop the older ones from loading.
import * as serverModule from "../src/node/external/server.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  type Listener,
  PROBE_MS,
  probeWith,
  type ServerDeps,
  startServerWith,
} from "../src/node/external/server.ts";
import {
  checkSocketWalk,
  gatherSocketWalk,
  type LstatRecord,
} from "../src/node/external/socket-path.ts";
import { type PoolDeps, startForwardingPool, startPool } from "../src/node/process/pool.ts";
import type { ProofInput } from "../src/node/process/proof.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import type { ContainmentProof } from "../src/process/proof.ts";
import type { ExecutorFactory } from "../src/scheduler.ts";
import {
  fakePool,
  framesOf,
  rawClient,
  until,
  upgradeText,
  within,
} from "./external-server-helpers.ts";
import { plain } from "./process-helpers.ts";
import { fakeFactory } from "./scheduler-helpers.ts";

const XDG = process.env.XDG_RUNTIME_DIR;
const SKIP =
  process.platform !== "linux"
    ? "the socket checks run on Linux"
    : XDG === undefined || XDG === ""
      ? "XDG_RUNTIME_DIR is unset; sockets never go under /tmp"
      : false;
const uid = process.getuid?.() ?? -1;

type PoolSpy = {
  starts: {
    options: unknown;
    reach: readonly string[];
    limits: { maxProcesses: number; maxQueue: number };
  }[];
  closed: number;
};
const TESTED_BUBBLEWRAP: ContainmentProof = {
  reach: "tested",
  dataLimitBytes: 1_073_741_824,
  taskLimit: 32,
  control: { reachedBytes: 1 },
  growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }],
  ended: { count: 3, slowestMs: 5 },
  host: { pid: process.pid, pidNamespace: "pid:[4026531836]", oomGroup: false },
  preset: { name: "bubblewrap", version: "bubblewrap 0.9.0" },
};
const okWs = async () => ({
  ok: true as const,
  ws: { WebSocketServer: class {} },
  version: "8.23.4",
});
const sameDigest = async () => ({ recorded: "d".repeat(64), computed: "d".repeat(64) });

function fixture(t: TestContext) {
  const base = mkdtempSync(join(XDG as string, "restact-x4-"));
  chmodSync(base, 0o700);
  const real = realpathSync(base);
  const servers: ExecutorServer[] = [];
  const children: ReturnType<typeof spawn>[] = [];
  const extra: { close(): void }[] = [];
  t.after(async () => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    for (const e of extra) e.close();
    for (const s of servers) await s.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  const pool: PoolSpy = { starts: [], closed: 0 };
  const events: string[] = [];
  const deps = (over: Partial<ServerDeps> = {}): ServerDeps => ({
    ...defaultServerDeps,
    loadWs: okWs,
    ownDigest: sameDigest,
    startPool: async (options, internal) => {
      // The pool's own checked values, read as the real pool reads them.
      const { maxProcesses, maxQueue } = checkProcessOptions(options);
      const limits = { maxProcesses, maxQueue };
      pool.starts.push({ options, reach: internal.extraReachTargets, limits });
      // The fake pool's values are ones a hello can carry.
      const fake = fakePool(limits);
      return {
        ...fake,
        close: async () => {
          pool.closed++;
          events.push("pool");
          await fake.close();
        },
      };
    },
    listen: async (at, cap, onUpgrade) => {
      const l: Listener = await defaultServerDeps.listen(at, cap, onUpgrade);
      return {
        address: () => l.address(),
        close: async () => {
          events.push("listener");
          await l.close();
        },
      };
    },
    ...over,
  });
  const start = async (options: unknown, over: Partial<ServerDeps> = {}) => {
    const s = await startServerWith(options, deps(over));
    servers.push(s);
    return s;
  };
  return { base, real, pool, events, deps, start, children, extra };
}

const refusalsOf = async (p: Promise<unknown>): Promise<readonly ServerRefusal[]> => {
  try {
    await p;
  } catch (e) {
    const r = (e as { refusals?: readonly ServerRefusal[] }).refusals;
    assert.ok(Array.isArray(r), "an ExecutorServerRefusedError, got " + String(e));
    assert.equal((e as Error).name, "ExecutorServerRefusedError");
    return r;
  }
  assert.fail("the start did not refuse");
};
const get = (socketPath: string) =>
  new Promise<number>((res, rej) => {
    const q = request({ socketPath, path: "/", timeout: 5_000 }, (r) => {
      r.resume();
      res(r.statusCode ?? 0);
    });
    q.on("timeout", () => q.destroy(new Error("request timed out")));
    q.on("error", rej);
    q.end();
  });
const connects = (socketPath: string) =>
  new Promise<boolean>((res) => {
    const c = connect(socketPath);
    c.setTimeout(2_000, () => c.destroy());
    c.on("connect", () => {
      c.destroy();
      res(true);
    });
    c.on("error", () => res(false));
  });
const sub = (p: string, mode: number) => {
  mkdirSync(p);
  chmodSync(p, mode);
  return p;
};

// A child listens on the path and is killed with SIGKILL, so the socket file stays with no server behind it.
async function leaveStaleSocket(children: ReturnType<typeof spawn>[], path: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))",
      path,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  children.push(child);
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error("the child did not listen within 10 s")), 10_000);
    child.stdout?.on("data", (b) => {
      if (String(b).includes("ready")) {
        clearTimeout(timer);
        res();
      }
    });
    child.on("exit", () => {
      clearTimeout(timer);
      rej(new Error("the child exited early"));
    });
  });
  const gone = new Promise((res) => child.on("exit", res));
  child.kill("SIGKILL");
  await gone;
}

describe("X4a2 server start (live)", { skip: SKIP }, () => {
  test("X4a2.10 a Unix path starts, mode 0660, group of the directory, 404 for a plain request", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    const s = await f.start({ socketPath: path });
    assert.equal(s.address, path);
    const st = lstatSync(path);
    assert.ok(st.isSocket());
    assert.equal(st.uid, uid);
    assert.equal(st.mode & 0o7777, 0o660);
    assert.equal(st.gid, statSync(f.base).gid);
    assert.equal(f.pool.starts.length, 1);
    assert.deepEqual(f.pool.starts[0]?.reach, [f.real]);
    assert.equal(await get(path), 404);
    await s.close();
    assert.deepEqual(f.events, ["listener", "pool"], "the listener closes, then the pool");
  });

  test("X4a2.11 ancestors and the directory are checked, and nothing listens after a refusal", async (t) => {
    const f = fixture(t);
    const refused = async (dirPath: string) => {
      const path = join(dirPath, "x.sock");
      const rs = await refusalsOf(f.start({ socketPath: path }));
      assert.equal(existsSync(path), false, "no socket after a refusal");
      return rs;
    };
    const a = sub(join(f.base, "a"), 0o775);
    const b = sub(join(a, "b"), 0o700);
    const rsA = await refused(b);
    assert.ok(
      rsA.some((r) => r.code === "socket-ancestor" && r.values.path === realpathSync(a)),
      "a group-writable ancestor",
    );
    const a2 = sub(join(f.base, "a2"), 0o755);
    const b2 = sub(join(a2, "b"), 0o700);
    chmodSync(a2, 0o1777);
    const rsB = await refused(b2);
    assert.ok(
      rsB.some((r) => r.code === "socket-ancestor" && r.values.path === realpathSync(a2)),
      "a sticky world-writable ancestor",
    );
    const bad = sub(join(f.base, "s751"), 0o751);
    const rsC = await refused(bad);
    assert.ok(rsC.some((r) => r.code === "socket-dir"));
    assert.equal(f.pool.starts.length, 0, "the pool starts only after the checks pass");
    const ok = sub(join(f.base, "s750"), 0o750);
    const s = await f.start({ socketPath: join(ok, "x.sock") });
    assert.ok(lstatSync(join(ok, "x.sock")).isSocket());
    await s.close();
  });

  test("X4a2.12 a stale socket left by a killed server is removed and listened on again", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    await leaveStaleSocket(f.children, path);
    assert.ok(lstatSync(path).isSocket(), "the killed server left its socket file");
    const s = await f.start({ socketPath: path });
    assert.equal(await get(path), 404, "the new server answers on the same path");
    await s.close();
  });

  test("X4a2.12b a stale socket that vanishes before the unlink is a clean start", async (t) => {
    // Pinned: the file being gone is what the unlink wanted, so ENOENT there is not a failure.
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    await leaveStaleSocket(f.children, path);
    let raced = 0;
    const fs = {
      ...defaultServerDeps.fs,
      unlink: async (p: string) => {
        raced++;
        rmSync(p, { force: true });
        return defaultServerDeps.fs.unlink(p);
      },
    };
    const s = await f.start({ socketPath: path }, { fs });
    assert.equal(raced, 1, "the unlink seam ran");
    assert.equal(await get(path), 404);
    await s.close();
  });

  test("X4a2.12c a stale socket of mode 000 is kept: a probe that cannot connect fails closed", async (t) => {
    if (uid === 0) return t.skip("root connects through mode 000");
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    await leaveStaleSocket(f.children, path);
    chmodSync(path, 0o000);
    const rs = await refusalsOf(f.start({ socketPath: path }));
    assert.deepEqual(
      rs.map((r) => r.code),
      ["socket-in-use"],
    );
    assert.ok(lstatSync(path).isSocket(), "the file is kept");
    assert.equal(f.pool.starts.length, 0);
  });

  // The after-listen lstat goes through the deps seam. The first lstat of the socket path is the walk's (before
  // listen); the swap applies once the listener exists.
  const swapped = (f: ReturnType<typeof fixture>, path: string, fake: Partial<LstatRecord>) => {
    let listening = false;
    let swaps = 0;
    const fs = {
      ...defaultServerDeps.fs,
      lstat: async (p: string) => {
        const real = await defaultServerDeps.fs.lstat(p);
        if (!listening || p !== path) return real;
        swaps++;
        return { ...real, ...fake };
      },
    };
    const listen: ServerDeps["listen"] = async (at, cap, onUpgrade) => {
      const l = await defaultServerDeps.listen(at, cap, onUpgrade);
      listening = true;
      return {
        address: () => l.address(),
        close: async () => {
          f.events.push("listener");
          await l.close();
        },
      };
    };
    return { fs, listen, swaps: () => swaps };
  };
  const afterListen: [string, Partial<LstatRecord>, string][] = [
    ["a file", { kind: "file" }, "socket-in-use"],
    ["another user's socket", { uid: uid + 1 }, "socket-in-use"],
    ["a socket of mode 0666", { mode: 0o666 }, "socket-in-use"],
    ["a socket of another group", { gid: 99_999 }, "socket-group"],
  ];
  for (const [i, [name, fake, code]] of afterListen.entries()) {
    test(
      "X4a2.15" + "abcd"[i] + " after listen the path reads as " + name + ": " + code,
      async (t) => {
        const f = fixture(t);
        const path = join(f.base, "x.sock");
        const sw = swapped(f, path, fake);
        const rs = await refusalsOf(
          f.start({ socketPath: path }, { fs: sw.fs, listen: sw.listen }),
        );
        assert.deepEqual(
          rs.map((r) => r.code),
          [code],
        );
        assert.ok(sw.swaps() >= 1, "the lstat seam fired after listen");
        assert.equal(
          f.events.filter((e) => e === "listener").length,
          1,
          "the listener closes once",
        );
        assert.equal(f.pool.closed, 1, "the pool closes once");
      },
    );
  }

  test("X4a2.12d close() rethrows the pool's close error after closing the listener", async (t) => {
    const f = fixture(t);
    const boom = new Error("the pool would not close");
    const base = f.deps();
    const s = await f.start(
      { socketPath: join(f.base, "x.sock") },
      {
        startPool: async (o, i) => {
          const p = await base.startPool(o, i);
          return { ...p, close: async () => Promise.reject(boom) } as never;
        },
      },
    );
    await assert.rejects(s.close(), (e) => e === boom);
    assert.deepEqual(f.events, ["listener"], "the listener closed though the pool failed");
  });

  test("X4a2.12e probeWith: no answer is a live server, and so is any error but refused or missing", async () => {
    const fake = (act: (c: EventEmitter) => void) => {
      let destroyed = 0;
      const c = Object.assign(new EventEmitter(), {
        destroy() {
          destroyed++;
        },
      });
      setImmediate(() => act(c));
      return { sock: c as unknown as Socket, destroyed: () => destroyed };
    };
    const err = (code: string) => (c: EventEmitter) =>
      c.emit("error", Object.assign(new Error(code), { code }));
    const hang = fake(() => {});
    const t0 = Date.now();
    assert.equal(await probeWith(() => hang.sock, "/x", 50), "answers", "a timeout is not silence");
    assert.ok(Date.now() - t0 >= 40, "it waited for the timeout");
    assert.equal(hang.destroyed(), 1, "the connect is destroyed");
    for (const code of ["EACCES", "EPERM", "ETIMEDOUT", "EAGAIN"]) {
      const e = fake(err(code));
      assert.equal(await probeWith(() => e.sock, "/x", 5_000), "answers", code);
    }
    for (const code of ["ECONNREFUSED", "ENOENT"]) {
      const e = fake(err(code));
      assert.equal(await probeWith(() => e.sock, "/x", 5_000), "silent", code);
    }
  });

  test("X4a2.13 a server that answers is never replaced", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    const other = createServer((c) => c.end());
    f.extra.push({ close: () => other.close() });
    await new Promise<void>((res) => other.listen(path, res));
    const rs = await refusalsOf(f.start({ socketPath: path }));
    assert.deepEqual(
      rs.map((r) => r.code),
      ["socket-in-use"],
    );
    assert.ok(lstatSync(path).isSocket(), "the file stays");
    assert.equal(await connects(path), true, "the other server still answers");
    assert.ok(PROBE_MS > 0 && PROBE_MS <= 1_000);
  });

  test("X4a2.14 a regular file or a symbolic link at the path is refused and left alone", async (t) => {
    const f = fixture(t);
    const file = join(f.base, "file.sock");
    writeFileSync(file, "keep");
    const rsF = await refusalsOf(f.start({ socketPath: file }));
    assert.deepEqual(
      rsF.map((r) => r.code),
      ["socket-path"],
    );
    assert.equal(readFileSync(file, "utf8"), "keep");
    const link = join(f.base, "link.sock");
    symlinkSync(file, link);
    const rsL = await refusalsOf(f.start({ socketPath: link }));
    assert.deepEqual(
      rsL.map((r) => r.code),
      ["socket-path"],
    );
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(f.pool.starts.length, 0);
  });

  test("X4a2.15 a socket whose group is not its directory's group refuses after listen", async (t) => {
    const f = fixture(t);
    const egid = process.getegid?.() ?? -1;
    const other = (process.getgroups?.() ?? []).find((g) => g !== egid);
    if (other === undefined) return t.skip("the user has no second group to chgrp a directory to");
    const dir = sub(join(f.base, "s"), 0o750);
    chownSync(dir, uid, other);
    const path = join(dir, "x.sock");
    const rs = await refusalsOf(f.start({ socketPath: path }));
    const g = rs.find((r) => r.code === "socket-group");
    assert.ok(g, "socket-group");
    assert.equal(g.values.gid, egid);
    assert.equal(g.values.dirGid, other);
    assert.equal(f.pool.closed, 1, "the pool is closed");
    assert.ok(f.events.includes("listener"), "the listener is closed");
    assert.equal(await connects(path), false, "nothing listens after the refusal");
    // With the setgid bit the socket takes the directory's group and the start passes.
    chmodSync(dir, 0o2750);
    const s = await f.start({ socketPath: path });
    assert.equal(lstatSync(path).gid, other);
    await s.close();
  });

  test("X4a2.16 one rejection lists every problem, in catalogue order, before the pool starts", async (t) => {
    const f = fixture(t);
    const dir = sub(join(f.base, "s"), 0o751);
    const rs = await refusalsOf(
      f.start(
        { socketPath: join(dir, "x.sock") },
        {
          ownDigest: async () => ({ recorded: "a".repeat(64), computed: "b".repeat(64) }),
          loadWs: async () => ({
            ok: false,
            refusal: { code: "ws-missing", values: { base: "file:///somewhere" } },
          }),
        },
      ),
    );
    assert.deepEqual(
      rs.map((r) => r.code),
      ["gen-hash", "socket-dir", "ws-missing"],
    );
    assert.equal(rs[0]?.values.recorded, "a".repeat(64));
    assert.equal(rs[0]?.values.computed, "b".repeat(64));
    assert.equal(f.pool.starts.length, 0);
  });

  test("X4a2.17 a pool that fails to start rejects with its own error and nothing listens", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    const boom = new Error("the pool says no");
    await assert.rejects(
      f.start({ socketPath: path }, { startPool: async () => Promise.reject(boom) }),
      (e) => e === boom,
    );
    assert.equal(existsSync(path), false);
  });

  test("X4a2.18 loopback starts on a real port and walks no path", async (t) => {
    const f = fixture(t);
    let fsCalls = 0;
    const count =
      <A extends unknown[], R>(fn: (...a: A) => R) =>
      (...a: A): R => {
        fsCalls++;
        return fn(...a);
      };
    const fs = {
      lstat: count(defaultServerDeps.fs.lstat),
      readlink: count(defaultServerDeps.fs.readlink),
      unlink: count(defaultServerDeps.fs.unlink),
      chmod: count(defaultServerDeps.fs.chmod),
    };
    const s = await f.start(
      { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true },
      { fs },
    );
    assert.equal(typeof s.address, "object");
    const addr = s.address as { host: string; port: number };
    assert.equal(addr.host, "127.0.0.1");
    assert.ok(addr.port > 0);
    assert.equal(fsCalls, 0, "no filesystem call for a loopback listener");
    assert.deepEqual(f.pool.starts[0]?.reach, []);
  });

  test("X4a2.19 an options error rejects before ws is loaded", async (t) => {
    const f = fixture(t);
    let loads = 0;
    await assert.rejects(
      f.start(
        {},
        {
          loadWs: async () => {
            loads++;
            return okWs();
          },
        },
      ),
      (e) =>
        e instanceof TypeError &&
        e.message.startsWith("restact: invalid executor server options: "),
    );
    assert.equal(loads, 0);
    assert.equal(f.pool.starts.length, 0);
  });

  test("X4a2.20 a socket directly under XDG_RUNTIME_DIR passes every pre-listen check", async (t) => {
    const name = join(XDG as string, "restact-x4-probe.sock");
    if (existsSync(name)) return t.skip(name + " exists");
    const walk = await gatherSocketWalk(name, defaultServerDeps.fs);
    const v = checkSocketWalk(walk, uid);
    assert.deepEqual(v.refusals, []);
    assert.equal(v.existing, "none");
    assert.equal(existsSync(name), false, "the walk creates nothing");
  });

  const LOOPBACK = { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true } as const;
  // Records each accept cap on its way to the real listen.
  const listenSpy = () => {
    const caps: number[] = [];
    const listen: ServerDeps["listen"] = (at, cap, onUpgrade) => {
      caps.push(cap);
      return defaultServerDeps.listen(at, cap, onUpgrade);
    };
    return { caps, listen };
  };
  // A pool whose maxProcesses getter answers `first` once and `later` from then on.
  const shifting = (first: number, later: number) => {
    let reads = 0;
    const pool = {
      maxQueue: 1,
      get maxProcesses() {
        return reads++ === 0 ? first : later;
      },
    };
    return { pool, reads: () => reads };
  };
  const floorText = (p: number, q: number) =>
    "restact: invalid executor server options: maxConnections: must be at least maxProcesses + maxQueue (" +
    p +
    " + " +
    q +
    " = " +
    (p + q) +
    ").";
  const floorError = (p: number, q: number) => (e: unknown) => {
    assert.ok(e instanceof RangeError, "a RangeError, got " + String(e));
    assert.equal(e.message, floorText(p, q));
    return true;
  };

  test("X4a2.21 maxQueue 0 starts with maxConnections equal to maxProcesses", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    await f.start(
      {
        socketPath: join(f.base, "x.sock"),
        pool: { maxProcesses: 4, maxQueue: 0 },
        maxConnections: 4,
      },
      { listen: spy.listen },
    );
    assert.deepEqual(spy.caps, [8]);
  });

  test("X4a2.22 the default limit follows what the pool got from a shifting getter", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    const g = shifting(50, 2);
    await f.start({ socketPath: join(f.base, "x.sock"), pool: g.pool }, { listen: spy.listen });
    const got = f.pool.starts[0]?.limits;
    assert.ok(got, "the pool started");
    assert.deepEqual(spy.caps, [2 * (got.maxProcesses + got.maxQueue + 64)]);
    assert.equal(g.reads(), 1, "only the pool reads the getter");
  });

  test("X4a2.23 a floor refusal follows what the pool got from a shifting getter", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    const g = shifting(50, 2);
    await assert.rejects(
      f.start(
        { socketPath: join(f.base, "x.sock"), pool: g.pool, maxConnections: 10 },
        { listen: spy.listen },
      ),
      floorError(50, 1),
    );
    assert.equal(f.pool.starts.length, 1, "the floor came from a started pool");
    assert.equal(f.pool.closed, 1);
    assert.deepEqual(spy.caps, []);
    assert.equal(g.reads(), 1, "only the pool reads the getter");
  });

  test("X4a2.24 a limit under a shifting getter's later answer is never paired with that pool", async (t) => {
    const f = fixture(t);
    const g = shifting(2, 50);
    await f.start({ socketPath: join(f.base, "x.sock"), pool: g.pool, maxConnections: 10 });
    const got = f.pool.starts[0]?.limits;
    assert.ok(got, "the pool started");
    assert.ok(
      got.maxProcesses + got.maxQueue <= 10,
      "the server runs with maxConnections 10 over a pool of " + got.maxProcesses + " processes",
    );
  });

  for (const [id, name] of [
    ["X4a2.25a", "a Unix path"],
    ["X4a2.25b", "loopback"],
  ] as const) {
    test(
      id + " a floor refusal on " + name + " closes the started pool and never listens",
      async (t) => {
        const f = fixture(t);
        const spy = listenSpy();
        const path = join(f.base, "x.sock");
        const at = name === "loopback" ? LOOPBACK : { socketPath: path };
        await assert.rejects(
          f.start(
            { ...at, pool: { maxProcesses: 4, maxQueue: 8 }, maxConnections: 11 },
            { listen: spy.listen },
          ),
          floorError(4, 8),
        );
        assert.equal(f.pool.starts.length, 1, "the pool started");
        assert.equal(f.pool.closed, 1, "the pool closes exactly once");
        assert.deepEqual(spy.caps, [], "listen was called");
        assert.equal(existsSync(path), false, "no socket file");
      },
    );
  }

  test("X4a2.26 a floor refusal surfaces though the pool's close rejects", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    const base = f.deps();
    let closes = 0;
    await assert.rejects(
      f.start(
        {
          socketPath: join(f.base, "x.sock"),
          pool: { maxProcesses: 4, maxQueue: 8 },
          maxConnections: 11,
        },
        {
          listen: spy.listen,
          startPool: async (o, i) => {
            const p = await base.startPool(o, i);
            return {
              ...p,
              close: async () => {
                closes++;
                throw new Error("the pool would not close");
              },
            } as never;
          },
        },
      ),
      floorError(4, 8),
    );
    assert.equal(closes, 1);
    assert.deepEqual(spy.caps, []);
  });

  test("X4a2.27 a type, integer or cap error rejects before the pool starts", async (t) => {
    const f = fixture(t);
    for (const maxConnections of ["1", 100.5, 4_097]) {
      await assert.rejects(
        f.start({ socketPath: join(f.base, "x.sock"), maxConnections }),
        /^(Type|Range)Error: restact: invalid executor server options: maxConnections: /,
      );
    }
    assert.equal(f.pool.starts.length, 0);
  });

  test("X4a2.28a unset, the accept cap is 2 * (floor + 64) of the pool's own values", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    await f.start({ ...LOOPBACK, pool: { maxProcesses: 4, maxQueue: 0 } }, { listen: spy.listen });
    assert.deepEqual(spy.caps, [2 * (4 + 0 + 64)]);
  });

  test("X4a2.28b set, the accept cap is twice maxConnections", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    await f.start(
      { ...LOOPBACK, pool: { maxProcesses: 4, maxQueue: 8 }, maxConnections: 100 },
      { listen: spy.listen },
    );
    assert.deepEqual(spy.caps, [200]);
  });
});

// The limit is injected text: nothing here opens descriptors up to it.
describe("X4b2 the open-file limit at start (live)", { skip: SKIP }, () => {
  const limitsWith = (soft: number) => {
    let reads = 0;
    const read = () => {
      reads++;
      return (
        "Limit                     Soft Limit           Hard Limit           Units     \n" +
        "Max open files            " +
        String(soft).padEnd(21) +
        "524288               files     \n"
      );
    };
    return { read, reads: () => reads };
  };
  const withLimits = (
    limits: () => string,
    over: Partial<ServerDeps> = {},
  ): Partial<ServerDeps> => ({ ...over, limits });
  const listenSpy = () => {
    let calls = 0;
    const listen: ServerDeps["listen"] = (at, cap, onUpgrade) => {
      calls++;
      return defaultServerDeps.listen(at, cap, onUpgrade);
    };
    return { listen, calls: () => calls };
  };

  // Accept cap 2 * (4 + 0 + 64) = 136, plus 4 * 4 for the children and 64 of its own: 216.
  const POOL = { maxProcesses: 4, maxQueue: 0 };

  for (const name of ["a Unix path", "loopback"] as const) {
    test("X4b2.07 on " + name + ", a soft limit of 215 refuses and 216 starts", async (t) => {
      const f = fixture(t);
      const path = join(f.base, "x.sock");
      const at =
        name === "loopback"
          ? { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true }
          : { socketPath: path };
      const spy = listenSpy();
      const low = limitsWith(215);
      const rs = await refusalsOf(
        f.start({ ...at, pool: POOL }, withLimits(low.read, { listen: spy.listen })),
      );
      assert.ok(low.reads() >= 1, "the limits seam fired");
      assert.deepEqual(
        rs.map((r) => r.code),
        ["open-files"],
      );
      assert.deepEqual(rs[0]?.values, {
        soft: 215,
        need: 216,
        acceptCap: 136,
        children: 16,
        own: 64,
      });
      assert.equal(f.pool.closed, 1, "the pool closes once");
      assert.equal(spy.calls(), 0, "listen was called");
      assert.equal(existsSync(path), false, "no socket file");

      const enough = limitsWith(216);
      await f.start({ ...at, pool: POOL }, withLimits(enough.read, { listen: spy.listen }));
      assert.ok(enough.reads() >= 1, "the limits seam fired");
      assert.equal(spy.calls(), 1);
    });
  }

  test("X4b2.07 the limit is read after the pool has started and before listen", async (t) => {
    const f = fixture(t);
    const order: string[] = [];
    const base = f.deps();
    const enough = limitsWith(216);
    const spy = listenSpy();
    await f.start(
      { socketPath: join(f.base, "x.sock"), pool: POOL },
      {
        startPool: async (o, i) => {
          const p = await base.startPool(o, i);
          order.push("pool started");
          return p;
        },
        limits: () => {
          order.push("limits");
          return enough.read();
        },
        listen: (at, cap, onUpgrade) => {
          order.push("listen");
          return spy.listen(at, cap, onUpgrade);
        },
      },
    );
    assert.deepEqual(order, ["pool started", "limits", "listen"]);
  });

  test("X4b2.07 the default limits() reads the process's own open-file limit", () => {
    // The report is a second reading of the same limit that does not go through /proc/self/limits.
    const settings = process.report as unknown as { excludeNetwork: boolean };
    const excluded = settings.excludeNetwork;
    settings.excludeNetwork = true;
    let soft: unknown;
    try {
      const report = process.report.getReport() as unknown as {
        userLimits: { open_files: { soft: number | "unlimited" } };
      };
      soft = report.userLimits.open_files.soft;
    } finally {
      settings.excludeNetwork = excluded;
    }
    assert.ok(soft !== undefined, "the report names the limit");
    assert.equal(softOpenFiles(defaultServerDeps.limits()), soft);
  });

  test("X4b2.08 a limit that cannot be read refuses and closes the pool", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    let reads = 0;
    const path = join(f.base, "x.sock");
    const rs = await refusalsOf(
      f.start(
        { socketPath: path },
        withLimits(
          () => {
            reads++;
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          },
          { listen: spy.listen },
        ),
      ),
    );
    assert.equal(reads, 1, "the limits seam fired");
    assert.deepEqual(
      rs.map((r) => r.code),
      ["open-files"],
    );
    assert.deepEqual(rs[0]?.values, { why: "unreadable" });
    assert.equal(f.pool.closed, 1, "the pool closes once");
    assert.equal(spy.calls(), 0, "listen was called");
    assert.equal(existsSync(path), false, "no socket file");
  });

  test("X4b2.09 the pool's floor refuses before the open-file limit is judged", async (t) => {
    const f = fixture(t);
    const spy = listenSpy();
    const low = limitsWith(1);
    await assert.rejects(
      f.start(
        {
          socketPath: join(f.base, "x.sock"),
          pool: { maxProcesses: 4, maxQueue: 8 },
          maxConnections: 11,
        },
        withLimits(low.read, { listen: spy.listen }),
      ),
      (e) => e instanceof RangeError && e.message.includes("maxConnections: must be at least"),
    );
    assert.equal(f.pool.closed, 1);
    assert.equal(spy.calls(), 0);
  });
});

// A client's upgrade on the server's socket, with the Host a Unix path expects.
const upgradeOn = (path: string, headers: Record<string, string> = {}) => {
  const c = rawClient({ path });
  c.write(upgradeText(headers));
  return c;
};

describe("X4b5 the server's start over the connections (live)", { skip: SKIP }, () => {
  const containment: Containment = {
    preset: "uid",
    presetVersion: "2.40",
    reach: "floor",
    uncontained: true,
    notContained: ["network", "signals"],
  };

  for (const transport of ["unix", "loopback"] as const) {
    test("X4b5.01 the hello of a " + transport + " server is the pool's and gen's facts", () => {
      const pool = fakePool({
        containment,
        memoryLimitBytes: 1_006_632_960,
        wasmVerbs: {
          ...fakePool().wasmVerbs,
          maxComponentBytes: 1_048_576,
          maxMemoryBytes: 268_435_456,
        },
      });
      assert.equal(typeof serverModule.serverHello, "function", "server.ts exports serverHello");
      const encoded = serverModule.serverHello(pool, transport);
      assert.ok(encoded.ok, "the hello encodes");
      const [frame] = framesOf([encoded.bytes]);
      assert.ok(frame?.k === "hello", "the front reads a hello, got " + frame?.k);
      assert.deepEqual(plain(frame.hello), {
        wire: WIRE,
        runnerVersion,
        auth: "none",
        transport,
        pin: gen.pin,
        integrityDigest: gen.integrityDigest,
        memoryLimitBytes: 1_006_632_960,
        maxOutputBytes: 67_108_850,
        maxMemoryBytes: 268_435_456,
        maxComponentBytes: 1_048_576,
        containment,
      });
    });
  }

  test("X4b5.01 a containment report that does not fit the hello rejects the start", async (t) => {
    const f = fixture(t);
    let closes = 0;
    let listens = 0;
    await assert.rejects(
      f.start(
        { socketPath: join(f.base, "x.sock") },
        {
          startPool: async () => {
            const pool = fakePool({
              containment: { ...containment, notContained: Array(33).fill("x") },
            });
            return {
              ...pool,
              close: async () => {
                closes++;
                await pool.close();
              },
            };
          },
          listen: (at, cap, onUpgrade) => {
            listens++;
            return defaultServerDeps.listen(at, cap, onUpgrade);
          },
        },
      ),
      {
        message: "restact: the pool's containment report does not fit the executor server's hello",
      },
    );
    assert.equal(closes, 1, "the pool closes once");
    assert.equal(listens, 0, "listen was called");
  });

  test("X4b5.02 the default pool is the forwarding pool, and a Unix start gives it the socket's resolved directory", async (t) => {
    assert.equal(defaultServerDeps.startPool, startForwardingPool);
    const f = fixture(t);
    const proves: ProofInput[] = [];
    // The pool module itself, over a canned proof and fake children: no real proof runs and no process starts.
    const canned: PoolDeps = {
      readPtraceScope: () => "1\n",
      prove: async (i) => {
        proves.push(i);
        return TESTED_BUBBLEWRAP;
      },
      createProcessFactory: () => fakeFactory() as unknown as ExecutorFactory,
    };
    const s = await f.start(
      { socketPath: join(f.base, "x.sock") },
      { startPool: (options, internal) => startPool(options, internal, canned, "forwarding") },
    );
    assert.equal(proves.length, 1, "the canned proof ran");
    assert.deepEqual(proves[0]?.extraReachTargets, [f.real]);
    await s.close();
  });

  test("X4b5.03 the pool and the upgrade path both reach the server's onEvent", async (t) => {
    const f = fixture(t);
    const seen: { kind: string }[] = [];
    const onEvent = (e: { kind: string }) => void seen.push(e);
    const internals: { onEvent?: unknown }[] = [];
    const base = f.deps();
    const startPool: ServerDeps["startPool"] = (o, i) => {
      internals.push(i);
      return base.startPool(o, i);
    };
    const path = join(f.base, "x.sock");
    await f.start({ socketPath: path, onEvent }, { startPool });
    assert.equal(internals.length, 1, "the pool started");
    assert.ok(Object.hasOwn(internals[0] as object, "onEvent"), "an own onEvent");
    assert.equal(internals[0]?.onEvent, onEvent);

    const c = upgradeOn(path, { Origin: "http://evil.example" });
    t.after(() => c.destroy());
    await c.answered();
    assert.ok(c.state.head?.startsWith("HTTP/1.1 403"), c.state.head);
    await until("the breach event", () => seen.some((e) => e.kind === "protocol-breach"));

    await f.start({ socketPath: join(f.base, "y.sock") }, { startPool });
    assert.equal(internals.length, 2);
    assert.equal("onEvent" in (internals[1] as object), false, "no onEvent property at all");
  });

  test("X4b5.04 a client that connects before the last start check gets 503", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    const pool = fakePool();
    const used: string[] = [];
    const watched: typeof pool = {
      ...pool,
      invoke: (...a) => {
        used.push("invoke");
        return pool.invoke(...a);
      },
      validate: (...a) => {
        used.push("validate");
        return pool.validate(...a);
      },
      wasmVerbs: {
        ...pool.wasmVerbs,
        compile: (...a) => {
          used.push("compile");
          return pool.wasmVerbs.compile(...a);
        },
        invoke: (...a) => {
          used.push("wasm-invoke");
          return pool.wasmVerbs.invoke(...a);
        },
      },
      close: async () => {
        used.push("close");
        await pool.close();
      },
    };
    let listening = false;
    let answer: string | undefined;
    const fs: ServerDeps["fs"] = {
      ...defaultServerDeps.fs,
      async lstat(p) {
        const st = await defaultServerDeps.fs.lstat(p);
        if (!listening || !p.endsWith("/x.sock")) return st;
        const c = upgradeOn(path);
        try {
          await c.answered();
          answer = c.state.head;
        } finally {
          c.destroy();
        }
        // A gid that is not the directory's makes this same start refuse.
        return { ...st, gid: st.gid + 1 };
      },
    };
    const rs = await refusalsOf(
      within(
        "the start",
        f.start(
          { socketPath: path },
          {
            fs,
            startPool: async () => watched,
            listen: async (at, cap, onUpgrade) => {
              const l = await defaultServerDeps.listen(at, cap, onUpgrade);
              listening = true;
              return l;
            },
          },
        ),
        10_000,
      ),
    );
    assert.ok(answer?.startsWith("HTTP/1.1 503"), "the early client's answer: " + answer);
    assert.deepEqual(
      rs.map((r) => r.code),
      ["socket-group"],
    );
    assert.deepEqual(used, ["close"]);
  });

  test("X4b5.05 connections is frozen and counts the open and the refused", async (t) => {
    const f = fixture(t);
    const path = join(f.base, "x.sock");
    const s = await f.start({ socketPath: path }, { loadWs: defaultServerDeps.loadWs });
    const counts = s.connections;
    const now = () => ({ open: counts.open, refused: counts.refused });
    assert.ok(Object.isFrozen(counts));
    assert.deepEqual(now(), { open: 0, refused: 0 });
    const c = upgradeOn(path);
    t.after(() => c.destroy());
    await c.frame(0);
    assert.deepEqual(now(), { open: 1, refused: 0 });
    c.destroy();
    await until("open to return to 0", () => counts.open === 0);
    const bad = upgradeOn(path, { Origin: "http://evil.example" });
    t.after(() => bad.destroy());
    await bad.answered();
    assert.ok(bad.state.head?.startsWith("HTTP/1.1 403"), bad.state.head);
    assert.deepEqual(now(), { open: 0, refused: 1 });
    assert.equal(s.connections, counts, "one object, read live");
  });
});

// The fixture's own directories stand for what bubblewrap binds, so no test puts a file under /usr or the package.
describe("X5c.07 a socket directory that bubblewrap binds (ADR 0042 X5)", { skip: SKIP }, () => {
  const bound = (...dirs: string[]) => {
    let calls = 0;
    const sandboxSources = () => {
      calls++;
      return dirs.map((d) => ({ path: d, real: realpathSync(d) }));
    };
    return { sandboxSources, calls: () => calls };
  };
  const listenSpy = () => {
    let calls = 0;
    const listen: ServerDeps["listen"] = (at, cap, onUpgrade) => {
      calls++;
      return defaultServerDeps.listen(at, cap, onUpgrade);
    };
    return { listen, calls: () => calls };
  };
  // The rejection's codes and values, after checking that nothing started or listened.
  const refused = async (
    f: ReturnType<typeof fixture>,
    path: string,
    sources: ReturnType<typeof bound>,
  ) => {
    const spy = listenSpy();
    const rs = await refusalsOf(
      f.start({ socketPath: path }, { sandboxSources: sources.sandboxSources, listen: spy.listen }),
    );
    assert.equal(f.pool.starts.length, 0, "the pool started");
    assert.equal(spy.calls(), 0, "listen was called");
    return rs;
  };
  const inSandbox = (dir: string) => [{ code: "socket-in-sandbox", values: { dir, source: dir } }];
  const codes = (rs: readonly ServerRefusal[]) => rs.map((r) => r.code);

  test("X5c.07 a socket in a bound directory is refused and no file appears", async (t) => {
    const f = fixture(t);
    const dir = sub(join(f.base, "s"), 0o700);
    const sources = bound(dir);
    const path = join(dir, "x.sock");
    const rs = await refused(f, path, sources);
    assert.deepEqual(rs, inSandbox(realpathSync(dir)));
    assert.ok(sources.calls() > 0, "the sources were not read");
    assert.equal(existsSync(path), false, "no socket file");
  });

  test("X5c.07 the directory is compared as resolved through a link on the way", async (t) => {
    const f = fixture(t);
    const up = sub(join(f.base, "up"), 0o700);
    const dir = sub(join(up, "s"), 0o700);
    const link = join(f.base, "l");
    symlinkSync(up, link);
    const path = join(link, "s", "x.sock");
    assert.deepEqual(await refused(f, path, bound(dir)), inSandbox(realpathSync(dir)));
    assert.equal(existsSync(path), false, "no socket file");
    // A link that is the socket's directory itself is its own fault as well.
    const last = join(f.base, "last");
    symlinkSync(dir, last);
    assert.deepEqual(codes(await refused(f, join(last, "x.sock"), bound(dir))), [
      "socket-dir",
      "socket-in-sandbox",
    ]);
  });

  test("X5c.07 a stale socket in a bound directory is not removed", async (t) => {
    const f = fixture(t);
    const dir = sub(join(f.base, "s"), 0o700);
    const path = join(dir, "x.sock");
    await leaveStaleSocket(f.children, path);
    assert.deepEqual(codes(await refused(f, path, bound(dir))), ["socket-in-sandbox"]);
    assert.ok(lstatSync(path).isSocket(), "the stale socket is still there");
  });

  test("X5c.07 it is listed with the directory's own faults, when the walk reaches it", async (t) => {
    const f = fixture(t);
    const open = sub(join(f.base, "w"), 0o777);
    assert.deepEqual(codes(await refused(f, join(open, "x.sock"), bound(open))), [
      "socket-dir",
      "socket-in-sandbox",
    ]);
    // The missing directory lies below the source, but there is no directory to compare.
    const absent = join(f.base, "nope", "x.sock");
    assert.deepEqual(codes(await refused(f, absent, bound(f.base))), ["socket-dir"]);
  });

  // The one start here that reads the host's own sources. listen is stubbed, so nothing can appear under /usr.
  test("X5c.07 the shipped dependencies refuse a socket under /usr/lib", async (t) => {
    const f = fixture(t);
    const path = "/usr/lib/restact-x5c07.sock";
    let listened = 0;
    const listen: ServerDeps["listen"] = async () => {
      listened++;
      throw new Error("listen was reached");
    };
    const rs = await refusalsOf(f.start({ socketPath: path }, { listen }));
    const lib = realpathSync("/usr/lib");
    assert.deepEqual(
      rs.filter((r) => r.code === "socket-in-sandbox"),
      inSandbox(lib),
    );
    assert.equal(f.pool.starts.length, 0, "the pool started");
    assert.equal(listened, 0, "listen was called");
    assert.equal(existsSync(path), false, "no socket file");
  });

  test("X5c.07 a socket outside every source starts, and loopback reads no source", async (t) => {
    const f = fixture(t);
    const other = sub(join(f.base, "other"), 0o700);
    const dir = sub(join(f.base, "s"), 0o700);
    const outside = bound(other);
    await f.start({ socketPath: join(dir, "x.sock") }, { sandboxSources: outside.sandboxSources });
    assert.equal(outside.calls(), 1);
    const loop = bound(f.base);
    await f.start(
      { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true },
      { sandboxSources: loop.sandboxSources },
    );
    assert.equal(loop.calls(), 0, "the loopback form has no directory");
    assert.equal(f.pool.starts.length, 2);
  });
});

// The test's own files are owned by its uid; the server under test is told it is `as`, so the walk must see that owner.
function asUser(f: ReturnType<typeof fixture>, as: number) {
  const seen = { starts: [] as unknown[], probes: 0, unlinks: 0, listens: 0, wsServers: 0 };
  const over: Partial<ServerDeps> = {
    uid: () => as,
    euid: () => as,
    fs: {
      ...defaultServerDeps.fs,
      lstat: async (p) => {
        const r = await defaultServerDeps.fs.lstat(p);
        return r.uid === uid ? { ...r, uid: as } : r;
      },
      unlink: async (p) => {
        seen.unlinks++;
        await defaultServerDeps.fs.unlink(p);
      },
    },
    probe: async (p, ms) => {
      seen.probes++;
      return defaultServerDeps.probe(p, ms);
    },
    loadWs: async () => ({
      ok: true as const,
      ws: {
        WebSocketServer: class {
          constructor() {
            seen.wsServers++;
          }
        },
      },
      version: "8.23.4",
    }),
    // Reads nothing of the options: a test that needs the pool's reading of them does it itself.
    startPool: async (options) => {
      seen.starts.push(options);
      return fakePool();
    },
    listen: async (at, cap, onUpgrade) => {
      seen.listens++;
      return defaultServerDeps.listen(at, cap, onUpgrade);
    },
  };
  return {
    seen,
    start: (options: unknown, more: Partial<ServerDeps> = {}) =>
      f.start(options, { ...over, ...more }),
  };
}

const NOT_UID_POOLS: [string, () => object | undefined][] = [
  ["no pool options", () => undefined],
  ["uncontained: true", () => ({ uncontained: true })],
  ["the bubblewrap preset by name", () => ({ launcher: "bubblewrap" })],
  [
    "an operator's launcher",
    () => ({ launcher: { argv: ["/usr/bin/env"] }, trustedLauncher: true }),
  ],
  ["a launcher that is no known value", () => ({ launcher: "UID" })],
  [
    "a launcher that cannot be read",
    () => ({
      get launcher(): never {
        throw new Error("no");
      },
    }),
  ],
  // The pool reads own properties only, so this one starts the default preset.
  ["an inherited uid launcher", () => Object.create({ launcher: "uid" })],
  [
    "a launcher that answers uid only on a second read",
    () => {
      let reads = 0;
      return {
        get launcher() {
          return ++reads === 1 ? "bubblewrap" : "uid";
        },
      };
    },
  ],
];

describe("X6j uid 0 and the pool's launcher (ADR 0042 X6)", { skip: SKIP }, () => {
  for (const form of ["unix", "loopback"] as const) {
    for (const [name, pool] of NOT_UID_POOLS) {
      test("X6j.02 uid 0 refuses the " + form + " form with " + name, async (t) => {
        const f = fixture(t);
        const path = join(f.base, "x.sock");
        // A dead server's socket: a check that came after the cleanup would remove it.
        if (form === "unix") await leaveStaleSocket(f.children, path);
        const u = asUser(f, 0);
        const given = pool();
        const options = {
          ...(form === "unix"
            ? { socketPath: path }
            : { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true }),
          ...(given === undefined ? {} : { pool: given }),
        };
        const rs = await refusalsOf(u.start(options));
        assert.deepEqual(
          rs.map((r) => r.code),
          ["server-uid"],
        );
        assert.deepEqual(u.seen, {
          starts: [],
          probes: 0,
          unlinks: 0,
          listens: 0,
          wsServers: 0,
        });
        if (form === "unix") assert.ok(lstatSync(path).isSocket(), "the file is left alone");
      });
    }
  }

  test("X6j.03 uid 0 beside a bad directory is one error with both codes", async (t) => {
    const f = fixture(t);
    const bad = sub(join(f.base, "s751"), 0o751);
    const u = asUser(f, 0);
    const rs = await refusalsOf(u.start({ socketPath: join(bad, "x.sock") }));
    assert.deepEqual(
      rs.map((r) => r.code),
      ["server-uid", "socket-dir"],
    );
    assert.equal(u.seen.starts.length, 0);
  });

  test("X6j.04 uid 1000 starts without the uid preset", async (t) => {
    const f = fixture(t);
    const u = asUser(f, 1000);
    const s = await u.start({ socketPath: join(f.base, "x.sock") });
    assert.equal(u.seen.starts.length, 1);
    assert.equal(u.seen.listens, 1);
    await s.close();
  });

  for (const form of ["unix", "loopback"] as const) {
    test("X6j.05 uid 0 starts the " + form + " form under the uid preset", async (t) => {
      const f = fixture(t);
      const u = asUser(f, 0);
      const s = await u.start({
        ...(form === "unix"
          ? { socketPath: join(f.base, "x.sock") }
          : { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true }),
        pool: { launcher: "uid", uidBase: 100_000, maxProcesses: 3, maxQueue: 5 },
      });
      assert.equal(u.seen.starts.length, 1);
      const given = checkProcessOptions(u.seen.starts[0]);
      assert.equal(given.wrapper.k, "uid");
      assert.deepEqual([given.maxProcesses, given.maxQueue], [3, 5]);
      await s.close();
    });
  }

  test("X6j.05 the launcher the check read is the one the pool gets", async (t) => {
    const f = fixture(t);
    const u = asUser(f, 0);
    let reads = 0;
    const pool = {
      uidBase: 100_000,
      get launcher() {
        return ++reads === 1 ? "uid" : "bubblewrap";
      },
    };
    let poolSaw: string | undefined;
    // Either the start refuses, or the pool is given what was checked.
    const outcome = await u
      .start(
        { socketPath: join(f.base, "x.sock"), pool },
        {
          startPool: async (options) => {
            poolSaw = checkProcessOptions(options).wrapper.k;
            return fakePool();
          },
        },
      )
      .then(
        () => "started",
        (e: Error) => e.name,
      );
    assert.ok(reads >= 1, "the getter fired");
    if (poolSaw === undefined) assert.equal(outcome, "ExecutorServerRefusedError");
    else assert.equal(poolSaw, "uid");
  });
});

// Real and effective uid differ under a set-uid program. Root as either of the two is root.
const MIXED: [real: number, effective: number][] = [
  [1000, 0],
  [0, 1000],
];

describe("X6j.06 the real and the effective uid (ADR 0042 X6)", { skip: SKIP }, () => {
  // The walk goes by the real uid, so the test's files are shown as that uid's.
  const asPair = (f: ReturnType<typeof fixture>, real: number, effective: number) => {
    const u = asUser(f, real);
    const reads = { uid: 0, euid: 0 };
    return {
      ...u,
      reads,
      start: (options: unknown) =>
        u.start(options, {
          uid: () => {
            reads.uid++;
            return real;
          },
          euid: () => {
            reads.euid++;
            return effective;
          },
        }),
    };
  };
  const formOf = (f: ReturnType<typeof fixture>, form: "unix" | "loopback") =>
    form === "unix"
      ? { socketPath: join(f.base, "x.sock") }
      : { loopback: { host: "127.0.0.1", port: 0 }, trustedLocalUsers: true };

  for (const [real, effective] of MIXED) {
    const who = "real " + real + " and effective " + effective;
    for (const form of ["unix", "loopback"] as const) {
      test("X6j.06 " + who + " refuses the " + form + " form", async (t) => {
        const f = fixture(t);
        const u = asPair(f, real, effective);
        const rs = await refusalsOf(u.start(formOf(f, form)));
        assert.deepEqual(
          rs.map((r) => r.code),
          ["server-uid"],
        );
        assert.deepEqual(u.seen, { starts: [], probes: 0, unlinks: 0, listens: 0, wsServers: 0 });
        assert.deepEqual(u.reads, { uid: 1, euid: 1 }, "each uid is read once");
      });
    }

    test("X6j.06 " + who + " starts under the uid preset, with the launcher checked", async (t) => {
      const f = fixture(t);
      const u = asPair(f, real, effective);
      let reads = 0;
      const s = await u.start({
        ...formOf(f, "loopback"),
        pool: {
          uidBase: 100_000,
          get launcher() {
            return ++reads === 1 ? "uid" : "bubblewrap";
          },
        },
      });
      assert.equal(u.seen.starts.length, 1);
      assert.equal(checkProcessOptions(u.seen.starts[0]).wrapper.k, "uid");
      assert.deepEqual(u.reads, { uid: 1, euid: 1 }, "each uid is read once");
      await s.close();
    });
  }

  test("X6j.06 the default dependencies read the real and the effective uid", (t) => {
    const own = process.geteuid;
    t.after(() => {
      process.geteuid = own;
    });
    process.geteuid = () => 0;
    assert.equal(typeof defaultServerDeps.euid, "function", "an effective uid is read");
    assert.equal(defaultServerDeps.euid(), 0);
    assert.equal(defaultServerDeps.uid(), uid, "the real uid is still its own reading");
  });
});
