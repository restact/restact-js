// The executor server's start (ADR 0042 sections 7 and 10, plan Task 13). Live: real sockets under $XDG_RUNTIME_DIR in a
// fresh 0700 directory, never /tmp. The pool and ws are fakes; the filesystem, net and http are the defaults.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import type { ServerRefusal } from "../src/node/external/refusals.ts";
import {
  defaultServerDeps,
  type ExecutorServer,
  type Listener,
  PROBE_MS,
  type ServerDeps,
  startServerWith,
} from "../src/node/external/server.ts";
import { checkSocketWalk, gatherSocketWalk } from "../src/node/external/socket-path.ts";

const XDG = process.env.XDG_RUNTIME_DIR;
const SKIP =
  process.platform !== "linux"
    ? "the socket checks run on Linux"
    : XDG === undefined || XDG === ""
      ? "XDG_RUNTIME_DIR is unset; sockets never go under /tmp"
      : false;
const uid = process.getuid?.() ?? -1;

type PoolSpy = { starts: { options: unknown; reach: readonly string[] }[]; closed: number };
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
      pool.starts.push({ options, reach: internal.extraReachTargets });
      return {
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
    const child = spawn(
      process.execPath,
      [
        "-e",
        "require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))",
        path,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    f.children.push(child);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(
        () => rej(new Error("the child did not listen within 10 s")),
        10_000,
      );
      child.stdout?.on("data", (b) => {
        if (String(b).includes("ready")) {
          clearTimeout(timer);
          res();
        }
      });
      child.on("exit", () => rej(new Error("the child exited early")));
    });
    const gone = new Promise((res) => child.on("exit", res));
    child.kill("SIGKILL");
    await gone;
    assert.ok(lstatSync(path).isSocket(), "the killed server left its socket file");
    const s = await f.start({ socketPath: path });
    assert.equal(await get(path), 404, "the new server answers on the same path");
    await s.close();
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
});

// The plan's review leftover asks the server to check maxConnections's floor against the started pool's own
// values. ForwardingPool exposes no maxProcesses or maxQueue and the start order checks options before the pool
// starts, so no test can name the contract without inventing an interface. Reported to the architect.
test.todo(
  "X4a2.21 the maxConnections floor comes from the started pool's own maxProcesses and maxQueue",
);
