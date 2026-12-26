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
import { softOpenFiles } from "../src/node/external/open-files.ts";
import type { ServerRefusal } from "../src/node/external/refusals.ts";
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
import { checkProcessOptions } from "../src/process/options.ts";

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
const okWs = async () => ({
  ok: true as const,
  ws: { WebSocketServer: class {} },
  version: "8.23.2",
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
      return {
        ...limits,
        containment: {
          preset: "none",
          presetVersion: "0",
          reach: "none",
          uncontained: true,
          notContained: [],
        },
        close: async () => {
          pool.closed++;
          events.push("pool");
        },
      } as never;
    },
    listen: async (at, cap) => {
      const l: Listener = await defaultServerDeps.listen(at, cap);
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
    const listen: ServerDeps["listen"] = async (at, cap) => {
      const l = await defaultServerDeps.listen(at, cap);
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
    const listen: ServerDeps["listen"] = (at, cap) => {
      caps.push(cap);
      return defaultServerDeps.listen(at, cap);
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
    const listen: ServerDeps["listen"] = (at, cap) => {
      calls++;
      return defaultServerDeps.listen(at, cap);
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
        listen: (at, cap) => {
          order.push("listen");
          return spy.listen(at, cap);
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
